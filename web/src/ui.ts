// Small pieces the pages share: buttons, copyable text, the CLI line under a form, where a category is chosen, the
// notice after an action, the empty picture of a person, and the floating panel a button opens.

import type { Role } from "../../core/src/schemas.ts";
import type { CategoriesResponse, ChangeBy, Me, PhotoUrl, WorkspaceInfo } from "../../core/src/types.ts";
import { ApiError } from "./api.ts";
import { append, h, icon, relativeTime } from "./dom.ts";

/** What a page of the sidebar (Activity, People, a person, Your account) gets to draw itself */
export interface Page {
  main: HTMLElement;
  appName: string;
  me: Me;
  /** Aborted when the person goes to another page */
  signal: AbortSignal;
  /** The workspaces this person sees; for a server admin, the archived ones too */
  workspaces: () => Promise<WorkspaceInfo[]>;
  /** The page again, where it was, after an action */
  redraw: () => Promise<void>;
  /** Who is signed in changed (their name or email): the sidebar, and the pages drawn from now on, show it */
  setMe: (me: Me) => void;
}

export const ROLE_TEXT: Record<Role, string> = { admin: "Admin", editor: "Editor", reader: "Reader" };
export const ROLE_CAN: Record<Role, string> = {
  reader: "You can read it and keep a synced copy.",
  editor: "You can read it, change files and keep a synced copy.",
  admin: "You can change files, members and settings.",
};

export const roleSpan = (role: Role | null) =>
  role ? h("span", { class: `role role-${role}` }, ROLE_TEXT[role]) : h("span", { class: "role role-none" }, "Not a member");

/**
 * Someone's photo, or the empty silhouette when they have none, never letters: the one piece every place that shows a
 * person uses. An agent gets null: it keeps its own mark, never its person's photo. A photo that doesn't load (one
 * removed since the page was drawn) gives way to the silhouette.
 */
export function avatar(who: { photoUrl: PhotoUrl } | null | undefined, size = ""): HTMLElement {
  const el = h("span", { class: `avatar ${size}`.trim(), "aria-hidden": "true" });
  if (!who?.photoUrl) {
    append(el, [icon("user")]);
    return el;
  }
  const img = h("img", { src: who.photoUrl, alt: "", loading: "lazy", decoding: "async" });
  img.addEventListener("error", () => img.replaceWith(icon("user")), { once: true });
  append(el, [img]);
  return el;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
export const dirname = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
export const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;

/** What a change says of who made it: a commit, a file's last change or a workspace's */
export interface MadeBy {
  author: { name: string; email: string };
  by?: ChangeBy;
}

/** The person (their account's name of today, else the commit's author), or their agent */
export function whoOf(c: MadeBy): string {
  const u = c.by?.user;
  const name = u ? u.name || u.email : c.author.name || c.author.email;
  return c.by?.agent ? `${firstName(name)}'s agent` : name;
}

/** Whether something is being typed in a part of the page: a field whose text isn't the one it was drawn with */
export const typedIn = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input:not([type=search]), textarea")].some((el) => el.value !== el.defaultValue);

export const messageOf = (e: unknown) => (e instanceof ApiError ? `${e.message}${e.hint ? ` ${e.hint}` : ""}` : "Can't reach the server.");

export function button(label: string | Array<Node | string>, onclick: (b: HTMLButtonElement) => void, cls = ""): HTMLButtonElement {
  const b = h("button", { class: `small-button pressable ${cls}`.trim(), type: "button" }, label);
  b.addEventListener("click", () => onclick(b));
  return b;
}

export function copyable(text: string): HTMLElement {
  const copy = button("Copy", async (b) => {
    await navigator.clipboard?.writeText(text).catch(() => {});
    b.textContent = "Copied";
  });
  return h("div", { class: "copyable" }, h("code", {}, text), copy);
}

/**
 * Where a workspace's category is chosen. With the instance's list (fixed), a drop-down of it, and none at the end; a
 * workspace's category from before the list stays as one more choice, so saving something else keeps it. Without a
 * list, a box that suggests the ones in use. `current` null: a new workspace, which starts at the list's first.
 */
export function categoryControl(id: string, categories: CategoriesResponse, current: string | null): { control: HTMLInputElement | HTMLSelectElement; extra: HTMLElement | null } {
  const names = categories.categories.map((c) => c.name);
  if (categories.fixed) {
    const kept = current && !names.includes(current) ? [h("option", { value: current, selected: true }, `${current} (not in the list)`)] : [];
    const control = h(
      "select",
      { id, name: "category" },
      kept,
      names.map((c) => h("option", { value: c, selected: c === current }, c)),
      h("option", { value: "", selected: current === "" }, "No category"),
    );
    return { control, extra: null };
  }
  const control = h("input", { id, name: "category", value: current ?? "", autocomplete: "off", list: `${id}-list` });
  return { control, extra: h("datalist", { id: `${id}-list` }, names.map((c) => h("option", { value: c }))) };
}

/** The same action from a terminal, under the form that does it here */
export const cliLine = (text: string) => h("p", { class: "muted small cli-line" }, "In the terminal: ", h("code", {}, text));

export const section = (title: string | null, ...children: Array<Node | string | null | false | Array<Node | null>>) =>
  h("section", { class: "admin-section" }, title ? h("h2", {}, title) : null, ...children);

export type Cell = Node | string | null | Array<Node | string | null>;

/** A table with its header row, or a line saying it's empty */
export function table(headers: string[], rows: Cell[][], empty: string): HTMLElement {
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

/** A page that isn't there, or isn't for this person: the same answer, so it doesn't tell which */
export const notFound = (message: string, hint = "") =>
  h("div", { class: "panel error", role: "alert" }, h("strong", {}, "Not found"), h("p", {}, message), h("p", { class: "muted" }, hint, h("a", { href: "#/" }, "All workspaces")));

/**
 * Runs an action from a page's button or form, and draws the page again with what it did, or why it didn't, at the
 * top. Nothing is drawn when the person has gone to another page meanwhile.
 */
export async function act(signal: AbortSignal, redraw: () => Promise<void>, action: () => Promise<Node | string>) {
  let n: Notice;
  try {
    n = { ok: true, content: await action() };
  } catch (e) {
    n = { ok: false, content: messageOf(e) };
  }
  if (signal.aborted) return;
  setNotice(n);
  await redraw();
}

// --- the notice at the top after an action: what it did, or why it didn't ---

export type Notice = { ok: boolean; content: Node | string };
let flash: Notice | null = null;

export const setNotice = (n: Notice | null) => (flash = n);
/** A notice as the top of a page shows it */
export const noticeOf = (n: Notice): HTMLElement => h("div", { class: `notice ${n.ok ? "ok" : "fail"}`, role: "status" }, n.content);
/**
 * The notice at the top of a page, kept for the next drawing of it, when that drawing comes by itself (a change made
 * elsewhere) and no action has a notice of its own waiting: nothing someone is reading goes from under them.
 */
export function keepNotice(root: ParentNode) {
  const shown = root.querySelector<HTMLElement>(".notice[role=status]");
  if (!shown || flash) return;
  const content = document.createDocumentFragment();
  content.append(...shown.childNodes);
  flash = { ok: shown.classList.contains("ok"), content };
}

/** The notice waiting to be shown, once: the next page drawn after this one doesn't show it again */
export function takeNotice(): HTMLElement | null {
  const f = flash;
  flash = null;
  return f && f.content !== "" ? noticeOf(f) : null;
}

/**
 * Whether what a workspace's card, header and About show of it is the same (its last change aside, which is painted
 * in place): when it isn't, the page that shows it is drawn again.
 */
export const sameDescription = (a: WorkspaceInfo, b: WorkspaceInfo) =>
  a.name === b.name &&
  a.description === b.description &&
  a.category === b.category &&
  a.role === b.role &&
  (a.archivedAt ?? null) === (b.archivedAt ?? null) &&
  a.icon === b.icon &&
  a.tags.join(",") === b.tags.join(",");

// --- a workspace's last change, kept up to date as changes come in ---

/** "Updated 5 min ago by Ana": a mark that paintUpdated fills again when the workspace changes */
export function updatedLine(w: WorkspaceInfo, empty: string, cls = ""): HTMLElement {
  const el = h("span", { class: cls || null, "data-updated": w.slug, "data-empty": empty });
  fillUpdated(el, w);
  return el;
}

function fillUpdated(el: HTMLElement, w: WorkspaceInfo) {
  // "by Ana's agent": who made the last change, as the activity says it
  const who = w.lastChange ? whoOf(w.lastChange) : w.updatedBy;
  el.textContent = w.updatedAt ? `Updated ${relativeTime(w.updatedAt)}${who ? ` by ${who}` : ""}` : (el.dataset.empty ?? "");
  if (w.updatedAt) el.title = dateTimeText(w.updatedAt);
  else el.removeAttribute("title");
}

/** Fills every last-change mark again from the workspaces as they are now */
export function paintUpdated(root: ParentNode, find: (slug: string) => WorkspaceInfo | undefined) {
  for (const el of root.querySelectorAll<HTMLElement>("[data-updated]")) {
    const w = find(el.dataset.updated ?? "");
    if (w) fillUpdated(el, w);
  }
}

// --- dates ---

export const dateText = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
export const dateTimeText = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

/** Today, Yesterday, or the weekday and date */
export function dayLabel(iso: string): string {
  const d = new Date(iso);
  const n = new Date();
  const day = (x: Date) => Date.UTC(x.getFullYear(), x.getMonth(), x.getDate());
  const diff = Math.round((day(n) - day(d)) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
}

// --- a panel that floats under the button that opens it; clicking elsewhere or Escape closes it ---

let pop: { el: HTMLElement; anchor: HTMLElement } | null = null;

export function closePopover(focus = true) {
  if (!pop) return;
  const { el, anchor } = pop;
  pop = null;
  el.remove();
  anchor.setAttribute("aria-expanded", "false");
  if (focus) anchor.focus({ preventScroll: true });
}

export const popoverOpen = () => pop !== null;

export function popover(anchor: HTMLElement, label: string, content: Node[]) {
  if (pop && pop.anchor === anchor) return closePopover();
  closePopover(false);
  const el = h("div", { class: "popover", role: "dialog", "aria-label": label }, content);
  document.body.appendChild(el);
  const r = anchor.getBoundingClientRect();
  // CSP forbids style attributes; CSSOM is allowed.
  el.style.left = `${Math.min(Math.max(12, r.right - el.offsetWidth), window.innerWidth - el.offsetWidth - 12)}px`;
  el.style.top = `${Math.max(12, Math.min(r.bottom + 6, window.innerHeight - el.offsetHeight - 12))}px`;
  anchor.setAttribute("aria-expanded", "true");
  pop = { el, anchor };
  el.querySelector<HTMLElement>("button, a")?.focus({ preventScroll: true });
}

document.addEventListener(
  "pointerdown",
  (e) => {
    if (pop && !pop.el.contains(e.target as Node) && !pop.anchor.contains(e.target as Node)) closePopover(false);
  },
  true,
);
