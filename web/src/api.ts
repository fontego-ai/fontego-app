// Talks to /v1 with the browser session (an HttpOnly cookie). Changes carry the header the server asks for.

import type {
  AccessEntry,
  AdminSession,
  AdminToken,
  AdminWorkspace,
  ChangeEntry,
  ChangeSetResult,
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
    readonly details?: unknown,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, {
    method,
    signal,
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
    throw new ApiError(res.status, err?.code ?? "http", err?.message ?? `HTTP ${res.status}`, err?.hint, err?.details);
  }
  return (await res.json()) as T;
}

function get<T>(path: string, signal?: AbortSignal) {
  return call<T>("GET", path, undefined, signal);
}

const enc = encodeURIComponent;
export const encPath = (p: string) => p.split("/").map(enc).join("/");
export const fileUrl = (ws: string, path: string, download = false) =>
  `/v1/workspaces/${enc(ws)}/files/${encPath(path)}${download ? "?download=1" : ""}`;

export const api = {
  me: (signal?: AbortSignal) => get<Me>("/v1/me", signal),
  signIn: (body: { email: string; password: string } | { token: string } | { code: string }) => call<{ user: Me["user"] }>("POST", "/v1/session", body),
  /** What a one-time link is for; the secret goes in the path to the API, never in a page's URL query */
  link: (token: string, signal?: AbortSignal) => get<LinkInfo>(`/v1/links/${enc(token)}`, signal),
  useLink: (token: string, body: { password: string; name?: string }) => call<{ user: Me["user"] }>("POST", `/v1/links/${enc(token)}`, body),
  requestReset: (email: string) => call<{ ok: true }>("POST", "/v1/password-reset", { email }),
  instance: (signal?: AbortSignal) => get<InstanceInfo>("/v1/instance", signal),
  /** Connect a CLI, or refuse: the answer says where to send the browser back (the CLI, on this computer) */
  authorize: (body: Record<string, string | boolean>) => call<{ redirect: string }>("POST", "/v1/oauth/authorize", body),
  deviceInfo: (code: string, signal?: AbortSignal) => get<{ machine: string; requestedAt: string; expiresAt: string }>(`/v1/oauth/device/${enc(code)}`, signal),
  deviceDecide: (code: string, approve: boolean) => call<{ ok: true }>("POST", `/v1/oauth/device/${enc(code)}`, { approve }),
  signOut: () => call<{ ok: true }>("DELETE", "/v1/session"),
  workspaces: (signal?: AbortSignal) => get<{ workspaces: WorkspaceInfo[] }>("/v1/workspaces", signal).then((r) => r.workspaces),
  workspace: (ws: string, signal?: AbortSignal) => get<WorkspaceInfo>(`/v1/workspaces/${enc(ws)}`, signal),
  members: (ws: string, signal?: AbortSignal) => get<{ members: Member[] }>(`/v1/workspaces/${enc(ws)}/members`, signal).then((r) => r.members),
  /** What a workspace protects and rejects; any member may read it */
  paths: (ws: string, signal?: AbortSignal) => get<{ rules: PathRule[] }>(`/v1/workspaces/${enc(ws)}/paths`, signal).then((r) => r.rules),
  tree: (ws: string, signal?: AbortSignal) => get<TreeResponse>(`/v1/workspaces/${enc(ws)}/tree?recursive=1`, signal),
  history: (ws: string, path?: string | null, signal?: AbortSignal, limit = 50) =>
    get<{ commits: Commit[] }>(`/v1/workspaces/${enc(ws)}/history?limit=${limit}${path ? `&path=${enc(path)}` : ""}`, signal).then((r) => r.commits),
  /** One file written or deleted from the web: a change set of one operation, as `fontego write` and `fontego rm` send */
  writeFile: (ws: string, path: string, content: string, baseHash: string | null, message: string) =>
    call<ChangeSetResult>("POST", `/v1/workspaces/${enc(ws)}/changes`, { baseCommit: null, message, client: "web", ops: [{ op: "put", path, content, baseHash }] }),
  deleteFile: (ws: string, path: string, baseHash: string, message: string) =>
    call<ChangeSetResult>("POST", `/v1/workspaces/${enc(ws)}/changes`, { baseCommit: null, message, client: "web", ops: [{ op: "delete", path, baseHash }] }),
  search: (ws: string, q: string, signal?: AbortSignal) => get<{ hits: SearchHit[] }>(`/v1/workspaces/${enc(ws)}/search?q=${enc(q)}`, signal).then((r) => r.hits),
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
  async file(ws: string, path: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; mode: string; hash: string }> {
    const res = await fetch(fileUrl(ws, path), { credentials: "same-origin", signal });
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
