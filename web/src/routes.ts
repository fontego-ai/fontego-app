/** What is left in Admin: people and workspaces have their own pages */
export type AdminTab = "sessions" | "mail" | "tags" | "activity" | "settings";

export const ADMIN_TABS: Array<[AdminTab, string]> = [
  ["sessions", "Sessions and tokens"],
  ["mail", "Mail"],
  ["tags", "Tags"],
  ["activity", "Activity"],
  ["settings", "Settings"],
];

/** The tabs on the right of a workspace; Settings only for those who manage it */
export type WorkspaceTab = "about" | "activity" | "conversations" | "access" | "security" | "settings";
export const WORKSPACE_TABS: WorkspaceTab[] = ["about", "activity", "conversations", "access", "security", "settings"];

/**
 * Where someone is in a workspace: the files on the left (a folder or a file, or a search inside the files) and a tab
 * on the right. The two columns don't step on each other: opening a file keeps the tab, changing tab keeps the file.
 */
export interface WorkspaceLocation {
  slug: string;
  /** A file or a folder; null is the top of the workspace */
  path: string | null;
  /** A search inside the files, instead of a path */
  search: string | null;
  tab: WorkspaceTab;
  /** Activity shows only the changes to the open file (its History) */
  only: boolean;
  /** Conversations shows this one (its id), else the list */
  conversation?: number | null;
}

export type Route =
  | { name: "login"; code: string | null; next: string | null }
  | { name: "link"; token: string }
  | { name: "forgot" }
  | { name: "authorize"; query: URLSearchParams; raw: string }
  | { name: "admin"; tab: AdminTab }
  | { name: "device"; code: string }
  | { name: "home"; category: string | null; archived: boolean; newOpen: boolean; tags: string[] }
  | { name: "activity" }
  | { name: "people"; invite: boolean }
  | { name: "person"; id: number }
  | { name: "account" }
  | ({ name: "workspace" } & WorkspaceLocation);

export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#/, "") || "/";
  const [pathPart = "/", query = ""] = raw.split("?");
  const params = new URLSearchParams(query);
  // A part badly encoded (#/w/%zz, from a link in a file) stays as it is: an address the page doesn't know, never an error
  const parts = pathPart
    .split("/")
    .filter(Boolean)
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
  if (parts[0] === "login") {
    const next = params.get("next");
    return { name: "login", code: params.get("code"), next: next && /^\/[\w/%.~?=&+-]*$/.test(next) ? next : null };
  }
  if (parts[0] === "link" && parts[1]) return { name: "link", token: parts[1] };
  if (parts[0] === "forgot") return { name: "forgot" };
  if (parts[0] === "authorize") return { name: "authorize", query: params, raw };
  if (parts[0] === "device") return { name: "device", code: params.get("code") ?? "" };
  const newOpen = params.get("new") === "1";
  // The home's filter by tags: the workspaces with every one of these
  const tags = (params.get("tag") ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  if (parts[0] === "admin") {
    // Links from when People and Workspaces were tabs of Admin
    if (parts[1] === "people") return { name: "people", invite: false };
    if (parts[1] === "workspaces") return { name: "home", category: null, archived: false, newOpen, tags };
    return { name: "admin", tab: ADMIN_TABS.find(([t]) => t === parts[1])?.[0] ?? "sessions" };
  }
  if (parts[0] === "activity") return { name: "activity" };
  if (parts[0] === "people") {
    if (parts[1] && /^\d+$/.test(parts[1])) return { name: "person", id: Number(parts[1]) };
    return { name: "people", invite: params.get("invite") === "1" };
  }
  if (parts[0] === "account") return { name: "account" };
  if (parts[0] === "c" && parts[1] !== undefined) return { name: "home", category: parts[1], archived: false, newOpen, tags };
  if (parts[0] === "archived") return { name: "home", category: null, archived: true, newOpen, tags };
  if (parts[0] === "w" && parts[1]) {
    const slug = parts[1];
    const tab = WORKSPACE_TABS.find((t) => t === params.get("tab")) ?? "about";
    const only = params.get("only") === "1";
    const id = params.get("conversation") ?? "";
    const conversation = tab === "conversations" && /^\d{1,15}$/.test(id) ? Number(id) : null;
    if (parts[2] === "f" && parts.length > 3) return { name: "workspace", slug, path: parts.slice(3).join("/"), search: null, tab, only, conversation };
    // Links from before the two columns: the history is now the Activity tab
    if (parts[2] === "history") return { name: "workspace", slug, path: null, search: null, tab: "activity", only: false };
    if (parts[2] === "search") return { name: "workspace", slug, path: null, search: params.get("q") ?? "", tab, only: false, conversation };
    return { name: "workspace", slug, path: null, search: null, tab, only: false, conversation };
  }
  return { name: "home", category: null, archived: false, newOpen, tags };
}

const enc = encodeURIComponent;
const encPath = (p: string) => p.split("/").map(enc).join("/");

/** The address of a place in a workspace */
export function workspaceHref(l: WorkspaceLocation): string {
  let out = `#/w/${enc(l.slug)}`;
  const q: string[] = [];
  if (l.search !== null) {
    out += "/search";
    q.push(`q=${enc(l.search)}`);
  } else if (l.path) out += `/f/${encPath(l.path)}`;
  if (l.tab !== "about") q.push(`tab=${l.tab}`);
  if (l.tab === "conversations" && l.conversation) q.push(`conversation=${l.conversation}`);
  if (l.only && l.path && l.search === null) q.push("only=1");
  return q.length ? `${out}?${q.join("&")}` : out;
}

/** The home: every workspace, or one category's, or the archived ones; maybe only those with every one of `tags` */
function listHref(o: { category?: string | null; archived?: boolean; tags?: readonly string[] }): string {
  const base = o.archived ? "#/archived" : o.category ? `#/c/${enc(o.category)}` : "#/";
  return o.tags?.length ? `${base}?tag=${o.tags.map(enc).join(",")}` : base;
}

export const hrefs = {
  home: () => "#/",
  list: listHref,
  /** The workspaces with this tag */
  tag: (t: string) => listHref({ tags: [t] }),
  newWorkspace: () => "#/?new=1",
  category: (c: string) => `#/c/${enc(c)}`,
  archived: () => "#/archived",
  workspace: (slug: string) => `#/w/${enc(slug)}`,
  file: (slug: string, path: string) => `#/w/${enc(slug)}/f/${encPath(path)}`,
  search: (slug: string, q: string) => `#/w/${enc(slug)}/search?q=${enc(q)}`,
  activity: () => "#/activity",
  people: () => "#/people",
  invite: () => "#/people?invite=1",
  person: (id: number) => `#/people/${id}`,
  account: () => "#/account",
  admin: (tab: AdminTab = "sessions") => (tab === "sessions" ? "#/admin" : `#/admin/${tab}`),
};
