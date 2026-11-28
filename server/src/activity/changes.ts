// How a change is shown, the same in a workspace's history, in the activity of all of them and in the last change of
// a file: who made it, and which of its files the workspace rejects.
//
// Who: a commit the gate wrote is the person its change log names, and only once the log is checked against the ids
// the commit carries (writerOf), so a commit brought in from elsewhere with a "User-Id" of its own claims nobody. Any
// other commit (an imported history) is the account that has its author's email today, or nobody. A commit of the gate
// is never matched by email: its account may be gone, and someone else may have that address now.

import type { Database } from "bun:sqlite";
import type { ChangeBy, CommandDetails, Commit, CommitFile, LastChange } from "@fontego/core";
import { sharedPhotoUrl } from "../accounts/photos.ts";
import { writerOf } from "../files/write.ts";

/** What the change log says of a commit the gate wrote. */
export interface GateWriter {
  userId: number;
  tokenId: number | null;
  sessionId: number | null;
  appId: number | null;
  agent: string | null;
  client: string;
}

/** SQLite takes a bounded number of values in one statement; lists go in slices of this many. */
const SLICE = 500;

function slices<T>(list: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += SLICE) out.push(list.slice(i, i + SLICE));
  return out;
}

const marks = (n: number) => Array(n).fill("?").join(", ");

/** The commits of one workspace the gate wrote, with who wrote each: one query per 500 commits, not one per commit. */
export function gateWriters(db: Database, workspace: string, commits: Commit[]): Map<string, GateWriter> {
  const claims = new Map<string, number>();
  for (const c of commits) {
    const w = writerOf(c);
    if (w) claims.set(c.commit, w.userId);
  }
  const out = new Map<string, GateWriter>();
  for (const ids of slices([...claims.keys()])) {
    const rows = db
      .query(`SELECT commit_id, user_id, token_id, session_id, app_id, agent, client FROM changes WHERE workspace = ? AND commit_id IN (${marks(ids.length)})`)
      .all(workspace, ...ids) as Array<{ commit_id: string; user_id: number; token_id: number | null; session_id: number | null; app_id: number | null; agent: string | null; client: string }>;
    for (const r of rows) {
      if (claims.get(r.commit_id) !== r.user_id) continue;
      out.set(r.commit_id, { userId: r.user_id, tokenId: r.token_id, sessionId: r.session_id, appId: r.app_id, agent: r.agent, client: r.client });
    }
  }
  return out;
}

/** One change to resolve: who the gate says wrote it (null when it didn't), and its author's email. */
export interface WhoInput {
  writer: GateWriter | null;
  authorEmail: string;
}

/** The date of a commit in seconds, as the commit index keeps it. */
export const secondsOf = (date: string) => {
  const at = Math.floor(Date.parse(date) / 1000);
  return Number.isFinite(at) ? at : 0;
};

/** Who made each change, in order: the accounts, sessions, tokens and apps of all of them in at most four queries per 500. */
export function whoMade(db: Database, items: WhoInput[]): ChangeBy[] {
  const userIds = new Set<number>();
  const emails = new Set<string>();
  const sessionIds = new Set<number>();
  const tokenIds = new Set<number>();
  const appIds = new Set<number>();
  for (const { writer, authorEmail } of items) {
    if (writer) {
      userIds.add(writer.userId);
      if (writer.sessionId !== null) sessionIds.add(writer.sessionId);
      if (writer.tokenId !== null) tokenIds.add(writer.tokenId);
      if (writer.appId !== null) appIds.add(writer.appId);
    } else if (authorEmail) emails.add(authorEmail.toLowerCase());
  }
  type User = { id: number; name: string; email: string; photo: string | null; disabled: number };
  const byId = new Map<number, User>();
  const byEmail = new Map<string, User>();
  for (const ids of slices([...userIds])) {
    for (const u of db.query(`SELECT id, name, email, photo, disabled FROM users WHERE id IN (${marks(ids.length)})`).all(...ids) as User[]) byId.set(u.id, u);
  }
  // users.email ignores case, so IN does too
  for (const list of slices([...emails])) {
    for (const u of db.query(`SELECT id, name, email, photo, disabled FROM users WHERE email IN (${marks(list.length)})`).all(...list) as User[]) byEmail.set(u.email.toLowerCase(), u);
  }
  type Cred = { id: number; label: string };
  const sessions = new Map<number, Cred & { kind: "web" | "cli" }>();
  const tokens = new Map<number, Cred>();
  for (const ids of slices([...sessionIds])) {
    for (const s of db.query(`SELECT id, kind, label FROM sessions WHERE id IN (${marks(ids.length)})`).all(...ids) as Array<Cred & { kind: "web" | "cli" }>) sessions.set(s.id, s);
  }
  for (const ids of slices([...tokenIds])) {
    for (const t of db.query(`SELECT id, label FROM tokens WHERE id IN (${marks(ids.length)})`).all(...ids) as Cred[]) tokens.set(t.id, t);
  }
  const apps = new Map<number, Cred>();
  for (const ids of slices([...appIds])) {
    for (const a of db.query(`SELECT id, name AS label FROM apps WHERE id IN (${marks(ids.length)})`).all(...ids) as Cred[]) apps.set(a.id, a);
  }
  // A change shows the same to every reader: no photo for a disabled account (photos.ts)
  const person = (u: User | undefined) => (u ? { id: u.id, name: u.name, email: u.email, photoUrl: sharedPhotoUrl(u) } : null);
  return items.map(({ writer, authorEmail }): ChangeBy => {
    if (!writer) return { user: person(byEmail.get(authorEmail.toLowerCase())), agent: null, client: null, credential: null };
    // An account's id is never given twice (db/ids.ts): one that is gone is nobody now.
    const user = byId.get(writer.userId);
    const s = user && writer.sessionId !== null ? sessions.get(writer.sessionId) : undefined;
    const t = user && writer.tokenId !== null ? tokens.get(writer.tokenId) : undefined;
    const a = user && writer.appId !== null ? apps.get(writer.appId) : undefined;
    const credential = s ? { type: "session" as const, ...s } : t ? { type: "token" as const, ...t } : a ? { type: "app" as const, ...a } : null;
    return { user: person(user), agent: writer.agent, client: writer.client || null, credential };
  });
}

/** Marks the files a workspace rejects today: `hidden` is what sync uses to leave them out (PathRules.hidden). */
export function markRejected(files: CommitFile[], hidden: (path: string, mode?: string) => boolean): CommitFile[] {
  return files.map((f) => (hidden(f.path, f.mode) ? { ...f, rejected: true as const } : f));
}

/** Who made each of these commits of one workspace, read from its Git history, by commit id. */
export function byOf(db: Database, workspace: string, commits: Commit[]): Map<string, ChangeBy> {
  const writers = gateWriters(db, workspace, commits);
  const by = whoMade(
    db,
    commits.map((c) => ({ writer: writers.get(c.commit) ?? null, authorEmail: c.author.email })),
  );
  return new Map(commits.map((c, i) => [c.commit, by[i]!]));
}

/** A commit as the last change of a file, a folder or a workspace */
export const lastChangeOf = (c: Commit, by: ChangeBy): LastChange => ({ commit: c.commit, date: c.date, subject: c.message.split("\n")[0] ?? "", author: c.author, by });

/** Commits read from one workspace's Git history, as the API shows them: with who made them and, if they came, their files marked. */
export function present(db: Database, workspace: string, commits: Commit[], hidden: (path: string, mode?: string) => boolean): Commit[] {
  const by = byOf(db, workspace, commits);
  return commits.map((c) => ({ ...c, by: by.get(c.commit)!, ...(c.files ? { files: markRejected(c.files, hidden) } : {}) }));
}

// --- How a change prints in the CLI, the same in `fontego log` and `fontego activity` ---

/** How a commit's files print under it, in `fontego activity --files` and `fontego log --files`: as git's name-status. */
export const FILE_LINES: CommandDetails = {
  rows: "files",
  line: "{status|map:added=A,modified=M,deleted=D} {path}{rejected|if:  (rejected: sync leaves it out)}",
  total: "filesTotal",
};

/** Who made a change, for a table: the account's name, else the author's. */
export const WHO = "{by.user.name|or:author.name|or:author.email}";
