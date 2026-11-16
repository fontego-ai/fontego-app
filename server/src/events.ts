// Live events per workspace, delivered to clients as Server-Sent Events.

import type { CommitEvent } from "@workspaces/core";

type Listener = (event: CommitEvent) => void;

export class EventBus {
  private readonly listeners = new Map<string, Set<Listener>>();

  subscribe(workspace: string, fn: Listener): () => void {
    let set = this.listeners.get(workspace);
    if (!set) this.listeners.set(workspace, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.listeners.delete(workspace);
    };
  }

  publish(event: CommitEvent) {
    for (const fn of this.listeners.get(event.workspace) ?? []) {
      try {
        fn(event);
      } catch {
        // a broken listener never stops the others
      }
    }
  }

  count(workspace: string): number {
    return this.listeners.get(workspace)?.size ?? 0;
  }
}

/** Heartbeat interval; proxies such as Cloudflare drop idle connections after ~100 s. */
export const HEARTBEAT_MS = 25_000;

export function sseStream(bus: EventBus, workspace: string, heartbeatMs = HEARTBEAT_MS): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let unsubscribe = () => {};
  let timer: ReturnType<typeof setInterval> | undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(enc.encode(text));
        } catch {
          unsubscribe();
          if (timer) clearInterval(timer);
        }
      };
      send(`event: ready\ndata: ${JSON.stringify({ workspace })}\n\n`);
      unsubscribe = bus.subscribe(workspace, (ev) => send(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`));
      timer = setInterval(() => send(`: ping\n\n`), heartbeatMs);
    },
    cancel() {
      unsubscribe();
      if (timer) clearInterval(timer);
    },
  });
}
