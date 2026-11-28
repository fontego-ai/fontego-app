// Counts failed attempts per key (an email address, an IP) in memory, over a sliding window. After `max` failures the
// key waits until the oldest one leaves the window. In memory is enough for one node; it resets with the server.

export class AttemptLimiter {
  private readonly failures = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  /** Milliseconds until the key may try again; 0 if it may now. */
  wait(key: string, at = Date.now()): number {
    const recent = this.recent(key, at);
    return recent.length < this.max ? 0 : recent[0]! + this.windowMs - at;
  }

  fail(key: string, at = Date.now()) {
    const recent = this.recent(key, at);
    recent.push(at);
    this.failures.set(key, recent);
    if (this.failures.size > 10_000) this.prune(at);
  }

  clear(key: string) {
    this.failures.delete(key);
  }

  private recent(key: string, at: number): number[] {
    return (this.failures.get(key) ?? []).filter((t) => t > at - this.windowMs);
  }

  private prune(at: number) {
    for (const [key, times] of this.failures) if (!times.some((t) => t > at - this.windowMs)) this.failures.delete(key);
  }
}
