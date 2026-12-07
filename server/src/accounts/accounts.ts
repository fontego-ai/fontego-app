// The life of an account: invited by a server admin, a password set through a one-time link, signing in, a new
// password when it's forgotten, disabled and enabled. Only server admins invite (docs: closed registration).
//
// Nothing here says whether an email address has an account: signing in fails the same way, and asking for a new
// password gets the same answer, whether it exists or not.

import type { AccountEdit, AccountStatus, EmailChange, InvitationResult, LinkInfo, UserSummary } from "@fontego/core";
import type { Config } from "../config.ts";
import type { Settings } from "../settings/settings.ts";
import { ApiError, notFound } from "../errors.ts";
import type { Principal } from "../identity.ts";
import type { Mailer } from "../mail/mailer.ts";
import { addressMovedMail, addressNowMail, invitationMail, passwordChangedMail, resetMail } from "../mail/messages.ts";
import { addressKey } from "../http/client-ip.ts";
import { AttemptLimiter } from "./limiter.ts";
import { linkUrl, type Links } from "./links.ts";
import { hashPassword, verifyNothing, verifyPassword } from "./passwords.ts";
import { photoUrl, type Photos } from "./photos.ts";
import type { Apps } from "../oauth/apps.ts";
import type { Codes } from "../oauth/codes.ts";
import type { LoginCodes } from "../sessions/login-codes.ts";
import type { Sessions } from "../sessions/sessions.ts";
import type { Tokens } from "./tokens.ts";
import { EmailTaken, type UserRow, type Users } from "./users.ts";

const minutes = (ms: number) => Math.max(1, Math.ceil(ms / 60_000));

/**
 * What an account is now: the one rule, for one account and for whole lists. `invited` says whether an invitation
 * (or the first admin's setup link) is still waiting: for one account it is asked only when it matters; a list gets
 * it from the same SQL condition (invitationWaiting in links.ts) for everyone at once.
 */
export function accountStatus(a: { disabled: boolean; hasPassword: boolean; invited: boolean | (() => boolean) }): AccountStatus {
  if (a.disabled) return "disabled";
  if (a.hasPassword) return "active";
  return (typeof a.invited === "function" ? a.invited() : a.invited) ? "invited" : "no-password";
}

/** An account as server admins see it, from its row and its status. */
/** An account as server admins see it: they see every photo, a disabled account's too. */
export function userSummary(u: Pick<UserRow, "id" | "email" | "name" | "is_admin" | "disabled" | "last_active_at" | "photo">, status: AccountStatus): UserSummary {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    isAdmin: u.is_admin === 1,
    disabled: u.disabled === 1,
    status,
    lastActiveAt: u.last_active_at,
    photoUrl: photoUrl(u.id, u.photo),
  };
}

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
    private readonly photos: Photos,
    private readonly apps: Apps,
    private readonly codes: Codes,
    private readonly loginCodes: LoginCodes,
  ) {}

  status(u: UserRow): AccountStatus {
    return accountStatus({ disabled: u.disabled === 1, hasPassword: !!u.password_hash, invited: () => this.links.pending(u.id) });
  }

  summary(u: UserRow): UserSummary {
    return userSummary(u, this.status(u));
  }

  /** Someone named by their id or email; 404 if nobody here is. */
  private user(ref: string): UserRow {
    const u = this.users.find(ref);
    if (!u) throw notFound(`No user ${ref}.`, "List them with `fontego admin users`.");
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

  /**
   * For fontego-server: a link to set up an account, or to reset its password if it has one, to print. `seconds`
   * makes it last less than its kind does (the first run at start prints it in the server's log).
   */
  manualLink(email: string, seconds?: number): { purpose: "setup" | "reset"; link: string; expiresAt: string } {
    const u = this.user(email);
    if (u.disabled) throw new ApiError(409, "disabled", `${email} is disabled.`);
    const purpose = u.password_hash ? "reset" : "setup";
    const { token, expiresAt } = this.links.create(u.id, purpose, undefined, seconds);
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
    // Someone invited who hasn't set a password yet keeps their invitation: anyone may ask for a reset, and a new link
    // replaces every earlier one, so asking would have cancelled it (2026-11-28)
    if (!u.password_hash && this.links.pending(u.id)) return;
    const { token, expiresAt } = this.links.create(u.id, "reset");
    await this.mailer.send(resetMail({ instance: this.settings.displayName(), to: u.email, link: linkUrl(this.config.publicUrl, token), expiresAt }));
  }

  // --- disabling ---

  /**
   * Stops someone from signing in, and closes their sessions, CLI logins, tokens, connected apps, and codes and
   * fontego open links not used yet, at once.
   */
  disable(email: string, by: Principal): UserSummary {
    const u = this.user(email);
    if (u.id === by.user.id) throw new ApiError(409, "self", "You can't disable your own account.", "Ask another server admin.");
    if (u.is_admin && !u.disabled && this.users.countActiveAdmins() <= 1) {
      throw new ApiError(409, "last_admin", `${email} is the only server admin left.`, "Make someone else a server admin first.");
    }
    this.users.setDisabled(u.id, true);
    this.sessions.revokeAll(u.id, "the account was disabled");
    this.tokens.revokeAll(u.id);
    this.apps.revokeAll(u.id, "the account was disabled");
    this.codes.denyAll(u.id);
    this.loginCodes.spendAll(u.id);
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

  // --- a server admin changes someone's name or email, or takes their photo away ---

  /**
   * Changes someone's name, their email, or both, and may take their photo away (`photo: null`; only its owner puts
   * one). The email is what they sign in with, so when it really changes (not just its capitals): another account
   * with it is a 409; every one-time link sent to the old address stops working; both addresses get a notice; and an
   * invitation that was waiting goes again, to the new address, in place of its notice. Sessions and tokens stay open:
   * the person is the same, and proves it with their password.
   */
  async edit(ref: string, change: { name?: string; email?: string; photo?: null }, by: Principal): Promise<AccountEdit> {
    const u = this.user(ref);
    const email = change.email?.trim();
    const moves = email !== undefined && email.toLowerCase() !== u.email.toLowerCase();
    const invited = moves && this.status(u) === "invited";
    try {
      this.users.atomically(() => {
        if (change.name !== undefined && change.name !== u.name) this.users.setName(u.id, change.name);
        if (email !== undefined && email !== u.email) this.users.setEmail(u.id, email);
        if (moves) this.links.revokeAll(u.id);
        if (change.photo === null) this.photos.remove(u.id);
      });
    } catch (e) {
      if (e instanceof EmailTaken) {
        throw new ApiError(409, "email_taken", `${email} already has an account here.`, "An address belongs to one account: change or remove that one first (`fontego admin users`).");
      }
      throw e;
    }
    const after = this.users.byId(u.id)!;
    if (!moves) return { user: this.summary(after) };
    const instance = this.settings.displayName();
    const [previousNotice, newAddress] = await Promise.all([
      this.mailer.send(addressMovedMail({ instance, to: u.email })),
      invited
        ? this.sendInvitation(after, by).then((r): EmailChange["newAddress"] => ({ kind: "invitation", delivery: r.delivery, expiresAt: r.expiresAt }))
        : this.mailer.send(addressNowMail({ instance, to: after.email, hasPassword: !!after.password_hash })).then((delivery): EmailChange["newAddress"] => ({ kind: "notice", delivery })),
    ]);
    return { user: this.summary(this.users.byId(u.id)!), emailChange: { previous: u.email, previousNotice, newAddress } };
  }
}

const invalidLink = () =>
  new ApiError(404, "invalid_link", "This link doesn't work any more: it was already used, it expired, or a newer one replaced it.", "Ask for a new one: an admin can resend an invitation, and anyone can ask for a new password from the sign-in page.");
