import type { ProxyEvent } from './proxy';

export function describeProxyEvent(event: ProxyEvent): string {
  const route = event.profile ?? 'default';
  const slot = event.slot ? ' key ' + event.slot : '';
  return `[${route}${slot}] #${event.requestId} ${detail(event)}`;
}

function detail(event: ProxyEvent): string {
  switch (event.kind) {
    case 'accepted':
      return 'Accepted request.';
    case 'no-affinity':
      return 'No conversation hint. Selecting the next available key.';
    case 'failover':
      return `Verified 429 on key ${event.previousSlot}. Retrying once on this key.`;
    case 'complete':
      if (event.completion === 'missing-marker') return 'SSE ended without [DONE]. Some providers omit this marker. Check for a follow-up request.';
      return event.completion === 'done' ? 'SSE completed with [DONE].' : 'HTTP response complete.';
    case 'cooldown':
      return Number.isFinite(event.waitMs)
        ? `Upstream 429. Cooldown ${Math.ceil(event.waitMs / 1000)}s.`
        : 'Upstream 429. Cooldown exceeds the supported range.';
    case 'replay':
      return 'Replaying request after cooldown.';
    case 'cancelled':
      return 'Client cancelled the request.';
    case 'stream-error':
      if (event.reason === 'idle') return 'Upstream response stopped sending data. For successful SSE, review Stream Idle Seconds.';
      if (event.reason === 'write') return 'Client stopped reading the response.';
      return 'Response interrupted before completion. Check the provider connection.';
    case 'response':
      if (event.source === 'local') return `Proxy HTTP ${event.status}. ${event.detail}`;
      if (event.status === 401 || event.status === 403) {
        return `Upstream HTTP ${event.status}. Check the upstream API key and authentication mode.`;
      }
      return `Upstream HTTP ${event.status}.`;
  }
}
