import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  parseArgs,
  runLocalMockSelfCheck,
  buildRemoteRunCommand,
  CHROMIUM_ARGS,
  HELP_TEXT,
  runEvaluatorNegativeTests,
} from '../../tools/gl-gate/run-gl-gate-verify.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const REPORT_DIR = path.join(AUDIT_DIR, 'reports', 'gl-gate');
const REPORT_JSON_PATH = path.join(REPORT_DIR, 'gl-gate-verify.json');
const REPORT_MD_PATH = path.join(REPORT_DIR, 'GL-GATE-VERIFY-REPORT.md');

test('CLI argument parsing enforces strict options and never defaults to local browser execution', () => {
  const d = parseArgs([]);
  assert.equal(d.localMock, false);
  assert.equal(d.host, 'audit-tencent');
  assert.equal(d.keepRemote, false);
  assert.equal(d.help, false);
  assert.equal(d.inProcess, false);

  const m = parseArgs(['--local-mock', '--json']);
  assert.equal(m.localMock, true);
  assert.equal(m.json, true);

  assert.throws(() => parseArgs(['--host', 'bad host; rm -rf /']), /Invalid --host/);
  assert.throws(() => parseArgs(['--unknown-flag']), /Unknown argument/);

  assert.ok(HELP_TEXT.includes('--local-mock'));
  assert.ok(HELP_TEXT.includes('audit-tencent'));
  assert.deepEqual(Array.from(CHROMIUM_ARGS), ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader']);
});

test('buildRemoteRunCommand locks Chromium inside audit-with-browser-lock with 900s lock timeout and strict env', () => {
  const cmd = buildRemoteRunCommand('/tmp/m101-gl-gate-Ab12Cd');
  assert.ok(cmd.includes('set -euo pipefail'));
  assert.ok(cmd.includes('export AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900'));
  assert.ok(cmd.includes('export PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright'));
  assert.ok(cmd.includes('audit-with-browser-lock timeout --kill-after=15s 360s /usr/local/bin/node'));
  assert.ok(cmd.includes('--in-process'));
  assert.throws(() => buildRemoteRunCommand('/tmp/evil; rm -rf ~'), /Unsafe remoteDir/);
  assert.throws(() => buildRemoteRunCommand('/home/ubuntu/audit-work/x'), /Unsafe remoteDir/);
});

test('runLocalMockSelfCheck passes in pure Node without browser or ssh', () => {
  const res = runLocalMockSelfCheck();
  assert.equal(res.mode, 'local-mock');
  assert.equal(res.browserStarted, false);
  assert.equal(res.windowValid, false);
  assert.equal(res.pass, true, JSON.stringify(res.sections, null, 2));
  for (const [name, section] of Object.entries(res.sections)) {
    assert.equal(section.pass, true, `section ${name} must pass`);
  }

  // Also verify CLI --local-mock --json via node child process (pure Node, no browser).
  const r = spawnSync(process.execPath, [path.join(AUDIT_DIR, 'tools/gl-gate/run-gl-gate-verify.mjs'), '--local-mock', '--json'], {
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(r.status, 0, `CLI exited ${r.status}: ${r.stderr}`);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.pass, true);
  assert.equal(parsed.browserStarted, false);
});

test('evaluator negative self-tests reject required failure modes', () => {
  const res = runEvaluatorNegativeTests();
  assert.equal(res.pass, true);
  const requiredNames = [
    'missing-windowValid',
    'uiPassDepth-not-zero',
    'over-threshold-41-vs-battleNoBackdrop-40',
  ];
  for (const name of requiredNames) {
    const c = res.negativeCases.find((x) => x.name === name);
    assert.ok(c, `missing case ${name}`);
    assert.equal(c.pass, true, JSON.stringify(c));
  }
});

test('committed remote Chromium verification report JSON/MD/PNG exist and are internally consistent', () => {
  assert.equal(fs.existsSync(REPORT_JSON_PATH), true, 'gl-gate-verify.json must exist on disk');
  assert.equal(fs.existsSync(REPORT_MD_PATH), true, 'GL-GATE-VERIFY-REPORT.md must exist on disk');

  const rawText = fs.readFileSync(REPORT_JSON_PATH, 'utf8').replace(/\r\n?/g, '\n');
  assert.equal(rawText.includes('-----BEGIN'), false, 'report must not contain private keys');
  const j = JSON.parse(rawText);

  // Execution origin: real remote Chromium via ssh + audit-with-browser-lock, never local browser.
  assert.equal(j.pass, true);
  assert.equal(j.windowValid, false, 'verification window must honestly declare windowValid=false');
  assert.equal(j.chromeLockHeld, false);
  assert.equal(j.remoteBrowserFlockHeld, true);
  assert.equal(j.formalWindow, false);
  assert.equal(j.formalM1GlGateRunOnRealGames, false);
  assert.equal(j.executionMode, 'remote-real-chromium-via-ssh-and-audit-with-browser-lock');

  // Remote cleanup evidence: temp dir removed and verified absent, no leftover procs.
  assert.equal(j.remoteCleanup.attempted, true);
  assert.equal(j.remoteCleanup.removed, true);
  assert.equal(j.remoteCleanup.verifiedAbsent, true);
  assert.equal(j.remoteCleanup.leftoverProcessesForTempDir, 0);
  assert.match(j.remoteWorkDir, /^\/tmp\/m101-gl-gate-[A-Za-z0-9]+$/);

  // Environment and SwiftShader args recorded
  const env = j.environment;
  assert.match(env.browserVersion, /^140\./);
  assert.deepEqual(env.chromiumLaunchArgs, ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader']);
  assert.ok(env.glInfo.renderer.includes('SwiftShader'));

  // Scenario A: exact counter numbers match mission specification.
  const A = j.scenarios.A_counterCorrectnessAndUnwrap;
  assert.equal(A.pass, true);
  const sD = A.measured.drawAttribution;
  assert.equal(sD.otherDrawCalls, 7);
  assert.equal(sD.glDrawCallsUi, 6);
  assert.equal(sD.allGlDrawCalls, 13);
  assert.equal(sD.irGlDrawCallsBatch, 3);
  assert.equal(sD.irGlDrawCallsText, 2);
  assert.equal(sD.irGlDrawCallsBackdrop, 1);
  assert.equal(sD.irGlDrawCallsSlot, 0);
  assert.equal(sD.irGlDrawCallsUi, 6);

  const sF = A.measured.fboProgramUniform;
  assert.equal(sF.fboBindCalls, 18);
  assert.equal(sF.fboSwitches, 6);
  assert.equal(sF.redundantFboBinds, 12);
  assert.equal(sF.fboSwitches + sF.redundantFboBinds, sF.fboBindCalls);
  assert.equal(sF.useProgramCalls, 6);
  assert.equal(sF.programSwitches, 4);
  assert.equal(sF.uniformCalls, 10);

  assert.equal(A.assertions.unwrapLivePass, true);
  assert.equal(A.assertions.wrapSelfCheckPass, true);
  assert.equal(A.nesting.caught, true);
  assert.equal(A.nesting.snapshot.uiPassDepth, 0);

  // Scenario B: lossless pixel / box / vertex self-check evidence
  const B = j.scenarios.B_losslessPixelBoxVertexSelfCheck;
  assert.equal(B.pass, true);
  assert.equal(B.pixelmatch.deltaGt4Pixels, 0);
  assert.ok(B.pixelmatch.maxDelta <= 2);
  assert.ok(B.boxes.maxBoxDelta <= 0.5);
  assert.equal(B.vertices.exactEqual, true);
  assert.equal(B.vertices.nonZeroValuesPresent, true);
  assert.equal(B.sceneRender.hashEqual, true);
  assert.equal(B.pageErrors.off.length, 0);
  assert.equal(B.pageErrors.on.length, 0);
  for (const pngRel of ['png/wrapper-off.png', 'png/wrapper-on.png', 'png/lossless-diff.png']) {
    const p = path.join(REPORT_DIR, pngRel);
    assert.equal(fs.existsSync(p), true, `missing ${pngRel}`);
    const st = fs.statSync(p);
    assert.ok(st.size > 1000, `${pngRel} suspiciously small (${st.size}B)`);
    const head = fs.readFileSync(p).subarray(0, 8);
    assert.deepEqual(Array.from(head), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${pngRel} is a valid PNG`);
  }

  // Scenario C: overhead coarse numbers honestly marked non-formal window
  const C = j.scenarios.C_wrapperOverheadCoarseNonFormal;
  assert.equal(C.windowValid, false);
  assert.equal(C.formalWindow, false);
  assert.equal(C.chromeLockHeld, false);
  assert.equal(C.config.framesPerRound, 60);
  assert.equal(C.config.stateCallsPerFrame, 2000);
  assert.ok(typeof C.medianDeltaMsPerFrame === 'number' && Number.isFinite(C.medianDeltaMsPerFrame));
  assert.equal(C.offPerRoundMedianMs.length, C.config.roundsPerArm);
  assert.equal(C.onPerRoundMedianMs.length, C.config.roundsPerArm);

  // Scenario D: negative cases all rejected
  const D = j.scenarios.D_evaluatorNegativeAndPositiveTests;
  assert.equal(D.pass, true);
  assert.equal(D.browserSide.allNegativesRejected, true);
  assert.deepEqual({ ...D.browserSide.thresholdsInBrowser }, {
    battleNoBackdrop: 40,
    battleTwoLiveBackdrop: 120,
    deckScrollPrebaked: 45,
    deckScrollLive: 100,
  });

  // Markdown report consistency and honest disclaimers
  const md = fs.readFileSync(REPORT_MD_PATH, 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(md.includes('windowValid=false'));
  assert.ok(md.includes('未在真游戏窗跑正式 GL 门') || md.includes('未在真游戏上跑过'));
  assert.ok(md.includes('SwiftShader'));
  assert.ok(md.includes('140.0.7339.16'));
});

// Remote SSH integration test: skipped unless AUDIT_RUN_REMOTE_GL_TESTS=1 is explicitly set.
// Default `node --test` and `npm test` remain 100% offline / pure Node (this test never runs ssh unless opted in).
test('remote Chromium verification via ssh audit-tencent (opt-in with AUDIT_RUN_REMOTE_GL_TESTS=1)', async (t) => {
  if (process.env.AUDIT_RUN_REMOTE_GL_TESTS !== '1') {
    t.skip('Set AUDIT_RUN_REMOTE_GL_TESTS=1 to run remote ssh Chromium verification on audit-tencent');
    return;
  }
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'm101-gl-gate-remote-test-'));
  try {
    const runnerPath = path.join(AUDIT_DIR, 'tools/gl-gate/run-gl-gate-verify.mjs');
    const res = spawnSync(process.execPath, [runnerPath, '--out-dir', tmpOut], {
      encoding: 'utf8',
      timeout: 900000,
    });
    assert.equal(res.status, 0, `remote verify failed: ${res.stderr}\n${res.stdout}`);
    const j = JSON.parse(fs.readFileSync(path.join(tmpOut, 'gl-gate-verify.json'), 'utf8'));
    assert.equal(j.pass, true);
    assert.equal(j.remoteCleanup.verifiedAbsent, true);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});
