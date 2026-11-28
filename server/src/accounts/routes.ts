// Who you are, and the people and tokens a server admin manages.

import { CreateTokenBody, CreateUserBody } from "@fontego/core";
import { ApiError, badRequest, notFound } from "../errors.ts";
import { route } from "../http/route.ts";
import type { UserRow } from "./users.ts";

const summary = (u: UserRow) => ({ id: u.id, email: u.email, name: u.name, isAdmin: u.is_admin === 1 });

export const accountRoutes = [
  route({
    method: "GET",
    path: "/me",
    summary: "Who you are, and with which token",
    access: "user",
    cli: {
      command: {
        name: "whoami",
        summary: "Who you are on this Fontego, and with which token",
        group: "Account",
        output: { kind: "message", text: '{user.email}{user.isAdmin|if: (server admin)} on {$url} · token "{token.label}" ({token.kind})' },
      },
    },
    handler: ({ me }) => ({ user: me.user, token: me.token }),
  }),

  route({
    method: "GET",
    path: "/users",
    summary: "Everyone with an account on this server",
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
            { header: "ADMIN", value: "{isAdmin|map:true=yes}" },
            { header: "DISABLED", value: "{disabled|map:true=yes}" },
            { header: "NAME", value: "{name}" },
          ],
          empty: "(no users)",
        },
      },
    },
    handler: ({ ctx }) => ({ users: ctx.users.list().map((u) => ({ ...summary(u), disabled: u.disabled === 1 })) }),
  }),

  route({
    method: "POST",
    path: "/users",
    summary: "Create an account",
    access: "serverAdmin",
    body: CreateUserBody,
    status: 201,
    cli: {
      command: {
        name: "admin users add",
        summary: "Create an account",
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
        return summary(ctx.users.create(body.email, body.name ?? "", body.isAdmin === true));
      } catch (e) {
        throw badRequest("invalid_email", (e as Error).message);
      }
    },
  }),

  route({
    method: "POST",
    path: "/users/{email}/tokens",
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
        args: [{ name: "EMAIL", to: "path.email" }],
        flags: [
          { name: "label", type: "string", to: "body.label", value: "LABEL", description: "What it's for: a machine, an agent" },
          { name: "agent", type: "boolean", to: "body.kind", set: "agent", description: "A token for their agent, so the log tells them apart" },
        ],
        output: { kind: "message", text: "Token for {$EMAIL} ({kind}), shown once:\n  {token}" },
      },
    },
    handler: ({ ctx, params, body }) => {
      const user = ctx.users.byEmail(params.email);
      if (!user) throw notFound(`No user ${params.email}.`, "Create it first: `fontego admin users add EMAIL`.");
      const kind = body.kind ?? "person";
      const t = ctx.tokens.create(user.id, body.label ?? "", kind);
      return { id: t.id, token: t.token, kind, note: "Shown once. Store it now." };
    },
  }),
];
