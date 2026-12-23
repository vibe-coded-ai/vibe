# Platform patterns

## Access and owner checks

New vibes start with visibility private and interaction policy invite_only. Publishing does not change these access settings.
On private vibes, anonymous requests receive 401 before the worker runs, including webhook and cron requests (browsers are sent to sign in). A host with no build yet answers 404 to everyone (production until the first publish).
Visibility (private, unlisted, public) and interaction policy (public, public_read, authenticated, invite_only) change only on the website.
Through MCP, get_vibe returns the manageUrl to give the owner; through the CLI, vibe settings prints the page.
Check private vibes as the owner with `vibe call` (MCP: `call_tool`) or `vibe fetch` (MCP: `fetch_page`).
MCP clients use query_sql and execute_sql for SQL data and worker tools for files; they do not need a CLI, a local credentials file or vibe files.

A vibe's page calls its own /api same-origin; the platform answers CORS preflights before the worker and allows only its own hosts and localhost. From a page on any other origin, a fetch that needs a preflight is refused; a simple GET or POST, a form included, arrives without the visitor's session (a top-level GET link or form keeps it), so it is treated as an anonymous caller and gets what the vibe's policy gives one, a refusal included, and the page's script reads the answer only if the response's CORS headers allow that origin: the worker's, or the platform's for its own hosts and localhost. Server-to-server calls are unaffected.

## Account allowances

What counts as an API call, and what the worker can connect to: [plan terms](plan-terms.md).

`usage` reports account-wide key-value, SQL and file storage; SQL includes preview and production databases.
Outbound `fetch`, outbound WebSocket and `EventSource` are allowed: 5 per request on Free, 20 on Pro, 50 on Pro+. Fetch follows redirects; each hop uses one slot. Builds refuse `cloudflare:sockets`, `node:net`/`net`, `node:tls`/`tls`, `node:module`/`module` (and `createRequire` through it) and non-literal dynamic `import()`, naming the file and line; this covers dependencies and emitted bundles. Default `node:process`/`process` imports work; builds reject process namespace/dynamic imports, `require`, star re-exports and named `getBuiltinModule` imports. A handler must send its first byte within 30 seconds or the platform answers 504. Work registered with `ctx.waitUntil` before returning runs for at most 30 seconds after the response is sent; work still running then is cancelled and its `catch` and `finally` blocks do not run. Its storage calls count against the same per-request budget (see `worker-template.md`). Inbound WebSocket upgrades are refused with HTTP 400.
A vibe's source holds at most 10,000 files, and one source upload at most 1,000 (counting the paths it deletes). `vibe preview` sends only the files the vibe does not already hold byte for byte, in parts of at most 200, and starts one build once every part is saved; a push cut off partway leaves the build as it was, and the next `vibe preview` sends what is still missing. A re-sent file the vibe already holds is not written again. `push_source` keeps the files it does not name, so through MCP a source grows to 10,000 in batches. One build serves at most 5,000 files and 500 MiB (from `dist/`, or from the project folder when there is no `dist/`); a build past either is refused with a message naming the cap.
Monthly calls include API calls, builds, storage operations and SQL rows read and written. Key-value, file and SQL calls share 500 storage operations per request on Free, 10,000 on paid plans (a read or SQL statement counts 1, a batch one per statement; a write, list or delete counts 10 per key) and are charged to monthly calls in the same proportion, except that a file write is charged 20, an upload through a link 30, and a key-value write or delete that changes the storage the vibe has reserved 12 more. Each preview build and each publish counts as about 2,222 calls on Free or 833 on Pro and Pro+ against the monthly allowance. Preview builds also count toward the hourly and daily build caps; publishing does not count toward these build caps.
MCP `usage` returns the plan's call cost for each preview build or publish as `monthlyCalls.buildCallEquivalent`; `vibe status --plan` prints the same cost.
At the monthly allowance, `usage` reports `monthlyCalls.paused: true` and `monthlyCalls.pauseMessage`; its text and `vibe status --plan` name the paused operations, UTC reset date, and how to upgrade or wait. `create_vibe` and `vibe init` include the same warning in their creation notes. Creation still uses a vibe slot; builds remain paused. No pause warning appears under the allowance. An unavailable ledger leaves the status unknown unless the existing budget verdict keeps the account paused.

Measured key-value, file and SQL storage pauses worker requests and MCP tools past twice the plan's limit, or past the lowest paid limit for storage the plan does not include; HTTP returns 429 with reason storage_quota.
Owner totals pause all vibes; a SQL database past its pause threshold pauses its environment. At or below that threshold, writes are refused at the plan cap; reads and deletes work, including after downgrades.
Free space through platform storage APIs or delete an unused vibe. `execute_sql` runs a plain DELETE on any plan, including while storage is paused, unless the database has triggers, the table is a full-text search table, or a foreign key would SET NULL or SET DEFAULT; the refusal names the restriction. An upgrade lifts a pause within a minute.
Freed key-value and file space usually lifts it within a minute too; SQL database space is measured hourly. Static assets and file reads keep their usual gates.

## Key-value storage (`env.VIBE_STORAGE`, every plan)

Store JSON strings under colon-separated keys (`items:<id>`). Reads and
`list()` see every earlier write, so "add, then list" needs nothing extra. A
value holds at most 7 MiB (7,340,032 bytes); store larger data as a file
(`env.VIBE_R2`, Pro) or split it across keys. `cacheTtl` is accepted and has
no effect. `list()` returns at most 1,000 keys a page and can return a short
page with `list_complete: false`, so follow `cursor` until `list_complete`.

`get(keys)` with an array reads up to 100 keys as one storage operation and
returns a `Map` from key to value, `null` for a missing or expired key. It takes
the types `text` (default) and `json`; `getWithMetadata(keys)` returns
`{ value, metadata }` per key. One such read returns at most 8 MiB, keys and
metadata included; a larger one throws and returns nothing, so read such a group
in halves:

```javascript
async function readGroup(env, keys) {
  try {
    return [...(await env.VIBE_STORAGE.get(keys, 'json')).values()];
  } catch (error) {
    if (keys.length === 1 || !error.message.includes('8 MiB')) throw error;
    const half = keys.length >> 1;
    return [...await readGroup(env, keys.slice(0, half)), ...await readGroup(env, keys.slice(half))];
  }
}

async function loadAll(env, prefix) {
  const records = [];
  let cursor;
  do {
    const page = await env.VIBE_STORAGE.list({ prefix, cursor });
    for (let i = 0; i < page.keys.length; i += 100) {
      records.push(...await readGroup(env, page.keys.slice(i, i + 100).map((k) => k.name)));
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return records.filter(Boolean);
}
```

Need queries across fields? Use SQL.

## SQL (`env.VIBE_D1`, Pro or Pro+)

Preview and production have separate databases; preview starts empty.
On Free, `env.VIBE_D1` is bound but every call throws an error with
`code: 'ENTITLEMENT_EXCEEDED'`, so `if (env.VIBE_D1)` does not detect the plan;
catch that error, or keep Free data in key-value storage. A vibe downgraded to
Free keeps its database: reads and deletes work (with triggers present, only SELECT and DROP TRIGGER), and statements that add data throw that error.

```javascript
async function _ensureTable(env) {            // call from write paths only; no "done" flag
  await env.VIBE_D1.prepare(`CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`).run();
}

// Write
await _ensureTable(env);
await env.VIBE_D1.prepare('INSERT INTO items (name) VALUES (?)').bind(name).run();

// Read: a read before the first write finds no table, which means empty
let rows;
try {
  rows = (await env.VIBE_D1.prepare('SELECT * FROM items ORDER BY created_at DESC').all()).results;
} catch (err) {
  if (/no such table:\s*(?:main\.)?items\b/i.test(String(err?.message))) rows = [];
  else throw err;
}
```

Use `.prepare(...).run()` / `.all()`, `.first()` or `.batch()` for SQL; `.raw()`, `.exec()` and `.dump()` are refused, and each `prepare` takes one statement.

To inspect stored data as the owner, run one SELECT with `query_sql`; to fix
rows, run one INSERT, UPDATE, DELETE or REPLACE with `execute_sql`
(`production: true` for the published database). Do this rather than adding an admin tool to the vibe, which anyone
the vibe's access settings let in could call. Schema changes (CREATE, ALTER,
DROP, PRAGMA) are refused: make those in the worker's code. When the account's
storage is full, DELETE still runs, so it can free space. To list tables, run
`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf_*'`; for a table's
columns, `SELECT * FROM pragma_table_xinfo('items')`. Put values in `params` for `?`
placeholders; numbers bind as numbers, so send a value for a TEXT column as a
string (`"42"`, not `42`), and pass a whole number past 9007199254740991 as a
string. The answer is the
column names and one JSON array per row, so same-named columns both show.
call_tool still exercises the worker's own SQL tools.

### CLI only: SQL on live data

`vibe sql "<statement>"` is the same tool: read-only, or `--write` for what
`execute_sql` does; `--production`, `--params '[...]'`. `vibe dev seed <file.sql>` applies a SQL file to the local database.

## Files (`env.VIBE_R2`, Pro or Pro+)

On Free, `env.VIBE_R2` is bound but `put` and `createUploadUrl` throw an error with
`code: 'ENTITLEMENT_EXCEEDED'` (a 403 if uncaught), so `if (env.VIBE_R2)` does not
detect the plan; catch that error. Reads, lists, download links and deletes work on
Free, so a vibe downgraded to Free keeps reading and deleting its files:

```javascript
try { await env.VIBE_R2.put(key, bytes); }
catch (e) { if (e.code === 'ENTITLEMENT_EXCEEDED') return { success: false, error: 'File storage needs Pro' }; throw e; }
```

Static/source uploads accept only web asset extensions (html, htm, css, js, mjs, ts/tsx/jsx, vue, svelte, json/xml/yaml/yml/toml/csv/tsv, images, fonts, md/txt/pdf, gitignore/npmrc/nvmrc, lock/map) and named extensionless project files; any other file type goes to file storage and is served from `/files/<key>`.

In the worker:

```javascript
await env.VIBE_R2.put('uploads/logo.png', bytes, { httpMetadata: { contentType: 'image/png' } });
const obj = await env.VIBE_R2.get('uploads/logo.png');
const metadata = await env.VIBE_R2.head('uploads/logo.png');
const { objects } = await env.VIBE_R2.list({ prefix: 'uploads/' });
await env.VIBE_R2.delete('uploads/logo.png');
```

**Serving:** every stored object is reachable at `/files/<key>` on the vibe's
own origin, under the vibe's visibility and interaction settings, so an
`<img src="/files/uploads/logo.png">` or `<video src="/files/clips/intro.mp4">`
just works and the browser can seek (range requests) and cache. Images, audio,
video, PDFs, plain text and fonts display inline; anything else is a download
(HTML, SVG and XML as plain text). Preview and production have separate files.
`/files/` is reserved on every vibe, Free included: the platform answers it (a
key with nothing stored is 404 `File not found`), so a `files/` folder in the
project is never served. Each read counts as a fraction of a call.

**Uploading from the browser:** a page sends a file without passing it through
the worker with a one-time upload link the worker mints:

```javascript
// Worker tool
async function upload_url(key, contentType, contentLength, env) {
  return { success: true, data: await env.VIBE_R2.createUploadUrl(key, { contentType, contentLength, ttl: 300 }) };
}
// Frontend: get the URL, PUT the file to it, then show it from /files/<key>
```

`createUploadUrl` returns `{ url, expiresAt }` (`expiresAt` in Unix seconds): a link on the vibe's own host
that takes one PUT of exactly `contentLength` bytes (required, at most 100 MB)
before `expiresAt` (`ttl` at most 600 seconds). A second PUT, a different size
or, when `contentType` was given, a different Content-Type is refused with a
JSON `error`, and the link is spent; mint a new one. The upload counts against
file storage when it arrives (402 when storage is full). The worker decides who
may upload and to which key; a worker that cares about the type checks the
first bytes, and `/files/<key>` serves scriptable types as plain text. The page
PUTs to its own origin, so no CORS setup is needed.

**Downloading outside the page** (a script, another server): the worker
mints `createDownloadUrl(key)`, a `/files/<key>?exp=…&kid=…&sig=…` link on the vibe's
own host that lasts at most 120 seconds. Until then anyone holding it can open
whatever is stored under that name with GET or HEAD, whatever the vibe's access
settings; each open counts as a file read. A page does not need this: use `/files/<key>`.

Through MCP, expose file operations as worker tools and
invoke them with call_tool. For an operation the worker does not expose, add an
@mcp-expose tool, push_source (it waits for the build), then call_tool.

### CLI only: file commands

From a terminal with the CLI installed and signed in, use `vibe files upload|download|ls|rm|url` (MCP: expose a worker tool and invoke it with call_tool).
These default to production's files; add `--preview` for the preview tree.
`vibe files url <key>` prints the file's `/files/<key>` link on the vibe and who can open it.
`vibe files url <key> --expires 7d` (30m, 12h, at most 7d) prints a link anyone can open until it expires, even on a private vibe; it opens only that file. `vibe dev` refuses `createDownloadUrl` and `createUploadUrl`; test them on preview.
The preview host serves the preview tree and the production host the production tree; upload to both when a page needs the file in both.
`vibe files usage` (MCP: get_vibe's `r2BytesUsed`) reports file storage across both trees; account `usage` reports key-value, SQL and file storage.
Uploads through a link and the worker's `put()` writes count toward account `usage` as soon as they complete; get_vibe's `r2BytesUsed` is the hourly scan's per-vibe figure.

**Check a private vibe with curl:** the token in `~/.vibe-coded/credentials.json`
works on the vibe host as `Authorization: Bearer <token>`, the same as the API.
POST to `/api/<tool>` works the same way. `vibe fetch --headers /files/<key>` (MCP: fetch_page returns headers)
shows how a file is served.

## MCP tool annotations

```javascript
/**
 * @mcp-expose
 * @mcp-title Add a bookmark
 * @mcp-hints additive closed-world
 * @description Create a bookmark
 * @param {string} url - The URL to bookmark
 * @param {string} [title] - Optional title
 * @param {?number} rating - Rating 1-5, or null
 */
async function create_bookmark(url, title, rating, env) { /* ... */ }
```

- `@mcp-expose` alone makes the function a tool; get_vibe through MCP or
  `vibe status` through the CLI shows the count. Put `env` last in its parameters.
- `[name]` marks an optional parameter; types are `string`, `number`, `boolean`,
  `object`, `array`.
- `@mcp-title` (a display name) and `@mcp-hints`, each on its own comment line, are
  optional and go to the MCP client as advice. Hints: `read-only`; `additive` (only
  adds) or `destructive` (changes or removes what is there); `idempotent`
  (a repeat changes nothing more); `closed-world` (stays inside the vibe) or
  `open-world` (reaches outside services). State only what is true: a client may skip asking the user before a `read-only` tool. A bad hint drops
  the tool's hints, and `vibe dev` says why.
- The platform decides who can write; annotations don't control access.

## Endpoints for machines (webhooks, cron)

For people, rely on the vibe's visibility, interaction and invites.
MCP tool calls pass the same gate, so a tool needs no password or token argument; one would land in the client's call log.
For anonymous webhooks or cron, the owner must choose public or unlisted visibility and public interaction on the website, then protect the endpoint with a dedicated secret.
A worker token cannot bypass the platform's access gate. Gate the endpoint with
the token stored as a secret, sent in an
`X-Webhook-Token` header. Authorization and Cookie never reach your worker;
provider signature headers (Stripe, Svix…) and any `X-Webhook-*` header do.
A cookie your page script sets for the whole `vibe-coded.app` domain is
readable by other vibes' pages there: keep secrets and sessions out of page-script cookies.

```javascript
// Create SYNC_TOKEN with set_secret through MCP or vibe secrets create through the CLI.
async function _checkToken(request, env) {
  const expected = await env.VIBE_SECRETS.get('SYNC_TOKEN');
  if (!expected) return false;                 // fail closed if unset
  const got = request.headers.get('X-Webhook-Token') || '';
  if (got.length !== expected.length) return false;
  let diff = 0;                                // constant-time compare
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}
```

Use a dedicated secret (not the user's CLI token), and never echo it in responses
or logs. Keys the worker calls out with (Stripe, OpenAI) are also secrets, read
with `await env.VIBE_SECRETS.get('NAME')` inside the handler on each request: it
returns null for a name the vibe has none of and throws in a read-only request.
Don't keep a secret, or a client built from one, at module scope.

### Webhook inbox recipe

1. Add a root worker route for `POST /webhooks/inbox`, outside `/api`. Check
   `await _checkToken(request, env)` above before storing the payload or making outbound
   calls; reject a missing or invalid token before any side effect.
2. Create `SYNC_TOKEN` with MCP `set_secret` or CLI `vibe secrets create SYNC_TOKEN`.
   Have the sender supply that dedicated secret in `X-Webhook-Token`.
3. Build with MCP `push_source` or CLI `vibe preview`. Probe the route as the owner
   with MCP `fetch_page` (`method: "POST"`, `headers`, `body`) or CLI
   `vibe fetch /webhooks/inbox --method POST --header 'X-Webhook-Token: <dedicated secret>' --data '<payload>'`.
   An owner probe does not prove anonymous access.
4. **Website step:** give the owner `get_vibe`'s `manageUrl` (CLI: `vibe settings`).
   For a public webhook inbox that stores messages, the owner chooses public or
   unlisted visibility and public interaction on that page. Neither MCP nor the
   CLI changes these settings; publishing does not change them either.
5. Publish with MCP `publish` or CLI `vibe publish`, then verify an anonymous
   server-to-server POST with the dedicated header. Preview data does not carry
   to production; check the stored message in production.

For a user vibe with public or unlisted visibility, an anonymous POST to this
non-`/api` route has the following capabilities:

| Interaction policy | Anonymous `POST /webhooks/inbox` |
|---|---|
| `public` | Reaches the worker with storage writes and secrets. |
| `authenticated` | Reaches this non-`/api` route in read mode: storage writes and secret reads are refused. `/api` routes require sign-in, and a signed-in caller without a grant gets read mode on both. |
| `public_read` | Reaches the worker in read mode: storage writes and secret reads are refused. Outbound fetches still run. |
| `invite_only` | Receives 401 before the worker runs. |

Private visibility returns 401 for anonymous requests under every interaction
policy. A webhook token cannot grant storage writes or reveal secrets in read
mode. Always verify the token before side effects; `authenticated` alone does
not authenticate an anonymous caller to a non-`/api` route.

## URLs

- Preview: `p--{userSlug}--{vibeSlug}.vibe-coded.app`
- Production: `{userSlug}--{vibeSlug}.vibe-coded.app`
