"""Build and test the local Linux preview without touching the proxy package."""
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import stat
import subprocess
import tempfile
import xml.etree.ElementTree as ET
import zipfile

ROOT = Path(__file__).resolve().parents[1]
TARGET = "linux-x64"
WORKER = "gateway/target/release/gateway-xml"
OUTPUT = ROOT / "artifacts" / f"ai-gateway-dev-{TARGET}.vsix"
FILES = [
    *(f"gateway/{name}.cjs" for name in ("extension", "server", "inspector", "bind", "llama", "xml", "models")),
    *(f"out/{name}.js" for name in ("proxy", "affinity", "completion", "dispatch", "retry")),
    WORKER,
]


SOURCES = {name: ROOT / name for name in FILES}
PARSER = ROOT / "node_modules/jsonc-parser"
for name in ("parser.js", "scanner.js"):
    SOURCES["vendor/jsonc-parser/" + name] = PARSER / "lib/umd/impl" / name
SOURCES["vendor/jsonc-parser/LICENSE.md"] = PARSER / "LICENSE.md"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify(archive, manifest):
    with zipfile.ZipFile(archive) as package:
        expected = {"[Content_Types].xml", "extension.vsixmanifest",
                    "extension/package.json", "extension/readme.md", "extension/LICENSE.txt"}
        expected.update("extension/" + name for name in SOURCES)
        require(sorted(package.namelist()) == sorted(expected), f"Unexpected inventory: {package.namelist()}")
        require(package.testzip() is None, "Corrupt archive")
        xml = ET.fromstring(package.read("extension.vsixmanifest"))
        identity = xml.find(".//{*}Identity")
        require(json.loads(package.read("extension/package.json")) == manifest, "Changed manifest")
        require(package.read("extension/LICENSE.txt") == (ROOT / "LICENSE").read_bytes(), "Changed license")
        require(package.read("extension/readme.md") == (ROOT / "gateway/README.md").read_bytes(), "Changed README")
        for field, value in {"Id": manifest["name"], "Publisher": manifest["publisher"],
                             "Version": manifest["version"], "TargetPlatform": TARGET}.items():
            require(identity.get(field) == value, f"Unexpected {field}")
        require(any(prop.get("Id") == "Microsoft.VisualStudio.Code.PreRelease" and prop.get("Value") == "true"
                    for prop in xml.findall(".//{*}Property")), "Missing preview flag")
        for name, source in SOURCES.items():
            require(package.read("extension/" + name) == source.read_bytes(), f"Changed {name}")
        info = package.getinfo("extension/" + WORKER)
        require(info.external_attr >> 16 & stat.S_IXUSR, "Worker is not executable")
        elf = package.read(info)
        require(elf[:6] == b"\x7fELF\x02\x01" and elf[18:20] == b"\x3e\x00", "Expected x86-64 ELF")


def smoke(archive, temp):
    # Test only extracted runtime files. Add the external test harness after extraction.
    subprocess.run(["unzip", "-q", archive, "-d", temp], check=True)
    installed = temp / "extension"
    tests = ["gateway/commands.test.cjs", "gateway/gateway.test.cjs", "gateway/models.test.cjs"]
    (installed / "test/helpers").mkdir(parents=True)
    for name in [*tests, "test/helpers/tls.cjs"]:
        shutil.copyfile(ROOT / name, installed / name)
    subprocess.run(["node", "--test", *tests], cwd=installed, check=True,
                   env={k: v for k, v in os.environ.items() if k != "GATEWAY_OFFLINE_SMOKE"})


def main():
    require(platform.system() == "Linux" and platform.machine() == "x86_64", "Requires Linux x64")
    manifest = json.loads((ROOT / "gateway/package.json").read_text())
    require((manifest["publisher"], manifest["name"], manifest["main"]) ==
            ("jo-hemphill", "ai-gateway-dev", "./extension.cjs"), "Unexpected preview identity")
    manifest["main"] = "./gateway/extension.cjs"
    manifest["imports"] = {"#gateway-jsonc": "./vendor/jsonc-parser/parser.js"}
    manifest["files"] = [*SOURCES, "LICENSE", "README.md"]
    subprocess.run(["cargo", "build", "--locked", "--release", "--manifest-path", "gateway/Cargo.toml",
                    "--target-dir", "gateway/target"], cwd=ROOT, check=True)
    OUTPUT.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=OUTPUT.parent) as tmp:
        temp = Path(tmp)
        stage = temp / "stage"
        for name, source in SOURCES.items():
            dest = stage / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, dest)
        (stage / WORKER).chmod(0o755)
        (stage / "package.json").write_text(json.dumps(manifest, indent=2) + "\n")
        shutil.copyfile(ROOT / "gateway/README.md", stage / "README.md")
        shutil.copyfile(ROOT / "LICENSE", stage / "LICENSE")
        archive = temp / OUTPUT.name
        subprocess.run(["vsce", "package", "--no-dependencies", "--pre-release", "--target", TARGET,
                        "--githubBranch", "latest", "--out", archive], cwd=stage, check=True)
        verify(archive, manifest)
        smoke(archive, temp)
        archive.replace(OUTPUT)
        print(f"{OUTPUT.name} SHA256 {hashlib.sha256(OUTPUT.read_bytes()).hexdigest()}")


if __name__ == "__main__":
    main()
