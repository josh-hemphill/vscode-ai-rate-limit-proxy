export class DispatchUnavailable extends Error {
  constructor(readonly cooldownUntil?: number) {
    super('No time remains for an upstream dispatch');
  }
}

interface Grant {
  index: number;
  release(cooldownUntil?: number): void;
}

interface Waiter {
  readonly latest: number;
  readonly affinity?: string;
  readonly pinned: number | undefined;
  readonly signal: AbortSignal;
  readonly resolve: (grant: Grant) => void;
  readonly reject: (error: unknown) => void;
  readonly cancel: () => void;
}

// One slot per interchangeable provider key. Hold the slot through response
// headers and 429 inspection, never for the lifetime of a successful stream.
export class DispatchQueue {
  private readonly waiting: Waiter[] = [];
  private readonly slots: { held: boolean; until: number }[];
  // Keep active assignments separate: eviction must never split simultaneous
  // turns of one conversation across two healthy slots.
  private readonly active = new Set<string>();
  private readonly recent = new Map<string, { index: number; expires: number }>();
  private cursor = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly now: () => number, count: number,
    private readonly capacity = 1024, private readonly ttlMs = 60 * 60 * 1000) {
    this.slots = Array.from({ length: count }, () => ({ held: false, until: 0 }));
  }

  prune(now = this.now()): void {
    // Release order is also expiry order.
    for (const [id, entry] of this.recent) {
      if (entry.expires > now && this.recent.size <= this.capacity) break;
      this.recent.delete(id);
    }
  }

  clearAffinity(): void {
    this.active.clear();
    this.recent.clear();
  }

  enter(latest: number, signal: AbortSignal, pinned?: number, affinity?: string): Promise<Grant> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.remove(waiter);
        reject(signal.reason);
        this.pump();
      };
      const waiter = { latest, signal, resolve, reject, cancel, pinned, affinity };
      this.waiting.push(waiter);
      signal.addEventListener('abort', cancel, { once: true });
      this.pump();
    });
  }

  private remove(waiter: Waiter): void {
    this.waiting.splice(this.waiting.indexOf(waiter), 1);
    waiter.signal.removeEventListener('abort', waiter.cancel);
  }

  private pump(): void {
    clearTimeout(this.timer);
    const now = this.now();
    this.prune(now);
    let wake = Infinity;
    for (const waiter of [...this.waiting]) {
      const { affinity, pinned, latest } = waiter;
      const bound = affinity === undefined ? undefined : this.recent.get(affinity)?.index;
      // A held slot is still healthy. Lose affinity only for a published cooldown.
      const preferred = pinned ?? (bound !== undefined && this.slots[bound].until <= now ? bound : undefined);
      const order = preferred === undefined
        ? this.slots.map((_, i) => (this.cursor + i) % this.slots.length) : [preferred];
      const cooldown = Math.min(...order.map(i => this.slots[i].until));
      if (now >= latest || cooldown >= latest) {
        this.remove(waiter);
        waiter.reject(new DispatchUnavailable(cooldown > now ? cooldown : undefined));
        continue;
      }
      // A pinned retry and a newer turn can require different keys. Serialize
      // both directions through headers without blocking unrelated chats.
      if (affinity !== undefined && this.active.has(affinity)) {
        wake = Math.min(wake, latest);
        continue;
      }
      const index = order.find(i => !this.slots[i].held && this.slots[i].until <= now);
      if (index === undefined) {
        wake = Math.min(wake, latest);
        for (const i of order) {
          if (!this.slots[i].held) wake = Math.min(wake, this.slots[i].until);
        }
        continue;
      }
      this.remove(waiter);
      const slot = this.slots[index];
      slot.held = true;
      if (affinity !== undefined) {
        this.recent.delete(affinity);
        this.active.add(affinity);
      }
      if (preferred === undefined) this.cursor = (index + 1) % this.slots.length;
      waiter.resolve({ index, release: (until = 0) => {
        if (affinity !== undefined && this.active.delete(affinity)) {
          // A same-key retry must preserve a newer assignment from another turn.
          const assigned = pinned === undefined ? index : bound ?? index;
          this.recent.set(affinity, { index: assigned, expires: this.now() + this.ttlMs });
        }
        slot.held = false;
        slot.until = until;
        this.pump();
      } });
    }
    if (Number.isFinite(wake)) this.timer = setTimeout(() => this.pump(), Math.max(1, Math.ceil(wake - now)));
  }
}
