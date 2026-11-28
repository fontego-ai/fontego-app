// Talks to /v1 with the browser session (an HttpOnly cookie). Changes carry the header the server asks for.

import type {
  AccessEntry,
  AdminSession,
  AdminToken,
  AdminWorkspace,
  ChangeEntry,
  Commit,
  ErrorBody,
  InstanceInfo,
  InvitationResult,
  LinkInfo,
  MailStatus,
  Me,
  Member,
  OutboxMessage,
  PathRule,
  SearchHit,
  SettingEntry,
  SettingValue,
  TreeResponse,
  UserSummary,
  WorkspaceInfo,
} from "../../core/src/types.ts";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: { "x-requested-with": "fontego-web", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let err: ErrorBody["error"] | undefined;
    try {
      err = ((await res.json()) as ErrorBody).error;
    } catch {
      // not JSON
    }
    throw new ApiError(res.status, err?.code ?? "http", err?.message ?? `HTTP ${res.status}`, err?.hint);
  }
  return (await res.json()) as T;
}

const enc = encodeURIComponent;
export const encPath = (p: string) => p.split("/").map(enc).join("/");
export const fileUrl = (ws: string, path: string, download = false) =>
  `/v1/workspaces/${enc(ws)}/files/${encPath(path)}${download ? "?download=1" : ""}`;

export const api = {
  me: () => call<Me>("GET", "/v1/me"),
  signIn: (body: { email: string; password: string } | { token: string } | { code: string }) => call<{ user: Me["user"] }>("POST", "/v1/session", body),
  /** What a one-time link is for; the secret goes in the path to the API, never in a page's URL query */
  link: (token: string) => call<LinkInfo>("GET", `/v1/links/${enc(token)}`),
  useLink: (token: string, body: { password: string; name?: string }) => call<{ user: Me["user"] }>("POST", `/v1/links/${enc(token)}`, body),
  requestReset: (email: string) => call<{ ok: true }>("POST", "/v1/password-reset", { email }),
  instance: () => call<InstanceInfo>("GET", "/v1/instance"),
  /** Connect a CLI, or refuse: the answer says where to send the browser back (the CLI, on this computer) */
  authorize: (body: Record<string, string | boolean>) => call<{ redirect: string }>("POST", "/v1/oauth/authorize", body),
  deviceInfo: (code: string) => call<{ machine: string; requestedAt: string; expiresAt: string }>("GET", `/v1/oauth/device/${enc(code)}`),
  deviceDecide: (code: string, approve: boolean) => call<{ ok: true }>("POST", `/v1/oauth/device/${enc(code)}`, { approve }),
  signOut: () => call<{ ok: true }>("DELETE", "/v1/session"),
  workspaces: () => call<{ workspaces: WorkspaceInfo[] }>("GET", "/v1/workspaces").then((r) => r.workspaces),
  workspace: (ws: string) => call<WorkspaceInfo>("GET", `/v1/workspaces/${enc(ws)}`),
  members: (ws: string) => call<{ members: Member[] }>("GET", `/v1/workspaces/${enc(ws)}/members`).then((r) => r.members),
  tree: (ws: string) => call<TreeResponse>("GET", `/v1/workspaces/${enc(ws)}/tree?recursive=1`),
  history: (ws: string, path?: string) =>
    call<{ commits: Commit[] }>("GET", `/v1/workspaces/${enc(ws)}/history?limit=50${path ? `&path=${enc(path)}` : ""}`).then((r) => r.commits),
  search: (ws: string, q: string) => call<{ hits: SearchHit[] }>("GET", `/v1/workspaces/${enc(ws)}/search?q=${enc(q)}`).then((r) => r.hits),
  /** Server admins only: the same routes `fontego admin ...` calls */
  admin: {
    users: () => call<{ users: UserSummary[] }>("GET", "/v1/admin/users").then((r) => r.users),
    invite: (body: { email: string; name?: string; admin?: boolean }) => call<InvitationResult>("POST", "/v1/admin/users/invitations", body),
    resend: (email: string) => call<InvitationResult>("POST", `/v1/admin/users/${enc(email)}/invitation`),
    sendReset: (email: string) => call<InvitationResult>("POST", `/v1/admin/users/${enc(email)}/password-reset`),
    disable: (email: string) => call<UserSummary>("POST", `/v1/admin/users/${enc(email)}/disable`),
    enable: (email: string) => call<UserSummary>("POST", `/v1/admin/users/${enc(email)}/enable`),
    setAdmin: (email: string, admin: boolean) => call<UserSummary>(admin ? "PUT" : "DELETE", `/v1/admin/users/${enc(email)}/admin`),
    remove: (email: string) => call<{ removed: string }>("DELETE", `/v1/admin/users/${enc(email)}`, { confirm: true }),
    sessions: () => call<{ sessions: AdminSession[] }>("GET", "/v1/admin/sessions").then((r) => r.sessions),
    closeSession: (id: number) => call<{ ok: true }>("DELETE", `/v1/admin/sessions/${id}`),
    tokens: () => call<{ tokens: AdminToken[] }>("GET", "/v1/admin/tokens").then((r) => r.tokens),
    revokeToken: (id: number) => call<{ ok: true }>("DELETE", `/v1/admin/tokens/${id}`),
    workspaces: () => call<{ workspaces: AdminWorkspace[] }>("GET", "/v1/admin/workspaces").then((r) => r.workspaces),
    createWorkspace: (body: { slug: string; name?: string; description?: string; category?: string }) => call<WorkspaceInfo>("POST", "/v1/workspaces", body),
    editWorkspace: (slug: string, body: { name?: string; description?: string; category?: string }) => call<WorkspaceInfo>("PATCH", `/v1/workspaces/${enc(slug)}`, body),
    setMember: (slug: string, email: string, role: string) => call<{ members: Member[] }>("PUT", `/v1/workspaces/${enc(slug)}/members/${enc(email)}`, { role }),
    removeMember: (slug: string, email: string) => call<{ ok: true }>("DELETE", `/v1/workspaces/${enc(slug)}/members/${enc(email)}`),
    archive: (slug: string) => call<WorkspaceInfo>("PUT", `/v1/admin/workspaces/${enc(slug)}/archived`),
    unarchive: (slug: string) => call<WorkspaceInfo>("DELETE", `/v1/admin/workspaces/${enc(slug)}/archived`),
    deleteWorkspace: (slug: string, confirm: string) => call<{ deleted: string }>("DELETE", `/v1/admin/workspaces/${enc(slug)}`, { confirm }),
    paths: (slug: string) => call<{ rules: PathRule[] }>("GET", `/v1/workspaces/${enc(slug)}/paths`).then((r) => r.rules),
    setPath: (slug: string, kind: PathRule["kind"], pattern: string, on: boolean) =>
      call<{ rules: PathRule[] }>(on ? "PUT" : "DELETE", `/v1/workspaces/${enc(slug)}/paths/${kind}/${encPath(pattern)}`),
    resetPaths: (slug: string, kind?: PathRule["kind"]) => call<{ rules: PathRule[] }>("DELETE", `/v1/workspaces/${enc(slug)}/paths${kind ? `?kind=${kind}` : ""}`),
    settings: () => call<{ settings: SettingEntry[] }>("GET", "/v1/admin/settings").then((r) => r.settings),
    setSetting: (key: string, value: SettingValue) => call<SettingEntry>("PUT", `/v1/admin/settings/${enc(key)}`, { value }),
    resetSetting: (key: string) => call<SettingEntry>("DELETE", `/v1/admin/settings/${enc(key)}`),
    mail: () => call<MailStatus>("GET", "/v1/admin/mail"),
    outbox: () => call<{ messages: OutboxMessage[] }>("GET", "/v1/admin/mail/outbox").then((r) => r.messages),
    mailTest: (to: string) => call<{ status: string; reason?: string }>("POST", "/v1/admin/mail/test", { to }),
    audit: (q: Record<string, string>) => call<{ entries: AccessEntry[] }>("GET", `/v1/admin/audit?${new URLSearchParams(q)}`).then((r) => r.entries),
    changes: (q: Record<string, string>) => call<{ changes: ChangeEntry[] }>("GET", `/v1/admin/audit/changes?${new URLSearchParams(q)}`).then((r) => r.changes),
  },
  async file(ws: string, path: string): Promise<{ bytes: Uint8Array; mode: string; hash: string }> {
    const res = await fetch(fileUrl(ws, path), { credentials: "same-origin" });
    if (!res.ok) {
      let err: ErrorBody["error"] | undefined;
      try {
        err = ((await res.json()) as ErrorBody).error;
      } catch {
        // not JSON
      }
      throw new ApiError(res.status, err?.code ?? "http", err?.message ?? `HTTP ${res.status}`, err?.hint);
    }
    return { bytes: new Uint8Array(await res.arrayBuffer()), mode: res.headers.get("x-file-mode") ?? "100644", hash: res.headers.get("x-blob-hash") ?? "" };
  },
};
