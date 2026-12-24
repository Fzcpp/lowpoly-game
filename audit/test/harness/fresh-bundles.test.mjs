import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
  FRESH_BUNDLES_VERSION,
  DEFAULT_MARKERS,
  sha256Buffer,
  digestFile,
  verifyFreshBundles,
} from '../../tools/harness/fresh-bundles.mjs';

const CLI_PATH = fileURLToPath(new URL('../../tools/harness/fresh-bundles.mjs', import.meta.url));

function writeFileEnsured(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function makeFixture(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-fresh-bundles-'));
  const typoraDir = path.join(root, 'typora');
  const gameSiteDir = path.join(root, 'site', 'typora', 'fake-game');
  const wasmBytes = Buffer.from(options.wasmText || 'FAKE-WASM-BYTES-v1');
  const sourceWasm = path.join(typoraDir, 'layout-kernel', 'dist', 'layout_kernel.wasm');
  const siteWasm = path.join(root, 'site', 'typora', 'layout_kernel.wasm');
  writeFileEnsured(sourceWasm, wasmBytes);
  writeFileEnsured(siteWasm, options.siteWasmBytes || wasmBytes);

  const runtimeText = options.runtimeText ?? '// runtime bundle\nexport function startTypora(){ return "ok"; }\n';
  const compatText = options.compatText ?? '// compat bundle\nexport function createBrowserPlatform(){}\nconst TREE_MUTATION_SUSPEND = 0;\n';
  const bootText = options.bootText ?? 'import { startTypora } from "./typora-runtime.js";\nawait startTypora({ compatBundle: "./typora-compat.js" });\n';
  const indexText = options.indexText ?? '<!doctype html><script type="module" src="./typora-boot.js"></script>\n';
  writeFileEnsured(path.join(gameSiteDir, 'typora-runtime.js'), runtimeText);
  writeFileEnsured(path.join(gameSiteDir, 'typora-compat.js'), compatText);
  writeFileEnsured(path.join(gameSiteDir, 'typora-boot.js'), bootText);
  writeFileEnsured(path.join(gameSiteDir, 'index.html'), indexText);

  const expectedSha = sha256Buffer(wasmBytes);
  const baseline = {
    commit: 'c8b2f0486828f30492b4a9345bcd1f486a4a868e',
    wasm: { sha256: expectedSha, bytes: wasmBytes.length },
  };
  const baselinePath = path.join(root, 'typora-baseline.json');
  writeFileEnsured(baselinePath, JSON.stringify(baseline, null, 2));

  return {
    root,
    typoraDir,
    gameSiteDir,
    sourceWasm,
    siteWasm,
    expectedSha,
    wasmBytes,
    baseline,
    baselinePath,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function failureCodes(result) {
  return result.failures.map((f) => f.code);
}

test('digestFile / verifyFreshBundles 正常夹具：sha256、wasm 源/站点一致、boot 引用与标记全通过', () => {
  const fx = makeFixture();
  try {
    assert.equal(FRESH_BUNDLES_VERSION, 1);
    assert.ok(DEFAULT_MARKERS.length >= 5);
    const runtimeDigest = digestFile(path.join(fx.gameSiteDir, 'typora-runtime.js'));
    assert.equal(runtimeDigest.exists, true);
    assert.match(runtimeDigest.sha256, /^[0-9a-f]{64}$/);
    assert.equal(digestFile(path.join(fx.gameSiteDir, 'missing.js')).exists, false);

    const result = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baselinePath: fx.baselinePath,
    });
    assert.equal(result.ok, true, JSON.stringify(result.failures, null, 2));
    assert.equal(result.failures.length, 0);
    assert.equal(result.expectedWasmSha256, fx.expectedSha);
    assert.equal(result.sourceWasm.sha256, fx.expectedSha);
    assert.equal(result.siteWasm.sha256, fx.expectedSha);
    assert.equal(result.siteWasm.source, 'sibling');
    assert.equal(result.digests['typora-runtime.js'].sha256, runtimeDigest.sha256);
    assert.equal(result.digests['typora-compat.js'].sha256.length, 64);
    assert.equal(result.digests['typora/layout-kernel/dist/layout_kernel.wasm'].sha256, fx.expectedSha);
    assert.equal(result.digests['site/layout_kernel.wasm'].sha256, fx.expectedSha);
    assert.equal(result.markers.length, DEFAULT_MARKERS.length);
    assert.ok(result.markers.every((m) => m.ok));

    // 基线对象直传等价于 baselinePath
    const withBaseline = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
    });
    assert.equal(withBaseline.ok, true);
    // 基线/worktree 只读：内容未被改写
    assert.equal(fs.readFileSync(path.join(fx.gameSiteDir, 'typora-runtime.js'), 'utf8').includes('startTypora'), true);
  } finally {
    fx.cleanup();
  }
});

test('verifyFreshBundles：缺失 runtime/compat/boot/index 与空文件明确失败（含 marker 缺文件）', () => {
  const fx = makeFixture();
  try {
    fs.rmSync(path.join(fx.gameSiteDir, 'typora-compat.js'));
    fs.writeFileSync(path.join(fx.gameSiteDir, 'typora-runtime.js'), '', 'utf8');
    fs.rmSync(path.join(fx.gameSiteDir, 'index.html'));
    const result = verifyFreshBundles({ typoraDir: fx.typoraDir, gameSiteDir: fx.gameSiteDir, baseline: fx.baseline });
    assert.equal(result.ok, false);
    const codes = failureCodes(result);
    assert.ok(codes.some((c) => c.startsWith('SITE_FILE_MISSING:typora-compat.js')));
    assert.ok(codes.some((c) => c.startsWith('SITE_FILE_EMPTY:typora-runtime.js')));
    assert.ok(codes.some((c) => c.startsWith('SITE_FILE_MISSING:index.html')));
    assert.ok(codes.some((c) => c.includes('MARKER_FILE_MISSING:typora-compat.js')));
  } finally {
    fx.cleanup();
  }
});

test('verifyFreshBundles：标记字符串缺失或 boot 未引用 compatBundle 时必须失败', () => {
  const fx = makeFixture({
    compatText: '// compat bundle\nexport function createBrowserPlatform(){}\n', // 缺 TREE_MUTATION_SUSPEND
    bootText: 'import { startTypora } from "./typora-runtime.js";\nawait startTypora({ compatBase: "../compat/src" });\n', // 缺 compatBundle 与 ./typora-compat.js
  });
  try {
    const result = verifyFreshBundles({ typoraDir: fx.typoraDir, gameSiteDir: fx.gameSiteDir, baselinePath: fx.baselinePath });
    assert.equal(result.ok, false);
    const codes = failureCodes(result);
    assert.ok(codes.some((c) => c.includes('typora-compat.js') && c.includes('TREE_MUTATION_SUSPEND')));
    assert.ok(codes.some((c) => c.includes('typora-boot.js') && c.includes('./typora-compat.js')));
    assert.ok(codes.some((c) => c.includes('typora-boot.js') && c.includes('compatBundle')));
  } finally {
    fx.cleanup();
  }
});

test('verifyFreshBundles：站点 wasm / 源 wasm 与基线 sha256、字节数不一致均判失败', () => {
  const fx = makeFixture();
  try {
    // 篡改站点 wasm 副本（同时改变字节数）
    fs.writeFileSync(fx.siteWasm, Buffer.from('TAMPERED-SITE-WASM-LONGER'));
    const siteTampered = verifyFreshBundles({ typoraDir: fx.typoraDir, gameSiteDir: fx.gameSiteDir, baseline: fx.baseline });
    assert.equal(siteTampered.ok, false);
    const siteCodes = failureCodes(siteTampered);
    assert.ok(siteCodes.includes('WASM_SITE_SOURCE_MISMATCH'));
    assert.ok(siteCodes.includes('WASM_SITE_HASH_MISMATCH'));
    assert.ok(siteCodes.includes('WASM_SITE_BYTES_MISMATCH'));

    // 篡改源 wasm（基线不匹配）
    const fx2 = makeFixture();
    try {
      fs.writeFileSync(fx2.sourceWasm, Buffer.from('TAMPERED-SOURCE-WASM'));
      const sourceTampered = verifyFreshBundles({ typoraDir: fx2.typoraDir, gameSiteDir: fx2.gameSiteDir, baseline: fx2.baseline });
      assert.equal(sourceTampered.ok, false);
      const codes = failureCodes(sourceTampered);
      assert.ok(codes.includes('WASM_SOURCE_HASH_MISMATCH'));
      assert.ok(codes.includes('WASM_SITE_SOURCE_MISMATCH'));
    } finally {
      fx2.cleanup();
    }

    // 基线缺失 expected wasm sha → fail，不静默跳过
    const noBaseline = verifyFreshBundles({ typoraDir: fx.typoraDir, gameSiteDir: fx.gameSiteDir, baseline: { wasm: {} } });
    assert.equal(noBaseline.ok, false);
    assert.ok(failureCodes(noBaseline).includes('WASM_BASELINE_UNSPECIFIED'));

    const unreadable = verifyFreshBundles({ typoraDir: fx.typoraDir, gameSiteDir: fx.gameSiteDir, baselinePath: path.join(fx.root, 'nope.json') });
    assert.equal(unreadable.ok, false);
    assert.ok(failureCodes(unreadable).includes('BASELINE_UNREADABLE'));
  } finally {
    fx.cleanup();
  }
});

test('verifyFreshBundles：expectedHashes、自定义 markers（含 notContains）与缺失站点 wasm 定位失败', () => {
  const fx = makeFixture();
  try {
    const runtimeSha = digestFile(path.join(fx.gameSiteDir, 'typora-runtime.js')).sha256;
    const compatSha = digestFile(path.join(fx.gameSiteDir, 'typora-compat.js')).sha256;
    const okHashes = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
      expectedHashes: {
        'typora-runtime.js': runtimeSha,
        'typora-compat.js': compatSha,
        'layout_kernel.wasm': fx.expectedSha,
      },
    });
    assert.equal(okHashes.ok, true, JSON.stringify(okHashes.failures));
    assert.ok(okHashes.checks.some((c) => c.id === 'EXPECTED_HASH_MATCH:typora-runtime.js' && c.ok));

    const badHashes = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
      expectedHashes: { 'typora-runtime.js': '0'.repeat(64), 'not-there.js': '1'.repeat(64) },
    });
    assert.equal(badHashes.ok, false);
    assert.ok(failureCodes(badHashes).some((c) => c.startsWith('EXPECTED_HASH_MISMATCH:typora-runtime.js')));
    assert.ok(failureCodes(badHashes).some((c) => c.startsWith('EXPECTED_HASH_FILE_MISSING:not-there.js')));

    // 自定义 markers：数组形式 + notContains
    const customOk = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
      markers: [
        { file: 'typora-runtime.js', text: 'startTypora', kind: 'contains' },
        { file: 'typora-boot.js', text: '../compat/src', kind: 'notContains' },
      ],
    });
    assert.equal(customOk.ok, true);
    const customBad = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
      markers: { 'typora-boot.js': ['../typora-runtime.js'] },
    });
    assert.equal(customBad.ok, false);
    assert.ok(failureCodes(customBad).some((c) => c.includes('MARKER_CONTAINS:typora-boot.js')));

    // markers:null 关闭默认标记检查
    const noMarkers = verifyFreshBundles({
      typoraDir: fx.typoraDir,
      gameSiteDir: fx.gameSiteDir,
      baseline: fx.baseline,
      markers: null,
      runtimeText: 'x',
    });
    assert.equal(noMarkers.markers.length, 0);
    assert.ok(noMarkers.warnings.some((w) => w.includes('marker')));

    // 缺站点 wasm 定位
    fs.rmSync(fx.siteWasm);
    const missingWasm = verifyFreshBundles({ typoraDir: fx.typoraDir, gameSiteDir: fx.gameSiteDir, baseline: fx.baseline });
    assert.equal(missingWasm.ok, false);
    assert.ok(failureCodes(missingWasm).includes('WASM_SITE_MISSING'));
  } finally {
    fx.cleanup();
  }
});

test('CLI --typora --game-site --out：只读核验写报告到临时目录；拒绝把 --out 写进被检目录', () => {
  const fx = makeFixture();
  try {
    const outFile = path.join(fx.root, 'out', 'fresh-report.json');
    const beforeRuntime = fs.readFileSync(path.join(fx.gameSiteDir, 'typora-runtime.js'), 'utf8');
    const res = spawnSync(process.execPath, [
      CLI_PATH,
      '--typora', fx.typoraDir,
      '--game-site', fx.gameSiteDir,
      '--baseline', fx.baselinePath,
      '--out', outFile,
    ], { encoding: 'utf8' });
    assert.equal(res.status, 0, `stdout=${res.stdout} stderr=${res.stderr}`);
    assert.equal(fs.existsSync(outFile), true);
    const report = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(report.ok, true);
    assert.equal(report.typoraDir, path.resolve(fx.typoraDir));
    assert.equal(report.gameSiteDir, path.resolve(fx.gameSiteDir));
    assert.equal(report.sourceWasm.sha256, fx.expectedSha);
    assert.equal(fs.readFileSync(path.join(fx.gameSiteDir, 'typora-runtime.js'), 'utf8'), beforeRuntime);

    // 失败时退出码 1，仍写报告
    fs.writeFileSync(fx.siteWasm, Buffer.from('BROKEN'));
    const outFail = path.join(fx.root, 'out', 'fresh-fail.json');
    const resFail = spawnSync(process.execPath, [
      CLI_PATH,
      '--typora', fx.typoraDir,
      '--game-site', fx.gameSiteDir,
      '--baseline', fx.baselinePath,
      '--out', outFail,
    ], { encoding: 'utf8' });
    assert.equal(resFail.status, 1);
    const failReport = JSON.parse(fs.readFileSync(outFail, 'utf8'));
    assert.equal(failReport.ok, false);
    assert.ok(failReport.failures.length > 0);

    // 拒绝写进 typora/game-site 目录内部
    const insideOut = path.join(fx.typoraDir, 'report.json');
    const resInside = spawnSync(process.execPath, [
      CLI_PATH,
      '--typora', fx.typoraDir,
      '--game-site', fx.gameSiteDir,
      '--baseline', fx.baselinePath,
      '--out', insideOut,
    ], { encoding: 'utf8' });
    assert.equal(resInside.status, 2);
    assert.equal(fs.existsSync(insideOut), false);

    // 缺参数退出码 2
    const resMissing = spawnSync(process.execPath, [CLI_PATH, '--typora', fx.typoraDir], { encoding: 'utf8' });
    assert.equal(resMissing.status, 2);
  } finally {
    fx.cleanup();
  }
});
