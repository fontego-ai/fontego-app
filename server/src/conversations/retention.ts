// Conversations without activity can go by themselves: a pass when the server starts and every hour after forgets
// the ones whose last message is older than `conversations.keepDays` (a setting of the instance; 0 keeps them until
// someone deletes them).

import type { Context } from "../context.ts";

export const RETENTION_EVERY_MS = 3_600_000;
export const KEEP_DAYS_SETTING = "conversations.keepDays";

/** One pass: how many conversations went. */
export function forgetOnce(ctx: Context, at = Date.now()): number {
  const days = Number(ctx.settings.get(KEEP_DAYS_SETTING));
  if (!Number.isFinite(days) || days <= 0) return 0;
  return ctx.conversations.forgetOlderThan(days, at);
}

/** Starts the passes; they never stop the server. */
export function forgetOldConversations(ctx: Context): void {
  const run = () => {
    try {
      forgetOnce(ctx);
    } catch (e) {
      console.error(`forgetting old conversations: ${(e as Error).message}`);
    }
  };
  run();
  setInterval(run, RETENTION_EVERY_MS).unref?.();
}
