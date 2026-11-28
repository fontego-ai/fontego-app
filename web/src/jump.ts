// Jump to (Ctrl K): a workspace, a file of the open workspace, or a page, by typing part of its name.

import type { WorkspaceIcon } from "../../core/src/icons.ts";
import { clear, h, icon, workspaceIcon } from "./dom.ts";
import { basename, dirname } from "./ui.ts";

export interface JumpItem {
  group: string;
  label: string;
  sub?: string;
  href: string;
  icon: string;
  /** A workspace's own icon, drawn instead of `icon` when it has one */
  workspaceIcon?: WorkspaceIcon | null;
  /** What typing matches */
  key: string;
}

/** Opens Jump to; `refresh` reads the items again, for those that come in after it opened */
export function openJump(items: () => JumpItem[], navigate: (href: string) => void): { refresh: () => void } | null {
  const already = document.querySelector<HTMLDialogElement>("dialog.palette");
  if (already) {
    already.close();
    return null;
  }
  const back = document.activeElement as HTMLElement | null;
  let all = items();
  const input = h("input", {
    type: "text",
    id: "pal-q",
    placeholder: "Jump to a workspace, file, page or person",
    "aria-label": "Jump to",
    autocomplete: "off",
    spellcheck: "false",
    role: "combobox",
    "aria-controls": "pal-list",
    "aria-expanded": "true",
  });
  const list = h("div", { class: "pal-list", id: "pal-list", role: "listbox" });
  let shown: JumpItem[] = [];
  let sel = 0;
  const mark = () => {
    list.querySelectorAll(".pal-item").forEach((n, i) => n.setAttribute("aria-selected", String(i === sel)));
    const n = list.querySelector(`#pal-${sel}`);
    n?.scrollIntoView({ block: "nearest" });
    input.setAttribute("aria-activedescendant", n ? n.id : "");
  };
  const dialog = h("dialog", { class: "palette", "aria-label": "Jump to" });
  const choose = (i: number) => {
    const it = shown[i];
    if (!it) return;
    dialog.close();
    navigate(it.href);
  };
  const draw = () => {
    const terms = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    const limit = terms.length ? 8 : 6;
    const groups = new Map<string, JumpItem[]>();
    for (const it of all) {
      if (!terms.every((t) => it.key.toLowerCase().includes(t))) continue;
      if (!groups.has(it.group)) groups.set(it.group, []);
      groups.get(it.group)!.push(it);
    }
    shown = [];
    clear(list);
    for (const [g, l] of groups) {
      list.appendChild(h("div", { class: "pal-group", role: "presentation" }, g));
      for (const it of l.slice(0, limit)) {
        const i = shown.length;
        shown.push(it);
        const row = h("div", { class: "pal-item", role: "option", id: `pal-${i}` }, it.workspaceIcon ? workspaceIcon(it.workspaceIcon) : icon(it.icon), h("span", { class: "lbl" }, it.label), it.sub ? h("span", { class: "sub" }, it.sub) : null);
        row.addEventListener("pointermove", () => {
          if (sel !== i) {
            sel = i;
            mark();
          }
        });
        row.addEventListener("click", () => choose(i));
        list.appendChild(row);
      }
    }
    if (!shown.length) list.appendChild(h("p", { class: "muted pad" }, `Nothing matches “${input.value}”.`));
    mark();
  };
  input.addEventListener("input", () => {
    sel = 0;
    draw();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      sel = Math.min(shown.length - 1, sel + 1);
      mark();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      sel = Math.max(0, sel - 1);
      mark();
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(sel);
    }
  });
  dialog.append(
    h("div", { class: "pal-input" }, icon("search", "icon search-icon"), input),
    list,
    h(
      "div",
      { class: "pal-foot" },
      h("span", {}, h("span", { class: "kbd-hint" }, "↑ ↓"), " move"),
      h("span", {}, h("span", { class: "kbd-hint" }, "Enter"), " open"),
      h("span", {}, h("span", { class: "kbd-hint" }, "Esc"), " close"),
    ),
  );
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (back && document.contains(back)) back.focus({ preventScroll: true });
  });
  document.body.appendChild(dialog);
  draw();
  dialog.showModal();
  input.focus();
  return {
    refresh: () => {
      if (!dialog.open) return;
      all = items();
      draw();
    },
  };
}

/** The files of a workspace, as things to jump to */
export const fileItems = (group: string, paths: string[], href: (p: string) => string): JumpItem[] =>
  paths.map((p) => ({ group, label: basename(p), sub: dirname(p), href: href(p), icon: "file", key: p }));
