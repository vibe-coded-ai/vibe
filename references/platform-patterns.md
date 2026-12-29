# Platform patterns

## Access and owner checks

New vibes start with visibility private and interaction policy invite_only. Publishing does not change these access settings.
On private vibes, anonymous requests receive 401 before the worker runs, including webhook and cron requests (browsers are sent to sign in). A host with no build yet answers 404 to everyone.
Visibility (private, unlisted, public) and interaction policy (public, public_read, authenticated, invite_only) change only when the owner approves in their browser.
Ask with MCP `set_settings`, or with `change_access` to share the vibe, then give the owner the link.
The CLI asks with `vibe settings` and `vibe access` and prints the same kind of link. An older CLI cannot ask: it prints a dashboard link.
Check private vibes as the owner with `vibe call` (MCP: `call_tool`) or `vibe fetch` (MCP: `fetch_page`).
MCP clients use read_key_values for key-value data, query_sql and execute_sql for SQL data and worker tools for files; they do not need a CLI.

A vibe's page calls its own /api same-origin; the platform answers CORS preflights before the worker and allows only its own hosts and localhost. From a page on any other origin, a fetch that needs a preflight is refused; a simple GET or POST, a form included, arrives without the visitor's session (a top-level GET link or form keeps it), so it is treated as an anonymous caller and gets what the vibe's policy gives one, a refusal included. The page's script reads the answer only if the response's CORS headers allow that origin. Server-to-server calls are unaffected.

People sign in on each vibe host separately. When `/api` answers the page with 401, show a link to
`/.well-known/vibe-coded/signin?path=/`.

## Limits and what uses monthly calls

What counts as an API call, the daily limit and outbound connections: [plan terms](plan-terms.md).

- **Storage operations per request:** 500 on Free, 10,000 on paid plans, shared by key-value, files and SQL. A read or SQL statement counts 1 (a batch, one per statement); a write or a deleted key counts 10, and so does each page of a list.
- **Monthly calls** are charged for the same operations: each one counted is about 0.3 of a call on Free and 0.1 on Pro and Pro+, so a write is about 3 or 1. A file write counts as 20 here, an upload through a link 30, and a key-value write or delete 12 more each time it changes the storage the vibe has reserved. SQL rows read and written are charged too.
- **A build or a publish** counts as about 2,222 monthly calls on Free, 833 on Pro and Pro+. Preview builds also count toward the hourly and daily build caps.
- **Outbound** `fetch`, WebSocket and `EventSource`: 5 per request on Free, 20 on Pro, 50 on Pro+; each redirect uses one more. Builds refuse raw sockets, `node:module` and an `import()` whose name is not a literal string, in dependencies too.
- **Time:** a handler must send its first byte within 30 seconds or the platform answers 504; a write it started may still finish. A streamed response is cut off 120 seconds after the request began, an outbound WebSocket at 140. CPU time per request is 50 ms on Free, 200 ms on paid plans. For work after the response, see [worker-template.md](worker-template.md).
- **Caching saves no calls:** no shared cache keeps a worker's responses, and key-value ignores `cacheTtl`. Files the build serves use no calls.
- **Inbound WebSockets** are refused; poll an `/api` route instead.
- **Source:** at most 10,000 files, 10 MB each, 50 MB together on Free and 500 MB on paid plans. `push_source` takes at most 1,000 paths at a time and keeps the files it does not name. One build serves at most 5,000 files and 500 MiB.

`usage` shows monthly calls and storage for the account, preview and production together, and what is paused; `vibe status --plan` shows calls and, for up to ten vibes, each one's storage, not the account total. At the plan's storage limit writes are refused, while reads and deletes work. Past twice the limit (or, for storage the plan does not include, past the lowest paid limit) requests to the worker get a 429 and tool calls an error until space is freed (most `execute_sql` DELETEs still run; SQL space is measured hourly) or the plan is upgraded.

## Key-value storage (`env.VIBE_STORAGE`, every plan)

Store JSON strings under colon-separated keys (`items:<id>`). `get()` and `list()` see every
earlier write. A value holds at most 7 MiB (7,340,032 bytes); store larger data as a file or
split it across keys. `list()` returns at most 1,000 keys a page and can return a short page, so
follow `cursor` until `list_complete`.

`get(keys)` reads up to 100 keys as one storage operation and returns a `Map` from key to value,
`null` for a missing or expired key; `getWithMetadata(keys)` gives `{ value, metadata, version }` per key.
The types are `text` (default) and `json`. One such read returns at most 8 MiB and throws past
that: read large values fewer at a time (the `tools` template's `readGroup` halves the group).

```javascript
async function loadAll(env, prefix) {
  const records = [];
  let cursor;
  do {
    const page = await env.VIBE_STORAGE.list({ prefix, cursor });
    for (let i = 0; i < page.keys.length; i += 100) {
      const names = page.keys.slice(i, i + 100).map((k) => k.name);
      records.push(...(await env.VIBE_STORAGE.get(names, 'json')).values()); // fails past 8 MiB; the tools template splits such a group
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return records.filter(Boolean);
}
```

To inspect stored data as the owner, use `read_key_values`: `prefix` lists key names, `keys`
returns their values (`production: true` for the published vibe). Don't add an admin
tool for this: anyone the access settings let in could call it.

### Rules under concurrent saves

Reading, checking, then saving is unsafe: two calls can both pass the check, and only the last save is kept.
On Pro, use one SQL statement (below). For one key-value record (a stock count, a balance in whole
cents), save with `ifVersion`, which throws if it changed since the read:

```javascript
for (let i = 0; i < 5; i++) {
  const { value: item, version } = await env.VIBE_STORAGE.getWithMetadata(key, 'json');
  if (!item || item.stock < 1) return { success: false, error: 'Sold out' };
  try {
    await env.VIBE_STORAGE.put(key, JSON.stringify({ ...item, stock: item.stock - 1 }), { ifVersion: version });
    return { success: true };
  } catch (e) { if (e.code !== 'KV_CONFLICT') throw e; } // read it again
}
return { success: false, error: 'Busy, try again' };
```

`ifVersion: null` saves only a new key. If a reply is lost, the save may have been made: keep the order's id in the
record and check it first, or a repeat sells twice; refuse an id that comes back with different content. Check
a name that must be unique inside the same loop, against the record being saved, never before it. `vibe dev`
supports `ifVersion` from CLI 0.14.0.

**No double booking:** keep all of one item's bookings in one record and use the same loop. For
items lent out, also record the return and refuse one whose end date has passed and is not back. The first
booking finds no record, so `version` is null:

```javascript
const { value, version } = await env.VIBE_STORAGE.getWithMetadata(`bookings:${item}`, 'json');
const bookings = value || [];
if (bookings.some((b) => b.from <= to && from <= b.to)) return { success: false, error: 'Those dates are booked' };
const next = [...bookings, { id: crypto.randomUUID(), from, to, who }];
await env.VIBE_STORAGE.put(`bookings:${item}`, JSON.stringify(next), { ifVersion: version });
```

First check that `from` and `to` are `YYYY-MM-DD` and in order. Moving or cancelling a booking is the same
save. `ifVersion` covers one record: put everything a rule compares in that record.

SQL (Pro, Pro+) covers a rule that spans many records and a list that keeps growing: one statement or
batch checks and saves across records, the database enforces `UNIQUE` and `CHECK`, and a query returns only
the selected rows (index the columns it filters on to read fewer). On Free, tell the owner when their app
needs either.

### CLI only: key-value data on the live vibe

`vibe kv ls [<prefix>]` and `vibe kv get <key>` do the same, with `--production` for the published vibe.

## SQL (`env.VIBE_D1`, Pro or Pro+)

Preview and production have separate databases; preview starts empty.
On Free every call throws an error with `code: 'ENTITLEMENT_EXCEEDED'`; the binding is still there, so
`if (env.VIBE_D1)` does not detect the plan. A vibe downgraded to Free keeps its database: reads and
deletes work (with triggers present, only SELECT and DROP TRIGGER), and statements that add data throw that error.

An existing vibe gets a database at the next build whose worker uses `env.VIBE_D1`.

Tables are made and changed by files named `migrations/NNNN_name.sql` (lowercase letters, digits,
underscores), numbered from 0001 with no gaps. They run in order, each once per database:

```sql
-- migrations/0001_create_items.sql
CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
```

```javascript
const { meta } = await env.VIBE_D1.prepare('INSERT INTO items (name) VALUES (?) ON CONFLICT (name) DO NOTHING').bind(name).run();
// meta.changes: rows changed, 0 if the name was taken. meta.last_row_id: the new row's id, only when one was added.
const { results } = await env.VIBE_D1.prepare('SELECT * FROM items ORDER BY created_at DESC').all();
```

- A preview build runs new files on the preview database, publish on production, and `vibe dev`
  on the local one, at start and when you save one. They run before the new code goes live; if
  one fails, all of that file is undone, the files before it stay, and the deployed code keeps serving.
  Seed data goes in another folder: a file here also runs on production.
- CLI versions before 0.14.0 (`vibe --version`) leave these files out of a preview and don't run
  them locally. Update the CLI, or send them with MCP `push_source`.
- Never edit, rename or remove a file that ran. Fix a mistake, or add a column or index, with the
  next number: `ALTER TABLE items ADD COLUMN rating INTEGER;`. `ON CONFLICT (name)` needs a
  UNIQUE column or a `CREATE UNIQUE INDEX`. If no copy of a file that ran is left, get it back from the live build with MCP `get_source` (`migrations: "preview"` or
  `"production"`) or `vibe source --migrations [--production]`. Both name any file the build lacks.
- If a file that ran on preview must change because it fails on production's rows, empty the preview
  with `reset_preview_database`, edit the file and build again. It deletes every table and row
  there, so ask the user first. `vibe dev --reset` is the local version and also erases local
  key-value data and files.
- Once a file has run, the worker can't create, alter or drop tables.
- A database whose tables the worker created can't switch to files: keep
  `CREATE TABLE IF NOT EXISTS` there, or start a new vibe.
- Fill large tables from the worker, in parts, not in a file.
- The old code still runs while a file does, so drop a column or table in two publishes: first
  the code that stops using it, then the file. Dropping a table also deletes the rows that
  reference it with `ON DELETE CASCADE`.

Only where the worker created the table, it adds a column itself. Look first; SQLite has no `ADD COLUMN IF NOT EXISTS`:

```javascript
// After the table's CREATE TABLE IF NOT EXISTS
const { results } = await env.VIBE_D1.prepare("SELECT 1 FROM pragma_table_info('items') WHERE lower(name) = 'rating'").all();
if (!results.length) await env.VIBE_D1.prepare('ALTER TABLE items ADD COLUMN rating INTEGER').run();
```

**SQL errors:** a statement that fails while it runs, such as an insert that breaks a UNIQUE rule,
is charged about 2,000 monthly calls, as is each statement of a failed batch.
Do not use SQL errors as control flow: use `ON CONFLICT` for uniqueness, and check inputs before the statement.

**A rule under concurrent saves** goes in the one statement that writes, never in a SELECT before it. Check the inputs first (`YYYY-MM-DD` dates in order, quantities above zero).
`meta.changes` is 0 when the rule refused it:

```javascript
await env.VIBE_D1.prepare('UPDATE stock SET qty = qty - ?1 WHERE sku = ?2 AND qty >= ?1').bind(n, sku).run();
await env.VIBE_D1.prepare(`INSERT INTO bookings (id, item, from_date, to_date) SELECT ?1, ?2, ?3, ?4
  WHERE NOT EXISTS (SELECT 1 FROM bookings WHERE item = ?2 AND from_date <= ?4 AND to_date >= ?3)`)
  .bind(crypto.randomUUID(), item, from, to).run();
```

Writes that belong together go in one `.batch([...])`: if a statement fails, none apply. One that changes 0
rows has not failed, so it does not undo the others. When the results are over the size limit or the answer is
lost, the writes may have been made: check before trying again.

Always `.bind()` values. Run statements with `.run()`, `.all()`, `.first()` or `.batch()`; `.raw()`, `.exec()` and `.dump()`
are refused, and each `prepare` takes one statement.

To inspect stored data as the owner, run one SELECT with `query_sql`; to fix rows, run one INSERT,
UPDATE, DELETE or REPLACE with `execute_sql` (`production: true` for the published database). To list tables, run
`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf_*'`; for a table's
columns, `SELECT * FROM pragma_table_xinfo('items')`. Put values in `params` for `?` placeholders. Numbers bind as
numbers, so send a value for a TEXT column as a string (`"42"`), and a whole number past 9007199254740991 too.
call_tool still exercises the worker's own SQL tools.

### CLI only: SQL on live data

`vibe sql "<statement>"` is the same tool: read-only, or `--write` for what `execute_sql` does; `--production`, `--params '[...]'`.
`vibe sql --reset-preview --force` is `reset_preview_database`. `vibe dev seed <file.sql>` applies a SQL file to the local database.

## Files (`env.VIBE_R2`, Pro or Pro+)

```javascript
await env.VIBE_R2.put('uploads/logo.png', bytes, { httpMetadata: { contentType: 'image/png' } });
const obj = await env.VIBE_R2.get('uploads/logo.png');
const metadata = await env.VIBE_R2.head('uploads/logo.png');
const { objects } = await env.VIBE_R2.list({ prefix: 'uploads/' });
await env.VIBE_R2.delete('uploads/logo.png');
```

Save each upload under a new key, then delete the old file: a stream or Blob that overflows your
storage is deleted after it has replaced the file.

On Free, `put` and `createUploadUrl` throw an error with `code: 'ENTITLEMENT_EXCEEDED'` (a 403 if
uncaught); reads, lists, download links and deletes work.

**Serving:** every stored object is reachable at `/files/<key>` on the vibe's own origin, under the
vibe's visibility and interaction settings, with range requests. Images, audio, video, PDFs,
plain text and fonts display inline; anything else is a
download (HTML, SVG and XML as plain text). Preview and production have separate files. A `files/`
folder in the project is never served.

On a public or unlisted vibe, `authenticated` does not protect `/files/`: anyone with the address can
read a file. Keep confidential files on a private or `invite_only` vibe.

**Uploading from the browser:** the worker mints a one-time link and the page PUTs the file to it:

```javascript
// A worker tool: annotate and route it like the others
async function upload_url(contentType, contentLength, env) {
  const key = `uploads/${crypto.randomUUID()}`;
  const link = await env.VIBE_R2.createUploadUrl(key, { contentType, contentLength, ttl: 300 });
  return { success: true, data: { key, ...link } };
}
// Frontend: after the PUT, show it from /files/<key>
```

`createUploadUrl` returns `{ url, expiresAt }` (`expiresAt` in Unix seconds): a link that takes
one PUT of exactly `contentLength` bytes (required, at most 100 MB)
before `expiresAt` (`ttl` at most 600 seconds). A second PUT, a different size
or, when `contentType` was given, a different Content-Type is refused with a
JSON `error`, and the link is spent; mint a new one. Full storage answers 402. The worker decides
who may upload and to which key; if the type matters, check the first bytes. The page
PUTs to its own origin, so no CORS setup is needed.

**Downloading outside the page** (a script, another server): the worker
mints `createDownloadUrl(key)`, a link that lasts at most 120 seconds. Until then anyone holding it
can open whatever is stored under that name, whatever the vibe's access settings.

Through MCP, expose file operations as worker tools and
invoke them with call_tool. To add an operation, push_source a new tool, then call_tool.

### CLI only: file commands

`vibe files url <key>` prints the file's `/files/<key>` link; `--expires 7d` (at most 7d) prints one anyone can open until then, even on a private vibe.
`vibe dev` refuses `createDownloadUrl` and `createUploadUrl`; test them on preview.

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

- `@mcp-expose` lists the function as a tool, only in the root worker file. The worker must also
  answer `POST /api/<function name>` ([worker-template.md](worker-template.md)). Put `env` last.
- `[name]` marks an optional parameter; types are `string`, `number`, `boolean`,
  `object`, `array`, `?string` and the like, and lists such as `string[]`, whose items are not checked. A value
  of any other type is passed on unchecked.
- `@mcp-title` (a display name) and `@mcp-hints` are optional, each on its own line. Hints:
  `read-only`; `additive` (only adds) or `destructive` (changes or removes what is there);
  `idempotent` (a repeat changes nothing more); `closed-world` (stays inside the vibe) or
  `open-world` (reaches outside services). State only what is true: a client may skip asking the
  user before a `read-only` tool. One bad hint drops them all, and `vibe dev` says why.
- Annotations don't control access.

## Not provided by the platform

- **The `x-vibe-user-slug` header names the vibe's owner,** never the caller, and MCP calls do not carry it. To
  record who did something, use [`VIBE_CALLER`](#who-is-calling); a name taken as a parameter is unverified.
- **A `scheduled` handler never runs.** Compute what is due or overdue on
  request, or have an outside service call a webhook (next section).
- **Changes are not pushed to an open page.** The person's AI changes the data too: load it again
  when the page is shown (`visibilitychange`). Each reload uses monthly calls: if you also use a timer, stop it while
  `document.hidden`.
- **There is no self-service restore.** The owner can keep a copy with `read_key_values` or `query_sql`;
  both truncate a long answer and report it.

## Who is calling

`await env.VIBE_CALLER.get()` returns `{ id, role }` for a signed-in person, on a page, `/api` or MCP, and
`null` when no one is signed in; call it inside the handler, on that request's `env`, and keep no answer for
another request. `id` is the same each time that person returns, on preview and production,
and different in every other vibe; it is never their name or email, so ask for a name if you show one. `role` is
`owner`, `admin`, `writer`, `viewer`, or `null` for someone not invited. Store `id` beside what a person saves
and compare it on the server; never accept an id as a parameter. It throws when the platform can't check
who is calling: let the request fail, and don't treat that as signed out. Each call counts as one storage read.
A person must be able to write for the vibe to save anything for them. Locally you are a made-up owner;
`vibe dev --as maria` is someone else, and `--as anonymous` no one.

## Endpoints for machines (webhooks, cron)

People and MCP clients pass the vibe's access settings, so a tool needs no password or token argument.
For anonymous webhooks or cron, ask for public or unlisted visibility and public interaction, then protect the endpoint with a dedicated secret,
sent in an `X-Webhook-Token` header. **Public interaction opens every other route too:** anyone can then
read, add, change and delete through the vibe's tools at `/api`. Give the webhook a vibe of its own, with
no tool that writes and nothing private to read. Authorization and Cookie never reach your worker; provider
signature headers (Stripe, GitHub, Slack, Svix…) and any `X-Webhook-*` header do. Most other headers
are dropped (`Idempotency-Key`, `If-Match`, `X-GitHub-Event`): put such values in the URL, the body or an
`X-Webhook-*` header. A worker's `Set-Cookie`
never reaches the browser, and a cookie the page sets for the whole `vibe-coded.app` domain is readable
by other vibes: keep secrets and sessions out of cookies.

```javascript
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

Never echo a secret in responses or logs. Keys the worker calls out with (Stripe, OpenAI) are also secrets.
Read each with `await env.VIBE_SECRETS.get('NAME')` inside the handler on each request, never at module
scope, nor a client built from one: it would outlive a changed secret and the check for read-only
requests. `get` returns null for a name the vibe has none of and throws on Free or in a read-only request.

### Webhook inbox recipe

1. Add a root worker route for `POST /webhooks/inbox`, outside `/api`. Check
   `await _checkToken(request, env)` and reject a bad token before any side effect.
2. Create `SYNC_TOKEN`: CLI `vibe secrets create SYNC_TOKEN`, or MCP `set_secret` after `list_secrets`
   shows the name is free, since it replaces an existing value. Test with a throwaway value: the
   probes below record it. Before real use the user replaces it with `vibe secrets update SYNC_TOKEN`.
3. Build with MCP `push_source` or CLI `vibe preview`. Probe the route as the owner
   with MCP `fetch_page` (`method: "POST"`, `headers`, `body`) or CLI
   `vibe fetch /webhooks/inbox --method POST --header 'X-Webhook-Token: <throwaway value>' --data '<payload>'`.
4. Publish when the user asks, **before** the next step: the settings apply at once to whatever is
   serving, and an older worker without the check would be open. The old build can serve for some
   seconds after a publish, so first see production refuse the owner probe without the header.
5. **Approval step:** ask for public or unlisted visibility and public interaction with MCP
   `set_settings`, or `vibe settings --visibility unlisted --interaction public`, and give the owner
   the link: nothing changes until they approve it in their browser.
6. Verify an anonymous POST with the header, and one without it, on production; check the stored
   message there.

What an anonymous POST to this non-`/api` route can do on a public or unlisted vibe:

| Interaction policy | Anonymous `POST /webhooks/inbox` |
|---|---|
| `public` | Reaches the worker with storage writes and secrets. |
| `authenticated` | Reaches this non-`/api` route in read mode: storage writes and secret reads are refused. `/api` routes require sign-in, and a signed-in caller without a grant gets read mode on both. |
| `public_read` | Reaches the worker in read mode: storage writes and secret reads are refused. Outbound fetches still run. |
| `invite_only` | Receives 401 before the worker runs. |

## URLs

- Preview: `p--{userSlug}--{vibeSlug}.vibe-coded.app`
- Production: `{userSlug}--{vibeSlug}.vibe-coded.app`
