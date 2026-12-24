import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import {
  isPathInsideRoot,
  resolveRequestPath,
  startStaticServer,
} from '../../tools/text-pixel-gate/static-server.mjs';
import {
  parseArgs,
  assertNoFontBinariesInReportDir,
  buildBundleTarBuffer,
} from '../../tools/text-pixel-gate/run-text-pixel-gate.mjs';
import { renderMarkdownReport } from '../../tools/text-pixel-gate/report-markdown.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('resolveRequestPath blocks directory traversal, backslash, nul, malformed encoding and outside-root', () => {
  const root = path.resolve('/virtual/root');
  const mounts = {
    '/': path.join(root, 'public'),
    '/src/': path.join(root, 'src'),
  };

  const ok = resolveRequestPath(mounts, '/src/ir/slots.mjs?v=1');
  assert.equal(ok.ok, true);
  assert.equal(ok.filePath, path.join(root, 'src', 'ir', 'slots.mjs'));

  const index = resolveRequestPath(mounts, '/');
  assert.equal(index.ok, true);
  assert.equal(index.filePath, path.join(root, 'public', 'index.html'));

  const attacks = [
    '/../../etc/passwd',
    '/src/../../etc/passwd',
    '/%2e%2e/%2e%2e/etc/passwd',
    '/src/%2e%2e%2f%2e%2e%2fsecret',
    '/src/..\\..\\windows\\win.ini',
    '/src/%5c..%5csecret',
    '/src/%00.mjs',
    '/src/%E0%A4%A',
  ];
  for (const url of attacks) {
    const r = resolveRequestPath(mounts, url);
    assert.equal(r.ok, false, `expected ${url} to be rejected`);
    assert.ok(r.status === 400 || r.status === 403 || r.status === 404, `unexpected status ${r.status} for ${url}`);
  }
  assert.equal(isPathInsideRoot(root, path.join(root, 'a', 'b')), true);
  assert.equal(isPathInsideRoot(root, path.resolve(root, '..', 'outside')), false);
});

test('startStaticServer serves only mapped roots and never leaks traversal files over HTTP', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-http-test-'));
  const pubDir = path.join(tmp, 'public');
  fs.mkdirSync(pubDir, { recursive: true });
  fs.writeFileSync(path.join(pubDir, 'index.html'), '<h1>ok</h1>');
  const secretPath = path.join(tmp, 'secret.txt');
  fs.writeFileSync(secretPath, 'TOP-SECRET');

  const srv = await startStaticServer({ '/': pubDir }, {
    virtualFiles: new Map([['/__fonts__/virtual.otf', { body: Buffer.from([1, 2, 3]), contentType: 'font/otf' }]]),
  });
  try {
    const fetchText = (urlPath) => new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: new URL(srv.origin).port, path: urlPath }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), type: res.headers['content-type'] }));
      });
      req.on('error', reject);
    });

    const home = await fetchText('/');
    assert.equal(home.status, 200);
    assert.equal(home.body, '<h1>ok</h1>');

    const font = await fetchText('/__fonts__/virtual.otf');
    assert.equal(font.status, 200);
    assert.equal(font.type, 'font/otf');

    for (const bad of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt']) {
      const r = await fetchText(bad);
      assert.notEqual(r.status, 200);
      assert.ok(!r.body.includes('TOP-SECRET'));
    }
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('report generator renders all real numbers from result JSON and refuses font binaries', () => {
  const mk = (pass, ink, inkMass, paint, blob) => ({
    pass, ink, inkPass: ink <= 0.5, inkMass, inkMassPass: inkMass <= 0.15,
    paint, paintPass: paint <= 0.005, blob, blobPass: blob <= 16,
    maxBoxDeltaPx: 0, textRectsCount: 2, evaluatedInkMassBands: 2, reasons: pass ? [] : ['ink-mass'],
  });
  const fakeResult = {
    environmentLabel: '测试环境标签',
    startedAt: '2026-12-25T00:00:00.000Z',
    finishedAt: '2026-12-25T00:01:00.000Z',
    runtime: { chromiumVersion: '140.0.7339.0', versions: { playwright: '1.55.0', pixelmatch: '5.3.0', pngjs: '6.0.0' }, nodeVersion: 'v22.14.0' },
    fonts: [{ fontKey: 'noto-bold', sourceSystemFile: '/sys/Noto.ttc', sourceTtcFaceIndex: 2, sourceTtcFaceFamily: 'Noto Sans CJK SC', fontWeight: 700, bytesInMemoryOnly: 1234567, license: 'SIL OFL 1.1', cmapCoverageOk: true }],
    thresholds: { paintMax: 0.005, blobMax: 16, inkMax: 0.5, inkMassMax: 0.15, boxTolerancePx: 0.5 },
    perDpr: {
      dpr1: {
        l1MeasureTextBurst: burstStub(0, 0),
        scenarios: {
          'timer-l1-step': {
            comparisons: {
              l1UpdatedVsChromeUpdated: {
                summary: { ...mk(false, 0.12, 0.18321, 0.002, 5), centroidWorst: 0.4, inkMassWorstAt: ' @t', },
                raw: { inkSamples: [{ dx: 0.12, dy: 0.01, worst: 0.12 }], shiftWorstAt: ' @t', },
              },
            },
          },
        },
      },
      dpr2: {
        l1MeasureTextBurst: burstStub(0, 0),
        scenarios: {
          'timer-l1-step': {
            comparisons: {
              l1UpdatedVsChromeUpdated: {
                summary: { ...mk(true, 0.08, 0.042, 0.001, 4), centroidWorst: 0.2, inkMassWorstAt: ' @t' },
                raw: { inkSamples: [{ dx: 0.08, dy: 0, worst: 0.08 }], shiftWorstAt: ' @t' },
              },
            },
          },
        },
      },
    },
    negativeControls: {
      dpr1: negStub(), dpr2: negStub(),
    },
    summary: {
      allVsChromeTextGatesPassBothDpr: false,
      rows: [
        {
          id: 'timer-l1-step',
          byDpr: {
            dpr1: {
              l1UpdatedVsChromeUpdated: mk(false, 0.12, 0.18321, 0.002, 5),
              initialL1VsChromeInitial: mk(true, 0.1, 0.05, 0.001, 2),
              coldTargetVsChromeUpdated: mk(true, 0.11, 0.06, 0.001, 2),
              irVsOldUpdateVsColdTarget: { deltaGt4Pixels: 0, maxDelta: 0, diffAnyPixels: 0, pass: true },
            },
            dpr2: {
              l1UpdatedVsChromeUpdated: mk(true, 0.08, 0.042, 0.001, 4),
              initialL1VsChromeInitial: mk(true, 0.1, 0.05, 0.001, 2),
              coldTargetVsChromeUpdated: mk(true, 0.11, 0.06, 0.001, 2),
              irVsOldUpdateVsColdTarget: { deltaGt4Pixels: 0, maxDelta: 1, diffAnyPixels: 4, pass: true },
            },
          },
        },
      ],
    },
  };

  const md = renderMarkdownReport(fakeResult);
  assert.ok(md.includes('0.18321'), 'exact unrounded inkMass must appear in report');
  assert.ok(md.includes('未达标 FAIL'), 'failing gate must be explicitly marked as failed');
  assert.ok(!md.includes('\r'), 'markdown output must be pure LF');
  assert.ok(md.includes('SIL OFL 1.1'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-font-guard-'));
  try {
    assert.equal(assertNoFontBinariesInReportDir(tmp), true);
    fs.writeFileSync(path.join(tmp, 'leak.ttf'), Buffer.from([0, 1, 2]));
    assert.throws(() => assertNoFontBinariesInReportDir(tmp), /forbidden font binary/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bundle builder includes required runtime modules and tools without node_modules or fonts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm90-bundle-test-'));
  try {
    const auditDir = path.resolve(__dirname, '..', '..');
    const { tarPath, files } = buildBundleTarBuffer(auditDir, tmp);
    assert.ok(fs.existsSync(tarPath));
    assert.ok(files.includes('tools/text-pixel-gate'));
    assert.ok(files.includes('src/font-shaper-rs'));
    assert.ok(!files.some((f) => f.endsWith('.ttf') || f.endsWith('.ttc') || f.endsWith('.otf')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('parseArgs defaults never enable local browser on default invocation', () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.local, false);
  assert.equal(defaults.host, 'audit-tencent');
  const local = parseArgs(['--local', '--report-dir', '/tmp/x']);
  assert.equal(local.local, true);
  assert.equal(local.reportDir, path.resolve('/tmp/x'));
});

function burstStub(m, f) {
  return {
    l1ProtoMeasureDelta: m,
    l1ProtoFillDelta: f,
    glDrawCallsTotal: 600,
    glDrawCallsPerStep: { min: 1, max: 1, mean: 1 },
    glTexSubImage2DDuringBurst: 0,
    vboUploadBufferSubDataCalls: 2400,
    vboBytesUploadedPerStepMean: 1024,
    jsMsPerStepWithRenderSubmit: { p50: 0.2, p95: 0.4 },
    negativeControls: { nativeMeasureTextOnce: { delta: 1 }, nonFixedWidthMeasureLoop: { calls: 560 } },
    l1MeasureTextZeroPass: m === 0 && f === 0,
  };
}

function negStub() {
  return {
    shift2px: { summary: { ink: 1.98, inkMass: 0.3, paint: 0.004, blob: 20, pass: false }, passGateAfterInjection: false, rejected: true, inkExceeds05: true },
    wrongChar: { summary: { ink: 0.9, inkMass: 0.22, paint: 0.003, blob: 14, pass: false }, passGateAfterInjection: false, rejected: true },
    m57EmptyTextRectsBlindnessProof: { samplesWithEmptyTable: 0, inkWithEmptyRuntimeStyleTable: 0, samplesWithRealTable: 2, inkWithRealGoldenTextRects: 1.98 },
    nodeDirectCrossCheck: { shift2pxInk: 1.98, shift2pxInkPass: false, shift2pxSamplesCount: 2, wrongCharInkMassWorst: 0.22, wrongCharInkMassPass: false },
    teethVerified: true,
  };
}
