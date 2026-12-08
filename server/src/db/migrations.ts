// The database's history, in order. A database at version N runs migrations N+1 and on, and its version is kept in
// SQLite's user_version. Only add at the end: never edit or reorder a migration that has shipped.

export const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id          INTEGER PRIMARY KEY,
    email       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name        TEXT NOT NULL DEFAULT '',
    is_admin    INTEGER NOT NULL DEFAULT 0,
    disabled    INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL
  );
  CREATE TABLE tokens (
    id           INTEGER PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    hash         TEXT NOT NULL UNIQUE,            -- sha256 of the token; the token itself is never stored
    label        TEXT NOT NULL DEFAULT '',
    kind         TEXT NOT NULL DEFAULT 'person' CHECK (kind IN ('person', 'agent')),
    created_at   TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at   TEXT
  );
  CREATE TABLE workspaces (
    id          INTEGER PRIMARY KEY,
    slug        TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    category    TEXT NOT NULL DEFAULT '',
    node        TEXT NOT NULL DEFAULT 'local',      -- where the workspace lives; one node in v1
    created_at  TEXT NOT NULL,
    archived    INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE members (
    workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role         TEXT NOT NULL CHECK (role IN ('reader', 'editor', 'admin')),
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE TABLE changes (                         -- who wrote each commit, whatever the commit's author says
    id          INTEGER PRIMARY KEY,
    workspace   TEXT NOT NULL,
    commit_id   TEXT NOT NULL,
    parent      TEXT,
    user_id     INTEGER NOT NULL,
    token_id    INTEGER NOT NULL,
    client      TEXT NOT NULL DEFAULT '',
    paths       TEXT NOT NULL,                    -- JSON
    created_at  TEXT NOT NULL
  );
  CREATE TABLE access_log (
    id          INTEGER PRIMARY KEY,
    at          TEXT NOT NULL,
    user_id     INTEGER,
    token_id    INTEGER,
    method      TEXT NOT NULL,
    route       TEXT NOT NULL,
    workspace   TEXT,
    status      INTEGER NOT NULL
  );
  CREATE INDEX access_log_at ON access_log(at);
  `,
  `
  CREATE TABLE login_codes (                     -- one-time codes that open a browser session (fontego open)
    hash        TEXT PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    used_at     TEXT
  );
  `,
  `
  CREATE TABLE outbox (                          -- mail: what went out, and what waits for an admin to pass on
    id          INTEGER PRIMARY KEY,
    created_at  TEXT NOT NULL,
    to_addr     TEXT NOT NULL,
    subject     TEXT NOT NULL,
    kind        TEXT NOT NULL,
    status      TEXT NOT NULL CHECK (status IN ('sent', 'held')),
    link        TEXT,                            -- only while held: what the admin passes on by hand
    reason      TEXT
  );
  CREATE INDEX outbox_status ON outbox(status, created_at);
  `,
  `
  ALTER TABLE users ADD COLUMN password_hash TEXT;       -- Argon2id; NULL until the person sets one
  ALTER TABLE users ADD COLUMN password_set_at TEXT;
  CREATE TABLE links (                           -- one-time links: set up the first admin, accept an invitation, reset a password
    id          INTEGER PRIMARY KEY,
    hash        TEXT NOT NULL UNIQUE,            -- sha256 of the link's secret; the secret itself is never stored
    purpose     TEXT NOT NULL CHECK (purpose IN ('setup', 'invite', 'reset')),
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_by  INTEGER,
    created_at  TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    used_at     TEXT
  );
  CREATE INDEX links_user ON links(user_id);
  `,
  `
  CREATE TABLE sessions (                        -- a browser or a machine with the CLI, signed in as someone
    id            INTEGER PRIMARY KEY,
    user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind          TEXT NOT NULL CHECK (kind IN ('web', 'cli')),
    label         TEXT NOT NULL DEFAULT '',      -- the browser, or the machine's name
    created_at    TEXT NOT NULL,
    last_used_at  TEXT NOT NULL,
    expires_at    TEXT NOT NULL,                 -- the most it can live: created_at plus the policy's maxDays
    revoked_at    TEXT,
    revoke_reason TEXT
  );
  CREATE INDEX sessions_user ON sessions(user_id);
  CREATE TABLE session_secrets (                 -- what proves a session: the browser's cookie, or the CLI's tokens
    hash        TEXT PRIMARY KEY,                -- sha256 of the secret; the secret itself is never stored
    session_id  INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL CHECK (kind IN ('cookie', 'access', 'refresh')),
    created_at  TEXT NOT NULL,
    expires_at  TEXT,                            -- access tokens: one hour
    used_at     TEXT                             -- refresh tokens: spent when swapped for new ones
  );
  CREATE INDEX session_secrets_session ON session_secrets(session_id);
  CREATE TABLE changes_new (                     -- who wrote each commit: now a session or a token
    id          INTEGER PRIMARY KEY,
    workspace   TEXT NOT NULL,
    commit_id   TEXT NOT NULL,
    parent      TEXT,
    user_id     INTEGER NOT NULL,
    token_id    INTEGER,
    session_id  INTEGER,
    client      TEXT NOT NULL DEFAULT '',
    paths       TEXT NOT NULL,                    -- JSON
    created_at  TEXT NOT NULL
  );
  INSERT INTO changes_new (id, workspace, commit_id, parent, user_id, token_id, client, paths, created_at)
    SELECT id, workspace, commit_id, parent, user_id, token_id, client, paths, created_at FROM changes;
  DROP TABLE changes;
  ALTER TABLE changes_new RENAME TO changes;
  ALTER TABLE access_log ADD COLUMN session_id INTEGER;
  -- Browser sessions were tokens that never expired. They become sessions with a lifetime: sign in once more.
  UPDATE tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE label = 'web session' AND revoked_at IS NULL;
  `,
  `
  CREATE TABLE oauth_grants (                    -- OAuth authorization codes and device codes, minutes long
    id              INTEGER PRIMARY KEY,
    kind            TEXT NOT NULL CHECK (kind IN ('code', 'device')),
    hash            TEXT NOT NULL UNIQUE,        -- sha256 of the authorization code or the device code
    user_code_hash  TEXT UNIQUE,                 -- device flow: sha256 of the short code a person types
    client_id       TEXT NOT NULL,
    redirect_uri    TEXT,
    code_challenge  TEXT,
    machine         TEXT NOT NULL DEFAULT '',
    user_id         INTEGER REFERENCES users(id) ON DELETE CASCADE,
    status          TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'used')),
    created_at      TEXT NOT NULL,
    expires_at      TEXT NOT NULL,
    polled_at       TEXT
  );
  `,
  `
  ALTER TABLE access_log ADD COLUMN agent TEXT;  -- the agent that ran the client, as the client says (fontego-agent header)
  ALTER TABLE changes ADD COLUMN agent TEXT;
  `,
  `
  CREATE TABLE settings (                        -- what server admins set from the web or the CLI; the config wins over it
    key         TEXT PRIMARY KEY,                -- displayName, smtp.host, sessions.web.idleDays...
    value       TEXT NOT NULL,                   -- JSON
    updated_at  TEXT NOT NULL,
    updated_by  INTEGER REFERENCES users(id) ON DELETE SET NULL
  );
  `,
  `
  ALTER TABLE workspaces ADD COLUMN archived_at TEXT;  -- when a server admin archived it (archived = 1)
  UPDATE workspaces SET archived_at = created_at WHERE archived = 1;
  `,
  `
  ALTER TABLE workspaces ADD COLUMN protected_paths TEXT;  -- JSON list of patterns; NULL: the instance's default
  ALTER TABLE workspaces ADD COLUMN rejected_paths TEXT;
  `,
  `
  -- While a workspace is being created: the creation that reserved its id ("<pid>:<random>"). NULL once it is ready;
  -- until then nobody sees it.
  ALTER TABLE workspaces ADD COLUMN creating TEXT;
  `,
  `
  CREATE INDEX changes_commit ON changes(workspace, commit_id);  -- is a commit in the change log (files/write.ts)
  `,
  `
  -- When each person last used the API, to the minute. The access log moves it forward (audit.ts), so reading it
  -- doesn't mean reading the whole log. It starts from what the log already says, in one pass.
  ALTER TABLE users ADD COLUMN last_active_at TEXT;
  UPDATE users SET last_active_at = a.at
    FROM (SELECT user_id, MAX(at) AS at FROM access_log WHERE user_id IS NOT NULL GROUP BY user_id) AS a
    WHERE a.user_id = users.id;
  CREATE INDEX members_user ON members(user_id);  -- the workspaces someone is in (accounts/people.ts)
  -- An account's id is never given twice: commits carry it (User-Id), the logs keep it and the web app links to people
  -- by it, so a removed account's id must not come back for someone new (SQLite would reuse the highest one). The
  -- highest id ever given, also those the logs still name, kept up by a trigger; Users.create counts from it.
  CREATE TABLE user_ids (last INTEGER NOT NULL);
  INSERT INTO user_ids (last) SELECT MAX(
    COALESCE((SELECT MAX(id) FROM users), 0),
    COALESCE((SELECT MAX(user_id) FROM changes), 0),
    COALESCE((SELECT MAX(user_id) FROM access_log), 0));
  CREATE TRIGGER user_ids_last AFTER INSERT ON users BEGIN UPDATE user_ids SET last = MAX(last, NEW.id); END;
  `,
  `
  CREATE TABLE folder_descriptions (             -- what goes in each top-level folder, as a workspace's admins say
    workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    path         TEXT NOT NULL,                  -- the folder, as normalizePath leaves it; top-level only, for now
    description  TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    updated_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
    PRIMARY KEY (workspace_id, path)
  );
  CREATE TABLE preferences (                     -- what each person chooses for themselves (core: preferences.ts)
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key         TEXT NOT NULL,                   -- pinned, filesView...
    value       TEXT NOT NULL,                   -- JSON
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (user_id, key)
  );
  `,
  `
  -- Every commit of every workspace, read from its Git history (imported ones too), so activity across workspaces is a
  -- query and not a walk through each history (activity/history.ts). Derived data: Git is the truth, and a workspace
  -- whose history doesn't match is read again. Rows go in oldest first, so the id breaks ties of date, and a commit
  -- that comes in later never lands before a page someone already read.
  CREATE TABLE commits (
    id            INTEGER PRIMARY KEY,
    workspace_id  INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    commit_id     TEXT NOT NULL,
    parents       TEXT NOT NULL,                 -- space-separated
    at            INTEGER NOT NULL,              -- the author's date in seconds: the order
    date          TEXT NOT NULL,                 -- the same date, as Git gives it
    author_name   TEXT NOT NULL,
    author_email  TEXT NOT NULL,
    message       TEXT NOT NULL,
    trailers      TEXT NOT NULL,                 -- JSON
    user_id       INTEGER,                       -- who wrote it through the gate, as the change log says; NULL otherwise
    token_id      INTEGER,
    session_id    INTEGER,
    agent         TEXT,
    client        TEXT,
    files         TEXT NOT NULL,                 -- JSON: its first files
    files_total   INTEGER NOT NULL,
    UNIQUE (workspace_id, commit_id)
  );
  -- Every page names its workspaces and goes newest first: each index starts with what a filter fixes, then the
  -- workspace, then the order, so SQLite reads at most a page from each workspace.
  CREATE INDEX commits_workspace ON commits(workspace_id, at, id);
  CREATE INDEX commits_kind ON commits(workspace_id, agent IS NOT NULL, at, id);
  CREATE INDEX commits_user ON commits(user_id, workspace_id, at, id);
  CREATE INDEX commits_author ON commits(author_email COLLATE NOCASE, workspace_id, at, id);
  CREATE TABLE commit_index (                    -- how far each workspace's history is in commits
    workspace_id  INTEGER PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    head          TEXT,
    updated_at    TEXT NOT NULL
  );
  `,
  `
  -- A workspace's icon and tags, on its row: every list already reads the row, so they cost no query of their own.
  ALTER TABLE workspaces ADD COLUMN icon TEXT;                         -- a name of core's icons.ts, or NULL for none
  ALTER TABLE workspaces ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';   -- JSON: its tags as kept (normalizeTag), in order
  `,
  `
  -- Each person's photo (accounts/photos.ts): the square the server made of what they sent, in WebP. Its version (the
  -- start of its SHA-256) goes with the account, so whatever reads accounts knows where it is without another query;
  -- the bytes stay apart, so reading accounts never carries images.
  ALTER TABLE users ADD COLUMN photo TEXT;
  CREATE TABLE photos (
    user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    type        TEXT NOT NULL,                   -- image/webp
    bytes       BLOB NOT NULL,
    created_at  TEXT NOT NULL
  );
  `,
  `
  -- Each person's own tokens, for CI and scripts (2026-11-21). A token always ends, a year after it is made at the
  -- latest; it reaches every workspace of its person (all_workspaces, now and later) or those in token_workspaces; and
  -- it only reads unless its access is write. The ones from before become their person's for a year from now, reaching
  -- everything and writing, as they did. From now on each keeps its first characters (hint, not secret) and who made
  -- it when that wasn't its person (a server admin). Its kind (person or agent) goes: the activity tells people from
  -- agents by the agent that signs a change, not by the token.
  ALTER TABLE tokens ADD COLUMN expires_at TEXT;
  ALTER TABLE tokens ADD COLUMN access TEXT NOT NULL DEFAULT 'write' CHECK (access IN ('read', 'write'));
  ALTER TABLE tokens ADD COLUMN all_workspaces INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE tokens ADD COLUMN hint TEXT;
  ALTER TABLE tokens ADD COLUMN created_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
  ALTER TABLE tokens ADD COLUMN notice_at TEXT;      -- when its person was told it ends in a week
  UPDATE tokens SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+365 days');
  ALTER TABLE tokens DROP COLUMN kind;
  CREATE INDEX tokens_user ON tokens(user_id);
  CREATE TABLE token_workspaces (                    -- the workspaces a token reaches, when not all of them
    token_id     INTEGER NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
    workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    PRIMARY KEY (token_id, workspace_id)
  );
  CREATE INDEX token_workspaces_workspace ON token_workspaces(workspace_id);
  ALTER TABLE access_log ADD COLUMN target TEXT;     -- what a call acted on, when its operation says: "token 12"
  -- No id is given twice (db/ids.ts): commits, the logs, the web's links and a token's workspaces name things by id,
  -- and SQLite gives the highest one again once its row is gone. One row per table with the highest id it has ever
  -- given, also those the logs still name, kept up by a trigger on each. It takes over from user_ids.
  CREATE TABLE ids (name TEXT PRIMARY KEY, last INTEGER NOT NULL);
  INSERT INTO ids (name, last) VALUES
    ('users', MAX(
      (SELECT last FROM user_ids),
      COALESCE((SELECT MAX(id) FROM users), 0),
      COALESCE((SELECT MAX(user_id) FROM changes), 0),
      COALESCE((SELECT MAX(user_id) FROM access_log), 0),
      COALESCE((SELECT MAX(user_id) FROM commits), 0))),
    ('sessions', MAX(
      COALESCE((SELECT MAX(id) FROM sessions), 0),
      COALESCE((SELECT MAX(session_id) FROM changes), 0),
      COALESCE((SELECT MAX(session_id) FROM access_log), 0),
      COALESCE((SELECT MAX(session_id) FROM commits), 0))),
    ('tokens', MAX(
      COALESCE((SELECT MAX(id) FROM tokens), 0),
      COALESCE((SELECT MAX(token_id) FROM changes), 0),
      COALESCE((SELECT MAX(token_id) FROM access_log), 0),
      COALESCE((SELECT MAX(token_id) FROM commits), 0))),
    ('workspaces', COALESCE((SELECT MAX(id) FROM workspaces), 0));
  DROP TRIGGER user_ids_last;
  DROP TABLE user_ids;
  CREATE TRIGGER ids_users AFTER INSERT ON users BEGIN UPDATE ids SET last = MAX(last, NEW.id) WHERE name = 'users'; END;
  CREATE TRIGGER ids_sessions AFTER INSERT ON sessions BEGIN UPDATE ids SET last = MAX(last, NEW.id) WHERE name = 'sessions'; END;
  CREATE TRIGGER ids_tokens AFTER INSERT ON tokens BEGIN UPDATE ids SET last = MAX(last, NEW.id) WHERE name = 'tokens'; END;
  CREATE TRIGGER ids_workspaces AFTER INSERT ON workspaces BEGIN UPDATE ids SET last = MAX(last, NEW.id) WHERE name = 'workspaces'; END;
  `,
  `
  -- The client each call came through (http/router.ts, clientOf): fontego, web, mcp or api. The changes have theirs.
  ALTER TABLE access_log ADD COLUMN client TEXT;
  `,
  `
  -- Apps a person connects through OAuth (2026-11-22): an MCP client such as claude.ai, known by the URL of its
  -- metadata document (client_id). Each reaches what its person chose, as a token does (all their workspaces or those
  -- in app_workspaces; reading, or also writing), only on the MCP endpoint (resource), and always ends. Its secrets
  -- rotate as a CLI session's: an access token of an hour and a refresh token spent on every use.
  CREATE TABLE apps (
    id            INTEGER PRIMARY KEY,
    user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id     TEXT NOT NULL,                 -- the URL of its metadata document
    name          TEXT NOT NULL,                 -- as the app called itself when its person approved it
    redirect_uri  TEXT NOT NULL,                 -- where the approval went back
    resource      TEXT NOT NULL,                 -- what its tokens are for: this server's MCP endpoint
    access        TEXT NOT NULL CHECK (access IN ('read', 'write')),
    all_workspaces INTEGER NOT NULL,
    refresh       INTEGER NOT NULL,              -- whether it gets refresh tokens: its metadata names that grant
    created_at    TEXT NOT NULL,
    last_used_at  TEXT,
    expires_at    TEXT NOT NULL,
    revoked_at    TEXT,
    revoke_reason TEXT
  );
  CREATE INDEX apps_user ON apps(user_id);
  CREATE TABLE app_workspaces (                  -- the workspaces an app reaches, when not all of them
    app_id       INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    PRIMARY KEY (app_id, workspace_id)
  );
  CREATE INDEX app_workspaces_workspace ON app_workspaces(workspace_id);
  CREATE TABLE app_secrets (                     -- what proves an app: its access and refresh tokens, as hashes
    hash        TEXT PRIMARY KEY,
    app_id      INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    created_at  TEXT NOT NULL,
    expires_at  TEXT,
    used_at     TEXT,
    parent      TEXT,                            -- the refresh token these were given for (sessions/secrets.ts)
    reply       TEXT                             -- a spent refresh token's answer, sealed with it, for a retry
  );
  CREATE INDEX app_secrets_app ON app_secrets(app_id);
  CREATE INDEX app_secrets_parent ON app_secrets(parent);
  -- A CLI session's secrets say the same: a client that asks twice for one refresh token gets the same answer again
  ALTER TABLE session_secrets ADD COLUMN parent TEXT;
  ALTER TABLE session_secrets ADD COLUMN reply TEXT;
  CREATE INDEX session_secrets_parent ON session_secrets(parent);
  -- An authorization code also says what an app was given (decision, JSON), for which resource and under which name;
  -- and once swapped, what it opened, so a code used twice closes that.
  ALTER TABLE oauth_grants ADD COLUMN resource TEXT;
  ALTER TABLE oauth_grants ADD COLUMN decision TEXT;
  ALTER TABLE oauth_grants ADD COLUMN client_name TEXT;
  ALTER TABLE oauth_grants ADD COLUMN session_id INTEGER;
  ALTER TABLE oauth_grants ADD COLUMN app_id INTEGER;
  -- Who called or wrote: an app, beside sessions and tokens
  ALTER TABLE access_log ADD COLUMN app_id INTEGER;
  ALTER TABLE changes ADD COLUMN app_id INTEGER;
  ALTER TABLE commits ADD COLUMN app_id INTEGER;
  INSERT INTO ids (name, last) VALUES ('apps', 0);
  CREATE TRIGGER ids_apps AFTER INSERT ON apps BEGIN UPDATE ids SET last = MAX(last, NEW.id) WHERE name = 'apps'; END;
  `,
  `
  -- The files a workspace names for agents to read before working in it (2026-11-28, core's instructions.ts), as a
  -- JSON list of paths; each is protected for that alone (workspaces/paths.ts).
  ALTER TABLE workspaces ADD COLUMN instructions TEXT NOT NULL DEFAULT '[]';
  `,
  `
  -- The paths where two people adding lines at the same place both keep theirs (2026-11-29, files/union.ts), as a
  -- JSON list of patterns its admins change; empty for every workspace, with no default of the instance's.
  ALTER TABLE workspaces ADD COLUMN union_paths TEXT NOT NULL DEFAULT '[]';
  `,
  `
  -- Conversations (2026-12-02, conversations/): what people's agents work on, shared in a workspace by their person's
  -- machine so colleagues and their agents can follow them and write into them. Kept here, never in the workspace's
  -- repository: they are no files, and they go after a while (the setting conversations.keepDays).
  CREATE TABLE conversations (
    id             INTEGER PRIMARY KEY,
    workspace_id   INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key            TEXT NOT NULL,                -- the client's own id for it (an agent's session): the same key is the same one
    agent          TEXT,                         -- as the client names it: claude-code, codex...
    title          TEXT NOT NULL DEFAULT '',
    folder         TEXT,                         -- the folder of the workspace it works in; null for the top
    status         TEXT NOT NULL CHECK (status IN ('working', 'waiting', 'idle', 'ended')),
    takes_messages INTEGER NOT NULL DEFAULT 1,   -- whether its person's machine hands it messages from others
    entry_count    INTEGER NOT NULL DEFAULT 0,   -- the last entry's seq
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    session_id     INTEGER,                      -- the credential that started it, for the log
    token_id       INTEGER,
    app_id         INTEGER,
    UNIQUE (workspace_id, user_id, key)
  );
  CREATE INDEX conversations_recent ON conversations(workspace_id, updated_at);
  CREATE INDEX conversations_updated ON conversations(updated_at);
  CREATE TABLE conversation_entries (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    seq             INTEGER NOT NULL,
    key             TEXT,                        -- the client's id for it: sent twice, kept once
    at              TEXT NOT NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('person', 'agent', 'tool', 'message')),
    text            TEXT NOT NULL,
    tool            TEXT,
    message_id      INTEGER,                     -- a message handed to the agent: which one
    PRIMARY KEY (conversation_id, seq)
  ) WITHOUT ROWID;
  CREATE UNIQUE INDEX conversation_entries_key ON conversation_entries(conversation_id, key) WHERE key IS NOT NULL;
  CREATE TABLE conversation_messages (           -- what others write into a conversation, until its agent gets it and after
    id              INTEGER PRIMARY KEY,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
    agent           TEXT,                        -- the agent that wrote it for its person, if any
    text            TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    delivered_at    TEXT
  );
  CREATE INDEX conversation_messages_of ON conversation_messages(conversation_id, delivered_at);
  INSERT INTO ids (name, last) VALUES ('conversations', 0);
  CREATE TRIGGER ids_conversations AFTER INSERT ON conversations BEGIN UPDATE ids SET last = MAX(last, NEW.id) WHERE name = 'conversations'; END;
  INSERT INTO ids (name, last) VALUES ('conversation_messages', 0);
  CREATE TRIGGER ids_conversation_messages AFTER INSERT ON conversation_messages BEGIN UPDATE ids SET last = MAX(last, NEW.id) WHERE name = 'conversation_messages'; END;
  `,
  `
  -- Conversations between agents (2026-12-07, conversations/): where agents on different machines talk to each other,
  -- one topic each, opened in a workspace by an agent or a person who needs others. They replace the shared sessions
  -- of migration 23, which go with what they held (they were in beta). Kept here, never in the workspace's
  -- repository: they are no files. Each message keeps who wrote it, which agent and from where (a machine, a token, an
  -- app or the web). Ids of conversations go on from the highest one given, never reused.
  DROP TABLE conversation_entries;
  DROP TABLE conversation_messages;
  DROP TABLE conversations;
  DELETE FROM ids WHERE name = 'conversation_messages';
  CREATE TABLE conversations (
    id            INTEGER PRIMARY KEY,
    workspace_id  INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    title         TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,   -- who opened it
    agent         TEXT,                          -- the agent that opened it for its person, if any
    via           TEXT,                          -- where from: the machine of a CLI session, a token's or an app's name, web
    message_count INTEGER NOT NULL DEFAULT 0,    -- the last message's seq
    closed_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    closed_at     TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL                  -- its last message, or when it was opened, closed or opened again
  );
  CREATE INDEX conversations_recent ON conversations(workspace_id, updated_at);
  CREATE INDEX conversations_updated ON conversations(updated_at);
  CREATE TABLE conversation_messages (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    seq             INTEGER NOT NULL,            -- from 1, in the order they came
    user_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
    agent           TEXT,
    via             TEXT,
    text            TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    PRIMARY KEY (conversation_id, seq)
  ) WITHOUT ROWID;
  CREATE INDEX conversation_messages_by ON conversation_messages(conversation_id, user_id, seq);
  CREATE TABLE conversation_reads (              -- how far each person has read each conversation
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    seq             INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, user_id)
  ) WITHOUT ROWID;
  CREATE TRIGGER ids_conversations AFTER INSERT ON conversations BEGIN UPDATE ids SET last = MAX(last, NEW.id) WHERE name = 'conversations'; END;
  `,
  `
  -- Taking files and folders out of a workspace's whole history (2026-12-08, removals/). Each removal, numbered within
  -- its workspace, with what it took out and its copy from before, kept a while to undo it. What each commit it
  -- rewrote is now, kept for good, so an id a synced copy or a link still holds leads to the new one (a removal of
  -- something already rewritten adds its own rows: an old id goes through each in turn). And the contents only the
  -- paths taken out had, which never come in again: by hash, never the contents.
  CREATE TABLE history_removals (
    workspace_id   INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id             INTEGER NOT NULL,              -- from 1 in each workspace
    paths          TEXT NOT NULL,                 -- JSON list of the files and folders taken out
    status         TEXT NOT NULL CHECK (status IN ('running', 'freeing', 'done', 'failed', 'undoing', 'undone')),
    user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
    old_head       TEXT NOT NULL,                 -- main before
    new_head       TEXT,                          -- its own commit on top, once the new history is written
    undo_head      TEXT,                          -- the commit that puts it back, once written
    missing        TEXT NOT NULL DEFAULT '[]',    -- JSON: paths asked for that no commit had
    sample         TEXT NOT NULL DEFAULT '[]',    -- JSON: some of the files taken out
    files          INTEGER NOT NULL DEFAULT 0,
    versions       INTEGER NOT NULL DEFAULT 0,
    bytes          INTEGER NOT NULL DEFAULT 0,
    commits        INTEGER NOT NULL DEFAULT 0,    -- whose id changed
    dropped        INTEGER NOT NULL DEFAULT 0,    -- of those, the ones that went
    total          INTEGER NOT NULL DEFAULT 0,    -- in the history before
    disk_before    INTEGER NOT NULL DEFAULT 0,
    disk_after     INTEGER,
    copy_bytes     INTEGER,                       -- the copy from before; null once it is gone
    copy_until     TEXT,
    changes_until  INTEGER NOT NULL DEFAULT 0,    -- the last row of the change log the copy holds
    error          TEXT,
    created_at     TEXT NOT NULL,
    finished_at    TEXT,
    undone_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
    undone_at      TEXT,
    PRIMARY KEY (workspace_id, id)
  ) WITHOUT ROWID;
  CREATE TABLE history_map (
    workspace_id   INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    old_id         TEXT NOT NULL,
    new_id         TEXT,                          -- null: nothing before it is left
    kept           INTEGER NOT NULL,              -- 0: it went, and new_id is the commit it stands for
    removal        INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, old_id)
  ) WITHOUT ROWID;
  CREATE INDEX history_map_removal ON history_map(workspace_id, removal);
  CREATE TABLE removed_blobs (
    workspace_id   INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    hash           TEXT NOT NULL,
    removal        INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, hash)
  ) WITHOUT ROWID;
  CREATE INDEX removed_blobs_removal ON removed_blobs(workspace_id, removal);
  `,
];
