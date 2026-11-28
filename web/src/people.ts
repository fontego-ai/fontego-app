// People, in the sidebar: everyone with an account, for a server admin, who invites, manages and removes them here;
// for anyone else, the people they share a workspace with. And one person's page: their workspaces, where they are
// signed in and their recent changes.

import type { Role } from "../../core/src/schemas.ts";
import type { InvitationResult, Me, UserSummary, WorkspaceInfo } from "../../core/src/types.ts";
import { sessionsTable } from "./admin.ts";
import { api } from "./api.ts";
import { append, clear, h, relativeTime } from "./dom.ts";
import { changesIn, eachOf, eventList } from "./feed.ts";
import { hrefs, workspaceHref } from "./routes.ts";
import { act, avatar, cliLine, copyable, messageOf, notFound, plural, ROLE_TEXT, section, setNotice, table, takeNotice, type Cell, type Page } from "./ui.ts";

export interface Person {
  id: number;
  email: string;
  name: string;
  /** Server admins only: the account as `fontego admin users` lists it */
  account?: UserSummary;
  /** The workspaces they are in (not archived), with their role; for anyone but a server admin, the shared ones */
  workspaces: Array<{ w: WorkspaceInfo; role: Role }>;
}

const byName = (a: Person, b: Person) => (a.name || a.email).localeCompare(b.name || b.email, undefined, { sensitivity: "base" });

let cache: Person[] | null = null;
/** The people from the last time they were read, for Jump to */
export const knownPeople = () => cache;
export const forgetPeople = () => (cache = null);

/**
 * Everyone this person can see, with the workspaces each is in. A server admin sees every account; anyone else, the
 * members of their own workspaces. Who is in which workspace comes from each one's members.
 */
export async function loadPeople(me: Me, all: WorkspaceInfo[], signal?: AbortSignal): Promise<Person[]> {
  const live = all.filter((w) => !w.archivedAt);
  const [users, lists] = await Promise.all([
    me.user.isAdmin ? api.admin.users(signal) : Promise.resolve(null),
    eachOf(live, (w) => api.members(w.slug, signal), signal),
  ]);
  const byId = new Map<number, Person>();
  for (const u of users ?? []) byId.set(u.id, { id: u.id, email: u.email, name: u.name, account: u, workspaces: [] });
  for (const { w, out: members } of lists) {
    for (const m of members) {
      let p = byId.get(m.userId);
      if (!p) {
        // Removed since the list of accounts was read
        if (users) continue;
        p = { id: m.userId, email: m.email, name: m.name, workspaces: [] };
        byId.set(m.userId, p);
      }
      p.workspaces.push({ w, role: m.role });
    }
  }
  cache = [...byId.values()].sort(byName);
  return cache;
}

const STATUS_TEXT: Record<UserSummary["status"], string> = { active: "Active", invited: "Invited", "no-password": "No password", disabled: "Disabled" };
const statusBadge = (u: UserSummary) => h("span", { class: `badge ${u.status}` }, STATUS_TEXT[u.status]);

/** Sent by mail, or the link to pass on by hand */
function delivered(r: InvitationResult, what: string): HTMLElement {
  if (r.delivery.status === "sent") return h("span", {}, `${what} sent by mail to ${r.user.email}.`);
  return h(
    "div",
    {},
    h("p", {}, `Not sent (${r.delivery.reason}). Pass this link to ${r.user.email} yourself; it works once, until ${new Date(r.expiresAt).toLocaleString()}:`),
    copyable(r.delivery.link ?? ""),
  );
}

/** A button that runs an action and draws the page again with what it did */
function actionButton(page: Page, label: string, action: () => Promise<Node | string>, cls = ""): HTMLButtonElement {
  const b = h("button", { class: `small-button pressable ${cls}`.trim(), type: "button" }, label);
  b.addEventListener("click", async () => {
    b.disabled = true;
    await act(page.signal, page.redraw, action);
  });
  return b;
}

/** What a server admin can do with an account */
function personActions(page: Page, u: UserSummary): HTMLButtonElement[] {
  const self = u.id === page.me.user.id;
  return [
    u.status === "invited" || u.status === "no-password" ? actionButton(page, "Resend invitation", async () => delivered(await api.admin.resend(u.email), "Invitation")) : null,
    u.status === "active" ? actionButton(page, "Send reset link", async () => delivered(await api.admin.sendReset(u.email), "Reset link")) : null,
    self
      ? null
      : u.isAdmin
        ? actionButton(page, "Remove admin", async () => (await api.admin.setAdmin(u.email, false), `${u.email} is no longer a server admin.`))
        : actionButton(page, "Make admin", async () => (await api.admin.setAdmin(u.email, true), `${u.email} is a server admin.`)),
    self
      ? null
      : u.disabled
        ? actionButton(page, "Enable", async () => (await api.admin.enable(u.email), `${u.email} can sign in again.`))
        : actionButton(page, "Disable", async () => (await api.admin.disable(u.email), `${u.email} can't sign in any more; their sessions and tokens are closed.`), "danger"),
  ].filter((b): b is HTMLButtonElement => !!b);
}

const nameOf = (p: Person) => p.name || p.email;

function personCell(page: Page, p: Person): HTMLElement {
  return h(
    "div",
    { class: "person-cell" },
    avatar(),
    h(
      "div",
      {},
      h("a", { href: hrefs.person(p.id) }, h("strong", {}, nameOf(p))),
      p.id === page.me.user.id ? h("span", { class: "muted" }, " (you)") : null,
      p.name ? h("div", { class: "muted small" }, p.email) : null,
    ),
  );
}

function workspacesCell(p: Person): HTMLElement {
  const names = p.workspaces.map((x) => x.w.name);
  if (!names.length) return h("span", { class: "muted" }, "—");
  return h("span", { class: "muted small" }, names.slice(0, 3).join(", "), names.length > 3 ? ` +${names.length - 3}` : "");
}

function inviteForm(page: Page): HTMLElement {
  const email = h("input", { id: "invite-email", name: "email", type: "email", autocomplete: "off", required: true });
  const name = h("input", { id: "invite-name", name: "name", autocomplete: "off" });
  const admin = h("input", { id: "invite-admin", name: "admin", type: "checkbox", value: "yes" });
  const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Invite");
  const f = h(
    "form",
    { class: "inline-form" },
    h("label", { for: "invite-email" }, "Email", email),
    h("label", { for: "invite-name" }, "Name", name),
    h("label", { class: "check", for: "invite-admin" }, admin, "Server admin"),
    submit,
  );
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    submit.disabled = true;
    const n = name.value.trim();
    await act(page.signal, page.redraw, async () =>
      delivered(await api.admin.invite({ email: email.value.trim(), ...(n ? { name: n } : {}), ...(admin.checked ? { admin: true } : {}) }), "Invitation"),
    );
  });
  return section(
    "Invite someone",
    h("p", { class: "muted small" }, "They get a link to set their password: by mail, or here for you to pass on if there is no mail."),
    f,
    cliLine("fontego admin users invite EMAIL --name NAME"),
  );
}

/** What is typed in the filter, kept while the page is drawn again */
let query = "";

export async function renderPeople(page: Page, invite: boolean) {
  const admin = page.me.user.isAdmin;
  const people = await loadPeople(page.me, await page.workspaces(), page.signal);
  if (page.signal.aborted) return;
  document.title = `People · ${page.appName}`;
  const rows = people.map((p): Cell[] => {
    if (!admin || !p.account) return [personCell(page, p), workspacesCell(p)];
    const u = p.account;
    return [personCell(page, p), statusBadge(u), u.isAdmin ? "Admin" : "", u.lastActiveAt ? relativeTime(u.lastActiveAt) : "", workspacesCell(p), h("div", { class: "actions" }, personActions(page, u))];
  });
  const list = h(
    "div",
    { class: "people-table" },
    table(admin ? ["Person", "Status", "Role", "Last active", "Workspaces", ""] : ["Person", "Workspaces you share"], rows, "Nobody yet."),
  );
  const filter = h("input", { class: "filter", type: "search", id: "people-filter", placeholder: "Filter by name or email", "aria-label": "Filter people", autocomplete: "off", value: query });
  const apply = () => {
    const t = query.toLowerCase();
    list.querySelectorAll<HTMLElement>("tbody tr").forEach((tr) => (tr.hidden = !!t && !tr.textContent!.toLowerCase().includes(t)));
  };
  filter.addEventListener("input", () => {
    query = filter.value;
    apply();
  });
  apply();
  const { main } = page;
  clear(main);
  append(main, [
    h(
      "div",
      { class: "page-head" },
      h(
        "div",
        {},
        h("h1", {}, "People"),
        h(
          "p",
          { class: "muted" },
          admin ? [`${plural(people.length, "account")} in this Fontego. Everything here is also in `, h("code", {}, "fontego admin users"), "."] : "Everyone you share a workspace with.",
        ),
      ),
      filter,
    ),
    takeNotice(),
    h(
      "div",
      { class: "admin-body flush" },
      admin ? inviteForm(page) : null,
      section(admin ? "People" : null, list, admin ? null : h("p", { class: "muted small" }, "Only a server admin invites new people.")),
    ),
  ]);
  if (invite && admin) document.getElementById("invite-email")?.focus();
}

/** Typed again to delete an account, so it isn't done by a slip */
let deleting: number | null = null;

function deleteZone(page: Page, u: UserSummary): HTMLElement {
  const open = deleting === u.id;
  const toggle = h("button", { class: "small-button pressable danger", type: "button" }, open ? "Close" : "Delete…");
  toggle.addEventListener("click", () => {
    deleting = open ? null : u.id;
    void page.redraw().then(() => document.getElementById("del-confirm")?.focus());
  });
  let confirmForm: HTMLElement | null = null;
  if (open) {
    const typed = h("input", { id: "del-confirm", name: "confirm", autocomplete: "off", spellcheck: "false", placeholder: u.email, required: true });
    const submit = h("button", { class: "small-button danger-solid pressable", type: "submit" }, "Delete for good");
    const f = h("form", { class: "inline-form" }, h("label", { for: "del-confirm" }, `Type ${u.email} to confirm`, typed), submit);
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (typed.value.trim().toLowerCase() !== u.email.toLowerCase()) {
        typed.setCustomValidity(`Type ${u.email} exactly.`);
        typed.reportValidity();
        return;
      }
      submit.disabled = true;
      try {
        await api.admin.remove(u.email);
      } catch (err) {
        if (page.signal.aborted) return;
        setNotice({ ok: false, content: messageOf(err) });
        return page.redraw();
      }
      deleting = null;
      forgetPeople();
      // Its page is gone: the notice shows on People
      setNotice({ ok: true, content: `${u.email} no longer has an account here.` });
      location.hash = hrefs.people();
    });
    typed.addEventListener("input", () => typed.setCustomValidity(""));
    confirmForm = h("div", {}, f);
  }
  return section(
    "Delete",
    h(
      "div",
      { class: "danger-zone" },
      h(
        "div",
        {},
        h("div", {}, h("strong", {}, "Delete this account"), h("p", { class: "muted small" }, "Their sessions, tokens and memberships go too. What they wrote stays in the history.")),
        toggle,
      ),
      confirmForm,
    ),
    cliLine(`fontego admin users remove ${u.email} --yes`),
  );
}

export async function renderPerson(page: Page, id: number) {
  const admin = page.me.user.isAdmin;
  const people = await loadPeople(page.me, await page.workspaces(), page.signal);
  if (page.signal.aborted) return;
  const p = people.find((x) => x.id === id);
  const { main } = page;
  if (!p) {
    document.title = `People · ${page.appName}`;
    clear(main);
    main.appendChild(notFound("This person has no account here, or it was removed."));
    return;
  }
  if (deleting !== null && deleting !== p.id) deleting = null;
  const u = admin ? p.account : undefined;
  const [sessions, recent] = await Promise.all([
    u ? api.admin.sessions(page.signal).then((l) => l.filter((s) => s.user.email === u.email)) : Promise.resolve([]),
    changesIn(
      p.workspaces.map((x) => x.w),
      30,
      page.signal,
    ).then((r) => r.events.filter((e) => e.x.author.email.toLowerCase() === p.email.toLowerCase()).slice(0, 5)),
  ]);
  if (page.signal.aborted) return;
  document.title = `${nameOf(p)} · ${page.appName}`;
  const self = p.id === page.me.user.id;
  clear(main);
  append(main, [
    h(
      "div",
      { class: "person-head" },
      h("nav", { class: "crumbs", "aria-label": "Breadcrumb" }, h("a", { href: hrefs.people() }, "People"), h("span", { class: "sep" }, "/"), nameOf(p)),
      h("div", { class: "person-cell" }, avatar("lg"), h("div", {}, h("h1", {}, nameOf(p)), p.name ? h("div", { class: "muted" }, p.email) : null)),
      h(
        "div",
        { class: "badges" },
        u ? statusBadge(u) : null,
        u?.isAdmin ? h("span", { class: "badge" }, "Server admin") : null,
        u?.lastActiveAt ? h("span", { class: "muted small" }, `Last active ${relativeTime(u.lastActiveAt)}`) : null,
      ),
      u ? h("div", { class: "actions" }, personActions(page, u)) : null,
    ),
    takeNotice(),
    h(
      "div",
      { class: "admin-body flush" },
      section(
        admin ? "Workspaces" : "Workspaces you share",
        table(
          ["Workspace", "Role"],
          p.workspaces.map(({ w, role }) => [h("a", { href: workspaceHref({ slug: w.slug, path: null, search: null, tab: "access", only: false }) }, w.name), ROLE_TEXT[role]]),
          "None yet.",
        ),
      ),
      u && sessions.length ? section("Signed in on", sessionsTable(sessions, page.me, (action) => act(page.signal, page.redraw, action))) : null,
      recent.length ? section("Recent changes", eventList(recent)) : null,
      u && !self ? deleteZone(page, u) : null,
    ),
  ]);
}
