// `vibe status` names the production build the same way its recent-builds
// list does: publish records its own production build row that
// promotes a preview build, and the production pointer holds the preview id.
// Runs the real CLI with a stub curl that answers by URL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const VIBE_BIN = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'vibe');

function runStatus(responses, args = ['status']) {
  const root = mkdtempSync(join(tmpdir(), 'vibe-status-'));
  try {
    const home = join(root, 'home');
    const bin = join(root, 'bin');
    const work = join(root, 'work');
    const stubs = join(root, 'stubs');
    mkdirSync(join(home, '.vibe-coded'), { recursive: true });
    mkdirSync(bin);
    mkdirSync(work);
    mkdirSync(stubs);
    writeFileSync(join(home, '.vibe-coded', 'credentials.json'), JSON.stringify({
      token: 'cli-login-token',
      userSlug: 'alice',
      apiUrl: 'https://api.vibe-coded.ai',
      expiresAt: '2099-01-01T00:00:00Z',
    }));
    writeFileSync(join(work, '.vibe-coded.json'), JSON.stringify({ vibeSlug: 'notes' }));
    // Each response is keyed by a substring of the request URL; first match wins.
    responses.forEach(([match, body], i) => {
      writeFileSync(join(stubs, `${i}.match`), match);
      writeFileSync(join(stubs, `${i}.body`), JSON.stringify(body));
    });
    writeFileSync(join(bin, 'curl'), [
      '#!/usr/bin/env bash',
      'cat >/dev/null',
      'url=""',
      'for a in "$@"; do case "$a" in https://*) url="$a";; esac; done',
      `for m in "${stubs}"/*.match; do`,
      '  if [[ "$url" == *"$(cat "$m")"* ]]; then printf "%s\\n200" "$(cat "${m%.match}.body")"; exit 0; fi',
      'done',
      'printf "%s\\n404" \'{"success":false,"error":"not stubbed"}\'',
    ].join('\n'), { mode: 0o755 });
    return spawnSync('bash', [VIBE_BIN, ...args], {
      cwd: work,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, VIBE_NO_UPDATE_CHECK: '1' },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const VIBE = { success: true, vibe: { title: 'Notes', visibility: 'private', previewBuildId: 1916, productionBuildId: 1914 } };
const PREVIEW_HASH = '3fa91c0b2d44'.padEnd(64, 'a');
const PRODUCTION_HASH = '91c0aa17e5b2'.padEnd(64, 'b');
const RECENT = {
  success: true,
  builds: [
    { id: 1917, status: 'succeeded', environment: 'production', previewBuildId: 1914, artifactsKept: true, sourceHash: 'h1914', createdAt: '2026-10-01T10:03:00Z' },
    { id: 1916, status: 'succeeded', environment: 'preview', sourceHash: 'h1916', createdAt: '2026-10-01T10:02:00Z' },
    { id: 1914, status: 'succeeded', environment: 'preview', sourceHash: 'h1914', createdAt: '2026-10-01T10:00:00Z' },
    { id: 1913, status: 'succeeded', environment: 'production', previewBuildId: 1912, artifactsKept: false, createdAt: '2026-09-01T10:00:00Z' },
    { id: 1911, status: 'succeeded', environment: 'production', previewBuildId: 1910, artifactsKept: null, createdAt: '2026-08-01T10:00:00Z' },
  ],
};

test('vibe status names the production build row and the preview build it promoted', () => {
  const sourceComparison = {
    preview: { buildId: 1916, sourceHash: PREVIEW_HASH },
    production: { buildId: 1914, sourceHash: PRODUCTION_HASH },
    current: '7be20d4a9c01'.padEnd(64, 'c'), state: 'different',
  };
  const result = runStatus([
    ['/builds?limit=5', RECENT],
    ['/api/v1/vibes/alice/notes', { success: true, vibe: { ...VIBE.vibe, sourceComparison } }],
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Production: build 1917 \(promoted from preview build 1914\)/);
  assert.match(result.stdout, /Preview:    build 1916/);
  const lines = result.stdout.split('\n');
  assert.ok(lines.includes('  Preview build 1916 and production build 1914 have different source hashes (3fa91c0b2d44 and 91c0aa17e5b2).'));
  assert.ok(lines.includes('  Your latest upload (hash 7be20d4a9c01) is not built into the preview yet; vibe preview builds this folder.'));
  assert.ok(lines.includes('  1917 succeeded production 2026-10-01T10:03:00Z (deployed preview build 1914; manifest stored)'));
  assert.ok(lines.includes('  1913 succeeded production 2026-09-01T10:00:00Z (deployed preview build 1912; manifest no longer stored)'));
  assert.ok(lines.includes('  1911 succeeded production 2026-08-01T10:00:00Z (deployed preview build 1910)'));
  assert.ok(lines.includes('  1916 succeeded preview 2026-10-01T10:02:00Z'));
});

test('vibe status does not pair a production row built from different source', () => {
  const sourceComparison = {
    preview: { buildId: 1916, sourceHash: null },
    production: { buildId: 1914, sourceHash: PRODUCTION_HASH },
    current: PREVIEW_HASH, state: 'unknown',
  };
  const builds = [
    { id: 1918, status: 'failed', environment: 'production', previewBuildId: 1914, sourceHash: 'h1914', createdAt: '2026-10-01T10:04:00Z' },
    { ...RECENT.builds[0], previewBuildId: null, artifactsKept: null },
    { id: '1919\u001b[2J', status: 'succeeded', environment: 'production', previewBuildId: 1914, createdAt: '2026-10-01T10:05:00Z' },
    { id: 1915, status: 'succeeded', environment: 'production', previewBuildId: 1900, sourceHash: 'h1900', createdAt: '2026-10-01T10:01:00Z' },
  ];
  const result = runStatus([
    ['/builds/1914', { success: true, build: { id: 1914, environment: 'preview', status: 'succeeded', sourceHash: 'h1914' } }],
    ['environment=production', { success: true, builds }],
    ['/builds?limit=5', { success: true, builds }],
    ['/api/v1/vibes/alice/notes', { success: true, vibe: { ...VIBE.vibe, previewBuildId: '1916\u001b[2J', sourceComparison } }],
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /\u001b\[2J/);
  assert.match(result.stdout, /Production: preview build 1914\n/);
  assert.ok(result.stdout.includes('Preview and production source could not be compared: a build did not record the source it read.'));
  assert.doesNotMatch(result.stdout, /Your latest upload|1918 failed production .*deployed/);
  assert.ok(result.stdout.includes('  1917 succeeded production 2026-10-01T10:03:00Z (preview build not recorded)'));
});

test('vibe status keeps the plain label when the pointer is itself a production build', () => {
  const result = runStatus([
    ['/builds?limit=5', { success: true, builds: [
      { id: 1800, status: 'succeeded', environment: 'production', sourceHash: 'h', createdAt: '2026-01-01T00:00:00Z' },
    ] }],
    ['/api/v1/vibes/alice/notes', { success: true, vibe: { productionBuildId: 1800 } }],
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Production: build 1800\n/);
  assert.doesNotMatch(result.stdout, /Preview and production|different source hashes|Your latest upload/);
});

test('vibe status compares equal hashes across build ids and omits the comparison before publish', () => {
  for (const published of [true, false]) {
    const productionBuildId = published ? 1914 : null;
    const sourceComparison = {
      preview: { buildId: 1916, sourceHash: PREVIEW_HASH },
      production: { buildId: productionBuildId, sourceHash: published ? PREVIEW_HASH : null },
      current: published ? 'empty' : PREVIEW_HASH, state: published ? 'same' : 'not-published',
    };
    const result = runStatus([
      ['/builds?limit=5', published ? RECENT : { success: true, builds: [RECENT.builds[1]] }],
      ['/api/v1/vibes/alice/notes', { success: true, vibe: { ...VIBE.vibe, productionBuildId, sourceComparison } }],
    ]);
    assert.equal(result.status, 0, result.stderr);
    if (published) assert.ok(result.stdout.includes('Preview and production were built from the same source.'));
    else assert.doesNotMatch(result.stdout, /Preview and production|different source hashes/);
    assert.doesNotMatch(result.stdout, /Your latest upload/);
  }
});

// `vibe status --plan` names the plan on line 1 and adds the upgrade path,
// so an agent can answer "how do I upgrade" from the CLI.
for (const [plan, name, upgrade] of [
  ['free', 'Free', /^Upgrade: Pro or Pro\+ at https:\/\/vibe-coded\.ai\/billing$/m],
  ['byov', 'Pro', /^Upgrade: Pro\+ at https:\/\/vibe-coded\.ai\/billing$/m],
  ['pro', 'Pro+', /^Pro\+ is the highest plan\. Billing: https:\/\/vibe-coded\.ai\/billing$/m],
]) {
  test(`vibe status --plan on ${plan} prints the plan name, then where to upgrade`, () => {
    const result = runStatus([['/api/v1/vibes', { success: true, plan, vibes: [] }]], ['status', '--plan']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.split('\n')[0], `Plan: ${name}`);
    assert.match(result.stdout, upgrade);
    assert.match(result.stdout, /^Plans and limits: https:\/\/vibe-coded\.ai\/pricing$/m);
  });
}
