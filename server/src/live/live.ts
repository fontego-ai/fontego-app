// What happens now, for whoever is watching: the bus every live event goes through, the open streams that deliver
// them, and who is in each workspace. Built once with the server (server.ts).

import type { Context } from "../context.ts";
import type { Principal } from "../identity.ts";
import { photoUrl } from "../accounts/photos.ts";
import type { Users } from "../accounts/users.ts";
import type { Workspaces } from "../workspaces/workspaces.ts";
import { LiveBus } from "./bus.ts";
import { Presence } from "./presence.ts";
import { Streams } from "./streams.ts";

export interface Live {
  bus: LiveBus;
  streams: Streams;
  presence: Presence;
  /** Stops the streams and the presence sweep, when the server stops */
  close(): void;
}

export function createLive(deps: { workspaces: Workspaces; users: Users; isOpen: (p: Principal) => boolean }): Live {
  const { workspaces, users, isOpen } = deps;
  // A session reaches every workspace its person reads (who reads one is asked apart, readerIds). A token reaches
  // only the ones its person is a member of and its scope names: the rule of every list (Workspaces.roleIn), because
  // readerIds counts a server admin in every workspace, and a server admin's token is no server admin.
  const reaches = (p: Principal, slug: string) => {
    if (p.scope === null) return true;
    const row = workspaces.get(slug);
    return row !== null && workspaces.roleIn(p, row) !== null;
  };
  const bus = new LiveBus();
  const presence = new Presence(bus, {
    // Nobody is in an archived workspace: it is out of the lists and nobody changes it.
    readers: (slug) => (workspaces.get(slug)?.archived === 0 ? workspaces.readerIds(slug) : null),
    isOpen,
    reaches,
    person: (id) => {
      const u = users.byId(id);
      return u && !u.disabled ? { id: u.id, name: u.name, email: u.email, photoUrl: photoUrl(u.id, u.photo) } : null;
    },
  });
  const streams = new Streams(bus, { readers: (slug) => workspaces.readerIds(slug), isOpen, reaches }, (me) => ({ presence: presence.visibleTo(me) }));
  return {
    bus,
    streams,
    presence,
    close() {
      streams.close();
      presence.close();
    },
  };
}

/**
 * Tells people that the workspaces they see changed (GET /workspaces would say something else now), and has presence
 * look again at who is in it. `who`: the people it changed for (someone added or taken out, or everyone who read it
 * before it was deleted); by default, everyone who reads it now.
 */
export function workspacesChanged(ctx: Context, slug: string, who?: Iterable<number>) {
  notifyLive(() => {
    const users = [...new Set(who ?? ctx.workspaces.readerIds(slug) ?? [])];
    if (users.length) ctx.live.bus.publish({ type: "workspaces", workspace: slug }, { users });
    ctx.live.presence.recheck(slug);
  });
}

/**
 * The line of one of a workspace's top-level folders was set or taken away: whoever reads the workspace reads its
 * folders again if they show them. It changes nothing of who is where, so presence isn't asked.
 */
export function foldersChanged(ctx: Context, slug: string) {
  notifyLive(() => ctx.live.bus.publish({ type: "folders", workspace: slug }));
}

/**
 * Many workspaces changed at once (a tag renamed or removed in every workspace): one "your workspaces changed",
 * without a name, to each person who reads any of them, instead of one event per workspace and one query for each.
 */
export function manyWorkspacesChanged(ctx: Context, workspaceIds: number[]) {
  if (!workspaceIds.length) return;
  notifyLive(() => {
    const users = [...ctx.workspaces.readerIdsOf(workspaceIds)];
    if (users.length) ctx.live.bus.publish({ type: "workspaces", workspace: null }, { users });
  });
}

/** Someone became a server admin or stopped being one: every workspace they see changed, and who reads each. */
export function everyWorkspaceChanged(ctx: Context, userId: number) {
  notifyLive(() => {
    ctx.live.bus.publish({ type: "workspaces", workspace: null }, { users: [userId] });
    ctx.live.presence.sweep();
  });
}

/** Someone's own preferences changed (a pin, grid or tree): their other tabs and browsers read them again. */
export function preferencesChanged(ctx: Context, userId: number) {
  notifyLive(() => ctx.live.bus.publish({ type: "preferences" }, { users: [userId] }));
}

/**
 * An account people see changed (someone new, a name, an email, a photo, server admin or not, disabled, enabled,
 * removed, a password set): everyone with a stream open reads People again if they show it, and presence looks again,
 * since it names people as their accounts are now. The event says nothing else, so it can go to everyone.
 */
export function peopleChanged(ctx: Context) {
  notifyLive(() => {
    ctx.live.bus.publish({ type: "people" }, { everyone: true });
    ctx.live.presence.sweep();
  });
}

/**
 * Tells whoever is watching about something already done (a commit, a new member). It never undoes it, nor makes its
 * answer fail: if telling fails, it is logged, and clients catch up when they read again.
 */
export function notifyLive(tell: () => void) {
  try {
    tell();
  } catch (e) {
    console.error(`live: ${(e as Error).message}`);
  }
}
