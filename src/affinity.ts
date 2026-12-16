import { createHmac, randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

export const conversationHeader = 'x-rate-limit-proxy-conversation-id';
const secret = randomBytes(32);

function digest(source: string, value: string): string {
  return createHmac('sha256', secret).update(source).update('\0').update(value).digest('base64url');
}

// This hint influences scheduling only, after local authentication. Never
// forward the header, use it as a credential or retain the original text.
export function conversationHint(headers: IncomingHttpHeaders, body: Buffer): string | undefined {
  const explicit = headers[conversationHeader];
  // Node joins duplicate custom headers with a comma.
  if (typeof explicit === 'string' && /^[!-~]{1,256}$/.test(explicit) && !explicit.includes(',')) return digest('header', explicit);
  if ((headers['content-encoding'] ?? 'identity').toLowerCase() !== 'identity') return;
  try {
    const { messages } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    if (!Array.isArray(messages)) return;
    const content = messages.find(message => message?.role === 'user')?.content;
    const texts: string[] = typeof content === 'string' ? [content] : Array.isArray(content)
      ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text)
      : [];
    if (texts.some(text => text.trim())) return digest('opener', JSON.stringify(texts));
  } catch {
    // Opaque uploads still pass through byte-for-byte without a binding.
  }
}
