const assert = require('node:assert/strict');
const { connect } = require('node:net');
const vscode = require('vscode');
const { name, publisher } = require('../package.json');

function listening(port) {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

exports.run = async function run() {
  const extension = vscode.extensions.getExtension(`${publisher}.${name}`);
  assert.ok(extension);
  await extension.activate();
  const commands = await vscode.commands.getCommands(true);
  for (const name of ['configure', 'start', 'stop', 'cancelPendingRetries', 'copyEndpoint', 'copyKey']) {
    assert.ok(commands.includes('rateLimitProxy.' + name), name);
  }

  const clipboard = vscode.env.clipboard;
  const original = await clipboard.readText();
  const config = vscode.workspace.getConfiguration('rateLimitProxy');
  assert.equal(config.inspect('waitBudgetSeconds')?.defaultValue, 80);
  // Use an isolated user profile and a port other than the production default.
  const port = 19427;
  await config.update('port', port, vscode.ConfigurationTarget.Global);
  try {
    await vscode.commands.executeCommand('rateLimitProxy.copyEndpoint');
    assert.equal(await clipboard.readText(), `http://127.0.0.1:${port}/v1/chat/completions`);
    await vscode.commands.executeCommand('rateLimitProxy.copyKey');
    const key = await clipboard.readText();
    assert.match(key, /^[A-Za-z0-9_-]{43}$/);
    await vscode.commands.executeCommand('rateLimitProxy.copyKey');
    assert.equal(await clipboard.readText(), key);
    await vscode.commands.executeCommand('rateLimitProxy.start');
    assert.equal(await listening(port), false, 'a clean profile with no provider credential must not bind');
    await vscode.commands.executeCommand('rateLimitProxy.stop');
    assert.equal(await listening(port), false);
  } finally {
    await clipboard.writeText(original);
  }
  console.log('Extension-host smoke passed: commands, stable local SecretStorage key and start/stop safety.');
};
