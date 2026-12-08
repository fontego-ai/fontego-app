// A workspace's icon and tags, where they are chosen: in its Settings and when it is made (New workspace, on the home
// page). The same controls in both, each with its own ids ("s" in Settings, "new" in New workspace).

import { WORKSPACE_ICONS, type WorkspaceIcon } from "../../../core/src/icons.ts";
import { MAX_TAGS, normalizeTag } from "../../../core/src/tags.ts";
import type { WorkspaceInfo } from "../../../core/src/types.ts";
import { clear, h, workspaceIcon } from "../dom.ts";

/**
 * The tags of the workspaces this person sees, the most used first: what the tag box suggests. The same list GET /tags
 * counts (the workspaces in their lists), so it needs no call of its own and names nothing they don't see.
 */
export function tagsInUse(list: WorkspaceInfo[]): string[] {
  const counts = new Map<string, number>();
  for (const w of list) for (const t of w.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
}

export interface IconPicker {
  row: HTMLElement;
  value: () => WorkspaceIcon | null;
  /** Another one chosen from outside (New workspace: the template's) */
  set: (icon: WorkspaceIcon | null) => void;
}

/**
 * Where a workspace's icon is chosen: None first, then core's list in its order, as radio buttons drawn as tiles; the
 * chosen one's name and what it suits underneath. `onChange` hears each choice made in it.
 */
export function iconPicker(id: string, current: WorkspaceIcon | null, onChange?: () => void): IconPicker {
  let chosen = current;
  const line = h("p", { class: "icon-chosen" });
  const show = () => {
    clear(line);
    const i = WORKSPACE_ICONS.find((x) => x.name === chosen);
    if (i) line.append(h("code", {}, i.name), ` · ${i.themes}`);
    else line.append("No icon: nothing shows next to its name.");
  };
  const radios: HTMLInputElement[] = [];
  const option = (name: WorkspaceIcon | null, themes: string) => {
    const radio = h("input", {
      type: "radio",
      name: `${id}-icon`,
      value: name ?? "",
      "aria-label": name ?? "No icon",
      checked: chosen === name,
      onchange: () => {
        chosen = name;
        show();
        onChange?.();
      },
    });
    radios.push(radio);
    return h("label", { title: name ? `${name}: ${themes}` : themes }, radio, name ? workspaceIcon(name) : h("span", { class: "none" }, "None"));
  };
  show();
  const row = h(
    "div",
    { class: "setting" },
    h("span", { class: "setting-label", id: `${id}-icon-l` }, "Icon"),
    h("fieldset", { class: "icon-pick", "aria-labelledby": `${id}-icon-l` }, option(null, "No icon"), WORKSPACE_ICONS.map((i) => option(i.name, i.themes))),
    line,
  );
  return {
    row,
    value: () => chosen,
    set: (icon) => {
      chosen = icon;
      for (const r of radios) r.checked = r.value === (icon ?? "");
      show();
    },
  };
}

export interface TagEditor {
  row: HTMLElement;
  /** The tags as they are now, in their order */
  list: string[];
  /** Adds what is typed and not added yet; false when it can't be a tag (the hint says why) */
  addTyped: () => boolean;
  /** Another list from outside (New workspace: the template's) */
  set: (tags: string[]) => void;
}

/**
 * Where a workspace's tags are changed: each one a piece that goes with ×, and a box that adds one with Enter or a
 * comma, suggesting the ones in use and saying how it will be kept (core's normalizeTag, the API's own rule).
 * Backspace in the empty box takes the last one away. What is typed and not added yet is added on Save (or Create),
 * or, when it can't be a tag, keeps the form from going and says why. `onChange` hears each tag added or taken away.
 */
export function tagEditor(id: string, current: string[], inUse: string[], onChange?: () => void): TagEditor {
  const list = [...current];
  const HINT = `Up to ${MAX_TAGS}, to find it by. Written in lowercase with dashes: “Q4 planning” is q4-planning.`;
  const hint = h("p", { class: "muted small setting-hint", id: `${id}-tags-hint` }, HINT);
  const input = h("input", { id: `${id}-tags`, placeholder: "Add a tag", autocomplete: "off", list: `${id}-tags-list`, "aria-describedby": `${id}-tags-hint` });
  const box = h("div", { class: "tag-edit" });
  const draw = (changed = true) => {
    clear(box);
    for (const t of list) {
      const remove = h("button", { type: "button", "aria-label": `Remove ${t}` }, "×");
      remove.addEventListener("click", () => {
        list.splice(list.indexOf(t), 1);
        draw();
        input.focus();
      });
      box.append(h("span", { class: "tag" }, t, remove));
    }
    box.append(input);
    if (changed) onChange?.();
  };
  const add = (): boolean => {
    const typed = input.value.trim();
    if (!typed) return true;
    const n = normalizeTag(typed);
    if ("problem" in n) {
      hint.textContent = `${n.problem[0]!.toUpperCase()}${n.problem.slice(1)}.`;
      return false;
    }
    if (!list.includes(n.tag)) list.push(n.tag);
    input.value = "";
    hint.textContent = HINT;
    draw();
    input.focus();
    return true;
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      add();
    } else if (e.key === "Backspace" && !input.value && list.length) {
      list.pop();
      draw();
      input.focus();
    }
  });
  input.addEventListener("input", () => {
    // A comma typed or pasted ends a tag: what comes before each one is added, the rest stays to be typed
    if (input.value.includes(",")) {
      const parts = input.value.split(",");
      const rest = parts.pop()!;
      for (let i = 0; i < parts.length; i++) {
        input.value = parts[i]!;
        if (!add()) {
          // This one can't be a tag: it stays, with what came after it, and the hint says why
          input.value = [...parts.slice(i), rest].join(",");
          return;
        }
      }
      input.value = rest;
    }
    const typed = input.value.trim();
    const n = normalizeTag(typed);
    hint.textContent = !typed ? HINT : "problem" in n ? `Can’t be a tag: ${n.problem}.` : n.tag !== typed ? `Kept as ${n.tag}. Enter adds it.` : "Enter adds it.";
  });
  draw(false);
  const row = h(
    "div",
    { class: "setting" },
    h("label", { for: `${id}-tags`, class: "setting-label" }, "Tags"),
    box,
    h("datalist", { id: `${id}-tags-list` }, inUse.map((t) => h("option", { value: t }))),
    hint,
  );
  return {
    row,
    list,
    addTyped: add,
    set: (tags) => {
      list.splice(0, list.length, ...tags);
      draw();
    },
  };
}
