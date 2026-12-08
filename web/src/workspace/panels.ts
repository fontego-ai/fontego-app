// The tabs on the right of a workspace: About, Activity, Conversations (conversations.ts), Access, Security and Settings
// (for those who manage it).
// Every form here calls the same route as the command in the line under it.

import type { Role } from "../../../core/src/schemas.ts";
import { MAX_TAGS } from "../../../core/src/tags.ts";
import { MAX_INSTRUCTIONS, normalizeInstructions } from "../../../core/src/instructions.ts";
import type { CategoriesResponse, FolderInfo, HistoryRemoval, HistoryRemovalStatus, Member, PathRule } from "../../../core/src/types.ts";
import { api } from "../api.ts";
import { clear, h, relativeTime } from "../dom.ts";
import { activityQuery, agentMark, feed, firstLine, type FeedFilter, type FeedList } from "../feed.ts";
import { hereMark } from "../here.ts";
import { hrefs } from "../routes.ts";
import { avatar, button, categoryControl, cliLine, dateText, dateTimeText, messageOf, ROLE_CAN, roleSpan, section } from "../ui.ts";
import { conversationsTab } from "./conversations.ts";
import { fileCount } from "./explorer.ts";
import { iconPicker, tagEditor } from "./icon-tags.ts";
import { manages, type WorkspaceContext } from "./views.ts";

export interface PanelData {
  members: Member[];
  /** The instance's list of categories, or the ones in use, offered when changing this one's */
  categories: CategoriesResponse;
  /** Its top-level folders with what goes in each, then the lines whose folder is gone */
  folders: FolderInfo[];
  /** The tags of the workspaces this person sees, the most used first: suggested when adding one */
  tagsInUse: string[];
}

/** As long as core's MAX_FOLDER_DESCRIPTION (the server checks it too) */
const MAX_FOLDER_DESCRIPTION = 300;

const ROLES: Role[] = ["reader", "editor", "admin"];

function roleSelect(attrs: Record<string, string>, selected: Role): HTMLSelectElement {
  return h("select", attrs, ROLES.map((r) => h("option", { value: r, selected: r === selected }, r)));
}

// --- About ---

async function about(c: WorkspaceContext, d: PanelData, signal: AbortSignal): Promise<Node[]> {
  const recent = (await api.history(c.w.slug, { limit: "6" }, signal)).commits;
  const role = c.w.role;
  return [
    h(
      "div",
      { class: "side-block blk-access" },
      h("h2", {}, "Your access"),
      h("p", {}, roleSpan(role)),
      h("p", { class: "muted small" }, c.w.archivedAt ? "Archived: everyone reads it, nobody changes it." : role ? ROLE_CAN[role] : "You are not a member."),
    ),
    hereMark("about", c.w.slug),
    h(
      "div",
      { class: "side-block blk-recent" },
      h("h2", {}, "Recent changes", h("a", { href: c.href({ tab: "activity", only: false }) }, "All")),
      recent.length
        ? h(
            "ul",
            { class: "commits compact" },
            recent.map((x) =>
              h(
                "li",
                {},
                h("div", { class: "commit-msg", title: firstLine(x.message) }, firstLine(x.message)),
                h("div", { class: "commit-meta muted" }, agentMark(x), " · ", h("time", { datetime: x.date, title: new Date(x.date).toLocaleString() }, relativeTime(x.date))),
              ),
            ),
          )
        : h("p", { class: "muted small" }, "No changes yet."),
    ),
    h(
      "div",
      { class: "side-block blk-about" },
      h("h2", {}, "About"),
      h(
        "dl",
        { class: "frontmatter" },
        h("dt", {}, "category"),
        h("dd", {}, c.w.category || "—"),
        h("dt", {}, "tags"),
        h(
          "dd",
          {},
          c.w.tags.length ? h("span", { class: "tag-list" }, c.w.tags.map((t) => h("a", { class: "tag", href: hrefs.tag(t), title: `Workspaces with ${t}` }, t))) : "—",
        ),
        h("dt", {}, "for agents"),
        h(
          "dd",
          { title: "Its instructions for agents: every agent reads them before working here. Only its admins write them." },
          c.w.instructions.length
            ? h(
                "span",
                { class: "instruction-list" },
                c.w.instructions.map((p, i) => [i ? ", " : "", c.tree.files.some((n) => n.path === p) ? h("a", { href: c.href({ path: p, search: null }) }, h("code", {}, p)) : h("code", {}, p)]),
              )
            : "—",
        ),
        h("dt", {}, "id"),
        h("dd", {}, h("code", {}, c.w.slug)),
        h("dt", {}, "created"),
        h("dd", {}, dateText(c.w.createdAt)),
        h("dt", {}, "files"),
        h("dd", {}, String(fileCount(c.tree, ""))),
        h("dt", {}, "members"),
        h("dd", {}, h("a", { href: c.href({ tab: "access" }) }, String(d.members.length))),
      ),
    ),
  ];
}

// --- Activity: every change, newest first, by day; or only the open file's ---

const filters = new Map<string, FeedFilter>();
/** Changes come a page at a time: older ones with "Show older changes" */
const PAGE = 30;

/** The Activity tab drawn now, so changes that come in go on top of it (refreshPanel) */
let shownActivity: { slug: string; feed: FeedList } | null = null;

async function activity(c: WorkspaceContext, d: PanelData, signal: AbortSignal, navigate: (href: string) => void): Promise<Node[]> {
  const slug = c.w.slug;
  const only = c.loc.only && c.loc.path ? c.loc.path : null;
  const f = filters.get(slug) ?? { kind: "all", who: "", ws: "" };
  filters.set(slug, f);
  const shown = await feed(f, {
    // One file's history comes from /history, a page at a time: `fontego log` has no filters, so neither has the list
    load: only
      ? (_, cursor, s) => api.history(slug, { path: only, files: true, limit: String(PAGE), ...(cursor ? { cursor } : {}) }, s)
      : (f, cursor, s) => api.activity({ ...activityQuery(f, cursor), workspace: slug, files: "1", limit: String(PAGE) }, s),
    filters: !only,
    people: d.members.map((m): [string, string] => [String(m.userId), m.name || m.email]),
    // A file still in the workspace opens there
    fileHref: (_, path) => (c.tree.files.some((n) => n.path === path) ? c.href({ path, search: null }) : null),
    empty: only ? `Nobody has changed ${only} yet.` : "Changes show here as people and their agents make them.",
    signal,
    command: (f) =>
      [
        only ? `fontego log ${slug} ${only}` : `fontego activity --workspace ${slug}`,
        !only && f.kind !== "all" ? `--${f.kind}` : "",
        !only && f.who ? `--person ${d.members.find((m) => String(m.userId) === f.who)?.email ?? f.who}` : "",
        "--files",
      ]
        .filter(Boolean)
        .join(" "),
  });
  shownActivity = { slug, feed: shown };
  const { form, list } = shown;
  return [
    h(
      "div",
      { class: "history" },
      form,
      only
        ? h(
            "div",
            { class: "notice" },
            h("p", {}, "Only changes to ", h("code", {}, only), "."),
            h("div", { class: "actions" }, button("Show every file", () => navigate(c.href({ only: false })))),
          )
        : null,
      list,
    ),
  ];
}

/**
 * The workspace changed while its tab is open: Activity takes the new changes on top, marked New, and keeps its
 * filters; About is drawn again (it has nothing to type in). Access, Security and Settings stay as they are, so
 * nothing typed there is lost. False when the tab has nothing to bring up to date.
 */
export async function refreshPanel(c: WorkspaceContext): Promise<boolean> {
  const a = shownActivity;
  if (c.loc.tab !== "activity" || !a || a.slug !== c.w.slug) return c.loc.tab === "about";
  // The list stops by itself when the page goes
  await a.feed.refresh();
  return false;
}

// --- Access: the members, their roles, and adding someone ---

/** Under a member's name: whether they can sign in yet, or when they last came */
function memberLine(m: Member): string {
  if (m.status === "invited") return "Invited, no password yet";
  if (m.status === "disabled") return "Account disabled";
  return m.lastActiveAt ? `Active ${relativeTime(m.lastActiveAt)}` : m.email;
}

async function access(c: WorkspaceContext, d: PanelData, signal: AbortSignal): Promise<Node[]> {
  const slug = c.w.slug;
  const manage = manages(c);
  // Admins first, then editors, then readers
  const members = [...d.members].sort((a, b) => ROLES.indexOf(b.role) - ROLES.indexOf(a.role) || (a.name || a.email).localeCompare(b.name || b.email));
  // A workspace always keeps an admin who can sign in (the API refuses otherwise): the only one isn't offered a change
  const admins = members.filter((m) => m.role === "admin" && m.status !== "disabled");
  const onlyAdmin = admins.length === 1 ? admins[0]! : null;
  const items = members.map((m) => {
    const fixed = m === onlyAdmin;
    let roleCell: HTMLElement = h("span", { class: "muted" }, m.role);
    if (manage && !fixed) {
      const sel = roleSelect({ "aria-label": `Role of ${m.email}` }, m.role);
      sel.addEventListener("change", async () => {
        sel.disabled = true;
        try {
          await api.admin.setMember(slug, m.userId, sel.value);
          c.done({ ok: true, content: `${m.email} is ${sel.value} in ${slug}.` }, { changed: true });
        } catch (e) {
          c.done({ ok: false, content: messageOf(e) });
        }
      });
      roleCell = sel;
    }
    return h(
      "li",
      {},
      h(
        "div",
        { class: "person-cell" },
        avatar(m),
        h(
          "div",
          {},
          h("a", { href: hrefs.person(m.userId) }, h("strong", {}, m.name || m.email)),
          m.email === c.meEmail ? h("span", { class: "muted" }, " (you)") : null,
          h("div", { class: "muted small" }, memberLine(m)),
        ),
      ),
      roleCell,
      manage && !fixed
        ? button(
            "Remove",
            async (b) => {
              b.disabled = true;
              try {
                await api.admin.removeMember(slug, m.userId);
                c.done({ ok: true, content: `${m.email} is no longer in ${slug}. Their synced folder stays on their computer but stops syncing.` }, { changed: true });
              } catch (e) {
                c.done({ ok: false, content: messageOf(e) });
              }
            },
            "danger",
          )
        : h("span", {}),
    );
  });
  let add: HTMLElement | null = null;
  if (manage) {
    // Everyone with an account, to pick from; if People can't be read, the address can still be typed
    const people = await api.people(signal).catch(() => []);
    signal.throwIfAborted();
    const email = h("input", { id: "add-email", name: "email", type: "email", autocomplete: "off", required: true, list: people.length ? "add-people" : null });
    const role = roleSelect({ id: "add-role", name: "role" }, "editor");
    const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Add");
    const options = people.length
      ? h("datalist", { id: "add-people" }, people.filter((p) => p.status !== "disabled" && !d.members.some((m) => m.userId === p.id)).map((p) => h("option", { value: p.email }, p.name || p.email)))
      : null;
    const form = h("form", { class: "inline-form" }, h("label", { for: "add-email" }, "Email of someone with an account", email, options), h("label", { for: "add-role" }, "Role", role), submit);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const who = email.value.trim().toLowerCase();
      submit.disabled = true;
      try {
        await api.admin.setMember(slug, who, role.value);
        c.done({ ok: true, content: `${who} is ${role.value} in ${slug}.` }, { changed: true });
      } catch (err) {
        c.done({ ok: false, content: messageOf(err) });
      }
    });
    add = section("Add someone", form, cliLine(`fontego members set ${slug} EMAIL ROLE`));
  }
  return [
    section(
      "Members",
      h("p", { class: "muted small" }, "Readers read it and keep a synced copy. Editors also change files. Admins also manage members and settings."),
      h("ul", { class: "member-list" }, items),
      manage && onlyAdmin
        ? h(
            "p",
            { class: "muted small only-admin" },
            `${onlyAdmin.name || onlyAdmin.email} is its only admin: to change their role or take them out, make someone else an admin first. A workspace always keeps one.`,
          )
        : null,
    ),
    add,
    !manage && !c.serverAdmin ? h("p", { class: "muted small" }, "Only the admins of this workspace add people, and only a server admin invites someone new.") : null,
  ].filter((x): x is HTMLElement => !!x);
}

// --- Security: the paths it protects and rejects, and the ones where both additions stay ---

const KIND_TITLE: Record<PathRule["kind"], string> = { protected: "Protected", rejected: "Rejected", union: "Both additions kept" };
const KIND_VERB: Record<PathRule["kind"], string> = { protected: "protect", rejected: "reject", union: "union" };
const KIND_TEXT: Record<PathRule["kind"], string> = {
  protected: "Only the admins of this workspace write these: the instructions, skills and settings that everyone’s agents follow.",
  rejected:
    "Nobody writes these, and synced folders don’t get them: by default, what could run code on the machines of everyone who syncs. Only a server admin changes this list.",
  union:
    "When two people add lines at the same place of one of these files at once, both additions stay, the one already here first, with no conflict copy. A line someone took out or changed still clashes, as anywhere else. For notes and logs that everyone adds to.",
};

function security(c: WorkspaceContext): Node[] {
  const slug = c.w.slug;
  const rules = c.rules.rules;
  const editable = (kind: PathRule["kind"]) => manages(c) && (kind !== "rejected" || c.serverAdmin);
  const own = (kind: PathRule["kind"]) => rules.some((r) => r.kind === kind && r.from === "workspace");
  const change = async (b: HTMLButtonElement | null, run: () => Promise<unknown>, said: string) => {
    if (b) b.disabled = true;
    try {
      await run();
      c.done({ ok: true, content: said }, { changed: true });
    } catch (e) {
      c.done({ ok: false, content: messageOf(e) });
    }
  };
  const block = (kind: PathRule["kind"]) =>
    section(
      KIND_TITLE[kind],
      h("p", { class: "muted small" }, KIND_TEXT[kind]),
      kind === "union" ? null : h("p", { class: "muted small" }, own(kind) ? "This workspace’s own list." : "The instance’s default list."),
      rules.some((r) => r.kind === kind)
        ? h(
            "ul",
            { class: "pattern-list-ul" },
            rules
              .filter((r) => r.kind === kind)
              .map((r) =>
                h(
                  "li",
                  {},
                  h("code", {}, r.pattern),
                  editable(kind)
                    ? button(
                        "Remove",
                        (b) => change(b, () => api.admin.setPath(slug, kind, r.pattern, false), `${r.pattern} is no longer ${kind} in ${slug}.`),
                        "danger",
                      )
                    : null,
                ),
              ),
          )
        : h("p", { class: "muted small" }, "Nothing."),
    );
  let add: HTMLElement | null = null;
  if (manages(c)) {
    const kind = h(
      "select",
      { id: "p-kind", name: "kind" },
      h("option", { value: "protected" }, KIND_TITLE.protected),
      c.serverAdmin ? h("option", { value: "rejected" }, KIND_TITLE.rejected) : null,
      h("option", { value: "union" }, KIND_TITLE.union),
    );
    const pattern = h("input", { id: "p-pattern", name: "pattern", placeholder: "**/AGENTS.md", autocomplete: "off", spellcheck: "false", required: true });
    const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Add");
    const form = h("form", { class: "inline-form" }, h("label", { for: "p-kind" }, "Kind", kind), h("label", { for: "p-pattern" }, "Pattern", pattern), submit);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const k = kind.value as PathRule["kind"];
      const g = pattern.value.trim();
      void change(submit, () => api.admin.setPath(slug, k, g, true), `${g} is ${k} in ${slug}.`);
    });
    const commandFor = (k: PathRule["kind"]) => cliLine(`fontego workspace paths ${KIND_VERB[k]} ${slug} PATTERN`);
    let command = commandFor("protected");
    const back = own("protected") || (c.serverAdmin && own("rejected"));
    add = section(
      "Add a path",
      h("p", { class: "muted small" }, "The whole path from the top; * inside a name, ** for any number of folders; case doesn’t count."),
      form,
      back
        ? h(
            "div",
            { class: "actions" },
            button("Back to the instance’s lists", (b) =>
              change(b, () => api.admin.resetPaths(slug, c.serverAdmin ? undefined : "protected"), `${slug} follows the instance’s lists again.`),
            ),
          )
        : null,
      command,
    );
    kind.addEventListener("change", () => command.replaceWith((command = commandFor(kind.value as PathRule["kind"]))));
  }
  return [
    h("p", { class: "muted small" }, "Every member reads every file; what someone shouldn’t see goes in another workspace. Editors and admins change every file except the protected and rejected ones."),
    block("protected"),
    block("rejected"),
    block("union"),
    ...(add ? [add] : []),
  ];
}

// --- Settings › Top folders: one line for each, on its tile, so people and agents know what goes where ---

/** Saves each line that changed, one by one; says which were saved if one fails. */
async function saveFolderLines(c: WorkspaceContext, rows: Array<{ path: string; before: string; input: HTMLInputElement }>, submit: HTMLButtonElement) {
  const changed = rows.map((r) => ({ ...r, after: r.input.value.trim() })).filter((r) => r.after !== r.before);
  if (!changed.length) return c.done({ ok: true, content: "Nothing changed." });
  submit.disabled = true;
  const saved: string[] = [];
  for (const r of changed) {
    try {
      if (r.after) await api.describeFolder(c.w.slug, r.path, r.after);
      else await api.undescribeFolder(c.w.slug, r.path);
      saved.push(`${r.path}/`);
    } catch (e) {
      const before = saved.length ? `Saved ${saved.join(", ")}; ` : "";
      return c.done({ ok: false, content: `${before}couldn't save ${r.path}/: ${messageOf(e)}` }, { changed: saved.length > 0 });
    }
  }
  c.done({ ok: true, content: changed.length === 1 ? `Saved what goes in ${changed[0]!.path}/.` : "Folder descriptions saved." }, { changed: true });
}

function topFolders(c: WorkspaceContext, d: PanelData): HTMLElement | null {
  const slug = c.w.slug;
  // Hidden folders (.agents, .claude…) only when someone gave them a line already, from the CLI
  const shown = d.folders.filter((f) => f.exists && (!f.path.startsWith(".") || f.description));
  const gone = d.folders.filter((f) => !f.exists);
  if (!shown.length && !gone.length) return null;
  const rows = shown.map((f, i) => ({
    path: f.path,
    before: f.description ?? "",
    input: h("input", {
      id: `fd-${i}`,
      name: `folder-${f.path}`,
      value: f.description ?? "",
      placeholder: "What goes in this folder",
      autocomplete: "off",
      maxlength: String(MAX_FOLDER_DESCRIPTION),
    }),
  }));
  const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Save");
  const form = h(
    "form",
    { class: "settings-form folders-form" },
    rows.map((r) => h("div", { class: "setting" }, h("label", { for: r.input.id }, h("code", {}, `${r.path}/`)), r.input, h("div", { class: "setting-actions" }))),
    h("div", { class: "setting-save" }, submit),
  );
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void saveFolderLines(c, rows, submit);
  });
  const goneList = gone.length
    ? [
        h("p", { class: "muted small" }, "No longer in the workspace: their folder was moved or deleted. A line comes back with its folder; remove the ones you don't need."),
        h(
          "ul",
          { class: "pattern-list-ul gone-folders" },
          gone.map((f) =>
            h(
              "li",
              {},
              h("span", {}, h("code", {}, `${f.path}/`), " ", h("span", { class: "muted small" }, f.description ?? "")),
              button(
                "Remove",
                async (b) => {
                  b.disabled = true;
                  try {
                    await api.undescribeFolder(slug, f.path);
                    c.done({ ok: true, content: `The line of ${f.path}/ is gone.` }, { changed: true });
                  } catch (e) {
                    c.done({ ok: false, content: messageOf(e) });
                  }
                },
                "danger",
              ),
            ),
          ),
        ),
      ]
    : [];
  return section(
    "Top folders",
    h("p", { class: "muted small" }, "A line for each top-level folder. It shows on its tile, so people and agents know what goes where."),
    rows.length ? form : null,
    goneList,
    cliLine(`fontego workspace folders set ${slug} FOLDER "WHAT GOES IN IT"`),
  );
}

// --- Settings › Instructions for agents: the files every agent reads before working here (core's instructions.ts) ---

function instructionsSection(c: WorkspaceContext): Node {
  const slug = c.w.slug;
  const box = h("textarea", { id: "s-instructions", name: "instructions", rows: "3", placeholder: "AGENTS.md", "aria-describedby": "s-instructions-hint" });
  box.value = c.w.instructions.join("\n");
  const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Save");
  const form = h(
    "form",
    { class: "settings-form" },
    h(
      "div",
      { class: "setting" },
      h("label", { for: "s-instructions" }, "Files"),
      box,
      h("div", { class: "setting-actions" }),
      h(
        "p",
        { class: "muted small setting-hint", id: "s-instructions-hint" },
        `One path per line, in the order to read them; up to ${MAX_INSTRUCTIONS}. Each becomes protected: only admins write it. Read a file before you name it.`,
      ),
    ),
    h("div", { class: "setting-save" }, submit),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const r = normalizeInstructions(box.value);
    if ("problem" in r) return c.done({ ok: false, content: r.problem });
    if (r.paths.join("\n") === c.w.instructions.join("\n")) return c.done({ ok: true, content: "Nothing changed." });
    submit.disabled = true;
    try {
      await api.admin.editWorkspace(slug, { instructions: r.paths });
      c.done({ ok: true, content: `Updated ${slug}.` }, { changed: true });
    } catch (err) {
      c.done({ ok: false, content: messageOf(err) });
    }
  });
  return section(
    "Instructions for agents",
    h("p", { class: "muted small" }, "Files every agent reads before working here, from a synced folder or an app such as claude.ai: the rules of this workspace."),
    form,
    cliLine(`fontego workspace edit ${slug} --instructions "AGENTS.md, GUIDE.md"`),
  );
}

// --- Settings: its name, category and description; archiving and deleting it (server admins) ---

let deleting: string | null = null;

function settings(c: WorkspaceContext, d: PanelData, redraw: () => void): Node[] {
  const slug = c.w.slug;
  const parts: Node[] = [];
  if (!c.w.archivedAt) {
    const name = h("input", { id: "s-name", name: "name", value: c.w.name, autocomplete: "off", required: true });
    const { control: category, extra: cats } = categoryControl("s-cat", d.categories, c.w.category);
    const description = h("textarea", { id: "s-desc", name: "description", rows: "2" });
    description.value = c.w.description;
    const icon = iconPicker("s", c.w.icon);
    const tags = tagEditor("s", c.w.tags, d.tagsInUse);
    const row = (id: string, label: string, control: HTMLElement, hint?: string) =>
      h("div", { class: "setting" }, h("label", { for: id }, label), control, h("div", { class: "setting-actions" }), hint ? h("p", { class: "muted small setting-hint" }, hint) : null);
    const submit = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Save");
    const form = h(
      "form",
      { class: "settings-form" },
      row("s-name", "Name", name),
      row("s-cat", "Category", category),
      cats,
      row("s-desc", "Description", description, "One or two lines; it shows on the workspace card."),
      icon.row,
      tags.row,
      row("s-id", "Id", h("input", { id: "s-id", value: slug, disabled: true }), "It can’t change: synced folders and links use it."),
      h("div", { class: "setting-save" }, submit),
    );
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!tags.addTyped()) return;
      if (tags.list.length > MAX_TAGS) return c.done({ ok: false, content: `A workspace takes up to ${MAX_TAGS} tags, and these are ${tags.list.length}. Take some away.` });
      // The icon and the tags go only when they changed here, so a tag someone added meanwhile
      // (fontego workspace tag) isn't taken away by saving the name
      const iconChanged = icon.value() !== c.w.icon;
      const tagsChanged = tags.list.join(",") !== c.w.tags.join(",");
      const next = {
        name: name.value.trim(),
        category: category.value.trim(),
        description: description.value.trim(),
        ...(iconChanged ? { icon: icon.value() } : {}),
        ...(tagsChanged ? { tags: [...tags.list] } : {}),
      };
      const same = next.name === c.w.name && next.category === c.w.category && next.description === c.w.description && !iconChanged && !tagsChanged;
      if (same) return c.done({ ok: true, content: "Nothing changed." });
      submit.disabled = true;
      try {
        await api.admin.editWorkspace(slug, next);
        c.done({ ok: true, content: `Updated ${slug}.` }, { changed: true });
      } catch (err) {
        c.done({ ok: false, content: messageOf(err) });
      }
    });
    parts.push(section("General", form, cliLine(`fontego workspace edit ${slug} --name NAME --category CATEGORY --description TEXT --icon ICON --tags "TAG, TAG"`)));
    parts.push(instructionsSection(c));
    const folders = topFolders(c, d);
    if (folders) parts.push(folders);
  }
  if (c.serverAdmin) parts.push(historySection(c, redraw));
  if (!c.serverAdmin) {
    parts.push(section("Archive and delete", h("p", { class: "muted small" }, "Only a server admin can archive or delete a workspace.")));
  } else if (!c.w.archivedAt) {
    parts.push(
      section(
        "Archive and delete",
        h(
          "div",
          { class: "danger-zone" },
          h(
            "div",
            {},
            h("div", {}, h("strong", {}, "Archive"), h("p", { class: "muted small" }, "Out of everyone’s lists, and read-only until you bring it back.")),
            button("Archive", async (b) => {
              b.disabled = true;
              try {
                await api.admin.archive(slug);
                c.done({ ok: true, content: `${slug} is archived: out of everyone's lists, and read-only until you bring it back.` }, { changed: true });
              } catch (e) {
                c.done({ ok: false, content: messageOf(e) });
              }
            }),
          ),
          h(
            "div",
            {},
            h("div", {}, h("strong", {}, "Delete"), h("p", { class: "muted small" }, "Only an archived workspace can be deleted.")),
            h("button", { class: "small-button", type: "button", disabled: true }, "Delete…"),
          ),
        ),
        cliLine(`fontego admin workspaces archive ${slug}`),
      ),
    );
  } else {
    const open = deleting === slug;
    let confirmForm: HTMLElement | null = null;
    if (open) {
      const typed = h("input", { id: "del-confirm", name: "confirm", placeholder: slug, autocomplete: "off", "aria-label": `Type ${slug} to confirm` });
      const submit = h("button", { class: "small-button danger-solid pressable", type: "submit" }, "Delete for good");
      confirmForm = h("form", { class: "inline-form" }, h("label", { for: "del-confirm" }, `Type ${slug} to confirm`, typed), submit);
      confirmForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        submit.disabled = true;
        try {
          await api.admin.deleteWorkspace(slug, typed.value.trim());
          deleting = null;
          c.done({ ok: true, content: `Workspace ${slug} deleted for good.` }, { changed: true, go: hrefs.home() });
        } catch (err) {
          c.done({ ok: false, content: messageOf(err) });
        }
      });
      setTimeout(() => typed.focus(), 0);
    }
    parts.push(
      section(
        "Delete",
        h(
          "div",
          { class: "danger-zone" },
          h(
            "div",
            {},
            h(
              "div",
              {},
              h("strong", {}, `Delete ${slug} for good`),
              h("p", { class: "muted small" }, "Its files, its whole history and its members go, and can’t come back. Folders synced on people’s machines keep their copy."),
            ),
            button(open ? "Close" : "Delete…", () => {
              deleting = open ? null : slug;
              redraw();
            }, "danger"),
          ),
          confirmForm ? h("div", {}, confirmForm) : null,
        ),
        cliLine(`fontego admin workspaces delete ${slug} --confirm ${slug}`),
      ),
    );
  }
  return parts;
}

// --- Settings › Remove from the history (server admins) ---

/** What is being taken out, kept while the page draws again: the paths typed and what the server said it would take */
let removing: { slug: string; paths: string; plan: HistoryRemoval | null; keepDays: string } | null = null;
/** The undo or the drop of a copy asked for once, waiting for the second click */
let armed: string | null = null;

const REMOVAL_STATUS: Record<HistoryRemovalStatus, string> = {
  check: "Not done",
  running: "Running",
  freeing: "Freeing the space",
  done: "Done",
  failed: "Failed",
  undoing: "Being undone",
  undone: "Undone",
};

/**
 * Taking files or folders out of every commit, for good: the paths, what it would take (nothing is done until the
 * workspace's id is typed), and the removals before, with their undo while the copy from before is kept.
 */
function historySection(c: WorkspaceContext, redraw: () => void): Node {
  const slug = c.w.slug;
  const draft = removing?.slug === slug ? removing : (removing = { slug, paths: "", plan: null, keepDays: "7" });
  const paths = h("textarea", { id: "rh-paths", name: "paths", rows: "2", placeholder: "config/secrets.env\nprivate/", autocomplete: "off", spellcheck: "false" });
  paths.value = draft.paths;
  const asked = () => paths.value.split("\n").map((p) => p.trim()).filter(Boolean);
  const check = h("button", { class: "small-button pressable", type: "submit" }, "See what it would take");
  const form = h(
    "form",
    { class: "settings-form" },
    h("div", { class: "setting" }, h("label", { for: "rh-paths" }, "Files or folders, one a line"), paths, h("div", { class: "setting-actions" })),
    h("div", { class: "setting-save" }, check),
  );
  let plan: HTMLElement | null = null;
  // What it would take was for the paths as they were: typing anything else asks again
  paths.addEventListener("input", () => {
    draft.paths = paths.value;
    if (!draft.plan) return;
    draft.plan = null;
    plan?.remove();
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const list = asked();
    if (!list.length) return c.done({ ok: false, content: "Name at least one file or folder." });
    check.disabled = true;
    try {
      draft.plan = await api.admin.checkRemoval(slug, list);
      redraw();
    } catch (err) {
      check.disabled = false;
      c.done({ ok: false, content: messageOf(err) });
    }
  });
  if (draft.plan) {
    const p = draft.plan;
    const typed = h("input", { id: "rh-confirm", name: "confirm", placeholder: slug, autocomplete: "off" });
    const days = h("input", { id: "rh-days", name: "keepDays", type: "number", min: "0", max: "30", step: "1", value: draft.keepDays });
    days.addEventListener("input", () => (draft.keepDays = days.value));
    const go = h("button", { class: "small-button danger-solid pressable", type: "submit" }, "Take them out of every commit");
    const doIt = h(
      "form",
      { class: "inline-form" },
      h("label", { for: "rh-days" }, "Keep a copy to undo it (days)", days),
      h("label", { for: "rh-confirm" }, `Type ${slug} to do it`, typed),
      go,
    );
    doIt.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (typed.value.trim() !== slug) return c.done({ ok: false, content: `That isn't ${slug}: nothing changed.` });
      go.disabled = true;
      try {
        const r = await api.admin.removeFromHistory(slug, p.paths, Number(days.value || "0"));
        removing = null;
        c.done({ ok: r.status !== "failed", content: r.summary }, { changed: true });
      } catch (err) {
        go.disabled = false;
        c.done({ ok: false, content: messageOf(err) });
      }
    });
    plan = h(
      "div",
      { class: "danger-zone removal-plan" },
      h(
        "div",
        {},
        h(
          "div",
          {},
          h("p", {}, p.summary),
          p.missing.length ? h("p", { class: "muted small" }, `Not in its history, so nothing of them: ${p.missing.join(", ")}`) : null,
          p.sample.length ? h("p", { class: "muted small" }, `Some of the files: ${p.sample.join(", ")}`) : null,
          h("p", { class: "muted small" }, "Every commit from the first that had them on gets a new id. Copies synced on people’s machines keep their files of them, never sent again."),
        ),
      ),
      h("div", {}, doIt),
    );
    setTimeout(() => typed.focus(), 0);
  }
  const done = h("div", { class: "removals" }, h("p", { class: "muted small" }, "Reading what was taken out before…"));
  void api.admin.removals(slug).then(
    (list) => done.replaceChildren(...removalRows(c, list, redraw)),
    (err) => done.replaceChildren(h("p", { class: "muted small" }, messageOf(err))),
  );
  const shownPaths = asked().length ? asked().map((x) => (/^[\w./@%+=:,-]+$/.test(x) ? x : `'${x.replace(/'/g, `'\\''`)}'`)).join(" ") : "PATH...";
  return section(
    "Remove from the history",
    h("p", { class: "muted small" }, "Takes files or folders out of every commit, for good: a secret, or what should never have gone in. Nobody can write meanwhile."),
    form,
    plan,
    done,
    cliLine(`fontego admin history remove ${slug} ${shownPaths} --check`),
  );
}

function removalRows(c: WorkspaceContext, list: HistoryRemoval[], redraw: () => void): Node[] {
  if (!list.length) return [h("p", { class: "muted small" }, "Nothing was ever taken out of its history.")];
  const slug = c.w.slug;
  const twice = (key: string, first: string, then: string, act: (b: HTMLButtonElement) => Promise<HistoryRemoval>) =>
    armed === key
      ? button(then, async (b) => {
          b.disabled = true;
          try {
            const r = await act(b);
            armed = null;
            c.done({ ok: r.status !== "failed", content: r.summary }, { changed: true });
          } catch (err) {
            armed = null;
            c.done({ ok: false, content: messageOf(err) });
          }
        }, "danger-solid")
      : button(first, () => {
          armed = key;
          redraw();
        }, "danger");
  return list.map((r) => {
    const who = r.by ? r.by.name || r.by.email : "someone no longer here";
    const when = r.at ? dateTimeText(r.at) : "";
    return h(
      "div",
      { class: "removal" },
      h(
        "div",
        {},
        h("strong", {}, `${r.id}. ${REMOVAL_STATUS[r.status]}`),
        h("p", { class: "small" }, r.summary),
        h("p", { class: "muted small" }, `By ${who}${when ? `, ${when}` : ""}.${r.copy ? ` The copy from before stays until ${dateText(r.copy.until)}.` : ""}`),
        r.error && r.status !== "failed" ? h("p", { class: "muted small" }, r.error) : null,
      ),
      h(
        "div",
        { class: "removal-actions" },
        r.undoable && r.id !== null ? twice(`${slug}:${r.id}:undo`, "Undo…", "Put them back", () => api.admin.undoRemoval(slug, r.id!)) : null,
        r.copy && r.status === "done" && r.id !== null ? twice(`${slug}:${r.id}:drop`, "Drop the copy…", "Drop it: no undo after", () => api.admin.dropRemovalCopy(slug, r.id!)) : null,
      ),
    );
  });
}

export const TAB_LABELS: Array<[WorkspaceContext["loc"]["tab"], string, string]> = [
  ["about", "About", "overview"],
  ["activity", "Activity", "history"],
  ["conversations", "Conversations", "agent"],
  ["access", "Access", "members"],
  ["security", "Security", "shield"],
  ["settings", "Settings", "settings"],
];

/** What a tab shows, for the open workspace */
export async function panel(c: WorkspaceContext, d: PanelData, signal: AbortSignal, navigate: (href: string) => void, redraw: () => void): Promise<Node[]> {
  switch (c.loc.tab) {
    case "activity":
      return activity(c, d, signal, navigate);
    case "conversations":
      return conversationsTab(c, signal);
    case "access":
      return access(c, d, signal);
    case "security":
      return security(c);
    case "settings":
      return settings(c, d, redraw);
    default:
      return about(c, d, signal);
  }
}

