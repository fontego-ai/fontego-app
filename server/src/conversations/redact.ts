// What a conversation never keeps: secrets. An agent writing to others may paste a command with its token, a config
// with a password, and everyone who reads the workspace reads it. Before a title or a message is stored, the server
// takes out every well-known secret format it refuses in files (policy.ts), a private key whole, and the value of
// anything written as a password, a token, a secret or a key; what it took out reads [secret removed]. It is a net,
// not a promise: agents are told never to write secrets there.

import { SECRET_PATTERNS } from "../policy.ts";

export const REMOVED = "[secret removed]";

/** A private key, from its first line to its last (or to the end of the text, cut short). */
const PRIVATE_KEY = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*-----|$)/g;

/** The well-known formats, each matching every time it appears. */
const FORMATS = SECRET_PATTERNS.map(([re]) => new RegExp(re.source, "g"));

/**
 * A value right after a word that names a secret, keeping the word: `password: x`, `API_KEY=x`, `--token x`,
 * `Authorization: Bearer x`, a password in a URL (`https://user:x@host`).
 */
const NAMED: RegExp[] = [
  /(\bauthorization\s*:\s*(?:bearer|basic|token)\s+)[^\s"'`]{8,}/gi,
  /(\bbearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  /(\b[A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?)[^\s"'`,;]{6,}/gi,
  /(--(?:password|token|secret|api-key)[= ])[^\s"'`]{6,}/gi,
  /(:\/\/[^\s:/@]+:)[^\s@/]{3,}(?=@)/g,
];

/** A text with every secret of a known format, and every value named as one, taken out. */
export function redactSecrets(text: string): string {
  let out = text.replace(PRIVATE_KEY, REMOVED);
  for (const re of FORMATS) out = out.replace(re, REMOVED);
  for (const re of NAMED) out = out.replace(re, (_whole, before: string) => `${before}${REMOVED}`);
  return out;
}
