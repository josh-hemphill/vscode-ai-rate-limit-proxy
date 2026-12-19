'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const https = require('node:https');
const http = require('node:http');
const { setTimeout: sleep } = require('node:timers/promises');
const { createCertificate, readCertificate } = require('../test/helpers/tls.cjs');
const { startGateway } = require('./server.cjs');
const { inspector, render } = require('./inspector.cjs');
const { worker, maxFrame } = require('./xml.cjs');

const request = { stream: true, model: 'sample', messages: [{ role: 'user', content: 'CANARY_PROMPT' }],
  tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }], tool_choice: 'auto' };
const xml = '<tool_use> name="read_file" id="call_1">{"path":"café"}</tool_use>';
const event = (content, finish_reason = null) =>
  'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason }] }) + '\n\n';
const done = 'data: [DONE]\n\n';
function stream(res, text = xml, end = done) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const bytes = Buffer.from(event(text.slice(0, 5)) + event(text.slice(5), 'stop') + end);
  const split = bytes.indexOf(0xc3) + 1;
  res.write(bytes.subarray(0, split));
  setTimeout(() => res.end(bytes.subarray(split)), 10);
}
function reject(res, code) {
  res.writeHead(429, { 'retry-after': '1', 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { code } }));
}

async function setup(t, reply, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  createCertificate(dir);
  const tls = readCertificate(dir);
  const calls = [];
  const upstream = https.createServer(tls, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ time: performance.now(), body: Buffer.concat(chunks), auth: req.headers.authorization });
    reply(res, calls.length);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const profiles = ['native', 'xml'].map(id => ({ id, auth: 'bearer', localKey: 'CANARY_LOCAL_' + id,
    keys: ['CANARY_REMOTE_' + id], upstream: 'https://127.0.0.1:' + upstream.address().port + '/CANARY_URL',
    retry: { transientCodes: ['busy'], terminalCodes: [], jsonSecondsPath: [] } }));
  const trace = inspector();
  const proxy = await startGateway(profiles, trace, { ca: tls.cert, ...options });
  t.after(() => proxy.stop());
  const send = (mode = 'xml', body = request, signal = AbortSignal.timeout(6000), headers = {}) =>
    fetch(proxy.endpoint.replace('/native/', '/' + mode + '/'), {
      method: 'POST', signal, body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
      headers: { authorization: 'Bearer CANARY_LOCAL_' + mode, 'content-type': 'application/json', ...headers },
    });
  return { calls, trace, send, dir, proxy };
}

test('verified 429 → fragmented XML → one call → reverse history', async t => {
  let spawns = 0, rejectedAt;
  const { send, trace, calls } = await setup(t, (res, i) => {
    if (i === 1) { rejectedAt = performance.now(); return reject(res, 'busy'); }
    if (i === 2) assert.equal(spawns, 0);
    stream(res, i === 2 ? xml : 'finished');
  }, { run(frame, signal) {
    spawns++;
    assert.doesNotMatch(JSON.stringify(frame), /CANARY/);
    return worker(frame, signal);
  } });
  const response = await send('xml', request, undefined, { 'content-encoding': 'identity' });
  assert.equal(response.status, 200);
  const frames = (await response.text()).split('\n\n');
  assert.deepEqual(frames.slice(2), ['data: [DONE]', '']);
  const [delta, finish] = frames.slice(0, 2).map(f => JSON.parse(f.slice(6)).choices[0]);
  assert.equal(finish.finish_reason, 'tool_calls');
  assert.deepEqual(finish.delta, {});
  const call = { index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"café"}' } };
  assert.deepEqual(delta.delta.tool_calls, [call]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.equal(calls[1].auth, 'Bearer CANARY_REMOTE_xml');
  const elapsed = calls[1].time - rejectedAt;
  assert.ok(elapsed >= 1000);
  t.diagnostic('2 identical attempts, ' + elapsed + ' ms since 429, call_1 and DONE');
  const sent = JSON.parse(calls[0].body);
  assert.equal(sent.tools, undefined);
  assert.equal(sent.tool_choice, undefined);
  assert.match(sent.messages[0].content, /read_file/);
  const [row] = trace.snapshot();
  assert.deepEqual([row.mode,row.attempts,row.retry,row.status,row.state,row.done], ['XML',2,'Verified 429',200,'Complete',true]);
  assert.ok(row.elapsed >= 1000);
  assert.doesNotMatch(JSON.stringify(row) + render([row]), /CANARY/);
  const messages = [...request.messages, { role: 'assistant', tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: 'result' }];
  assert.match(await (await send('xml', { ...request, messages })).text(), /finished/);
  assert.deepEqual(JSON.parse(calls[2].body).messages.slice(-2).map(m => m.content),
    [xml, '<tool_result> name="read_file" id="call_1">\nresult\n</tool_result>']);
  assert.equal(spawns, 1);
});

for (const code of ['unknown', 'busy']) test('relay ' + code + ' 429 intact within retry cap', async t => {
  const { send, calls } = await setup(t, res => reject(res, code));
  const response = await send();
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '1');
  assert.equal(await response.text(), JSON.stringify({ error: { code } }));
  assert.equal(calls.length, code === 'busy' ? 2 : 1);
});

test('fail closed on malformed, duplicate, unlisted, truncated and oversized output', async t => {
  const { send, calls } = await setup(t, (res, i) => {
    const samples = [xml.slice(0, -1), xml + xml, xml.replace('read_file', 'write'), xml, 'a'.repeat(4096), xml];
    stream(res, samples[i - 1], i === 4 ? '' : i === 6 ? ' ' + done : done);
  }, { limits: { bodyBytes: 2048 } });
  for (let i = 1; i <= 6; i++) {
    const response = await send();
    assert.equal(response.status, 502);
    assert.doesNotMatch(await response.text(), /tool_calls|data:|CANARY/);
    assert.equal(calls.length, i);
  }
  assert.throws(() => worker({ text: 'x'.repeat(maxFrame) }, new AbortController().signal));
});

test('Host, Origin and foreign key rejected with zero attempts', async t => {
  const { send, calls, proxy, trace } = await setup(t, res => res.end());
  const req = http.request(proxy.endpoint, { method: 'POST', headers: { host: 'wrong', authorization: 'Bearer CANARY_LOCAL_native' } });
  req.end();
  const [res] = await once(req, 'response');
  res.resume();
  assert.equal(res.statusCode, 404);
  assert.equal((await send('xml', request, undefined, { origin: 'https://example.org' })).status, 404);
  assert.equal((await send('xml', request, undefined, { authorization: 'Bearer CANARY_LOCAL_native' })).status, 401);
  assert.equal(calls.length, 0);
  const missing = await fetch(proxy.endpoint, { method: 'POST' });
  assert.equal(missing.status, 401);
  assert.deepEqual(trace.snapshot().map(r => r.attempts), [0,0,0,0]);
  assert.equal(calls.length, 0);
});

async function until(condition) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await sleep(10);
  }
  assert.fail('condition not met within 2 seconds');
}

test('abort cancels upstream and IPC, timed-out worker leaves native streaming live', async t => {
  let closed = false, pending, spawns = 0;
  const { dir, send, trace, calls } = await setup(t, (res, i) => {
    if (i === 1) {
      res.once('close', () => { closed = true; });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': waiting\n\n');
    } else if (i === 4) {
      pending = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(event('early'));
    } else stream(res);
  }, { run(frame, signal) {
    spawns++;
    return worker(frame, signal, join(dir, 'hung'), spawns === 1 ? 5000 : 500);
  } });
  // No descendants. PID existence verifies actual termination on Linux.
  writeFileSync(join(dir, 'hung'), '#!/bin/sh\necho $$ > "$0.pid"\nexec /bin/sleep 30\n', { mode: 0o700 });
  const pid = join(dir, 'hung.pid');
  for (const ready of [() => calls.length === 1, () => existsSync(pid) && readFileSync(pid).length]) {
    const controller = new AbortController();
    const result = send('xml', request, controller.signal);
    await until(ready);
    controller.abort();
    await assert.rejects(result, { name: 'AbortError' });
    await until(() => trace.snapshot()[0].state === 'Cancelled');
    await until(() => closed);
  }
  const gone = () => !existsSync('/proc/' + readFileSync(pid, 'utf8').trim());
  await until(gone);
  rmSync(pid);
  assert.equal((await send()).status, 502);
  assert.ok(existsSync(pid));
  await until(gone);
  const reader = (await send('native')).body.getReader();
  const first = await reader.read();
  assert.equal(Buffer.from(first.value).toString(), event('early'));
  assert.equal(pending.writableEnded, false);
  pending.end(done);
  while (!(await reader.read()).done) { /* drain */ }
  assert.equal(spawns, 2);
  assert.equal(calls.length, 4);
});

test('inspector retains 100 rows, evicts oldest, clears and omits free text', () => {
  const trace = inspector();
  for (let id = 1; id <= 101; id++) {
    trace.onEvent({ requestId: id, kind: 'response', source: 'local', status: 400,
      profile: 'CANARY_URL', detail: '<script>CANARY_KEY</script>' });
    if (id === 100) assert.equal(trace.snapshot().length, 100);
  }
  const late = requestId => trace.onEvent({ requestId, kind: 'response', source: 'local', status: 502 });
  late(1);
  const rows = trace.snapshot();
  assert.equal(rows.length, 100);
  assert.equal(rows.at(-1).id, 2);
  assert.equal(rows[0].id, 101);
  assert.match(render(rows), /default-src 'none'/);
  assert.doesNotMatch(JSON.stringify(rows) + render(rows), /CANARY|<script/);
  trace.onEvent({ requestId: 102, kind: 'accepted', profile: 'xml' });
  trace.onAttempt(102, 1);
  trace.clear();
  late(102);
  assert.deepEqual(trace.snapshot(), []);
  late(103);
  assert.equal(trace.snapshot()[0].id, 103);
});

test('native disconnect after first event cannot trigger replay or conversion', async t => {
  let upstream;
  const { send, trace, calls } = await setup(t, res => {
    upstream = res;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(event('hello'));
  }, { run: () => assert.fail('native started XML worker') });
  const reader = (await send('native')).body.getReader();
  assert.equal((await reader.read()).done, false);
  upstream.destroy();
  await assert.rejects(reader.read());
  await until(() => trace.snapshot()[0].done);
  assert.equal(trace.snapshot()[0].state, 'Interrupted');
  assert.equal(calls.length, 1);
});

test('oversized worker output is killed before decoding and upload cap prevents dispatch', async t => {
  const { dir, send, calls } = await setup(t, res => res.end(), { limits: { bodyBytes: 1024 } });
  const compressed = require('node:zlib').gzipSync(JSON.stringify(request));
  const response = await send('xml', compressed, undefined, { 'content-encoding': 'gzip' });
  assert.equal(response.status, 400);
  assert.equal(calls.length, 0);
  const binary = join(dir, 'overflow');
  writeFileSync(binary, '#!/bin/sh\nexec /usr/bin/head -c 8388609 /dev/zero\n', { mode: 0o700 });
  await assert.rejects(worker({}, new AbortController().signal, binary), /XML conversion failed/);
  assert.equal((await send('xml', { ...request, extra: 'z'.repeat(1024) })).status, 413);
  assert.equal(calls.length, 0);
});
