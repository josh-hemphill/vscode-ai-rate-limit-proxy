const { test } = require('node:test');
const assert = require('node:assert/strict');
const { conversationHint, conversationHeader } = require('../out/affinity');
const { DispatchQueue } = require('../out/dispatch');

function hint(messages, headers = {}) {
  return conversationHint(headers, Buffer.from(JSON.stringify({ messages })));
}

test('opener fingerprint follows Chat Completions history without relying on per-turn headers', () => {
  const text = 'private prompt';
  const id = hint([{ role: 'user', content: text }], { 'x-request-id': '1' });
  assert.ok(id && !id.includes(text));
  assert.equal(hint([
    { role: 'system', content: 'changing instructions' },
    { role: 'user', content: [{ type: 'text', text }, { type: 'image_url', image_url: 'hidden' }] },
    { role: 'assistant', tool_calls: [] }, { role: 'tool', content: 'output' },
    { role: 'user', content: 'continue' },
  ], { 'x-interaction-id': '2', 'x-client-session-id': 'shared' }), id);
  assert.notEqual(hint([{ role: 'user', content: 'another conversation' }]), id);
  const messages = [{ role: 'user', content: text }];
  for (const invalid of ['', 'x'.repeat(257), 'one, two', 'a,b', 'invalid hint', ['one', 'two']]) {
    assert.equal(hint(messages, { [conversationHeader]: invalid }), id);
  }
  for (const content of ['', '  ', null, [{ type: 'image_url' }], [{ type: 'text', text: 42 }]]) {
    assert.equal(hint([{ role: 'user', content }, ...messages]), undefined);
  }
  for (const payload of ['{}', 'null', 'not JSON', '{"messages":[null]}']) {
    assert.equal(conversationHint({}, Buffer.from(payload)), undefined);
  }
  assert.equal(hint(messages, { 'content-encoding': 'gzip' }), undefined);
  const headers = { [conversationHeader]: 'one-chat' };
  assert.equal(hint(messages, headers), hint([], headers));
  assert.notEqual(hint(messages, headers), id);
});

test('active assignment survives eviction and expiry, idle entries expire and stop clears state', async () => {
  let now = 0;
  const queue = new DispatchQueue(() => now, 3, 1, 100);
  const signal = new AbortController().signal;
  const enter = id => queue.enter(10000, signal, undefined, id);
  const first = await enter('long');
  for (const id of ['b', 'c']) (await enter(id)).release();
  now = 150;
  queue.prune();
  const same = enter('long');
  let granted = false;
  same.then(() => { granted = true; });
  await Promise.resolve();
  assert.equal(granted, false);
  first.release();
  const second = await same;
  assert.equal(second.index, first.index);
  second.release();
  const short = await enter('short');
  short.release();
  const evicted = await enter('long');
  assert.notEqual(evicted.index, first.index);
  evicted.release();
  now += 100;
  const expired = await enter('long');
  assert.notEqual(expired.index, evicted.index);
  expired.release();
  queue.clearAffinity();
  const cleared = await enter('long');
  assert.notEqual(cleared.index, expired.index);
  cleared.release();
});
