// Who you are; the people, invitations and tokens a server admin manages; and the one-time links that set a password.

import {
  CreateTokenBody,
  CreateUserBody,
  InviteBody,
  PasswordResetBody,
  UpdateMeBody,
  UpdateUserBody,
  UseLinkBody,
  type AccountEdit,
  type CommandOutput,
  type Me,
  type PeopleResponse,
  type PersonDetail,
  type CommandArg,
} from "@fontego/core";
import { ApiError, badRequest, notFound } from "../errors.ts";
import { answer, operation } from "../http/operation.ts";
import { BROWSER_ONLY, openWebSession } from "../sessions/operations.ts";

/** Someone in a path: their email or, as the web app sends, their id (Users.find) */
export const PERSON_ARG = { name: "EMAIL", to: "path.person", description: "Their email (or their id)" } as const;

/** PERSON_ARG, picked from the rows of a list when left out (choices in @fontego/core) */
export const personFrom = (from: string, rows: string, label: string): CommandArg => ({ ...PERSON_ARG, choices: { from, rows, value: "{email}", label } });

/** Someone with an account here, picked from everyone you can see */
export const PERSON = personFrom("/people", "people", "{name}");

/** An account, picked from all of the server's: for server admins */
export const USER = personFrom("/admin/users", "users", "{name} · {status}");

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
    summary: "Who you are, and with which session or token",
    access: "user",
    cli: {
      command: {
        name: "whoami",
        aliases: ["account"],
        summary: "Who you are on this Fontego: your account, and the session or token in use",
        group: "Account",
        output: {
          kind: "record",
          lines: [
            '{user.email}{user.isAdmin|if: (server admin)} on {$url} · {credential.kind} {credential.type} "{credential.label}"{credential.expiresAt|if: · ends }{credential.expiresAt|datetime}',
            "name: {user.name|dash}",
          ],
        },
      },
    },
    answers: answer<Me>(),
    handler: ({ me }) => ({ user: me.user, credential: me.credential }),
  }),

  operation({
    method: "PATCH",
    path: "/me",
    summary: "Change your own name, as others see it; your email is changed by a server admin",
    access: "user",
    body: UpdateMeBody,
    cli: {
      command: {
        name: "account set",
        summary: "Change your name, as others see it",
        group: "Account",
        flags: [{ name: "name", type: "string", to: "body.name", value: "NAME", description: "Your name: not empty, at most 200 characters" }],
        output: { kind: "message", text: "Your name on {$url} is {user.name} now." },
      },
    },
    answers: answer<Me>(),
    handler: ({ ctx, me, body }) => {
      if (body.name !== undefined) ctx.users.setName(me.user.id, body.name);
      const u = ctx.users.byId(me.user.id)!;
      return { user: { id: u.id, email: u.email, name: u.name, isAdmin: u.is_admin === 1 }, credential: me.credential };
    },
  }),

  // --- people ---

  operation({
    method: "GET",
    path: "/people",
    summary:
      "Everyone with an account here and the workspaces you share with each; a server admin sees every account, with its status, its last activity and all its workspaces",
    access: "user",
    cli: {
      command: {
        name: "people",
        summary: "Everyone with an account here, and the workspaces you share",
        group: "People",
        output: {
          kind: "table",
          rows: "people",
          columns: [
            { header: "EMAIL", value: "{email}" },
            { header: "NAME", value: "{name|dash}" },
            { header: "ADMIN", value: "{isAdmin|map:true=yes}" },
            { header: "WORKSPACES", value: "{workspaces|join:slug|dash}" },
          ],
          empty: "(nobody yet)",
        },
      },
    },
    answers: answer<PeopleResponse>(),
    handler: ({ ctx, me }) => ({ people: ctx.people.list(me) }),
  }),

  operation({
    method: "GET",
    path: "/people/{person}",
    summary:
      "One person, by email or id, and the workspaces you share; a server admin also sees their status, last activity, all their workspaces and where they are signed in",
    access: "user",
    cli: {
      command: {
        name: "people show",
        summary: "One person, and the workspaces you share",
        group: "People",
        args: [PERSON],
        output: {
          kind: "record",
          lines: [
            "{email}{name|if: · }{name}{isAdmin|if: · server admin}",
            "{status|if:account }{status}{lastActiveAt|if: · last active }{lastActiveAt|datetime}",
            "workspaces: {workspaces|join:slug|dash}",
            "{sessions.0.id|if:signed in on: }{sessions|join:label}",
          ],
        },
      },
    },
    answers: answer<PersonDetail>(),
    handler: ({ ctx, me, params }) => {
      const p = ctx.people.get(me, params.person);
      if (!p) throw notFound(`No one with the email or id "${params.person}" here.`, "`fontego people` lists everyone with an account here.");
      return p;
    },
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
    handler: ({ ctx, me }) => ({ users: ctx.people.summaries(me) }),
  }),

  operation({
    method: "PATCH",
    path: "/admin/users/{person}",
    summary:
      "Change someone's name or email. A new email is what they sign in with: links sent to the old one stop working, both addresses get a notice (or the new one a new invitation), and their sessions stay open",
    access: "serverAdmin",
    body: UpdateUserBody,
    cli: {
      command: {
        name: "admin users edit",
        summary: "Change someone's name or email (what they sign in with)",
        group: "Server admin",
        admin: true,
        args: [USER],
        flags: [
          { name: "name", type: "string", to: "body.name", value: "NAME", description: "Their name, as others see it" },
          { name: "email", type: "string", to: "body.email", value: "EMAIL", description: "The address they sign in with from now on" },
        ],
        output: {
          kind: "record",
          lines: [
            "Saved: {user.email}{user.name|if: · }{user.name}",
            "{emailChange.previous|if:It was }{emailChange.previous}{emailChange.previous|if:. Links sent there stopped working; their sessions and tokens stay open.}",
            "{emailChange.previousNotice.status|if:Mail to the old address: }{emailChange.previousNotice.status}{emailChange.previousNotice.reason|if: (}{emailChange.previousNotice.reason}{emailChange.previousNotice.reason|if:)}",
            "{emailChange.newAddress.kind|map:notice=Mail to the new address: ,invitation=New invitation to the new address: }{emailChange.newAddress.delivery.status}{emailChange.newAddress.delivery.reason|if: (}{emailChange.newAddress.delivery.reason}{emailChange.newAddress.delivery.reason|if:)}{emailChange.newAddress.expiresAt|if:, valid until }{emailChange.newAddress.expiresAt|datetime}{emailChange.newAddress.expiresAt|if: UTC}",
            "{emailChange.newAddress.delivery.link|if:Pass them this link yourself:}",
            "  {emailChange.newAddress.delivery.link}",
          ],
        },
      },
    },
    answers: answer<AccountEdit>(),
    handler: ({ ctx, me, params, body }) => ctx.accounts.edit(params.person, body, me),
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
    path: "/admin/users/{person}/invitation",
    summary: "Send a new invitation link to someone who hasn't set a password yet; the earlier one stops working",
    access: "serverAdmin",
    status: 201,
    cli: {
      command: {
        name: "admin users resend",
        summary: "Send a new invitation link; the earlier one stops working",
        group: "Server admin",
        admin: true,
        args: [USER],
        output: invitationOutput,
      },
    },
    handler: ({ ctx, me, params }) => ctx.accounts.resend(params.person, me),
  }),

  operation({
    method: "POST",
    path: "/admin/users/{person}/disable",
    summary: "Stop someone from signing in, and close their sessions, CLI logins and agent tokens at once",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin users disable",
        summary: "Stop someone from signing in; closes their sessions and tokens",
        group: "Server admin",
        admin: true,
        args: [USER],
        output: { kind: "message", text: "{email} can't sign in any more; their sessions and tokens are closed." },
      },
    },
    handler: ({ ctx, me, params }) => ctx.accounts.disable(params.person, me),
  }),

  operation({
    method: "POST",
    path: "/admin/users/{person}/enable",
    summary: "Let someone who was disabled sign in again",
    access: "serverAdmin",
    cli: {
      command: {
        name: "admin users enable",
        summary: "Let someone who was disabled sign in again",
        group: "Server admin",
        admin: true,
        args: [USER],
        output: { kind: "message", text: "{email} can sign in again{status|map:invited=; they still have to set a password,no-password=; they still have to set a password}." },
      },
    },
    handler: ({ ctx, params }) => ctx.accounts.enable(params.person),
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
    path: "/admin/users/{person}/tokens",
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
        args: [PERSON_ARG],
        flags: [
          { name: "label", type: "string", to: "body.label", value: "LABEL", description: "What it's for: a machine, an agent" },
          { name: "agent", type: "boolean", to: "body.kind", set: "agent", description: "A token for their agent, so the log tells them apart" },
        ],
        output: { kind: "message", text: "Token for {$EMAIL} ({kind}), shown once:\n  {token}" },
      },
    },
    handler: ({ ctx, params, body }) => {
      const user = ctx.users.find(params.person);
      if (!user) throw notFound(`No user ${params.person}.`, "Invite them first: `fontego admin users invite EMAIL`.");
      const kind = body.kind ?? "person";
      const t = ctx.tokens.create(user.id, body.label ?? "", kind);
      return { id: t.id, token: t.token, kind, note: "Shown once. Store it now." };
    },
  }),
];
