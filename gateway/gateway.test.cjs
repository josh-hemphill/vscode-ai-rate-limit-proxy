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
    calls.push({ time: performance.now(), body: Buffer.concat(chunks), hint: req.headers['x-rate-limit-proxy-conversation-id'], auth: req.headers.authorization });
    reply(res, calls.length);
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const profiles = (options.binder ? ['native', 'xml', 'bind'] : ['native', 'xml']).map(id => ({ id, auth: 'bearer', localKey: 'CANARY_LOCAL_' + id,
    keys: ['CANARY_REMOTE_' + id], upstream: 'https://127.0.0.1:' + upstream.address().port + '/CANARY_URL',
    retry: { transientCodes: ['busy'], terminalCodes: [], jsonSecondsPath: [] } }));
  if (options.pool) for (const profile of profiles) {
    profile.keys.push('CANARY_SECOND_' + profile.id);
    profile.allowKeyFailover = true;
  }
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
  const [first, second] = row.history;
  assert.deepEqual(row.history.map(a => [a.slot, a.status]), [[1,429],[1,200]]);
  assert.ok(first.at <= first.verifiedAt && first.verifiedAt <= second.at && second.at <= row.elapsed);
  assert.ok(first.cooldown > 0 && first.cooldown <= 1000);
  assert.ok(second.at - first.verifiedAt >= first.cooldown - 20);
  assert.ok(render([row]).includes('(' + (second.at - first.verifiedAt) + ' ms after 429)'));
  assert.match(render([row]), /Same-key retry · Slot 1/);
  assert.equal(row.previousSlot, undefined);
  assert.doesNotMatch(render([row]), /→/);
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

const bindRequest = {
  ...request, messages: [{ role: 'user', content: 'Read sample.txt' }],
  tools: [{ type: 'function', function: { name: 'read_file', description: 'SCHEMA_CANARY',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }],
};
const plan = 'PLAN: PRIVATE_CANARY read sample.txt';
const bound = { name: 'read_file', arguments: { path: 'sample.txt' } };

function readCall(text) {
  const frames = text.split('\n\n');
  assert.deepEqual(frames.slice(2), ['data: [DONE]', '']);
  const [start, finish] = frames.slice(0, 2).map(frame => JSON.parse(frame.slice(6)).choices[0]);
  assert.equal(start.delta.tool_calls.length, 1);
  assert.equal(start.delta.content, undefined);
  assert.equal(finish.finish_reason, 'tool_calls');
  assert.deepEqual(finish.delta, {});
  const [call] = start.delta.tool_calls;
  assert.match(call.id, /^call_[a-f0-9-]+$/);
  assert.equal(call.type, 'function');
  assert.equal(call.function.name, bound.name);
  assert.deepEqual(JSON.parse(call.function.arguments), bound.arguments);
  return call;
}

test('bind after confirmed retry, then forward only prose history and return an explicit final', async t => {
  let rejectedAt, upstreamResponse;
  const binds = [];
  const binder = { drain() {}, async run(payload) {
    assert.equal(upstreamResponse.writableEnded, true);
    binds.push(payload);
    return bound;
  } };
  const { send, calls, trace } = await setup(t, (res, i) => {
    if (i === 1) { rejectedAt = performance.now(); return reject(res, 'busy'); }
    if (i === 2) upstreamResponse = res;
    stream(res, i === 2 ? plan : 'FINAL: Finished');
  }, { binder });
  const response = await send('bind', bindRequest);
  assert.equal(response.status, 200);
  const text = await response.text();
  const call = readCall(text);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, calls[1].body);
  const elapsed = calls[1].time - rejectedAt;
  assert.ok(elapsed >= 1000);
  assert.equal(binds.length, 1);
  assert.match(binds[0].messages[1].content, /PRIVATE_CANARY/);
  assert.doesNotMatch(JSON.stringify(binds), /CANARY_REMOTE|CANARY_LOCAL/);
  assert.equal(trace.snapshot()[0].mode, 'Bind');
  assert.equal(trace.snapshot()[0].attempts, 2);
  t.diagnostic('429 → retry after ' + elapsed + ' ms → upstream finish → one bind → one call');
  const messages = [...bindRequest.messages, { role: 'assistant', tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: 'result text' }];
  const final = await (await send('bind', { ...bindRequest, messages })).text();
  assert.match(final, /"content":"Finished"/);
  assert.match(final, /"finish_reason":"stop"/);
  assert.doesNotMatch(final, /tool_calls/);
  assert.equal(binds.length, 1);
  assert.equal(calls.length, 3);
  for (const attempt of calls) {
    assert.equal(attempt.auth, 'Bearer CANARY_REMOTE_bind');
    assert.doesNotMatch(attempt.body.toString(), /tool_choice|tools|tool_calls|read_file|SCHEMA_CANARY|call_|arguments/);
  }
  assert.equal(JSON.parse(calls[2].body).messages.at(-1).content, 'Action result: result text');
  assert.doesNotMatch(text + final + JSON.stringify(trace.snapshot()) + render(trace.snapshot()), /CANARY/);
});

test('bind denies missing/foreign keys, rejects unsupported schema and preserves terminal 429', async t => {
  let binds = 0;
  const binder = { drain() {}, run() { binds++; } };
  const { send, calls } = await setup(t, res => reject(res, 'insufficient_quota'), { binder });
  for (const authorization of ['', 'Bearer CANARY_LOCAL_native']) {
    assert.equal((await send('bind', bindRequest, undefined, { authorization })).status, 401);
  }
  assert.equal((await send('bind', request)).status, 502);
  assert.equal(calls.length, 0);
  const response = await send('bind', bindRequest);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '1');
  assert.equal(calls.length, 1);
  assert.equal(binds, 0);
});

test('bind fails closed on missing marker, ambiguous prose, unknown tool, wrong arguments and unavailable model', async t => {
  let binds = 0;
  const binder = { drain() {}, run() {
    if (++binds === 1) return { ...bound, name: 'unlisted' };
    if (binds === 2) return { ...bound, arguments: { path: 123 } };
    throw new Error('PRIVATE_CANARY');
  } };
  const { send, calls, trace } = await setup(t, (res, i) => {
    stream(res, i === 2 ? 'FINAL: PLAN: PRIVATE_CANARY' : plan, i === 1 ? '' : done);
  }, { binder });
  for (let i = 1; i <= 5; i++) {
    const response = await send('bind', bindRequest);
    assert.equal(response.status, 502);
    assert.doesNotMatch(await response.text(), /CANARY|tool_calls|data:/);
    assert.equal(calls.length, i);
    assert.equal(binds, Math.max(0, i - 2));
  }
  assert.doesNotMatch(render(trace.snapshot()), /CANARY/);
  const native = await send('native');
  assert.equal(native.status, 200);
  assert.match(await native.text(), /\[DONE\]/);
  assert.equal(binds, 3);
});

test('client cancellation reaches binder without replay', async t => {
  let signal, binds = 0;
  const binder = { drain() {}, async run(payload, current) {
    binds++;
    signal = current;
    await sleep(3000, undefined, { signal });
  } };
  const { send, calls, trace } = await setup(t, res => stream(res, plan), { binder });
  const controller = new AbortController();
  const result = send('bind', bindRequest, controller.signal);
  await until(() => signal);
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
  await until(() => signal.aborted && trace.snapshot()[0].state === 'Cancelled');
  assert.equal(calls.length, 1);
  assert.equal(binds, 1);
});

test('local runtime rejects wrong digest and oversized Unix socket output', async t => {
  const { localBinder, exchange } = require('./llama.cjs');
  const dir = mkdtempSync(join(tmpdir(), 'bind-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fake.gguf');
  writeFileSync(file, 'invalid');
  const signal = AbortSignal.timeout(5000);
  await assert.rejects(localBinder(file, file).run({}, signal), /Local binder unavailable/);
  const socket = join(dir, 'test.sock');
  const server = http.createServer((req, res) => res.end(JSON.stringify('a'.repeat(256 * 1024))));
  server.listen(socket);
  await once(server, 'listening');
  t.after(() => server.close());
  await assert.rejects(exchange(socket, signal, {}), /Local binder unavailable/);
});

if (process.env.GATEWAY_OFFLINE_SMOKE === '1') {
  test('offline real llama binds a synthetic plan through the listener', { timeout: 75000 }, async t => {
    const { localBinder } = require('./llama.cjs');
    const binder = localBinder(process.env.GATEWAY_ARCHIVE, process.env.GATEWAY_MODEL);
    const { send, calls, proxy } = await setup(t, res =>
      stream(res, 'PLAN: Read the file sample.txt using read_file with path sample.txt'), { binder });
    const response = await send('bind', bindRequest, AbortSignal.timeout(70000));
    assert.equal(response.status, 200);
    readCall(await response.text());
    assert.equal(calls.length, 1);
    await proxy.stop();
    t.diagnostic('One HTTPS plan → offline llama → read_file(sample.txt) → DONE, listener and binder stopped');
  });
}

test('sticky hint overrides opener, moves after verified 429 and stays on the new slot', async t => {
  const { send, calls, trace } = await setup(t, (res, i) => {
    if (i === 3) return reject(res, 'busy');
    stream(res, 'ok');
  }, { pool: true });
  const headers = { 'x-rate-limit-proxy-conversation-id': 'CANARY_HINT' };
  for (const content of ['one', 'two', 'three', 'four']) {
    const body = { ...request, messages: [{ role: 'user', content: 'CANARY_' + content }] };
    assert.match(await (await send('native', body, undefined, headers)).text(), /DONE/);
    // Let the first key recover so sticking to slot two cannot be explained by cooldown.
    if (content === 'three') {
      const finished = performance.now();
      await sleep(1100);
      const elapsed = performance.now() - finished;
      assert.ok(elapsed >= 1000);
      t.diagnostic('After failover response, waited ' + elapsed + ' ms before same-chat turn (1000 ms cooldown)');
    }
  }
  assert.match(await (await send('native', request, undefined, {
    'x-rate-limit-proxy-conversation-id': 'CANARY_OTHER',
  })).text(), /DONE/);
  assert.match(await (await send('xml', request, undefined, headers)).text(), /DONE/);
  assert.deepEqual(calls.map(c => c.auth), ['REMOTE_native', 'REMOTE_native', 'REMOTE_native',
    'SECOND_native', 'SECOND_native', 'REMOTE_native', 'REMOTE_xml'].map(k => 'Bearer CANARY_' + k));
  assert.deepEqual(calls[2].body, calls[3].body);
  assert.ok(calls.every(c => c.hint === undefined));
  const rows = trace.snapshot();
  assert.deepEqual([rows[3].previousSlot, rows[3].slot, rows[3].attempts], [1, 2, 2]);
  assert.match(render(rows), /1 → 2/);
  assert.deepEqual(rows[3].history.map(a => [a.slot, a.status]), [[1,429],[2,200]]);
  assert.match(render(rows), /Failover · Slot 2/);
  assert.doesNotMatch(JSON.stringify(rows) + render(rows), /CANARY/);
});

for (const mode of ['xml', 'bind']) {
  test(mode + ' retries transformed bytes on the other key before local conversion', async t => {
    let binds = 0;
    const binder = { drain() {}, async run() { binds++; return bound; } };
    const { send, calls } = await setup(t, (res, i) => {
      if (i === 1) return reject(res, 'busy');
      stream(res, mode === 'bind' ? plan : xml);
    }, { pool: true, binder });
    const text = await (await send(mode, mode === 'bind' ? bindRequest : request)).text();
    if (mode === 'bind') readCall(text);
    else assert.match(text, /call_1/);
    assert.equal(binds, mode === 'bind' ? 1 : 0);
    assert.deepEqual(calls.map(c => c.auth), ['Bearer CANARY_REMOTE_' + mode, 'Bearer CANARY_SECOND_' + mode]);
    assert.deepEqual(calls[0].body, calls[1].body);
  });
}

test('pool preserves unknown, terminal and second verified 429s without a hint', async t => {
  const replies = ['unknown', 'insufficient_quota', 'busy', 'busy'].map((code, i) => ({
    body: JSON.stringify({ error: { code }, attempt: i + 1 }), delay: String(i + 1),
  }));
  const { send, calls, trace } = await setup(t, (res, i) => {
    const { body, delay } = replies[i - 1];
    res.writeHead(429, { 'retry-after': delay, 'content-type': 'application/json' });
    res.end(body);
  }, { pool: true });
  for (const count of [1, 2, 4]) {
    const response = await send('native', {});
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), replies[count - 1].delay);
    assert.equal(await response.text(), replies[count - 1].body);
    assert.equal(calls.length, count);
  }
  assert.deepEqual(calls.map(c => c.auth), ['REMOTE', 'SECOND', 'REMOTE', 'SECOND'].map(k => 'Bearer CANARY_' + k + '_native'));
  const [row] = trace.snapshot();
  assert.deepEqual([row.previousSlot, row.slot, row.status, row.attempts], [1, 2, 429, 2]);
  assert.match(render([row]), /1 → 2/);
  assert.match(render([row]), /No hint/);
  assert.deepEqual(row.history.map(a => [a.slot, a.status, Math.round(a.cooldown / 1000)]), [[1,429,3],[2,429,4]]);
  assert.equal(render([row]).match(/Verified 429/g).length, 2);
  for (const other of trace.snapshot().slice(1)) {
    assert.equal(other.history.length, 1);
    assert.equal(other.history[0].status, 429);
    assert.doesNotMatch(render([other]), /Verified|Failover|Same-key/);
  }
});

test('verified rejection outside budget and subsequent local 429 do not imply replay', async t => {
  const { send, calls, trace } = await setup(t, res => {
    res.writeHead(429, { 'retry-after': '3600', 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'busy' } }));
  }, { limits: { budgetMs: 6000 } });
  for (let i = 0; i < 2; i++) {
    const response = await send();
    assert.equal(response.status, 429);
    await response.text();
  }
  assert.equal(calls.length, 1);
  const [local, remote] = trace.snapshot();
  assert.deepEqual([local.attempts, local.state, local.history], [0, 'Rejected', []]);
  assert.deepEqual([remote.attempts, remote.state, remote.history.length], [1, 'Rate limited', 1]);
  assert.match(render([remote]), /Verified 429 · Cooldown/);
  assert.doesNotMatch(render([local, remote]), /Same-key|Failover|CANARY/);
});

test('inspector isolates pending, cancelled and locally failed attempts', () => {
  const trace = inspector();
  const emit = (requestId, kind, data) => trace.onEvent({ requestId, kind, ...data, detail: 'CANARY' });
  for (const id of [1,2]) {
    emit(id, 'accepted');
    trace.onAttempt(id, id);
  }
  const before = trace.snapshot();
  emit(1, 'cooldown', { waitMs: Infinity });
  emit(2, 'response', { source: 'local', status: 502 });
  assert.equal(before[1].history[0].status, undefined);
  const pending = trace.snapshot();
  assert.match(render(pending), /Cooldown Unbounded/);
  assert.equal(pending[1].status, undefined);
  pending[1].history[0].slot = 99;
  emit(1, 'cancelled');
  trace.onFinish(1);
  trace.onAttempt(1, 2);
  emit(1, 'response', { source: 'local', status: 400 });
  const [failed, cancelled] = trace.snapshot();
  assert.deepEqual([failed.status, failed.history[0].status, failed.history[0].slot], [502, undefined, 2]);
  assert.deepEqual([cancelled.state, cancelled.attempts, cancelled.history[0].slot], ['Cancelled', 1, 1]);
  assert.doesNotMatch(JSON.stringify([failed,cancelled]) + render([failed,cancelled]), /CANARY|Failover|Same-key/);
});

test('an unverified second 429 preserves only the first slot’s verified cooldown', async t => {
  const { send, trace, calls } = await setup(t, (res, i) =>
    reject(res, i === 1 ? 'busy' : 'unknown'), { pool: true });
  const response = await send('native', {});
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: { code: 'unknown' } });
  assert.equal(calls.length, 2);
  const [row] = trace.snapshot();
  assert.deepEqual(row.history.map(a => [a.slot, a.status]), [[1,429],[2,429]]);
  assert.ok(row.history[0].cooldown > 0);
  assert.equal(row.history[1].cooldown, undefined);
  const html = render([row]);
  assert.equal(html.match(/Verified 429/g).length, 1);
  assert.match(html, /Start · Slot 1 .*Verified 429 .*\nFailover · Slot 2 .*HTTP 429/);
});
