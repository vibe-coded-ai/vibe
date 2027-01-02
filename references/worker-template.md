# Worker template

Start from a template: through MCP read
`vibe-coded://templates/<name>` and `push_source` its files; through the CLI run
`vibe init --template <name> <slug>`.

## Shape

```javascript
// Lets other sites read answers to simple requests; the platform answers preflights itself.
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
        const text = await request.text();
        try { if (text.trim()) args = JSON.parse(text); } catch { return json({ success: false, error: 'The body is not JSON' }, 400); }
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

- One root file, `./worker.js` or `./worker.ts`, not both and not `src/worker.*`. Local modules and npm
  packages that run in the worker runtime are fine; Node-only ones (`fs`, `child_process`, `net`,
  `module`, native addons, Express) are not.
- A tool is a snake_case `async function` with `env` as its last parameter, called as
  `POST /api/<tool_name>`, and has an entry in `apiFunctions`.
- On MCP `call_tool` and CLI `vibe call`, `@param` types string, number, boolean, object and lists
  are checked by the platform before the worker runs, but not the items of a list; a wrong type is refused with `Argument 'x' must be ...`,
  and an argument with no `@param` line with `Unknown argument: 'x'`, unless one of the tool's
  parameter lines cannot be read. A direct
  HTTP request to `/api/<name>` reaches the worker unchecked, so check inputs in the tool.
- `@param {string} lines[].item` describes a field of the `object[]` parameter `lines`; the platform does not check it.
- Most other requests that match no static file reach the worker too, so routes like
  `GET /api/items` work (not `/mcp`, `/files/`, its source files or root files such as `package.json`).
- All records are one shared set: anyone who can read the vibe can read whatever its tools and
  routes return, for any argument, unless the code checks [who is calling](platform-patterns.md#who-is-calling).
- Storage limits and how to make SQL tables: [platform-patterns.md](platform-patterns.md).

## Background work and logs

The worker's fetch method accepts `ctx`:

```javascript
async fetch(request, env, ctx) {
  ctx.waitUntil(env.VIBE_STORAGE.put('last-visit', new Date().toISOString()));
  return new Response('Accepted', { status: 202 });
}
```

Work registered with `ctx.waitUntil` before returning runs for at most 30 seconds
after the response is sent. Work still running then is cancelled: its `catch` and
`finally` blocks do not run. Its storage calls count against the same per-request budget.

`vibe logs` (MCP: `logs`) shows build logs. `vibe logs --live [--production]`
shows what the running vibe prints, as each call ends (Pro); over MCP, `call_tool`
and `fetch_page` return it with `include_logs: true`. Nothing is saved. `vibe dev` shows it on any plan.
