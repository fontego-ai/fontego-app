// Your own preferences: what you pin and how you see a workspace's files, the same in every browser and machine.
// Always the caller's own: there is no way to read or change someone else's. The list is in core (preferences.ts).

import { PREFERENCE_KEYS, PreferenceValueBody, type CommandArg, type CommandOutput, type PreferenceEntry, type PreferencesResponse } from "@fontego/core";
import type { Context } from "../context.ts";
import { answer, operation } from "../http/operation.ts";
import { WORKSPACE } from "../http/args.ts";
import type { Principal } from "../identity.ts";
import { preferencesChanged } from "../live/live.ts";

const KEY: CommandArg = { name: "KEY", to: "path.key", description: "Which preference (fontego preferences)", choices: { values: [...PREFERENCE_KEYS] } };
const GROUP = "Account";

/** After a change: the person's other tabs and browsers hear of it, and the answer goes back as it was */
function changed<T>(ctx: Context, me: Principal, answer: T): T {
  preferencesChanged(ctx, me.user.id);
  return answer;
}

const entryOutput: CommandOutput = {
  kind: "record",
  lines: ["{key} = {display}", "{description}.", "{set|map:true=Set on ,false=The default.}{updatedAt|datetime}"],
};

export const preferenceOperations = [
  operation({
    method: "GET",
    path: "/me/preferences",
    summary: "Your preferences: the workspaces you pinned and how you see a workspace's files, or their defaults",
    access: "session",
    cli: {
      command: {
        name: "preferences",
        summary: "Your preferences, the same in every browser and machine",
        group: GROUP,
        output: {
          kind: "table",
          rows: "preferences",
          columns: [
            { header: "KEY", value: "{key}" },
            { header: "VALUE", value: "{display}{set|map:false= (default)}" },
          ],
        },
      },
    },
    answers: answer<PreferencesResponse>(),
    handler: ({ ctx, me }) => ({ preferences: ctx.preferences.list(me) }),
  }),

  operation({
    method: "GET",
    path: "/me/preferences/{key}",
    summary: "One of your preferences: its value, what it is for, and whether you set it",
    access: "session",
    cli: { command: { name: "preferences get", summary: "One of your preferences, and what it takes", group: GROUP, args: [KEY], output: entryOutput } },
    answers: answer<PreferenceEntry>(),
    handler: ({ ctx, me, params }) => ctx.preferences.get(me, params.key),
  }),

  operation({
    method: "PUT",
    path: "/me/preferences/{key}",
    summary: "Change one of your preferences. The pinned workspaces go as a whole list, in their order (also to reorder them)",
    access: "session",
    body: PreferenceValueBody,
    cli: {
      command: {
        name: "preferences set",
        summary: "Change one of your preferences",
        group: GROUP,
        args: [KEY, { name: "VALUE", to: "body.value", description: "grid or tree; a list as names split on commas" }],
        output: { kind: "message", text: "{key} is now {display}." },
      },
    },
    answers: answer<PreferenceEntry>(),
    handler: async ({ ctx, me, params, body }) => changed(ctx, me, await ctx.preferences.set(me, params.key, body.value)),
  }),

  operation({
    method: "DELETE",
    path: "/me/preferences/{key}",
    summary: "Put one of your preferences back to its default",
    access: "session",
    cli: {
      command: {
        name: "preferences reset",
        summary: "Put one of your preferences back to its default",
        group: GROUP,
        args: [KEY],
        output: { kind: "message", text: "{key} is back to its default: {display}." },
      },
    },
    answers: answer<PreferenceEntry>(),
    handler: async ({ ctx, me, params }) => changed(ctx, me, await ctx.preferences.reset(me, params.key)),
  }),

  operation({
    method: "PUT",
    path: "/me/preferences/pinned/{workspace}",
    summary: "Pin a workspace you see, at the end of your pinned ones; pinned already, nothing changes",
    access: "session",
    cli: {
      command: {
        name: "pin",
        summary: "Pin a workspace, to keep it at hand in the web app's sidebar",
        group: GROUP,
        args: [WORKSPACE],
        output: { kind: "message", text: "{$WORKSPACE} is pinned." },
      },
    },
    mcp: { destructive: false },
    answers: answer<PreferenceEntry>(),
    handler: async ({ ctx, me, params }) => changed(ctx, me, await ctx.preferences.pin(me, params.workspace)),
  }),

  operation({
    method: "DELETE",
    path: "/me/preferences/pinned/{workspace}",
    summary: "Unpin a workspace; the answer is the same whether it was pinned or not",
    access: "session",
    cli: {
      command: {
        name: "unpin",
        summary: "Unpin a workspace",
        group: GROUP,
        args: [WORKSPACE],
        output: { kind: "message", text: "{$WORKSPACE} is not pinned." },
      },
    },
    mcp: { destructive: false },
    answers: answer<PreferenceEntry>(),
    handler: async ({ ctx, me, params }) => changed(ctx, me, await ctx.preferences.unpin(me, params.workspace)),
  }),
];
