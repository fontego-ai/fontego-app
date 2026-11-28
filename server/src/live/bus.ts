// The live events of the server, in one place: a new commit, who is in a workspace now, and a change in the workspaces
// someone sees. Whoever produces one publishes it here with who it is for; the open streams (streams.ts) deliver it,
// checking access at that moment. In-process today, as the server is one node; with several, this is the seam where a
// shared pub/sub (Redis, NATS, Postgres LISTEN/NOTIFY) goes, and each node still checks access when it delivers.

import type { LiveEvent } from "@fontego/core";

/**
 * Who an event is for: whoever can read a workspace when it is delivered (commits, presence), some people (a change
 * in the workspaces they see, or in their own preferences), or everyone with a stream open (a change in the accounts
 * everyone sees).
 */
export type Audience = { workspace: string } | { users: number[] } | { everyone: true };

type Listener = (event: LiveEvent, to: Audience) => void;

export class LiveBus {
  private readonly listeners = new Set<Listener>();

  /** Without `to`, an event of a workspace goes to whoever can read it. */
  publish(event: LiveEvent, to?: Audience) {
    const audience = to ?? ("workspace" in event && event.workspace !== null ? { workspace: event.workspace } : null);
    if (!audience) throw new Error(`A ${event.type} event without a workspace needs to say who it is for.`);
    for (const fn of this.listeners) {
      try {
        fn(event, audience);
      } catch (e) {
        // a broken listener never stops the others
        console.error(`live event ${event.type}: ${(e as Error).message}`);
      }
    }
  }

  listen(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
