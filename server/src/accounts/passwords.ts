// Passwords are stored as Argon2id hashes (Bun.password), never in clear.
//
// Each hash or check takes 64 MiB of memory and some CPU, and signing in is open to anyone: without a limit, a few
// hundred requests at once would take gigabytes and could bring down the machine the server shares. So every hash and
// check waits its turn in one gate: a few run at once, a bounded queue waits, and beyond that the server answers 503.

import { ApiError } from "../errors.ts";

export class PasswordGate {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    /** How many hashes or checks run at once */
    readonly concurrency = 2,
    /** How many more may wait for a turn before the server says it is busy */
    readonly queue = 64,
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= this.concurrency) {
      if (this.waiting.length >= this.queue) {
        throw new ApiError(503, "busy", "Too many sign-ins at once. Try again in a moment.");
      }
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

export const passwordGate = new PasswordGate();

export function hashPassword(password: string): Promise<string> {
  return passwordGate.run(() => Bun.password.hash(password, { algorithm: "argon2id" }));
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return passwordGate.run(() => Bun.password.verify(password, hash));
}

let decoy: Promise<string> | null = null;

/** The same work as checking a real password, so how long an answer takes doesn't tell whether an account exists. */
export async function verifyNothing(password: string): Promise<void> {
  decoy ??= hashPassword("this account does not exist, and this is not its password");
  const hash = await decoy;
  await passwordGate.run(() => Bun.password.verify(password, hash));
}
