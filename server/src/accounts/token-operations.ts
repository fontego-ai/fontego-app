// Tokens, for CI and scripts (tokens.ts): yours, made and revoked from a signed-in session, and the ones a server admin
// makes for someone. A token never makes tokens, nor sees them: these need a session (access "session" or
// "serverAdmin"). The lists of everyone's tokens are in admin/operations.ts, with everyone's sessions.

import { CreateTokenBody, type CommandArg, type CommandFlag, type CommandOutput, type NewToken, type RevokedToken, type TokensResponse } from "@fontego/core";
import { ApiError, notFound } from "../errors.ts";
import { answer, operation } from "../http/operation.ts";
import { tokenMadeForYouMail } from "../mail/messages.ts";
import { USER } from "./operations.ts";

const GROUP = "Account";

/** The columns of a list of tokens, yours or (with whose in front) everyone's */
export const tokenColumns: Extract<CommandOutput, { kind: "table" }>["columns"] = [
  { header: "ID", value: "{id}" },
  { header: "NAME", value: "{name}" },
  { header: "TOKEN", value: "{hint|dash}{hint|if:…}" },
  { header: "WORKSPACES", value: "{scope.workspaces|join}" },
  { header: "ACCESS", value: "{scope.access}" },
  { header: "ENDS", value: "{expiresAt|date} ({expiresAt|relative})" },
  { header: "LAST USED", value: "{lastUsedAt|datetime|dash}" },
  { header: "MADE BY", value: "{createdBy.email}", optional: true },
];

/** A token to pick, at a terminal, from a list of them (`from`: yours, or a server admin's list of everyone's) */
export const tokenArg = (from: string, label: string): CommandArg => ({
  name: "ID",
  to: "path.id",
  description: `From fontego ${from === "/me/tokens" ? "account" : "admin"} tokens`,
  choices: { from, rows: "tokens", value: "{id}", label },
});

/** What making a token takes, for yourself or (a server admin) for someone */
const createFlags: CommandFlag[] = [
  { name: "workspaces", type: "string", to: "body.workspaces", value: "WORKSPACES", description: "The workspaces it reaches, by id, separated by commas: team,docs" },
  { name: "all", type: "boolean", to: "body.all", description: "Every workspace of its person instead, also the ones they join later" },
  { name: "write", type: "boolean", to: "body.access", set: "write", description: "Also write files (by default it only reads)" },
  { name: "days", type: "number", to: "body.expiresInDays", value: "N", description: "How many days it works: 1 to 365 (default 90)" },
];

const NAME_ARG = { name: "NAME", to: "body.name", description: "What it is for, to know it in the list: \"CI of the website\"" } as const;

/** A token just made: its secret, the only time it shows, and how to use it */
const newTokenOutput: CommandOutput = {
  kind: "record",
  lines: [
    'Token {id} "{name}"{user.email|if: for }{user.email}. It shows only this once: copy it now.',
    "  {token}",
    "Workspaces: {scope.workspaces|join} · access: {scope.access} · ends {expiresAt|datetime} ({expiresAt|relative})",
    "Use it as FONTEGO_TOKEN, with FONTEGO_URL={$url}; or send Authorization: Bearer <token>.",
  ],
};

export const tokenOperations = [
  operation({
    method: "GET",
    path: "/me/tokens",
    summary: "Your tokens that still work, for CI and scripts: each with its scope, when it ends and when it was last used (never the secret)",
    access: "session",
    cli: {
      command: {
        name: "account tokens",
        summary: "Your tokens for CI and scripts: what each reaches, when it ends and when it was last used",
        group: GROUP,
        output: { kind: "table", rows: "tokens", columns: tokenColumns, empty: "(no tokens: make one with fontego account tokens create NAME --workspaces A,B)" },
      },
    },
    answers: answer<TokensResponse>(),
    handler: ({ ctx, me }) => ({ tokens: ctx.tokens.list(me.user.id).map(({ user: _, ...t }) => t) }),
  }),

  operation({
    method: "POST",
    path: "/me/tokens",
    summary:
      "Make a token for CI or a script: which workspaces it reaches (a list, or all of yours), whether it also writes, and how many days it works (default 90, at most 365). The answer is the only one with its secret",
    access: "session",
    body: CreateTokenBody,
    status: 201,
    cli: {
      command: {
        name: "account tokens create",
        summary: "Make a token for CI or a script (shown once): its workspaces, whether it writes, and its days",
        group: GROUP,
        args: [NAME_ARG],
        flags: createFlags,
        output: newTokenOutput,
      },
    },
    answers: answer<NewToken>(),
    handler: ({ ctx, me, body, logAs }) => {
      const t = ctx.tokens.issue(me.user.id, body, me.user.id);
      logAs.target = `token ${t.id}`;
      return t;
    },
  }),

  operation({
    method: "DELETE",
    path: "/me/tokens/{id}",
    summary: "Revoke one of your tokens: it stops working at once",
    access: "session",
    cli: {
      command: {
        name: "account tokens revoke",
        summary: "Revoke one of your tokens: it stops working at once",
        group: GROUP,
        args: [tokenArg("/me/tokens", "{name} · {scope.access}, ends {expiresAt|date}")],
        output: { kind: "message", text: "Token {revoked} revoked: it no longer works." },
      },
    },
    answers: answer<RevokedToken>(),
    handler: ({ ctx, me, params, logAs }) => {
      const id = ctx.tokens.revoke(params.id, me.user.id);
      logAs.target = `token ${id}`;
      return { revoked: id };
    },
  }),

  operation({
    method: "POST",
    path: "/admin/users/{person}/tokens",
    summary:
      "Make a token for someone, with the same rules as their own: their workspaces only, an end of at most a year. They are told by mail, since it works as them without their password",
    access: "serverAdmin",
    body: CreateTokenBody,
    status: 201,
    cli: {
      command: {
        name: "admin tokens create",
        summary: "Make a token for someone (shown once), with the same rules as their own; they are told by mail",
        group: "Server admin",
        admin: true,
        args: [USER, NAME_ARG],
        flags: createFlags,
        output: newTokenOutput,
      },
    },
    answers: answer<NewToken & { user: { email: string; name: string } }>(),
    handler: async ({ ctx, me, params, body, logAs }) => {
      const user = ctx.users.find(params.person);
      if (!user) throw notFound(`No account ${params.person}.`, "`fontego people` lists everyone; invite someone with `fontego admin users invite EMAIL`.");
      if (user.disabled) throw new ApiError(409, "disabled", `${user.email}'s account is disabled: a token of theirs wouldn't work.`, `Enable it first: fontego admin users enable ${user.email}`);
      const t = ctx.tokens.issue(user.id, body, me.user.id);
      logAs.target = `token ${t.id}`;
      if (user.id !== me.user.id) {
        const mail = tokenMadeForYouMail({
          instance: ctx.settings.displayName(),
          url: ctx.config.publicUrl,
          to: user.email,
          admin: me.user.name || me.user.email,
          id: t.id,
          name: t.name,
          scope: t.scope,
          expiresAt: t.expiresAt,
        });
        await ctx.mailer.send(mail, { hold: false });
      }
      return { ...t, user: { email: user.email, name: user.name } };
    },
  }),
];
