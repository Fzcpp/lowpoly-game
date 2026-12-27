import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseCompareArgs,
  formatCompareHelp,
  resolveCompareOutputPaths,
  assertComparePathsAllowed,
  runVisualDiffCompare,
} from '../../tools/air-visual-diff/compare.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import {
  makeOriginalTiny,
  makeAirTiny,
  makeFakeCaptureResult,
  makeFakeAirCaptureResult,
  createFakeSlot,
} from './fixtures.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

test('compare: parseCompareArgs covers mask/out flags, = forms, and rejects unknowns', () => {
  const opts = parseCompareArgs([
    '--game', 'fruit-ninja',
    '--out-dir=out/custom',
    '--tolerance', '4',
    '--tile-size', '32',
    '--top-regions', '3',
    '--mask', '1,2,3,4',
    '--mask=5,5,2,2',
    '--no-air',
    '--width', '800',
    '--dpr', '2',
  ]);
  assert.equal(opts.gameId, 'fruit-ninja');
  assert.equal(opts.outDir, 'out/custom');
  assert.equal(opts.tolerance, 4);
  assert.equal(opts.tileSize, 32);
  assert.equal(opts.topRegions, 3);
  assert.deepEqual(opts.maskRegions, ['1,2,3,4', '5,5,2,2']);
  assert.equal(opts.noAir, true);
  assert.equal(opts.width, 800);
  assert.equal(opts.dpr, 2);
  assert.throws(() => parseCompareArgs(['--bogus']), /unknown argument/);
  assert.throws(() => parseCompareArgs(['--game']), /missing value/);
  assert.ok(formatCompareHelp().includes('--mask'));
});

test('compare: resolveCompareOutputPaths defaults under out/air-visual-diff/<game>', () => {
  const paths = resolveCompareOutputPaths({ gameId: 'brick-breaker' });
  assert.ok(paths.outDir.endsWith(path.join('out', 'air-visual-diff', 'brick-breaker')));
  assert.equal(path.basename(paths.reportPath), 'report.json');
  assert.equal(path.basename(paths.htmlPath), 'report.html');
  assert.equal(path.basename(paths.originalOutPath), 'original.png');
  assert.equal(path.basename(paths.airOutPath), 'air.png');
  assert.equal(path.basename(paths.diffOutPath), 'diff.png');
  const custom = resolveCompareOutputPaths({ gameId: 'brick-breaker', outDir: 'C:/tmp/out/custom' });
  assert.equal(custom.reportPath, path.resolve('C:/tmp/out/custom/report.json'));
});

test('compare: assertComparePathsAllowed refuses reports/, non-out and input aliasing', () => {
  assert.throws(
    () => assertComparePathsAllowed({ gameId: 'brick-breaker', outDir: 'C:/x/reports/diff' }),
    /reports/,
  );
  assert.throws(
    () => assertComparePathsAllowed({ gameId: 'brick-breaker', outDir: 'C:/x/somewhere' }),
    /outside an out\/|\/out\//,
  );
  const inputPath = 'C:/x/out/original.png';
  assert.throws(
    () => assertComparePathsAllowed({
      gameId: 'brick-breaker',
      outDir: 'C:/x/out/diff',
      originalPath: inputPath,
      airPath: 'C:/x/out/air.png',
      originalOutPath: inputPath,
    }),
    /refusing to overwrite/,
  );
});

test('compare: offline mode diffs existing PNGs and writes report.json/report.html/diff.png', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const outDir = path.join(tmpDir, 'out', 'diff');

    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      originalPath,
      airPath,
      outDir,
      tileSize: 4,
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.report.pass, true);
    assert.equal(result.report.summary.diffPixels, 1);
    assert.equal(result.report.summary.identical, false);
    assert.equal(fs.existsSync(result.outPaths.reportPath), true);
    assert.equal(fs.existsSync(result.outPaths.htmlPath), true);
    assert.equal(fs.existsSync(result.outPaths.diffOutPath), true);
    const written = JSON.parse(fs.readFileSync(result.outPaths.reportPath, 'utf8'));
    assert.equal(written.schema, 'air-visual-diff/1');
    assert.equal(written.summary.diffPixels, 1);
    const html = fs.readFileSync(result.outPaths.htmlPath, 'utf8');
    assert.ok(html.includes('air-visual-diff/1') || html.includes('Top diff regions'));
    // Offline inputs are read-only: never overwritten by outputs.
    assert.equal(fs.readFileSync(originalPath).equals(encodePng(makeOriginalTiny())), true);
  });
});

test('compare: offline mode with only one input is a usage refusal (nothing written)', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const only = path.join(tmpDir, 'out', 'only.png');
    fs.mkdirSync(path.dirname(only), { recursive: true });
    fs.writeFileSync(only, encodePng(makeOriginalTiny()));
    const outDir = path.join(tmpDir, 'out', 'diff');
    await assert.rejects(
      () => runVisualDiffCompare({ gameId: 'brick-breaker', originalPath: only, outDir }),
      /must be given together/,
    );
    assert.equal(fs.existsSync(path.join(outDir, 'report.json')), false);
  });
});

test('compare: capture mode uses injected capture fakes and writes all artifacts', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    let originalOpts = null;
    let airOpts = null;
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      tileSize: 4,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async (opts) => {
        originalOpts = opts;
        return makeFakeCaptureResult();
      },
      captureAirFn: async (opts) => {
        airOpts = opts;
        return makeFakeAirCaptureResult();
      },
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.report.summary.diffPixels, 1);
    assert.equal(originalOpts.gameId, 'brick-breaker');
    assert.equal(airOpts.gameId, 'brick-breaker');
    for (const p of [result.outPaths.originalOutPath, result.outPaths.airOutPath, result.outPaths.diffOutPath, result.outPaths.reportPath, result.outPaths.htmlPath]) {
      assert.equal(fs.existsSync(p), true, p);
    }
    // JSON + HTML identical-content determinism: second run byte-identical report.
    const firstReport = fs.readFileSync(result.outPaths.reportPath, 'utf8');
    const second = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      tileSize: 4,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => makeFakeCaptureResult(),
      captureAirFn: async () => makeFakeAirCaptureResult(),
    });
    assert.equal(second.exitCode, 0);
    assert.equal(fs.readFileSync(result.outPaths.reportPath, 'utf8'), firstReport);
  });
});

test('compare: --no-air capture smoke diffs the original against itself', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      noAir: true,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => makeFakeCaptureResult(),
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.summary.diffPixels, 0);
    assert.equal(result.report.summary.identical, true);
    assert.equal(result.report.capture.original.mode, 'capture-original-only');
  });
});

test('compare: capture failure fails closed (exit 1) but still writes the report', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'diff');
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      ignoreBrowserLocks: true,
    }, {
      captureOriginalFn: async () => ({ ...makeFakeCaptureResult(), ok: false, screenshotBytes: null, error: 'chrome missing' }),
      captureAirFn: async () => makeFakeAirCaptureResult(),
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    assert.ok(result.report.reasons.some((r) => r.includes('original capture failed')));
    assert.ok(fs.existsSync(result.outPaths.reportPath));
    const written = JSON.parse(fs.readFileSync(result.outPaths.reportPath, 'utf8'));
    assert.equal(written.pass, false);
  });
});

test('compare: reports/ output is refused before any capture runs (exit-2 class)', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    let captureCalled = false;
    await assert.rejects(
      () => runVisualDiffCompare({
        gameId: 'brick-breaker',
        outDir: path.join(tmpDir, 'reports', 'diff'),
      }, {
        captureOriginalFn: async () => { captureCalled = true; return makeFakeCaptureResult(); },
      }),
      /reports/,
    );
    assert.equal(captureCalled, false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'reports', 'diff', 'report.json')), false);
  });
});

test('compare: mask regions flow through to the diff and HTML', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const outDir = path.join(tmpDir, 'out', 'diff');
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      originalPath,
      airPath,
      outDir,
      tileSize: 4,
      maskRegions: ['5,5,1,1'],
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.summary.diffPixels, 0);
    assert.equal(result.report.summary.maskedDiffPixels, 1);
    // Pixels do differ under the mask, so the run is not pixel-identical even
    // though the counted diff is zero.
    assert.equal(result.report.summary.identical, false);
    const html = fs.readFileSync(result.outPaths.htmlPath, 'utf8');
    assert.ok(html.includes('maskedDiffPixels'));
  });
});

test('compare: size-mismatched offline inputs fail closed into the report', async () => {
  await withTempDir('air-visual-diff-compare-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    // 4x4 air image vs 8x8 original -> RangeError captured as a diff failure.
    const small = { width: 4, height: 4, data: new Uint8ClampedArray(4 * 4 * 4).fill(0) };
    fs.writeFileSync(airPath, encodePng(small));
    const outDir = path.join(tmpDir, 'out', 'diff');
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      originalPath,
      airPath,
      outDir,
    });
    assert.equal(result.exitCode, 1);
    assert.ok(result.report.reasons.some((r) => r.includes('visual diff failed')));
    assert.ok(fs.existsSync(result.outPaths.reportPath));
  });
});
