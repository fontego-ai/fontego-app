// The conversations of a workspace, where agents on different machines talk to each other (core's conversations.ts
// says what they are). Kept in the database, never in the workspace's repository: they aren't files. A conversation
// is the workspace's, not its opener's: it stays when they leave, and its messages keep who wrote them.
//
// Each message has its place (seq, from 1) in the conversation, given inside the write's own transaction, so two
// writers never take the same one and a closed conversation never gets one. How far each person has read each
// conversation is kept too: what came after, written by others, is what's new for them.

import type { Database } from "bun:sqlite";
import {
  cleanMessageText,
  DEFAULT_READ_MESSAGES,
  MAX_CONVERSATION_TITLE,
  MAX_READ_MESSAGES,
  type ConversationAuthor,
  type ConversationDetail,
  type ConversationMessage,
  type ConversationPerson,
  type ConversationStatus,
  type ConversationSummary,
} from "@fontego/core";
import { sharedPhotoUrl } from "../accounts/photos.ts";
import { now } from "../db/database.ts";
import { nextId } from "../db/ids.ts";
import type { Principal } from "../identity.ts";
import { redactSecrets } from "./redact.ts";

export interface ConversationRow {
  id: number;
  workspace_id: number;
  title: string;
  status: ConversationStatus;
  user_id: number | null;
  agent: string | null;
  via: string | null;
  message_count: number;
  closed_by: number | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  conversation_id: number;
  seq: number;
  user_id: number | null;
  agent: string | null;
  via: string | null;
  text: string;
  created_at: string;
}

/** An account as conversations name it, with what decides its photo (none for a disabled one). */
interface PersonRow {
  id: number;
  name: string;
  email: string;
  photo: string | null;
  disabled: number;
}

/** Who writes, as a message keeps it: the person, the agent the client named, and where from. */
export interface Writer {
  userId: number;
  agent: string | null;
  via: string | null;
}

/** The last message of a conversation in a list: this many characters */
const LAST_TEXT = 300;
/** The people of a conversation in a list: at most this many */
const PEOPLE = 8;

/** Where a call comes from, as a message says it: the machine of a CLI session, a token's or an app's name, or web. */
export function viaOf(me: Principal): string | null {
  const c = me.credential;
  if (c.type === "session" && c.kind === "web") return "web";
  const label = c.label.replace(/[\r\n\t]+/g, " ").trim().slice(0, 80);
  return label || null;
}

/** Who a call writes as. */
export const writerOf = (me: Principal, agent: string | null): Writer => ({ userId: me.user.id, agent, via: viaOf(me) });

/** Text someone wrote, as it is kept: no secrets, no control characters, cut to its most. */
const keptText = (text: string) => cleanMessageText(redactSecrets(text));

/** A one-line title, as it is kept. */
const keptTitle = (title: string) => cleanMessageText(redactSecrets(title), MAX_CONVERSATION_TITLE).replace(/\s+/g, " ").trim();

export class Conversations {
  constructor(private readonly db: Database) {}

  get(workspaceId: number, id: number): ConversationRow | null {
    return this.db.query("SELECT * FROM conversations WHERE id = ? AND workspace_id = ?").get(id, workspaceId) as ConversationRow | null;
  }

  /** Opens a conversation in a workspace, with its first message when there is one (read by whoever wrote it). */
  start(workspaceId: number, by: Writer, title: string, text: string | undefined): { row: ConversationRow; message: MessageRow | null } {
    return this.db
      .transaction(() => {
        const at = now();
        const row = this.db
          .query(
            `INSERT INTO conversations (id, workspace_id, title, user_id, agent, via, created_at, updated_at)
             VALUES (${nextId("conversations")}, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          )
          .get(workspaceId, keptTitle(title), by.userId, by.agent, by.via, at, at) as ConversationRow;
        if (text === undefined) return { row, message: null };
        return this.write(row.id, by, text, at)!;
      })
      .immediate();
  }

  /** A message into an open conversation; null when it isn't open (closed, or deleted, meanwhile). */
  send(row: ConversationRow, by: Writer, text: string): { row: ConversationRow; message: MessageRow } | null {
    return this.db.transaction(() => this.write(row.id, by, text, now())).immediate();
  }

  /**
   * The next message of an open conversation, inside the caller's transaction. Whoever writes has read up to it, if
   * they had read everything before: what others wrote meanwhile stays new for them.
   */
  private write(id: number, by: Writer, text: string, at: string): { row: ConversationRow; message: MessageRow } | null {
    const row = this.db
      .query("UPDATE conversations SET message_count = message_count + 1, updated_at = ? WHERE id = ? AND status = 'open' RETURNING *")
      .get(at, id) as ConversationRow | null;
    if (!row) return null;
    const message = this.db
      .query("INSERT INTO conversation_messages (conversation_id, seq, user_id, agent, via, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *")
      .get(id, row.message_count, by.userId, by.agent, by.via, keptText(text), at) as MessageRow;
    if (this.readOf(id, by.userId) >= row.message_count - 1) this.markRead(id, by.userId, row.message_count);
    return { row, message };
  }

  /** Closes or opens again a conversation; the row as it is now, and whether that changed anything. */
  setClosed(row: ConversationRow, me: Principal, closed: boolean): { row: ConversationRow; changed: boolean } {
    const status: ConversationStatus = closed ? "closed" : "open";
    const after = this.db
      .query(
        `UPDATE conversations SET status = ?1, closed_by = CASE WHEN ?1 = 'closed' THEN ?2 END, closed_at = CASE WHEN ?1 = 'closed' THEN ?3 END,
                updated_at = ?3 WHERE id = ?4 AND status != ?1 RETURNING *`,
      )
      .get(status, me.user.id, now(), row.id) as ConversationRow | null;
    return after ? { row: after, changed: true } : { row: this.byId(row.id) ?? row, changed: false };
  }

  /** Deletes a conversation with its messages. */
  remove(id: number) {
    this.db.query("DELETE FROM conversations WHERE id = ?").run(id);
  }

  /** Forgets the conversations without activity for `days`; how many went. */
  forgetOlderThan(days: number, at = Date.now()): number {
    const before = new Date(at - days * 86_400_000).toISOString();
    return this.db.query("DELETE FROM conversations WHERE updated_at < ?").run(before).changes;
  }

  /** How far someone has read a conversation (0: nothing yet). */
  readOf(id: number, userId: number): number {
    const r = this.db.query("SELECT seq FROM conversation_reads WHERE conversation_id = ? AND user_id = ?").get(id, userId) as { seq: number } | null;
    return r?.seq ?? 0;
  }

  /** Someone has read a conversation up to `seq`: never back. */
  markRead(id: number, userId: number, seq: number) {
    this.db
      .query(
        `INSERT INTO conversation_reads (conversation_id, user_id, seq) VALUES (?, ?, ?)
         ON CONFLICT (conversation_id, user_id) DO UPDATE SET seq = MAX(seq, excluded.seq)`,
      )
      .run(id, userId, seq);
  }

  /**
   * The conversations of some workspaces, most recently active first; closed ones only with `all`; with `search`,
   * those whose title has every word. A fixed number of queries whatever the length.
   */
  list(workspaces: Array<{ id: number; slug: string }>, viewer: number, o: { all: boolean; search?: string; limit: number }): ConversationSummary[] {
    if (!workspaces.length) return [];
    const slugs = new Map(workspaces.map((w) => [w.id, w.slug]));
    const words = (o.search ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 10);
    // Each word as a LIKE pattern, its own wildcards taken literally
    const patterns = words.map((w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    const rows = this.db
      .query(
        `SELECT * FROM conversations WHERE workspace_id IN (SELECT value FROM json_each(?1))
            AND (?2 OR status = 'open')
            AND NOT EXISTS (SELECT 1 FROM json_each(?3) w WHERE lower(title) NOT LIKE w.value ESCAPE '\\')
          ORDER BY updated_at DESC, id DESC LIMIT ?4`,
      )
      .all(JSON.stringify([...slugs.keys()]), o.all ? 1 : 0, JSON.stringify(patterns), o.limit) as ConversationRow[];
    return this.summaries(rows, slugs, viewer);
  }

  /**
   * One conversation with its messages: the last ones, or those after `after`. Reading it counts as read for the
   * viewer up to the last message it gives.
   */
  detail(row: ConversationRow, slug: string, viewer: number, o: { after?: number; last?: number }): ConversationDetail {
    let messages: MessageRow[];
    if (o.after !== undefined) {
      messages = this.db
        .query("SELECT * FROM conversation_messages WHERE conversation_id = ? AND seq > ? ORDER BY seq LIMIT ?")
        .all(row.id, o.after, MAX_READ_MESSAGES) as MessageRow[];
    } else {
      const last = Math.min(o.last ?? DEFAULT_READ_MESSAGES, MAX_READ_MESSAGES);
      messages = (this.db.query("SELECT * FROM conversation_messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT ?").all(row.id, last) as MessageRow[]).reverse();
    }
    const readBefore = this.readOf(row.id, viewer);
    const lastSeq = messages.at(-1)?.seq;
    if (lastSeq !== undefined && lastSeq > readBefore) this.markRead(row.id, viewer, lastSeq);
    const [summary] = this.summaries([row], new Map([[row.workspace_id, slug]]), viewer);
    const people = this.people(messages.map((m) => m.user_id));
    return {
      ...summary!,
      messages: messages.map((m) => this.message(m, people)),
      earlier: messages.length > 0 ? messages[0]!.seq > 1 : o.after === undefined && row.message_count > 0,
      readBefore,
    };
  }

  /** A message as the API gives it. */
  message(m: MessageRow, people = this.people([m.user_id])): ConversationMessage {
    return { seq: m.seq, at: m.created_at, from: this.author(m, people), text: m.text };
  }

  /** One conversation as lists give it. */
  summary(row: ConversationRow, slug: string, viewer: number): ConversationSummary {
    return this.summaries([row], new Map([[row.workspace_id, slug]]), viewer)[0]!;
  }

  private byId(id: number): ConversationRow | null {
    return this.db.query("SELECT * FROM conversations WHERE id = ?").get(id) as ConversationRow | null;
  }

  private summaries(rows: ConversationRow[], slugs: Map<number, string>, viewer: number): ConversationSummary[] {
    if (!rows.length) return [];
    const ids = JSON.stringify(rows.map((r) => r.id));
    const lastRows = this.db
      .query(
        `SELECT m.* FROM conversation_messages m JOIN conversations c ON c.id = m.conversation_id AND m.seq = c.message_count
          WHERE c.id IN (SELECT value FROM json_each(?))`,
      )
      .all(ids) as MessageRow[];
    const lastOf = new Map(lastRows.map((m) => [m.conversation_id, m]));
    // What others wrote after the viewer's last read
    const unread = new Map(
      (
        this.db
          .query(
            `SELECT m.conversation_id AS id, COUNT(*) AS n FROM conversation_messages m
               LEFT JOIN conversation_reads r ON r.conversation_id = m.conversation_id AND r.user_id = ?1
              WHERE m.conversation_id IN (SELECT value FROM json_each(?2)) AND m.seq > COALESCE(r.seq, 0)
                AND (m.user_id IS NULL OR m.user_id != ?1)
              GROUP BY m.conversation_id`,
          )
          .all(viewer, ids) as Array<{ id: number; n: number }>
      ).map((u) => [u.id, u.n]),
    );
    // Who wrote in each, the most recent first
    const writers = new Map<number, number[]>();
    for (const w of this.db
      .query(
        `SELECT conversation_id AS id, user_id AS user, MAX(seq) AS seq FROM conversation_messages
          WHERE conversation_id IN (SELECT value FROM json_each(?)) AND user_id IS NOT NULL
          GROUP BY conversation_id, user_id ORDER BY conversation_id, seq DESC`,
      )
      .all(ids) as Array<{ id: number; user: number }>) {
      const list = writers.get(w.id) ?? [];
      if (list.length < PEOPLE) list.push(w.user);
      writers.set(w.id, list);
    }
    const people = this.people([
      ...rows.flatMap((r) => [r.user_id, r.closed_by]),
      ...lastRows.map((m) => m.user_id),
      ...[...writers.values()].flat(),
    ]);
    return rows.map((r) => {
      const last = lastOf.get(r.id);
      return {
        id: r.id,
        workspace: slugs.get(r.workspace_id) ?? "",
        title: r.title,
        status: r.status,
        startedBy: this.author(r, people),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        closed: r.status === "closed" && r.closed_at ? { by: r.closed_by === null ? null : (people.get(r.closed_by) ?? null), at: r.closed_at } : null,
        messageCount: r.message_count,
        unread: unread.get(r.id) ?? 0,
        people: (writers.get(r.id) ?? []).map((id) => people.get(id)).filter((p): p is ConversationPerson => p !== undefined),
        last: last
          ? { seq: last.seq, at: last.created_at, from: this.author(last, people), text: last.text.length > LAST_TEXT ? `${last.text.slice(0, LAST_TEXT - 1)}…` : last.text }
          : null,
      };
    });
  }

  private author(x: { user_id: number | null; agent: string | null; via: string | null }, people: Map<number, ConversationPerson>): ConversationAuthor {
    return { user: x.user_id === null ? null : (people.get(x.user_id) ?? null), agent: x.agent, via: x.via };
  }

  /** The accounts by id, as conversations name them: one query. */
  private people(ids: Array<number | null>): Map<number, ConversationPerson> {
    const unique = [...new Set(ids.filter((id): id is number => id !== null))];
    if (!unique.length) return new Map();
    const rows = this.db.query("SELECT id, name, email, photo, disabled FROM users WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(unique)) as PersonRow[];
    return new Map(rows.map((u) => [u.id, { id: u.id, name: u.name, email: u.email, photoUrl: sharedPhotoUrl(u) }]));
  }
}
