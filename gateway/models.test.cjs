'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { plan, refreshUrls } = require('./models.cjs');
const url = (id, port = 1111) => 'http://127.0.0.1:' + port + '/profiles/' + id + '/v1/chat/completions';
const routes = new Map(['native','xml','bind'].map(id => [id, url(id, 22222)]));
function group(id) {
  return {
    name: 'AI Gateway (' + id + ')', vendor: 'customendpoint', apiType: 'chat-completions',
    apiKey: '${input:chat.lm.secret.CANARY-' + id + '}',
    models: [{ id: 'one', url: url(id), toolCalling: true }, { id: 'two', url: url(id), maxOutputTokens: 4096 }],
  };
}
const unrelated = { ...group('xml'), name: 'AI Normalizer', apiKey: 'CANARY_FOREIGN' };
const source = '[ // 🌍 keep ' + url('native') + '\r\n' + JSON.stringify(unrelated) + ',\r\n' +
  [...routes.keys()].map(id => JSON.stringify(group(id), null, 2).replaceAll('\n','\r\n')).join(',\r\n') + ', /* end */ ]';
function fixture(text = source) {
  const messages = [];
  const doc = { uri: { scheme: 'file', fsPath: '/tmp/chatLanguageModels.json' },
    version: 1, getText: () => text, positionAt: offset => offset };
  const editor = { document: doc, attempts: 0, async edit(callback) {
    this.attempts++;
    const edits = [];
    callback({ replace: (range, value) => edits.push({ ...range, value }) });
    for (const { start, end, value } of edits.sort((a,b) => b.start - a.start)) {
      text = text.slice(0, start) + value + text.slice(end);
    }
    return true;
  } };
  const window = {
    activeTextEditor: editor,
    showWarningMessage: (...args) => { messages.push(args); return 'Refresh URLs'; },
    showErrorMessage: m => messages.push(m),
    showInformationMessage: m => messages.push(m),
  };
  const api = { window, Range: class { constructor(start, end) { Object.assign(this, { start, end }); } } };
  return { messages, doc, window, editor, run: (valid = true) => refreshUrls(api, routes, () => valid) };
}

test('one approved edit preserves JSONC, unrelated endpoints and secret references, then no-op', async () => {
  const f = fixture();
  await f.run();
  assert.equal(f.editor.attempts, 1);
  assert.equal(f.messages[0][1].modal, true);
  assert.equal(f.messages[0][1].detail, [...routes.values()].join('\n'));
  const boundary = source.indexOf(',\r\n{');
  assert.equal(f.doc.getText(), source.slice(0, boundary) + source.slice(boundary).replaceAll(':1111/', ':22222/'));
  assert.deepEqual(plan(f.doc.getText(), routes), []);
  await f.run();
  assert.equal(f.editor.attempts, 1);
  assert.doesNotMatch(JSON.stringify(f.messages), /CANARY/);
});

test('inactive routes and unrelated providers stay untouched', () => {
  assert.equal(plan(source, new Map([['xml', routes.get('xml')]])).length, 2);
  assert.deepEqual(plan(JSON.stringify([unrelated]), routes), []);
});

test('malformed or ambiguous groups reject the entire edit without leaking file contents', async () => {
  const xml = group('xml');
  const model = xml.models[0];
  const invalid = [source.slice(0,-1), '{}', source.replace('"id": "one"', '"id": "one", "id": "two"'),
    JSON.stringify([xml, xml]), JSON.stringify([xml, { ...unrelated, apiKey: xml.apiKey }]),
    ...[{vendor:'other'}, {apiType:'responses'}, {apiKey:'CANARY_CLEAR'}, {models:[]},
      ...[url('native'), 'https://CANARY.invalid/', url('xml') + '?CANARY', url('xml') + '#fragment']
        .map(url => ({ models: [{ ...model, url }] }))].map(patch => JSON.stringify([group('native'), {...xml,...patch}]))];
  for (const text of invalid) {
    const f = fixture(text);
    await f.run();
    assert.equal(f.editor.attempts, 0);
    assert.match(f.messages[0], /Cannot refresh/);
    assert.doesNotMatch(JSON.stringify(f.messages), /CANARY/);
  }
});

test('cancel, stale editor, changed file, closed document and ended session cannot apply', async () => {
  for (const action of ['cancel','switch','version','close','stop']) {
    const f = fixture();
    f.window.showWarningMessage = () => {
      if (action === 'cancel') return;
      if (action === 'switch') f.window.activeTextEditor = undefined;
      if (action === 'version') f.doc.version++;
      if (action === 'close') f.doc.isClosed = true;
      return 'Refresh URLs';
    };
    await f.run(action !== 'stop');
    assert.equal(f.editor.attempts, 0);
  }
});

test('reject nonlocal or wrong file and report failed edits without success', async () => {
  for (const patch of [{ scheme: 'untitled' }, { fsPath: '/tmp/settings.json' }]) {
    const f = fixture();
    Object.assign(f.doc.uri, patch);
    await f.run();
    assert.equal(f.editor.attempts, 0);
    assert.match(f.messages[0], /Open your local/);
  }
  const f = fixture();
  f.editor.edit = async () => false;
  await f.run();
  assert.match(f.messages.at(-1), /Cannot refresh/);
});
