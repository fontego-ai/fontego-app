---
title: Extensions (beta)
description: In beta. Add views to the web app — another way to see a workspace's files — that run in the browser, sandboxed, and read only what the person looking may read.
---

An extension adds **views** to a workspace in the web app. Today a view is one more way to see a workspace's files,
next to Grid and Tree: a map of the folder, a board, a graph of how files link. You install extensions with the
server, in its config, and everyone on your instance can choose their views.

- **It runs in the browser** of whoever looks, in a frame of its own that is sandboxed: it has no origin of its own
  to sign in with, can't read the session's cookie, can't call the API as the person and can't touch the page around
  it.
- **It reads only through the web app,** which asks the API with the session of whoever is looking. So a view sees
  what that person may read, and nothing they may not. It has no way to write to a workspace.
- **The server never runs extension code.** It reads each extension's manifest and serves its files, as it serves
  the web app's.

Extensions are **in beta**: they work, but the manifest and the bridge may still change before they settle, and their
views are marked "(beta)" in the web app. A new server has them off: until a server admin turns them on, none is
offered nor served, whatever `extensionsDir` holds.

```sh
fontego admin settings set extensions.enabled true   # or Admin › Settings › Beta; FONTEGO_EXTENSIONS_ENABLED=true pins it
```

## Install one

Put each extension in a folder of its own, named by its id, inside one folder for all of them, and point the
server's config at it:

```toml
extensionsDir = "/etc/fontego/extensions"   # or FONTEGO_EXTENSIONS_DIR
```

```
/etc/fontego/extensions/
  sourcecodemap/
    fontego-extension.json
    index.html
    map.js
    ...
```

Setting `extensionsDir` the first time takes a restart, as every key of the config does
([Configuration](/self-hosting/configuration/)). After that, the server reads the folder on every request: adding,
updating or removing an extension needs no restart, and people see the change when they load the web app again. A
folder may be a symlink to where you keep the extension.

In Docker, mount the folder read-only and set the variable, in `compose.yaml`:

```yaml
    volumes:
      - data:/data
      - ./extensions:/extensions:ro
    environment:
      FONTEGO_EXTENSIONS_DIR: /extensions
```

Check what the server found, and what is wrong with any of them:

```sh
fontego extensions            # each one, its version and views, and its problem if it has one; or that they are off
fontego-server doctor         # names every extension with a problem, and says when they are off
```

An extension with a problem (a manifest that isn't valid, an id that isn't its folder's name, a page that isn't
there) is listed with it, and nothing of it is offered or served until it is fixed. The others keep working.

## Choose a view

In a workspace, the switch above the files shows **Grid**, **Tree**, then one button per view the extensions add.
A view takes the whole width of the workspace; the tabs on the right come back when you open a file, which shows as
always, with a link back to the view. Your choice is kept with your account, like Grid and Tree, as
`<extension>.<view>`:

```sh
fontego preferences set filesView sourcecodemap.files
fontego preferences reset filesView      # back to the grid
```

When the view chosen isn't installed (any more), the files show as a grid.

## Write one

### The manifest

`fontego-extension.json`, in the extension's folder:

```json
{
  "id": "sourcecodemap",
  "name": "SourceCodeMap",
  "version": "0.1.0",
  "description": "The folder as a map you walk into.",
  "views": [
    { "id": "files", "name": "Map", "where": "files", "page": "index.html" }
  ]
}
```

- `id`: lowercase letters, digits and dashes, up to 40 characters, starting with a letter or a digit. It must be the
  folder's name.
- `name` (up to 60 characters), `version` (up to 40) and `description` (optional, up to 300) say what it is, for
  people.
- `views`: one to ten. Each has an `id` (the same rule as the extension's, once in each extension), the `name` the
  switch shows (up to 40 characters), `where` it shows (only `files` for now: a way to see a workspace's files) and
  its `page`, an HTML file of the extension, by its path inside the folder.

Nothing else goes in it: a key the server doesn't know is a problem, not something to ignore.

### The page

The server serves the extension's folder at `/x/<id>/`, so the `page` above is `/x/sourcecodemap/index.html`, and
relative links in it reach the other files. It serves only what a page needs (`.html`, `.js`, `.mjs`, `.css`,
`.json`, `.wasm`, `.svg`, `.png`, `.jpg`, `.webp`, `.woff2`, `.txt`), never a hidden file nor anything a symlink takes
outside the folder. Each file is public: anyone who reaches the server can fetch it without signing in, so nothing
secret goes in an extension.

The page runs under this policy, the same whether the web app frames it or someone opens it on its own:

```
sandbox allow-scripts allow-downloads; default-src 'none'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval';
style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self';
worker-src 'self' blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'
```

What that means for whoever writes one:

- **Its own files load as usual:** `<script src>`, `<script type="module">` and what it imports, stylesheets,
  images and fonts, and `fetch` of its data, WebAssembly included (`WebAssembly.instantiateStreaming(fetch("x.wasm"))`).
  The page's origin is opaque (`self.origin` is `"null"`), so to the browser its own files are another origin's: the
  server allows that (`access-control-allow-origin: *`). One thing follows: `import()` from a classic script needs
  that script loaded with `crossorigin`, or the page uses `<script type="module">`.
- **Workers come from `blob:` addresses** (fetch the worker's code, then `new Worker(URL.createObjectURL(blob))`):
  a worker from a URL must be of the page's own origin, and an opaque one has none.
- **Nothing else:** no request to another site, no forms, no pop-ups, no cookies, `localStorage` or IndexedDB of its
  own. What it wants to keep between visits goes through the bridge (`storage.*`, below). It may offer downloads
  (`<a download>` with a `blob:` address), for an export.
- **It can't use the session.** `fetch("/v1/...")` from the page carries no sign-in and gets no answer it can read.

An extension sees what the person looking may read, and the policy keeps it from sending that anywhere with a
request. A page can still navigate its own frame elsewhere, though, so treat an extension as code you run for your
people: install only the ones you trust.

### The bridge

The page talks to the web app with `postMessage` to `parent`, and the web app answers with `postMessage` to the
frame (to `"*"`, since the frame's origin is opaque). Every message carries `fontego: 1`, the version of this
protocol.

A request has a number of the page's choosing, to match its reply:

```js
parent.postMessage({ fontego: 1, id: 7, op: "read", paths: ["src/app.ts"] }, "*");
// → { fontego: 1, id: 7, ok: true, value: { files: [{ path: "src/app.ts", bytes: ArrayBuffer }] } }
// → { fontego: 1, id: 7, ok: false, error: "at most 50 paths in one read" }
```

The operations:

| `op` | Takes | Gives |
|---|---|---|
| `hello` | | `{ api: 1, extension, view, workspace: { slug, name }, role, path, theme }`: who it is, the workspace, the viewer's `role` there (`reader`, `editor` or `admin`), the folder open in the files (`path`, `""` for the top) and the `theme` (`light` or `dark`) |
| `tree` | | `{ rev, files: [{ path, hash, size }] }`: the commit shown (`rev`, null for an empty workspace) and every regular file in it, by path; `hash` is the file's Git blob hash, so what a page works out from a file can be kept by it. No symlinks nor submodules |
| `read` | `paths`: up to 50 | `{ files: [{ path, bytes }] }`, in the same order, as they are at the commit `tree` gives now (so the bytes are those of its hashes); `bytes` is an `ArrayBuffer`, or `null` when the file isn't a regular file of the tree, is over 10 MiB, or the person may not read it. Up to six files are read at a time |
| `open` | `path`, and `line` (from 1) if you like | `null`. The web app opens that file, as a click on it in the grid would (a file shown as code scrolls to that line), with a link back to the view; the view's frame waits, hidden, with all it had |
| `storage.get` | `key` | the value kept under `key`, or `null` |
| `storage.set` | `key`, `value` | `null`. Any value `postMessage` can carry (objects, arrays, `ArrayBuffer`s, `Map`s...) |
| `storage.delete` | `key` | `null` |

Any other `op` is refused (`ok: false`), and none of them writes to a workspace. Keys are texts of 1 to 256
characters. What a page keeps stays in that browser (the web app's IndexedDB), for that person, extension and
workspace: another extension, workspace or person signed in to the same browser never reads it. It is a cache, not a
place to keep anything that matters: a browser may clear it.

The web app also tells the page, without an `id`:

- `{ fontego: 1, event: "changes", rev, paths }` when the workspace changes (someone's commit, or yours elsewhere),
  with the commit it is at now and the paths that changed. With no paths, something changed that the web app can't
  name (after a connection was cut): read the tree again.
- `{ fontego: 1, event: "path", path }` when the folder open in the files changes while the view shows (from the
  address, or after `open` and coming back).
- `{ fontego: 1, event: "theme", theme }` when the person's light or dark theme changes.

A page starts with `hello` and `tree`, reads what it needs in batches, keeps what it worked out by each file's hash,
and on `changes` reads only the files whose hash changed.
