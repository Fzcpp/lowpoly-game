import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  WX_BUILD_SCHEMA_VERSION,
  WxBuildError,
  buildMinimalAir1,
  buildWxPackage,
  parseBuildWxArgs,
  planWxBuild,
  runCli,
  slugFromAir1Path,
} from '../../tools/wx-build/build-wx.mjs';
import { openContainer } from '../../src/ir/container.mjs';
import { inspectWxPackageDir, runPackageGate } from '../../tools/wx-package-gate/package-gate.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

test('buildMinimalAir1 produces a valid AIR1 container', () => {
  const bytes = buildMinimalAir1();
  assert.ok(bytes.byteLength > 0);
  const container = openContainer(bytes);
  assert.equal(container.magic, 'AIR1');
  assert.ok(container.sections.length >= 2);
});

test('synthetic build writes main+subpackage layout and passes package gate', () => {
  withTempDir('audit-wx-build-', (tmp) => {
    const { buildInfo, gate } = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/wx',
    });
    assert.equal(buildInfo.schemaVersion, WX_BUILD_SCHEMA_VERSION);
    assert.equal(gate.pass, true, `gate must pass, failures=${JSON.stringify(gate.failures)}`);
    assert.equal(gate.exitCode, 0);

    const outDir = path.join(tmp, 'out', 'wx');
    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'game.json'), 'utf8'));
    assert.deepEqual(manifest.subpackages, [{ name: 'audit-smoke', root: 'games/audit-smoke' }]);
    const bin = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'package.bin'));
    const container = openContainer(new Uint8Array(bin.buffer, bin.byteOffset, bin.byteLength));
    assert.equal(container.magic, 'AIR1');
    assert.ok(fs.existsSync(path.join(outDir, 'games', 'audit-smoke', 'game.js')));

    // 独立复核：既有包体门对产物目录 exit 语义为 PASS（fail 门接入证据）。
    const again = runPackageGate({ dir: outDir });
    assert.equal(again.pass, true);
    assert.equal(again.actual.mainBytes > 0, true);
    assert.equal(again.actual.subpackages.length, 1);
    assert.equal(again.actual.subpackages[0].pass, true);
    const inspection = inspectWxPackageDir(outDir);
    assert.ok(inspection.stats.air1Files.length === 0, '.bin is ir-binary, not .air1 (expected: package.bin keeps .bin)');
  });
});

test('--ir build copies a real AIR1 file into its subpackage', () => {
  withTempDir('audit-wx-build-ir-', (tmp) => {
    const srcDir = path.join(tmp, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const air1Path = path.join(srcDir, 'my-game.air1');
    fs.writeFileSync(air1Path, buildMinimalAir1BytesForTest({ strings: ['hello-entry'] }));
    const { buildInfo, gate } = buildWxPackage({
      cwd: tmp,
      ir: [air1Path],
      outDir: 'out/wx2',
    });
    assert.equal(gate.pass, true);
    assert.equal(buildInfo.air1[0].gameId, 'my-game');
    const bin = fs.readFileSync(path.join(tmp, 'out', 'wx2', 'games', 'my-game', 'package.bin'));
    assert.equal(bin.byteLength, buildInfo.air1[0].bytes);
  });
});

test('invalid AIR1 input is rejected before writing', () => {
  withTempDir('audit-wx-build-bad-', (tmp) => {
    const badPath = path.join(tmp, 'bad.air1');
    fs.writeFileSync(badPath, Uint8Array.from([0x00, 0x01, 0x02, 0x03]));
    assert.throws(
      () => buildWxPackage({ cwd: tmp, ir: [badPath], outDir: 'out/bad' }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_AIR1',
    );
  });
});

test('plan rejects empty input and duplicate game ids', () => {
  assert.throws(() => planWxBuild({}), (e) => e.code === 'WX_BUILD_NO_INPUT');
  assert.throws(() => slugFromAir1Path('!!!.air1'), WxBuildError);
  withTempDir('audit-wx-build-dup-', (tmp) => {
    const a = path.join(tmp, 'same.air1');
    const b = path.join(tmp, 'same.air1');
    fs.writeFileSync(a, buildMinimalAir1BytesForTest());
    assert.throws(
      () => planWxBuild({ cwd: tmp, ir: [a, b] }),
      (e) => e.code === 'WX_BUILD_DUPLICATE_GAME_ID',
    );
  });
});

test('CLI synthetic run exits 0 and unknown option exits 2', () => {
  withTempDir('audit-wx-build-cli-', (tmp) => {
    const chunks = [];
    const streams = {
      stdout: { write: (s) => chunks.push(String(s)) },
      stderr: { write: (s) => chunks.push(String(s)) },
    };
    const code = runCli(['--synthetic', '--game', 'audit-smoke', '--out', 'out/cli'], { ...streams, cwd: tmp });
    assert.equal(code, 0);
    assert.match(chunks.join(''), /PASS/);
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'cli', 'games', 'audit-smoke', 'package.bin')));
    const bad = runCli(['--nonsense'], { ...streams, cwd: tmp });
    assert.equal(bad, 2);
  });
});

test('parseBuildWxArgs handles = forms and repeated singleton rejection', () => {
  const opts = parseBuildWxArgs(['--ir=foo.air1', '--out=out/x', '--synthetic']);
  assert.equal(opts.outDir, 'out/x');
  assert.throws(() => parseBuildWxArgs(['--out', 'a', '--out', 'b']), /only once/);
  assert.throws(() => parseBuildWxArgs(['--bogus']), /unknown option/);
});

test('package budget: oversized subpackage payload fails the gate (fail-level proof)', () => {
  withTempDir('audit-wx-build-big-', (tmp) => {
    // 合成一个 >4MiB 的合法 AIR1 不现实（节头校验）；改为直接在产物目录
    // 追加大文件后重跑既有门，证明 fail 门对本链路产物同样有牙。
    const { outDir } = (() => {
      const r = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/big' });
      return { outDir: r.outDir };
    })();
    const pad = path.join(outDir, 'games', 'audit-smoke', 'pad.bin');
    fs.writeFileSync(pad, Buffer.alloc(5 * 1024 * 1024, 0x61));
    const gate = runPackageGate({ dir: outDir });
    assert.equal(gate.pass, false, 'oversized subpackage must FAIL the existing gate');
    assert.equal(gate.exitCode, 1);
    assert.ok(gate.failures.some((f) => f.code === 'SUBPACKAGE_BUDGET_OVER_LIMIT'));
  });
});
