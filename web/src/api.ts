// Talks to /v1 with the browser session (an HttpOnly cookie). Changes carry the header the server asks for.

import type {
  ActivityRequest,
  AppGrantRequest,
  HistoryRequest,
  CreateTokenRequest,
  CreateWorkspaceRequest,
  RenameSessionRequest,
  UpdateMeRequest,
  UpdateUserRequest,
  UpdateWorkspaceRequest,
} from "../../core/src/schemas.ts";
import type {
  AccessEntry,
  AccountEdit,
  ActivityResponse,
  AdminApp,
  AdminSession,
  AdminTagsResponse,
  AdminToken,
  AdminWorkspace,
  AppsResponse,
  AuthorizationRequest,
  CategoriesResponse,
  ChangeSetResult,
  ClosedSession,
  DisconnectedApp,
  ErrorBody,
  ExtensionsResponse,
  FileMeta,
  FoldersResponse,
  HistoryRemoval,
  HistoryRemovalList,
  HistoryResponse,
  InstanceInfo,
  InvitationResult,
  LinkInfo,
  MailStatus,
  Me,
  MembersResponse,
  MySessionsResponse,
  NewToken,
  OutboxMessage,
  PathRule,
  PeopleResponse,
  PersonDetail,
  PreferenceEntry,
  PreferencesResponse,
  PresenceAnnouncement,
  RevokedToken,
  SearchHit,
  SessionInfo,
  SettingEntry,
  SettingValue,
  TagChange,
  TemplatesResponse,
  TokensResponse,
  TreeResponse,
  UserSummary,
  WorkspaceInfo,
} from "../../core/src/types.ts";
import type {
  ConversationDeleted,
  ConversationDetail,
  ConversationsResponse,
  ConversationStarted,
  ConversationSummary,
  MessageSent,
  StartConversationRequest,
} from "../../core/src/conversations.ts";
import type { FilesView } from "../../core/src/preferences.ts";
import type { SetPresenceRequest } from "../../core/src/schemas.ts";

/** Someone in a path: the web app names people by id, which stays when their email changes */
type PersonRef = number;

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
/**
 * Where a file's bytes are: as it is now or, with `rev`, as it was at that commit, which is what a page showing one
 * revision asks for (its tree's), so the file matches the folders around it
 */
export const fileUrl = (ws: string, path: string, o: { download?: boolean; rev?: string | null } = {}) => {
  const q = new URLSearchParams();
  if (o.rev) q.set("rev", o.rev);
  if (o.download) q.set("download", "1");
  const query = q.toString();
  return `/v1/workspaces/${enc(ws)}/files/${encPath(path)}${query ? `?${query}` : ""}`;
};

export const api = {
  me: (signal?: AbortSignal) => get<Me>("/v1/me", signal),
  /** Your own name; your email is changed by a server admin */
  updateMe: (body: UpdateMeRequest) => call<Me>("PATCH", "/v1/me", body),
  /** Where you are signed in, the one this browser uses marked */
  mySessions: (signal?: AbortSignal) => get<MySessionsResponse>("/v1/me/sessions", signal).then((r) => r.sessions),
  closeMySession: (id: number) => call<ClosedSession>("DELETE", `/v1/me/sessions/${id}`),
  /** Another name for one of your sessions: what this list shows for that browser or machine */
  renameMySession: (id: number, label: string) => call<SessionInfo>("PATCH", `/v1/me/sessions/${id}`, { label } satisfies RenameSessionRequest),
  /** Your tokens that still work, for CI and scripts; never their secrets */
  myTokens: (signal?: AbortSignal) => get<TokensResponse>("/v1/me/tokens", signal).then((r) => r.tokens),
  /** A new token: the only answer with its secret */
  createToken: (body: CreateTokenRequest) => call<NewToken>("POST", "/v1/me/tokens", body),
  revokeMyToken: (id: number) => call<RevokedToken>("DELETE", `/v1/me/tokens/${id}`),
  /** The apps you connected through OAuth (claude.ai...) that still work */
  myApps: (signal?: AbortSignal) => get<AppsResponse>("/v1/me/apps", signal).then((r) => r.apps),
  disconnectMyApp: (id: number) => call<DisconnectedApp>("DELETE", `/v1/me/apps/${id}`),
  /** Everyone with an account, with the workspaces each shares with you (for a server admin: all, and their account) */
  people: (signal?: AbortSignal) => get<PeopleResponse>("/v1/people", signal).then((r) => r.people),
  person: (id: PersonRef, signal?: AbortSignal) => get<PersonDetail>(`/v1/people/${id}`, signal),
  /** With a code of someone else than who this browser is signed in as: 409 other_account, unless `switchAccount` */
  signIn: (body: { email: string; password: string } | { code: string; switchAccount?: boolean }) => call<{ user: Me["user"] }>("POST", "/v1/session", body),
  /** What a one-time link is for; the secret goes in the path to the API, never in a page's URL query */
  link: (token: string, signal?: AbortSignal) => get<LinkInfo>(`/v1/links/${enc(token)}`, signal),
  useLink: (token: string, body: { password: string; name?: string }) => call<{ user: Me["user"] }>("POST", `/v1/links/${enc(token)}`, body),
  requestReset: (email: string) => call<{ ok: true }>("POST", "/v1/password-reset", { email }),
  instance: (signal?: AbortSignal) => get<InstanceInfo>("/v1/instance", signal),
  /** An app asking to connect, as the page shows it: who, where the answer goes, what it asks, your workspaces */
  authorization: (query: URLSearchParams, signal?: AbortSignal) => get<AuthorizationRequest>(`/v1/oauth/authorize?${query}`, signal),
  /** Connect a CLI or an app (with what you give it), or refuse: the answer says where to send the browser back */
  authorize: (request: Record<string, string>, answer: { approve: boolean } & Partial<AppGrantRequest>) =>
    call<{ redirect: string }>("POST", "/v1/oauth/authorize", { ...request, ...answer }),
  deviceInfo: (code: string, signal?: AbortSignal) => get<{ machine: string; requestedAt: string; expiresAt: string }>(`/v1/oauth/device/${enc(code)}`, signal),
  deviceDecide: (code: string, approve: boolean) => call<{ ok: true }>("POST", `/v1/oauth/device/${enc(code)}`, { approve }),
  signOut: () => call<{ ok: true }>("DELETE", "/v1/session"),
  workspaces: (signal?: AbortSignal) => get<{ workspaces: WorkspaceInfo[] }>("/v1/workspaces", signal).then((r) => r.workspaces),
  workspace: (ws: string, signal?: AbortSignal) => get<WorkspaceInfo>(`/v1/workspaces/${enc(ws)}`, signal),
  members: (ws: string, signal?: AbortSignal) => get<MembersResponse>(`/v1/workspaces/${enc(ws)}/members`, signal).then((r) => r.members),
  /** What a workspace protects and rejects; any member may read it */
  paths: (ws: string, signal?: AbortSignal) => get<{ rules: PathRule[] }>(`/v1/workspaces/${enc(ws)}/paths`, signal).then((r) => r.rules),
  /** Every file and folder, at that commit (the workspace's head as the page knows it) */
  tree: (ws: string, rev: string, signal?: AbortSignal) => get<TreeResponse>(`/v1/workspaces/${enc(ws)}/tree?recursive=1&rev=${enc(rev)}`, signal),
  /** One folder ("" the top) with the last change of each entry and of the folder itself, at that commit */
  lastChanges: (ws: string, rev: string, folder: string, signal?: AbortSignal) =>
    get<TreeResponse>(`/v1/workspaces/${enc(ws)}/tree?last=1&rev=${enc(rev)}${folder ? `&path=${enc(folder)}` : ""}`, signal),
  /** Commits, newest first, of the workspace or of a path, a page at a time: as `fontego log` */
  history: (ws: string, q: Omit<HistoryRequest, "files"> & { files?: boolean }, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...q, files: q.files ? "1" : "" })) if (v) params.set(k, String(v));
    return get<HistoryResponse>(`/v1/workspaces/${enc(ws)}/history?${params}`, signal);
  },
  /** Changes of every workspace this person reads, newest first, a page at a time: as `fontego activity` */
  activity: (q: ActivityRequest, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v) params.set(k, v);
    return get<ActivityResponse>(`/v1/activity?${params}`, signal);
  },
  /** One file written or deleted from the web: a change set of one operation, as `fontego write` and `fontego rm` send */
  writeFile: (ws: string, path: string, content: string, baseHash: string | null, message: string) =>
    call<ChangeSetResult>("POST", `/v1/workspaces/${enc(ws)}/changes`, { baseCommit: null, message, client: "web", ops: [{ op: "put", path, content, baseHash }] }),
  deleteFile: (ws: string, path: string, baseHash: string, message: string) =>
    call<ChangeSetResult>("POST", `/v1/workspaces/${enc(ws)}/changes`, { baseCommit: null, message, client: "web", ops: [{ op: "delete", path, baseHash }] }),
  /** The top-level folders and what goes in each; their admins set and unset the lines */
  folders: (ws: string, signal?: AbortSignal) => get<FoldersResponse>(`/v1/workspaces/${enc(ws)}/folders`, signal).then((r) => r.folders),
  describeFolder: (ws: string, folder: string, description: string) =>
    call<FoldersResponse>("PUT", `/v1/workspaces/${enc(ws)}/folders/${enc(folder)}`, { description }).then((r) => r.folders),
  undescribeFolder: (ws: string, folder: string) => call<FoldersResponse>("DELETE", `/v1/workspaces/${enc(ws)}/folders/${enc(folder)}`).then((r) => r.folders),
  /** The instance's list of categories (fixed), or the ones in use */
  categories: (signal?: AbortSignal) => get<CategoriesResponse>("/v1/categories", signal),
  /** The extensions installed with the server and the views each adds: the same list as `fontego extensions` */
  extensions: (signal?: AbortSignal) => get<ExtensionsResponse>("/v1/extensions", signal),
  /** The person's own preferences, kept with their account */
  preferences: (signal?: AbortSignal) => get<PreferencesResponse>("/v1/me/preferences", signal).then((r) => r.preferences),
  setPinned: (pinned: string[]) => call<PreferenceEntry>("PUT", "/v1/me/preferences/pinned", { value: pinned }),
  pin: (slug: string) => call<PreferenceEntry>("PUT", `/v1/me/preferences/pinned/${enc(slug)}`),
  unpin: (slug: string) => call<PreferenceEntry>("DELETE", `/v1/me/preferences/pinned/${enc(slug)}`),
  setFilesView: (view: FilesView) => call<PreferenceEntry>("PUT", "/v1/me/preferences/filesView", { value: view }),
  /** Where this tab is, so others see it: the same route as `fontego here` */
  presence: {
    announce: (ws: string, body: SetPresenceRequest) => call<PresenceAnnouncement>("PUT", `/v1/workspaces/${enc(ws)}/presence`, body),
    /** Takes it back; `keepalive` lets it go out while the page closes */
    leave(ws: string, tab: string, keepalive = false) {
      void fetch(`/v1/workspaces/${enc(ws)}/presence?tab=${enc(tab)}`, {
        method: "DELETE",
        credentials: "same-origin",
        keepalive,
        headers: { "x-requested-with": "fontego-web" },
      }).catch(() => {});
    },
  },
  /** The conversations of a workspace, most recently active first: open ones, or closed ones too with `all` */
  conversations: (ws: string, all: boolean, signal?: AbortSignal) => get<ConversationsResponse>(`/v1/conversations?workspace=${enc(ws)}${all ? "&all=1" : ""}`, signal),
  /** One conversation: its last `last` messages, or those after message `after`; reading counts as read */
  conversation: (ws: string, id: number, o: { last?: number; after?: number } = {}, signal?: AbortSignal) =>
    get<ConversationDetail>(`/v1/workspaces/${enc(ws)}/conversations/${id}${o.after !== undefined ? `?after=${o.after}` : o.last ? `?last=${o.last}` : ""}`, signal),
  startConversation: (ws: string, body: StartConversationRequest) => call<ConversationStarted>("POST", `/v1/workspaces/${enc(ws)}/conversations`, body),
  sendToConversation: (ws: string, id: number, text: string) => call<MessageSent>("POST", `/v1/workspaces/${enc(ws)}/conversations/${id}/messages`, { text }),
  /** Closes a conversation whose topic is done, or opens it again */
  closeConversation: (ws: string, id: number, closed: boolean) => call<ConversationSummary>(closed ? "PUT" : "DELETE", `/v1/workspaces/${enc(ws)}/conversations/${id}/closed`),
  deleteConversation: (ws: string, id: number) => call<ConversationDeleted>("DELETE", `/v1/workspaces/${enc(ws)}/conversations/${id}`),
  search: (ws: string, q: string, signal?: AbortSignal) => get<{ hits: SearchHit[] }>(`/v1/workspaces/${enc(ws)}/search?q=${enc(q)}`, signal).then((r) => r.hits),
  /** Server admins only: the same routes `fontego admin ...` calls */
  admin: {
    invite: (body: { email: string; name?: string; admin?: boolean }) => call<InvitationResult>("POST", "/v1/admin/users/invitations", body),
    resend: (id: PersonRef) => call<InvitationResult>("POST", `/v1/admin/users/${id}/invitation`),
    sendReset: (id: PersonRef) => call<InvitationResult>("POST", `/v1/admin/users/${id}/password-reset`),
    disable: (id: PersonRef) => call<UserSummary>("POST", `/v1/admin/users/${id}/disable`),
    enable: (id: PersonRef) => call<UserSummary>("POST", `/v1/admin/users/${id}/enable`),
    setAdmin: (id: PersonRef, admin: boolean) => call<UserSummary>(admin ? "PUT" : "DELETE", `/v1/admin/users/${id}/admin`),
    /** Their name or email; a new email is what they sign in with from then on */
    editUser: (id: PersonRef, body: UpdateUserRequest) => call<AccountEdit>("PATCH", `/v1/admin/users/${id}`, body),
    remove: (id: PersonRef) => call<{ removed: string }>("DELETE", `/v1/admin/users/${id}`, { confirm: true }),
    sessions: (signal?: AbortSignal) => get<{ sessions: AdminSession[] }>("/v1/admin/sessions", signal).then((r) => r.sessions),
    closeSession: (id: number) => call<{ ok: true }>("DELETE", `/v1/admin/sessions/${id}`),
    tokens: () => call<{ tokens: AdminToken[] }>("GET", "/v1/admin/tokens").then((r) => r.tokens),
    revokeToken: (id: number) => call<RevokedToken>("DELETE", `/v1/admin/tokens/${id}`),
    apps: () => call<{ apps: AdminApp[] }>("GET", "/v1/admin/apps").then((r) => r.apps),
    disconnectApp: (id: number) => call<DisconnectedApp>("DELETE", `/v1/admin/apps/${id}`),
    workspaces: () => call<{ workspaces: AdminWorkspace[] }>("GET", "/v1/admin/workspaces").then((r) => r.workspaces),
    /** Every tag of this Fontego, archived workspaces too: what `fontego admin tags` lists */
    tags: (signal?: AbortSignal) => get<AdminTagsResponse>("/v1/admin/tags", signal).then((r) => r.tags),
    /** A tag renamed in every workspace that has it */
    renameTag: (tag: string, name: string) => call<TagChange>("PATCH", `/v1/admin/tags/${enc(tag)}`, { name }),
    /** A tag taken away from every workspace */
    removeTag: (tag: string) => call<TagChange>("DELETE", `/v1/admin/tags/${enc(tag)}`),
    createWorkspace: (body: Omit<CreateWorkspaceRequest, "git" | "branch" | "history">) => call<WorkspaceInfo>("POST", "/v1/workspaces", body),
    /** The templates a new workspace can start from, with what each brings besides its files */
    templates: (signal?: AbortSignal) => get<TemplatesResponse>("/v1/templates", signal),
    /** Its name, description, category, icon (null for none) or whole list of tags */
    editWorkspace: (slug: string, body: UpdateWorkspaceRequest) => call<WorkspaceInfo>("PATCH", `/v1/workspaces/${enc(slug)}`, body),
    /** Someone by id (a member already, or picked from People) or by the email typed in */
    setMember: (slug: string, who: PersonRef | string, role: string) => call<MembersResponse>("PUT", `/v1/workspaces/${enc(slug)}/members/${enc(String(who))}`, { role }),
    removeMember: (slug: string, who: PersonRef) => call<{ ok: true }>("DELETE", `/v1/workspaces/${enc(slug)}/members/${who}`),
    archive: (slug: string) => call<WorkspaceInfo>("PUT", `/v1/admin/workspaces/${enc(slug)}/archived`),
    unarchive: (slug: string) => call<WorkspaceInfo>("DELETE", `/v1/admin/workspaces/${enc(slug)}/archived`),
    deleteWorkspace: (slug: string, confirm: string) => call<{ deleted: string }>("DELETE", `/v1/admin/workspaces/${enc(slug)}`, { confirm }),
    /** What taking files or folders out of a workspace's whole history would take: nothing is done */
    checkRemoval: (slug: string, paths: string[]) => call<HistoryRemoval>("POST", `/v1/admin/workspaces/${enc(slug)}/history/removals`, { paths }),
    /** Takes them out, for good: the answer when it is done, or (202) while it runs */
    removeFromHistory: (slug: string, paths: string[], keepDays: number) =>
      call<HistoryRemoval>("POST", `/v1/admin/workspaces/${enc(slug)}/history/removals`, { paths, confirm: true, keepDays }),
    removals: (slug: string, signal?: AbortSignal) => get<HistoryRemovalList>(`/v1/admin/workspaces/${enc(slug)}/history/removals`, signal).then((r) => r.removals),
    undoRemoval: (slug: string, id: number) => call<HistoryRemoval>("POST", `/v1/admin/workspaces/${enc(slug)}/history/removals/${id}/undo`, { confirm: true }),
    dropRemovalCopy: (slug: string, id: number) => call<HistoryRemoval>("DELETE", `/v1/admin/workspaces/${enc(slug)}/history/removals/${id}/copy`, { confirm: true }),
    paths: (slug: string) => call<{ rules: PathRule[] }>("GET", `/v1/workspaces/${enc(slug)}/paths`).then((r) => r.rules),
    setPath: (slug: string, kind: PathRule["kind"], pattern: string, on: boolean) =>
      call<{ rules: PathRule[] }>(on ? "PUT" : "DELETE", `/v1/workspaces/${enc(slug)}/paths/${kind}/${encPath(pattern)}`),
    resetPaths: (slug: string, kind?: PathRule["kind"]) => call<{ rules: PathRule[] }>("DELETE", `/v1/workspaces/${enc(slug)}/paths${kind ? `?kind=${kind}` : ""}`),
    settings: () => call<{ settings: SettingEntry[] }>("GET", "/v1/admin/settings").then((r) => r.settings),
    setSetting: (key: string, value: SettingValue) => call<SettingEntry>("PUT", `/v1/admin/settings/${enc(key)}`, { value }),
    resetSetting: (key: string) => call<SettingEntry>("DELETE", `/v1/admin/settings/${enc(key)}`),
    mail: (signal?: AbortSignal) => get<MailStatus>("/v1/admin/mail", signal),
    outbox: () => call<{ messages: OutboxMessage[] }>("GET", "/v1/admin/mail/outbox").then((r) => r.messages),
    mailTest: (to: string) => call<{ status: string; reason?: string }>("POST", "/v1/admin/mail/test", { to }),
    audit: (q: Record<string, string>) => call<{ entries: AccessEntry[] }>("GET", `/v1/admin/audit?${new URLSearchParams(q)}`).then((r) => r.entries),
  },
  /** What a file is, without its bytes: for an image, which the page shows from its address, so it comes once */
  fileMeta: (ws: string, path: string, rev: string, signal?: AbortSignal) =>
    get<FileMeta>(`/v1/workspaces/${enc(ws)}/files/${encPath(path)}?meta=1&rev=${enc(rev)}`, signal),
  /** A file's bytes, as it is now or, with `rev`, as it was at that commit */
  async file(ws: string, path: string, signal?: AbortSignal, rev?: string | null): Promise<{ bytes: Uint8Array; mode: string; hash: string }> {
    const res = await fetch(fileUrl(ws, path, { rev }), { credentials: "same-origin", signal });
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
