'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

test('desktop commands require trust and consent, expose bind and remove bind on restart', async t => {
  const commands = new Map();
  const inputs = [];
  const starts = [], warnings = [], masked = [];
  const server = require('./server.cjs');
  const startGateway = async (profiles, ...args) => {
    const proxy = await server.startGateway(profiles, ...args);
    starts.push(profiles);
    return proxy;
  };
  const clipboard = [];
  const errors = [], info = [];
  let selections, consent, prompts = 0;
  const api = {
    workspace: { isTrusted: false }, UIKind: { Desktop: 1 }, ViewColumn: { Beside: 2 },
    env: { uiKind: 1, clipboard: { writeText: value => clipboard.push(value) } },
    commands: { registerCommand: (name, action) => commands.set(name, action) },
    window: {
      showInputBox: ({ prompt, password }) => {
        if (password) masked.push(prompt);
        return inputs.shift();
      },
      showQuickPick: items => { selections = items; return items.at(-2); },
      showWarningMessage: (message, options) => {
        warnings.push({ message, modal: options.modal });
        prompts++;
        return Array.isArray(consent) ? consent.shift() : consent;
      },
      showInformationMessage: message => info.push(message),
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
      if (id === './server.cjs') return { startGateway };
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
    inputs.push('https://127.0.0.1:1/' + id, 'remote-' + id, '', '');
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
  assert.ok(starts.flat().every(p => p.keys.length === 1 && !p.allowKeyFailover));
  await run('stop');
  consent = undefined;
  inputs.push('https://example.test/', 'CANARY_A', 'CANARY_B');
  await run('start');
  assert.equal(prompts, 3);
  assert.match(warnings[2].message, /Both keys.*Only if you configure a verified 429 code.*retry the same request immediately on the other key/);
  assert.doesNotMatch(JSON.stringify(warnings), /CANARY/);
  assert.equal(masked.length, 12);
  assert.equal(starts.length, 2);
  consent = 'Enable sticky failover';
  for (const secondary of ['CANARY_A', 'CANARY_B']) {
    inputs.push('https://example.test/', 'CANARY_A', secondary, 'busy',
      'https://example.test/', 'CANARY_XML', '', '');
    await run('start');
  }
  assert.equal(starts.length, 3);
  assert.deepEqual(starts[2].map(p => [p.keys, p.allowKeyFailover, p.strategy]), [
    [['CANARY_A', 'CANARY_B'], true, 'sticky'], [['CANARY_XML'], false, 'sticky'],
  ]);
  await run('stop');
  inputs.push('https://example.test/', 'CANARY_A', undefined, 'unused');
  await run('start');
  assert.deepEqual(inputs.splice(0), ['unused']);
  assert.equal(starts.length, 3);
  consent = ['Enable binding', 'Enable sticky failover', 'Enable sticky failover'];
  inputs.push('https://example.test/', 'CANARY_A', '', '',
    'https://example.test/', 'CANARY_XML', 'CANARY_XML2', '',
    'https://example.test/', 'CANARY_BIND', 'CANARY_BIND2', 'busy');
  await run('startWithBinding');
  assert.deepEqual(consent, []);
  assert.ok(warnings.every(w => w.modal === true));
  assert.deepEqual(starts[3].map(p => [p.id, p.keys, p.allowKeyFailover]), [
    ['native', ['CANARY_A'], false],
    ['xml', ['CANARY_XML', 'CANARY_XML2'], false],
    ['bind', ['CANARY_BIND', 'CANARY_BIND2'], true],
  ]);
  assert.equal(inputs.length, 0);
  assert.doesNotMatch(JSON.stringify(errors), /CANARY/);
  assert.equal(errors.length, 2);
  const model = JSON.stringify([{ name: 'AI Gateway (bind)', vendor: 'customendpoint',
    apiType: 'chat-completions', apiKey: '${input:chat.lm.secret.CANARY}',
    models: [{ id: 'sample', url: 'http://127.0.0.1:1/profiles/bind/v1/chat/completions' }] }]);
  const replacements = [];
  api.Range = class {};
  api.window.activeTextEditor = {
    document: { uri: {scheme:'file', fsPath:'/tmp/chatLanguageModels.json'}, version:1,
      getText: () => model, positionAt: offset => offset },
    async edit(callback) { callback({ replace: (_, value) => replacements.push(JSON.parse(value)) }); return true; },
  };
  consent = 'Refresh URLs';
  await run('copy');
  await run('refreshUrls');
  assert.deepEqual(replacements, [clipboard.at(-1)]);
  assert.match(info.at(-1), /URLs updated/);
  await run('stop');
  await run('refreshUrls');
  assert.match(info.at(-1), /Start Gateway first/);
  assert.equal(replacements.length, 1);
  assert.doesNotMatch(JSON.stringify({ errors, warnings, info }), /CANARY/);
});
