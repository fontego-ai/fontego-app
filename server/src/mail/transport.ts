// Sending one message. SMTP goes through Nodemailer; tests bring their own transport.

import { createTransport } from "nodemailer";
import type { SmtpSettings } from "./settings.ts";

export interface OutgoingMail {
  to: string;
  subject: string;
  text: string;
}

export interface MailTransport {
  send(mail: OutgoingMail): Promise<void>;
  /** Connects and signs in without sending anything (fontego-server doctor); a test transport may have none */
  verify?(): Promise<void>;
  close(): void;
}

export type TransportFactory = (settings: SmtpSettings) => MailTransport;

/** This machine: a relay on it may well have no TLS, and nothing on the way can read what goes to it */
const onThisMachine = (host: string) => /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/i.test(host);

/** What Nodemailer gets for these settings */
export const transportOptions = (s: SmtpSettings) => ({
  host: s.host,
  port: s.port,
  secure: s.secure,
  auth: s.user ? { user: s.user, pass: s.password ?? "" } : undefined,
  // A password never goes in clear: without TLS from the start, STARTTLS or nothing, so a server (or someone on the
  // way) that doesn't offer it doesn't get the password (2026-11-28)
  requireTLS: !s.secure && !!s.user && !onThisMachine(s.host),
  // An admin waits for the answer when inviting someone: fail in seconds, not minutes.
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 20_000,
});

export const smtpTransport: TransportFactory = (s) => {
  const t = createTransport(transportOptions(s));
  return {
    async send(m) {
      await t.sendMail({ from: s.from, to: m.to, subject: m.subject, text: m.text });
    },
    async verify() {
      await t.verify();
    },
    close() {
      t.close();
    },
  };
};
