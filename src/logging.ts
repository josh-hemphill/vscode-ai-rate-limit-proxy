import type { ProxyEvent } from './proxy';

export function describeProxyEvent(event: ProxyEvent): string {
  switch (event.kind) {
    case 'cooldown':
      return Number.isFinite(event.waitMs)
        ? `Upstream 429. Cooldown ${Math.ceil(event.waitMs / 1000)}s.`
        : 'Upstream 429. Cooldown exceeds the supported range.';
    case 'replay':
      return 'Replaying request after cooldown.';
    case 'cancelled':
      return 'Client cancelled the request.';
    case 'stream-error':
      return 'Proxy response stream ended before completion.';
    case 'response':
      if (event.source === 'local') return `Proxy HTTP ${event.status}. ${event.detail}`;
      if (event.status === 401 || event.status === 403) {
        return `Upstream HTTP ${event.status}. Check the upstream API key and authentication mode.`;
      }
      return `Upstream HTTP ${event.status}.`;
  }
}
