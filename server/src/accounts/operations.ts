// Who you are; the people, invitations and tokens a server admin manages; and the one-time links that set a password.

import { CreateTokenBody, CreateUserBody, InviteBody, PasswordResetBody, UseLinkBody, type CommandOutput, type Me } from "@fontego/core";
import { ApiError, badRequest, notFound } from "../errors.ts";
import { answer, operation } from "../http/operation.ts";
import { BROWSER_ONLY, openWebSession } from "../sessions/operations.ts";

const EMAIL_ARG = { name: "EMAIL", to: "path.email" } as const;

/** What an admin sees after sending someone a link: sent by mail, or the link to pass on. */
export const invitationOutput: CommandOutput = {
  kind: "record",
  lines: [
    "Link for {user.email}, valid until {expiresAt|datetime} UTC.",
    "{delivery.status|map:sent=Sent by mail.}",
    "Not sent ({delivery.reason}). Pass them this link yourself:",
    "  {delivery.link}",
  ],
};

export const accountOperations = [
  operation({
    method: "GET",
    path: "/me",
    summary: "Who you are, and with which token",
    access: "user",
    cli: {
      command: {
        name: "whoami",
        summary: "Who you are on this Fontego, and with which token",
        group: "Account",
        output: {
          kind: "message",
          text: '{user.email}{user.isAdmin|if: (server admin)} on {$url} · {credential.kind} {credential.type} "{credential.label}"{credential.expiresAt|if: · ends }{credential.expiresAt|datetime}',
        },
      },
    },
    answers: answer<Me>(),
    handler: ({ me }) => ({ user: me.user, credential: me.credential }),
  }),

  operation({
    method: "POST",
    path: "/password-reset",
    summary: "Mail a link to set a new password; the answer is the same whether the address has an account or not",
    access: "public",
    body: PasswordResetBody,
    status: 202,
    cli: {
      command: {
        name: "password-reset",
        summary: "Ask for a link to set a new password, by mail",
        group: "Account",
        args: [{ name: "EMAIL", to: "body.email" }],
        output: { kind: "message", text: "If {$EMAIL} has an account here, a link to set a new password is on its way. It works once, for one hour." },
      },
    },
    handler: ({ ctx, body }) => {
      // In the background: how long the answer takes must not tell whether the address has an account.
      void ctx.accounts.requestReset(body.email).catch((e) => console.error(`password reset: ${(e as Error).message}`));
      return { ok: true };
    },
  }),

  operation({
    method: "GET",
    path: "/links/{token}",
    summary: "What a one-time link is for (set up an account, accept an invitation, reset a password)",
    access: "public",
    cli: { exempt: BROWSER_ONLY },
    handler: ({ ctx, params }) => ctx.accounts.linkInfo(params.token),
  }),

  operation({
    method: "POST",
    path: "/links/{token}",
    summary: "Use a one-time link: set the password, spend the link and sign the browser in",
    access: "public",
    body: UseLinkBody,
    cli: { exempt: BROWSER_ONLY },
    handler: async ({ req, ctx, params, body, logAs }) => {
      const userId = await ctx.accounts.useLink(params.token, body.password, body.name);
      return openWebSession(req, ctx, userId, logAs);
    },
  }),

  operation({
    method: "GET",
    path: "/admin/users",
    summary: "Everyone with an account on this server, and whether they can sign in",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin users",
        summary: "Everyone with an account on this Fontego",
        group: "Server admin",
        admin: true,
        output: {
          kind: "table",
          rows: "users",
          columns: [
            { header: "EMAIL", value: "{email}" },
            { header: "STATUS", value: "{status}" },
            { header: "ADMIN", value: "{isAdmin|map:true=yes}" },
            { header: "LAST ACTIVE", value: "{lastActiveAt|datetime}" },
            { header: "NAME", value: "{name}" },
          ],
          empty: "(no users)",
        },
      },
    },
    handler: ({ ctx }) => ({ users: ctx.accounts.list(ctx.audit.lastActive()) }),
  }),

  operation({
    method: "POST",
    path: "/admin/users/invitations",
    summary: "Invite someone: creates their account and mails them a link to set their password (valid 7 days)",
    access: "serverAdmin",
    body: InviteBody,
    status: 201,
    cli: {
      command: {
        name: "admin users invite",
        summary: "Invite someone: they get a link to set their password",
        group: "Server admin",
        admin: true,
        args: [{ name: "EMAIL", to: "body.email" }],
        flags: [
          { name: "name", type: "string", to: "body.name", value: "NAME", description: "Their name, as others will see it" },
          { name: "admin", type: "boolean", to: "body.admin", description: "Make them a server admin" },
        ],
        output: invitationOutput,
      },
    },
    handler: ({ ctx, me, body }) => ctx.accounts.invite(body.email, { name: body.name, admin: body.admin }, me),
  }),

  operation({
    method: "POST",
    path: "/admin/users/{email}/invitation",
    summary: "Send a new invitation link to someone who hasn't set a password yet; the earlier one stops working",
    access: "serverAdmin",
    status: 201,
    cli: {
      command: {
        name: "admin users resend",
        summary: "Send a new invitation link; the earlier one stops working",
        group: "Server admin",
        admin: true,
        args: [EMAIL_ARG],
        output: invitationOutput,
      },
    },
    handler: ({ ctx, me, params }) => ctx.accounts.resend(params.email, me),
  }),

  operation({
    method: "POST",
    path: "/admin/users/{email}/disable",
    summary: "Stop someone from signing in, and close their sessions, CLI logins and agent tokens at once",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin users disable",
        summary: "Stop someone from signing in; closes their sessions and tokens",
        group: "Server admin",
        admin: true,
        args: [EMAIL_ARG],
        output: { kind: "message", text: "{email} can't sign in any more; their sessions and tokens are closed." },
      },
    },
    handler: ({ ctx, me, params }) => ctx.accounts.disable(params.email, me),
  }),

  operation({
    method: "POST",
    path: "/admin/users/{email}/enable",
    summary: "Let someone who was disabled sign in again",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin users enable",
        summary: "Let someone who was disabled sign in again",
        group: "Server admin",
        admin: true,
        args: [EMAIL_ARG],
        output: { kind: "message", text: "{email} can sign in again{status|map:invited=; they still have to set a password,no-password=; they still have to set a password}." },
      },
    },
    handler: ({ ctx, params }) => ctx.accounts.enable(params.email),
  }),

  operation({
    method: "POST",
    path: "/admin/users",
    summary: "Create an account without a password, for tokens only (to invite a person, use /users/invitations)",
    access: "serverAdmin",
    body: CreateUserBody,
    status: 201,
    cli: {
      command: {
        name: "admin users add",
        summary: "Create an account for tokens only, without a password (to invite a person: admin users invite)",
        group: "Server admin",
        admin: true,
        args: [{ name: "EMAIL", to: "body.email" }],
        flags: [
          { name: "name", type: "string", to: "body.name", value: "NAME", description: "Their name, as others will see it" },
          { name: "admin", type: "boolean", to: "body.isAdmin", description: "Make them a server admin" },
        ],
        output: { kind: "message", text: "User {email} created{isAdmin|if: (server admin)}." },
      },
    },
    handler: ({ ctx, body }) => {
      if (ctx.users.byEmail(body.email)) throw new ApiError(409, "exists", `User ${body.email} already exists.`);
      try {
        return ctx.accounts.summary(ctx.users.create(body.email, body.name ?? "", body.isAdmin === true));
      } catch (e) {
        throw badRequest("invalid_email", (e as Error).message);
      }
    },
  }),

  operation({
    method: "POST",
    path: "/admin/users/{email}/tokens",
    summary: "Create a token for someone, or for their agent",
    access: "serverAdmin",
    body: CreateTokenBody,
    status: 201,
    cli: {
      command: {
        name: "admin tokens create",
        summary: "Create a token for someone, or for their agent (shown once)",
        group: "Server admin",
        admin: true,
        args: [EMAIL_ARG],
        flags: [
          { name: "label", type: "string", to: "body.label", value: "LABEL", description: "What it's for: a machine, an agent" },
          { name: "agent", type: "boolean", to: "body.kind", set: "agent", description: "A token for their agent, so the log tells them apart" },
        ],
        output: { kind: "message", text: "Token for {$EMAIL} ({kind}), shown once:\n  {token}" },
      },
    },
    handler: ({ ctx, params, body }) => {
      const user = ctx.users.byEmail(params.email);
      if (!user) throw notFound(`No user ${params.email}.`, "Invite them first: `fontego admin users invite EMAIL`.");
      const kind = body.kind ?? "person";
      const t = ctx.tokens.create(user.id, body.label ?? "", kind);
      return { id: t.id, token: t.token, kind, note: "Shown once. Store it now." };
    },
  }),
];
