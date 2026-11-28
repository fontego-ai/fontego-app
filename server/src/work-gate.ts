// Work that takes a lot of memory or CPU and that people can start at will (hashing a password, reading a photo) waits
// its turn in a gate: a few run at once, a bounded queue waits, and beyond that the server answers 503 instead of
// piling up work until the machine it shares runs out of memory.

import { ApiError } from "./errors.ts";

export class WorkGate {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    /** How many jobs run at once */
    readonly concurrency: number,
    /** How many more may wait for a turn before the server says it is busy */
    readonly queue: number,
    /** What the 503 says when the queue is full: "Too many sign-ins at once. Try again in a moment." */
    private readonly busy: string,
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= this.concurrency) {
      if (this.waiting.length >= this.queue) throw new ApiError(503, "busy", this.busy);
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else this.running++;
    try {
      return await fn();
    } finally {
      // Hand the turn straight to the next one in line, or give it back.
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }

  /** For tests and the health of the server: how many run and how many wait. */
  get load() {
    return { running: this.running, waiting: this.waiting.length };
  }
}
