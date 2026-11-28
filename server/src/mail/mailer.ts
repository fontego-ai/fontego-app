// Sends mail through whatever SMTP the settings source says, or holds it in the outbox when it can't. Nothing that
// needs mail fails because there is none: an admin passes the link on by hand.

import type { Delivery, MailStatus } from "@fontego/core";
import type { Outbox } from "./outbox.ts";
import type { MailSettingsSource } from "./settings.ts";
import { smtpTransport, type MailTransport, type OutgoingMail, type TransportFactory } from "./transport.ts";

export interface Message extends OutgoingMail {
  /** What it is: invitation, password-reset, password-changed, email-changed, test */
  kind: string;
  /** The one-time link in it, if any: kept while the message is held */
  link?: string;
}

export class Mailer {
  private cached: { key: string; transport: MailTransport } | null = null;

  constructor(
    private readonly settings: MailSettingsSource,
    private readonly outbox: Outbox,
    private readonly makeTransport: TransportFactory = smtpTransport,
  ) {}

  status(): MailStatus {
    const s = this.settings.current();
    const problem = this.settings.problem();
    return { transport: s ? "smtp" : "none", host: s?.host ?? null, port: s?.port ?? null, from: s?.from ?? null, source: this.settings.source(), ...(problem ? { problem } : {}) };
  }

  /**
   * Sends a message. Without SMTP, or if sending fails, it is held in the outbox for an admin, unless `hold` is false
   * (a notice nobody needs to pass on), in which case it is dropped.
   */
  async send(message: Message, opts: { hold?: boolean } = {}): Promise<Delivery> {
    const settings = this.settings.current();
    if (!settings) return this.hold(message, this.settings.problem() ?? "no SMTP is configured", opts.hold);
    try {
      await this.transport(settings).send(message);
      this.outbox.record({ to: message.to, subject: message.subject, kind: message.kind, status: "sent" });
      return { status: "sent" };
    } catch (e) {
      const reason = `sending failed: ${(e as Error).message}`;
      console.error(`mail to ${message.to} (${message.kind}): ${reason}`);
      return this.hold(message, reason, opts.hold);
    }
  }

  private hold(message: Message, reason: string, hold = true): Delivery {
    if (!hold) return { status: "held", reason };
    this.outbox.record({ to: message.to, subject: message.subject, kind: message.kind, status: "held", link: message.link, reason });
    return { status: "held", reason, ...(message.link ? { link: message.link } : {}) };
  }

  /** One transport per set of settings: a change of settings gets a new one. */
  private transport(settings: NonNullable<ReturnType<MailSettingsSource["current"]>>): MailTransport {
    const key = JSON.stringify(settings);
    if (this.cached?.key !== key) {
      this.cached?.transport.close();
      this.cached = { key, transport: this.makeTransport(settings) };
    }
    return this.cached.transport;
  }
}
