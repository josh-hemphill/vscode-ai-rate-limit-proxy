import { describeProxyEvent } from './logging';
import { defaultStreamIdleSeconds, validateStreamIdleSeconds, defaultWaitBudgetSeconds, startProxy, upstreamHeader, validateUpstream, validateWaitBudgetSeconds } from './proxy';
import type { ProxyConfig } from './proxy';

function codeList(env: NodeJS.ProcessEnv, name: string): string[] {
  const raw = env[name];
  if (raw === undefined) return [];
  try {
    const codes: unknown = JSON.parse(raw);
    if (Array.isArray(codes) && codes.every((code) => typeof code === 'string' && code.trim())) return codes;
  } catch {
    // Report the variable name without echoing its value.
  }
  throw new Error(`${name} must be a JSON array of nonempty strings.`);
}

function flag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name];
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error(`${name} must be true or false.`);
}

function readSeconds(env: NodeJS.ProcessEnv, name: string, fallback: number, validate: (value: number) => number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must use decimal digits for whole seconds.`);
  try {
    return validate(Number(raw));
  } catch (error) {
    throw new Error(`${name}: ${(error as Error).message}`);
  }
}

function readConfig(env: NodeJS.ProcessEnv): ProxyConfig {
  const portText = env.RATE_LIMIT_PROXY_PORT ?? '17861';
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port < 1024 || port > 65535) {
    throw new Error('RATE_LIMIT_PROXY_PORT must be an integer from 1024 to 65535.');
  }
  const waitBudgetSeconds = readSeconds(env, 'RATE_LIMIT_PROXY_WAIT_BUDGET_SECONDS', defaultWaitBudgetSeconds, validateWaitBudgetSeconds);
  const streamIdleSeconds = readSeconds(env, 'RATE_LIMIT_PROXY_STREAM_IDLE_SECONDS', defaultStreamIdleSeconds, validateStreamIdleSeconds);
  let upstream: string;
  try {
    upstream = validateUpstream(env.RATE_LIMIT_PROXY_UPSTREAM_URL ?? '').href;
  } catch (error) {
    throw new Error(`RATE_LIMIT_PROXY_UPSTREAM_URL: ${(error as Error).message} Set it in .env.proxy or the process environment.`);
  }
  const auth = env.RATE_LIMIT_PROXY_UPSTREAM_AUTH ?? 'bearer';
  if (auth !== 'bearer' && auth !== 'api-key' && auth !== 'x-api-key') {
    throw new Error('RATE_LIMIT_PROXY_UPSTREAM_AUTH must be bearer, api-key, or x-api-key.');
  }
  const upstreamKey = env.RATE_LIMIT_PROXY_UPSTREAM_KEY ?? '';
  try {
    upstreamHeader(auth, upstreamKey);
  } catch {
    throw new Error('Set RATE_LIMIT_PROXY_UPSTREAM_KEY to a nonempty API key without spaces in .env.proxy or the process environment.');
  }
  const localKey = env.RATE_LIMIT_PROXY_LOCAL_KEY ?? '';
  if (!/^[!-~]+$/.test(localKey)) throw new Error('Set RATE_LIMIT_PROXY_LOCAL_KEY to a nonempty key without spaces.');

  const path = env.RATE_LIMIT_PROXY_JSON_SECONDS_PATH ?? '';
  if (path && !/^[\w-]+(?:\.[\w-]+)*$/.test(path)) {
    throw new Error('RATE_LIMIT_PROXY_JSON_SECONDS_PATH must be a dot-separated JSON field path.');
  }
  const trustJsonSeconds429 = flag(env, 'RATE_LIMIT_PROXY_TRUST_JSON_SECONDS_429');
  if (trustJsonSeconds429 && !path) throw new Error('Set RATE_LIMIT_PROXY_JSON_SECONDS_PATH to trust JSON-only 429s.');
  return {
    port, upstream, auth, upstreamKey, localKey, waitBudgetSeconds, streamIdleSeconds,
    retry: {
      transientCodes: codeList(env, 'RATE_LIMIT_PROXY_TRANSIENT_CODES'),
      terminalCodes: codeList(env, 'RATE_LIMIT_PROXY_TERMINAL_CODES'),
      jsonSecondsPath: path ? path.split('.') : [],
      trustHeaderOnly429: flag(env, 'RATE_LIMIT_PROXY_TRUST_HEADER_ONLY_429'),
      trustJsonSeconds429,
    },
  };
}

async function main(): Promise<void> {
  let config: ProxyConfig;
  try {
    config = readConfig(process.env);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
    return;
  }

  try {
    const running = await startProxy(config, { onEvent: (event) => console.log(describeProxyEvent(event)) });
    console.log(`Listening on ${running.endpoint}.`);
    const stop = () => {
      void running.stop().then(() => console.log('Stopped the proxy.'));
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    const message = (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
      ? `Proxy port ${config.port} is in use. Stop the extension listener or set RATE_LIMIT_PROXY_PORT.`
      : `Could not start the proxy on port ${config.port}.`;
    console.error(message);
    process.exitCode = 1;
  }
}

void main();
