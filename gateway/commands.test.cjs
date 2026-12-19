'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

test('desktop commands require trust and consent, expose bind and remove bind on restart', async t => {
  const commands = new Map();
  const inputs = [];
  const clipboard = [];
  const errors = [];
  let selections, consent, prompts = 0;
  const api = {
    workspace: { isTrusted: false }, UIKind: { Desktop: 1 }, ViewColumn: { Beside: 2 },
    env: { uiKind: 1, clipboard: { writeText: value => clipboard.push(value) } },
    commands: { registerCommand: (name, action) => commands.set(name, action) },
    window: {
      showInputBox: () => inputs.shift(),
      showQuickPick: items => { selections = items; return items.at(-2); },
      showWarningMessage: () => { prompts++; return consent; },
      showErrorMessage: message => errors.push(message),
      showOpenDialog: () => [{ scheme: 'file', fsPath: '/unused' }],
      createWebviewPanel: () => ({ webview: {}, onDidDispose() {}, dispose() {}, reveal() {} }),
    },
  };
  // This file runs in its own Node test process. Restore the loader before
  // activation so the listener and all other imports use their real modules.
  const original = Module._load;
  let extension;
  try {
    Module._load = function (id, ...args) {
      return id === 'vscode' ? api : original.call(this, id, ...args);
    };
    extension = require('./extension.cjs');
  } finally { Module._load = original; }
  const subscriptions = [];
  extension.activate({ subscriptions });
  t.after(async () => {
    await extension.deactivate();
    for (const sub of subscriptions) sub.dispose?.();
  });
  const run = command => commands.get('aiGateway.' + command)();
  await run('startWithBinding');
  assert.equal(errors.length, 1);
  assert.equal(prompts, 0);
  api.workspace.isTrusted = true;
  await run('startWithBinding');
  assert.equal(prompts, 1);
  consent = 'Enable binding';
  for (const id of ['native', 'xml', 'bind', 'native', 'xml']) {
    inputs.push('https://127.0.0.1:1/' + id, 'remote-' + id, '');
  }
  await run('startWithBinding');
  assert.equal(prompts, 2);
  await run('copy');
  assert.match(clipboard[0], /^http:\/\/127\.0\.0\.1:\d+\/profiles\/bind\/v1\/chat\/completions$/);
  assert.equal((await fetch(clipboard[0], { method: 'POST' })).status, 401);
  await run('stop');
  await assert.rejects(fetch(clipboard[0]));
  await run('start');
  await run('copy');
  assert.deepEqual(selections, ['native URL', 'native local key', 'xml URL', 'xml local key']);
  assert.equal(inputs.length, 0);
  assert.equal(errors.length, 1);
});
