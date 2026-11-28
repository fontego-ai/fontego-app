// The life of an account: invited by a server admin, a password set through a one-time link, signing in, a new
// password when it's forgotten, disabled and enabled. Only server admins invite (docs: closed registration).
//
// Nothing here says whether an email address has an account: signing in fails the same way, and asking for a new
// password gets the same answer, whether it exists or not.

import type { AccountStatus, InvitationResult, LinkInfo, UserSummary } from "@fontego/core";
import type { Config } from "../config.ts";
import type { Settings } from "../settings/settings.ts";
import { ApiError, notFound } from "../errors.ts";
import type { Principal } from "../identity.ts";
import type { Mailer } from "../mail/mailer.ts";
import { invitationMail, passwordChangedMail, resetMail } from "../mail/messages.ts";
import { addressKey } from "../http/client-ip.ts";
import { AttemptLimiter } from "./limiter.ts";
import { linkUrl, type Links } from "./links.ts";
import { hashPassword, verifyNothing, verifyPassword } from "./passwords.ts";
import type { Sessions } from "../sessions/sessions.ts";
import type { Tokens } from "./tokens.ts";
import type { UserRow, Users } from "./users.ts";

const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

export class Accounts {
  /** Failed sign-ins: 10 per address and 50 per IP every 15 minutes */
  private readonly byEmail = new AttemptLimiter(10, 15 * 60_000);
  private readonly byIp = new AttemptLimiter(50, 15 * 60_000);
  /** Requests for a new password: 3 per address an hour, so nobody can flood someone's inbox */
  private readonly resets = new AttemptLimiter(3, 60 * 60_000);

  constructor(
    private readonly config: Config,
    private readonly settings: Settings,
    private readonly users: Users,
    private readonly tokens: Tokens,
    private readonly sessions: Sessions,
    private readonly links: Links,
    private readonly mailer: Mailer,
  ) {}

  status(u: UserRow): AccountStatus {
    if (u.disabled) return "disabled";
    if (u.password_hash) return "active";
    return this.links.pending(u.id) ? "invited" : "no-password";
  }

  summary(u: UserRow, lastActiveAt?: string | null): UserSummary {
    return {
      id: u.id,
      email: u.email,
      name: u.name,
      isAdmin: u.is_admin === 1,
      disabled: u.disabled === 1,
      status: this.status(u),
      ...(lastActiveAt !== undefined ? { lastActiveAt } : {}),
    };
  }

  /** Everyone, with when each last used the API. */
  list(lastActive: Map<number, string> = new Map()): UserSummary[] {
    return this.users.list().map((u) => this.summary(u, lastActive.get(u.id) ?? null));
  }

  private user(email: string): UserRow {
    const u = this.users.byEmail(email);
    if (!u) throw notFound(`No user ${email}.`, "List them with `fontego admin users`.");
    return u;
  }

  // --- invitations ---

  /** Creates the account if it doesn't exist, and sends a link to set its password. */
  async invite(email: string, opts: { name?: string; admin?: boolean }, by: Principal): Promise<InvitationResult> {
    let u = this.users.byEmail(email);
    if (u?.disabled) throw new ApiError(409, "disabled", `${email} is disabled.`, `Enable it first: fontego admin users enable ${email}`);
    if (u?.password_hash) throw new ApiError(409, "exists", `${email} already has an account.`, "If they forgot the password, they can ask for a new one when signing in.");
    if (!u) u = this.users.create(email, opts.name ?? "", opts.admin === true);
    else if (opts.name && !u.name) this.users.setName(u.id, opts.name);
    return this.sendInvitation(u, by);
  }

  /** A new invitation link for someone who hasn't set a password yet; the earlier one stops working. */
  async resend(email: string, by: Principal): Promise<InvitationResult> {
    const u = this.user(email);
    if (u.disabled) throw new ApiError(409, "disabled", `${email} is disabled.`, `Enable it first: fontego admin users enable ${email}`);
    if (u.password_hash) throw new ApiError(409, "exists", `${email} already set a password.`, "If they forgot it, they can ask for a new one when signing in.");
    return this.sendInvitation(u, by);
  }

  private async sendInvitation(u: UserRow, by: Principal): Promise<InvitationResult> {
    const { token, expiresAt } = this.links.create(u.id, "invite", by.user.id);
    const link = linkUrl(this.config.publicUrl, token);
    const inviter = by.user.name || by.user.email;
    const delivery = await this.mailer.send(invitationMail({ instance: this.settings.displayName(), url: this.config.publicUrl, to: u.email, link, inviter, expiresAt }));
    return { user: this.summary(this.users.byId(u.id)!), expiresAt, delivery };
  }

  /** For fontego-server: a link to set up an account, or to reset its password if it has one. Printed, not mailed. */
  manualLink(email: string): { purpose: "setup" | "reset"; link: string; expiresAt: string } {
    const u = this.user(email);
    if (u.disabled) throw new ApiError(409, "disabled", `${email} is disabled.`);
    const purpose = u.password_hash ? "reset" : "setup";
    const { token, expiresAt } = this.links.create(u.id, purpose);
    return { purpose, link: linkUrl(this.config.publicUrl, token), expiresAt };
  }

  // --- one-time links ---

  linkInfo(token: string): LinkInfo {
    const row = this.links.find(token);
    const u = row ? this.users.byId(row.user_id) : null;
    if (!row || !u || u.disabled) throw invalidLink();
    return { purpose: row.purpose, email: u.email, name: u.name, expiresAt: row.expires_at, instance: this.settings.displayName() };
  }

  /** Sets the password a link was for, and spends the link. Returns who it was. */
  async useLink(token: string, password: string, name?: string): Promise<number> {
    const row = this.links.find(token);
    const u = row ? this.users.byId(row.user_id) : null;
    if (!row || !u || u.disabled) throw invalidLink();
    const hash = await hashPassword(password);
    if (!this.links.spend(row.id)) throw invalidLink();
    this.users.setPassword(u.id, hash);
    if (name?.trim()) this.users.setName(u.id, name.trim());
    this.links.revokeAll(u.id);
    if (row.purpose === "reset") {
      this.sessions.revokeAll(u.id, "the password was changed");
      void this.mailer.send(passwordChangedMail({ instance: this.settings.displayName(), to: u.email }), { hold: false });
    }
    return u.id;
  }

  // --- signing in and forgotten passwords ---

  /** Checks an email and password. Too many failures make that address, or that IP, wait. */
  async signIn(email: string, password: string, ip: string | null): Promise<number> {
    const keys = [`email:${email.trim().toLowerCase()}`, ...(ip ? [`ip:${addressKey(ip)}`] : [])];
    const wait = Math.max(this.byEmail.wait(keys[0]!), ip ? this.byIp.wait(keys[1]!) : 0);
    if (wait > 0) {
      throw new ApiError(429, "too_many_attempts", `Too many failed attempts. Try again in ${minutes(wait)} minute(s).`, "Forgot the password? Ask for a new one.");
    }
    const u = this.users.byEmail(email);
    let ok = false;
    if (u?.password_hash && !u.disabled) ok = await verifyPassword(password, u.password_hash);
    else await verifyNothing(password);
    if (!ok || !u) {
      this.byEmail.fail(keys[0]!);
      if (ip) this.byIp.fail(keys[1]!);
      throw new ApiError(401, "wrong_password", "Wrong email or password.", "Forgot it? Ask for a new one from the sign-in page, or with `fontego password-reset EMAIL`.");
    }
    this.byEmail.clear(keys[0]!);
    return u.id;
  }

  /** Mails a link to set a new password, if the address has an account that can sign in. Says nothing either way. */
  async requestReset(email: string): Promise<void> {
    const key = email.trim().toLowerCase();
    if (this.resets.wait(key) > 0) return;
    this.resets.fail(key);
    const u = this.users.byEmail(email);
    if (!u || u.disabled) return;
    const { token, expiresAt } = this.links.create(u.id, "reset");
    await this.mailer.send(resetMail({ instance: this.settings.displayName(), to: u.email, link: linkUrl(this.config.publicUrl, token), expiresAt }));
  }

  // --- disabling ---

  /** Stops someone from signing in, and closes their sessions, CLI logins and agent tokens at once. */
  disable(email: string, by: Principal): UserSummary {
    const u = this.user(email);
    if (u.id === by.user.id) throw new ApiError(409, "self", "You can't disable your own account.", "Ask another server admin.");
    if (u.is_admin && !u.disabled && this.users.countActiveAdmins() <= 1) {
      throw new ApiError(409, "last_admin", `${email} is the only server admin left.`, "Make someone else a server admin first.");
    }
    this.users.setDisabled(u.id, true);
    this.sessions.revokeAll(u.id, "the account was disabled");
    this.tokens.revokeAll(u.id);
    this.links.revokeAll(u.id);
    return this.summary(this.users.byId(u.id)!);
  }

  /** Mails someone a link to set a new password, or holds it for the admin to pass on. */
  async sendReset(email: string, by: Principal): Promise<InvitationResult> {
    const u = this.user(email);
    if (u.disabled) throw new ApiError(409, "disabled", `${email} is disabled.`, `Enable it first: fontego admin users enable ${email}`);
    const { token, expiresAt } = this.links.create(u.id, "reset", by.user.id);
    const delivery = await this.mailer.send(resetMail({ instance: this.settings.displayName(), to: u.email, link: linkUrl(this.config.publicUrl, token), expiresAt }));
    return { user: this.summary(this.users.byId(u.id)!), expiresAt, delivery };
  }

  /** Makes someone a server admin, or not. The server always keeps one who can sign in. */
  setAdmin(email: string, admin: boolean): UserSummary {
    const u = this.user(email);
    if (!admin && u.is_admin && !u.disabled && this.users.countActiveAdmins() <= 1) {
      throw new ApiError(409, "last_admin", `${email} is the only server admin left.`, "Make someone else a server admin first.");
    }
    this.users.setAdmin(u.id, admin);
    return this.summary(this.users.byId(u.id)!);
  }

  /** Deletes an account at once: its sessions, tokens and memberships too. What it wrote stays in the history. */
  remove(email: string, by: Principal): { removed: string } {
    const u = this.user(email);
    if (u.id === by.user.id) throw new ApiError(409, "self", "You can't remove your own account.", "Ask another server admin.");
    if (u.is_admin && !u.disabled && this.users.countActiveAdmins() <= 1) {
      throw new ApiError(409, "last_admin", `${email} is the only server admin left.`, "Make someone else a server admin first.");
    }
    this.sessions.revokeAll(u.id, "the account was removed");
    this.users.remove(u.id);
    return { removed: u.email };
  }

  enable(email: string): UserSummary {
    const u = this.user(email);
    this.users.setDisabled(u.id, false);
    return this.summary(this.users.byId(u.id)!);
  }
}

const invalidLink = () =>
  new ApiError(404, "invalid_link", "This link doesn't work any more: it was already used, it expired, or a newer one replaced it.", "Ask for a new one: an admin can resend an invitation, and anyone can ask for a new password from the sign-in page.");
