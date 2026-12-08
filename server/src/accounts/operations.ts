// Who you are; the people, invitations and tokens a server admin manages; and the one-time links that set a password.

import {
  CreateUserBody,
  InviteBody,
  PasswordResetBody,
  PHOTO_LIMITS,
  PhotoQuery,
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
import type { Context } from "../context.ts";
import { ApiError, badRequest, notFound } from "../errors.ts";
import { answer, operation } from "../http/operation.ts";
import { scopedAs, type Principal } from "../identity.ts";
import { peopleChanged } from "../live/live.ts";
import { BROWSER_ONLY, openWebSession } from "../sessions/operations.ts";
import { photoFromBase64 } from "./images.ts";
import { photoUrl } from "./photos.ts";

/** Someone in a path: their email or, as the web app sends, their id (Users.find) */
export const PERSON_ARG = { name: "EMAIL", to: "path.person", description: "Their email (or their id)" } as const;

/** PERSON_ARG, picked from the rows of a list when left out (choices in @fontego/core) */
export const personFrom = (from: string, rows: string, label: string): CommandArg => ({ ...PERSON_ARG, choices: { from, rows, value: "{email}", label } });

/** Someone with an account here, picked from everyone you can see */
export const PERSON = personFrom("/people", "people", "{name}");

/** An account, picked from all of the server's: for server admins */
export const USER = personFrom("/admin/users", "users", "{name} · {status}");

/** Who you are, as GET and PATCH /me answer it: your account as it is now, with its photo */
function meOf(ctx: Context, me: Principal): Me {
  const u = ctx.users.byId(me.user.id)!;
  // isAdmin: whether this call acts as a server admin, as the principal says; with a token, never
  return { user: { id: u.id, email: u.email, name: u.name, isAdmin: me.user.isAdmin, photoUrl: photoUrl(u.id, u.photo) }, credential: me.credential };
}

/**
 * After an account people see changed (live/live.ts, peopleChanged): whoever shows people reads them again, and who is
 * here shows the account as it is now, not at the next sweep. The answer goes back as it was.
 */
async function toldPeople<T>(ctx: Context, answer: T | Promise<T>): Promise<T> {
  const r = await answer;
  peopleChanged(ctx);
  return r;
}

/**
 * Someone the caller doesn't see, whether the account exists or not: the same answer either way. The hint says what
 * the caller's list holds, which for a token or a connected app is only the people of its workspaces.
 */
function NO_ONE(ref: string, me: Principal) {
  const as = scopedAs(me);
  return notFound(
    `No one with the email or id "${ref}" here.`,
    as
      ? `This ${as === "app" ? "connected app" : "token"} sees only the people of the workspaces it reaches: \`fontego people\` lists them.`
      : "`fontego people` lists everyone with an account here.",
  );
}

/** What an admin sees after sending someone a link: sent by mail, or the link to pass on. */
export const invitationOutput: CommandOutput = {
  kind: "record",
  lines: [
    "Link for {user.email}, valid until {expiresAt|datetime}.",
    "{delivery.status|map:sent=Sent by mail.}",
    "Not sent ({delivery.reason}). Pass them this link yourself:",
    "  {delivery.link}",
  ],
};

export const accountOperations = [
  operation({
    method: "GET",
    path: "/me",
    summary: "Who you are, and with which session or token (a token's scope too); with a token, never a server admin",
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
            '{user.email}{user.isAdmin|if: (server admin)} on {$url} · {credential.kind}{credential.kind|if: }{credential.type} "{credential.label}" · ends {credential.expiresAt|datetime} ({credential.expiresAt|relative})',
            "this token reaches: {credential.scope.workspaces|join} · access: {credential.scope.access}",
            "name: {user.name|dash}",
            "photo: {user.photoUrl|if:yes|dash}",
          ],
        },
      },
    },
    answers: answer<Me>(),
    handler: ({ ctx, me }) => meOf(ctx, me),
  }),

  operation({
    method: "PATCH",
    path: "/me",
    summary:
      "Change your own name or photo, as others see them; a photo is the image file's bytes in base64 (PNG, JPEG or WebP; the server keeps the square in the middle, so a square is kept whole, without what the file carries inside), null removes it. Your email is changed by a server admin",
    access: "session",
    body: UpdateMeBody,
    // (a photo, in base64)
    carriesFiles: true,
    cli: {
      command: {
        name: "account set",
        summary: "Change your name or your photo, as others see them",
        group: "Account",
        flags: [
          { name: "name", type: "string", to: "body.name", value: "NAME", description: "Your name: not empty, at most 200 characters" },
          {
            name: "photo",
            type: "string",
            to: "body.photo",
            value: "FILE",
            file: { maxBytes: PHOTO_LIMITS.maxBytes },
            unset: "none",
            description: `A PNG, JPEG or WebP of at most ${PHOTO_LIMITS.maxBytes / 1024 / 1024} MB: the square in the middle is kept (crop it square first to keep another part), without where it was taken or anything else it carries; none removes yours`,
          },
        ],
        output: { kind: "record", lines: ["Saved your account on {$url}.", "name: {user.name|dash}", "photo: {user.photoUrl|if:yes|dash}"] },
      },
    },
    answers: answer<Me>(),
    handler: async ({ ctx, me, body }) => {
      // The photo is read first: if it is refused, nothing changes.
      const photo = typeof body.photo === "string" ? await photoFromBase64(body.photo) : body.photo;
      ctx.users.atomically(() => {
        if (body.name !== undefined) ctx.users.setName(me.user.id, body.name);
        if (photo === null) ctx.photos.remove(me.user.id);
        else if (photo) ctx.photos.set(me.user.id, photo);
      });
      peopleChanged(ctx);
      return meOf(ctx, me);
    },
  }),

  // --- people ---

  operation({
    method: "GET",
    path: "/people",
    summary:
      "Everyone with an account here and the workspaces you share with each; a token or a connected app, only the people of the workspaces it reaches (seenBy says so); a server admin sees every account, with its status, its last activity and all its workspaces",
    access: "user",
    cli: {
      command: {
        name: "people",
        summary: "Everyone with an account here, and the workspaces you share (a token: only the people of its workspaces)",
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
          footer: ["{seenBy|if:Only the people of the workspaces this }{seenBy}{seenBy|if: reaches, and you.}"],
          empty: "(nobody yet)",
        },
      },
    },
    mcp: {
      description:
        "Everyone with an account here and the workspaces you share with each; through a token or a connected app, only the people of the workspaces it reaches, and its person",
    },
    answers: answer<PeopleResponse>(),
    handler: ({ ctx, me }) => {
      const as = scopedAs(me);
      return { people: ctx.people.list(me), ...(as ? { seenBy: as } : {}) };
    },
  }),

  operation({
    method: "GET",
    path: "/people/{person}",
    summary:
      "One person, by email or id, and the workspaces you share; a token or a connected app finds only the people of the workspaces it reaches; a server admin also sees their status, last activity, all their workspaces and where they are signed in",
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
            "{email}{name|if: · }{name}{isAdmin|if: · server admin}{photoUrl|if: · has a photo}",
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
      if (!p) throw NO_ONE(params.person, me);
      return p;
    },
  }),

  operation({
    method: "GET",
    path: "/people/{person}/photo",
    summary:
      "Someone's photo, a WebP square, for whoever sees them (a disabled account's, only a server admin). With ?v= the version their photoUrl gives, it can be kept for good",
    access: "user",
    query: PhotoQuery,
    // Like presence: a page of people would otherwise log one row per face
    log: false,
    cli: {
      command: {
        name: "people photo",
        summary: "Someone's photo, to save it: fontego people photo EMAIL > photo.webp",
        group: "People",
        args: [PERSON],
        output: { kind: "raw", meta: { type: "content-type", version: "x-photo-version" } },
      },
    },
    mcp: { exempt: "an image for a person to see; people show says who someone is" },
    handler: ({ ctx, me, params, query, req }) => {
      const who = ctx.people.find(me, params.person);
      if (!who) throw NO_ONE(params.person, me);
      const photo = ctx.photos.get(who.id);
      if (!photo) throw notFound(`${who.name || who.email} has no photo.`, "Each person puts their own: in Your account, or with `fontego account set --photo FILE`.");
      const etag = `"${photo.version}"`;
      const headers = {
        "content-type": photo.type,
        etag,
        "x-photo-version": photo.version,
        // Its address changes with the photo: asked by the version of now, it never changes
        "cache-control": query.v === photo.version ? "private, max-age=31536000, immutable" : "private, no-cache",
      };
      const known = (req.headers.get("if-none-match") ?? "").split(",").map((t) => t.trim().replace(/^W\//, ""));
      if (known.includes(etag)) return new Response(null, { status: 304, headers });
      return new Response(photo.bytes, { headers });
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
        args: [{ name: "EMAIL", to: "body.email", description: "Your email" }],
        output: { kind: "message", text: "If {$EMAIL} has an account here, a link to set a new password is on its way. It works once, for one hour." },
      },
    },
    mcp: { exempt: "a link to set a password: proving who you are stays in the browser" },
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
      // An invitation accepted: the account is active now, and may have a name
      peopleChanged(ctx);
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
      "Change someone's name or email, or remove their photo (null; only its owner puts one). A new email is what they sign in with: links sent to the old one stop working, both addresses get a notice (or the new one a new invitation), and their sessions stay open",
    access: "serverAdmin",
    body: UpdateUserBody,
    cli: {
      command: {
        name: "admin users edit",
        summary: "Change someone's name or email (what they sign in with), or remove their photo",
        group: "Server admin",
        admin: true,
        args: [USER],
        flags: [
          { name: "name", type: "string", to: "body.name", value: "NAME", description: "Their name, as others see it" },
          { name: "email", type: "string", to: "body.email", value: "EMAIL", description: "The address they sign in with from now on" },
          // NONE, not none, as its usage: CLIs from before `unset` take only capitals there, and keep the whole command
          { name: "photo", type: "string", to: "body.photo", value: "NONE", unset: "none", description: "none removes their photo; only they can put one" },
        ],
        output: {
          kind: "record",
          lines: [
            "Saved: {user.email}{user.name|if: · }{user.name}",
            "{$photo|map:none=Their photo is removed; only they can put one again.,NONE=Their photo is removed; only they can put one again.}",
            "{emailChange.previous|if:It was }{emailChange.previous}{emailChange.previous|if:. Links sent there stopped working; their sessions and tokens stay open.}",
            "{emailChange.previousNotice.status|if:Mail to the old address: }{emailChange.previousNotice.status}{emailChange.previousNotice.reason|if: (}{emailChange.previousNotice.reason}{emailChange.previousNotice.reason|if:)}",
            "{emailChange.newAddress.kind|map:notice=Mail to the new address: ,invitation=New invitation to the new address: }{emailChange.newAddress.delivery.status}{emailChange.newAddress.delivery.reason|if: (}{emailChange.newAddress.delivery.reason}{emailChange.newAddress.delivery.reason|if:)}{emailChange.newAddress.expiresAt|if:, valid until }{emailChange.newAddress.expiresAt|datetime}",
            "{emailChange.newAddress.delivery.link|if:Pass them this link yourself:}",
            "  {emailChange.newAddress.delivery.link}",
          ],
        },
      },
    },
    answers: answer<AccountEdit>(),
    handler: async ({ ctx, me, params, body }) => {
      const edited = await ctx.accounts.edit(params.person, body, me);
      peopleChanged(ctx);
      return edited;
    },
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
        args: [{ name: "EMAIL", to: "body.email", description: "Their email" }],
        flags: [
          { name: "name", type: "string", to: "body.name", value: "NAME", description: "Their name, as others will see it" },
          { name: "admin", type: "boolean", to: "body.admin", description: "Make them a server admin" },
        ],
        output: invitationOutput,
      },
    },
    handler: ({ ctx, me, body }) => toldPeople(ctx, ctx.accounts.invite(body.email, { name: body.name, admin: body.admin }, me)),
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
    // A POST, yet it locks someone out
    mcp: { destructive: true },
    handler: ({ ctx, me, params }) => toldPeople(ctx, ctx.accounts.disable(params.person, me)),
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
    handler: ({ ctx, params }) => toldPeople(ctx, ctx.accounts.enable(params.person)),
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
        args: [{ name: "EMAIL", to: "body.email", description: "Their email" }],
        flags: [
          { name: "name", type: "string", to: "body.name", value: "NAME", description: "Their name, as others will see it" },
          { name: "admin", type: "boolean", to: "body.isAdmin", description: "Make them a server admin" },
        ],
        output: { kind: "message", text: "User {email} created{isAdmin|if: (server admin)}." },
      },
    },
    handler: ({ ctx, body }) => {
      if (ctx.users.byEmail(body.email)) throw new ApiError(409, "exists", `User ${body.email} already exists.`);
      let created;
      try {
        created = ctx.users.create(body.email, body.name ?? "", body.isAdmin === true);
      } catch (e) {
        throw badRequest("invalid_email", (e as Error).message);
      }
      peopleChanged(ctx);
      return ctx.accounts.summary(created);
    },
  }),

];
