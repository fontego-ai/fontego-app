// Talks to /v1 with the browser session (an HttpOnly cookie). Changes carry the header the server asks for.

import type { Commit, ErrorBody, InstanceInfo, LinkInfo, Me, Member, SearchHit, TreeResponse, WorkspaceInfo } from "../../core/src/types.ts";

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
