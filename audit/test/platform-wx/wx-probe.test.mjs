// M288: L3 探针（wx-entry runL3Probe + tools/wx-build 生成启动器内联探针）
// 纯 Node 单测（L1-static-host-shim 口径）：只断言日志格式/报告结构/AIR1
// 读取与能力触达形态，不证明微信模拟器（L3）或真机（L4）结论。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { PROBE_LOG_PREFIX, createWxEntry } from '../../src/platform/wx/wx-entry.mjs';
import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';
import { buildWxPackage } from '../../tools/wx-build/build-wx.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';

const AIR1_LOG_RE = /^\[audit-wx-build\] air1 sections=\d+ bytes=\d+ pool=ok poolCount=\d+ name=\S+$/m;

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function makeProbeEnv(extra = {}) {
  const air1 = buildMinimalAir1BytesForTest();
  const { wx } = createWxEnv({
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    files: {
      'games/audit-smoke/package.bin': air1,
      'fonts/ui.ttf': Uint8Array.from([0, 1, 0, 0]),
      ...extra.files,
    },
  });
  const entry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
  });
  return { wx, entry, air1 };
}

test('runL3Probe logs air1 section/bytes/pool and reports structured fields', async () => {
  const { entry } = makeProbeEnv();
  await entry.loadSubpackage('audit-smoke');
  const seen = [];
  const report = entry.runL3Probe('audit-smoke', { log: (l) => seen.push(l) });
  assert.equal(report.air1.status, 'ok');
  assert.equal(report.air1.sections, 2);
  assert.ok(report.air1.bytes > 0);
  assert.equal(report.air1.pool, 'ok');
  assert.equal(report.air1.poolCount, 1);
  assert.ok(seen.some((l) => AIR1_LOG_RE.test(l)), `air1 log line missing: ${seen.join(' | ')}`);
  // wasm 无资产 → skipped（不伪造 ok）；loadFont 探针路径无种子文件 → null；
  // canvas2d 走 shim getContext('2d') + measureText → ok。
  assert.equal(report.wasm.status, 'skipped');
  assert.equal(report.loadFont.status, 'null');
  assert.equal(report.canvas2d.status, 'ok');
  assert.ok(seen.some((l) => l.includes('probe wasm skipped')));
  assert.ok(seen.some((l) => l.includes('probe loadFont family=null')));
  assert.ok(seen.some((l) => l.includes('probe canvas2d ok measure=')));
});

test('runL3Probe with seeded font reports ok family and stable log format', async () => {
  const { entry } = makeProbeEnv();
  await entry.loadSubpackage('audit-smoke');
  const seen = [];
  const report = entry.runL3Probe('audit-smoke', { log: (l) => seen.push(l), fontPath: 'fonts/ui.ttf' });
  assert.equal(report.loadFont.status, 'ok');
  assert.ok(typeof report.loadFont.family === 'string' && report.loadFont.family.length > 0);
  assert.ok(seen.some((l) => new RegExp(`^\\[audit-wx-build\\] probe loadFont family=${report.loadFont.family}$`).test(l)));
});

test('runL3Probe never throws when subpackage is not loaded or host lacks APIs', () => {
  const { entry } = makeProbeEnv();
  // 未 load：AIR1 读取应失败但探针整体不抛错，其余能力项照常触达。
  const report = entry.runL3Probe('audit-smoke', { log: () => undefined });
  assert.equal(report.air1.status, 'error');
  assert.equal(report.canvas2d.status, 'ok');

  // 空 wx 宿主：loadFont/canvas2d unavailable，AIR1 error，仍不抛错。
  // wasm 项：wx-entry 优先读全局 WXWebAssembly/WebAssembly（Node 下后者存在），
  // 本机无 wasmUrl 时诚实报 skipped 而非伪造 unavailable。
  const bare = createWxEntry({ wx: {}, subpackages: [{ name: 's', root: 'games/s' }] });
  const r2 = bare.runL3Probe('s', { log: () => undefined, wasmUrl: 'kernel.wasm', wxWebAssembly: {} });
  assert.equal(r2.wasm.status, 'unavailable');
  assert.equal(r2.loadFont.status, 'unavailable');
  assert.equal(r2.canvas2d.status, 'unavailable');
});

test('runL3Probe wasm path: invalid suffix and fake host ok/error branches', async () => {
  const { entry } = makeProbeEnv();
  await entry.loadSubpackage('audit-smoke');
  const silent = () => undefined;

  const bad = entry.runL3Probe('audit-smoke', { log: silent, wasmUrl: 'layout_kernel.wasm?v=1' });
  assert.equal(bad.wasm.status, 'invalid');

  const okHost = { instantiate: (p) => Promise.resolve({ instance: { exports: { audit_step: () => 0 } } }) };
  const ok = entry.runL3Probe('audit-smoke', { log: silent, wasmUrl: 'kernel.wasm.br', wxWebAssembly: okHost });
  assert.equal(ok.wasm.status, 'pending');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ok.wasm.status, 'ok');
  assert.deepEqual(ok.wasm.exports, ['audit_step']);
  assert.ok(ok.lines.some((l) => l.includes('probe wasm instantiate ok: kernel.wasm.br')));

  const errHost = { instantiate: () => Promise.reject(new Error('only support file type .wasm or .wasm.br')) };
  const failed = entry.runL3Probe('audit-smoke', { log: silent, wasmUrl: 'kernel.wasm', wxWebAssembly: errHost });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(failed.wasm.status, 'error');
  assert.match(failed.wasm.message, /only support file type/);
});

test('generated launcher probe logs air1/loadFont/canvas2d in a full wx host, wasm skipped without asset', () => {
  withTempDir('audit-wx-probe-launcher-', (tmp) => {
    buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/probe' });
    const outDir = path.join(tmp, 'out', 'probe');
    const src = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    const air1 = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'package.bin'));
    const logs = [];
    const files = new Map([['games/audit-smoke/package.bin', new Uint8Array(air1)]]);
    const sandbox = {
      console: { log: (m) => logs.push(String(m)), error: (m) => logs.push(`ERR ${String(m)}`) },
      module: { exports: {} },
      exports: {},
      wx: {
        loadSubpackage(opts) {
          if (opts && typeof opts.success === 'function') opts.success({});
          return undefined;
        },
        getFileSystemManager() {
          return {
            readFileSync(p) {
              if (!files.has(p)) throw new Error(`no such file ${p}`);
              return files.get(p);
            },
          };
        },
        loadFont() { return null; },
        createCanvas() {
          return { getContext: () => ({ measureText: (t) => ({ width: String(t).length * 8 }) }) };
        },
      },
    };
    vm.createContext(sandbox);
    assert.doesNotThrow(() => vm.runInContext(src, sandbox));
    const joined = logs.join('\n');
    assert.ok(logs.some((l) => l.includes('[audit-wx-build] subpackage loaded: audit-smoke')));
    assert.ok(AIR1_LOG_RE.test(joined), `launcher air1 line missing: ${joined}`);
    assert.ok(joined.includes('probe wasm skipped: no wasm asset in package'));
    assert.ok(joined.includes('probe loadFont family=null'));
    assert.ok(joined.includes('probe canvas2d ok measure=16'));
  });
});

test('generated launcher with --wasm asset probes WXWebAssembly.instantiate by package path', () => {
  withTempDir('audit-wx-probe-wasm-', (tmp) => {
    buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/probe-wasm',
      wasmUrl: 'kernel.wasm.br',
    });
    const outDir = path.join(tmp, 'out', 'probe-wasm');
    const src = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    const air1 = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'package.bin'));
    const logs = [];
    const instCalls = [];
    const sandbox = {
      console: { log: (m) => logs.push(String(m)), error: (m) => logs.push(`ERR ${String(m)}`) },
      module: { exports: {} },
      exports: {},
      wx: {
        loadSubpackage(opts) {
          if (opts && typeof opts.success === 'function') opts.success({});
          return undefined;
        },
        getFileSystemManager() {
          return {
            readFileSync(p) {
              if (p === 'games/audit-smoke/package.bin') return new Uint8Array(air1);
              throw new Error(`no such file ${p}`);
            },
          };
        },
        loadFont: () => undefined,
        createCanvas: () => ({ getContext: () => null }),
      },
      WXWebAssembly: {
        instantiate(p, imports) {
          instCalls.push([p, imports]);
          // 同步返回 instance 形态（探针同时兼容 Promise 与同步两种宿主形状，
          // 同步形态可让本单测在 vm.runInContext 后立刻断言日志行）。
          return { instance: { exports: { audit_step: () => 0 } } };
        },
      },
    };
    vm.createContext(sandbox);
    assert.doesNotThrow(() => vm.runInContext(src, sandbox));
    assert.equal(instCalls.length, 1);
    assert.equal(instCalls[0][0], 'kernel.wasm.br');
    assert.deepEqual({ ...instCalls[0][1] }, {});
    assert.ok(logs.some((l) => l.includes('probe wasm instantiate ok: kernel.wasm.br exports=audit_step')),
      `wasm ok line missing: ${logs.join(' | ')}`);
  });
});

test('build defaults: game.json omits empty workers, --appid injects verbatim, package gate PASS', () => {
  withTempDir('audit-wx-probe-defaults-', (tmp) => {
    const def = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/def' });
    assert.equal(def.gate.pass, true);
    const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'def', 'game.json'), 'utf8'));
    assert.equal('workers' in manifest, false, 'default game.json must not carry workers key');
    const project = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'def', 'project.config.json'), 'utf8'));
    assert.equal(project.appid, 'audit-wx-build', 'default appid stays the placeholder (never forged)');

    const injected = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/inj',
      appId: 'wx0000000000000000',
    });
    assert.equal(injected.gate.pass, true);
    const project2 = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'inj', 'project.config.json'), 'utf8'));
    assert.equal(project2.appid, 'wx0000000000000000');

    // 显式非空 workers 才写入；空字符串继续省略（模拟器 10009 防回归）。
    const withWorkers = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/wk',
      workers: 'workers',
    });
    const manifest3 = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'wk', 'game.json'), 'utf8'));
    assert.equal(manifest3.workers, 'workers');
  });
});
