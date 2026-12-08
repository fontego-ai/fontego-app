// Tokens, for CI and scripts: yours in Your account (make one, see them, revoke one), and everyone's in Admin. The
// secret shows once, in the notice at the top, never in a dialog. Each form says its command underneath.

import type { CreateTokenRequest } from "../../core/src/schemas.ts";
import { TOKEN_DEFAULT_DAYS } from "../../core/src/tokens.ts";
import type { NewToken, PersonRef, TokenInfo } from "../../core/src/types.ts";
import { api } from "./api.ts";
import { h, relativeTime } from "./dom.ts";
import { copyable, dateText, messageOf, plural, section, table } from "./ui.ts";

const DAY = 86_400_000;
/** The last week of a token says so: its end is close */
const SOON_DAYS = 7;
/** What the form offers; the default is the server's (90), the most a year */
export const LIFETIMES: Array<[number, string]> = [
  [7, "7 days"],
  [30, "30 days"],
  [90, "90 days"],
  [180, "180 days"],
  [365, "1 year"],
];

export const workspacesText = (scope: TokenInfo["scope"]) => (scope.workspaces === "all" ? "All" : scope.workspaces.join(", "));
export const accessText = (scope: TokenInfo["scope"]) => (scope.access === "write" ? "Read and write" : "Read only");

/** When a token (or a connected app) ends, and under it how much is left; the last week also says so. */
export function endsCell(iso: string): Node[] {
  const left = Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / DAY));
  return [
    document.createTextNode(dateText(iso)),
    h("div", { class: "muted small" }, left === 0 ? "today" : `in ${plural(left, "day")}`, left <= SOON_DAYS ? [" ", h("span", { class: "badge active" }, "Ends soon")] : null),
  ];
}

/**
 * Tokens that still work, each with what it reaches, when it ends and a button to revoke it. `whose`: everyone's
 * (Admin), with the person in front. `run` draws the page again with what the action did.
 */
export function tokensTable(
  list: Array<TokenInfo & { user?: PersonRef }>,
  opts: { whose: boolean; run: (action: () => Promise<Node | string>) => Promise<void>; revoke: (t: TokenInfo) => Promise<unknown> },
): HTMLElement {
  return table(
    [...(opts.whose ? ["Person"] : []), "Name", "Token", "Workspaces", "Access", "Ends", "Last used", ""],
    list.map((t) => {
      const revoke = h("button", { class: "small-button pressable danger", type: "button" }, "Revoke");
      revoke.addEventListener("click", async () => {
        revoke.disabled = true;
        await opts.run(async () => (await opts.revoke(t), `Revoked the token “${t.name}”${opts.whose && t.user ? ` of ${t.user.email}` : ""}: it no longer works.`));
      });
      return [
        ...(opts.whose ? [t.user?.email ?? ""] : []),
        [t.name, t.createdBy ? h("div", { class: "muted small" }, `Made by ${t.createdBy.name || t.createdBy.email}, a server admin`) : null],
        t.hint ? h("code", { class: "token-hint" }, `${t.hint}…`) : "—",
        workspacesText(t.scope),
        accessText(t.scope),
        endsCell(t.expiresAt),
        t.lastUsedAt ? relativeTime(t.lastUsedAt) : "never",
        revoke,
      ];
    }),
    opts.whose ? "No tokens." : "No tokens yet.",
  );
}

/** The new token, in the notice at the top: the only time its secret shows. */
export function newTokenNotice(t: NewToken): HTMLElement {
  const reach = t.scope.workspaces === "all" ? "all your workspaces" : t.scope.workspaces.join(", ");
  return h(
    "div",
    {},
    h("p", {}, `Your token “${t.name}”. It shows only this once: copy it now.`),
    copyable(t.token),
    h(
      "p",
      { class: "muted small" },
      `It ${t.scope.access === "write" ? "reads and writes" : "only reads"} in ${reach} until ${dateText(t.expiresAt)}. Use it as `,
      h("code", {}, "FONTEGO_TOKEN"),
      ", with ",
      h("code", {}, `FONTEGO_URL=${location.origin}`),
      ", or in the Authorization header.",
    ),
  );
}

/** The command a filled form stands for, as the person would type it. */
function commandOf(name: string, workspaces: "all" | string[] | null, write: boolean, days: number): string {
  const which = workspaces === "all" ? "--all" : `--workspaces ${workspaces?.length ? workspaces.join(",") : "WS"}`;
  return `fontego account tokens create ${name ? JSON.stringify(name) : "NAME"} ${which}${write ? " --write" : ""} --days ${days}`;
}

/**
 * Your tokens, on Your account: what they are for, the form to make one (its name, its end, its workspaces, whether
 * it writes) with its command under it, and the ones that still work. `mine`: the workspaces you can pick, the ones you
 * are a member of. The new one shows at the top, through `run`.
 */
export function tokensSection(o: {
  tokens: TokenInfo[];
  mine: Array<{ slug: string; name: string }>;
  run: (action: () => Promise<Node | string>) => Promise<void>;
}): HTMLElement {
  const name = h("input", { id: "tok-name", name: "name", maxlength: 100, autocomplete: "off", placeholder: "CI of the website", required: true });
  const days = h(
    "select",
    { id: "tok-days", name: "days" },
    ...LIFETIMES.map(([n, label]) => h("option", { value: String(n), selected: n === TOKEN_DEFAULT_DAYS }, label)),
  );
  const radio = (group: string, value: string, label: string, checked = false) =>
    h("label", {}, h("input", { type: "radio", name: group, value, checked }), label);
  const boxes = h(
    "div",
    { class: "sub", hidden: true },
    ...o.mine.map((w) => h("label", {}, h("input", { type: "checkbox", name: "ws", value: w.slug }), w.name || w.slug)),
  );
  const all = radio("tok-ws", "all", "All your workspaces, also the ones you join later");
  const some = radio("tok-ws", "some", "Only these:");
  const reach = h("fieldset", { class: "choices", id: "tok-ws", "aria-label": "Workspaces" }, all, some, boxes);
  const access = h("fieldset", { class: "choices", id: "tok-access", "aria-label": "Access" }, radio("tok-access", "read", "Read only", true), radio("tok-access", "write", "Read and write"));
  const chosen = (group: HTMLElement) => group.querySelector<HTMLInputElement>("input[type=radio]:checked")?.value ?? null;
  const ticked = () => [...boxes.querySelectorAll<HTMLInputElement>("input:checked")].map((b) => b.value);
  const workspaces = (): "all" | string[] | null => (chosen(reach) === "all" ? "all" : chosen(reach) === "some" ? ticked() : null);

  const row = (id: string, label: string, control: HTMLElement, hint?: string) =>
    h("div", { class: "setting" }, h("label", { for: id }, label), control, h("div", { class: "setting-actions" }), hint ? h("p", { class: "muted small setting-hint" }, hint) : null);
  const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Create token");
  const error = h("p", { class: "form-error", role: "alert" });
  const f = h(
    "form",
    { class: "settings-form" },
    row("tok-name", "Name", name, "What it is for, so you know it in the list."),
    row("tok-days", "Ends in", days, "It stops working then: make another before. At most a year."),
    row("tok-ws", "Workspaces", reach, "Of the people here, it sees only those in these workspaces, and you."),
    row("tok-access", "Access", access, "Even with write, a token never manages a workspace or changes its protected files."),
    h("div", { class: "setting-save" }, error, submit),
  );
  const cmd = h("code", {}, "");
  const say = () => {
    boxes.hidden = chosen(reach) !== "some";
    cmd.textContent = commandOf(name.value.trim(), workspaces(), chosen(access) === "write", Number(days.value));
  };
  say();
  f.addEventListener("input", say);
  f.addEventListener("change", say);
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    error.textContent = "";
    const which = workspaces();
    if (!name.value.trim()) {
      name.reportValidity();
      return;
    }
    if (which === null || (which !== "all" && !which.length)) {
      error.textContent = which === null ? "Say which workspaces it reaches: all of yours, or only some." : "Tick at least one workspace, or choose all of yours.";
      return;
    }
    submit.disabled = true;
    const body: CreateTokenRequest = {
      name: name.value.trim(),
      ...(which === "all" ? { all: true as const } : { workspaces: which }),
      access: chosen(access) === "write" ? "write" : "read",
      expiresInDays: Number(days.value),
    };
    // A refusal (too many, a workspace no longer theirs) stays in the form, with what was filled in; the page is drawn
    // again only to show the new token.
    let made: NewToken;
    try {
      made = await api.createToken(body);
    } catch (e) {
      error.textContent = messageOf(e);
      submit.disabled = false;
      return;
    }
    await o.run(async () => newTokenNotice(made));
  });

  return section(
    "Tokens",
    h(
      "p",
      { class: "muted small" },
      "For CI and scripts that run without you. Each one ends, a year at most after you make it, and does only what you say: which workspaces, and whether it only reads. Your computers don't need one: they sign in with ",
      h("code", {}, "fontego login"),
      ".",
    ),
    f,
    h("p", { class: "muted small cli-line" }, "In the terminal: ", cmd),
    tokensTable(o.tokens, { whose: false, run: o.run, revoke: (t) => api.revokeMyToken(t.id) }),
    h("p", { class: "muted small cli-line" }, "In the terminal: ", h("code", {}, "fontego account tokens revoke ID")),
  );
}
