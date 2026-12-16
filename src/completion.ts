// Passive observer for identity Chat Completions SSE. Never buffer a full
// message or change the forwarded bytes. Only blank lines dispatch events.
export class CompletionMarker {
  private line = '';
  private overflow = false;
  private cr = false;
  private first = true;
  private data: 'none' | 'marker' | 'other' = 'none';
  seen = false;

  push(chunk: Buffer): void {
    for (const byte of chunk) {
      if (this.seen) return;
      if (byte === 10 && this.cr) {
        this.cr = false;
        continue;
      }
      this.cr = byte === 13;
      if (!this.cr && byte !== 10) {
        if (this.line.length < 32) this.line += String.fromCharCode(byte);
        else this.overflow = true;
        continue;
      }
      const line = this.first ? this.line.replace(/^\xef\xbb\xbf/, '') : this.line;
      this.first = false;
      if (!line) {
        this.seen = this.data === 'marker';
        this.data = 'none';
      } else if (line === 'data' || line.startsWith('data:')) {
        this.data = !this.overflow && this.data === 'none' && /^data: ?\[DONE\]$/.test(line) ? 'marker' : 'other';
      }
      this.line = '';
      this.overflow = false;
    }
  }
}
