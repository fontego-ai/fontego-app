// What each workspace's repository takes on the server's disk, and packing it now. The server packs them by itself
// (storage/upkeep.ts); this is for seeing why an instance takes the room it takes, and for a server admin who wants
// one packed without waiting, also where there is no terminal on the server (an install in one click).
// `fontego-server repack` does the same on the server's machine.

import { statfs } from "node:fs/promises";
import { RepackBody, type RepackQueued, type StorageReport, type WorkspaceStorage } from "@fontego/core";
import type { Context } from "../context.ts";
import { notFound } from "../errors.ts";
import { answer, operation } from "../http/operation.ts";
import { reply } from "../http/respond.ts";
import { packNeeded } from "../storage/upkeep.ts";
import type { ObjectStats } from "../storage/types.ts";

const GROUP = "Server admin";

/** Free bytes on the disk that holds the data folder, null where that can't be read */
async function freeBytes(dir: string): Promise<number | null> {
  try {
    const fs = await statfs(dir);
    return fs.bavail * fs.bsize;
  } catch {
    return null;
  }
}

/** Each in turn with at most `width` at once: one git process per repository, never all of them together. */
async function pooled<T, R>(items: T[], width: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  return out;
}

const NO_OBJECTS: ObjectStats = { loose: { objects: 0, bytes: 0 }, packed: { packs: 0, objects: 0, bytes: 0 }, leftovers: 0, garbage: { files: 0, bytes: 0 } };

export async function storageReport(ctx: Context): Promise<StorageReport> {
  const rows = ctx.workspaces.listAll();
  const stats = await pooled(rows, 4, (w) => ctx.repos.objects(w.slug));
  const workspaces = rows.map((w, i): WorkspaceStorage => {
    const s = stats[i] ?? NO_OBJECTS;
    return {
      slug: w.slug,
      name: w.name,
      archived: !!w.archived,
      bytes: s.loose.bytes + s.packed.bytes,
      looseObjects: s.loose.objects,
      looseBytes: s.loose.bytes,
      packs: s.packed.packs,
      packedBytes: s.packed.bytes,
      needs: stats[i] ? packNeeded(s, "auto", ctx.upkeep.limits) : null,
      ...ctx.upkeep.stateOf(w.slug),
    };
  });
  const total = { workspaces: workspaces.length, bytes: 0, looseObjects: 0, looseBytes: 0 };
  for (const w of workspaces) {
    total.bytes += w.bytes;
    total.looseObjects += w.looseObjects;
    total.looseBytes += w.looseBytes;
  }
  return { workspaces, total, free: await freeBytes(ctx.config.dataDir) };
}

export const storageOperations = [
  operation({
    method: "GET",
    path: "/admin/storage",
    summary:
      "What each workspace's repository takes on the server's disk, loose and packed, and its packing: what the server will do next, whether it waits its turn or is being packed, and how its last pack went",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin storage",
        summary: "What each workspace takes on the server's disk, and how its packing goes",
        group: GROUP,
        admin: true,
        output: {
          kind: "table",
          rows: "workspaces",
          columns: [
            { header: "WORKSPACE", value: "{slug}" },
            { header: "ON DISK", value: "{bytes|bytes}" },
            { header: "LOOSE", value: "{looseObjects} ({looseBytes|bytes})" },
            { header: "PACKS", value: "{packs}" },
            { header: "NEXT", value: "{state|or:needs|map:queued=queued,packing=packing now,loose=pack loose,full=pack whole|dash}" },
            { header: "LAST PACK", value: "{last.status|dash} {last.at|relative}" },
          ],
          empty: "(no workspaces yet)",
          footer: ["In all: {total.bytes|bytes}, {total.looseObjects} loose object(s)", "Free on the server's disk: {free|bytes}"],
        },
      },
    },
    answers: answer<StorageReport>(),
    handler: async ({ ctx }) => storageReport(ctx),
  }),

  operation({
    method: "POST",
    path: "/admin/storage/repack",
    summary:
      "Pack workspaces' repositories now, one at a time in the background: what is loose, or with full each one whole again. Writes go on meanwhile. Every workspace when none is named",
    access: "serverAdmin",
    body: RepackBody,
    cli: {
      command: {
        name: "admin storage repack",
        summary: "Pack workspaces' repositories now, in the background (every one when none is named)",
        group: GROUP,
        admin: true,
        args: [{ name: "WORKSPACE", to: "body.workspaces", list: true, optional: true, description: "A workspace to pack; every one when none is named" }],
        flags: [{ name: "full", type: "boolean", to: "body.full", description: "Pack each one whole again, not only what is loose" }],
        output: { kind: "message", text: "Waiting their turn to be packed{full|if: whole}: {queued|join}. See how it goes with fontego admin storage." },
      },
    },
    answers: answer<RepackQueued>(),
    handler: async ({ ctx, body }) => {
      const all = ctx.workspaces.listAll().map((w) => w.slug);
      const named = body.workspaces ?? all;
      for (const slug of named) if (!all.includes(slug)) throw notFound(`No workspace "${slug}".`, "List them with `fontego admin storage`.");
      const full = body.full === true;
      return reply({ queued: ctx.upkeep.request(named, full ? "full" : "now"), full }, 202);
    },
  }),
];
