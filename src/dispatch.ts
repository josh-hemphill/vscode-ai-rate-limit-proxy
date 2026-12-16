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
  private cursor = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly now: () => number, count: number) {
    this.slots = Array.from({ length: count }, () => ({ held: false, until: 0 }));
  }

  enter(latest: number, signal: AbortSignal, pinned?: number): Promise<Grant> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.remove(waiter);
        reject(signal.reason);
        this.pump();
      };
      const waiter = { latest, signal, resolve, reject, cancel, pinned };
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
    let wake = Infinity;
    for (const waiter of [...this.waiting]) {
      const { pinned, latest } = waiter;
      const order = pinned === undefined
        ? this.slots.map((_, i) => (this.cursor + i) % this.slots.length) : [pinned];
      const cooldown = Math.min(...order.map(i => this.slots[i].until));
      if (now >= latest || cooldown >= latest) {
        this.remove(waiter);
        waiter.reject(new DispatchUnavailable(cooldown > now ? cooldown : undefined));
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
      if (pinned === undefined) this.cursor = (index + 1) % this.slots.length;
      waiter.resolve({ index, release: (until = 0) => {
        slot.held = false;
        slot.until = until;
        this.pump();
      } });
    }
    if (Number.isFinite(wake)) this.timer = setTimeout(() => this.pump(), Math.max(1, Math.ceil(wake - now)));
  }
}
