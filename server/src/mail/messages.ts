// What the server writes. Plain text, signed with the server's visible name and no one else's brand.

import type { Message } from "./mailer.ts";

const when = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/** `url`: the instance's public address, for signing in from the CLI. */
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
      "To work from your computer, or with your AI agent, install the fontego command and sign in:",
      "",
      "  npm i -g fontego",
      `  fontego login ${o.url.replace(/\/+$/, "")}`,
      "  fontego setup     (teaches the AI agents on your computer to use it)",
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

export function testMail(o: { instance: string; to: string }): Message {
  return {
    kind: "test",
    to: o.to,
    subject: `Test message from ${o.instance}`,
    text: `Mail from ${o.instance} works.\n\n— ${o.instance}\n`,
  };
}
