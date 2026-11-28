// The admin pages, for server admins: what `fontego admin ...` does, in the browser. Every button calls the same route
// as its CLI command, so nothing here is web-only.

import type { InvitationResult, PathRule, SettingEntry, SettingValue, UserSummary } from "../../core/src/types.ts";
import { api, ApiError } from "./api.ts";
import { append, clear, h, relativeTime } from "./dom.ts";

export type AdminTab = "people" | "sessions" | "workspaces" | "mail" | "activity" | "settings";

export const ADMIN_TABS: Array<[AdminTab, string]> = [
  ["people", "People"],
  ["sessions", "Sessions and tokens"],
  ["workspaces", "Workspaces"],
  ["mail", "Mail"],
  ["activity", "Activity"],
  ["settings", "Settings"],
];

export interface AdminHost {
  main: HTMLElement;
  appName: string;
  meEmail: string;
  /** After a workspace is created, renamed, archived or brought back: the sidebar lists it */
  refreshWorkspaces: () => Promise<void>;
}

type Cell = HTMLElement | string | null;

const messageOf = (e: unknown) => (e instanceof ApiError ? `${e.message}${e.hint ? ` ${e.hint}` : ""}` : "Can't reach the server.");

/** What the last action did, shown at the top after the page reloads */
let flash: { ok: boolean; content: HTMLElement | string } | null = null;
let current: { host: AdminHost; tab: AdminTab } | null = null;

const reload = () => (current ? renderAdmin(current.host, current.tab) : Promise.resolve());

async function act(action: () => Promise<HTMLElement | string>) {
  try {
    flash = { ok: true, content: await action() };
  } catch (e) {
    flash = { ok: false, content: messageOf(e) };
  }
  await reload();
}

function button(label: string, action: () => Promise<HTMLElement | string>, danger = false): HTMLButtonElement {
  const b = h("button", { class: `small-button pressable${danger ? " danger" : ""}`, type: "button" }, label);
  b.addEventListener("click", async () => {
    b.disabled = true;
    await act(action);
  });
  return b;
}

function table(headers: string[], rows: Cell[][], empty: string): HTMLElement {
  if (!rows.length) return h("p", { class: "muted" }, empty);
  return h(
    "div",
    { class: "table-wrap" },
    h(
      "table",
      { class: "admin-table" },
      h("thead", {}, h("tr", {}, headers.map((x) => h("th", { scope: "col" }, x)))),
      h("tbody", {}, rows.map((r) => h("tr", {}, r.map((c) => h("td", {}, c))))),
    ),
  );
}

function copyable(text: string): HTMLElement {
  const copy = h("button", { class: "small-button pressable", type: "button" }, "Copy");
  copy.addEventListener("click", async () => {
    await navigator.clipboard.writeText(text).catch(() => {});
    copy.textContent = "Copied";
  });
  return h("div", { class: "copyable" }, h("code", {}, text), copy);
}

/** Sent by mail, or the link to pass on by hand. */
function delivered(r: InvitationResult, what: string): HTMLElement {
  if (r.delivery.status === "sent") return h("span", {}, `${what} sent by mail to ${r.user.email}.`);
  return h(
    "div",
    {},
    h("p", {}, `Not sent (${r.delivery.reason}). Pass this link to ${r.user.email} yourself; it works once, until ${new Date(r.expiresAt).toLocaleString()}:`),
    copyable(r.delivery.link ?? ""),
  );
}

const section = (title: string, ...children: Array<HTMLElement | null>) => h("section", { class: "admin-section" }, h("h2", {}, title), ...children);

function field(label: string, input: HTMLElement): HTMLElement {
  return h("label", {}, label, input);
}

function form(onSubmit: (data: Record<string, string>) => Promise<HTMLElement | string>, fields: HTMLElement[], submitLabel: string): HTMLFormElement {
  const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, submitLabel);
  const f = h("form", { class: "inline-form" }, ...fields, submit);
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    submit.disabled = true;
    const data = Object.fromEntries([...new FormData(f).entries()].map(([k, v]) => [k, String(v).trim()]));
    await act(() => onSubmit(data));
  });
  return f;
}

const input = (name: string, attrs: Record<string, string | boolean> = {}) => h("input", { name, autocomplete: "off", ...attrs });

// --- the tabs ---

const STATUS_TEXT: Record<UserSummary["status"], string> = { active: "Active", invited: "Invited", "no-password": "No password", disabled: "Disabled" };

async function people(host: AdminHost): Promise<HTMLElement> {
  const users = await api.admin.users();
  const invite = form(
    async (d) => delivered(await api.admin.invite({ email: d.email!, ...(d.name ? { name: d.name } : {}), ...(d.admin ? { admin: true } : {}) }), "Invitation"),
    [
      field("Email", input("email", { type: "email", required: true })),
      field("Name", input("name")),
      h("label", { class: "check" }, h("input", { name: "admin", type: "checkbox", value: "yes" }), "Server admin"),
    ],
    "Invite",
  );
  const rows = users.map((u): Cell[] => {
    const self = u.email === host.meEmail;
    const actions = [
      u.status === "invited" || u.status === "no-password" ? button("Resend invitation", async () => delivered(await api.admin.resend(u.email), "Invitation")) : null,
      u.status === "active" ? button("Send reset link", async () => delivered(await api.admin.sendReset(u.email), "Reset link")) : null,
      u.isAdmin
        ? button("Remove admin", async () => (await api.admin.setAdmin(u.email, false), `${u.email} is no longer a server admin.`))
        : button("Make admin", async () => (await api.admin.setAdmin(u.email, true), `${u.email} is a server admin.`)),
      self
        ? null
        : u.disabled
          ? button("Enable", async () => (await api.admin.enable(u.email), `${u.email} can sign in again.`))
          : button("Disable", async () => (await api.admin.disable(u.email), `${u.email} can't sign in any more; their sessions and tokens are closed.`), true),
      self
        ? null
        : button(
            "Remove",
            async () => {
              if (!confirm(`Delete the account of ${u.email}? Their sessions, tokens and memberships go too; what they wrote stays in the history.`)) return "Nothing removed.";
              await api.admin.remove(u.email);
              return `${u.email} no longer has an account here.`;
            },
            true,
          ),
    ].filter((b): b is HTMLButtonElement => !!b);
    return [
      h("div", {}, h("strong", {}, u.name || u.email), u.name ? h("div", { class: "muted small" }, u.email) : null),
      h("span", { class: `badge ${u.status}` }, STATUS_TEXT[u.status]),
      u.isAdmin ? "Admin" : "",
      u.lastActiveAt ? relativeTime(u.lastActiveAt) : "",
      h("div", { class: "actions" }, actions),
    ];
  });
  return h(
    "div",
    {},
    section("Invite someone", h("p", { class: "muted small" }, "They get a link to set their password: by mail, or here for you to pass on if there is no mail."), invite),
    section("People", table(["Person", "Status", "Role", "Last active", ""], rows, "Nobody yet.")),
  );
}

async function sessions(): Promise<HTMLElement> {
  const [open, tokens] = await Promise.all([api.admin.sessions(), api.admin.tokens()]);
  return h(
    "div",
    {},
    section(
      "Open sessions",
      h("p", { class: "muted small" }, "Signed-in browsers and CLIs. Each ends when unused long enough, or at its maximum."),
      table(
        ["Person", "Kind", "Browser or machine", "Last used", "Ends", ""],
        open.map((x) => [
          x.user.email,
          x.kind === "web" ? "Browser" : "CLI",
          x.label,
          relativeTime(x.lastUsedAt),
          new Date(x.expiresAt).toLocaleDateString(),
          button("Close", async () => (await api.admin.closeSession(x.id), `Closed the session of ${x.user.email} on ${x.label}.`), true),
        ]),
        "No open sessions.",
      ),
    ),
    section(
      "Tokens",
      h("p", { class: "muted small" }, "Tokens don't expire. They are made with fontego admin tokens create."),
      table(
        ["Person", "Kind", "Label", "Created", "Last used", ""],
        tokens.map((t) => [
          t.user.email,
          t.kind === "agent" ? "Agent" : "Person",
          t.label || "—",
          new Date(t.createdAt).toLocaleDateString(),
          t.lastUsedAt ? relativeTime(t.lastUsedAt) : "never",
          button("Revoke", async () => (await api.admin.revokeToken(t.id), `Revoked the token "${t.label || t.id}" of ${t.user.email}.`), true),
        ]),
        "No tokens.",
      ),
    ),
  );
}

let editing: { slug: string; what: "edit" | "members" | "delete" | "paths" } | null = null;

async function workspaces(host: AdminHost): Promise<HTMLElement> {
  const list = await api.admin.workspaces();
  const create = form(
    async (d) => {
      const w = await api.admin.createWorkspace({ slug: d.slug!, ...(d.name ? { name: d.name } : {}), ...(d.category ? { category: d.category } : {}), ...(d.description ? { description: d.description } : {}) });
      await host.refreshWorkspaces();
      return `Workspace ${w.slug} created; you are its admin.`;
    },
    [
      field("Id", input("slug", { required: true, pattern: "[a-z0-9][a-z0-9-]*", placeholder: "lowercase-and-dashes" })),
      field("Name", input("name")),
      field("Category", input("category")),
      field("Description", input("description")),
    ],
    "Create",
  );
  let detail: HTMLElement | null = null;
  const open = editing ? list.find((w) => w.slug === editing!.slug) : undefined;
  if (open && editing?.what === "edit") {
    const f = form(
      async (d) => {
        await api.admin.editWorkspace(open.slug, { name: d.name, description: d.description, category: d.category });
        editing = null;
        await host.refreshWorkspaces();
        return `Updated ${open.slug}.`;
      },
      [
        field("Name", input("name", { value: open.name })),
        field("Category", input("category", { value: open.category })),
        field("Description", input("description", { value: open.description })),
      ],
      "Save",
    );
    detail = section(`Edit ${open.slug}`, f);
  } else if (open && editing?.what === "members") {
    const members = await api.members(open.slug);
    const role = (m: { email: string; role: string }) => {
      const sel = h("select", { "aria-label": `Role of ${m.email}` }, ["reader", "editor", "admin"].map((r) => h("option", { value: r, selected: r === m.role }, r)));
      sel.addEventListener("change", () => act(async () => (await api.admin.setMember(open.slug, m.email, sel.value), `${m.email} is ${sel.value} in ${open.slug}.`)));
      return sel;
    };
    const add = form(
      async (d) => (await api.admin.setMember(open.slug, d.email!, d.role!), `${d.email} is ${d.role} in ${open.slug}.`),
      [
        field("Email of someone with an account", input("email", { type: "email", required: true })),
        field("Role", h("select", { name: "role" }, ["reader", "editor", "admin"].map((r) => h("option", { value: r }, r)))),
      ],
      "Add",
    );
    detail = section(
      `Members of ${open.slug}`,
      table(
        ["Person", "Role", ""],
        members.map((m) => [m.name ? `${m.name} (${m.email})` : m.email, role(m), button("Remove", async () => (await api.admin.removeMember(open.slug, m.email), `${m.email} is no longer in ${open.slug}.`), true)]),
        "No members.",
      ),
      add,
    );
  } else if (open && editing?.what === "paths") {
    const rules = await api.admin.paths(open.slug);
    const own = (kind: PathRule["kind"]) => rules.some((r) => r.kind === kind && r.from === "workspace");
    const add = form(
      async (d) => {
        const kind = d.kind as PathRule["kind"];
        await api.admin.setPath(open.slug, kind, d.pattern!, true);
        return `${d.pattern} is ${kind} in ${open.slug}.`;
      },
      [
        field("Kind", h("select", { name: "kind" }, h("option", { value: "protected" }, "Protected: only its admins write it"), h("option", { value: "rejected" }, "Rejected: nobody writes it"))),
        field("Pattern", input("pattern", { required: true, placeholder: "**/AGENTS.md" })),
      ],
      "Add",
    );
    detail = section(
      `Paths of ${open.slug}`,
      h(
        "p",
        { class: "muted small" },
        "Protected paths can only be written by the workspace's admins; rejected ones by nobody, because they could run code on the machines of everyone who syncs. A workspace follows the instance's lists (Settings) until it has its own.",
      ),
      table(
        ["Kind", "Pattern", "From", ""],
        rules.map((r) => [
          h("span", { class: `badge ${r.kind}` }, r.kind === "protected" ? "Protected" : "Rejected"),
          h("code", {}, r.pattern),
          r.from === "workspace" ? "This workspace" : "Instance default",
          button("Remove", async () => (await api.admin.setPath(open.slug, r.kind, r.pattern, false), `${r.pattern} is no longer ${r.kind} in ${open.slug}.`), true),
        ]),
        "Nothing protected or rejected.",
      ),
      add,
      own("protected") || own("rejected")
        ? h(
            "div",
            { class: "actions" },
            button("Back to the instance's lists", async () => (await api.admin.resetPaths(open.slug), `${open.slug} follows the instance's lists again.`)),
          )
        : null,
    );
  } else if (open && editing?.what === "delete" && open.archivedAt) {
    const confirmField = input("confirm", { required: true, placeholder: open.slug, "aria-label": `Type ${open.slug} to confirm` });
    const f = form(
      async (d) => {
        await api.admin.deleteWorkspace(open.slug, d.confirm ?? "");
        editing = null;
        return `Workspace ${open.slug} deleted for good.`;
      },
      [field(`Type ${open.slug} to confirm`, confirmField)],
      "Delete for good",
    );
    f.querySelector("button[type=submit]")!.classList.add("danger-solid");
    detail = section(
      `Delete ${open.slug} for good`,
      h("p", {}, "Its files, its whole history and its members go, and can't come back. Folders synced on people's machines keep their copy."),
      f,
    );
  }
  const labels = { edit: "Edit", members: "Members", paths: "Paths", delete: "Delete…" };
  const toggle = (slug: string, what: "edit" | "members" | "delete" | "paths") =>
    button(
      editing?.slug === slug && editing.what === what ? "Close" : labels[what],
      async () => {
        editing = editing?.slug === slug && editing.what === what ? null : { slug, what };
        return "";
      },
      what === "delete",
    );
  const archive = (slug: string) =>
    button("Archive", async () => {
      await api.admin.archive(slug);
      editing = null;
      await host.refreshWorkspaces();
      return `${slug} is archived: out of everyone's lists, and read-only until you bring it back.`;
    });
  const unarchive = (slug: string) =>
    button("Unarchive", async () => {
      await api.admin.unarchive(slug);
      editing = null;
      await host.refreshWorkspaces();
      return `${slug} is back, as it was.`;
    });
  return h(
    "div",
    {},
    detail,
    section(
      "All workspaces",
      table(
        ["Workspace", "Category", "Members", "Last change", ""],
        list.map((w) => [
          h(
            "div",
            {},
            h("a", { href: `#/w/${encodeURIComponent(w.slug)}` }, w.name),
            w.archivedAt ? h("span", { class: "badge archived" }, "Archived") : null,
            h("div", { class: "muted small" }, w.slug),
          ),
          w.category || "—",
          String(w.members),
          w.updatedAt ? relativeTime(w.updatedAt) : "never",
          w.archivedAt
            ? h("div", { class: "actions" }, unarchive(w.slug), toggle(w.slug, "delete"))
            : h("div", { class: "actions" }, toggle(w.slug, "edit"), toggle(w.slug, "members"), toggle(w.slug, "paths"), archive(w.slug)),
        ]),
        "No workspaces yet.",
      ),
    ),
    section("New workspace", create),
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

let filters: Record<string, string> = {};

async function activity(): Promise<HTMLElement> {
  const q = Object.fromEntries(Object.entries(filters).filter(([, v]) => v));
  const [entries, changes] = await Promise.all([api.admin.audit({ ...q, limit: "100" }), api.admin.changes({ ...q, limit: "50" })]);
  const filter = form(
    async (d) => {
      filters = { user: d.user ?? "", workspace: d.workspace ?? "" };
      return "";
    },
    [field("Person", input("user", { type: "email", value: filters.user ?? "" })), field("Workspace", input("workspace", { value: filters.workspace ?? "" }))],
    "Filter",
  );
  const how = (credential: string | null, agent: string | null) => [credential ?? "—", agent ? ` · ${agent}` : ""].join("");
  return h(
    "div",
    {},
    filter,
    section(
      "Changes",
      table(
        ["When", "Workspace", "Who", "How", "Files"],
        changes.map((c) => [relativeTime(c.at), c.workspace, c.user ?? "(account removed)", how(c.credential, c.agent), String(c.files)]),
        "No changes.",
      ),
    ),
    section(
      "Calls to the API",
      table(
        ["When", "Who", "How", "Call", "Workspace", "Status"],
        entries.map((e) => [relativeTime(e.at), e.user ?? "—", how(e.credential, e.agent), `${e.method} ${e.route}`, e.workspace ?? "", String(e.status)]),
        "Nothing yet.",
      ),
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
];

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
        ...(e.type === "number" ? { min: "1", step: "any" } : {}),
      });
    }
    control.disabled = e.pinned;
    controls.set(e.key, control);
    const reset =
      e.source === "admin"
        ? button("Reset", async () => {
            const r = await api.admin.resetSetting(e.key);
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
    );
  });
  const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Save");
  const editable = entries.some((e) => !e.pinned);
  const f = h("form", { class: "settings-form" }, ...rows, editable ? h("div", { class: "setting-save" }, submit) : null);
  f.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    submit.disabled = true;
    await act(async () => {
      const saved: string[] = [];
      for (const e of entries) {
        const control = controls.get(e.key)!;
        if (e.pinned) continue;
        // A secret is sent as typed (spaces can belong to a password); anything else without its outer spaces.
        const typed = e.secret ? control.value : control.value.trim();
        if (e.secret) {
          if (!typed) continue;
          await api.admin.setSetting(e.key, typed);
        } else if (e.type === "list") {
          // Empty is a list of none; Reset goes back to the default.
          if (lines(typed).join("\n") === asText(e)) continue;
          await api.admin.setSetting(e.key, lines(typed));
        } else if (typed === asText(e)) {
          continue;
        } else if (typed === "") {
          if (e.source !== "admin") continue;
          await api.admin.resetSetting(e.key);
        } else {
          const value: SettingValue = e.type === "number" ? Number(typed) : e.type === "boolean" ? typed === "true" : typed;
          await api.admin.setSetting(e.key, value);
        }
        saved.push(e.key);
      }
      if (!saved.length) return "Nothing changed.";
      return `Saved ${saved.join(", ")}.${saved.includes("displayName") ? " The new name shows everywhere once the page reloads." : ""}`;
    });
  });
  return f;
}

async function settings(): Promise<HTMLElement> {
  const list = await api.admin.settings();
  return h(
    "div",
    {},
    h(
      "p",
      { class: "muted small" },
      "Changes apply at once. A value set in the server's own config (its environment or config file) wins and can only be changed there. The same, from a terminal: ",
      h("code", {}, "fontego admin settings"),
      ".",
    ),
    ...GROUPS.map(([group, title, note]) => section(title, note ? h("p", { class: "muted small" }, note) : null, settingsForm(list.filter((e) => e.group === group)))),
  );
}

export async function renderAdmin(host: AdminHost, tab: AdminTab) {
  current = { host, tab };
  const { main } = host;
  document.title = `Admin · ${host.appName}`;
  const body = h("div", { class: "admin-body" }, h("p", { class: "muted" }, "Loading…"));
  const shown = flash;
  flash = null;
  clear(main);
  append(main, [
    h(
      "div",
      { class: "page-head" },
      h("div", {}, h("h1", {}, "Admin"), h("p", { class: "muted" }, "People, sessions and workspaces. Everything here is also in ", h("code", {}, "fontego admin"), ".")),
    ),
    h(
      "nav",
      { class: "tabs", "aria-label": "Admin" },
      ADMIN_TABS.map(([t, label]) => h("a", { class: "tab", href: t === "people" ? "#/admin" : `#/admin/${t}`, "aria-current": t === tab ? "page" : null }, label)),
    ),
    shown && shown.content ? h("div", { class: `notice ${shown.ok ? "ok" : "fail"}`, role: "status" }, shown.content) : null,
    body,
  ]);
  // On a phone the row of tabs scrolls sideways: show the open one.
  const active = main.querySelector<HTMLElement>('.tab[aria-current="page"]');
  if (active) active.parentElement!.scrollLeft = active.offsetLeft - 16;
  try {
    const content = await (tab === "people" ? people(host) : tab === "sessions" ? sessions() : tab === "workspaces" ? workspaces(host) : tab === "mail" ? mail() : tab === "settings" ? settings() : activity());
    clear(body);
    body.appendChild(content);
  } catch (e) {
    clear(body);
    body.appendChild(h("div", { class: "panel error" }, h("strong", {}, "Can't load this"), h("p", {}, messageOf(e))));
  }
}
