// What the files column shows besides the explorer's grid and tree: one file (with its editor) and a search inside
// the files.

import { looksLikeText } from "../../../core/src/paths.ts";
import type { Conflict, WorkspaceInfo } from "../../../core/src/types.ts";
import { api, ApiError, fileUrl } from "../api.ts";
import { lastChangeOf } from "./last.ts";
import { formatSize, h, icon, relativeTime } from "../dom.ts";
import { renderMarkdown } from "../markdown.ts";
import type { WorkspaceLocation } from "../routes.ts";
import { basename, button, dirname, messageOf, plural, whoOf, type Notice } from "../ui.ts";
import { setEditing } from "../live.ts";
import type { PathRules } from "./rules.ts";
import type { WorkspaceTree } from "./tree.ts";

/** What the views of an open workspace can use */
export interface WorkspaceContext {
  w: WorkspaceInfo;
  tree: WorkspaceTree;
  rules: PathRules;
  /** What goes in each top-level folder, as its admins wrote it */
  folderNotes: Map<string, string>;
  loc: WorkspaceLocation;
  serverAdmin: boolean;
  meEmail: string;
  /** Who is looking, by id: what a view of an extension keeps in this browser is theirs alone */
  meId: number;
  /** A place in this workspace; what isn't given stays as it is, so each column keeps what it shows */
  href: (o: Partial<Omit<WorkspaceLocation, "slug">>) => string;
  /** After an action: show what it did at the top and draw the page again, with fresh data if it changed something */
  done: (notice: Notice, o?: { changed?: boolean; go?: string }) => void;
  /** Draw the files column again, as it is */
  redraw: () => void;
}

export const canWrite = (c: WorkspaceContext) => !c.w.archivedAt && (c.w.role === "editor" || c.w.role === "admin");
export const manages = (c: WorkspaceContext) => c.w.role === "admin" && !c.w.archivedAt;

function resolveRelative(fromPath: string, target: string): string | null {
  const clean = target.split("#")[0]!.split("?")[0]!;
  if (!clean) return null;
  const base = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")).split("/") : [];
  const parts = clean.startsWith("/") ? [] : [...base];
  for (const seg of clean.replace(/^\/+/, "").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(decoded(seg));
  }
  return parts.join("/");
}

/** A part of a link as a name: `%20` a space; one badly encoded (`%zz`) stays as it is, never an error for the page */
function decoded(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export const isMarkdown = (p: string) => /\.(md|markdown|mdx)$/i.test(p);
const isImage = (p: string) => /\.(png|jpe?g|gif|webp|svg|avif)$/i.test(p);

/** Markdown shows as a page, or as its source; the choice stays while moving between files */
let showSource = false;

type Editing = { slug: string; path: string; draft: string; baseHash: string; message: string };
/** The file open in the editor, with what has been typed so far */
let editing: Editing | null = null;
/** While a save is on its way: its own commit isn't someone else's change */
let saving = false;
/** The file shown on the left (not in the editor), and the version shown */
let shown: { slug: string; path: string; hash: string } | null = null;

/** Opens or closes the editor; the others see which file this tab is editing (live.ts). */
function edit(next: Editing | null) {
  const before = editing;
  editing = next;
  if (before && (!next || before.slug !== next.slug)) setEditing(before.slug, null);
  if (next) setEditing(next.slug, next.path);
}

/** The file being edited in this workspace, if any */
export const editingIn = (slug: string): string | null => (editing?.slug === slug ? editing.path : null);

/**
 * What a new version of the workspace means for the file open on the left: null if that file didn't change, or
 * whether it was being edited and whether it is gone. Its hash in the new tree tells, so it works after a cut too.
 */
export function fileNews(slug: string, path: string, tree: WorkspaceTree): { path: string; editing: boolean; gone: boolean } | null {
  if (saving) return null;
  const open =
    editing?.slug === slug && editing.path === path
      ? { hash: editing.baseHash, editing: true }
      : shown?.slug === slug && shown.path === path
        ? { hash: shown.hash, editing: false }
        : null;
  if (!open) return null;
  const now = tree.files.find((f) => f.path === path);
  if (now && now.hash === open.hash) return null;
  return { path, editing: open.editing, gone: !now };
}

export function markdownBody(c: WorkspaceContext, path: string, text: string): HTMLElement {
  return renderMarkdown(text, {
    relative: (target) => {
      const p = resolveRelative(path, target);
      return p === null ? null : c.href({ path: p, search: null });
    },
    // Only this workspace's images, by a path that stays inside it; never a web address, nor data: (scheme-less only)
    image: (target) => {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) return null;
      const p = resolveRelative(path, target);
      return p && isImage(p) ? fileUrl(c.w.slug, p, { rev: c.w.head }) : null;
    },
  });
}

function codeBody(text: string): HTMLElement {
  const lines = text.replace(/\n$/, "").split("\n");
  const shown = lines.slice(0, 5000);
  return h(
    "div",
    { class: "code-wrap" },
    h("pre", { class: "code" }, h("code", {}, shown.map((l) => h("span", { class: "line" }, l + "\n")))),
    lines.length > shown.length ? h("p", { class: "muted pad" }, `Showing 5,000 of ${lines.length} lines. Download the file to see it all.`) : null,
  );
}

function copyPathTool(path: string): HTMLElement {
  const label = h("span", {}, "Copy path");
  const copy = h("button", { class: "tool pressable", type: "button", title: "Copy the path", "aria-label": "Copy path" }, icon("copy"), label);
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(path);
      label.textContent = "Copied";
      setTimeout(() => (label.textContent = "Copy path"), 1500);
    } catch {
      label.textContent = "Can't copy here";
    }
  });
  return copy;
}

/** What a refused write says, for a person in the browser */
function writeProblem(e: unknown, path: string): string {
  if (e instanceof ApiError && e.code === "conflict") {
    const c = (e.details as { conflicts?: Conflict[] } | undefined)?.conflicts?.[0];
    return `Not saved: ${c?.message ?? e.message} Your text is still here; copy it, then open the file again to start from the version there is now.`;
  }
  return `${basename(path)} wasn't saved. ${messageOf(e)}`;
}

function editor(c: WorkspaceContext, path: string, original: string, protectedPath: boolean): HTMLElement {
  const e = editing!;
  const ta = h("textarea", { id: "edit-text", "aria-label": `Contents of ${basename(path)}`, spellcheck: "false" });
  ta.value = e.draft;
  ta.addEventListener("input", () => (e.draft = ta.value));
  const msg = h("input", { id: "edit-msg", name: "message", placeholder: `Update ${basename(path)}`, autocomplete: "off", value: e.message });
  msg.addEventListener("input", () => (e.message = msg.value));
  const saveButton = h("button", { class: "small-button primary-small pressable", type: "submit" }, "Save");
  const save = async () => {
    if (saveButton.disabled) return;
    if (e.draft === original) {
      edit(null);
      return c.done({ ok: true, content: "Nothing changed." });
    }
    saveButton.disabled = true;
    saving = true;
    try {
      const r = await api.writeFile(c.w.slug, path, e.draft, e.baseHash, e.message.trim() || `Update ${basename(path)}`);
      edit(null);
      const merged = r.changes.some((x) => x.merged);
      c.done(
        {
          ok: true,
          content:
            r.status === "unchanged"
              ? "Nothing changed."
              : `Saved ${basename(path)}${merged ? ", together with what someone else changed in it meanwhile" : ""}. Synced folders get it in a few seconds.`,
        },
        { changed: r.status !== "unchanged" },
      );
    } catch (err) {
      c.done({ ok: false, content: writeProblem(err, path) });
    } finally {
      saving = false;
    }
  };
  const form = h(
    "form",
    { class: "inline-form" },
    h("label", { for: "edit-msg" }, "What changed (optional)", msg),
    button("Cancel", () => {
      edit(null);
      c.redraw();
    }),
    saveButton,
  );
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    void save();
  });
  setTimeout(() => ta.focus({ preventScroll: true }), 0);
  return h(
    "div",
    {
      class: "editor",
      // Ctrl+S saves, from the text or from the message
      onkeydown: (ev: KeyboardEvent) => {
        if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
          ev.preventDefault();
          void save();
        }
      },
    },
    ta,
    form,
    h(
      "p",
      { class: "muted small" },
      "Ctrl+S saves. If someone changed the same lines since you opened it, nothing is saved and you see what changed.",
      protectedPath ? " This file is protected: only admins of this workspace change it." : "",
    ),
  );
}

/**
 * The file the page shows, at the revision its tree is (the workspace's head as the page knows it), so it matches the
 * folders around it even when a change came in between; that change comes by itself. An image's bytes aren't read
 * here: the page shows it from its address, so it comes once. A link's are, since they are where it points.
 */
async function readShown(c: WorkspaceContext, path: string, signal: AbortSignal): Promise<{ bytes: Uint8Array | null; size: number; mode: string; hash: string }> {
  const rev = c.w.head;
  if (rev && isImage(path)) {
    const meta = await api.fileMeta(c.w.slug, path, rev, signal);
    if (meta.mode !== "120000") return { bytes: null, size: meta.size, mode: meta.mode, hash: meta.hash };
  }
  const f = await api.file(c.w.slug, path, signal, rev);
  return { ...f, size: f.bytes.length };
}

export async function fileView(c: WorkspaceContext, path: string, signal: AbortSignal): Promise<HTMLElement> {
  const slug = c.w.slug;
  if (editing && (editing.slug !== slug || editing.path !== path)) edit(null);
  // Its last change comes from its folder's, which the grid and the list asked for already
  const [f, last] = await Promise.all([readShown(c, path, signal), lastChangeOf(slug, c.w.head, path).catch(() => null)]);
  const link = f.mode === "120000";
  const text = !link && f.bytes && looksLikeText(f.bytes) ? new TextDecoder().decode(f.bytes) : null;
  const md = text !== null && isMarkdown(path);
  const prot = c.rules.isProtected(path, link);
  const rejected = c.rules.isRejected(path, link);
  const isEditing = editing !== null && text !== null;
  shown = isEditing ? null : { slug, path, hash: f.hash };

  const tools: HTMLElement[] = [];
  if (!isEditing) {
    if (md) {
      tools.push(
        h(
          "button",
          {
            class: "tool pressable",
            type: "button",
            title: showSource ? "Preview" : "Source",
            "aria-label": showSource ? "Preview" : "Source",
            onclick: () => {
              showSource = !showSource;
              c.redraw();
            },
          },
          icon(showSource ? "eye" : "code"),
          h("span", {}, showSource ? "Preview" : "Source"),
        ),
      );
    }
    if (text !== null && canWrite(c) && !rejected) {
      tools.push(
        c.w.role === "admin" || !prot
          ? h(
              "button",
              {
                class: "tool pressable",
                type: "button",
                title: "Edit",
                "aria-label": "Edit",
                onclick: () => {
                  edit({ slug, path, draft: text, baseHash: f.hash, message: "" });
                  c.redraw();
                },
              },
              icon("edit"),
              h("span", {}, "Edit"),
            )
          : h("button", { class: "tool", type: "button", disabled: true, title: "Protected: only admins of this workspace change it", "aria-label": "Only admins edit this" }, icon("edit"), h("span", {}, "Only admins edit this")),
      );
    }
    tools.push(
      h("a", { class: "tool pressable", href: c.href({ path, search: null, tab: "activity", only: true }), title: "The changes to this file", "aria-label": "History" }, icon("history"), h("span", {}, "History")),
    );
    tools.push(copyPathTool(path));
    if (!link) tools.push(h("a", { class: "tool pressable", href: fileUrl(slug, path, { download: true, rev: c.w.head }), title: "Download this file", "aria-label": "Download" }, icon("download"), h("span", {}, "Download")));
  }
  const head = h(
    "div",
    { class: "file-head" },
    h("span", { class: "file-name" }, basename(path)),
    link ? null : h("span", { class: "size muted" }, formatSize(f.size)),
    rejected ? h("span", { class: "badge rejected" }, "Rejected") : prot ? h("span", { class: "badge protected" }, "Protected") : null,
    h("div", { class: "tools" }, tools),
  );

  let body: HTMLElement;
  if (link) {
    const target = new TextDecoder().decode(f.bytes!);
    const resolved = resolveRelative(path, target);
    const exists = resolved !== null && (c.tree.folders.has(resolved) || c.tree.files.some((x) => x.path === resolved));
    body = h(
      "div",
      { class: "file-body" },
      h(
        "div",
        { class: "panel" },
        h(
          "p",
          {},
          "A link to ",
          exists ? h("a", { href: c.href({ path: resolved, search: null }) }, h("code", {}, target)) : h("code", {}, target),
          ". Synced folders get the link, so both names open the same thing.",
        ),
      ),
    );
  } else if (isEditing && text !== null) {
    body = h("div", { class: "file-body" }, editor(c, path, text, prot));
  } else {
    let content: HTMLElement;
    if (isImage(path)) content = h("div", { class: "image" }, h("img", { src: fileUrl(slug, path, { rev: c.w.head }), alt: path }));
    else if (text === null) {
      content = h("div", { class: "panel" }, "Binary file (", formatSize(f.size), "). ", h("a", { href: fileUrl(slug, path, { download: true, rev: c.w.head }) }, "Download it"), " to open it.");
    } else content = md && !showSource ? markdownBody(c, path, text) : codeBody(text);
    body = h(
      "div",
      { class: "file-body" },
      rejected
        ? h(
            "div",
            { class: "file-note rejected" },
            h(
              "p",
              {},
              h("strong", {}, "Rejected: nobody can change it, and synced folders don’t get it. "),
              "Files like this one run commands on the computer of everyone who syncs the workspace. You can still read it here.",
            ),
            manages(c)
              ? h(
                  "div",
                  { class: "actions" },
                  button(
                    "Delete this file",
                    async (b) => {
                      b.disabled = true;
                      try {
                        await api.deleteFile(slug, path, f.hash, `Remove ${path}`);
                        c.done({ ok: true, content: `Deleted ${path}.` }, { changed: true, go: c.href({ path: dirname(path) || null, search: null, only: false }) });
                      } catch (e) {
                        c.done({ ok: false, content: `${path} wasn't deleted. ${messageOf(e)}` });
                      }
                    },
                    "danger",
                  ),
                )
              : null,
          )
        : null,
      last
        ? h(
            "div",
            { class: "file-note" },
            h(
              "p",
              { class: "muted small" },
              "Last change: ",
              h("strong", { class: "what" }, last.subject),
              ` · ${whoOf(last)}${last.by?.agent ? ` (${last.by.agent})` : ""} · `,
              h("time", { datetime: last.date, title: new Date(last.date).toLocaleString() }, relativeTime(last.date)),
            ),
          )
        : null,
      content,
      c.w.role === "reader" ? h("div", { class: "file-note below" }, h("p", { class: "muted small" }, "You can read this workspace. To change files, ask one of its admins.")) : null,
    );
  }
  return h("article", { class: "file-view" }, head, body);
}

export async function searchView(c: WorkspaceContext, q: string, navigate: (href: string) => void, signal: AbortSignal): Promise<HTMLElement> {
  const input = h("input", { class: "filter", type: "search", id: "search-q", value: q, placeholder: "Search inside files", "aria-label": "Search inside files" });
  const form = h("form", { class: "search-form", role: "search" }, icon("search", "icon search-icon"), input);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (input.value.trim()) navigate(c.href({ search: input.value.trim(), path: null }));
  });
  const out = h("article", { class: "search" }, form);
  const back = h("a", { href: c.href({ path: null, search: null }) }, "Back to the files");
  if (q.trim().length < 2) {
    out.appendChild(h("p", { class: "muted small" }, "Type at least 2 characters. ", back));
    return out;
  }
  const hits = await api.search(c.w.slug, q, signal);
  const byFile = new Map<string, typeof hits>();
  for (const hit of hits) {
    if (!byFile.has(hit.path)) byFile.set(hit.path, []);
    byFile.get(hit.path)!.push(hit);
  }
  out.appendChild(
    h("p", { class: "muted small" }, hits.length ? `${plural(hits.length, "line")} in ${plural(byFile.size, "file")} · ` : `Nothing found for “${q}”. `, back),
  );
  for (const [path, list] of byFile) {
    out.appendChild(
      h(
        "section",
        { class: "hit-file" },
        h("a", { class: "hit-path", href: c.href({ path, search: null }) }, path),
        h("ul", {}, list.slice(0, 6).map((hit) => h("li", {}, h("span", { class: "line-no" }, String(hit.line)), h("span", {}, hit.text)))),
      ),
    );
  }
  return out;
}
