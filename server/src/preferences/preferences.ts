// Each person's preferences, kept with their account so they follow them to any browser or machine. The list is
// closed and lives in core (preferences.ts: each one's schema, default and description); this keeps the values and
// adds what only the server can check.
//
// The pinned workspaces never tell anyone of a workspace they don't see: a pin shows only while the workspace is in
// the person's lists (theirs and not archived; for a server admin every one, archived too), pinning one they don't see
// is the router's own 404, and unpinning answers the same whether it was pinned, not pinned or doesn't exist. A pin
// they stop seeing stays stored, hidden, until they next change their pins, when only what they see is kept; so
// someone taken out of a workspace and put back finds it pinned again. A workspace deleted for good leaves every
// pinned list, so a new one with the same id never inherits someone's pin.

import type { Database } from "bun:sqlite";
import { isPreferenceKey, parsePreference, PREFERENCE_KEYS, PREFERENCES, WORKSPACE_SLUG, type PreferenceEntry, type PreferenceKey, type Preferences } from "@fontego/core";
import { now } from "../db/database.ts";
import { ApiError, badRequest, notFound } from "../errors.ts";
import { noWorkspace, type Viewer, type Workspaces } from "../workspaces/workspaces.ts";

interface Stored {
  value: unknown;
  updatedAt: string;
}

export class PreferenceStore {
  constructor(
    private readonly db: Database,
    private readonly workspaces: Workspaces,
  ) {}

  /** Every preference of someone: what they set, or the default. Two queries at most. */
  list(viewer: Viewer): PreferenceEntry[] {
    const stored = this.stored(viewer);
    return PREFERENCE_KEYS.map((key) => this.entry(viewer, key, stored.get(key)));
  }

  /** One preference; 404 for a key there is no such preference. */
  get(viewer: Viewer, key: string): PreferenceEntry {
    const k = this.key(key);
    return this.entry(viewer, k, this.stored(viewer).get(k));
  }

  /** Sets one from JSON or from text (the CLI); 400 with what it takes when the value doesn't fit. */
  set(viewer: Viewer, key: string, raw: unknown): PreferenceEntry {
    const k = this.key(key);
    const parsed = parsePreference(k, raw);
    if ("problem" in parsed) {
      throw badRequest("invalid_value", `${k}: ${parsed.problem}.`, `See what it takes with \`fontego preferences get ${k}\`.`);
    }
    if (k === "pinned") this.mayPin(viewer, parsed.value as Preferences["pinned"]);
    this.write(viewer, k, parsed.value);
    return this.get(viewer, k);
  }

  /** Back to the default. */
  reset(viewer: Viewer, key: string): PreferenceEntry {
    const k = this.key(key);
    this.db.query("DELETE FROM preferences WHERE user_id = ? AND key = ?").run(viewer.user.id, k);
    return this.get(viewer, k);
  }

  /** Pins a workspace at the end of the list; pinned already, nothing changes. */
  pin(viewer: Viewer, slug: string): PreferenceEntry {
    if (!WORKSPACE_SLUG.test(slug)) throw noWorkspace(slug);
    const pinned = this.get(viewer, "pinned").value as Preferences["pinned"];
    if (pinned.includes(slug)) return this.get(viewer, "pinned");
    return this.set(viewer, "pinned", [...pinned, slug]);
  }

  /** Unpins a workspace. The answer is the same whether it was pinned or not, or exists or not. */
  unpin(viewer: Viewer, slug: string): PreferenceEntry {
    const pinned = this.get(viewer, "pinned").value as Preferences["pinned"];
    if (!pinned.includes(slug)) return this.get(viewer, "pinned");
    return this.set(viewer, "pinned", pinned.filter((s) => s !== slug));
  }

  /** A workspace deleted for good leaves everyone's pins, in one statement. */
  forgetWorkspace(slug: string) {
    this.db
      .query(
        `UPDATE preferences
            SET value = (SELECT json_group_array(item) FROM (SELECT j.value AS item FROM json_each(preferences.value) AS j WHERE j.value <> ?1 ORDER BY j.key))
          WHERE key = 'pinned' AND EXISTS (SELECT 1 FROM json_each(preferences.value) AS j WHERE j.value = ?1)`,
      )
      .run(slug);
  }

  private key(key: string): PreferenceKey {
    if (!isPreferenceKey(key)) throw notFound(`No preference ${key}.`, `There are: ${PREFERENCE_KEYS.join(", ")} (fontego preferences).`);
    return key;
  }

  private stored(viewer: Viewer): Map<PreferenceKey, Stored> {
    const rows = this.db.query("SELECT key, value, updated_at FROM preferences WHERE user_id = ?").all(viewer.user.id) as Array<{ key: string; value: string; updated_at: string }>;
    const out = new Map<PreferenceKey, Stored>();
    for (const r of rows) {
      if (!isPreferenceKey(r.key)) continue; // one this version no longer has
      out.set(r.key, { value: JSON.parse(r.value) as unknown, updatedAt: r.updated_at });
    }
    return out;
  }

  private write(viewer: Viewer, key: PreferenceKey, value: unknown) {
    this.db
      .query("INSERT INTO preferences (user_id, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(viewer.user.id, key, JSON.stringify(value), now());
  }

  /** What someone sees of a stored value: their pins, without the workspaces they don't see. */
  private shown<K extends PreferenceKey>(viewer: Viewer, key: K, value: Preferences[K]): Preferences[K] {
    if (key !== "pinned") return value;
    const pins = value as Preferences["pinned"];
    if (!pins.length) return value;
    const seen = new Set(this.workspaces.visibleTo(viewer, { archived: true, slugs: pins }).map((w) => w.slug));
    return pins.filter((s) => seen.has(s)) as Preferences[K];
  }

  /** Each workspace to pin must be in the person's lists; one they don't see gets the router's own 404. */
  private mayPin(viewer: Viewer, pins: Preferences["pinned"]) {
    if (!pins.length) return;
    const seen = new Set(this.workspaces.visibleTo(viewer, { archived: true, slugs: pins }).map((w) => w.slug));
    for (const slug of pins) {
      if (seen.has(slug)) continue;
      const row = this.workspaces.get(slug);
      // A member of an archived workspace still reads it, so saying it is archived tells them nothing new.
      if (row?.archived && this.workspaces.roleOf(row.id, viewer.user.id)) {
        throw new ApiError(
          409,
          "archived",
          `Workspace "${slug}" is archived: it is out of everyone's lists, so it can't be pinned.`,
          "A server admin can bring it back: then pin it.",
        );
      }
      throw noWorkspace(slug);
    }
  }

  private entry<K extends PreferenceKey>(viewer: Viewer, key: K, stored: Stored | undefined): PreferenceEntry {
    const def = PREFERENCES[key];
    // A stored value that no longer passes its schema is left aside: the default applies until the person sets it.
    const parsed = stored ? parsePreference(key, stored.value) : null;
    const set = !!parsed && "value" in parsed;
    const value = this.shown(viewer, key, set ? (parsed as { value: Preferences[K] }).value : (def.default as Preferences[K]));
    return {
      key,
      value,
      default: def.default,
      set,
      description: def.description,
      display: Array.isArray(value) ? value.join(", ") || "(none)" : String(value),
      updatedAt: set ? stored!.updatedAt : null,
    } as PreferenceEntry;
  }
}
