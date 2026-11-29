// A small Markdown renderer that builds DOM nodes. No HTML from the file is ever interpreted: raw tags show as text.
// Covers what workspaces use: front matter, headings, paragraphs, lists, quotes, code, tables, rules, links and images.
// An image shows only from the same workspace (LinkResolver.image); one from anywhere else is never fetched: a link to
// it, or its text.

import { codeSpan, runAt } from "./code-spans.ts";
import { h } from "./dom.ts";
import { Spans } from "./link-spans.ts";

export interface LinkResolver {
  /** Returns an in-app href for a link relative to the current file, or null to leave it as text */
  relative(target: string): string | null;
  /** The address of an image of the same workspace, relative to the current file or from its top; null for any other */
  image?(target: string): string | null;
}

const SAFE_EXTERNAL = /^(https?:|mailto:)/i;

// --- inline ---

function inline(text: string, links: LinkResolver): Node[] {
  const misses = new Set<number>();
  // Where links and images are, worked out once for the whole text, and only if it has one to look at
  let spans: Spans | null = null;
  const at = () => (spans ??= new Spans(text));
  const out: Node[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push(document.createTextNode(buf));
    buf = "";
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const rest = text.slice(i);
    if (ch === "\\" && i + 1 < text.length && /[\\`*_[\]()#+\-.!|<>]/.test(text[i + 1]!)) {
      buf += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === "`") {
      const span = codeSpan(text, i, misses);
      if (span) {
        flush();
        out.push(h("code", {}, text.slice(span.from, span.to).trim()));
        i = span.end;
      } else {
        // A run of backticks nothing closes is text, all of it
        const run = runAt(text, i);
        buf += text.slice(i, i + run);
        i += run;
      }
      continue;
    }
    if ((ch === "*" || ch === "_") && rest.startsWith(ch.repeat(2))) {
      const close = rest.indexOf(ch.repeat(2), 2);
      if (close > 2) {
        flush();
        out.push(h("strong", {}, inline(rest.slice(2, close), links)));
        i += close + 2;
        continue;
      }
    }
    if (ch === "*" || (ch === "_" && (i === 0 || /\W/.test(text[i - 1]!)))) {
      const m = ch === "*" ? /^\*(?!\s)([^*]+?)\*(?!\*)/.exec(rest) : /^_(?!\s)([^_]+?)_(?!\w)/.exec(rest);
      if (m) {
        flush();
        out.push(h("em", {}, inline(m[1]!, links)));
        i += m[0].length;
        continue;
      }
    }
    if (ch === "!" && text[i + 1] === "[") {
      const m = at().image(i);
      if (m) {
        flush();
        out.push(image(m.text, m.target, links));
        i = m.end;
        continue;
      }
    }
    if (ch === "[") {
      // Its text may hold images: [![screenshot](a.png)](a.png)
      const m = at().link(i);
      if (m) {
        flush();
        out.push(link(m.text, m.target, links));
        i = m.end;
        continue;
      }
    }
    if (ch === "<") {
      const m = /^<(https?:\/\/[^\s>]+)>/.exec(rest);
      if (m) {
        flush();
        out.push(link(m[1]!, m[1]!, links));
        i += m[0].length;
        continue;
      }
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}

/**
 * An image of the workspace, with its text for whoever can't see it. Any other is never fetched (the page's CSP
 * wouldn't let it load either): a web address becomes a link to it, anything else its text.
 */
function image(alt: string, target: string, links: LinkResolver): Node {
  const src = links.image?.(target) ?? null;
  if (src) return h("img", { src, alt, loading: "lazy", class: "md-image" });
  if (SAFE_EXTERNAL.test(target)) return h("a", { href: target, target: "_blank", rel: "noopener noreferrer" }, alt || target);
  return h("span", { class: "md-link-text" }, alt || target);
}

function link(label: string, target: string, links: LinkResolver): Node {
  const content = inline(label, links);
  if (SAFE_EXTERNAL.test(target)) return h("a", { href: target, target: "_blank", rel: "noopener noreferrer" }, content);
  if (target.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(target)) return h("span", { class: "md-link-text" }, content);
  const href = links.relative(target);
  return href ? h("a", { href }, content) : h("span", { class: "md-link-text" }, content);
}

// --- blocks ---

function frontMatter(lines: string[]): { meta: Array<[string, string]>; rest: string[] } {
  if (lines[0]?.trim() !== "---") return { meta: [], rest: lines };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) return { meta: [], rest: lines };
  const meta: Array<[string, string]> = [];
  for (const l of lines.slice(1, end)) {
    const m = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(l);
    if (m) meta.push([m[1]!, m[2]!]);
    else if (meta.length && l.trim()) meta[meta.length - 1]![1] += ` ${l.trim()}`;
  }
  return { meta, rest: lines.slice(end + 1) };
}

const isTableSep = (l: string | undefined) => !!l && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
const splitRow = (l: string) =>
  l
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, "|"));
const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

function list(lines: string[], start: number, links: LinkResolver): { node: HTMLElement; next: number } {
  const first = LIST.exec(lines[start]!)!;
  const indent = first[1]!.length;
  const ordered = /\d/.test(first[2]!);
  const el = ordered ? h("ol") : h("ul");
  let i = start;
  let item: HTMLLIElement | null = null;
  while (i < lines.length) {
    const line = lines[i]!;
    const m = LIST.exec(line);
    if (m && m[1]!.length === indent) {
      const text = m[3]!;
      const task = /^\[([ xX])\]\s+(.*)$/.exec(text);
      item = task
        ? h("li", { class: "task" }, h("input", { type: "checkbox", disabled: true, checked: task[1] !== " " }), " ", inline(task[2]!, links))
        : h("li", {}, inline(text, links));
      el.appendChild(item);
      i++;
    } else if (m && m[1]!.length > indent && item) {
      const sub = list(lines, i, links);
      item.appendChild(sub.node);
      i = sub.next;
    } else if (line.trim() && item && /^\s+/.test(line) && !m) {
      item.appendChild(document.createTextNode(" "));
      for (const n of inline(line.trim(), links)) item.appendChild(n);
      i++;
    } else break;
  }
  return { node: el, next: i };
}

export function renderMarkdown(text: string, links: LinkResolver): HTMLElement {
  const root = h("div", { class: "md" });
  const { meta, rest: lines } = frontMatter(text.replace(/\r\n?/g, "\n").split("\n"));
  if (meta.length) {
    root.appendChild(h("dl", { class: "frontmatter" }, meta.map(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])));
  }
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = /^\s*(```+|~~~+)\s*([\w+-]*)/.exec(line);
    if (fence) {
      const close = fence[1]!;
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(close)) body.push(lines[i++]!);
      i++;
      root.appendChild(h("pre", { class: "md-code" }, h("code", fence[2] ? { "data-lang": fence[2] } : {}, body.join("\n"))));
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const level = heading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
      root.appendChild(h(`h${level}`, {}, inline(heading[2]!, links)));
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      root.appendChild(h("hr"));
      i++;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) body.push(lines[i++]!.replace(/^\s*>\s?/, ""));
      const quote = renderMarkdown(body.join("\n"), links);
      root.appendChild(h("blockquote", {}, [...quote.childNodes]));
      continue;
    }
    if (line.includes("|") && isTableSep(lines[i + 1])) {
      const head = splitRow(line);
      const aligns = splitRow(lines[i + 1]!).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : ""));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) rows.push(splitRow(lines[i++]!));
      const cell = (tag: "th" | "td", c: string, j: number) => h(tag, aligns[j] ? { class: `align-${aligns[j]}` } : {}, inline(c, links));
      root.appendChild(
        h(
          "div",
          { class: "md-table" },
          h("table", {}, h("thead", {}, h("tr", {}, head.map((c, j) => cell("th", c, j)))), h("tbody", {}, rows.map((r) => h("tr", {}, head.map((_, j) => cell("td", r[j] ?? "", j)))))),
        ),
      );
      continue;
    }
    if (LIST.test(line)) {
      const l = list(lines, i, links);
      root.appendChild(l.node);
      i = l.next;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,6}\s|\s*```|\s*~~~|\s*>)/.test(lines[i]!) && !(para.length && LIST.test(lines[i]!))) {
      if (lines[i]!.includes("|") && isTableSep(lines[i + 1])) break;
      para.push(lines[i++]!.trim());
    }
    if (para.length === 0) {
      root.appendChild(h("p", {}, inline(line.trim(), links)));
      i++;
      continue;
    }
    root.appendChild(h("p", {}, inline(para.join(" "), links)));
  }
  return root;
}
