---
name: vibe-coded-ai
version: 0.16.0
description: Build, host, and connect vibes on vibe-coded.ai from your coding agent — data stores your AI reads and writes through MCP tools, or static and Vue web apps. Covers the whole lifecycle — scaffold, run locally, preview, publish, connect an AI client — plus settings, access, and secrets.
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Glob
  - Grep
  - WebFetch
  - AskUserQuestion
arguments:
  - name: action
    description: "Action: login, init, templates, dev, preview, publish, status, fetch, call, connect, urls, logs, settings, access, secrets, files, schedule, delete (deploy is alias for preview)"
    required: false
  - name: slug
    description: "Vibe slug (used with most actions)"
    required: false
---

# vibe-coded.ai

A **vibe** is an app at `https://{userSlug}--{vibeSlug}.vibe-coded.app` with its own
storage and, usually, MCP tools the user's AI can call.

Run `vibe <action>` with Bash, or this skill's `bin/vibe` when `vibe` is not on PATH.
`vibe help <command>` explains a command. When an error states a next step, follow it.
When the CLI prints a web link (visibility, access, delete), give it to the user.

## 1. Pick the path

Ask (with `AskUserQuestion`) only if the request doesn't determine it:

| The user wants | Start with |
|---|---|
| Something their AI can **remember, look up or update** (the default) | `vibe init --template tools <slug>` (key-value, every plan) or `--template tools-sql` (SQL, Pro) |
| A **page or site** with no data | `vibe init --template site <slug>` |
| A **Vue web app** | `vibe init --template vue <slug>` ([vue-template.md](references/vue-template.md)) |
| To **host an existing project** | `vibe init <slug>` in its folder (section 3) |

SQL, file storage and secrets need Pro or Pro+; `vibe status --plan` shows the plan and
what is left of it.

## 2. Build, check, publish, connect

0. **Sign in first**, unless `vibe status --plan` already answers: `init`, `preview` and
   `dev` with a worker refuse without it. Run `vibe login --start` and give the user the link and code it
   prints. They type the code in the browser and approve; then run `vibe login --finish`.
1. **Scaffold** in an empty folder; rename the template's note record and fields to fit.
2. **Run locally:** `vibe dev`, then call every tool with curl (`POST /api/<tool>`). It lets
   everyone in and has no signed file links: check those on preview. A Vue page needs `npx vite`
   beside it ([how](references/vue-template.md#page-and-worker-together)). With no worker, open
   `index.html` or use the project's own dev server.
3. **Preview:** `vibe preview` uploads, builds and deploys. Check the reported tool count, and
   pages with `vibe fetch /`. Batch your edits: builds are limited each month.
4. **Verify (required).** Fetch each page and route. With tools, `vibe call` calls
   one as the owner, on preview unless you add `--production`. If they write, create a record,
   find its id in the list, and delete it (here the template's tools; use your own names):
   ```bash
   RECORD=$(vibe call add_note '{"text":"vibe verification test"}' | jq -c '{id: .data.id}')
   echo "$RECORD"; vibe call list_notes
   vibe call delete_note "$RECORD"
   ```
5. **Publish only when the user asks:** `vibe publish`. Like a preview, it needs a verified email. It copies no data: preview and
   production are separate, and preview starts empty. Emails and webhooks sent from preview
   are real: send only when `env.VIBE_ENV === 'production'`.
6. **Connect the user's AI** to the published vibe, if it has tools. Claude Code: run `vibe connect` yourself
   and relay what it prints. claude.ai or Claude Desktop: the user adds
   `https://{userSlug}--{vibeSlug}.vibe-coded.app/mcp` under Settings → Connectors → Add
   custom connector and signs in. Other MCP clients take the same URL. Suggest a first
   prompt that uses the tools.

### Designing tools

- **Record first:** settle the fields before any code.
- **One tool per thing the user will say:** `add_x`, `list_x` with the filters they'll use,
  `update_x`, `delete_x(id)`.
- **`@description` and `@param` are what the AI reads:** say what the tool does and give
  example values. `[limit]` marks an optional parameter; `{?number}` means nullable, not optional.
- **Return what the next step needs:** writes return the saved record with its `id`, lists
  return newest first, errors are a sentence the AI can act on.
  An error that sends the person to a page names the page in words: links are removed from tool errors.
- **Concurrent saves:** a check followed by a save is not atomic. For rules such as no double
  booking or stock never below zero, use the
  [safe order](references/platform-patterns.md#rules-under-concurrent-saves).
- **Dates:** the worker runs in UTC. For records that belong to a day, take a `date`
  parameter (`YYYY-MM-DD`, the user's local date) and show it as saved: `new Date('2027-01-01')`
  can display as the day before.
- **Tools need no auth code.** The platform decides who can read and write (section 5).
  For webhooks and cron, Authorization and Cookie never reach the worker; use
  `X-Webhook-Token` ([references/platform-patterns.md](references/platform-patterns.md#endpoints-for-machines-webhooks-cron)).

## 3. Bring an existing app

1. Find the frontend, the backend entry, its imports, its storage and its secrets.
2. `vibe init <slug>` without a template changes none of your files but `.gitignore`.
3. Move the backend into one root `worker.js` or `worker.ts`
   ([worker-template.md](references/worker-template.md)); its routes and methods can stay.
   There is no filesystem, no long-running process and no Express: rewrite handlers against
   `Request` and `Response`.
4. Files or a local database become `env.VIBE_STORAGE`, `env.VIBE_D1` or `env.VIBE_R2`;
   `.env` values become `vibe secrets`.
5. Static files stay as they are; a build step must write `dist/`. SQL that
   makes or changes tables goes in `migrations/`, where it also runs on production; seed data does not.
6. Take out of the folder anything not meant to be public (section 4), then follow section 2.

## 4. What gets uploaded and served

If the build writes `dist/`, only `dist/` is served. Otherwise **anyone who can open the vibe can
read the uploaded files**. Not served: the worker's own source, `.sql` files and, in the root folder,
`package.json`, common lockfiles, `vibe.json`, `template.json`, `tsconfig*.json`, `vite.config.*`,
`wrangler` TOML or JSON and folders named `test`, `tests`, `__tests__`, `tmp` or `temp`. Treat any
other file as public, `config.json` included; `vibe preview` lists the first 20 and counts the rest.

Never uploaded: `node_modules`, `.git`, the root `dist`, `.env*`, `.dev.vars` and folders such as
`.claude` and `.vscode`. `.vibeignore` (gitignore patterns) leaves out more; without one, root
`*.md`, README, REPORT, NOTES, CHANGELOG and LICENSE files are left out.

Source takes web file types and `migrations/NNNN_name.sql`. Anything else goes in `env.VIBE_R2`,
served at `/files/<key>`.

## 5. Who can use a vibe

New vibes are private: only the owner and people they invite. The CLI asks for a change to
either setting and prints a link; nothing changes until the owner approves it in their browser:

- **Visibility:** `private`, `unlisted` or `public`.
- **Interaction**, on a public or unlisted vibe:
  - `invite_only`: only the owner and invited people.
  - `public_read`: anyone can read; only the owner and invited writers change data.
  - `authenticated`: anyone can open its pages; any signed-in account can read through `/api`
    and MCP; only the owner and invited writers change data.
  - `public`: any visitor can read, and can write through every route of the worker. An invited
    viewer still only reads.

Uninvited callers are always read-only over MCP. A read-only caller can't write storage or
read secrets, **but outbound fetches still run**, so send email and webhooks only when
`ctx.props.mode === 'write'`.
Invited people are a `viewer` (reads), `writer` or `admin` (both read and write). For a vibe
someone shared with you, run `vibe connect <owner>/<slug>`.

- `vibe settings`: view settings. `--title T` changes the title; `--visibility V` and
  `--interaction I` ask for a change, in a command without `--title`.
- `vibe access list|grant|update|revoke|revoke-all|status`: list collaborators, or ask to
  change them (the owner approves in the browser).

## 6. Writing worker code

Read [references/worker-template.md](references/worker-template.md) before writing a worker,
and the section of [references/platform-patterns.md](references/platform-patterns.md) for each
binding you use, and always before changing an SQL table.

| Binding | Storage | Plan |
|---|---|---|
| `env.VIBE_STORAGE` | Key-value: `.get` `.put` `.delete` `.list({prefix})` | every plan |
| `env.VIBE_D1` | SQL: `.prepare(sql).bind(...).run()` / `.all()` | Pro or Pro+ |
| `env.VIBE_R2` | Files: `.put` `.get` `.delete` `.list` | Pro or Pro+ |
| `env.VIBE_SECRETS` | `await env.VIBE_SECRETS.get('NAME')`, inside the handler | Pro or Pro+ |
| `env.VIBE_CALLER` | `await env.VIBE_CALLER.get()`: [who is calling](references/platform-patterns.md#who-is-calling) | every plan |

- **Count storage calls.** They are
  [limited per request](references/platform-patterns.md#limits-and-what-uses-monthly-calls) and
  use monthly calls. Read many keys with one `get([k1, k2, ...])`, never one `get` per key, and
  split large jobs across requests.
- To run a tool on a timer (Pro or Pro+), read
  [Scheduled jobs](references/platform-patterns.md#scheduled-jobs), then use `vibe schedule add`.
- A handler must send its first byte within 30 seconds or the platform answers 504. A write it
  started may still finish, so check before retrying.
- Put files and images in file storage, not base64 in key-value.
- The page calls the worker at relative `/api/` paths. Put stored text in it with
  `textContent` or a Vue binding, never `innerHTML` or `v-html`.

## 7. Secrets

`vibe secrets create NAME` prompts without echo; pipe or redirect a multi-line value
(`< file`). At most 5 KB each; preview and production share them. Locally they go in `.dev.vars`,
one line each. Never ask for a secret in chat,
and never put one in source, a response or a log.
The CLI token in `~/.vibe-coded/credentials.json` can build and publish but can't read secrets,
approve a change to access or visibility, or delete vibes.

## 8. Look at a running vibe

- `vibe logs [build-id]`: build logs. `vibe logs --live [--production]`: what the vibe prints (Pro).
- `vibe fetch <path> [--headers]`: a page or file as the owner.
- `vibe test-link [path]`: a one-time link that signs your browser tool in to the preview as the owner, to press a private page's buttons.
- `--as maria --role viewer` on `call`, `fetch` and `test-link`: try the preview as a made-up person (admin, writer, viewer or uninvited).
- `vibe sql "<statement>"`: query its database; `--write` for INSERT, UPDATE, DELETE or REPLACE.
- `vibe kv ls [<prefix>]`, `vibe kv get <key>`, `vibe files ls|upload|download|rm|url`: stored data.
- `vibe source [path]`: the latest uploaded source, which production may not have yet. `vibe init --adopt <slug>`: link this folder to a
  vibe you own.

`call`, `fetch`, `sql`, `kv` and `logs --live` use preview unless you add `--production`;
`files` uses production unless you add `--preview`.
