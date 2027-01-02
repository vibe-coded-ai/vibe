#!/usr/bin/env node
/**
 * vibe dev — local dev server for fullstack vibes.
 *
 * Runs the user's worker on the REAL Cloudflare runtime (workerd, via Miniflare) with local
 * D1 + KV + R2, behind the client adapter and an in-process VibeStorage host. Hosted
 * preview is the authority for RPC errors and enforcement.
 *
 * Invoked by `bin/vibe dev`.
 *
 * Parity sources (keep aligned):
 *   - bindings + main_module + compat date: services/build-runner/src/utils/cf-api.ts
 *   - bundle flags:                         services/build-runner/src/steps/bundle-worker.ts
 *   - forwarded request headers and blocked
 *     response headers:                     runtime/dispatch-header-policy.mjs (byte-identical
 *                                           to src/services/ — CI-guarded)
 *   - root files never served:              runtime/static-artifact-paths.js (bundled from
 *                                           src/utils/ — CI-guarded)
 */

import { createServer as createNetServer } from 'node:net';
import { createServer } from 'node:http';
import { readFileSync, readdirSync, existsSync, rmSync, mkdirSync, copyFileSync, writeFileSync, statSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, extname, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { splitSqlStatements } from './sql-statements.mjs';
import { checkMigrationList, MIGRATIONS_TABLE, runMigrations } from './d1-migrations.js';
import { downloadOnlyHeaders, isInlineMediaType } from './content-type.js';
import { isForwardableHeader, BLOCKED_RESPONSE_HEADERS } from './dispatch-header-policy.mjs';
import { extractToolsWithWarnings } from './mcp-tools.mjs';
import { safeR2Key, vibeR2Prefix } from './r2-keys.js';
import { getContentType } from './static-content-types.mjs';
import { isRootStaticFileExcluded, normalizeManifestPath } from './static-artifact-paths.js';
import { OUTBOUND_ALLOWANCE } from './outbound-worker.js';
import { validateToolArguments } from './tool-arguments.js';

export { extractTools, extractToolsWithWarnings } from './mcp-tools.mjs';

const SKILL_DIR = dirname(dirname(fileURLToPath(import.meta.url))); // skills/vibe-coded-ai
const MCP_PROTOCOL_VERSION = '2025-06-18';

// The account plan bin/vibe read at start: free, byov (Pro) or pro (Pro+);
// anything else is unknown (signed out, offline or a failed read).
const PLAN = ['free', 'byov', 'pro'].includes(process.env.VIBE_DEV_PLAN) ? process.env.VIBE_DEV_PLAN : 'unknown';
// Why bin/vibe could not read the plan: not signed in, an expired sign-in, a
// network failure or a local temporary-file failure, as one sentence.
const PLAN_ERROR = process.env.VIBE_DEV_PLAN_ERROR || 'You are signed out or offline; run vibe login.';

// ── Lazy deps ─────────────────────────────────────────────────────────────────
// bin/vibe installs the packages in a per-version cache outside the skill and
// names it in VIBE_DEV_DEPS. A bare import resolves from this file's directory,
// so each package is resolved from that folder and imported by file URL.
// Resolution also searches ancestor node_modules folders and NODE_PATH, so a
// package found anywhere but the folder's own node_modules counts as missing.
const DEPS_DIR = process.env.VIBE_DEV_DEPS || SKILL_DIR;

async function importDep(name) {
  const modules = realpathSync(join(DEPS_DIR, 'node_modules'));
  const resolved = realpathSync(createRequire(join(DEPS_DIR, 'package.json')).resolve(name));
  if (!resolved.startsWith(modules + sep)) throw new Error(`${name} is not installed in ${modules}`);
  return import(pathToFileURL(resolved).href);
}

async function loadDeps() {
  try {
    const { Miniflare, convertV4MiniflareOptions } = await importDep('miniflare');
    if (typeof convertV4MiniflareOptions !== 'function') throw new Error('the installed miniflare is older than 5');
    const chokidar = (await importDep('chokidar')).default;
    return { Miniflare, convertV4MiniflareOptions, chokidar };
  } catch (err) {
    console.error(
      `Error: local dev dependencies could not be loaded from ${DEPS_DIR}.\n` +
      (process.env.VIBE_DEV_DEPS ? `Remove ${DEPS_DIR} and run vibe dev again to reinstall them.\n` : 'Start it with vibe dev, which installs them.\n') +
      `Cause: ${err && err.message ? err.message : err}`
    );
    process.exit(1);
  }
}

// ── Args / manifest ───────────────────────────────────────────────────────────
// Local development runs the current props adapter.
const GENERATIONS = Object.assign(Object.create(null), { current: 'props', props: 'props' });

function parseArgs(argv) {
  const opts = { port: 8787, reset: false, seed: null, generation: 'props', as: null, role: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') opts.port = parseInt(argv[++i], 10);
    else if (a === '--reset') opts.reset = true;
    else if (a === '--as') {
      opts.as = argv[++i];
      if (!opts.as || opts.as.startsWith('--')) {
        console.error('Error: --as takes a made-up name, or anonymous for no signed-in caller: vibe dev --as maria');
        process.exit(1);
      }
    }
    else if (a === '--role') opts.role = argv[++i] ?? '';
    else if (a === '--generation') opts.generation = GENERATIONS[argv[++i]];
    else if (a === 'seed') {
      opts.seed = argv[++i];
      if (!opts.seed) {
        console.error('Error: `vibe dev seed` requires a .sql file path.');
        process.exit(1);
      }
    } else {
      console.error(`Error: vibe dev does not know ${a}. Run: vibe help dev`);
      process.exit(1);
    }
  }
  if (opts.role !== null && (!['admin', 'writer', 'viewer'].includes(opts.role) || !opts.as || opts.as === 'anonymous')) {
    console.error('Error: --role takes admin, writer or viewer, with a made-up person: vibe dev --as maria --role viewer');
    process.exit(1);
  }
  if (!opts.generation) throw new Error('--generation must be current (props)');
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    console.error('Error: --port must be an integer 1-65535');
    process.exit(1);
  }
  return opts;
}

// A folder without .vibe-coded.json gets its manifest from the CLI in
// VIBE_DEV_MANIFEST (signed-in owner, folder slug, unregistered: true).
function loadManifest() {
  const p = resolve('.vibe-coded.json');
  if (!existsSync(p) && !process.env.VIBE_DEV_MANIFEST) {
    console.error("Error: No .vibe-coded.json, worker.js or index.html in this folder. Run vibe dev from your project's folder.");
    process.exit(1);
  }
  const m = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : JSON.parse(process.env.VIBE_DEV_MANIFEST);
  return {
    unregistered: m.unregistered === true && !existsSync(p),
    vibeSlug: m.vibeSlug,
    userSlug: m.userSlug,
    type: m.type || 'fullstack',
    storage: m.storage || 'kv',
    kvAlias: m.kvAlias === true,
    // VIBE_ID is the R2 isolation boundary; storage requires a positive integer.
    // Local has no real id, so default to 1 → keys land under vibes/1/.
    vibeId: String(m.vibeId || '1'),
  };
}

export function findWorkerFile() {
  for (const f of ['worker.ts', 'worker.js']) {
    if (existsSync(resolve(f))) return resolve(f);
  }
  return null;
}

function findNestedWorkerFile() {
  for (const f of ['src/worker.ts', 'src/worker.js']) {
    if (existsSync(resolve(f))) return f;
  }
  return null;
}

export function printToolWarnings(warnings) {
  for (const { tool, issue, severity } of warnings) {
    const dropped = severity === 'error' || issue.includes('will not be extracted by the platform');
    console.error(`Warning: MCP tool '${tool}'${dropped ? ' was dropped' : ''}: ${issue}`);
  }
}

// ── .dev.vars (local secrets) ─────────────────────────────────────────────────
function loadDevVars() {
  const p = resolve('.dev.vars');
  if (!existsSync(p)) return {};
  const out = {};
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq === -1) continue;
    let val = t.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[t.slice(0, eq).trim()] = val;
  }
  return out;
}

// ── Bundling (mirror build-runner: prefer bun, fall back to esbuild) ───────────
function hasBun() {
  try { execFileSync('bun', ['--version'], { stdio: 'ignore' }); return true; }
  catch { return false; }
}

// The local bundle runs in the project itself, without the runner's staging tree.
function readWorkerSourcePaths(metafile) {
  if (!metafile?.inputs || typeof metafile.inputs !== 'object') {
    throw new Error('Failed to inspect worker bundle: bundler metafile has no inputs');
  }
  const sources = new Map();
  for (const key of Object.keys(metafile.inputs)) {
    // A bundler can retain a query or fragment on the input name.
    for (const input of new Set([key, key.replace(/[?#].*$/, '')])) {
      let real;
      try { real = realpathSync.native(resolve(input)); } catch { continue; }
      const path = relative('.', real).replaceAll('\\', '/');
      if (!path || path === '..' || path.startsWith('../') || isAbsolute(path) || path.split('/').includes('node_modules')) continue;
      // Manifest matching accepts both literal file names and their decoded form.
      sources.set(path, path);
      const decoded = normalizeManifestPath(path);
      if (decoded !== null) sources.set(decoded, path);
    }
  }
  return sources;
}

async function bundleWorker(entry, outFile) {
  // Production uses `bun build --target=browser --format=esm --minify`. Locally
  // the bundle is not minified, for readable stack traces, and carries an
  // inline sourcemap.
  if (hasBun()) {
    const metafile = join(dirname(outFile), 'worker-meta.json');
    execFileSync('bun', [
      'build', entry, `--outfile=${outFile}`,
      '--target=browser', '--format=esm', '--sourcemap=inline', `--metafile=${metafile}`,
    ], { stdio: 'inherit' });
    return readWorkerSourcePaths(JSON.parse(readFileSync(metafile, 'utf8')));
  }
  let esbuild;
  try { esbuild = await importDep('esbuild'); }
  catch {
    console.error(`Error: need either 'bun' on PATH or esbuild in ${DEPS_DIR}; vibe dev installs it.`);
    process.exit(1);
  }
  const { metafile } = await esbuild.build({
    entryPoints: [entry], outfile: outFile, bundle: true, metafile: true,
    format: 'esm', platform: 'browser', target: 'esnext', sourcemap: 'inline',
  });
  return readWorkerSourcePaths(metafile);
}

// ── Default fetch handler (the build runner refuses the same bundles) ─────────
export function missingFetchHandlerMessage(workerFile) {
  return `${workerFile} has no default export with a fetch handler. Add \`export default { async fetch(request, env) { … } }\``
    + ' that routes each API request to its function; see the tools template.';
}

// True when the bundle's default export cannot have a fetch method: none at
// all, or an object literal without a `fetch` key or a function, whose binding
// is not referenced again (so no later assignment can add `fetch`). Classes,
// call results and objects with spreads or computed keys are left to the
// runtime, which answers with the same message when `fetch` is missing.
export function lacksFetchHandler(parse, bundle) {
  const references = new Map();
  const declarations = new Map();
  let found = null;
  const program = parse(bundle, { ecmaVersion: 'latest', sourceType: 'module' });
  const visit = node => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'Identifier') references.set(node.name, (references.get(node.name) ?? 0) + 1);
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) declarations.set(node.id.name, node.init);
    if (node.type === 'ExportDefaultDeclaration') found = node.declaration;
    if (node.type === 'ExportNamedDeclaration') {
      for (const { exported, local: binding } of node.specifiers) {
        if ((exported.name ?? exported.value) === 'default') found = node.source ? node : binding;
      }
    }
    for (const [key, value] of Object.entries(node)) if (key !== 'type' && value && typeof value === 'object') visit(value);
  };
  for (const statement of program.body) {
    if (statement.type === 'FunctionDeclaration' && statement.id) declarations.set(statement.id.name, statement);
  }
  visit(program);
  const lacksFetch = node => {
    if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) return true;
    if (node.type !== 'ObjectExpression') return false;
    return !node.properties.some(property => property.type !== 'Property' || property.computed
      // A `__proto__` initializer can supply an inherited fetch.
      || ['fetch', '__proto__'].includes(property.key.name ?? property.key.value));
  };
  const possible = (node, depth = 0) => {
    if (node.type === 'FunctionDeclaration') return Boolean(node.id) && references.get(node.id.name) > 1;
    if (node.type !== 'Identifier') return node.type === 'ExportNamedDeclaration' || !lacksFetch(node);
    const declaration = declarations.get(node.name);
    // The declaration and the export (or alias) are the binding's only references.
    if (!declaration || references.get(node.name) > 2) return true;
    // Bundlers alias a named default (`var c = app; export { c as default }`).
    if (declaration.type === 'Identifier' && depth < 8) return possible(declaration, depth + 1);
    return !lacksFetch(declaration);
  };
  return !found || !possible(found);
}

// The parser ships with the dev dependencies; without it, the runtime's
// answer to a request is the only report.
async function checkFetchHandler(workerFile, bundlePath) {
  let parse;
  try { ({ parse } = await importDep('acorn')); } catch { return null; }
  try {
    return lacksFetchHandler(parse, readFileSync(bundlePath, 'utf8')) ? missingFetchHandlerMessage(basename(workerFile)) : null;
  } catch { return null; }
}

// ── Miniflare options ─────────────────────────────────────────────────────────
// Signed file URLs are unavailable in the local runtime.
export const DEV_PLATFORM_PREFIX = '/__vibe_dev_platform';
export const DEV_PLATFORM_REFUSAL = {
  success: false,
  error: 'Signed file links are not available in vibe dev; test them on preview.',
};

// The body of production's 404 on any path under /mcp/ (MCP_SUBPATH_MESSAGE).
export const MCP_SUBPATH_MESSAGE = 'No MCP endpoint at this path; use POST /mcp.';

export function buildMfOptions(devDir, manifest, secrets, port, plan = 'unknown', generation = 'props') {
  if (generation !== 'props') throw new Error('--generation must be current (props)');
  // Files are bound on every plan: Free reads, lists and deletes them, and only writes are refused.
  const sqlAndFiles = plan === 'free' ? { r2Buckets: { VIBE_R2: 'VIBE_R2' } } : {
    d1Databases: { VIBE_D1: 'VIBE_D1' },
    r2Buckets: { VIBE_R2: 'VIBE_R2' },
  };
  const options = {
    // Explicit modules avoid auto-collection of the bundled worker.
    modulesRoot: devDir,
    modules: [
      { type: 'ESModule', path: join(devDir, '_client-adapter.js') },
      { type: 'ESModule', path: join(devDir, 'worker.js') },
    ],
    compatibilityDate: '2026-12-01', // pin to cf-api.ts
    // As cf-api.ts: disallow_importable_env keeps bindings out of process.env and
    // `cloudflare:workers`, so .dev.vars reaches author code only through VIBE_SECRETS.
    compatibilityFlags: ['disallow_importable_env'],
    // Dispatch is in-process (mf.dispatchFetch); Miniflare's own server is unused.
    // Bind loopback on a random free port so it never collides with our http port.
    host: '127.0.0.1',
    port: 0,
    kvNamespaces: { VIBE_STORAGE: 'VIBE_STORAGE' },
    ...sqlAndFiles,
    bindings: {
      VIBE_ID: manifest.vibeId,
      VIBE_SLUG: manifest.vibeSlug,
      USER_SLUG: manifest.userSlug,
      ...secrets,
    },
  };
  {
    if (!['free', 'byov', 'pro'].includes(plan)) throw new Error('Local props storage requires a known account plan; sign in and retry vibe dev');
    options.modules = ['_client-adapter.js', 'client-adapter.js', 'local-storage-host.mjs', 'local-outbound.mjs', 'dev-storage.js', 'sql-statements.mjs', 'worker.js']
      .map(name => ({ type: 'ESModule', path: join(devDir, name) }));
    options.compatibilityDate = '2026-12-01';
    options.d1Databases = { ...sqlAndFiles.d1Databases, PLATFORM_DB: 'LOCAL_PLATFORM_DB' };
    options.durableObjects = {
      VIBE_STORAGE_DO: { className: 'VibeStorageDO', useSQLite: true },
      VIBE_KV_DO: { className: 'VibeKvDO', useSQLite: true },
      BUDGET_DO: { className: 'AccountBudgetDO', useSQLite: true },
    };
    // .dev.vars values reach the worker only through VIBE_SECRETS (local-storage-host.mjs).
    options.bindings = { LOCAL_SECRETS: secrets, LOCAL_CONFIG: { ...manifest, plan } };
    options.name = 'vibe';
    options.outboundService = 'vibe-outbound';
    const { host, port: mfPort } = options;
    return { host, port: mfPort, workers: [options, {
      name: 'vibe-outbound', modulesRoot: devDir,
      modules: ['local-outbound-service.mjs', 'outbound-worker.js'].map(name => ({ type: 'ESModule', path: join(devDir, name) })),
      compatibilityDate: '2026-12-01', // pin to wrangler-outbound.toml
      bindings: { vibeId: Number(manifest.vibeId), plan,
        allowance: OUTBOUND_ALLOWANCE[plan], generation: 'props' },
    }] };
  }
}

export function stageRuntime(devDir, generation = 'props', manifest = {}) {
  if (generation !== 'props') throw new Error('Adapter runtime required');
  {
    for (const name of ['client-adapter.js', 'local-storage-host.mjs', 'local-outbound.mjs', 'local-outbound-service.mjs', 'outbound-worker.js', 'dev-storage.js', 'sql-statements.mjs']) {
      copyFileSync(join(SKILL_DIR, 'runtime', name), join(devDir, name));
    }
    // Only the adapter imports worker.js, dynamically after installing fetch.
    const adapterPath = join(devDir, 'client-adapter.js');
    writeFileSync(adapterPath, readFileSync(adapterPath, 'utf8').replace('kvAlias:!1', `kvAlias:${manifest.kvAlias === true}`));
    writeFileSync(join(devDir, '_client-adapter.js'),
      "import { withLocalStorage } from './local-storage-host.mjs';\nimport adapter from './client-adapter.js';\nexport { VibeStorageDO, VibeKvDO, AccountBudgetDO } from './local-storage-host.mjs';\nexport default withLocalStorage(adapter);\n");
  }
}

// ── node http <-> workerd bridge ──────────────────────────────────────────────
async function readBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

export function withDispatchHeaders(headers, manifest, internal = {}) {
  // Mirror src/services/dispatch-headers.ts: forward only the client headers
  // production forwards (Cookie, Authorization and unknown headers are
  // dropped), then inject the context headers. `internal` carries headers
  // vibe dev itself adds, as production's MCP proxy adds x-mcp-call.
  const h = new Headers();
  for (const [name, value] of new Headers(headers)) {
    if (isForwardableHeader(name)) h.set(name, value);
  }
  for (const [name, value] of Object.entries(internal)) h.set(name, value);
  h.set('x-vibe-id', manifest.vibeId);
  h.set('x-vibe-slug', manifest.vibeSlug);
  h.set('x-vibe-user-slug', manifest.userSlug);
  h.set('x-vibe-env', 'preview');
  h.set('x-client-ip', '127.0.0.1');
  if (!h.has('x-request-id')) h.set('x-request-id', `dev-${Date.now()}`);
  return h;
}

// Relay a worker Response to the node http response without the headers
// production drops from every worker response (Set-Cookie, Clear-Site-Data).
async function relayWorkerResponse(wr, res) {
  for (const [k, v] of wr.headers) {
    if (BLOCKED_RESPONSE_HEADERS.includes(k.toLowerCase())) continue;
    res.setHeader(k, v);
  }
  res.writeHead(wr.status);
  res.end(Buffer.from(await wr.arrayBuffer()));
}

// ── Local MCP (minimal subset of src/services/mcp-handler.ts) ─────────────────
async function handleMcp(body, tools, callTool) {
  let rpc;
  try { rpc = JSON.parse(body.toString('utf8')); } catch {
    return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
  }
  const { id, method, params } = rpc;
  if (method === 'initialize') {
    return { jsonrpc: '2.0', id, result: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: 'vibe-dev', version: '1.0.0' },
    } };
  }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools } };
  }
  if (method === 'tools/call') {
    const toolName = params && params.name;
    const tool = tools.find((t) => t.name === toolName);
    if (!tool) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${toolName}` } };
    }
    const args = params.arguments === undefined ? {} : params.arguments;
    const refusal = validateToolArguments(args, tool.inputSchema);
    if (refusal) return { jsonrpc: '2.0', id, error: { code: -32602, message: refusal } };
    const { ok, result } = await callTool(toolName, args);
    // A refused or failed call is a tool error, as hosted.
    if (!ok) {
      const text = typeof result?.error === 'string' ? result.error : JSON.stringify(result);
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true } };
    }
    return { jsonrpc: '2.0', id, result: {
      content: [{ type: 'text', text: JSON.stringify(result) }],
    } };
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

// Keep these rules and glob semantics aligned with bin/vibe.
const DEFAULT_IGNORES = [
  '/README*', '/REPORT*', '/NOTES*', '/CHANGELOG*', '/LICENSE*', '/*.md',
  '.git*', 'node_modules/', '.env*', '.vibe-coded.json', '.DS_Store',
];

function ignoreRegex(pattern) {
  let regex = pattern.startsWith('/') || pattern.replace(/\/$/, '').includes('/') ? '^' : '(^|/)';
  pattern = pattern.replace(/^\//, '');
  const directory = pattern.endsWith('/');
  if (directory) pattern = pattern.slice(0, -1);
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') { regex += '(.*/)?'; i += 2; }
        else { regex += '.*'; i++; }
      } else regex += '[^/]*';
    } else if (c === '?') regex += '[^/]';
    else if (c === '[' && pattern.indexOf(']', i + 1) !== -1) {
      const end = pattern.indexOf(']', i + 1);
      regex += '[' + pattern.slice(i + 1, end).replace(/^!/, '^') + ']';
      i = end;
    } else regex += /[.\[\]+(){}^$|\\]/.test(c) ? '\\' + c : c;
  }
  return new RegExp(regex + (directory ? '/' : '(/|$)'), 's');
}

export function createVibeIgnore(root, { includeSql = false } = {}) {
  let source, rules = [], realRoot;
  const ignoredBelow = (base, file) => {
    const path = relative(base, file).split('\\').join('/');
    if (!path || path === '..' || path.startsWith('../')) return false;
    // Mandatory local-only exclusions cannot be re-included.
    // In any letter case: a case-insensitive disk stores and opens .DEV.VARS as .dev.vars.
    if (/^(dist|\.vibe-coded)\/|(^|\/)(node_modules|\.git)\//i.test(path)
      || /(^|\/)(\.git|\.vibeignore|\.vibe-coded\.json(\.[^/]*)?|\.DS_Store|\.gitignore|\.env[^/]*|\.dev\.vars|[^/]*\.map|\.aider[^/]*)(\/|$)/i.test(path)
      || (!includeSql && /\.sql(\/|$)/i.test(path))
      || /(^|\/)(\.claude|\.cursor|\.codex|\.agents|\.gemini|\.windsurf|\.continue|\.aider|\.vscode|\.idea|\.zed)(\/|$)/i.test(path)
      || /^(AGENTS|CLAUDE|GEMINI|MODEL|[^/]*-MODEL|OBSERVATIONS|SPEC|TODO|NOTES|README)\.md$/i.test(path)) return true;
    const ignoreFile = join(root, '.vibeignore');
    const content = existsSync(ignoreFile) ? readFileSync(ignoreFile, 'utf8') : null;
    if (content !== source) {
      rules = (content === null ? DEFAULT_IGNORES : content.split('\n').map(line => line.replace(/\r$/, '')))
        .filter(line => line && !/^\s*$/.test(line) && !line.startsWith('#'))
        .map(line => ({ negated: line.startsWith('!'), regex: ignoreRegex(line.replace(/^!/, '')) }));
      source = content;
    }
    let ignored = false;
    for (const rule of rules) if (rule.regex.test(path)) ignored = !rule.negated;
    return ignored;
  };
  // A case-insensitive disk (macOS, Windows) opens .dev.vars for /.dev.var\u017f,
  // and a symlink opens its target, so the name as stored is checked as well as
  // the name asked for.
  return (file) => {
    const absolute = resolve(root, file);
    if (ignoredBelow(root, absolute)) return true;
    let real;
    try {
      real = realpathSync.native(absolute);
      realRoot ??= realpathSync.native(root);
    } catch {
      return false;
    }
    return real !== absolute && ignoredBelow(realRoot, real);
  };
}

// ── SQL migration files ───────────────────────────────────────────────────────
const migrationsDir = resolve('migrations');
const isUploadIgnored = createVibeIgnore(process.cwd(), { includeSql: true });
const RELOAD_BLOCKED = '✗ The worker will not reload until this is fixed:';

/** True for a .sql file under migrations/ that .vibeignore does not leave out. */
function isMigration(file) {
  return file.startsWith(migrationsDir + sep) && /\.sql$/i.test(file) && !isUploadIgnored(file);
}

function migrationNames() {
  if (!lstatSync(migrationsDir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(migrationsDir, { recursive: true })
    .filter(name => isMigration(join(migrationsDir, name)) && lstatSync(join(migrationsDir, name)).isFile()).sort();
}

/**
 * Runs the pending files on the local database with the platform's own runner,
 * and throws its message, in local words, when a file is refused or fails.
 */
async function runLocalMigrations(mf) {
  const names = migrationNames();
  if (PLAN === 'free') {
    if (names.length) throw new Error('SQL files in migrations/ need Pro ($9/mo) or Pro+ ($20/mo): vibe-coded.ai/pricing. After upgrading, restart vibe dev. To stay on Free, remove migrations/ or list it in .vibeignore.');
    return;
  }
  let files = [];
  try {
    const nested = names.filter(name => name.includes(sep)).map(name => `migrations/${name}`);
    if (nested.length) throw new Error(`Put migration files directly in migrations/, named like migrations/0001_create_items.sql, not in a folder inside it: ${nested.join(', ').replace(/\p{Cc}/gu, '?')}.`);
    if (names.length) files = checkMigrationList(names.map(name => ({
      name, sql: readFileSync(join(migrationsDir, name), 'utf8'),
    })));
  } catch (err) {
    throw new Error(`${err.message} If another tool uses migrations/, list it in .vibeignore.`);
  }
  const db = await mf.getD1Database('VIBE_D1');
  if (!files.length) {
    // With no files, only a database that ran some has anything to check.
    const record = await db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${MIGRATIONS_TABLE}' COLLATE NOCASE`).first();
    if (!record) return;
  }
  // Local rows are not charged, so the runner's bookings do nothing.
  const host = { db, async requireWrite() {}, debitSchemaRead() {}, bookBatch() {}, bookFailure() {} };
  for (;;) {
    const { applied, remaining, problem } = await runMigrations({ env: 'local', plan: PLAN }, files, Date.now(), host);
    for (const name of applied) console.log(`Ran migrations/${name}`);
    if (problem) {
      let message = problem.message.replace('push again', 'save it').replace('Push again', 'Save it');
      if (problem.kind === 'refused' && (message.includes('has already run') || message.startsWith('This database already has tables'))) {
        message += ' Or clear all local data (SQL, key-value and files) and start over: vibe dev --reset';
      }
      throw new Error(message);
    }
    if (!remaining) return;
  }
}

// ── Static file fallback (serves the user's frontend) ─────────────────────────
const MIME = {
  '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.webp': 'image/webp', '.woff2': 'font/woff2',
};

function refuseWorkerSource(pathname, res, workerSources) {
  if (!workerSources) return false;
  const normalized = normalizeManifestPath(pathname);
  const source = workerSources.get(normalized);
  if (normalized !== null && !source) return false;
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(source && !isRootStaticFileExcluded(source)
    ? `Not found: ${source} is bundled into the worker, so the platform does not serve it at its own path. If your page also loads it, make a separate copy for the page.`
    : 'Not found');
  return true;
}

function sendFile(target, res, workerSources) {
  // An index fallback or a filesystem alias can select a different file than the URL names.
  if (workerSources) {
    const file = relative('.', realpathSync.native(target));
    if (refuseWorkerSource(encodeURIComponent(file), res, workerSources)) return;
  }
  const buf = readFileSync(target);
  res.writeHead(200, { 'Content-Type': MIME[extname(target)] || 'application/octet-stream' });
  res.end(buf);
}

// Mirror src/services/r2-files.ts: stored files are inert on the vibe's origin.
async function serveR2File(req, pathname, res, mf, manifest) {
  const refuse = (status, error, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify({ success: false, error }));
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    refuse(405, 'Method not allowed', { Allow: 'GET, HEAD' });
    return;
  }
  const key = pathname.slice('/files/'.length);
  let fullKey;
  try {
    if (!key || !/^[1-9]\d*$/.test(manifest.vibeId)) throw new Error('Invalid key');
    fullKey = safeR2Key(vibeR2Prefix(manifest.vibeId, 'preview'), key);
    if (!fullKey) throw new Error('Invalid key');
  } catch {
    refuse(404, 'File not found');
    return;
  }
  // Free has no file storage, so every key is missing there.
  const bucket = PLAN === 'free' ? null : await mf.getR2Bucket('VIBE_R2');
  const object = !bucket ? null : req.method === 'HEAD' ? await bucket.head(fullKey) : await bucket.get(fullKey);
  if (!object) {
    refuse(404, 'File not found');
    return;
  }
  const contentType = object.httpMetadata?.contentType || getContentType(pathname);
  const headers = {
    'Content-Type': contentType,
    'Content-Security-Policy': 'sandbox',
    'Content-Length': String(object.size),
    'ETag': object.httpEtag,
    'Cache-Control': 'no-store',
  };
  if (object.httpMetadata?.contentEncoding) headers['Content-Encoding'] = object.httpMetadata.contentEncoding;
  if (!isInlineMediaType(contentType)) {
    Object.assign(headers, { 'Content-Disposition': 'attachment' }, downloadOnlyHeaders(contentType, pathname));
  }
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : Buffer.from(await object.arrayBuffer()));
}

// Serve an exact static file if one exists for this path. Returns true if served.
// `/` resolves to index.html so a static frontend is authoritative for the root,
// matching production (platform serves the frontend; the worker serves /api).
function tryStaticFile(pathname, res, isIgnored, workerSources) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  if (!extname(rel)) return false;
  const filePath = resolve('.' + rel);
  // Prevent traversal outside the project dir.
  if (!filePath.startsWith(resolve('.') + '/') || isIgnored(filePath) || !existsSync(filePath) || !statSync(filePath).isFile()) return false;
  sendFile(filePath, res, workerSources);
  return true;
}

// SPA fallback to index.html. Returns true if served.
function serveIndexFallback(res, isIgnored, workerSources) {
  const indexHtml = resolve('index.html');
  if (isIgnored(indexHtml) || !existsSync(indexHtml)) return false;
  sendFile(indexHtml, res, workerSources);
  return true;
}

/** True when another process already listens on `port` over IPv6 (::1). */
export function ipv6PortTaken(port) {
  return new Promise((resolve) => {
    const probe = createNetServer();
    probe.once('error', (err) => resolve(err.code === 'EADDRINUSE'));
    probe.once('listening', () => probe.close(() => resolve(false)));
    probe.listen(port, '::1');
  });
}

/**
 * True when the project's UI needs a Vite build: a vite.config.* file, or an
 * index.html that loads a .ts/.tsx/.vue/.jsx module. vibe dev serves files
 * as-is, so such a UI renders blank here — the banner says so.
 */
export function needsViteBuild(dir) {
  if (['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'].some((ext) => existsSync(join(dir, `vite.config.${ext}`)))) return true;
  const indexPath = join(dir, 'index.html');
  if (!existsSync(indexPath)) return false;
  return /<script[^>]+src=["'][^"']+\.(tsx?|vue|jsx)["']/i.test(readFileSync(indexPath, 'utf8'));
}

// Dev serves files as-is. Only a build command and a real dist/ indicate
// that production serves build output instead of the project folder.
function usesDist(isIgnored) {
  if (!lstatSync('dist', { throwIfNoEntry: false })?.isDirectory()) return false;
  return ['vibe.json', 'package.json'].some(file => {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile() || isIgnored(file)) return false;
    let config;
    try { config = JSON.parse(readFileSync(file, 'utf8')); } catch { return false; }
    return file === 'vibe.json'
      ? typeof config?.build === 'string' && config.build.length > 0
      : !!config?.scripts?.build;
  });
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const manifest = loadManifest();
  manifest.generation = opts.generation;
  manifest.as = opts.as;
  manifest.role = opts.role;
  // Local props dispatch cannot infer entitlement from an unavailable plan.
  if (opts.seed && PLAN === 'free') {
    console.error('Error: no local SQL database to seed: your plan is Free, and a Free vibe has no SQL storage once deployed. SQL requires Pro ($9/mo) or Pro+ ($20/mo): vibe-coded.ai/pricing. Tell your agent: "use key-value storage".');
    process.exit(1);
  }
  const isIgnored = createVibeIgnore(process.cwd());
  const devDir = resolve('.vibe-coded', 'dev');

  if (opts.reset) {
    rmSync(devDir, { recursive: true, force: true });
    console.log('Local dev state wiped (.vibe-coded/dev).');
  }
  mkdirSync(devDir, { recursive: true });

  const workerFile = findWorkerFile();
  if (!workerFile) {
    const nestedWorker = findNestedWorkerFile();
    if (nestedWorker) {
      console.error(`Error: found ${nestedWorker}; move the worker to the project root as ./worker.ts or ./worker.js. Production only builds a root worker.`);
      process.exit(1);
    }
    console.error('Error: no worker.ts/worker.js found. `vibe dev` needs a fullstack vibe.');
    process.exit(1);
  }

  if (PLAN === 'unknown') throw new Error(`vibe dev could not read your plan, which sets the storage it runs. ${PLAN_ERROR} Then retry vibe dev`);

  const { Miniflare, convertV4MiniflareOptions, chokidar } = await loadDeps();
  // Miniflare 5 takes these options through its converter for the v4 shape.
  // Every store persists under devDir, in the kv, d1, r2 and do folders
  // Miniflare 3 wrote, so local data carries over, and the request.cf data
  // Miniflare fetches is cached there too, never in the project's files.
  const miniflareOptions = (secrets) => ({ ...convertV4MiniflareOptions(buildMfOptions(devDir, manifest, secrets, opts.port, PLAN, opts.generation)),
    resourcePersistencePath: devDir, cf: join(devDir, 'cf.json') });

  stageRuntime(devDir, opts.generation, manifest);
  let extraction = extractToolsWithWarnings(readFileSync(workerFile, 'utf8'));
  let tools = extraction.tools;
  printToolWarnings(extraction.warnings);
  console.log(`Bundling ${workerFile}…`);
  let bundledSources = await bundleWorker(workerFile, join(devDir, 'worker.js'));
  const missingFetch = await checkFetchHandler(workerFile, join(devDir, 'worker.js'));
  if (missingFetch) {
    console.error(`Error: ${missingFetch}`);
    process.exit(1);
  }

  const secrets = loadDevVars();
  const mf = new Miniflare(miniflareOptions(secrets));
  try {
    await runLocalMigrations(mf);
  } catch (err) {
    if (opts.seed) {
      await mf.dispose();
      throw err;
    }
    console.error(`${RELOAD_BLOCKED} ${err.message}`);
  }

  // Forward a request to the worker via Miniflare.
  const dispatch = async (method, url, headers, body, internal) => {
    return mf.dispatchFetch(url, {
      method, headers: withDispatchHeaders(headers, manifest, internal),
      body: body && body.length ? body : undefined,
    });
  };

  if (opts.seed) {
    const sql = readFileSync(resolve(opts.seed), 'utf8');
    const db = await mf.getD1Database('VIBE_D1');
    const statements = splitSqlStatements(sql);
    for (const stmt of statements) await db.prepare(stmt).run();
    console.log(`Seeded local SQL database from ${opts.seed} (${statements.length} statement${statements.length === 1 ? '' : 's'}).`);
    await mf.dispose();
    return;
  }

  // Single local origin: /files → local R2, /api + /mcp → worker, then frontend.
  const server = createServer(async (req, res) => {
    try {
      // Keep leading double slashes in the path so URL doesn't read a segment as a host.
      const url = new URL(req.url.startsWith('/') ? '.' + req.url : req.url, `http://localhost:${opts.port}`);
      if (url.pathname.startsWith(DEV_PLATFORM_PREFIX + '/')) {
        res.writeHead(501, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(DEV_PLATFORM_REFUSAL));
        return;
      }
      // Cloudflare answers /cdn-cgi/ paths before a vibe's worker sees them.
      // Miniflare serves its own local routes there (R2 public and S3 access,
      // image transforms, triggers), which no deployed vibe offers.
      if (url.pathname === '/cdn-cgi' || url.pathname.startsWith('/cdn-cgi/')) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      if (url.pathname === '/files' || url.pathname.startsWith('/files/')) {
        await serveR2File(req, url.pathname, res, mf, manifest);
        return;
      }
      let path;
      try { path = decodeURIComponent(url.pathname); } catch { path = null; }
      // As in production (src/services/mcp-proxy.ts), a path under /mcp/ is
      // not an MCP endpoint and never reaches the worker or the SPA fallback.
      if ((path ?? url.pathname).startsWith('/mcp/') && path !== '/mcp/') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: MCP_SUBPATH_MESSAGE } }));
        return;
      }
      if (path === null) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const isApiPath = url.pathname === '/api' || url.pathname.startsWith('/api/');
      const workerSources = isApiPath || usesDist(isIgnored) ? null : bundledSources;
      if (refuseWorkerSource(url.pathname, res, workerSources)) return;
      if (path === '/mcp' || path === '/mcp/') {
        const body = (await readBody(req)) || Buffer.from('');
        const rpc = await handleMcp(body, tools, async (name, args) => {
          const r = await dispatch('POST', `http://127.0.0.1:${opts.port}/api/${name}`,
            { 'content-type': 'application/json' }, Buffer.from(JSON.stringify(args)), { 'x-mcp-call': 'true' });
          return { ok: r.ok, result: await r.json() };
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(rpc));
        return;
      }
      if (path.startsWith('/api/')) {
        const body = await readBody(req);
        const wr = await dispatch(req.method, `http://127.0.0.1:${opts.port}${req.url}`, req.headers, body);
        await relayWorkerResponse(wr, res);
        return;
      }
      // Non-API: exact static file → worker (vibes that render routes) → SPA fallback.
      // Root source, config and note files are a plain 404, never the worker
      // or the fallback, as in production (manifest-service.ts).
      if (isIgnored(resolve('.' + path)) || isRootStaticFileExcluded(url.pathname) || isRootStaticFileExcluded(path)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }
      // A bundled index is absent from both the root lookup and the SPA fallback.
      const bundledIndex = workerSources?.has('index.html');
      if ((path !== '/' || !bundledIndex) && tryStaticFile(path, res, isIgnored, workerSources)) return;
      const body = await readBody(req);
      const wr = await dispatch(req.method, `http://127.0.0.1:${opts.port}${req.url}`, req.headers, body);
      if (wr.status !== 404 || bundledIndex) {
        await relayWorkerResponse(wr, res);
        return;
      }
      if (serveIndexFallback(res, isIgnored, workerSources)) return;
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: String(err && err.message || err) }));
    }
  });

  const nextPort = opts.port < 65535 ? opts.port + 1 : opts.port - 1;
  const portInUseMessage = `Port ${opts.port} is in use — run: vibe dev --port ${nextPort} (or stop the other process).`;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
    console.error(portInUseMessage);
    await mf.dispose();
    process.exit(1);
  }
  // The server listens on IPv4 only, and "localhost" often resolves to ::1
  // first. When another program holds this port on IPv6, requests to localhost
  // would reach it, so the start is refused.
  if (await ipv6PortTaken(opts.port)) {
    console.error(portInUseMessage);
    await mf.dispose();
    server.close();
    process.exit(1);
  }
  printBanner(manifest, opts.port, tools);

  // Hot-reload: run new migration files, rebundle worker + reload Miniflare on change.
  // Persisted D1/KV/R2 survive because they live on disk under .vibe-coded/dev/. Watch only the
  // worker source and migrations/, which may be created later — not the whole project — to avoid
  // rebundling on frontend edits.
  const watcher = chokidar.watch([workerFile, migrationsDir], {
    ignoreInitial: true,
    ignored: (file, stats) => stats?.isFile() === true && (file === workerFile ? isIgnored(file) : !isMigration(file)),
  });
  let reloading = false, pending = false;
  const reload = async () => {
    if (reloading) { pending = true; return; } // coalesce edits during a rebuild
    reloading = true;
    try {
      try {
        await runLocalMigrations(mf);
      } catch (err) {
        console.error(`${RELOAD_BLOCKED} ${err.message}`);
        return;
      }
      const nextWorkerSources = await bundleWorker(workerFile, join(devDir, 'worker.js'));
      const missing = await checkFetchHandler(workerFile, join(devDir, 'worker.js'));
      if (missing) throw new Error(missing);
      extraction = extractToolsWithWarnings(readFileSync(workerFile, 'utf8'));
      tools = extraction.tools;
      printToolWarnings(extraction.warnings);
      await mf.setOptions(miniflareOptions(loadDevVars()));
      bundledSources = nextWorkerSources;
      console.log(`↻ reloaded (${new Date().toLocaleTimeString()})`);
    } catch (err) {
      console.error(`✗ reload failed: ${err && err.message || err}`);
    } finally {
      reloading = false;
      if (pending) { pending = false; reload(); } // pick up edits made mid-rebuild
    }
  };
  watcher.on('change', reload);
  watcher.on('add', reload);
  watcher.on('unlink', reload);
  // chokidar stops watching a folder that is removed; adding it again waits for its return.
  watcher.on('unlinkDir', (dir) => { if (dir === migrationsDir) watcher.add(dir); });

  const shutdown = async () => {
    console.log('\nShutting down…');
    await watcher.close();
    await mf.dispose();
    server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const PLAN_LINES = {
  free: ['Free — as deployed, env.VIBE_D1 and file writes on env.VIBE_R2 throw the plan error (code ENTITLEMENT_EXCEEDED).',
    'SQL and files need Pro ($9/mo) or Pro+ ($20/mo): vibe-coded.ai/pricing'],
  byov: ['Pro — SQL, key-value and files, as deployed.'],
  pro: ['Pro+ — SQL, key-value and files, as deployed.'],
};

function printBanner(manifest, port, tools) {
  console.log('');
  console.log(`  vibe dev — ${manifest.userSlug}/${manifest.vibeSlug} (${manifest.storage === 'd1' ? 'sql' : manifest.storage === 'kv' ? 'key-value' : manifest.storage})`);
  if (manifest.unregistered) console.log(`  Not on vibe-coded.ai yet. To preview it there: vibe init ${manifest.vibeSlug}`);
  console.log(`  Local:   http://127.0.0.1:${port}`);
  console.log(`  API:     http://127.0.0.1:${port}/api/<function>`);
  console.log(`  MCP:     http://127.0.0.1:${port}/mcp  (${tools.length} tool${tools.length === 1 ? '' : 's'})`);
  console.log(`  Caller:  ${manifest.as === 'anonymous' ? 'no one signed in' : manifest.as ? `${manifest.as}, a made-up person with ${manifest.role ? `the role ${manifest.role}` : 'no role'}${manifest.role === 'viewer' ? ', read-only' : ''}` : 'a made-up owner'} (VIBE_CALLER; --as <name> [--role admin|writer|viewer] or --as anonymous changes it)`);
  console.log(`  Runtime: current`);
  console.log(`  State:   .vibe-coded/dev/  (${PLAN === 'free' ? 'key-value' : 'SQL, key-value and files'}, persisted)`);
  const planLines = PLAN_LINES[PLAN];
  planLines.forEach((line, i) => console.log(`  ${i ? '        ' : 'Plan:   '} ${line}`));
  console.log(`  Watching worker${existsSync(migrationsDir) ? ' and migrations/' : ''} for changes — Ctrl-C to stop.`);
  if (needsViteBuild(process.cwd())) {
    console.log('');
    console.log('  UI:      not built. vibe dev does not build Vite apps,');
    console.log('           so the page at Local may be blank. Test the UI with `npx vite`');
    console.log('           (proxy /api and /mcp to this port) or with `vibe preview`.');
  }
  console.log('');
}

// Run only when invoked directly (not when imported by tests).
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(process.env.VIBE_DEBUG ? (err && err.stack || err) : `Error: ${err && err.message || err}`);
    process.exit(1);
  });
}
