# Worker template

Start from the template that fits: through MCP read
`vibe-coded://templates/<name>` and `push_source` its files; through the CLI run
`vibe init --template <name> <slug>`.

- `tools`: key-value (every plan).
- `tools-sql`: SQL (Pro or Pro+).

## Shape

```javascript
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

/**
 * @mcp-expose
 * @mcp-title Save an item
 * @mcp-hints additive closed-world
 * @description Save an item. Returns the saved item with its id.
 * @param {string} name - Item name (required)
 */
async function add_item(name, env) {
  if (!name || typeof name !== 'string') return { success: false, error: 'name is required' };
  const item = { id: crypto.randomUUID(), name, createdAt: new Date().toISOString() };
  await env.VIBE_STORAGE.put(`items:${item.id}`, JSON.stringify(item));
  return { success: true, data: item };
}

// Map each tool to its arguments
const apiFunctions = {
  add_item: (a, env) => add_item(a.name, env),
};

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
    const json = (body, status) =>
      new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    try {
      const match = new URL(request.url).pathname.match(/^\/api\/([a-z][a-z0-9_]*)$/);
      if (match && Object.hasOwn(apiFunctions, match[1]) && request.method === 'POST') {
        let args = {};
        try { const text = await request.text(); if (text.trim()) args = JSON.parse(text); } catch {}
        const result = await apiFunctions[match[1]](args, env);
        return json(result, result.success !== false ? 200 : 400);
      }
      return json({ success: false, error: 'Not found' }, 404);
    } catch (error) {
      // Plan gates and read-only secret reads: the platform answers with a 403
      if (error?.code === 'ENTITLEMENT_EXCEEDED' || error?.code === 'SECRET_READ_ONLY') throw error;
      return json({ success: false, error: error.message }, 500);
    }
  }
};
```

## Rules

On MCP `call_tool` and CLI `vibe call`, `@param` types are checked by the platform before the
worker runs; a wrong type is refused with `Argument 'x' must be ...`. A direct
HTTP request to `/api/<name>` reaches the worker unchecked.

- One root file, `./worker.js` or `./worker.ts`. Local modules and npm packages
  that run in the worker runtime are fine; Node-only modules (`fs`,
  `child_process`, `net`, `module`) are not.
- Tool functions are snake_case `async function`s with `env` as the last
  parameter, and every tool has an entry in `apiFunctions`.
- Return `{ success: true, data }` or `{ success: false, error }`.
- Tools are called as `POST /api/<tool_name>`. Any other request that doesn't match
  a static file reaches the worker too, so routes like `GET /api/items` or `/healthz` work
  (not the paths of the worker's source files or of root files such as `package.json`).
- SQL: create tables from write paths (`CREATE TABLE IF NOT EXISTS`), and treat
  "no such table" on a read as empty; preview starts with an empty database.
- Key-value: reads and lists see every earlier write; a value holds at most 7 MiB
  (see `platform-patterns.md`).

## Background work and logs

The worker's fetch method accepts `ctx`; register background work before returning:

```javascript
async fetch(request, env, ctx) {
  ctx.waitUntil(env.VIBE_STORAGE.put('last-request', request.url));
  return new Response('Accepted', { status: 202 });
}
```

Work registered with `ctx.waitUntil` before returning runs for at most 30 seconds
after the response is sent. Work still running then is cancelled: its `catch` and
`finally` blocks do not run, so it cannot record the failure. Its storage calls
count against the same per-request budget.

`vibe logs` (MCP: `logs`) shows build logs. `vibe logs --live [--production]`
shows what the running vibe prints, as each call ends (Pro); over MCP, `call_tool`
and `fetch_page` return it with `include_logs: true`. Nothing is saved, so
a call that ends while nobody watches leaves nothing. `vibe dev` shows it on any plan.
