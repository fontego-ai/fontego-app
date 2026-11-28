// What the mailer reads on every message, so settings changed while the server runs apply to the next one. The
// instance's settings (settings/settings.ts) provide it: from the server's config, or from what an admin set.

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
  /** The settings now, or null when there is no SMTP */
  current(): SmtpSettings | null;
  /** Why there is no SMTP although part of it is set (a server without a sender), or null */
  problem(): string | null;
  /** Where the settings come from, for admins: "the environment and the admin settings" */
  source(): string;
}
