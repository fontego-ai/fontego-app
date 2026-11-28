// Where the server reads its SMTP settings from. The mailer asks on every message, so a source can change them while
// the server runs. Today there is one: the config (the [smtp] table of the config file, or FONTEGO_SMTP_* variables).
// Settings that an admin edits from the web or the CLI would be one more implementation of MailSettingsSource.

export interface SmtpSettings {
  host: string;
  port: number;
  /** TLS from the start (port 465); otherwise STARTTLS when the server offers it */
  secure: boolean;
  user?: string;
  password?: string;
  /** The sender: an address, or "Name <address>" */
  from: string;
}

export interface MailSettingsSource {
  /** Where the settings come from, shown to admins: "config" */
  readonly kind: string;
  /** The settings now, or null when there is no SMTP */
  current(): SmtpSettings | null;
}

export class ConfigMailSettings implements MailSettingsSource {
  readonly kind = "config";

  constructor(private readonly smtp: SmtpSettings | null) {}

  current(): SmtpSettings | null {
    return this.smtp;
  }
}
