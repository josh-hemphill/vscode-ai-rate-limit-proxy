# Publishing

Extension ID: `jo-hemphill.ai-rate-limit-proxy`. This extension uses the
[AI Endpoint Normalizer release flow](https://github.com/josh-hemphill/vscode-ai-normalizer/blob/latest/docs/PUBLISHING.md)
and produces a single VSIX. It runs on the VS Code Node extension host.

## Release

1. Run **Actions → Release prep** on the default `latest` branch with the next
   numeric version. The workflow opens a PR with the updated version and
   changelog. The local equivalent is `pnpm run release:prep 0.1.1`.
2. Review and merge the PR. For the initial version, the manifest and
   changelog already contain `0.1.0`.
3. Tag the reviewed commit with the matching `vX.Y.Z` tag and push the tag.
   The release workflow checks the tag and changelog, runs the tests, and
   attaches `ai-rate-limit-proxy.vsix` to a GitHub pre-release.
4. If registry publishing is enabled, the **marketplace** environment job
   publishes that same artifact to Visual Studio Marketplace and Open VSX.

As in the Normalizer, packages are marked **pre-release**. Use plain
`major.minor.patch` versions. The pre-release designation is set by the
packaging command. CI runs the tests and a VS Code extension-host smoke
check on the minimum supported version and stable.

## Enable registry publishing

Publishing is initially disabled. In the GitHub repository's **marketplace**
environment, configure two secrets with access to the `jo-hemphill` publisher
and namespace.

| Secret | Purpose |
| --- | --- |
| `VSCE_PAT` | Visual Studio Marketplace token with Marketplace Manage scope |
| `OVSX_PAT` | Open VSX publishing token |
| `VSIX_SIGNING_PFX_BASE64` | Optional base64-encoded PFX certificate |
| `VSIX_SIGNING_PFX_PASSWORD` | Passphrase required when the optional PFX is used |

Declare the approved distribution license in `package.json` for Open VSX.
Include the corresponding `LICENSE` file when the license calls for it.
The [Open VSX licensing FAQ](https://www.eclipse.org/legal/open-vsx-registry-faq/#licensing)
describes this requirement. Set `PUBLISH_REGISTRIES` to `true` after
the license and both registry credentials are configured. The workflow uses optional PFX signing
for the Marketplace publish. GitHub and Open VSX receive the packaged VSIX.
Use environment-level secrets. Keep publisher credentials out of Git.

## Local package

Run `pnpm run package:pre-release` with Node 24 and the pnpm version in
`package.json`. Inspect `artifacts/ai-rate-limit-proxy.vsix` with `unzip -l`.
