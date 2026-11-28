// Passwords are stored as Argon2id hashes (Bun.password), never in clear.
//
// Each hash or check takes 64 MiB of memory and some CPU, and signing in is open to anyone: without a limit, a few
// hundred requests at once would take gigabytes and could bring down the machine the server shares. So every hash and
// check waits its turn in one gate: a few run at once, a bounded queue waits, and beyond that the server answers 503.

import { WorkGate } from "../work-gate.ts";

/** Each Argon2id hash or check: two at a time, 64 waiting. */
export const passwordGate = new WorkGate(2, 64, "Too many sign-ins at once. Try again in a moment.");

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
