export class DispatchUnavailable extends Error {
  constructor(readonly cooldownUntil?: number) {
    super('No time remains for an upstream dispatch');
  }
}

interface Waiter {
  readonly latest: number;
  readonly signal: AbortSignal;
  readonly resolve: (release: () => void) => void;
  readonly reject: (error: unknown) => void;
  readonly cancel: () => void;
}

export class DispatchQueue {
  private readonly waiting: Waiter[] = [];
  private held = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly now: () => number,
    private readonly cooldown: () => number,
  ) {}

  enter(latest: number, signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.remove(waiter);
        reject(signal.reason);
        this.pump();
      };
      const waiter = { latest, signal, resolve, reject, cancel };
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
    this.timer = undefined;
    const now = this.now();
    const cooldown = this.cooldown();
    for (const waiter of [...this.waiting]) {
      if (now < waiter.latest && cooldown < waiter.latest) continue;
      this.remove(waiter);
      waiter.reject(new DispatchUnavailable(cooldown > now ? cooldown : undefined));
    }

    const next = this.waiting[0];
    if (!next) return;
    if (!this.held && now >= cooldown) {
      this.remove(next);
      this.held = true;
      next.resolve(() => {
        this.held = false;
        this.pump();
      });
    }

    if (this.waiting.length) {
      const earliest = Math.min(...this.waiting.map((waiter) => waiter.latest), this.held ? Infinity : cooldown);
      this.timer = setTimeout(() => this.pump(), Math.max(1, Math.ceil(earliest - now)));
    }
  }
}
