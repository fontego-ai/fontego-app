// People, in the sidebar: everyone with an account in this Fontego, with the workspaces each shares with you; a server
// admin sees every account with its status and last activity, and invites, manages and removes people here. And one
// person's page: their workspaces, their recent changes and, for a server admin, where they are signed in and their
// name and email to change. People are named by id, which stays when their email changes.

import type { AccountEdit, AccountStatus, InvitationResult, Person, PersonDetail } from "../../core/src/types.ts";
import { sessionsTable } from "./admin.ts";
import { api, ApiError } from "./api.ts";
import { append, clear, h, relativeTime } from "./dom.ts";
import { newestChanges } from "./feed.ts";
import { setLiveView } from "./live.ts";
import { hrefs, workspaceHref } from "./routes.ts";
import { act, avatar, cliLine, copyable, messageOf, notFound, plural, ROLE_TEXT, keepNotice, section, setNotice, table, takeNotice, typedIn, type Cell, type Page } from "./ui.ts";

const byName = (a: Person, b: Person) => (a.name || a.email).localeCompare(b.name || b.email, undefined, { sensitivity: "base" });

let cache: Person[] | null = null;
/** The people from the last time they were read, for Jump to */
export const knownPeople = () => cache;
export const forgetPeople = () => (cache = null);

/** Everyone this person can see, in one call: every account for a server admin, every one that isn't disabled for anyone else */
export async function loadPeople(signal?: AbortSignal): Promise<Person[]> {
  const list = await api.people(signal);
  cache = [...list].sort(byName);
  return cache;
}

/** What a person's page shows of their account, to tell whether it changed */
const accountShown = (p: Person) => JSON.stringify([p.name, p.email, p.isAdmin, p.photoUrl, p.status ?? null]);

/** Their workspaces as this page shows them: archived ones stay in Archived, as on the home page */
const liveWorkspaces = (p: Person) => p.workspaces.filter((w) => !w.archivedAt);

const STATUS_TEXT: Record<AccountStatus, string> = { active: "Active", invited: "Invited", "no-password": "No password", disabled: "Disabled" };
const statusBadge = (status: AccountStatus) => h("span", { class: `badge ${status}` }, STATUS_TEXT[status]);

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
function personActions(page: Page, p: Person): HTMLButtonElement[] {
  const self = p.id === page.me.user.id;
  return [
    p.status === "invited" || p.status === "no-password" ? actionButton(page, "Resend invitation", async () => delivered(await api.admin.resend(p.id), "Invitation")) : null,
    p.status === "active" ? actionButton(page, "Send reset link", async () => delivered(await api.admin.sendReset(p.id), "Reset link")) : null,
    self
      ? null
      : p.isAdmin
        ? actionButton(page, "Remove admin", async () => (await api.admin.setAdmin(p.id, false), `${p.email} is no longer a server admin.`))
        : actionButton(page, "Make admin", async () => (await api.admin.setAdmin(p.id, true), `${p.email} is a server admin.`)),
    self
      ? null
      : p.status === "disabled"
        ? actionButton(page, "Enable", async () => (await api.admin.enable(p.id), `${p.email} can sign in again.`))
        : actionButton(page, "Disable", async () => (await api.admin.disable(p.id), `${p.email} can't sign in any more; their sessions and tokens are closed.`), "danger"),
  ].filter((b): b is HTMLButtonElement => !!b);
}

const nameOf = (p: Person) => p.name || p.email;

/** A server admin takes someone's photo away (never puts one): on their page, not in the list */
function removePhoto(page: Page, p: Person): HTMLButtonElement | null {
  if (!p.photoUrl) return null;
  return actionButton(page, "Remove photo", async () => {
    await api.admin.editUser(p.id, { photo: null });
    forgetPeople();
    if (p.id === page.me.user.id) page.setMe(await api.me());
    return `${p.email}'s photo is removed. Only they can put one again.`;
  });
}

function personCell(page: Page, p: Person): HTMLElement {
  return h(
    "div",
    { class: "person-cell" },
    avatar(p),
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
  const names = liveWorkspaces(p).map((w) => w.name);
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

/** The list of People: one row per account, with what a server admin manages */
function peopleTable(page: Page, people: Person[]): HTMLElement {
  const admin = page.me.user.isAdmin;
  const rows = people.map((p): Cell[] => {
    if (!admin || !p.status) return [personCell(page, p), workspacesCell(p)];
    return [
      personCell(page, p),
      statusBadge(p.status),
      p.isAdmin ? "Admin" : "",
      p.lastActiveAt ? relativeTime(p.lastActiveAt) : "",
      workspacesCell(p),
      h("div", { class: "actions" }, personActions(page, p)),
    ];
  });
  return table(admin ? ["Person", "Status", "Role", "Last active", "Workspaces", ""] : ["Person", "Workspaces you share"], rows, "Nobody yet.");
}

const peopleIntro = (admin: boolean, n: number): Array<Node | string> =>
  admin ? [`${plural(n, "account")} in this Fontego. Everything here is also in `, h("code", {}, "fontego admin users"), "."] : ["Everyone with an account in this Fontego."];

export async function renderPeople(page: Page, invite: boolean) {
  const admin = page.me.user.isAdmin;
  const people = await loadPeople(page.signal);
  if (page.signal.aborted) return;
  document.title = `People · ${page.appName}`;
  const list = h("div", { class: "people-table" }, peopleTable(page, people));
  const intro = h("p", { class: "muted" }, peopleIntro(admin, people.length));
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
    h("div", { class: "page-head" }, h("div", {}, h("h1", {}, "People"), intro), filter),
    takeNotice(),
    h(
      "div",
      { class: "admin-body flush" },
      admin ? inviteForm(page) : null,
      section(admin ? "People" : null, list, admin ? null : h("p", { class: "muted small" }, "Only a server admin invites new people.")),
    ),
  ]);
  if (invite && admin) document.getElementById("invite-email")?.focus();
  // Someone changed elsewhere (added, renamed, disabled, removed): the list again, in place; the filter, the invitation
  // being typed and the scroll stay as they are. One read at a time; a change while it reads reads again after it.
  let reading = false;
  let again = false;
  const reread = async () => {
    if (reading) return void (again = true);
    reading = true;
    try {
      do {
        again = false;
        const now = await loadPeople(page.signal);
        if (page.signal.aborted) return;
        clear(list);
        list.appendChild(peopleTable(page, now));
        clear(intro);
        append(intro, peopleIntro(admin, now.length));
        apply();
      } while (again);
    } catch {
      // the next change, or the next time the page is drawn, reads them again
    } finally {
      reading = false;
    }
  };
  setLiveView((c) => {
    if (c.people) void reread();
  });
}

/** Typed again to delete an account, so it isn't done by a slip */
let deleting: number | null = null;

function deleteZone(page: Page, u: Person): HTMLElement {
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
        await api.admin.remove(u.id);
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

/** What changing someone's email sent where: the notices, or a new invitation and its link to pass on */
function edited(r: AccountEdit): Node | string {
  const c = r.emailChange;
  if (!c) return `Saved: ${r.user.name || r.user.email}.`;
  const notices = [c.previousNotice, ...(c.newAddress.kind === "notice" ? [c.newAddress.delivery] : [])];
  const held = notices.find((d) => d.status === "held");
  return h(
    "div",
    {},
    h("p", {}, `Saved. They sign in with ${r.user.email} now, not ${c.previous}: links sent to the old address stopped working, and their sessions stay open.`),
    c.newAddress.kind === "invitation" ? delivered({ user: r.user, expiresAt: c.newAddress.expiresAt ?? "", delivery: c.newAddress.delivery }, "A new invitation") : null,
    h(
      "p",
      { class: "muted small" },
      held
        ? [`Not every notice went out (${held.reason}): they wait in `, h("a", { href: hrefs.admin("mail") }, "Admin › Mail"), "."]
        : c.newAddress.kind === "notice"
          ? "Both addresses were told by mail."
          : "The old address was told by mail.",
    ),
  );
}

/** A server admin changes someone's name and email, in place */
function editForm(page: Page, p: Person): HTMLElement {
  // An account invited without a name may stay so; one that has a name can't lose it (the API refuses an empty one)
  const name = h("input", { id: "edit-name", name: "name", autocomplete: "off", value: p.name, maxlength: 200, required: !!p.name });
  const email = h("input", { id: "edit-email", name: "email", type: "email", autocomplete: "off", spellcheck: "false", value: p.email, required: true });
  const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Save");
  const f = h("form", { class: "inline-form" }, h("label", { for: "edit-name" }, "Name", name), h("label", { for: "edit-email" }, "Email", email), submit);
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const change = {
      ...(name.value.trim() && name.value.trim() !== p.name ? { name: name.value.trim() } : {}),
      ...(email.value.trim() !== p.email ? { email: email.value.trim() } : {}),
    };
    submit.disabled = true;
    await act(page.signal, page.redraw, async () => {
      if (!Object.keys(change).length) return "Nothing changed.";
      const r = await api.admin.editUser(p.id, change);
      forgetPeople();
      // Their own account: the sidebar shows the new name or email
      if (p.id === page.me.user.id) page.setMe(await api.me());
      return edited(r);
    });
  });
  return section(
    "Name and email",
    h("p", { class: "muted small" }, "The email is what they sign in with. A new one gets a notice, and so does the old one; links sent to the old address stop working."),
    f,
    cliLine(`fontego admin users edit ${p.email} --name NAME --email EMAIL`),
  );
}

export async function renderPerson(page: Page, id: number) {
  const admin = page.me.user.isAdmin;
  let p: PersonDetail;
  try {
    p = await api.person(id, page.signal);
  } catch (e) {
    if (page.signal.aborted) return;
    if (!(e instanceof ApiError && e.status === 404)) throw e;
    // Removed, disabled (for anyone but a server admin) or never there: the same answer
    document.title = `People · ${page.appName}`;
    clear(page.main);
    page.main.appendChild(notFound("This person has no account here, or it was removed."));
    return;
  }
  if (deleting !== null && deleting !== p.id) deleting = null;
  const shared = liveWorkspaces(p);
  // Their last changes in what this person reads: the server tells them apart by the account each commit is from,
  // which stays when an email changes (GET /activity?person=, as `fontego activity --person`).
  const recentOf = (signal: AbortSignal) => api.activity({ person: String(p.id), files: "1", limit: "5" }, signal).then((r) => r.commits);
  const [first, workspaces] = await Promise.all([recentOf(page.signal), page.workspaces()]);
  const recent = newestChanges("Recent changes", first, { load: recentOf, workspaces, signal: page.signal });
  if (page.signal.aborted) return;
  document.title = `${nameOf(p)} · ${page.appName}`;
  const self = p.id === page.me.user.id;
  const sessions = (p.sessions ?? []).map((x) => ({ ...x, user: { email: p.email, name: p.name } }));
  const { main } = page;
  clear(main);
  append(main, [
    h(
      "div",
      { class: "person-head" },
      h("nav", { class: "crumbs", "aria-label": "Breadcrumb" }, h("a", { href: hrefs.people() }, "People"), h("span", { class: "sep" }, "/"), nameOf(p)),
      h("div", { class: "person-cell" }, avatar(p, "lg"), h("div", {}, h("h1", {}, nameOf(p)), p.name ? h("div", { class: "muted" }, p.email) : null)),
      h(
        "div",
        { class: "badges" },
        p.status ? statusBadge(p.status) : null,
        p.isAdmin ? h("span", { class: "badge" }, "Server admin") : null,
        p.lastActiveAt ? h("span", { class: "muted small" }, `Last active ${relativeTime(p.lastActiveAt)}`) : null,
      ),
      admin ? h("div", { class: "actions" }, removePhoto(page, p), personActions(page, p)) : null,
    ),
    takeNotice(),
    h(
      "div",
      { class: "admin-body flush" },
      section(
        admin ? "Workspaces" : "Workspaces you share",
        table(
          ["Workspace", "Role"],
          shared.map((w) => [h("a", { href: workspaceHref({ slug: w.slug, path: null, search: null, tab: "access", only: false }) }, w.name), ROLE_TEXT[w.role]]),
          "None yet.",
        ),
      ),
      admin && sessions.length ? section("Signed in on", sessionsTable(sessions, page.me, (action) => act(page.signal, page.redraw, action))) : null,
      recent.el,
      admin ? editForm(page, p) : null,
      admin && !self ? deleteZone(page, p) : null,
    ),
  ]);
  // A change of theirs that comes in goes on top of their recent changes, marked New; nothing else moves. Their account
  // changed elsewhere (renamed, disabled, removed): the page again, with the notice it shows, unless something is being
  // typed in it. A change this page made itself is already drawn: it reads the same, and nothing moves.
  setLiveView((c) => {
    if (c.commits.length) void recent.refresh();
    if (!c.people) return;
    void api.person(id, page.signal).then(
      (now) => accountShown(now) !== accountShown(p) && again(),
      (e) => e instanceof ApiError && e.status === 404 && again(),
    );
  });
  const again = () => {
    if (page.signal.aborted || typedIn(page.main)) return;
    keepNotice(page.main);
    void page.redraw();
  };
}
