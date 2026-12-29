# Vue 3 + Vite template

CLI: `vibe init --template vue <slug>` in an empty folder writes the starter. MCP: `create_vibe` with
`template: "vue"` pushes it and reports the preview build; read the files at
`vibe-coded://templates/vue` and edit with `push_source`.

Starter files: `index.html`, `package.json`, `src/App.vue`, `src/main.ts`, `src/vite-env.d.ts`, `tsconfig.json`, `vite.config.ts`

Add components and views under `src/`, and a root `worker.ts` for a backend
([worker-template.md](worker-template.md)). Both deploy together: files come only from
`dist/`, and the worker answers `/api`, its MCP tools and most paths with no file.

- The platform installs dependencies and runs the `build` script. To check the build first, run
  `npm install && npm run build`, then `vibe preview`.
- Keep `vite` and `@vitejs/plugin-vue` in `devDependencies`, and `"moduleResolution": "bundler"`
  in `tsconfig.json`.
- No CSS framework is loaded: use `<style>` blocks, or add one as a dependency so the build includes it.

## Page and worker together

`vibe dev` runs the worker but never the Vue page. Add this proxy to
`vite.config.ts`, run `npm install` once, then `vibe dev` and `npx vite` side by side, and open
Vite's address. `vibe dev` uses port 8787 unless given `--port`:

```typescript
export default defineConfig({
  plugins: [vue()],
  server: { proxy: { '/api': 'http://127.0.0.1:8787', '/files': 'http://127.0.0.1:8787' } },
});
```

## Several pages

Add `"vue-router": "^4"` to `dependencies`, create `src/views/HomeView.vue`, put `<RouterView />` in
the template of `App.vue`, and mount with the router:

```typescript
// src/router.ts
import { createRouter, createWebHashHistory } from 'vue-router';
import HomeView from './views/HomeView.vue';

export default createRouter({
  history: createWebHashHistory(),  // hash history, not createWebHistory()
  routes: [{ path: '/', component: HomeView }],
});

// src/main.ts
import { createApp } from 'vue';
import App from './App.vue';
import router from './router';

createApp(App).use(router).mount('#app');
```

## Calling the worker's tools

```typescript
// src/api.ts: await callTool('list_items', { status: 'open' })
export async function callTool(name: string, args: Record<string, unknown> = {}) {
  const res = await fetch(`/api/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const { success, data, error } = await res.json().catch(() => ({})); // some refusals are plain text
  if (!res.ok || success !== true) throw new Error(error || `Request failed (${res.status})`);
  return data;
}
```
