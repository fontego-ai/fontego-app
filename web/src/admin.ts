// Admin, for server admins: sessions and tokens, mail, the tags of every workspace, the calls to the API and the
// settings, what `fontego admin ...` does, in the browser. People and workspaces have their own pages. Every button calls the same route as its CLI
// command, so nothing here is web-only.

import { BETA_FEATURES, type BetaFeature } from "../../core/src/beta.ts";
import { MAX_SESSION_NAME } from "../../core/src/sessions.ts";
import { normalizeTag } from "../../core/src/tags.ts";
import type { AdminSession, AdminTagsResponse, Me, SettingEntry, SettingValue } from "../../core/src/types.ts";
import { api } from "./api.ts";
import { setBetaOn } from "./beta.ts";
import { append, clear, h, relativeTime } from "./dom.ts";
import { ADMIN_TABS, hrefs, type AdminTab } from "./routes.ts";
import { adminAppsSection } from "./apps.ts";
import { tokensTable } from "./tokens.ts";
import { act, cliLine, copyable, dateText, messageOf, plural, section, table, takeNotice } from "./ui.ts";

export interface AdminHost {
  main: HTMLElement;
  signal: AbortSignal;
  appName: string;
  me: Me;
  /** The page again, where it was, after an action */
  redraw: () => Promise<void>;
}

let host: AdminHost | null = null;

/** A button that runs an action and draws the page again with what it did */
function button(label: string, action: () => Promise<Node | string>, danger = false): HTMLButtonElement {
  const b = h("button", { class: `small-button pressable${danger ? " danger" : ""}`, type: "button" }, label);
  const page = host;
  b.addEventListener("click", async () => {
    if (!page) return;
    b.disabled = true;
    await act(page.signal, page.redraw, action);
  });
  return b;
}

function field(label: string, input: HTMLElement): HTMLElement {
  return h("label", {}, label, input);
}

function form(onSubmit: (data: Record<string, string>) => Promise<Node | string>, fields: HTMLElement[], submitLabel: string): HTMLFormElement {
  const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, submitLabel);
  const f = h("form", { class: "inline-form" }, ...fields, submit);
  const page = host;
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!page) return;
    submit.disabled = true;
    const data = Object.fromEntries([...new FormData(f).entries()].map(([k, v]) => [k, String(v).trim()]));
    await act(page.signal, page.redraw, () => onSubmit(data));
  });
  return f;
}

const input = (name: string, attrs: Record<string, string | boolean> = {}) => h("input", { name, autocomplete: "off", ...attrs });

/**
 * Signed-in browsers and CLIs, each with a button to close it: "Sign out" for one's own, none for this browser. Also
 * on a person's page and on Your account, which closes yours through your own route (`close`) rather than an admin's.
 * With `rename` (Your account: they are yours), each one, this browser too, also has "Rename", which turns its name
 * into a form in its row; a server admin closes other people's sessions, never renames them.
 */
export function sessionsTable(
  list: AdminSession[],
  me: Me,
  run: (action: () => Promise<Node | string>) => Promise<void>,
  close: (s: AdminSession) => Promise<unknown> = (s) => api.admin.closeSession(s.id),
  rename?: (s: AdminSession, label: string) => Promise<unknown>,
): HTMLElement {
  return table(
    ["Person", "Kind", "Browser or machine", "Last used", "Ends", ""],
    list.map((x) => {
      const closing = h("button", { class: "small-button pressable danger", type: "button" }, x.user.email === me.user.email ? "Sign out" : "Close");
      closing.addEventListener("click", async () => {
        closing.disabled = true;
        await run(async () => (await close(x), `Closed the session of ${x.user.email} on ${x.label}.`));
      });
      const name = h("div", {}, x.label, x.current ? h("span", { class: "muted" }, " (this browser)") : null);
      const renaming = rename ? renameButton(x, name, run, rename) : null;
      return [
        x.user.email,
        x.kind === "web" ? "Browser" : "CLI",
        name,
        relativeTime(x.lastUsedAt),
        dateText(x.expiresAt),
        h("div", { class: "actions" }, renaming, x.current ? null : closing),
      ];
    }),
    "No open sessions.",
  );
}

/** "Rename": the session's name becomes a form in its cell (Save, Cancel), and the page shows the new name once saved. */
function renameButton(
  x: AdminSession,
  cell: HTMLElement,
  run: (action: () => Promise<Node | string>) => Promise<void>,
  rename: (s: AdminSession, label: string) => Promise<unknown>,
): HTMLButtonElement {
  const b = h("button", { class: "small-button pressable", type: "button" }, "Rename");
  b.addEventListener("click", () => {
    const shown = [...cell.childNodes];
    const label = h("input", { id: `session-name-${x.id}`, name: "label", value: x.label, maxlength: MAX_SESSION_NAME, required: true, autocomplete: "off", "aria-label": "Name of this session" });
    const save = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Save");
    const cancel = h("button", { class: "small-button pressable", type: "button" }, "Cancel");
    const f = h("form", { class: "inline-form" }, label, save, cancel);
    cancel.addEventListener("click", () => {
      cell.replaceChildren(...shown);
      b.hidden = false;
      b.focus();
    });
    // Empty isn't a name: the field says so, and what was typed stays
    label.addEventListener("input", () => label.setCustomValidity(""));
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      const value = label.value.trim();
      if (!value) {
        label.setCustomValidity("A session’s name can’t be empty.");
        label.reportValidity();
        return;
      }
      save.disabled = true;
      await run(async () => (value === x.label ? "Nothing changed." : (await rename(x, value), `Session ${x.id} is now “${value}”.`)));
    });
    cell.replaceChildren(f);
    b.hidden = true;
    label.focus();
    label.select();
  });
  return b;
}

// --- the tabs ---

async function sessions(page: AdminHost): Promise<HTMLElement> {
  const [open, tokens, apps] = await Promise.all([api.admin.sessions(page.signal), api.admin.tokens(), api.admin.apps()]);
  return h(
    "div",
    {},
    section(
      "Open sessions",
      h("p", { class: "muted small" }, "Signed-in browsers and CLIs. Each ends when unused long enough, or at its maximum."),
      sessionsTable(open, page.me, (action) => act(page.signal, page.redraw, action)),
    ),
    section(
      "Tokens",
      h(
        "p",
        { class: "muted small" },
        "For CI and scripts. Each one ends, a year at most after it was made, and does only what it says. People make their own in Your account; you can make one for someone with ",
        h("code", {}, "fontego admin tokens create"),
        ".",
      ),
      tokensTable(tokens, { whose: true, run: (action) => act(page.signal, page.redraw, action), revoke: (t) => api.admin.revokeToken(t.id) }),
      cliLine("fontego admin tokens revoke ID"),
    ),
    adminAppsSection(apps, (action) => act(page.signal, page.redraw, action)),
  );
}

async function mail(): Promise<HTMLElement> {
  const [status, outbox] = await Promise.all([api.admin.mail(), api.admin.outbox()]);
  const test = form(
    async (d) => {
      const r = await api.admin.mailTest(d.to!);
      return r.status === "sent" ? `Test message sent to ${d.to}.` : `Not sent to ${d.to}: ${r.reason}.`;
    },
    [field("Send a test message to", input("to", { type: "email", required: true }))],
    "Send",
  );
  return h(
    "div",
    {},
    section(
      "How mail goes out",
      h(
        "div",
        { class: "panel" },
        status.transport === "smtp"
          ? h("p", {}, `Through SMTP at ${status.host}:${status.port}, as ${status.from}.`)
          : h("p", {}, status.problem ? `No mail goes out: ${status.problem}. Messages wait below for you to pass on.` : "No SMTP is configured: messages wait below for you to pass on."),
        h("p", { class: "muted small" }, `Settings from ${status.source}. `, h("a", { href: "#/admin/settings" }, "Change them in Settings"), "."),
      ),
      test,
    ),
    section(
      "Waiting to be passed on",
      table(
        ["When", "What", "For", "Link"],
        outbox.map((m) => [relativeTime(m.createdAt), m.kind, m.to, m.link ? copyable(m.link) : m.reason ?? ""]),
        "Nothing waiting: every message went out.",
      ),
    ),
  );
}

/**
 * Every tag of this Fontego, archived workspaces too, with how many workspaces have it: renamed or taken away in all of
 * them at once (one workspace's own are in its Settings). Renaming to a tag that exists merges the two.
 */
async function tags(page: AdminHost): Promise<HTMLElement> {
  const list = await api.admin.tags(page.signal);
  const run = (action: () => Promise<Node | string>) => act(page.signal, page.redraw, action);
  const where = (n: string[]) => (n.length ? n.join(", ") : "no workspace");
  return h(
    "div",
    {},
    section(
      "Tags",
      h(
        "p",
        { class: "muted small" },
        "The tags of every workspace, archived ones too. Rename one or take it away in all of them at once; renaming it to a tag that exists joins the two. A workspace’s own are in its Settings.",
      ),
      table(
        ["Tag", "Workspaces", "Archived", ""],
        list.map((t) => {
          const name = h("div", {}, h("a", { class: "tag", href: hrefs.tag(t.name), title: `The workspaces with ${t.name}` }, t.name));
          return [name, String(t.workspaces), t.archived ? String(t.archived) : "", h("div", { class: "actions" }, renameTag(t, name, run), removeTag(t, run))];
        }),
        "No workspace has tags yet. Add them in a workspace’s Settings, or with fontego workspace tag.",
      ),
      cliLine("fontego admin tags rename TAG NEW"),
      cliLine("fontego admin tags remove TAG"),
    ),
  );

  /** "Rename": the tag becomes a form in its cell (Save, Cancel), with how the new name will be kept */
  function renameTag(t: AdminTagsResponse["tags"][number], cell: HTMLElement, run: (action: () => Promise<Node | string>) => Promise<void>): HTMLButtonElement {
    const b = h("button", { class: "small-button pressable", type: "button" }, "Rename");
    b.addEventListener("click", () => {
      const shown = [...cell.childNodes];
      const id = `tag-name-${t.name}`;
      const field = h("input", { id, name: "name", value: t.name, required: true, autocomplete: "off", spellcheck: "false", "aria-label": `New name for ${t.name}` });
      const save = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Save");
      const cancel = h("button", { class: "small-button pressable", type: "button" }, "Cancel");
      const f = h("form", { class: "inline-form" }, field, save, cancel);
      field.addEventListener("input", () => {
        const typed = field.value.trim();
        const n = typed ? normalizeTag(typed) : null;
        field.setCustomValidity(n && "problem" in n ? `Can’t be a tag: ${n.problem}.` : "");
        field.title = n && !("problem" in n) && n.tag !== typed ? `Kept as ${n.tag}` : "";
      });
      cancel.addEventListener("click", () => {
        cell.replaceChildren(...shown);
        b.hidden = false;
        b.focus();
      });
      f.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (!f.reportValidity()) return;
        const n = normalizeTag(field.value.trim());
        if ("problem" in n) return;
        save.disabled = true;
        await run(async () => {
          if (n.tag === t.name) return "Nothing changed.";
          const r = await api.admin.renameTag(t.name, n.tag);
          return `${t.name} is now ${n.tag} in ${where(r.workspaces)}.`;
        });
      });
      cell.replaceChildren(f);
      b.hidden = true;
      field.focus();
      field.select();
    });
    return b;
  }

  /** "Remove", then, in its place, the same with how many workspaces lose it, and Cancel: nothing goes on one click */
  function removeTag(t: AdminTagsResponse["tags"][number], run: (action: () => Promise<Node | string>) => Promise<void>): HTMLElement {
    const box = h("span", { class: "actions" });
    const ask = h("button", { class: "small-button pressable danger", type: "button" }, "Remove");
    ask.addEventListener("click", () => {
      const sure = h("button", { class: "small-button pressable danger-solid", type: "button" }, `Remove from ${plural(t.workspaces, "workspace")}`);
      const cancel = h("button", { class: "small-button pressable", type: "button" }, "Cancel");
      sure.addEventListener("click", async () => {
        sure.disabled = true;
        await run(async () => `${t.name} taken away from ${where((await api.admin.removeTag(t.name)).workspaces)}.`);
      });
      cancel.addEventListener("click", () => {
        box.replaceChildren(ask);
        ask.focus();
      });
      box.replaceChildren(sure, cancel);
      sure.focus();
    });
    box.append(ask);
    return box;
  }
}

async function activity(): Promise<HTMLElement> {
  const entries = await api.admin.audit({ limit: "100" });
  const how = (credential: string | null, agent: string | null, client: string | null) =>
    [credential ?? "—", agent ? ` (${agent})` : "", client === "mcp" ? " · MCP" : ""].join("");
  return section(
    "Calls to the API",
    table(
      ["When", "Who", "How", "Call", "Workspace", "Status"],
      entries.map((e) => [relativeTime(e.at), e.user ?? "—", how(e.credential, e.agent, e.client), `${e.method} ${e.route}`, e.workspace ?? "", String(e.status)]),
      "Nothing yet.",
    ),
  );
}

const GROUPS: Array<[SettingEntry["group"], string, string]> = [
  ["general", "General", ""],
  ["mail", "Mail", "How invitations and password links go out. Without an SMTP server they wait in Mail for you to pass on."],
  ["sessions", "Sessions", "How long a signed-in browser or CLI lasts. Shorter limits apply to open sessions at once."],
  [
    "workspaces",
    "Workspace paths",
    "For workspaces without their own lists. One pattern per line: **/AGENTS.md is every AGENTS.md, .claude/** everything under .claude; case doesn't count.",
  ],
  ["conversations", "Conversations", "Where agents on different machines talk to each other, in each workspace."],
  [
    "beta",
    "Beta",
    "Parts that work but may still change before they settle. Each is off until you turn it on here; while off, nobody sees it. On, it shows marked (beta) wherever it shows.",
  ],
];

/** The part in beta a setting switches on, if it is one's switch */
const betaSwitch = (key: string): BetaFeature | null => (Object.keys(BETA_FEATURES) as BetaFeature[]).find((f) => BETA_FEATURES[f].setting === key) ?? null;

function whereFrom(e: SettingEntry): string {
  if (e.pinned) return e.source === "env" ? `Set in the server's environment (${e.pinnedBy}): change it there.` : `Set in the server's config file (${e.pinnedBy}): change it there.`;
  if (e.source === "admin") return `Set by ${e.updatedBy ?? "an admin"}${e.updatedAt ? ` ${relativeTime(e.updatedAt)}` : ""}.`;
  return e.default === null ? "Not set." : "The default.";
}

/** The text in a field for a value; a secret is never filled in. */
const asText = (e: SettingEntry) => (e.secret || e.value === null ? "" : Array.isArray(e.value) ? e.value.join("\n") : String(e.value));

/** A list typed one item per line. */
const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);

function settingsForm(entries: SettingEntry[]): HTMLFormElement {
  const controls = new Map<string, HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>();
  /** Under each field, what its last save did */
  const statuses = new Map<string, HTMLElement>();
  const rows = entries.map((e) => {
    const id = `setting-${e.key.replace(/\W/g, "-")}`;
    let control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
    if (e.type === "list") {
      control = h("textarea", { id, name: e.key, rows: String(Math.min(Math.max(asText(e).split("\n").length, 3), 12)), spellcheck: "false" });
      control.value = asText(e);
    } else if (e.type === "boolean") {
      control = h(
        "select",
        { id, name: e.key },
        h("option", { value: "", selected: e.value === null }, e.key === "smtp.secure" ? "Auto (on for port 465)" : "Default"),
        h("option", { value: "true", selected: e.value === true }, "Yes"),
        h("option", { value: "false", selected: e.value === false }, "No"),
      );
    } else {
      control = h("input", {
        id,
        name: e.key,
        type: e.secret ? "password" : e.type === "number" ? "number" : "text",
        autocomplete: e.secret ? "new-password" : "off",
        value: asText(e),
        placeholder: e.secret ? (e.isSet ? "Set. Type a new one to replace it" : "Not set") : e.default !== null ? String(e.default) : "",
        // The server checks each number's range (keepDays takes 0): the browser only keeps it from going negative,
        // since a field out of its range would hold back the whole form
        ...(e.type === "number" ? { min: "0", step: "any" } : {}),
      });
    }
    control.disabled = e.pinned;
    controls.set(e.key, control);
    const status = h("p", { class: "small setting-status" });
    statuses.set(e.key, status);
    const reset =
      e.source === "admin"
        ? button("Reset", async () => {
            const r = await api.admin.resetSetting(e.key);
            const feature = betaSwitch(e.key);
            if (feature) setBetaOn(feature, r.value === true);
            return `${e.key} is back to ${r.display}.`;
          })
        : null;
    return h(
      "div",
      { class: `setting${e.pinned ? " pinned" : ""}` },
      h("label", { for: id }, h("code", {}, e.key)),
      control,
      h("div", { class: "setting-actions" }, e.pinned ? h("span", { class: "badge" }, "Pinned") : reset),
      h("p", { class: "muted small setting-hint" }, `${e.description}. ${whereFrom(e)}`),
      status,
    );
  });
  const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Save");
  const summary = h("div", { class: "notice fail", role: "alert" });
  summary.hidden = true;
  const editable = entries.some((e) => !e.pinned);
  const f = h("form", { class: "settings-form" }, ...rows, editable ? h("div", { class: "setting-save" }, summary, submit) : null);

  /** What saving one field would send, or null when it didn't change; `after` brings the field's baseline up to date. */
  const change = (e: SettingEntry): { send: () => Promise<unknown>; after: () => void } | null => {
    const control = controls.get(e.key)!;
    // A secret is sent as typed (spaces can belong to a password); anything else without its outer spaces.
    const typed = e.secret ? control.value : control.value.trim();
    // A part in beta turned on or off shows so at once, in every page this one opens next
    const switched = (value: SettingValue | null) => {
      const feature = betaSwitch(e.key);
      if (feature) setBetaOn(feature, value === true);
    };
    const set = (value: SettingValue) => ({
      send: () => api.admin.setSetting(e.key, value),
      after: () => {
        if (e.secret) {
          e.isSet = true;
          control.value = "";
        } else e.value = value;
        e.source = "admin";
        switched(value);
      },
    });
    if (e.secret) return typed ? set(typed) : null;
    // Empty is a list of none; Reset goes back to the default.
    if (e.type === "list") return lines(typed).join("\n") === asText(e) ? null : set(lines(typed));
    if (typed === asText(e)) return null;
    if (typed === "") {
      if (e.source !== "admin") return null;
      return {
        send: () => api.admin.resetSetting(e.key),
        after: () => {
          e.value = e.default;
          e.source = "default";
          switched(e.default);
        },
      };
    }
    return set(e.type === "number" ? Number(typed) : e.type === "boolean" ? typed === "true" : typed);
  };

  // Each field is saved on its own, so one refused doesn't hold the others back. If all go through, the page shows
  // them as saved; if one doesn't, nothing is redrawn: every field says what happened to it, what was typed stays,
  // and the next Save sends only what is still to go.
  const page = host;
  f.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    submit.disabled = true;
    summary.hidden = true;
    for (const st of statuses.values()) {
      st.textContent = "";
      st.className = "small setting-status";
      st.removeAttribute("role");
    }
    const saved: string[] = [];
    const failed: Array<{ key: string; message: string }> = [];
    for (const e of entries) {
      if (e.pinned) continue;
      const c = change(e);
      if (!c) continue;
      try {
        await c.send();
        c.after();
        saved.push(e.key);
      } catch (err) {
        failed.push({ key: e.key, message: messageOf(err) });
      }
    }
    if (!failed.length) {
      if (page) await act(page.signal, page.redraw, async () =>
        saved.length ? `Saved ${saved.join(", ")}.${saved.includes("displayName") ? " The new name shows everywhere once the page reloads." : ""}` : "Nothing changed.",
      );
      return;
    }
    for (const key of saved) {
      const st = statuses.get(key)!;
      st.textContent = "Saved.";
      st.classList.add("saved");
    }
    for (const { key, message } of failed) {
      const st = statuses.get(key)!;
      st.textContent = `Not saved: ${message}`;
      st.classList.add("failed");
      st.setAttribute("role", "alert");
    }
    summary.textContent = `${saved.length ? `Saved ${saved.join(", ")}. ` : ""}Not saved: ${failed.map((x) => x.key).join(", ")}. Correct ${failed.length > 1 ? "them" : "it"} and press Save again: what you typed is still here.`;
    summary.hidden = false;
    submit.disabled = false;
  });
  return f;
}

async function settings(): Promise<HTMLElement> {
  const list = await api.admin.settings();
  return h(
    "div",
    {},
    ...GROUPS.map(([group, title, note]) => section(title, note ? h("p", { class: "muted small" }, note) : null, settingsForm(list.filter((e) => e.group === group)))),
  );
}

export async function renderAdmin(page: AdminHost, tab: AdminTab) {
  host = page;
  const { main } = page;
  document.title = `Admin · ${page.appName}`;
  const body = h("div", { class: "admin-body" }, h("p", { class: "muted" }, "Loading…"));
  const notice = takeNotice();
  clear(main);
  append(main, [
    h(
      "div",
      { class: "page-head" },
      h(
        "div",
        {},
        h("h1", {}, "Admin"),
        h("p", { class: "muted" }, "Sessions, mail, tags and settings of this Fontego. People and workspaces have their own pages. Everything here is also in ", h("code", {}, "fontego admin"), "."),
      ),
    ),
    h(
      "nav",
      { class: "tabs", "aria-label": "Admin" },
      ADMIN_TABS.map(([t, label]) => h("a", { class: "tab", href: hrefs.admin(t), "aria-current": t === tab ? "page" : null }, label)),
    ),
    notice,
    body,
  ]);
  // On a phone the row of tabs scrolls sideways: show the open one.
  const active = main.querySelector<HTMLElement>('.tab[aria-current="page"]');
  if (active) active.parentElement!.scrollLeft = active.offsetLeft - 16;
  try {
    const content = await (tab === "sessions" ? sessions(page) : tab === "mail" ? mail() : tab === "tags" ? tags(page) : tab === "settings" ? settings() : activity());
    if (page.signal.aborted) return;
    clear(body);
    body.appendChild(content);
  } catch (e) {
    if (page.signal.aborted) return;
    clear(body);
    body.appendChild(h("div", { class: "panel error" }, h("strong", {}, "Can't load this"), h("p", {}, messageOf(e))));
  }
}
