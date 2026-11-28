// The instance's settings, for server admins: see where each comes from, change it, or put it back. A value the
// server's config pins can only be changed there.

import { SettingValueBody, type CommandArg, type CommandOutput } from "@fontego/core";
import { operation } from "../http/operation.ts";

const GROUP = "Server admin";

const FROM = "{source|map:default=default,admin=set here}{pinnedBy}";

const KEY: CommandArg = {
  name: "KEY",
  to: "path.key",
  description: "From fontego admin settings: displayName, smtp.host...",
  choices: { from: "/admin/settings", rows: "settings", value: "{key}", label: `= {display} (${FROM})` },
};

const entryOutput: CommandOutput = {
  kind: "record",
  lines: [
    "{key} = {display}",
    "{description}.",
    "From: {source|map:default=the default,admin=an admin,env=the environment,file=the config file}{pinnedBy|if: (}{pinnedBy}{pinnedBy|if:), which wins}",
    "Set by {updatedBy} on {updatedAt|datetime}",
  ],
};

export const settingOperations = [
  operation({
    method: "GET",
    path: "/admin/settings",
    summary: "The instance's settings: each one's value and where it comes from (the server's config wins)",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin settings",
        summary: "This Fontego's settings, and where each comes from",
        group: GROUP,
        admin: true,
        output: {
          kind: "table",
          rows: "settings",
          columns: [
            { header: "KEY", value: "{key}" },
            { header: "VALUE", value: "{display}" },
            { header: "FROM", value: FROM },
          ],
        },
      },
    },
    handler: ({ ctx }) => ({ settings: ctx.settings.list() }),
  }),

  operation({
    method: "GET",
    path: "/admin/settings/{key}",
    summary: "One setting: its value, what it is for, and where it comes from",
    access: "serverAdmin",
    cli: {
      command: { name: "admin settings get", summary: "One setting, and where it comes from", group: GROUP, admin: true, args: [KEY], output: entryOutput },
    },
    handler: ({ ctx, params }) => ctx.settings.describe(params.key),
  }),

  operation({
    method: "PUT",
    path: "/admin/settings/{key}",
    summary: "Change a setting at once; refused if the server's config sets it. A secret (the SMTP password) is never shown again",
    access: "serverAdmin",
    body: SettingValueBody,
    cli: {
      command: {
        name: "admin settings set",
        summary: "Change a setting at once",
        group: GROUP,
        admin: true,
        args: [KEY, { name: "VALUE", to: "body.value", optional: true, secret: true, description: "The new value" }],
        output: { kind: "message", text: "{key} is now {display}." },
      },
    },
    handler: ({ ctx, me, params, body }) => ctx.settings.set(params.key, body.value, me.user.id),
  }),

  operation({
    method: "DELETE",
    path: "/admin/settings/{key}",
    summary: "Forget what an admin set: the server's config or the default applies again",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin settings reset",
        summary: "Put a setting back to the config's value or the default",
        group: GROUP,
        admin: true,
        args: [KEY],
        output: { kind: "message", text: "{key} is back to {display} ({source|map:default=the default,env=from the environment,file=from the config file})." },
      },
    },
    handler: ({ ctx, params }) => ctx.settings.reset(params.key),
  }),
];
