import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const key = 'compatibility-fixture-local-only';
const model = 'compat-429';
const route = '/v1/chat/completions';
const filePath = process.argv[2];
const httpsOnly = process.argv[3] === '--https';
const tls = httpsOnly
  ? { cert: await readFile(process.argv[4]), key: await readFile(process.argv[5]) }
  : undefined;
const sentinel = 'fixture-file-content-7f328a';
const toolId = 'call_fixture_read';
const cases = new Map();

function log(event, fields = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}

async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) throw new Error('Fixture request exceeded 4 MiB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function json(response, status, body, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

function serverFor(handle, tlsOptions) {
  const listener = (request, response) => {
    handle(request, response).catch((error) => {
      if (response.destroyed || error.name === 'AbortError') return;
      log('fixture_error', { message: error.message });
      if (response.headersSent) response.destroy();
      else json(response, 502, { error: { message: 'Fixture request failed' } });
    });
  };
  return tlsOptions ? createTlsServer(tlsOptions, listener) : createServer(listener);
}

function readTool(tools) {
  for (const { function: spec } of tools ?? []) {
    if (!spec || !/(^|_)read_file$|^view$/.test(spec.name)) continue;
    const values = { filePath, file_path: filePath, path: filePath, startLine: 1, endLine: 1, start_line: 1, end_line: 1 };
    if ((spec.parameters?.required ?? []).some((field) => !Object.hasOwn(values, field))) continue;
    const fields = spec.parameters?.properties ?? {};
    const args = Object.fromEntries(Object.entries(values).filter(([field]) => Object.hasOwn(fields, field)));
    if (![args.filePath, args.file_path, args.path].includes(filePath)) continue;
    return { index: 0, id: toolId, type: 'function', function: { name: spec.name, arguments: JSON.stringify(args) } };
  }
}

async function stream(response, caseId, tool, isFollowup = false) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  response.flushHeaders();
  const abort = new AbortController();
  response.once('close', () => abort.abort());
  const chunk = (delta, finish = null) => {
    const payload = {
      id: 'chatcmpl-' + (caseId ?? 'background') + (isFollowup ? '-followup' : ''), object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000), model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    };
    response.write('data: ' + JSON.stringify(payload) + '\n\n');
  };

  const content = isFollowup ? 'Fixture tool result received. ' : 'Fixture streaming resumed. ';
  chunk({ role: 'assistant', content });
  log('first_sse', { caseId, isFollowup });
  await sleep(2200, undefined, { signal: abort.signal });
  if (tool) {
    chunk({ tool_calls: [tool] });
    chunk({}, 'tool_calls');
  } else {
    chunk({ content: 'Fixture stream complete.' });
    chunk({}, 'stop');
  }
  response.end('data: [DONE]\n\n');
  log('last_sse', { caseId, isFollowup, tool: tool?.function.name });
}

const upstream = serverFor(async (request, response) => {
  if (httpsOnly && (request.headers.authorization !== 'Bearer fixture-upstream-key'
      || request.headers['x-rate-limit-proxy-key'] || !request.headers.via?.endsWith(' ai-rate-limit-proxy'))) {
    log('unexpected_upstream_auth_or_via');
    json(response, 401, { error: { message: 'Wrong fixture upstream auth or gateway header' } });
    return;
  }
  const body = await readBody(request);
  const payload = JSON.parse(body);
  const messages = payload.messages ?? [];
  const marker = /COMPAT_(\d{1,3})_(HEADER|JSON)_([A-Za-z0-9]+)/;
  const match = messages.map((message) => marker.exec(JSON.stringify(message.content))).findLast(Boolean);
  if (!match) {
    log('unmatched_request', {
      model: payload.model, stream: payload.stream, roles: messages.map((message) => message.role),
      toolCount: payload.tools?.length ?? 0,
    });
    if (payload.stream) await stream(response, null);
    else json(response, 200, { id: 'fixture-background', object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: 'Fixture session' }, finish_reason: 'stop' }] });
    return;
  }

  const [caseId, seconds, hint] = match;
  const state = cases.get(caseId) ?? { attempt: 0 };
  state.attempt++;
  cases.set(caseId, state);
  const toolResults = messages.filter((m) => m.role === 'tool' && m.tool_call_id === toolId);
  const sentinelRead = toolResults.some((m) => JSON.stringify(m.content).includes(sentinel));
  const tool = filePath && !toolResults.length ? readTool(payload.tools) : undefined;
  log('upstream_request', {
    caseId, attempt: state.attempt, stream: payload.stream,
    hash: createHash('sha256').update(body).digest('hex'),
    waitedMs: state.throttleAt === undefined ? undefined : Math.round(performance.now() - state.throttleAt),
    toolResults: toolResults.length, sentinelRead, selectedTool: tool?.function.name,
    readToolNames: (payload.tools ?? []).map((candidate) => candidate.function?.name).filter((name) => /read|view/.test(name ?? '')),
  });

  if (state.attempt === 1) {
    const error = { code: 'fixture_transient_rate_limit', type: 'rate_limit_error', message: 'Simulated temporary token rate limit' };
    const headers = hint === 'HEADER' ? { 'Retry-After': seconds } : {};
    if (hint === 'JSON') error.retry_after_seconds = Number(seconds);
    const responseBody = JSON.stringify({ error });
    response.once('finish', () => {
      state.throttleAt = performance.now();
      log('upstream_429', { caseId, hint, seconds: Number(seconds), phase: 'body-complete' });
    });
    response.writeHead(429, { 'Content-Type': 'application/json', ...headers });
    if (httpsOnly) {
      response.write(responseBody.slice(0, 12));
      log('upstream_429_headers', { caseId });
      await sleep(150);
      response.end(responseBody.slice(12));
    } else response.end(responseBody);
    return;
  }
  if (toolResults.length && !sentinelRead) {
    json(response, 400, { error: { message: 'VS Code did not return the fixture file content' } });
    return;
  }
  await stream(response, caseId, tool, sentinelRead);
}, tls);

const upstreamPort = await listen(upstream, httpsOnly ? Number(process.argv[6] ?? 0) : 0);
if (httpsOnly) {
  log('ready', { upstream: 'https://127.0.0.1:' + upstreamPort + route });
} else {
  const endpoint = 'http://127.0.0.1:' + upstreamPort + route;
  const adapter = serverFor(async (request, response) => {
    if (request.url !== route || request.method !== 'POST') {
      log('route_not_found', { path: request.url, method: request.method });
      json(response, 404, { error: { message: 'Unknown fixture path' } });
      return;
    }
    const bearerMatches = request.headers.authorization === 'Bearer ' + key;
    const fixtureHeaderMatches = request.headers['x-fixture-key'] === key;
    if (!bearerMatches && !fixtureHeaderMatches) {
      log('fixture_auth_missing', { authPresent: !!request.headers.authorization, fixtureHeaderPresent: !!request.headers['x-fixture-key'] });
      json(response, 401, { error: { message: 'Use the fixture bearer key' } });
      return;
    }

    log('downstream_request', { auth: bearerMatches ? 'bearer' : 'fixture-header' });
    const client = new AbortController();
    response.on('close', () => {
      if (response.writableFinished) return;
      log('client_disconnected');
      client.abort();
    });
    const signal = AbortSignal.any([AbortSignal.timeout(180_000), client.signal]);
    const body = await readBody(request);
    const send = () => fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal });
    let result = await send();
    if (result.status === 429) {
      const payload = await result.json();
      if (payload.error?.code !== 'fixture_transient_rate_limit') {
        json(response, 429, payload);
        return;
      }
      const header = result.headers.get('Retry-After');
      const seconds = header === null ? payload.error.retry_after_seconds : Number(header);
      log('adapter_wait', { hint: header === null ? 'JSON' : 'HEADER', seconds });
      const until = performance.now() + seconds * 1000;
      while (performance.now() < until) await sleep(Math.ceil(until - performance.now()), undefined, { signal });
      result = await send();
    }

    const contentType = result.headers.get('Content-Type');
    response.writeHead(result.status, { 'Content-Type': contentType ?? 'application/octet-stream' });
    response.flushHeaders();
    await pipeline(result.body, response, { signal });
  });

  await listen(adapter, 17861);
  log('ready', { adapter: 'http://127.0.0.1:17861' + route, upstreamPort });
}
