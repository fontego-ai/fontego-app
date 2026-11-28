// A week before a token ends, its person hears it by mail. A token is what runs where nobody looks (CI, a script):
// without a word, the first sign of its end would be a job that fails. Once per token, and none for a token that lives
// a week or less (whoever made it knows). A pass when the server starts and every hour after; each notice is claimed
// in the database before it goes, so several processes never send it twice, and given back if the SMTP server failed
// to take it, for the next pass. Without SMTP it is dropped, like the other notices: the end still shows in Your
// account, in `fontego account tokens` and in every answer to the token.

import type { Config } from "../config.ts";
import type { Mailer } from "../mail/mailer.ts";
import { tokenEndingMail } from "../mail/messages.ts";
import type { Settings } from "../settings/settings.ts";
import type { Tokens } from "./tokens.ts";

export const NOTICE_EVERY_MS = 3_600_000;

export class TokenNotices {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly tokens: Tokens,
    private readonly mailer: Mailer,
    private readonly settings: Settings,
    private readonly config: Config,
  ) {}

  /** Starts the passes, when the server starts serving. */
  start() {
    if (this.timer) return;
    void this.run();
    this.timer = setInterval(() => void this.run(), NOTICE_EVERY_MS);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass: tells the person of each token that ends within a week. Returns how many notices went out (or, without SMTP, were dropped). */
  async run(at = Date.now()): Promise<number> {
    let told = 0;
    let due: ReturnType<Tokens["endingSoon"]>;
    try {
      due = this.tokens.endingSoon(at);
    } catch (e) {
      console.error(`token notices: ${(e as Error).message}`);
      return 0;
    }
    for (const t of due) {
      try {
        if (!this.tokens.claimNotice(t.id)) continue;
        const mail = tokenEndingMail({ instance: this.settings.displayName(), url: this.config.publicUrl, to: t.email, name: t.label, scope: t.scope, expiresAt: t.expiresAt });
        const delivery = await this.mailer.send(mail, { hold: false });
        // With SMTP, held means it failed to go: next hour, again. Without SMTP there is nobody to send it to.
        if (delivery.status === "held" && this.mailer.status().transport === "smtp") this.tokens.releaseNotice(t.id);
        else told++;
      } catch (e) {
        this.tokens.releaseNotice(t.id);
        console.error(`token notice for token ${t.id}: ${(e as Error).message}`);
      }
    }
    return told;
  }
}
