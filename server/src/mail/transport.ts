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

export const smtpTransport: TransportFactory = (s) => {
  const t = createTransport({
    host: s.host,
    port: s.port,
    secure: s.secure,
    auth: s.user ? { user: s.user, pass: s.password ?? "" } : undefined,
    // An admin waits for the answer when inviting someone: fail in seconds, not minutes.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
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
