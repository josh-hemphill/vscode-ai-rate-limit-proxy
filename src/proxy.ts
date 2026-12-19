import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, validateHeaderValue } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { Agent, request as httpsRequest } from 'node:https';
import type { Socket } from 'node:net';
import { finished } from 'node:stream/promises';
import { conversationHint } from './affinity';
import { CompletionMarker } from './completion';
import { DispatchQueue, DispatchUnavailable } from './dispatch';
import { cooldownDeadline, retryDelay } from './retry';
import type { RetryPolicy } from './retry';

export const loopback = '127.0.0.1';
export const route = '/v1/chat/completions';
export const localKeyHeader = 'x-rate-limit-proxy-key';
export const defaultWaitBudgetSeconds = 80;
const maxWaitBudgetSeconds = Math.floor(2_147_483_647 / 1000); // Node's maximum timer delay in milliseconds.

export function validateWaitBudgetSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maxWaitBudgetSeconds) {
    throw new RangeError(`Set the wait budget to a whole number of seconds from 1 to ${maxWaitBudgetSeconds}.`);
  }
  return value;
}

export const defaultStreamIdleSeconds = 300;

export function validateStreamIdleSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maxWaitBudgetSeconds) {
    throw new RangeError(`Set the stream idle timeout to a whole number of seconds from 1 to ${maxWaitBudgetSeconds}.`);
  }
  return value;
}

type StreamFailure = 'idle' | 'write' | 'interrupted';
type Completion = 'http' | 'done' | 'missing-marker';

export type ProxyEvent = { readonly requestId: number; readonly profile?: string; readonly slot?: number } & EventDetail;
type EventDetail = (
  | { readonly kind: 'accepted' | 'no-affinity' }
  | { readonly kind: 'failover'; readonly previousSlot: number }
  | { readonly kind: 'complete'; readonly completion: Completion }
  | { readonly kind: 'stream-error'; readonly reason: StreamFailure }
  | { readonly kind: 'cooldown'; readonly waitMs: number }
  | { readonly kind: 'replay' | 'cancelled' }
  | { readonly kind: 'response'; readonly status: number; readonly source: 'upstream' }
  | { readonly kind: 'response'; readonly status: number; readonly source: 'local'; readonly detail: string });

export type Strategy = 'sticky' | 'roundRobin';

export interface Endpoint {
  readonly strategy?: Strategy;
  readonly allowKeyFailover?: boolean;
  readonly id?: string;
  readonly upstream: string;
  readonly auth: 'bearer' | 'api-key' | 'x-api-key';
  readonly keys: readonly string[];
  readonly localKey: string;
  readonly retry: RetryPolicy;
}

export interface ListenerSettings {
  readonly port: number;
  readonly streamIdleSeconds?: number;
  readonly waitBudgetSeconds?: number;
}

export interface ProxyConfig extends ListenerSettings, Omit<Endpoint, 'keys' | 'id'> {
  readonly upstreamKey: string;
}

export const validId = (id: string) => /^[a-z][a-z0-9-]{0,31}$/.test(id) && id !== 'default';
export const pathFor = (id?: string) => id === undefined ? route : '/profiles/' + id + route;

const defaults = {
  budgetMs: defaultWaitBudgetSeconds * 1000,
  responseReserveMs: 5_000,
  uploadMs: 10_000,
  inspectMs: 1_000,
  streamIdleMs: defaultStreamIdleSeconds * 1000,
  bodyIdleMs: 30_000,
  writeStallMs: 15_000,
  headerMs: 5_000,
  keepAliveMs: 5_000,
  sockets: 24,
  requests: 8,
  bodyBytes: 8 * 1024 * 1024,
  errorBytes: 64 * 1024,
};

export const proxyLimits = Object.freeze(defaults);

// Optional per-route adapter. Prepare once before dispatch; transform only a
// complete successful SSE response, before committing anything downstream.
interface Adapter {
  prepare(body: Buffer, signal: AbortSignal): Promise<{
    body: Buffer;
    convert(sse: Buffer, signal: AbortSignal): Promise<Buffer>;
  }>;
}

interface StartOptions {
  readonly adapters?: ReadonlyMap<string, Adapter>;
  readonly rejectOrigin?: boolean;
  readonly onFinish?: (requestId: number) => void;
  readonly onAttempt?: (requestId: number, slot: number) => void;
  readonly onEvent?: (event: ProxyEvent) => void;
  readonly limits?: Partial<typeof defaults>;
  readonly ca?: string | Buffer;
}

export interface RunningProxy {
  readonly endpoint: string;
  cancelPendingRetries(profile?: string): number;
  stop(): Promise<void>;
}

class ProxyFailure extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

class InspectionExpired extends Error {}

type Chunk = IteratorResult<Buffer>;

function interruptible<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    result.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

class BodyReader {
  private readonly iterator: AsyncIterator<Buffer>;
  private pending: Promise<Chunk> | undefined;

  constructor(stream: IncomingMessage) {
    this.iterator = stream.iterator({ destroyOnReturn: false });
  }

  async next(signal: AbortSignal): Promise<Chunk> {
    signal.throwIfAborted();
    this.pending ??= this.iterator.next();
    const result = await interruptible(this.pending, signal);
    this.pending = undefined;
    return result;
  }
}

export function validateUpstream(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Enter a full HTTPS upstream endpoint URL.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || rawUrl.includes('#')) {
    throw new Error('Use an HTTPS endpoint without embedded credentials or a fragment.');
  }
  return url;
}

export function upstreamHeader(auth: ProxyConfig['auth'], key: string): [string, string] {
  if (!key || !/^[!-~]+$/.test(key)) throw new Error('Enter a valid upstream API key.');
  const header: [string, string] = auth === 'bearer' ? ['authorization', 'Bearer ' + key] : [auth, key];
  validateHeaderValue(...header);
  return header;
}

const hopHeaders = [
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
];
const requestHeaders = ['accept', 'content-type', 'content-encoding', 'idempotency-key', 'via'];

function excludedHeaders(headers: IncomingHttpHeaders): Set<string> {
  return new Set([...hopHeaders, ...(headers.connection ?? '').toLowerCase().split(',').map((name) => name.trim())]);
}

function responseHeaders(upstream: IncomingMessage): string[] {
  const excluded = excludedHeaders(upstream.headers);
  const forwarded: string[] = [];
  for (let offset = 0; offset < upstream.rawHeaders.length; offset += 2) {
    const name = upstream.rawHeaders[offset];
    if (!excluded.has(name.toLowerCase())) forwarded.push(name, upstream.rawHeaders[offset + 1]);
  }
  return forwarded;
}

function forwardHeaders(
  request: IncomingMessage, body: Buffer, auth: [string, string],
): OutgoingHttpHeaders {
  const omitted = excludedHeaders(request.headers);
  const headers: OutgoingHttpHeaders = {};
  for (const name of requestHeaders) {
    const value = request.headers[name];
    if (value !== undefined && !omitted.has(name)) headers[name] = value;
  }
  headers['content-length'] = body.length;
  headers['accept-encoding'] = 'identity';
  headers.via = [headers.via, `${request.httpVersion} ai-rate-limit-proxy`].filter(Boolean).join(', ');
  headers[auth[0]] = auth[1];
  return headers;
}

function sendFailure(response: ServerResponse, failure: ProxyFailure, headers: OutgoingHttpHeaders = {}): void {
  response.writeHead(failure.status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify({ error: { type: 'rate_limit_proxy_error', message: failure.message } }));
}

function sameKey(header: string | string[] | undefined, token: Buffer): boolean {
  if (typeof header !== 'string' || Buffer.byteLength(header) !== token.length) return false;
  return timingSafeEqual(Buffer.from(header), token);
}

async function readUpload(request: IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  if (Number(request.headers['content-length']) > maxBytes) throw new ProxyFailure(413, 'Request body is too large.');
  const reader = new BodyReader(request);
  const chunks: Buffer[] = [];
  let size = 0;
  while (true) {
    const next = await reader.next(signal);
    if (next.done) return Buffer.concat(chunks, size);
    size += next.value.length;
    if (size > maxBytes) throw new ProxyFailure(413, 'Request body is too large.');
    chunks.push(next.value);
  }
}

function getResponse(
  url: URL, headers: OutgoingHttpHeaders, body: Buffer, agent: Agent, signal: AbortSignal,
): Promise<IncomingMessage> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, { method: 'POST', headers, agent, rejectUnauthorized: true }, (response) => {
      signal.removeEventListener('abort', cancel);
      response.on('error', () => { /* The reader handles incomplete messages. */ });
      resolve(response);
    });
    const cancel = () => request.destroy(new Error('Upstream request aborted'));
    signal.addEventListener('abort', cancel, { once: true });
    request.on('error', () => {
      signal.removeEventListener('abort', cancel);
      reject(signal.aborted ? signal.reason : new ProxyFailure(502, 'Upstream connection failed.'));
    });
    request.once('upgrade', (_response, socket) => {
      signal.removeEventListener('abort', cancel);
      socket.destroy();
      reject(new ProxyFailure(502, 'Upstream protocol upgrades are unsupported.'));
    });
    request.end(body);
  });
}

interface Buffered429 {
  readonly headers: string[];
  readonly body: Buffer;
}

function send429(response: ServerResponse, error: Buffered429): void {
  response.writeHead(429, error.headers);
  response.end(error.body);
}

interface Inspection {
  readonly chunks: Buffer[];
  readonly complete: boolean;
}

async function inspect429(
  upstream: IncomingMessage, reader: BodyReader, maxBytes: number, signal: AbortSignal,
): Promise<Inspection> {
  if ((upstream.headers['content-encoding'] ?? 'identity').toLowerCase() !== 'identity'
      || Number(upstream.headers['content-length']) > maxBytes) return { chunks: [], complete: false };
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.next(signal);
      if (result.done) {
        if (!upstream.complete) throw new Error('Truncated upstream body');
        return { chunks, complete: true };
      }
      chunks.push(result.value);
      size += result.value.length;
      if (size > maxBytes) return { chunks, complete: false };
    }
  } catch (error) {
    if (error instanceof InspectionExpired) return { chunks, complete: false };
    if (signal.aborted) throw signal.reason;
    throw new ProxyFailure(502, 'Upstream response was interrupted.');
  }
}

class StreamTimeout extends Error {
  constructor(readonly reason: 'idle' | 'write') { super(reason); }
}

async function bounded<T>(ms: number, reason: 'idle' | 'write', signal: AbortSignal,
  task: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const timer = timedFailure(ms, new StreamTimeout(reason));
  const combined = AbortSignal.any([signal, timer.signal]);
  try {
    return await task(combined);
  } catch (error) {
    throw combined.aborted ? combined.reason : error;
  } finally {
    timer.clear();
  }
}

async function relay(
  upstream: IncomingMessage, reader: BodyReader, response: ServerResponse, prefix: Buffer[],
  signal: AbortSignal, limits: typeof defaults,
): Promise<Completion> {
  const status = upstream.statusCode!;
  const sse = status >= 200 && status < 300
    && upstream.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'text/event-stream';
  const marker = sse && (upstream.headers['content-encoding'] ?? 'identity').toLowerCase() === 'identity'
    ? new CompletionMarker() : undefined;
  const write = async (chunk: Buffer) => {
    marker?.push(chunk);
    if (!response.write(chunk)) {
      await bounded(limits.writeStallMs, 'write', signal, (signal) => once(response, 'drain', { signal }));
    }
  };

  signal.throwIfAborted();
  response.writeHead(status, responseHeaders(upstream));
  response.flushHeaders();

  for (const chunk of prefix) await write(chunk);
  while (true) {
    const result = await bounded(sse ? limits.streamIdleMs : limits.bodyIdleMs, 'idle', signal, (s) => reader.next(s));
    if (result.done) break;
    await write(result.value);
  }
  if (!upstream.complete) throw new Error('Truncated upstream response');
  response.end();
  await bounded(limits.writeStallMs, 'write', signal, (signal) => finished(response, {
    readable: false, cleanup: true, signal,
  }));
  return !marker ? 'http' : marker.seen ? 'done' : 'missing-marker';
}

function awaitWriteCompletion(response: ServerResponse, signal: AbortSignal, timeoutMs: number): Promise<void> {
  return finished(response, {
    readable: false,
    cleanup: true,
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  });
}

function timedFailure(ms: number, error: Error): { signal: AbortSignal; clear(): void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(error), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

export function startProxy(config: ProxyConfig, options: StartOptions = {}): Promise<RunningProxy> {
  return startListener(config, [{ ...config, keys: [config.upstreamKey] }], options);
}

export function validateEndpoints(endpoints: readonly Endpoint[]): void {
  const paths = new Set<string>();
  const local = new Set<string>();
  const credentials = new Set<string>();
  if (!endpoints.length || endpoints.filter(e => e.id !== undefined).length > 8) throw new Error('Invalid endpoint count.');
  for (const endpoint of endpoints) {
    const { id, keys, localKey, auth } = endpoint;
    if (endpoint.strategy !== undefined && endpoint.strategy !== 'sticky' && endpoint.strategy !== 'roundRobin') {
      throw new Error('Invalid endpoint balancing strategy.');
    }
    if (endpoint.allowKeyFailover !== undefined && typeof endpoint.allowKeyFailover !== 'boolean') {
      throw new Error('Invalid key failover permission.');
    }
    const path = pathFor(id);
    if ((id !== undefined && !validId(id)) || paths.has(path)) throw new Error('Invalid or duplicate route.');
    paths.add(path);
    if (!/^[!-~]+$/.test(localKey) || local.has(localKey)) throw new Error('Invalid or duplicate local key.');
    local.add(localKey);
    const url = validateUpstream(endpoint.upstream).href;
    if (!['bearer', 'api-key', 'x-api-key'].includes(auth) || keys.length < 1 || keys.length > 8) {
      throw new Error('Invalid key pool.');
    }
    for (const key of keys) {
      upstreamHeader(auth, key);
      const identity = JSON.stringify([url, key]);
      if (credentials.has(identity)) throw new Error('Duplicate upstream key for the same endpoint.');
      credentials.add(identity);
    }
  }
}

export async function startListener(
  config: ListenerSettings, endpoints: readonly Endpoint[], options: StartOptions = {},
): Promise<RunningProxy> {
  validateEndpoints(endpoints);
  const budgetMs = validateWaitBudgetSeconds(config.waitBudgetSeconds ?? defaultWaitBudgetSeconds) * 1000;
  const streamIdleMs = validateStreamIdleSeconds(config.streamIdleSeconds ?? defaultStreamIdleSeconds) * 1000;
  const limits = { ...defaults, budgetMs, streamIdleMs, ...options.limits };
  const sockets = new Set<Socket>();
  const closing = new AbortController();
  const now = () => performance.now();
  let active = 0;
  const routes = new Map(endpoints.map(endpoint => [pathFor(endpoint.id), {
    id: endpoint.id,
    sticky: endpoint.keys.length > 1 && endpoint.strategy !== 'roundRobin',
    allowKeyFailover: endpoint.allowKeyFailover === true,
    url: validateUpstream(endpoint.upstream),
    key: Buffer.from(endpoint.localKey),
    retry: endpoint.retry,
    lanes: endpoint.keys.map(key => ({
      auth: upstreamHeader(endpoint.auth, key),
      agent: new Agent({ keepAlive: true, maxSockets: limits.requests, maxFreeSockets: 1, ca: options.ca }),
    })),
    dispatch: new DispatchQueue(now, endpoint.keys.length),
    active: 0,
    pendingRetries: new Set<AbortController>(),
  }]));
  const sweep = setInterval(() => {
    for (const target of routes.values()) target.dispatch.prune();
  }, 60_000);
  sweep.unref();
  const destroyAgents = () => {
    clearInterval(sweep);
    for (const target of routes.values()) {
      target.dispatch.clearAffinity();
      for (const lane of target.lanes) lane.agent.destroy();
    }
  };
  let sequence = 0;

  const server = createServer({
    headersTimeout: limits.headerMs,
    requestTimeout: limits.uploadMs + limits.headerMs,
    connectionsCheckingInterval: Math.min(250, limits.headerMs, limits.uploadMs),
    keepAliveTimeout: limits.keepAliveMs,
    maxHeaderSize: 16 * 1024,
  });
  server.maxConnections = limits.sockets;

  async function handle(request: IncomingMessage, response: ServerResponse, expectContinue: boolean): Promise<void> {
    const requestId = ++sequence;
    const target = routes.get(request.url ?? '');
    let index: number | undefined;
    const event = (message: EventDetail) => options.onEvent?.({
      requestId, profile: target ? target.id : 'unknown', slot: index === undefined ? undefined : index + 1, ...message,
    });
    const closeEarly = { connection: 'close' };
    const rejectLocal = (failure: ProxyFailure, headers: OutgoingHttpHeaders = closeEarly) => {
      event({ kind: 'response', status: failure.status, source: 'local', detail: failure.message });
      sendFailure(response, failure, headers);
    };
    if (request.headers.host !== `${loopback}:${port}` || !target || (options.rejectOrigin && request.headers.origin !== undefined)) {
      rejectLocal(new ProxyFailure(404, 'Unknown proxy endpoint.'));
      return;
    }
    if (request.method !== 'POST') {
      rejectLocal(new ProxyFailure(405, 'Only POST is supported.'), { ...closeEarly, allow: 'POST' });
      return;
    }
    const { url, key, dispatch, pendingRetries } = target;
    const explicitKey = request.headers[localKeyHeader];
    const bearer = /^Bearer ([^ ]+)$/i.exec(request.headers.authorization ?? '')?.[1];
    // Some Custom Endpoint clients send the legacy custom header without interpolating it.
    const suppliedKey = explicitKey === '${apiKey}' ? bearer : explicitKey ?? bearer;
    if (!sameKey(suppliedKey, key)) {
      rejectLocal(new ProxyFailure(401, 'Use the local proxy API key in the Custom Endpoint configuration.'));
      return;
    }
    if (target.active >= limits.requests || active >= 16) {
      rejectLocal(new ProxyFailure(503, 'Local proxy capacity is full.'));
      return;
    }

    active++;
    target.active++;
    event({ kind: 'accepted' });
    const client = new AbortController();
    const cancel = () => { if (!response.writableFinished) client.abort(); };
    response.once('close', cancel);
    response.on('error', cancel);
    const lifetime = AbortSignal.any([client.signal, closing.signal]);
    const deadline = now() + limits.budgetMs;
    const headerTimer = timedFailure(limits.budgetMs, new ProxyFailure(504, 'Upstream response timed out.'));
    const beforeResponse = AbortSignal.any([lifetime, headerTimer.signal]);
    let upstream: IncomingMessage | undefined;
    let pendingRetry: AbortController | undefined;
    const finishWrite = () => awaitWriteCompletion(response, lifetime, limits.writeStallMs);
    const return429 = (result: Buffered429) => {
      send429(response, result);
      event({ kind: 'response', status: 429, source: 'upstream' });
      return finishWrite();
    };

    try {
      const uploadTimer = timedFailure(limits.uploadMs, new ProxyFailure(408, 'Request upload timed out.'));
      const uploadSignal = AbortSignal.any([beforeResponse, uploadTimer.signal]);
      let body: Buffer;
      try {
        if (expectContinue && !(Number(request.headers['content-length']) > limits.bodyBytes)) response.writeContinue();
        body = await readUpload(request, limits.bodyBytes, uploadSignal);
      } catch (error) {
        if (headerTimer.signal.aborted && error === headerTimer.signal.reason) {
          throw new ProxyFailure(408, 'The proxy wait budget expired while reading the request upload.');
        }
        throw error;
      } finally {
        uploadTimer.clear();
      }
      const affinity = target.sticky ? conversationHint(request.headers, body) : undefined;
      const adapter = target.id && options.adapters?.get(target.id);
      if (adapter && (request.headers['content-encoding'] ?? 'identity').toLowerCase() !== 'identity') {
        throw new ProxyFailure(400, 'Expected uncompressed request.');
      }
      const prepared = adapter ? await adapter.prepare(body, beforeResponse) : undefined;
      if (prepared) {
        if (prepared.body.length > limits.bodyBytes) {
          throw new ProxyFailure(400, 'Unsupported adapted request.');
        }
        body = prepared.body;
      }
      if (target.sticky && !affinity) event({ kind: 'no-affinity' });
      let retained: Buffered429 | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        const previous = index;
        const pinned = target.sticky && target.allowKeyFailover ? undefined : previous;
        let release: (until: number) => void;
        let cooldown = 0;
        try {
          const waitSignal = pendingRetry ? AbortSignal.any([lifetime, pendingRetry.signal]) : lifetime;
          const latest = deadline - (attempt ? limits.responseReserveMs : 0);
          ({ index, release } = await dispatch.enter(latest, waitSignal, pinned, affinity));
        } catch (error) {
          lifetime.throwIfAborted();
          if (pendingRetry?.signal.aborted && retained) {
            await return429(retained);
            return;
          }
          if (!(error instanceof DispatchUnavailable)) throw error;
          if (retained) {
            await return429(retained);
          } else if (error.cooldownUntil !== undefined) {
            const remaining = Math.max(0, Math.ceil((error.cooldownUntil - now()) / 1000));
            const retryHeader: OutgoingHttpHeaders = Number.isFinite(remaining) ? { 'retry-after': String(remaining) } : {};
            rejectLocal(new ProxyFailure(429, 'Upstream cooldown exceeds this request’s wait budget.'), retryHeader);
            await finishWrite();
          } else {
            throw new ProxyFailure(503, 'Local dispatch queue timed out.');
          }
          return;
        }

        let stream: { reader: BodyReader; prefix: Buffer[] } | undefined;
        let terminal: Buffered429 | undefined;
        try {
          lifetime.throwIfAborted();
          if (!attempt && now() >= deadline) throw new ProxyFailure(503, 'Local dispatch queue timed out.');
          if (pendingRetry) {
            pendingRetries.delete(pendingRetry);
            if (pendingRetry.signal.aborted || now() >= deadline - limits.responseReserveMs) terminal = retained;
            else if (previous !== undefined && index !== previous) event({ kind: 'failover', previousSlot: previous + 1 });
            else event({ kind: 'replay' });
          }
          if (!terminal) {
            const { auth, agent } = target.lanes[index];
            const headers = forwardHeaders(request, body, auth);
            if (prepared) headers['content-type'] = 'application/json';
            options.onAttempt?.(requestId, index + 1);
            upstream = await getResponse(url, headers, body, agent, beforeResponse);
            const status = upstream.statusCode!;
            const reader = new BodyReader(upstream);
            if (status >= 300 && status < 400 && status !== 304) throw new ProxyFailure(502, 'The fixed upstream returned a redirect.');
            if (status === 429) {
              const inspectionTimer = timedFailure(limits.inspectMs, new InspectionExpired());
              try {
                const inspectionSignal = AbortSignal.any([beforeResponse, inspectionTimer.signal]);
                const inspection = await inspect429(upstream, reader, limits.errorBytes, inspectionSignal);
                beforeResponse.throwIfAborted();
                if (inspection.complete) {
                  retained = { headers: responseHeaders(upstream), body: Buffer.concat(inspection.chunks) };
                  const delay = retryDelay(upstream.rawHeaders, retained.body, target.retry);
                  if (delay !== undefined) {
                    cooldown = Math.max(cooldown, cooldownDeadline(now(), delay));
                    event({ kind: 'cooldown', waitMs: cooldown - now() });
                  }
                  if (delay === undefined || attempt === 1) {
                    terminal = retained;
                  } else {
                    pendingRetry = new AbortController();
                    pendingRetries.add(pendingRetry);
                    upstream = undefined;
                  }
                } else {
                  stream = { reader, prefix: inspection.chunks };
                }
              } finally {
                inspectionTimer.clear();
              }
            } else {
              stream = { reader, prefix: [] };
            }
          }
        } finally {
          release(cooldown);
        }
        if (terminal) {
          await return429(terminal);
          return;
        }
        if (stream) {
          beforeResponse.throwIfAborted();
          if (prepared && upstream!.statusCode! >= 200 && upstream!.statusCode! < 300) {
            const source = upstream!;
            if (source.statusCode !== 200 || (source.headers['content-encoding'] ?? 'identity').toLowerCase() !== 'identity'
                || source.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'text/event-stream') {
              throw new ProxyFailure(502, 'Expected uncompressed event stream.');
            }
            const chunks: Buffer[] = [];
            let bytes = 0;
            for (;;) {
              const chunk = await bounded(limits.streamIdleMs, 'idle', beforeResponse, s => stream.reader.next(s));
              if (chunk.done) break;
              bytes += chunk.value.length;
              if (bytes > limits.bodyBytes) throw new ProxyFailure(502, 'Adapter response too large.');
              chunks.push(chunk.value);
            }
            if (!source.complete) throw new ProxyFailure(502, 'Incomplete adapter response.');
            const result = await prepared.convert(Buffer.concat(chunks), beforeResponse);
            beforeResponse.throwIfAborted();
            if (result.length > limits.bodyBytes) throw new ProxyFailure(502, 'Adapter output too large.');
            headerTimer.clear();
            event({ kind: 'response', status: 200, source: 'upstream' });
            response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
            response.end(result);
            await finishWrite();
            event({ kind: 'complete', completion: 'done' });
            return;
          }
          headerTimer.clear();
          event({ kind: 'response', status: upstream!.statusCode!, source: 'upstream' });
          const completion = await relay(upstream!, stream.reader, response, stream.prefix, lifetime, limits);
          event({ kind: 'complete', completion });
          return;
        }
      }
    } catch (error) {
      if (!lifetime.aborted && !response.destroyed && !response.headersSent) {
        const failure = error instanceof ProxyFailure ? error : new ProxyFailure(502, 'Proxy request failed.');
        rejectLocal(failure, request.complete ? {} : closeEarly);
        await finishWrite();
      } else {
        if (!lifetime.aborted && response.headersSent) event({ kind: 'stream-error', reason: error instanceof StreamTimeout ? error.reason : 'interrupted' });
        if (!response.destroyed) response.destroy();
      }
    } finally {
      headerTimer.clear();
      if (pendingRetry) pendingRetries.delete(pendingRetry);
      if (upstream && !upstream.readableEnded) upstream.destroy();
      response.off('close', cancel);
      active--;
      target.active--;
      if (client.signal.aborted || (options.onFinish && closing.signal.aborted)) event({ kind: 'cancelled' });
      options.onFinish?.(requestId);
    }
  }

  const accept = (request: IncomingMessage, response: ServerResponse, expectContinue = false) => {
    void handle(request, response, expectContinue).catch(() => response.destroy());
  };
  server.on('request', accept);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('checkContinue', (request, response) => accept(request, response, true));
  server.on('connect', (_request, socket) => socket.destroy());
  server.on('upgrade', (_request, socket) => socket.destroy());

  let port: number;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, loopback, () => {
        server.off('error', reject);
        resolve();
      });
    });
    port = (server.address() as { port: number }).port;
  } catch (error) {
    destroyAgents();
    throw error;
  }

  let stopped: Promise<void> | undefined;
  return {
    endpoint: `http://${loopback}:${port}${pathFor(endpoints[0].id)}`,
    cancelPendingRetries(profile) {
      const eligible = [...(routes.get(pathFor(profile))?.pendingRetries ?? [])].filter(p => !p.signal.aborted);
      for (const pending of eligible) pending.abort();
      return eligible.length;
    },
    stop() {
      return stopped ??= new Promise((resolve) => {
        closing.abort();
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
        destroyAgents();
      });
    },
  };
}
