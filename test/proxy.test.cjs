const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { request } = require('node:http');
const { createServer } = require('node:https');
const { connect } = require('node:net');
const { createInterface } = require('node:readline');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const { loopback, localKeyHeader, route, startProxy, validateUpstream } = require('../out/proxy');

const { createCertificate, readCertificate } = require('./helpers/tls.cjs');

const localKey = 'test-local-unique';
const upstreamKey = 'test-upstream-unique';
const bytes = Buffer.from('{"model" : "test", "stream": true}');
const transient = { error: { code: 'tokens_busy' } };
const errorBytes = Buffer.from(JSON.stringify(transient));
const shortLimits = { budgetMs: 1500, responseReserveMs: 100, inspectMs: 120, streamIdleMs: 140, bodyIdleMs: 140 };
let temp, credentials, ca;

before(() => {
  temp = mkdtempSync(path.join(tmpdir(), 'rate-limit-proxy-test-'));
  createCertificate(temp);
  credentials = readCertificate(temp);
  ca = credentials.cert;
});

after(() => { if (temp) rmSync(temp, { recursive: true, force: true }); });

function throttled(response, body = transient, headers = {}) {
  response.writeHead(429, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

async function setup(t, handler, overrides = {}) {
  const attempts = [];
  const events = [];
  const server = createServer(credentials, async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const entry = { at: performance.now(), body: Buffer.concat(chunks), headers: req.headers, url: req.url };
      attempts.push(entry);
      handler(req, res, attempts.length, entry);
    } catch {
      res.destroy();
    }
  });
  await new Promise((resolve) => server.listen(0, loopback, resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const config = {
    port: 0, upstream: `https://${loopback}:${server.address().port}/custom/chat/completions?version=fixture`,
    auth: 'bearer', upstreamKey, localKey,
    retry: {
      transientCodes: ['tokens_busy'],
      terminalCodes: ['quota_hold'],
      jsonSecondsPath: ['error', 'seconds'],
      trustHeaderOnly429: false,
      trustJsonSeconds429: false,
      ...overrides.retry,
    },
  };
  const options = {
    ca: overrides.untrusted ? undefined : ca,
    limits: { ...shortLimits, ...overrides.limits },
    onEvent: (event) => events.push({ ...event, at: performance.now() }),
  };
  const proxy = await startProxy(config, options);
  t.after(() => proxy.stop());
  return { proxy, attempts, events, config, options };
}

function begin(endpoint, options = {}) {
  const { body = bytes, auth = localKey, headers = {}, method = 'POST', onChunk, onHeaders } = options;
  let requestHandle;
  const result = new Promise((resolve, reject) => {
    requestHandle = request(endpoint, {
      method, agent: false,
      headers: { 'content-type': 'application/json', ...(auth === null ? {} : { [localKeyHeader]: auth }), ...headers },
    }, (response) => {
      onHeaders?.(response);
      const data = [];
      response.on('data', (chunk) => {
        data.push(chunk);
        onChunk?.(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, distinct: response.headersDistinct, body: Buffer.concat(data) }));
    });
    requestHandle.on('error', reject);
    requestHandle.end(body);
  });
  return { result, cancel: () => requestHandle.destroy() };
}

async function until(predicate, limit = 1200) {
  const deadline = performance.now() + limit;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, 'timed out waiting for expected fixture state');
    await sleep(5);
  }
}

for (const hint of ['header', 'json']) test(`HTTPS ${hint} retry waits and relays paced SSE with original request bytes`, async (t) => {
  let sentAt, endedAt, firstChunkAt;
  const first = 'data: {"choices":[{"delta":{"content":"started"}}]}\n\n';
  const second = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0}]}}]}\n\ndata: [DONE]\n\n';
  const { proxy, attempts, events } = await setup(t, (_req, res, count) => {
    if (count === 1) {
      const body = hint === 'json' ? { error: { code: 'tokens_busy', seconds: 0.31 } } : transient;
      const header = hint === 'header' ? { 'retry-after': '1' } : {};
      throttled(res, body, header);
      sentAt = performance.now();
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close, x-hop', 'x-hop': 'remove' });
      res.write(first);
      setTimeout(() => {
        endedAt = performance.now();
        res.end(second);
      }, 60);
    }
  });
  const result = await begin(proxy.endpoint, {
    headers: { authorization: 'Bearer wrong-local-credential', 'x-api-key': 'wrong-client-key', 'idempotency-key': 'one' },
    onChunk: () => { firstChunkAt ??= performance.now(); },
  }).result;
  assert.equal(result.status, 200);
  assert.equal(result.body.toString(), first + second);
  assert.ok(firstChunkAt < endedAt);
  assert.equal(result.headers['x-hop'], undefined);
  assert.equal(attempts.length, 2);
  assert.ok(attempts[1].at - sentAt >= (hint === 'header' ? 1000 : 310));
  for (const entry of attempts) {
    assert.deepEqual(entry.body, bytes);
    assert.equal(entry.url, '/custom/chat/completions?version=fixture');
    assert.equal(entry.headers.authorization, 'Bearer ' + upstreamKey);
    assert.equal(entry.headers[localKeyHeader], undefined);
    assert.equal(entry.headers['x-api-key'], undefined);
    assert.equal(entry.headers.via, '1.1 ai-rate-limit-proxy');
    assert.equal(entry.headers['idempotency-key'], 'one');
  }
  assert.equal(events.filter((event) => event.kind === 'replay').length, 1);
  assert.ok(!JSON.stringify(events).includes(upstreamKey));
});

test('terminal or unknown 429 with valid hints passes through without cooldown', async (t) => {
  const cases = [
    { error: { code: 'unknown', seconds: 1 } },
    { error: { code: 'quota_hold', type: 'tokens_busy', seconds: 1 } },
  ];
  const { proxy, attempts, events } = await setup(t, (_req, res, count) => throttled(res, cases[count - 1], { 'retry-after': '1' }));
  for (const body of cases) {
    const response = await begin(proxy.endpoint).result;
    assert.equal(response.status, 429);
    assert.equal(response.headers['retry-after'], '1');
    assert.deepEqual(response.body, Buffer.from(JSON.stringify(body)));
  }
  assert.equal(attempts.length, 2);
  assert.equal(events.filter((event) => event.kind === 'cooldown').length, 0);
});

test('second 429 extends shared cooldown, pending work cancels and the original generation never dispatches again', async (t) => {
  let secondSent;
  const { proxy, attempts, events } = await setup(t, (_req, res, count) => {
    if (count <= 2) {
      if (count === 1) throttled(res, { error: { code: 'tokens_busy', seconds: 0.3 } });
      else setTimeout(() => {
        throttled(res, { error: { code: 'tokens_busy', seconds: 0.4 } });
        secondSent = performance.now();
      }, 60);
    } else res.end('next request');
  });
  const first = begin(proxy.endpoint);
  await until(() => events.some(({ kind }) => kind === 'cooldown'));
  const cancelled = begin(proxy.endpoint, { body: Buffer.from('cancelled') });
  const ignored = assert.rejects(cancelled.result);
  await sleep(20);
  cancelled.cancel();
  await ignored;
  await until(() => attempts.length === 2);
  const queued = begin(proxy.endpoint, { body: Buffer.from('independent') });
  assert.equal((await first.result).status, 429);
  assert.equal((await queued.result).status, 200);
  assert.equal(attempts.length, 3);
  assert.deepEqual(attempts[1].body, bytes);
  assert.equal(attempts[2].body.toString(), 'independent');
  assert.ok(attempts[2].at - secondSent >= 400);
});

test('over-budget wait preserves the provider 429 and blocks later dispatch, including overflow', async (t) => {
  for (const hint of ['8', '9'.repeat(40)]) {
    const { proxy, attempts } = await setup(t, (_req, res) => throttled(res, transient, { 'retry-after': hint }));
    const first = await begin(proxy.endpoint).result;
    assert.equal(first.status, 429);
    assert.deepEqual(first.body, errorBytes);
    const gated = await begin(proxy.endpoint).result;
    assert.equal(gated.status, 429);
    if (hint === '8') assert.ok(Number(gated.headers['retry-after']) > 0);
    else assert.equal(gated.headers['retry-after'], undefined);
    assert.equal(attempts.length, 1);
  }
});

test('large, compressed and timed-out error inspections preserve the raw body without replay', async (t) => {
  const payload = Buffer.alloc(300, 'x');
  for (const mode of ['length', 'chunked', 'encoded', 'slow']) {
    const { proxy, attempts, events } = await setup(t, (_req, res) => {
      const headers = { 'retry-after': '0' };
      if (mode === 'length') headers['content-length'] = payload.length;
      if (mode === 'encoded') headers['content-encoding'] = 'gzip';
      res.writeHead(429, headers);
      res.write(payload.subarray(0, mode === 'slow' ? 20 : 160));
      if (mode === 'slow') setTimeout(() => res.end(payload.subarray(20)), 170);
      else res.end(payload.subarray(160));
    }, { limits: { errorBytes: 128 }, retry: { trustHeaderOnly429: true } });
    const response = await begin(proxy.endpoint).result;
    assert.equal(response.status, 429);
    assert.deepEqual(response.body, payload);
    assert.equal(attempts.length, 1);
    assert.equal(events.some(({ kind }) => kind === 'cooldown'), false);
  }
});

test('pre-commit truncation reports 502, committed interruption and stalled relays terminate without replay', async (t) => {
  for (const mode of ['before', 'after', 'stalled']) {
    const { proxy, attempts } = await setup(t, (_req, res) => {
      res.writeHead(mode === 'before' ? 429 : 500, { 'content-length': '100' });
      res.write('partial');
      if (mode !== 'stalled') setTimeout(() => res.destroy(), 30);
    });
    if (mode === 'before') assert.equal((await begin(proxy.endpoint).result).status, 502);
    else await assert.rejects(begin(proxy.endpoint).result);
    assert.equal(attempts.length, 1);
  }
});

test('initial and replay header timeout or transport failure release capacity without another attempt', async (t) => {
  for (const replay of [false, true]) {
    for (const failure of ['timeout', 'network']) {
      let handled = false;
      const { proxy, attempts } = await setup(t, (_req, res, count) => {
        if (replay && count === 1) return throttled(res, transient, { 'retry-after': '0' });
        if (handled) return res.end('recovered');
        handled = true;
        if (failure === 'network') res.destroy();
      }, { limits: { requests: 1, budgetMs: 600 } });
      assert.equal((await begin(proxy.endpoint).result).status, failure === 'timeout' ? 504 : 502);
      assert.equal(attempts.length, replay ? 2 : 1);
      assert.equal((await begin(proxy.endpoint).result).body.toString(), 'recovered');
    }
  }
});

test('auth, route, request sizes, fixed HTTPS, redirects and bind/stop/reload boundaries', async (t) => {
  const { proxy, attempts, config, options } = await setup(t, (_req, res, count) => {
    if (count === 1) {
      res.writeHead(307, { location: 'https://elsewhere.invalid/' });
      res.end();
    } else {
      res.writeHead(401, { 'www-authenticate': 'Bearer' });
      res.end('Provider authentication failed');
    }
  }, { limits: { bodyBytes: 128 } });
  assert.equal((await begin(proxy.endpoint, { auth: 'bad' }).result).status, 401);
  assert.equal((await begin(proxy.endpoint, { headers: { host: 'example.org' } }).result).status, 404);
  assert.equal((await begin(proxy.endpoint + '?url=elsewhere').result).status, 404);
  assert.equal((await begin(proxy.endpoint, { method: 'PUT' }).result).status, 405);
  assert.equal((await begin(proxy.endpoint, { body: Buffer.alloc(129) }).result).status, 413);
  assert.equal(attempts.length, 0);
  assert.equal((await begin(proxy.endpoint).result).status, 502);
  assert.equal(attempts.length, 1);
  assert.equal((await begin(proxy.endpoint).result).headers['www-authenticate'], 'Bearer');
  assert.throws(() => validateUpstream('http://example.org/'));
  assert.throws(() => validateUpstream('https://user:key@example.org/'));
  assert.throws(() => validateUpstream('https://example.org/#'));
  const fixed = { ...config, port: Number(new URL(proxy.endpoint).port) };
  await assert.rejects(startProxy(fixed, options), { code: 'EADDRINUSE' });
  await Promise.all([proxy.stop(), proxy.stop()]);
  const restarted = await startProxy(fixed, options);
  await restarted.stop();
});

test('certificate errors fail closed and idle/incomplete sockets expire to restore capacity', async (t) => {
  const untrusted = await setup(t, (_req, res) => res.end('unexpected'), { untrusted: true });
  assert.equal((await begin(untrusted.proxy.endpoint).result).status, 502);
  assert.equal(untrusted.attempts.length, 0);

  const { proxy } = await setup(t, (_req, res) => res.end('ok'), { limits: { sockets: 1, headerMs: 100, uploadMs: 300 } });
  const held = connect(Number(new URL(proxy.endpoint).port), loopback);
  held.on('error', () => {});
  const closed = once(held, 'close');
  held.resume();
  await once(held, 'connect');
  held.write('POST /v1/chat/completions HTTP/1.1\r\n');
  await assert.rejects(begin(proxy.endpoint).result);
  await closed;
  assert.equal((await begin(proxy.endpoint).result).body.toString(), 'ok');
});

test('request capacity and stop clean up an active streamed response', async (t) => {
  let emitted = false;
  const { proxy, attempts } = await setup(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: in progress\n\n');
  }, { limits: { requests: 1, streamIdleMs: 600 } });
  const stream = begin(proxy.endpoint, { onChunk: () => { emitted = true; } });
  const aborted = assert.rejects(stream.result);
  await until(() => emitted);
  assert.equal((await begin(proxy.endpoint).result).status, 503);
  await proxy.stop();
  await aborted;
  assert.equal(attempts.length, 1);
});


test('authenticates VS Code bearer and legacy custom headers without forwarding the local credential', async (t) => {
  const { proxy, attempts } = await setup(t, (_req, res) => res.end('ok'));
  const headers = { authorization: 'Bearer ' + localKey };
  assert.equal((await begin(proxy.endpoint, { auth: 'bad', headers }).result).status, 401);
  assert.equal((await begin(proxy.endpoint, { auth: null, headers }).result).status, 200);
  assert.equal((await begin(proxy.endpoint, { auth: '${apiKey}', headers }).result).status, 200);
  assert.equal((await begin(proxy.endpoint, { auth: '${apiKey}' }).result).status, 401);
  assert.equal((await begin(proxy.endpoint, { auth: '${apiKey}', headers: { authorization: 'Bearer wrong' } }).result).status, 401);
  assert.equal(attempts.length, 2);
  for (const attempt of attempts) {
    assert.equal(attempt.headers.authorization, 'Bearer ' + upstreamKey);
    assert.equal(attempt.headers[localKeyHeader], undefined);
  }
});

test('cancelling the original during 429 inspection or after classification neither replays nor clears a published cooldown', async (t) => {
  for (const classified of [false, true]) {
    let opened, cooldownAt;
    const { proxy, attempts, events } = await setup(t, (_req, res, count) => {
      if (count > 1) return res.end('next');
      if (classified) {
        throttled(res, { error: { code: 'tokens_busy', seconds: 0.35 } });
        cooldownAt = performance.now();
      } else {
        res.writeHead(429, { 'retry-after': '8' });
        res.write('{"error":');
        opened = true;
      }
    }, { retry: { trustHeaderOnly429: true } });
    const first = begin(proxy.endpoint);
    const cancelled = assert.rejects(first.result);
    await until(() => classified ? events.some(({ kind }) => kind === 'cooldown') : opened);
    first.cancel();
    await cancelled;
    await until(() => events.some(({ kind }) => kind === 'cancelled'));
    const next = await begin(proxy.endpoint, { body: Buffer.from('next') }).result;
    assert.equal(next.status, 200);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].body.toString(), 'next');
    if (classified) assert.ok(attempts[1].at - cooldownAt >= 350);
    else assert.equal(events.some(({ kind }) => kind === 'cooldown'), false);
    assert.equal(events.some(({ kind }) => kind === 'replay'), false);
  }
});

test('explicitly cancelling retained retries returns the 429 and leaves the route cooldown in place', async (t) => {
  let rejectedAt;
  const { proxy, attempts, events } = await setup(t, (_req, res, count) => {
    if (count === 1) {
      throttled(res, { error: { code: 'tokens_busy', seconds: 0.4 } });
      rejectedAt = performance.now();
    } else res.end('later request');
  });
  const holding = begin(proxy.endpoint);
  await until(() => events.some(({ kind }) => kind === 'cooldown'));
  assert.equal(proxy.cancelPendingRetries(), 1);
  assert.equal(proxy.cancelPendingRetries(), 0);
  assert.equal((await holding.result).status, 429);
  assert.equal(attempts.length, 1);
  assert.equal((await begin(proxy.endpoint, { body: Buffer.from('later') }).result).status, 200);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].body.toString(), 'later');
  assert.ok(attempts[1].at - rejectedAt >= 400);
});


test('staggered 429 body starts the full delay at completion and leaves the downstream uncommitted', async (t) => {
  let headersAt, bodyAt, downstreamAt;
  const { proxy, attempts } = await setup(t, (_req, res, count) => {
    if (count === 2) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(429, { 'content-type': 'application/json' });
    res.write('{"error":{"code":"tokens_busy",');
    headersAt = performance.now();
    setTimeout(() => {
      res.once('finish', () => { bodyAt = performance.now(); });
      res.end('"seconds":0.36}}');
    }, 160);
  }, { limits: { inspectMs: 500 } });
  const result = await begin(proxy.endpoint, { onHeaders: () => { downstreamAt = performance.now(); } }).result;
  assert.equal(result.status, 200);
  assert.equal(attempts.length, 2);
  assert.ok(bodyAt - headersAt >= 140);
  assert.ok(attempts[1].at - bodyAt >= 360, 'count the minimum from the completed error');
  assert.ok(downstreamAt >= attempts[1].at, 'do not commit the downstream before the second attempt');
});

test('conflicting JSON keys and invalid UTF-8 never authorize replay or a cooldown', async (t) => {
  const malformed = [
    Buffer.from('{"error":{"code":"insufficient_quota","c\\u006fde":"tokens_busy","seconds":1}}'),
    Buffer.from('{"error":{"code":"tokens_busy","seconds":0,"seconds":1}}'),
    Buffer.from('{"error":{"code":"tokens_busy"},"err\\u006fr":{"code":"insufficient_quota"}}'),
    Buffer.concat([Buffer.from('{"error":{"code":"tokens_busy","seconds":0,"message":"'), Buffer.from([0xc0]), Buffer.from('"}}')]),
    Buffer.from('{"error":{"code":"tokens_busy"'),
  ];
  const { proxy, attempts, events } = await setup(t, (_req, res, count) => {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
    res.end(malformed[count - 1]);
  }, { retry: { trustHeaderOnly429: true, trustJsonSeconds429: true } });
  for (const original of malformed) {
    const result = await begin(proxy.endpoint).result;
    assert.equal(result.status, 429);
    assert.deepEqual(result.body, original);
  }
  assert.equal(attempts.length, malformed.length);
  assert.equal(events.some((event) => event.kind === 'cooldown' || event.kind === 'replay'), false);
});

test('raw duplicate Retry-After fields survive terminal relay or trigger JSON fallback on a classified error', async (t) => {
  const { proxy, attempts } = await setup(t, (_req, res, count) => {
    if (count === 3) return res.end('replayed');
    res.writeHead(429, [
      'Content-Type', 'application/json', 'Retry-After', '17', 'Retry-After', '42',
      'Connection', 'close, x-hop', 'X-Hop', 'strip-me',
    ]);
    const code = count === 1 ? 'insufficient_quota' : 'tokens_busy';
    res.end(JSON.stringify({ error: { code, seconds: 0.32 } }));
  });
  const failed = await begin(proxy.endpoint).result;
  assert.deepEqual(failed.distinct['retry-after'], ['17', '42']);
  assert.equal(failed.headers['x-hop'], undefined);
  assert.equal(attempts.length, 1);
  assert.equal((await begin(proxy.endpoint).result).body.toString(), 'replayed');
  assert.equal(attempts.length, 3);
  assert.ok(attempts[2].at - attempts[1].at >= 320);
  assert.ok(attempts[2].at - attempts[1].at < 1200);
});

for (const budgetExpiresFirst of [false, true]) test(`upload timeout from ${budgetExpiresFirst ? 'the wait budget' : 'the upload cap'} returns 408 without dispatch`, async (t) => {
  const limits = budgetExpiresFirst ? { budgetMs: 100 } : { uploadMs: 100 };
  const { proxy, attempts } = await setup(t, (_req, res) => res.end('next'), { limits: { requests: 1, ...limits } });
  const response = await new Promise((resolve, reject) => {
    const req = request(proxy.endpoint, {
      method: 'POST', agent: false, headers: { 'content-length': '20', [localKeyHeader]: localKey },
    }, (result) => {
      let body = '';
      result.setEncoding('utf8');
      result.on('data', (chunk) => { body += chunk; });
      result.once('end', () => resolve({ status: result.statusCode, body }));
      result.on('error', reject);
    });
    req.on('error', reject);
    req.write('incomplete');
    t.after(() => req.destroy());
  });
  assert.equal(response.status, 408);
  const expected = budgetExpiresFirst ? /wait budget expired while reading the request upload/ : /Request upload timed out/;
  assert.match(JSON.parse(response.body).error.message, expected);
  assert.equal(attempts.length, 0);
  assert.equal((await begin(proxy.endpoint).result).status, 200);
});

test('headers-only committed failure and a client disconnect during streaming close upstream without replay', async (t) => {
  let closed;
  const { proxy, attempts, events } = await setup(t, (_req, res, count) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-length': '100' });
    res.flushHeaders();
    if (count === 1) setTimeout(() => res.destroy(), 45);
    else if (count === 2) {
      res.on('close', () => { closed = true; });
      res.write('data: started\n\n');
    }
  }, { limits: { requests: 1 } });
  let committed;
  await assert.rejects(begin(proxy.endpoint, { onHeaders: (response) => { committed = response.statusCode; } }).result);
  assert.equal(committed, 200);
  assert.equal(events.filter(({ kind }) => kind === 'stream-error').length, 1);
  const client = begin(proxy.endpoint, { onChunk: () => client.cancel() });
  await assert.rejects(client.result);
  await until(() => closed);
  assert.equal(attempts.length, 2);
  assert.equal(events.filter(({ kind }) => kind === 'stream-error').length, 1);
  assert.equal(events.filter(({ kind }) => kind === 'cancelled').length, 1);
});

test('a downstream socket that stops reading expires its write stall and releases proxy admission', async (t) => {
  let closed, usedWriteBuffer;
  const settings = { limits: { requests: 1, writeStallMs: 100, streamIdleMs: 10_000 } };
  const chunk = Buffer.alloc(64 * 1024, 'x');
  const { proxy, attempts, events } = await setup(t, (_req, res, count) => {
    if (count > 1) return res.end('recovered');
    res.on('close', () => { closed = true; });
    const fill = () => {
      while (!res.destroyed) {
        if (!res.write(chunk)) {
          usedWriteBuffer = true;
          res.once('drain', fill);
          return;
        }
      }
    };
    fill();
  }, settings);
  const endpoint = new URL(proxy.endpoint);
  const socket = connect(Number(endpoint.port), loopback);
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  socket.write(`POST ${endpoint.pathname} HTTP/1.1\r\nHost: ${endpoint.host}\r\n${localKeyHeader}: ${localKey}\r\nContent-Length: 2\r\n\r\n{}`);
  // This peer never consumes its receive buffer.
  await until(() => closed, 2400);
  assert.ok(usedWriteBuffer);
  assert.ok(events.some((event) => event.reason === 'write'));
  assert.equal((await begin(proxy.endpoint).result).body.toString(), 'recovered');
  assert.equal(attempts.length, 2);
});

test('a 429 that stalls after inspection timeout relays its headers, then aborts without replay', async (t) => {
  let upstreamClosed, status;
  const { proxy, attempts, events } = await setup(t, (_req, res, count) => {
    if (count > 1) return res.end('recovered');
    res.on('close', () => { upstreamClosed = true; });
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
    res.write('{"error":');
  }, { limits: { requests: 1, inspectMs: 60, bodyIdleMs: 80 }, retry: { trustHeaderOnly429: true } });
  await assert.rejects(begin(proxy.endpoint, { onHeaders: (response) => { status = response.statusCode; } }).result);
  await until(() => upstreamClosed);
  assert.equal(status, 429);
  assert.equal(attempts.length, 1);
  assert.ok(!events.some(({ kind }) => kind === 'cooldown' || kind === 'replay'));
  assert.equal((await begin(proxy.endpoint).result).body.toString(), 'recovered');
});


test('standalone names the required upstream setting in startup errors without echoing input', () => {
  const cli = path.resolve(__dirname, '../out/cli.js');
  for (const [env, setting] of [
    [{}, 'RATE_LIMIT_PROXY_UPSTREAM_URL'],
    [{ RATE_LIMIT_PROXY_UPSTREAM_URL: 'http://example.invalid/fixture-secret' }, 'RATE_LIMIT_PROXY_UPSTREAM_URL'],
    [{ RATE_LIMIT_PROXY_UPSTREAM_URL: 'https://example.invalid/fixture' }, 'RATE_LIMIT_PROXY_UPSTREAM_KEY'],
    [{ RATE_LIMIT_PROXY_UPSTREAM_URL: 'https://example.invalid/fixture', RATE_LIMIT_PROXY_UPSTREAM_KEY: 'fixture secret' }, 'RATE_LIMIT_PROXY_UPSTREAM_KEY'],
  ]) {
    const result = spawnSync(process.execPath, [cli], { env, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(setting));
    assert.match(result.stderr, /\.env\.proxy/);
    assert.doesNotMatch(result.stderr, /fixture[- ]secret/);
  }
});

test('standalone rejects malformed and out-of-range timeouts before startup', () => {
  const cli = path.resolve(__dirname, '../out/cli.js');
  for (const name of ['RATE_LIMIT_PROXY_STREAM_IDLE_SECONDS', 'RATE_LIMIT_PROXY_WAIT_BUDGET_SECONDS']) {
    for (const value of ['', '0', '2147484', 'Infinity', '0x50', '8e1', '1.0000000000000001', '2147483.0000000001']) {
      const result = spawnSync(process.execPath, [cli], {
        env: { [name]: value },
        encoding: 'utf8',
      });
      assert.equal(result.status, 1, value);
      assert.match(result.stderr, new RegExp(`^${name}`), value);
    }
  }
});

test('standalone entry point starts the shared proxy, retries over HTTPS and handles shutdown', { timeout: 5000 }, async (t) => {
  const { proxy, config, attempts } = await setup(t, (_req, res, count) => {
    if (count === 1) throttled(res, { error: { code: 'tokens_busy', seconds: 0 } });
    else if (count === 2) res.end('replayed');
    else if (count === 3) res.writeHead(401).end();
    else throttled(res, { error: { code: 'tokens_busy', seconds: 2 } });
  });
  await proxy.stop();
  const child = spawn(process.execPath, [path.resolve(__dirname, '../out/cli.js')], {
    env: {
      NODE_EXTRA_CA_CERTS: path.join(temp, 'cert.pem'),
      RATE_LIMIT_PROXY_PORT: new URL(proxy.endpoint).port,
      RATE_LIMIT_PROXY_WAIT_BUDGET_SECONDS: '6',
      RATE_LIMIT_PROXY_UPSTREAM_URL: config.upstream,
      RATE_LIMIT_PROXY_UPSTREAM_KEY: upstreamKey,
      RATE_LIMIT_PROXY_LOCAL_KEY: localKey,
      RATE_LIMIT_PROXY_TRANSIENT_CODES: '["tokens_busy"]',
      RATE_LIMIT_PROXY_JSON_SECONDS_PATH: 'error.seconds',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exit = once(child, 'close');
  t.after(() => child.kill('SIGKILL'));
  const lines = createInterface({ input: child.stdout });
  const logs = [];
  lines.on('line', (line) => logs.push(line));
  const [ready] = await Promise.race([once(lines, 'line'), exit]);
  assert.equal(ready, `Listening on ${proxy.endpoint}.`);
  assert.equal((await begin(proxy.endpoint, { auth: 'wrong' }).result).status, 401);
  const headers = { authorization: 'Bearer ' + localKey };
  const valid = await begin(proxy.endpoint, { auth: null, headers }).result;
  assert.equal(valid.status, 200);
  assert.equal(valid.body.toString(), 'replayed');
  assert.deepEqual(attempts[0].body, attempts[1].body);
  assert.equal((await begin(proxy.endpoint, { auth: null, headers }).result).status, 401);
  const overBudget = await begin(proxy.endpoint, { auth: null, headers }).result;
  assert.equal(overBudget.status, 429);
  assert.deepEqual(JSON.parse(overBudget.body), { error: { code: 'tokens_busy', seconds: 2 } });
  assert.equal(attempts.length, 4);
  child.kill('SIGTERM');
  const exitStatus = await exit;
  if (process.platform !== 'win32') {
    assert.deepEqual(exitStatus, [0, null]);
    assert.ok(logs.includes('Stopped the proxy.'));
  }
  assert.ok(logs.some((line) => line.includes('Proxy HTTP 401.')));
  assert.ok(logs.some((line) => line.includes('Upstream HTTP 401.')));
  assert.ok(logs.some((line) => line.endsWith('Replaying request after cooldown.')));
  for (const secret of [localKey, upstreamKey, 'version=fixture']) assert.ok(!logs.join('\n').includes(secret));
});

test('a quiet parent survives both a completed and a cancelled child and permits another turn', async (t) => {
  const done = 'data: [DONE]\r\n\r\n';
  const tool = 'data: {"choices":[{"finish_reason":"tool_calls"}]}\n\n';
  let parent;
  const { proxy, attempts, events } = await setup(t, (_req, res, count) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write(tool);
    if (count === 1) parent = res;
    else if (count !== 3) res.end(done);
  }, { limits: { streamIdleMs: 1500, bodyIdleMs: 60 } });
  const first = begin(proxy.endpoint);
  await until(() => parent);
  assert.equal((await begin(proxy.endpoint).result).body.toString(), tool + done);
  const child = begin(proxy.endpoint, { onChunk: () => child.cancel() });
  await assert.rejects(child.result);
  await until(() => events.some(e => e.kind === 'cancelled'));
  await sleep(100);
  parent.end(done);
  assert.equal((await first.result).body.toString(), tool + done);
  assert.equal((await begin(proxy.endpoint).result).status, 200);
  assert.equal(attempts.length, 4);
  for (const entry of attempts) assert.deepEqual(entry.body, bytes);
  assert.deepEqual(events.filter(e => e.completion === 'done').map(e => e.requestId), [2, 1, 4]);
  assert.deepEqual(events.filter(e => e.kind === 'cancelled').map(e => e.requestId), [3]);
  assert.ok(!events.some(e => e.kind === 'stream-error'));
});

test('clean missing marker is advisory, idle and transport failure are distinct and never replay', async (t) => {
  const text = 'data: {"private":"secret payload"}\n\n';
  const { proxy, attempts, events } = await setup(t, (_req, res, count) => {
    res.writeHead(200, { 'content-type': 'Text/Event-Stream' });
    res.write(text);
    if (count === 1) res.end();
    if (count === 3) setTimeout(() => res.destroy(), 20);
    if (count === 4) res.end('data: [DONE]\n\n');
  }, { limits: { requests: 1 } });
  assert.equal((await begin(proxy.endpoint).result).body.toString(), text);
  await assert.rejects(begin(proxy.endpoint).result);
  await assert.rejects(begin(proxy.endpoint).result);
  assert.equal((await begin(proxy.endpoint).result).status, 200);
  assert.deepEqual(events.filter(e => e.completion || e.reason).map(e => e.completion || e.reason),
    ['missing-marker', 'idle', 'interrupted', 'done']);
  assert.equal(attempts.length, 4);
  assert.doesNotMatch(JSON.stringify(events), /secret payload|fixture|test-upstream/);
});

test('completion marker handles byte boundaries, long lines, multiline data and unterminated events', () => {
  const { CompletionMarker } = require('../out/completion');
  for (const [text, expected] of [
    ['\ufeffdata: [DONE]\r\n\r\n', true], ['data:[DONE]\r\r', true],
    ['data: x\ndata: [DONE]\n\n', false], ['data: [DONE]\n', false],
    ['data: [DONE]suffix\n\n', false], [': data: [DONE]\n\n', false],
    ['data: ' + 'x'.repeat(50000) + '\n\ndata: [DONE]\n\n', true],
  ]) {
    const marker = new CompletionMarker();
    for (const byte of Buffer.from(text)) marker.push(Buffer.from([byte]));
    assert.equal(marker.seen, expected);
  }
});

async function poolFixture(t, handler, limits = {}, routing = {}) {
  const { startListener } = require('../out/proxy');
  const { passThrough } = require('../out/profiles');
  const { config, proxy, attempts } = await setup(t, handler);
  await proxy.stop();
  const events = [];
  const listener = await startListener({ port: 0 }, [
    { ...config, id: 'alpha', keys: ['one', 'two'], ...routing },
    { ...config, id: 'beta', keys: ['three'], auth: 'x-api-key', localKey: 'beta-local',
      upstream: config.upstream.replace('/custom/', '/other/'), retry: passThrough },
  ], { ca, limits: { ...shortLimits, ...limits }, onEvent: e => events.push(e) });
  t.after(() => listener.stop());
  const alpha = listener.endpoint;
  const beta = alpha.replace('/alpha/', '/beta/');
  return { listener, attempts, events, alpha, beta };
}

test('simultaneous profiles bind keys to exact routes and balance concurrent generations', async t => {
  const { alpha, beta, attempts, events } = await poolFixture(t, (_req, res) => setTimeout(() => res.end('ok'), 50));
  for (const [url, auth, status] of [
    [alpha, 'beta-local', 401], [beta, localKey, 401], [alpha + '?url=test', localKey, 404],
    [alpha.replace('/profiles/alpha', ''), localKey, 404],
  ]) assert.equal((await begin(url, { auth }).result).status, status);
  assert.equal(attempts.length, 0);
  const results = await Promise.all([
    begin(alpha).result, begin(alpha).result, begin(beta, { auth: 'beta-local' }).result,
  ]);
  assert.deepEqual(results.map(r => r.status), [200, 200, 200]);
  const bearer = attempts.filter(a => a.url.includes('/custom/'));
  assert.deepEqual(bearer.map(a => a.headers.authorization).sort(), ['Bearer one', 'Bearer two']);
  const third = attempts.find(a => a.url.includes('/other/'));
  assert.equal(third.headers['x-api-key'], 'three');
  assert.equal(third.headers.authorization, undefined);
  for (const a of attempts) {
    assert.equal(a.headers[localKeyHeader], undefined);
    assert.deepEqual(a.body, bytes);
  }
  assert.equal((await begin(alpha).result).status, 200);
  assert.equal(attempts[3].headers.authorization, 'Bearer one');
  assert.doesNotMatch(JSON.stringify(events), /Bearer|version=|beta-local|test-local/);
});

test('a pinned replay waits for its key while new work uses a free slot', async t => {
  const { alpha, events, attempts } = await poolFixture(t, (_req, res, count) => {
    if (count === 1) return throttled(res, transient, { 'retry-after': '0' });
    res.end('ok');
  });
  const first = begin(alpha);
  await until(() => events.some(e => e.kind === 'cooldown'));
  for (let i = 0; i < 2; i++) assert.equal((await begin(alpha).result).status, 200);
  assert.equal((await first.result).status, 200);
  assert.deepEqual(attempts.map(a => a.headers.authorization), ['Bearer one', 'Bearer two', 'Bearer two', 'Bearer one']);
  assert.deepEqual(attempts[0].body, attempts[3].body);
});

test('all cooled keys honor the earliest delay, other routes retain their own policy', async t => {
  const { alpha, beta, events, attempts } = await poolFixture(t, (_req, res, count) =>
    throttled(res, transient, { 'retry-after': count === 2 ? '10' : '20' }));
  for (let i = 0; i < 2; i++) assert.equal((await begin(alpha).result).status, 429);
  const held = await begin(alpha).result;
  assert.equal(held.status, 429);
  assert.equal(held.headers['retry-after'], '10');
  assert.equal(attempts.length, 2);
  for (let i = 0; i < 2; i++) assert.equal((await begin(beta, { auth: 'beta-local' }).result).status, 429);
  assert.equal(attempts.length, 4);
  assert.equal(events.filter(e => e.kind === 'cooldown').length, 2);
});

test('profile-specific cancellation, independent capacity and shared shutdown', async t => {
  const { alpha, beta, listener, events } = await poolFixture(t, (_req, res, count) => {
    if (count === 1) return throttled(res, transient, { 'retry-after': '1' });
    res.write('active');
  }, { requests: 1, bodyIdleMs: 5000 });
  const held = begin(alpha);
  await until(() => events.some(e => e.kind === 'cooldown'));
  assert.equal(listener.cancelPendingRetries('beta'), 0);
  assert.equal((await begin(alpha).result).status, 503);
  const other = begin(beta, { auth: 'beta-local' });
  const aborted = assert.rejects(other.result);
  await until(() => events.some(e => e.profile === 'beta' && e.status === 200));
  assert.equal(listener.cancelPendingRetries('alpha'), 1);
  assert.equal((await held.result).status, 429);
  await listener.stop();
  await aborted;
});

test('concurrent routes reach independent HTTPS origins with only their assigned credentials', async t => {
  const { startListener } = require('../out/proxy');
  const first = await setup(t, (_req, res) => res.end('primary'));
  const second = await setup(t, (_req, res) => res.end('secondary'));
  await Promise.all([first.proxy.stop(), second.proxy.stop()]);
  assert.notEqual(new URL(first.config.upstream).origin, new URL(second.config.upstream).origin);
  const listener = await startListener({ port: 0 }, [
    { ...first.config, keys: ['primary-token'] },
    { ...second.config, id: 'secondary', keys: ['secondary-token'], localKey: 'local-two',
      auth: 'api-key', upstream: second.config.upstream.replace('/custom/', '/secondary/') },
  ], { ca });
  t.after(() => listener.stop());
  const named = listener.endpoint.replace(route, '/profiles/secondary' + route);
  const results = await Promise.all([
    begin(listener.endpoint).result, begin(named, { auth: 'local-two' }).result,
    begin(named).result, begin(listener.endpoint, { auth: 'local-two' }).result,
  ]);
  assert.deepEqual(results.map(r => r.status), [200, 200, 401, 401]);
  assert.deepEqual(results.slice(0, 2).map(r => r.body.toString()), ['primary', 'secondary']);
  assert.equal(first.attempts.length, 1);
  assert.equal(second.attempts.length, 1);
  const [a, b] = [first.attempts[0], second.attempts[0]];
  assert.equal(a.url, '/custom/chat/completions?version=fixture');
  assert.equal(b.url, '/secondary/chat/completions?version=fixture');
  assert.equal(a.headers.authorization, 'Bearer primary-token');
  assert.equal(a.headers['api-key'], undefined);
  assert.equal(b.headers['api-key'], 'secondary-token');
  assert.equal(b.headers.authorization, undefined);
  for (const attempt of [a, b]) {
    assert.deepEqual(attempt.body, bytes);
    assert.equal(attempt.headers[localKeyHeader], undefined);
  }
});

const chat = (text, followup = false) => Buffer.from(JSON.stringify({
  model: 'fixture',
  messages: [
    { role: 'system', content: followup ? 'more context' : 'start' },
    { role: 'user', content: followup ? [{ type: 'text', text }] : text },
    ...(followup ? [{ role: 'assistant', content: 'tool result' }, { role: 'user', content: 'next' }] : []),
  ],
}));
const slots = attempts => attempts.map(a => a.headers.authorization);

test('sticky is the default for old and new profiles; round robin deliberately ignores hints', async t => {
  for (const strategy of [undefined, 'sticky', 'roundRobin']) {
    const { alpha, attempts, events } = await poolFixture(t, (_req, res) => res.end(), {}, { strategy });
    for (const body of [chat('a'), chat('a', true), chat('b'), chat('a'), chat('b', true)]) {
      assert.equal((await begin(alpha, { body }).result).status, 200);
    }
    const expected = strategy === 'roundRobin' ? ['one', 'two', 'one', 'two', 'one'] : ['one', 'one', 'two', 'one', 'two'];
    assert.deepEqual(slots(attempts), expected.map(k => 'Bearer ' + k));
    assert.ok(!events.some(e => e.kind === 'no-affinity'));
  }
});

test('explicit conversation hints are local, and unidentifiable requests rotate without a binding', async t => {
  const { alpha, attempts, events } = await poolFixture(t, (_req, res) => res.end());
  const header = 'x-rate-limit-proxy-conversation-id';
  const headers = { [header]: 'first-private-id' };
  await begin(alpha, { headers, body: chat('secret-opener') }).result;
  await begin(alpha, { headers, body: chat('other-opener') }).result;
  await begin(alpha, { headers: { [header]: 'second-id' }, body: chat('secret-opener') }).result;
  await begin(alpha, { body: bytes }).result;
  await begin(alpha, { body: bytes }).result;
  assert.deepEqual(slots(attempts), ['Bearer one', 'Bearer one', 'Bearer two', 'Bearer one', 'Bearer two']);
  assert.ok(attempts.every(a => !(header in a.headers)));
  assert.equal(events.filter(e => e.kind === 'no-affinity').length, 2);
  assert.doesNotMatch(JSON.stringify(events), /private-id|secret-opener/);
});

test('busy affinity serializes simultaneous turns without blocking unrelated chats; cooldown remaps queued turns', async t => {
  for (const rejected of [false, true]) {
    let respond;
    const { alpha, attempts, events } = await poolFixture(t, (_req, res, count) => {
      if (count !== 1) return res.end('ok');
      respond = () => rejected ? throttled(res, transient, { 'retry-after': '20' }) : res.end('ok');
    }, {}, { allowKeyFailover: true });
    const first = begin(alpha, { body: chat('open') });
    await until(() => respond);
    const same = begin(alpha, { body: chat('open', true) });
    await until(() => events.filter(e => e.kind === 'accepted').length === 2);
    assert.equal((await begin(alpha, { body: chat('unrelated') }).result).status, 200);
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[1].body, chat('unrelated'));
    respond();
    assert.equal((await first.result).status, 200);
    assert.equal((await same.result).status, 200);
    assert.deepEqual(slots(attempts), rejected
      ? ['Bearer one', 'Bearer two', 'Bearer two', 'Bearer two']
      : ['Bearer one', 'Bearer two', 'Bearer one']);
  }
});

test('verified alternate-key replay preserves bytes, idempotency and affinity after recovery', async t => {
  const { alpha, attempts, events } = await poolFixture(t, (_req, res, count) => {
    if (count === 1) return throttled(res, transient, { 'retry-after': '0' });
    res.end('accepted');
  }, {}, { allowKeyFailover: true });
  await begin(alpha, { body: chat('open'), headers: { 'idempotency-key': 'test-id' } }).result;
  assert.deepEqual(attempts[1].body, attempts[0].body);
  assert.equal(attempts[1].headers['idempotency-key'], 'test-id');
  await sleep(300);
  await begin(alpha, { body: chat('open', true) }).result;
  await begin(alpha, { body: chat('other') }).result;
  assert.deepEqual(slots(attempts), ['Bearer one', 'Bearer two', 'Bearer two', 'Bearer one']);
  assert.equal(events.filter(e => e.kind === 'failover' && e.previousSlot === 1 && e.slot === 2).length, 1);
});

test('same-key retry and remapped turns wait for each other without undoing the newer assignment', async t => {
  let releaseTurn, releaseRetry;
  const { alpha, attempts, events } = await poolFixture(t, (_req, res, count) => {
    if (count === 1) return throttled(res, transient, { 'retry-after': '0' });
    if (count === 2) releaseTurn = () => res.end('turn');
    else if (count === 3) releaseRetry = () => res.end('retry');
    else res.end('later');
  }, { budgetMs: 4000 });
  const original = begin(alpha, { body: chat('same') });
  await until(() => events.some(e => e.kind === 'cooldown'));
  const remapped = begin(alpha, { body: chat('same', true) });
  await until(() => releaseTurn);
  await sleep(320); // Key 1 is ready again, but key 2 still holds the chat.
  const beforeRelease = attempts.length;
  releaseTurn();
  await until(() => releaseRetry);
  const later = begin(alpha, { body: chat('same', true) });
  await until(() => events.filter(e => e.kind === 'accepted').length === 3);
  // An unrelated request can still use key 2 while the replay holds this chat.
  await begin(alpha, { body: chat('unrelated') }).result;
  const duringRetry = attempts.length;
  releaseRetry();
  for (const request of [original, remapped, later]) assert.equal((await request.result).status, 200);
  assert.equal(beforeRelease, 2);
  assert.equal(duringRetry, 4);
  assert.deepEqual(attempts[2].body, attempts[0].body);
  assert.deepEqual(attempts[3].body, chat('unrelated'));
  assert.deepEqual(slots(attempts), ['Bearer one', 'Bearer two', 'Bearer one', 'Bearer two', 'Bearer two']);
});

test('legacy authorization, round robin and short budgets never replay across keys', async t => {
  for (const routing of [{}, { strategy: 'roundRobin', allowKeyFailover: true }, { allowKeyFailover: true }]) {
    const limits = !routing.strategy && routing.allowKeyFailover ? { budgetMs: 1000, responseReserveMs: 1200 } : {};
    const { alpha, attempts } = await poolFixture(t, (_req, res, count) => {
      if (count === 1) return throttled(res, transient, { 'retry-after': '10' });
      res.end();
    }, limits, routing);
    assert.equal((await begin(alpha, { body: chat('a') }).result).status, 429);
    assert.equal(attempts.length, 1);
    assert.equal((await begin(alpha, { body: chat('a') }).result).status, 200);
    assert.deepEqual(slots(attempts), ['Bearer one', 'Bearer two']);
  }
});

test('a second classified 429 ends failover and publishes both cooldowns', async t => {
  const { alpha, attempts } = await poolFixture(t, (_req, res, count) => {
    throttled(res, transient, { 'retry-after': String(count * 10) });
  }, {}, { allowKeyFailover: true });
  const result = await begin(alpha, { body: chat('a') }).result;
  assert.equal(result.status, 429);
  assert.equal(result.headers['retry-after'], '20');
  const exhausted = await begin(alpha, { body: chat('a') }).result;
  assert.equal(exhausted.status, 429);
  assert.equal(exhausted.headers['retry-after'], '10');
  assert.deepEqual(slots(attempts), ['Bearer one', 'Bearer two']);
});

test('failover cannot follow terminal, ambiguous, network or committed responses', async t => {
  for (const mode of ['terminal', 'unknown', 'ambiguous', 'network', 'stream']) {
    const { alpha, attempts } = await poolFixture(t, (_req, res) => {
      if (mode === 'network') return res.destroy();
      if (mode === 'stream') {
        res.write('partial');
        return setTimeout(() => res.destroy(), 30);
      }
      res.writeHead(429, { 'retry-after': '1', 'content-type': 'application/json' });
      if (mode === 'ambiguous') return res.end('{"error":{"code":"tokens_busy","code":"quota_hold"}}');
      res.end(JSON.stringify({ error: mode === 'terminal' ? { code: 'tokens_busy', type: 'quota_hold' } : { code: 'other' } }));
    }, {}, { allowKeyFailover: true });
    const result = begin(alpha, { body: chat('a') }).result;
    if (mode === 'stream') await assert.rejects(result);
    else assert.equal((await result).status, mode === 'network' ? 502 : 429);
    assert.deepEqual(slots(attempts), ['Bearer one']);
  }
});

test('operator cancellation and client disconnect both prevent queued alternate dispatch', async t => {
  for (const disconnect of [false, true]) {
    let release;
    const { alpha, attempts, events, listener } = await poolFixture(t, (_req, res, count) => {
      if (count === 1) release = () => res.end('ok');
      else throttled(res, transient, { 'retry-after': '1' });
    }, {}, { allowKeyFailover: true });
    const busy = begin(alpha, { body: chat('busy') });
    await until(() => release);
    const held = begin(alpha, { body: chat('blocked') });
    await until(() => events.some(e => e.kind === 'cooldown'));
    if (disconnect) {
      const cancelled = assert.rejects(held.result);
      held.cancel();
      await cancelled;
      await until(() => events.some(e => e.kind === 'cancelled'));
    } else {
      assert.equal(listener.cancelPendingRetries('alpha'), 1);
      assert.deepEqual((await held.result).body, errorBytes);
    }
    release();
    await busy.result;
    assert.equal(attempts.length, 2);
  }
});

test('the same opener can have independent assignments on two sticky routes', async t => {
  const { startListener } = require('../out/proxy');
  const { config, proxy, attempts } = await setup(t, (_req, res) => res.end('ok'));
  await proxy.stop();
  const listener = await startListener({ port: 0 }, [
    { ...config, id: 'alpha', keys: ['a1', 'a2'] },
    { ...config, id: 'beta', keys: ['b1', 'b2'], localKey: 'other' },
  ], { ca });
  t.after(() => listener.stop());
  const alpha = listener.endpoint;
  const beta = alpha.replace('/alpha/', '/beta/');
  await begin(alpha, { body: chat('shared') }).result;
  await begin(beta, { body: chat('another'), auth: 'other' }).result;
  await begin(beta, { body: chat('shared'), auth: 'other' }).result;
  await begin(alpha, { body: chat('shared', true) }).result;
  await begin(beta, { body: chat('shared', true), auth: 'other' }).result;
  assert.deepEqual(slots(attempts), ['Bearer a1', 'Bearer b1', 'Bearer b2', 'Bearer a1', 'Bearer b2']);
});
