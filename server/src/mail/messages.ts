// What the server writes. Plain text, signed with the server's visible name and no one else's brand.

import type { TokenScope } from "@fontego/core";
import { mcpResource } from "../mcp/resource.ts";
import type { Message } from "./mailer.ts";

const when = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/**
 * `url`: the instance's public address. The invitation says both ways to work with it, always (2026-11-29): from a
 * computer, with the CLI (and the agents there), and from an app that takes connectors (claude.ai, Claude Desktop),
 * with this instance's MCP address. Whoever only uses an app needs nothing else.
 */
export function invitationMail(o: { instance: string; url: string; to: string; link: string; inviter: string; expiresAt: string }): Message {
  return {
    kind: "invitation",
    to: o.to,
    link: o.link,
    subject: `You're invited to ${o.instance}`,
    text: [
      `${o.inviter} invited you to ${o.instance}.`,
      "",
      `Choose your password here. The link works once, until ${when(o.expiresAt)}:`,
      o.link,
      "",
      "Then work with it in either of two ways, or both:",
      "",
      "From your computer, or with your AI agent there: install the fontego command and sign in.",
      "",
      "  npm i -g fontego",
      `  fontego login ${o.url.replace(/\/+$/, "")}`,
      "  fontego setup     (teaches the AI agents on your computer to use it)",
      "",
      "  Without npm, on Linux or macOS: curl -fsSL https://fontego.ai/install.sh | sh",
      "",
      "From claude.ai, Claude Desktop or another app: add a custom connector with this address (in claude.ai,",
      `Plugins › Add › Add custom connector). It takes you to ${o.instance} to sign in and choose which workspaces it reaches.`,
      "",
      `  ${mcpResource({ publicUrl: o.url })}`,
      "",
      "If you weren't expecting this, you can ignore it.",
      "",
      `— ${o.instance}`,
    ].join("\n"),
  };
}

/**
 * To the first admin, when the server's first run made them one and the server has mail: the same link it printed.
 * `atStart`: made by the server when it started, which makes a new one at every start until they choose a password.
 */
export function firstAdminMail(o: { instance: string; url: string; to: string; link: string; expiresAt: string; atStart: boolean }): Message {
  const url = o.url.replace(/\/+$/, "");
  return {
    kind: "first-admin",
    to: o.to,
    link: o.link,
    subject: `Your ${o.instance} is ready: choose your password`,
    text: [
      `You are the admin of ${o.instance}, at ${url}.`,
      "",
      `Choose your password here. The link works once, until ${when(o.expiresAt)}:`,
      o.link,
      "",
      o.atStart
        ? "Each time the server starts before you choose it, it makes a new link, prints it in its log and sends it again: only the newest one works."
        : "The server printed the same link where it was set up. Only the newest link works.",
      "",
      "Then work with it from your computer (npm i -g fontego, then fontego login " + url + "), or from claude.ai,",
      `Claude Desktop or another app, with a custom connector at ${mcpResource({ publicUrl: o.url })}.`,
      "",
      "If you weren't expecting this, you can ignore it.",
      "",
      `— ${o.instance}`,
    ].join("\n"),
  };
}

export function resetMail(o: { instance: string; to: string; link: string; expiresAt: string }): Message {
  return {
    kind: "password-reset",
    to: o.to,
    link: o.link,
    subject: `Set a new password for ${o.instance}`,
    text: [
      `Someone asked to set a new password for your account on ${o.instance}. If it was you, use this link. It works`,
      `once, until ${when(o.expiresAt)}:`,
      o.link,
      "",
      "If it wasn't you, ignore this message: your password stays as it is.",
      "",
      `— ${o.instance}`,
    ].join("\n"),
  };
}

export function passwordChangedMail(o: { instance: string; to: string }): Message {
  return {
    kind: "password-changed",
    to: o.to,
    subject: `Your ${o.instance} password was changed`,
    text: [
      `The password of your account on ${o.instance} was just changed, and every browser and CLI signed in with it was`,
      "signed out.",
      "",
      `If it wasn't you, tell an admin of ${o.instance} right away.`,
      "",
      `— ${o.instance}`,
    ].join("\n"),
  };
}

/**
 * To the address an account used before a server admin changed it. It doesn't say the new one: the old address may be
 * a mistake, someone else's.
 */
export function addressMovedMail(o: { instance: string; to: string }): Message {
  return {
    kind: "email-changed",
    to: o.to,
    subject: `Your ${o.instance} account uses another address now`,
    text: [
      `A server admin of ${o.instance} changed the email of the account that used this address: it signs in with another`,
      "one now. Links sent here before, such as an invitation or a new password, no longer work.",
      "",
      `If you weren't expecting this, tell an admin of ${o.instance}.`,
      "",
      `— ${o.instance}`,
    ].join("\n"),
  };
}

/**
 * To the new address of an account: from now on it signs in with it. An account without a password yet (its
 * invitation ran out, or it only has tokens) is told how to get one instead.
 */
export function addressNowMail(o: { instance: string; to: string; hasPassword: boolean }): Message {
  return {
    kind: "email-changed",
    to: o.to,
    subject: `You sign in to ${o.instance} with this address now`,
    text: [
      `A server admin of ${o.instance} changed the email of your account to this address: from now on you sign in with`,
      o.hasPassword
        ? "it. Your password stays the same, and so do the browsers and computers where you are signed in."
        : `it. Your account has no password yet: a server admin of ${o.instance} can send you an invitation to set one.`,
      "",
      `If you weren't expecting this, tell an admin of ${o.instance}.`,
      "",
      `— ${o.instance}`,
    ].join("\n"),
  };
}

/** What a token may do, in words: "only reads in all your workspaces", "reads and writes in web, docs". */
const scopeWords = (scope: TokenScope) =>
  `${scope.access === "write" ? "reads and writes" : "only reads"} in ${scope.workspaces === "all" ? "all your workspaces" : scope.workspaces.join(", ")}`;

const accountPage = (url: string) => `${url.replace(/\/+$/, "")}/#/account`;

/**
 * A week before a token ends, to its person: what uses it (a CI job, a script) runs where nobody looks, and would
 * otherwise only show its end by failing.
 */
export function tokenEndingMail(o: { instance: string; url: string; to: string; name: string; scope: TokenScope; expiresAt: string }): Message {
  const which = o.scope.workspaces === "all" ? "--all" : `--workspaces ${o.scope.workspaces.join(",")}`;
  return {
    kind: "token-ending",
    to: o.to,
    subject: `Your token "${o.name}" on ${o.instance} ends on ${o.expiresAt.slice(0, 10)}`,
    text: [
      `Your token "${o.name}" on ${o.instance} stops working on ${when(o.expiresAt)}. It ${scopeWords(o.scope)}, and whatever`,
      "uses it (a CI job, a script) will fail from then on.",
      "",
      "To keep it going, make another and put it where this one is: in Your account,",
      accountPage(o.url),
      "",
      "or from a computer where you are signed in:",
      "",
      `  fontego account tokens create "${o.name}" ${which}${o.scope.access === "write" ? " --write" : ""} --days 90`,
      "",
      "Then revoke this one there.",
      "",
      `— ${o.instance}`,
    ].join("\n"),
  };
}

/**
 * To someone a server admin made a token for: whoever holds it works as them in those workspaces, without their
 * password, so they should know.
 */
export function tokenMadeForYouMail(o: { instance: string; url: string; to: string; admin: string; id: number; name: string; scope: TokenScope; expiresAt: string }): Message {
  return {
    kind: "token-made",
    to: o.to,
    subject: `A server admin made a token for you on ${o.instance}`,
    text: [
      `${o.admin}, a server admin of ${o.instance}, made a token for your account: "${o.name}". It ${scopeWords(o.scope)}`,
      `until ${when(o.expiresAt)}, and whoever holds it works as you there.`,
      "",
      `If you didn't ask for it, revoke it in Your account (${accountPage(o.url)}), or with`,
      `fontego account tokens revoke ${o.id}, and tell an admin of ${o.instance}.`,
      "",
      `— ${o.instance}`,
    ].join("\n"),
  };
}

export function testMail(o: { instance: string; to: string }): Message {
  return {
    kind: "test",
    to: o.to,
    subject: `Test message from ${o.instance}`,
    text: `Mail from ${o.instance} works.\n\n— ${o.instance}\n`,
  };
}
