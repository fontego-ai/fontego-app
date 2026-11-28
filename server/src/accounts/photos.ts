// Each person's photo, kept with their account in the database: it belongs to no workspace, so it never goes through
// RepoStore, and a backup of gate.db carries it. The version (the start of the photo's SHA-256) is a column of
// `users`, so whatever already reads an account (who is calling, people, members, who made a change, presence) knows
// where the photo is without another query; the bytes live in `photos`, so reading accounts never carries images.
//
// Who sees a photo is who sees the person (people.ts): anyone signed in, for an account that isn't disabled; a server
// admin, for any. The lists every reader of a workspace sees alike (members, changes, presence) give no photo for a
// disabled account, whoever asks, so they don't depend on who asks.

import type { Database } from "bun:sqlite";
import type { PhotoUrl } from "@fontego/core";
import { now, sha256Bytes } from "../db/database.ts";
import type { Photo } from "./images.ts";

/** Where someone's photo is: a path that changes when the photo does, so a browser can keep it for good. */
export const photoUrl = (userId: number, version: string | null | undefined): PhotoUrl => (version ? `/v1/people/${userId}/photo?v=${version}` : null);

/** For what every reader of a workspace sees alike: no photo for a disabled account. */
export const sharedPhotoUrl = (u: { id: number; photo: string | null; disabled: number }): PhotoUrl => (u.disabled ? null : photoUrl(u.id, u.photo));

/** A photo as it is served */
export interface StoredPhoto {
  bytes: Uint8Array;
  type: string;
  version: string;
}

export class Photos {
  constructor(private readonly db: Database) {}

  /** Puts or replaces someone's photo, as images.ts made it. Returns its version. */
  set(userId: number, photo: Photo): string {
    const version = sha256Bytes(photo.bytes).slice(0, 16);
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO photos (user_id, type, bytes, created_at) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT (user_id) DO UPDATE SET type = ?2, bytes = ?3, created_at = ?4`,
        )
        .run(userId, photo.type, photo.bytes, now());
      this.db.query("UPDATE users SET photo = ? WHERE id = ?").run(version, userId);
    })();
    return version;
  }

  /** Takes someone's photo away; true if there was one. */
  remove(userId: number): boolean {
    return this.db.transaction(() => {
      const gone = this.db.query("DELETE FROM photos WHERE user_id = ?").run(userId).changes > 0;
      this.db.query("UPDATE users SET photo = NULL WHERE id = ?").run(userId);
      return gone;
    })();
  }

  /** Someone's photo, with its version: one read by primary key. */
  get(userId: number): StoredPhoto | null {
    const row = this.db
      .query("SELECT p.bytes, p.type, u.photo AS version FROM photos p JOIN users u ON u.id = p.user_id WHERE p.user_id = ? AND u.photo IS NOT NULL")
      .get(userId) as { bytes: Uint8Array; type: string; version: string } | null;
    return row ? { bytes: new Uint8Array(row.bytes), type: row.type, version: row.version } : null;
  }
}
