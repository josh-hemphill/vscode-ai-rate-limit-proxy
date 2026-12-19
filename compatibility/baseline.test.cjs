const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const { loopback, route, startProxy } = require('../out/proxy');
const { createCertificate, readCertificate } = require('../test/helpers/tls.cjs');

const args = { path: 'sample.txt' };
const tool = { name: 'read_file', parameters: {
  type: 'object', properties: { path: { type: 'string' } }, required: ['path'],
} };
const request = {
  model: 'fixture', messages: [{ role: 'user', content: 'Read sample.txt' }],
  tools: [{ type: 'function', function: tool }], tool_choice: 'auto', stream: false,
};

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-baseline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function listen(server) {
  server.listen(0, loopback);
  await once(server, 'listening');
  return server.address().port;
}

async function mock(t, handler, tls) {
  const server = tls ? https.createServer(tls) : http.createServer();
  const calls = [];
  server.on('request', async (req, res) => {
    try {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && req.url === '/health') return res.end('{}');
      if (req.method !== 'POST' || req.url !== route) return res.writeHead(404).end();
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      calls.push(body);
      handler(res, body, calls.length);
    } catch (error) {
      res.destroy();
      t.diagnostic(String(error));
    }
  });
  const port = await listen(server);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { calls, url: (tls ? 'https' : 'http') + '://' + loopback + ':' + port };
}

function answer(res, content) {
  res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
}

async function nativeProxy(t, kind, provider, binder) {
  const binary = process.env[kind + '_PROXY'];
  assert.ok(binary, 'Set ' + kind + '_PROXY to the compiled binary (see compatibility/README.txt)');
  const dir = sandbox(t);
  const config = join(dir, 'config.json');
  const prefix = binder ? 'LLM_SIDECAR' : 'AI_NORMALIZER';
  writeFileSync(config, JSON.stringify({
    endpoints: [{ id: 'fixture', upstreamUrl: provider.url + route,
      adapter: binder ? 'openai-pass-through' : 'inline-xml-tools', models: [{ id: request.model }] }],
    orchestrator: binder && { llamaBaseUrl: binder.url, orchestratorModel: 'fixture' },
  }));

  // The native listeners do not report the OS-assigned port when configured with 0.
  const reservation = http.createServer();
  const port = await listen(reservation);
  await new Promise(done => reservation.close(done));
  const child = spawn(resolve(binary), [], {
    cwd: dir, stdio: 'ignore',
    env: { [prefix + '_PORT']: String(port), [prefix + '_CONFIG_PATH']: config, NO_PROXY: '*' },
  });
  const closed = new Promise(done => child.once('close', done));
  t.after(async () => {
    if (child.pid && child.exitCode === null) child.kill('SIGKILL');
    await closed;
  });
  await once(child, 'spawn');
  const url = 'http://' + loopback + ':' + port;
  for (let i = 0; i < 80; i++) {
    assert.equal(child.exitCode, null, kind + ' exited during startup');
    const models = await fetch(url + '/v1/models', { signal: AbortSignal.timeout(250), redirect: 'error' })
      .then(res => res.ok ? res.json() : null).catch(() => null);
    if (models?.data?.some(model => model.id === request.model)) return url + route;
    await sleep(25);
  }
  assert.fail(kind + ' did not become healthy');
}

async function post(url, body, headers = {}) {
  const response = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(8000),
    redirect: 'error', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal(response.status, 200, 'chat completion status');
  return response;
}

function singleCall(reply, expectedFinish) {
  const { message, finish_reason } = reply.choices[0];
  assert.equal(finish_reason, expectedFinish);
  assert.equal(message.tool_calls.length, 1);
  const [call] = message.tool_calls;
  assert.ok(call.id);
  assert.equal(call.type, 'function');
  assert.equal(call.function.name, tool.name);
  assert.deepEqual(JSON.parse(call.function.arguments), args);
  return call;
}

test('transport retries one confirmed 429 and streams before EOF', { timeout: 15000 }, async t => {
  const dir = sandbox(t);
  createCertificate(dir);
  const tls = readCertificate(dir);
  const first = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n';
  const done = 'data: [DONE]\n\n';
  let pending, rejectedAt, retriedAt;
  const provider = await mock(t, (res, body, attempt) => {
    if (attempt === 1) {
      rejectedAt = performance.now();
      res.writeHead(429, { 'retry-after': '1' });
      return res.end('{"error":{"code":"tokens_busy"}}');
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    retriedAt = performance.now();
    pending = res;
    res.write(first);
  }, tls);
  const proxy = await startProxy({
    port: 0, upstream: provider.url + route, auth: 'bearer', upstreamKey: 'mock-provider', localKey: 'mock-local',
    retry: { transientCodes: ['tokens_busy'], terminalCodes: [], jsonSecondsPath: [], trustHeaderOnly429: false, trustJsonSeconds429: false },
  }, { ca: tls.cert });
  t.after(() => proxy.stop());
  const body = { ...request, stream: true };
  const response = await post(proxy.endpoint, body, { authorization: 'Bearer mock-local' });
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  while (text.length < first.length) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, 'SSE ended before first event');
    text += chunk.value;
  }
  assert.equal(text, first);
  assert.equal(pending.writableEnded, false);
  pending.end(done);
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += chunk.value;
  }
  assert.equal(text, first + done);
  assert.deepEqual(provider.calls, [body, body]);
  assert.ok(retriedAt - rejectedAt >= 1000, 'retry before the one-second cooldown elapsed');
  t.diagnostic('2 identical attempts, first SSE event received before upstream end, then [DONE]');
});

test('Normalizer round trips an XML call and its result', { timeout: 15000 }, async t => {
  const xml = '<tool_use> name="read_file" id="call_1">{"path":"sample.txt"}</tool_use>';
  const provider = await mock(t, (res, body, n) => answer(res, n === 1 ? xml : 'finished'));
  const url = await nativeProxy(t, 'NORMALIZER', provider);
  // This adapter preserves the provider finish reason even after extracting a call.
  const call = singleCall(await (await post(url, request)).json(), 'stop');
  assert.equal(call.id, 'call_1');
  assert.equal(provider.calls[0].tools, undefined);
  assert.match(provider.calls[0].messages[0].content, /<tool_use>.*read_file/s);
  const history = [...request.messages, { role: 'assistant', content: '', tool_calls: [call] },
    { role: 'tool', name: tool.name, tool_call_id: call.id, content: 'fixture result' }];
  const reply = await (await post(url, { ...request, messages: history })).json();
  assert.equal(reply.choices[0].message.content, 'finished');
  assert.equal(provider.calls.length, 2);
  const [assistant, result] = provider.calls[1].messages.slice(-2);
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.content.trim().replaceAll('\n', ''), xml);
  assert.equal(result.role, 'user');
  assert.equal(result.content, '<tool_result> name="read_file" id="call_1">\nfixture result\n</tool_result>');
  t.diagnostic('XML → read_file(sample.txt) → XML history and result share call_1');
});

test('Sidecar binds locally and hides intermediate prose', { timeout: 15000 }, async t => {
  const plan = 'PRIVATE_PLAN read sample.txt';
  const provider = await mock(t, res => answer(res, plan));
  const binder = await mock(t, (res, body, n) => {
    const action = { kind: 'tool_call', name: tool.name };
    answer(res, JSON.stringify(n === 1 ? { actions: [action] } : { name: tool.name, arguments: args }));
  });
  const url = await nativeProxy(t, 'SIDECAR', provider, binder);
  const reply = await (await post(url, request)).json();
  assert.equal(provider.calls.length, 1);
  const [reason] = provider.calls;
  assert.equal(reason.stream, false);
  assert.equal(reason.tools, undefined);
  assert.equal(reason.tool_choice, undefined);
  assert.equal(binder.calls.length, 2);
  assert.ok(JSON.stringify(binder.calls[0].messages).includes(plan));
  assert.ok(binder.calls[0].response_format.json_schema.schema.properties.actions);
  assert.ok(binder.calls[1].response_format.json_schema.schema.properties.arguments);
  assert.equal(JSON.stringify(reply).includes(plan), false, 'intermediate plan leaked into editor output');
  singleCall(reply, 'tool_calls');
  t.diagnostic('1 reason request without structured tools, 2 local bind calls, 1 editor call, plan hidden');
});

for (const kind of ['NORMALIZER', 'SIDECAR']) {
  test(kind + ' returns the upstream 429 without retrying or binding', { timeout: 15000 }, async t => {
    const error = { error: { code: 'tokens_busy' } };
    const provider = await mock(t, res => {
      res.writeHead(429, { 'retry-after': '1' });
      res.end(JSON.stringify(error));
    });
    const binder = kind === 'SIDECAR' ? await mock(t, res => res.writeHead(500).end()) : undefined;
    const url = await nativeProxy(t, kind, provider, binder);
    const response = await fetch(url, {
      method: 'POST', body: JSON.stringify(request), headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(8000), redirect: 'error',
    });
    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), error);
    assert.equal(response.headers.get('retry-after'), null);
    assert.equal(provider.calls.length, 1);
    if (binder) assert.equal(binder.calls.length, 0);
    t.diagnostic('1 upstream attempt, 429 body preserved, Retry-After absent, 0 bind calls');
  });
}
