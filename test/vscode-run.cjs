const path = require('node:path');
const { mkdtemp, mkdir, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { runTests } = require('@vscode/test-electron');
const { createCertificate } = require('./helpers/tls.cjs');

async function main() {
  const extensionDevelopmentPath = path.resolve(__dirname, '..');
  const temp = await mkdtemp(path.join(tmpdir(), 'ai-proxy-vscode-tests-'));
  const profile = path.join(temp, 'profile');
  const workspace = path.join(temp, 'workspace');
  const runtimeDir = path.join(temp, 'run');
  try {
    await Promise.all([
      mkdir(path.join(profile, 'User'), { recursive: true }),
      mkdir(workspace),
      mkdir(runtimeDir, { mode: 0o700 }),
    ]);
    await writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
      'telemetry.telemetryLevel': 'off',
      'workbench.startupEditor': 'none',
      'security.workspace.trust.enabled': false,
      'update.mode': 'none',
    }));
    const { cert } = createCertificate(temp);
    const runEnv = { COPILOT_HOME: path.join(temp, 'copilot'), RATE_LIMIT_PROXY_TEST_CERT_DIR: temp };
    // Node reads the CA file when the host process starts.
    process.env.NODE_EXTRA_CA_CERTS = cert;
    if (process.platform === 'linux') runEnv.XDG_RUNTIME_DIR = runtimeDir;
    await runTests({
      vscodeExecutablePath: process.env.VSCODE_EXECUTABLE_PATH,
      version: process.env.VSCODE_TEST_VERSION || '1.148.0',
      extensionDevelopmentPath,
      extensionTestsPath: path.join(__dirname, 'vscode-host.cjs'),
      extensionTestsEnv: runEnv,
      launchArgs: [
        '--user-data-dir', profile, '--extensions-dir', path.join(temp, 'extensions'),
        '--skip-welcome', '--disable-gpu',
        ...(process.platform === 'linux' ? ['--ozone-platform=x11', '--disable-chromium-sandbox'] : []),
        workspace,
      ],
    });
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
