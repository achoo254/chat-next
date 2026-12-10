// Pushes about other machines of the account (ADR 0048) come at most once
// a window per key: the first event of a key is sent at once, the ones after
// it within the window are counted and sent as one when the window ends
// (which opens the next window). A key without events for a whole window
// starts over: its next event is sent at once again.

/** The default window: one push per other machine every 10 minutes. */
export const MACHINE_PUSH_WINDOW_MS = 10 * 60_000;

type Window = { count: number; timer: ReturnType<typeof setTimeout> };

export class PushCoalescer {
  private readonly windows = new Map<string, Window>();

  /** `send(key, count)`: count is how many events the push stands for (1 for the first). */
  constructor(
    private readonly send: (key: string, count: number) => void,
    private readonly windowMs = MACHINE_PUSH_WINDOW_MS,
  ) {}

  /** One event of key. */
  hit(key: string): void {
    const open = this.windows.get(key);
    if (open) {
      open.count++;
      return;
    }
    this.send(key, 1);
    this.open(key);
  }

  /** Drops every window and what it counted. */
  stop(): void {
    for (const w of this.windows.values()) clearTimeout(w.timer);
    this.windows.clear();
  }

  private open(key: string): void {
    const timer = setTimeout(() => {
      const w = this.windows.get(key);
      this.windows.delete(key);
      if (!w || w.count === 0) return;
      this.send(key, w.count);
      this.open(key);
    }, this.windowMs);
    timer.unref?.();
    this.windows.set(key, { count: 0, timer });
  }
}
