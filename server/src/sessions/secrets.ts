// What proves a CLI session or a connected app (oauth/apps.ts): an access token that lives an hour, and a refresh
// token that is swapped for a new pair on every use; a browser session has its cookie here too. Each owner keeps its
// own table, with the same columns (session_secrets, app_secrets): only the SHA-256 of each secret, its kind, when it
// ends (access tokens) and when it was spent (refresh tokens).
//
// A refresh token used twice means two holders, one of whom isn't the client it was given to: the caller closes
// whatever it proved. With one exception, for clients that ask twice at once (the MCP SDK's does, when two of its calls
// meet an access token that ended) or ask again after losing an answer: within a minute of spending it, and while
// nothing it gave has been used, the same refresh token gets **the same answer again**, never a new pair. So a request
// repeated is a retry, not a second chain: whoever repeats it holds what the first got, and as soon as one of them goes
// on, an old token used again is the copy it always was. The answer is kept encrypted with a key that only the refresh
// token itself gives (the table keeps its hash, never it), and only for that minute.

import type { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { now, sha256 } from "../db/database.ts";

/** Which table, and which column names the owner */
type Place = { table: "session_secrets"; owner: "session_id" } | { table: "app_secrets"; owner: "app_id" };

/** How long a spent refresh token gets its answer again, for a client that asked twice (see above) */
export const REFRESH_GRACE_MS = 60_000;

/**
 * What spending a refresh token found: its owner; whether it had been spent before and this isn't a retry (too long
 * ago, or what it gave was used already), so someone else has it; what new secrets come from (`parent`, for issue);
 * and, for a retry, the answer it got the first time (`again`, as remember kept it).
 */
export type Spent = { owner: number; reused: boolean; parent: string; again: string | null };

/** The key a refresh token's own answer is kept with: from the token itself, which the table never holds */
const replyKey = (value: string) => createHash("sha256").update("fontego refresh answer\0").update(value).digest();

function seal(text: string, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", replyKey(value), iv);
  const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

function open(sealed: string, value: string): string | null {
  try {
    const raw = Buffer.from(sealed, "base64");
    const decipher = createDecipheriv("aes-256-gcm", replyKey(value), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export class RotatingSecrets<K extends string> {
  /**
   * `prefixes`: what each kind of secret starts with, so a secret says what it is before anything is looked up, and a
   * scanner can tell one left in a file.
   */
  constructor(
    private readonly db: Database,
    private readonly place: Place,
    private readonly prefixes: Record<K, string>,
  ) {}

  /** Which kind of secret of this store a value looks like, by its prefix (longest first, so none hides another). */
  kindOf(value: string): K | null {
    const kinds = Object.entries(this.prefixes) as Array<[K, string]>;
    return kinds.sort((a, b) => b[1].length - a[1].length).find(([, p]) => value.startsWith(p))?.[0] ?? null;
  }

  /**
   * A new secret of an owner. `expiresAt`: when it stops working by itself (access tokens), or null. `parent`: the
   * refresh token it was given for (Spent.parent), or null for the first ones.
   */
  issue(owner: number, kind: K, expiresAt: string | null, parent: string | null = null): string {
    const value = this.prefixes[kind] + randomBytes(32).toString("base64url");
    this.db
      .query(`INSERT INTO ${this.place.table} (hash, ${this.place.owner}, kind, created_at, expires_at, parent) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(sha256(value), owner, kind, now(), expiresAt, parent);
    return value;
  }

  /** The owner of a secret of this kind that hasn't reached its own end; whether the owner still works is the caller's. */
  liveOwner(value: string, kind: K): number | null {
    const row = this.db
      .query(`SELECT ${this.place.owner} AS owner FROM ${this.place.table} WHERE hash = ? AND kind = ? AND (expires_at IS NULL OR expires_at > ?)`)
      .get(sha256(value), kind, now()) as { owner: number } | null;
    return row?.owner ?? null;
  }

  /**
   * The owner of a secret that could still be used: an access token within its hour, a refresh token not spent yet.
   * One that can't, found in a log or a backup, says nothing about anyone.
   */
  usableOwner(value: string): number | null {
    const row = this.db
      .query(`SELECT ${this.place.owner} AS owner FROM ${this.place.table} WHERE hash = ? AND used_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`)
      .get(sha256(value), now()) as { owner: number } | null;
    return row?.owner ?? null;
  }

  /** The owner of any of its secrets, live or not (to close it). */
  ownerOf(value: string): number | null {
    const row = this.db.query(`SELECT ${this.place.owner} AS owner FROM ${this.place.table} WHERE hash = ?`).get(sha256(value)) as { owner: number } | null;
    return row?.owner ?? null;
  }

  /**
   * Spends a refresh token: its owner, and `reused` when it had been spent already (by another request, maybe at the
   * same moment: the write decides) and it isn't a retry within the grace; for a retry, the first answer (`again`).
   * Null when it isn't one of this store's.
   */
  spend(value: string, kind: K): Spent | null {
    const hash = sha256(value);
    const t = this.place.table;
    const row = this.db.query(`SELECT ${this.place.owner} AS owner, parent FROM ${t} WHERE hash = ? AND kind = ?`).get(hash, kind) as {
      owner: number;
      parent: string | null;
    } | null;
    if (!row) return null;
    const spent = this.db.query(`UPDATE ${t} SET used_at = ? WHERE hash = ? AND used_at IS NULL`).run(now(), hash);
    if (spent.changes === 1) {
      // The chain went on: the answer the token before this one got is no use to anyone any more
      if (row.parent !== null) this.db.query(`UPDATE ${t} SET reply = NULL WHERE hash = ?`).run(row.parent);
      return { owner: row.owner, reused: false, parent: hash, again: null };
    }
    const before = this.db.query(`SELECT used_at, reply FROM ${t} WHERE hash = ?`).get(hash) as { used_at: string; reply: string | null };
    const recent = Date.now() - Date.parse(before.used_at) < REFRESH_GRACE_MS;
    const movedOn = this.db.query(`SELECT 1 FROM ${t} WHERE parent = ? AND kind = ? AND used_at IS NOT NULL LIMIT 1`).get(hash, kind) !== null;
    const again = recent && !movedOn && before.reply !== null ? open(before.reply, value) : null;
    if (again === null) this.db.query(`UPDATE ${t} SET reply = NULL WHERE hash = ?`).run(hash);
    return { owner: row.owner, reused: again === null, parent: hash, again };
  }

  /**
   * Keeps a spent refresh token's answer (sealed with the token itself), so a retry within the grace gets it again; an
   * owner keeps one at most, the last.
   */
  remember(owner: number, value: string, answer: string) {
    const hash = sha256(value);
    this.db.query(`UPDATE ${this.place.table} SET reply = NULL WHERE ${this.place.owner} = ? AND hash != ? AND reply IS NOT NULL`).run(owner, hash);
    this.db.query(`UPDATE ${this.place.table} SET reply = ? WHERE hash = ?`).run(seal(answer, value), hash);
  }

  /** Forgets an owner's secrets of one kind that ended: access tokens past their hour are no use to anyone. */
  forgetEnded(owner: number, kind: K) {
    this.db.query(`DELETE FROM ${this.place.table} WHERE ${this.place.owner} = ? AND kind = ? AND expires_at < ?`).run(owner, kind, now());
  }
}
