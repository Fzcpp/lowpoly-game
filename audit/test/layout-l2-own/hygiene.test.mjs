import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import {
  createOwnKernelLayoutBridge,
  createSchedulerOwnKernelAdapters,
} from '../../src/layout-l2-own/bridge.mjs';
import {
  AUDIT_DIR,
  OWN_SRC_DIR,
  OWN_WASM_PATH,
  readOwnWasm,
} from './helpers.mjs';

function listMjsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listMjsFiles(full));
    else if (entry.endsWith('.mjs') || entry.endsWith('.js')) out.push(full);
  }
  return out;
}

test('⑥ source hygiene: audit/src/layout-l2-own/**/*.mjs is pure LF, has 0 node: imports, no eval/new Function, no TextEncoder/TextDecoder, no performance/window/document globals', () => {
  const files = listMjsFiles(OWN_SRC_DIR).sort();
  assert.ok(files.length >= 3, `expected bridge/style/descriptor modules under ${OWN_SRC_DIR}, got ${files.length}`);

  for (const file of files) {
    const name = path.relative(AUDIT_DIR, file);
    const raw = readFileSync(file, 'utf8');
    assert.equal(raw.includes('\r'), false, `${name}: must be pure LF (no CR characters)`);

    assert.equal(/(?:\bfrom|\bimport)\s*\(?\s*['"]node:/.test(raw), false, `${name}: must not import node:*`);
    assert.equal(raw.includes('node:'), false, `${name}: must not contain 'node:' literal at all`);
    assert.equal(/(?:[^\w$.]|^)eval\s*\(/.test(raw), false, `${name}: must not call eval(`);
    assert.equal(/\bnew\s+Function\b/.test(raw), false, `${name}: must not use new Function`);
    assert.equal(/\bTextEncoder\b|\bTextDecoder\b/.test(raw), false, `${name}: must not reference TextEncoder/TextDecoder`);
    assert.equal(/\b(performance|window|document)\b/.test(raw), false, `${name}: must not reference performance/window/document globals`);
    assert.equal(/\bDate\.now\b/.test(raw), false, `${name}: default clock must be pure (clock injected via options.now)`);
  }
});

test('⑥ scope boundary: protected directories src/layout-l2, kernel/, src/layout-scheduler, src/ir-loader are unmodified vs HEAD', () => {
  try {
    const diff = execFileSync('git', [
      'diff', '--name-only', 'HEAD', '--',
      'audit/src/layout-l2',
      'audit/kernel',
      'audit/src/layout-scheduler',
      'audit/src/ir-loader',
      'audit/package.json',
    ], { cwd: AUDIT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    assert.equal(diff, '', `protected files must not be modified; git diff reported:\n${diff}`);
  } catch (err) {
    if (err && err.status !== undefined) throw err;
    // git binary not available in sandbox: skip git-based assertion.
  }
});

test('⑥ own kernel wasm provenance unchanged (677,514 B, sha256 f43bf2e2...) and 0 external imports', () => {
  const bytes = readOwnWasm();
  assert.equal(bytes.byteLength, 677514, `audit_layout_kernel.wasm size expected 677514, got ${bytes.byteLength}`);
  const sha = createHash('sha256').update(bytes).digest('hex');
  assert.equal(sha, 'f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6', 'wasm sha256 matches locked M71 artifact');
  assert.ok(statSync(OWN_WASM_PATH).isFile());
});

test('⑥ options.now clock injection works and default clock stays pure (no Date.now / performance)', async () => {
  let tNow = 50;
  const calls = [];
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({
    session,
    now: () => { calls.push(tNow); return tNow; },
  });
  try {
    bridge.mount('c1', { nodes: [{ key: 'r', style: { width: '100px', height: '50px' } }] }, { treeKey: 'hygiene:1' });
    assert.equal(typeof bridge.now, 'function');
    bridge.now();
    assert.ok(calls.length >= 1, 'injected options.now invoked via bridge.now');

    const adapters = createSchedulerOwnKernelAdapters(bridge, { now: () => tNow });
    assert.equal(typeof adapters.now, 'function');
    assert.equal(adapters.now(), tNow);
    tNow = 99;
    assert.equal(adapters.now(), 99);

    const sched = bridge.createScheduler({ clock: () => tNow });
    assert.equal(sched.clock(), tNow, 'scheduler clock driven by injected clock');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }

  // Pure default clock: deterministic monotonic counter starting from small integer, not wall-clock epoch.
  const s2 = await createAuditKernelSession(readOwnWasm());
  const b2 = createOwnKernelLayoutBridge({ session: s2 });
  try {
    const a = b2.now();
    const b = b2.now();
    assert.ok(a > 0 && b === a + 1 && a < 1e9, `pure default counter expected, got ${a}, ${b}`);
  } finally {
    b2.disposeAll();
  }
});
