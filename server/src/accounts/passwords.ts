// Passwords are stored as Argon2id hashes (Bun.password), never in clear.

export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: "argon2id" });
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return Bun.password.verify(password, hash);
}

let decoy: Promise<string> | null = null;

/** The same work as checking a real password, so how long an answer takes doesn't tell whether an account exists. */
export async function verifyNothing(password: string): Promise<void> {
  decoy ??= hashPassword("this account does not exist, and this is not its password");
  await Bun.password.verify(password, await decoy);
}
