import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  checkWxSources,
  parseCheckWxSourcesArgs,
  scanSourceDetailed,
  scanSourceText,
} from '../../tools/wx-ir-audit/check-wx-sources.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'wx-ir-audit', 'check-wx-sources.mjs');

const E = 'ev' + 'al';
const FN = 'Func' + 'tion';
const TD = 'Text' + 'Decoder';
const TE = 'Text' + 'Encoder';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-ir-m220-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

function runCliProcess(args, cwd) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
  });
  if (res.error) throw res.error;
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function rulesOf(src, fileName = 'case.mjs') {
  return scanSourceText(src, fileName).map((v) => v.rule);
}

function brokenFragment(code) {
  return `const s = 'unclosed\n${code}\n`;
}

test('indirect references and computed global accesses are flagged in AST mode (M220)', () => {
  const positives = [
    [`(0, ${E})(userCode);`, 'no-eval'],
    [`const e = ${E}; e(userCode);`, 'no-eval'],
    [`const F = ${FN}; new F('x');`, 'no-new-function'],
    [`${FN}.call(null, 'x');`, 'no-new-function'],
    [`window["${E}"](x);`, 'no-eval'],
    [`new globalThis["${TD}"]();`, 'no-text-decoder'],
    [`const { ${E}: run } = window; run(x);`, 'no-eval'],
    [`({ ${E}: run } = window);`, 'no-eval'],
    [`const { ${TE}: enc } = globalThis;`, 'no-text-encoder'],
    [`const { compileStreaming } = WebAssembly;`, 'no-wasm-streaming'],
    [`WebAssembly["compileStreaming"](fetch(u));`, 'no-wasm-streaming'],
    [`const { inflate } = zlib;`, 'no-runtime-inflate'],
    [`zlib["inflate"](buf);`, 'no-runtime-inflate'],
  ];
  for (const [src, rule] of positives) {
    const hits = rulesOf(src).filter((r) => r === rule);
    assert.equal(hits.length, 1, `${src} must flag ${rule} exactly once in AST mode, got ${JSON.stringify(rulesOf(src))}`);
  }

  assert.deepEqual(scanSourceText(`(0, ${E})(userCode);`, 'c.mjs')[0], {
    file: 'c.mjs',
    line: 1,
    col: 5,
    rule: 'no-eval',
    severity: 'error',
    snippet: `(0, ${E})(userCode);`,
  });
  const computedCol = `window["${E}"](x);`.indexOf('"') + 1;
  assert.equal(scanSourceText(`window["${E}"](x);`, 'c.mjs')[0].col, computedCol);

  const negatives = [
    `obj["${E}"](x);`,
    `const holder = { ${E}: 1, ${TD}: 2, ${FN}: 3 };`,
    `class C { ${E}() {} ${FN}() {} }`,
    'typeof WebAssembly.instantiateStreaming === "function";',
    'function compileStreaming(x) { return x; }',
    'const t = cond ? 1 : 2;',
  ];
  for (const src of negatives) {
    assert.deepEqual(rulesOf(src), [], `${src} must stay clean in AST mode`);
  }
});

test('tokenizer fallback matches AST mode for indirect references, computed members, and clean cases (M220)', () => {
  const positives = [
    [`(0, ${E})(userCode);`, 'no-eval'],
    [`const e = ${E}; e(userCode);`, 'no-eval'],
    [`const t = ${E}?.(userCode);`, 'no-eval'],
    [`const F = ${FN}; new F('x');`, 'no-new-function'],
    [`${FN}.call(null, 'x');`, 'no-new-function'],
    [`window["${E}"](x);`, 'no-eval'],
    [`new globalThis["${TD}"]();`, 'no-text-decoder'],
    [`WebAssembly["compileStreaming"](fetch(u));`, 'no-wasm-streaming'],
    ['WebAssembly.compileStreaming(fetch(u));', 'no-wasm-streaming'],
    [`zlib["inflate"](buf);`, 'no-runtime-inflate'],
  ];
  for (const [code, rule] of positives) {
    const detailed = scanSourceDetailed(brokenFragment(code), 'broken.js');
    assert.equal(detailed.meta.parseFallback, true, `${code} must exercise tokenizer fallback`);
    const hits = detailed.violations.filter((v) => v.rule === rule);
    assert.equal(hits.length, 1, `${code} must flag ${rule} exactly once in fallback, got ${JSON.stringify(detailed.violations)}`);
  }

  const dedupeCases = [
    [`new window.${FN}('x');`, 'no-new-function'],
    [`window.${E}(x);`, 'no-eval'],
    [`new window.${TD}();`, 'no-text-decoder'],
  ];
  for (const [code, rule] of dedupeCases) {
    const hits = scanSourceDetailed(brokenFragment(code), 'broken.js').violations.filter((v) => v.rule === rule);
    assert.equal(hits.length, 1, `${code} must report ${rule} once, not duplicate, got ${JSON.stringify(hits)}`);
  }

  const negatives = [
    'function compileStreaming(x) { return x; }',
    `obj.${E}(x);`,
    `const o = { ${TD}: 1 };`,
    `const o = { ${E}: 1 };`,
    `class Clean { static ${E}() {} ${TD}() {} }`,
    'typeof WebAssembly.instantiateStreaming === "function";',
    'const re = /' + E + '/;',
  ];
  for (const code of negatives) {
    const detailed = scanSourceDetailed(brokenFragment(code), 'broken.js');
    assert.equal(detailed.meta.parseFallback, true);
    assert.deepEqual(detailed.violations, [], `${code} must stay clean in fallback, got ${JSON.stringify(detailed.violations)}`);
  }
});

test('reports annotate static-scan evidence boundary, coverage, and excluded files (M220)', () => {
  withTempDir((dir) => {
    writeFile(dir, 'clean.mjs', 'export const value = 1;\n');
    writeFile(dir, 'partial.mjs', 'interface Props { text: string }\nconst x: Props = { text: "a" };\n');
    writeFile(dir, 'excluded.mjs', `export const bad = ${E}('x');\n`);
    writeFile(dir, 'keep.txt', 'not scanned by directory traversal\n');

    const report = checkWxSources({ inputs: [dir], cwd: dir, allowFile: ['excluded.mjs'] });
    assert.equal(report.schemaVersion, 'wx-ir-audit-report/1');
    assert.equal(report.tool, 'wx-ir-audit/check-wx-sources');
    assert.equal(report.evidenceClass, 'static-source-scan');
    assert.equal(report.staticScanOnly, true);
    assert.equal(report.wxPlatformAcceptance, false);
    assert.deepEqual(report.wxEvidenceTiers, []);
    assert.match(report.evidenceBoundary, /static source scan only/i);
    assert.match(report.evidenceBoundary, /not.*package/i);
    assert.match(report.evidenceBoundary, /L1/i);
    assert.match(report.evidenceBoundary, /L3/i);
    assert.match(report.evidenceBoundary, /L4/i);
    assert.deepEqual(report.excludedFiles, ['excluded.mjs']);
    assert.equal(report.skippedFiles, 1);
    assert.equal(report.filesMatched, 3);
    assert.equal(report.filesScanned, 2);
    assert.equal(report.filesAstParsed, 1);
    assert.equal(report.parseFallbackCount, 1);
    assert.equal(report.parseCoverage, 'partial-tokenizer-fallback');
    assert.deepEqual(report.extensions, ['.js', '.mjs', '.cjs']);

    const cleanDir = path.join(dir, 'clean-only');
    writeFile(cleanDir, 'ok.mjs', 'export const ok = 2;\n');
    const cleanReport = checkWxSources({ inputs: [cleanDir], cwd: dir });
    assert.equal(cleanReport.parseCoverage, 'full-ast');
    assert.equal(cleanReport.filesAstParsed, 1);
    assert.deepEqual(cleanReport.excludedFiles, []);
    assert.equal(cleanReport.pass, true);

    const outJson = path.join(dir, 'cli-report.json');
    const cli = runCliProcess([cleanDir, '--out', outJson], dir);
    assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`);
    assert.match(cli.stdout, /evidence boundary: static source scan only/i);
    assert.match(cli.stdout, /not wx platform acceptance/i);
    const saved = JSON.parse(fs.readFileSync(outJson, 'utf8'));
    assert.equal(saved.staticScanOnly, true);
    assert.equal(saved.wxPlatformAcceptance, false);
    assert.equal(saved.evidenceClass, 'static-source-scan');
    assert.equal(saved.parseCoverage, 'full-ast');
  });
});

test('directory traversal follows symlinks without cycles and rejects dangling links (M220)', () => {
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  withTempDir((dir) => {
    const external = path.join(dir, 'external');
    writeFile(external, 'evil.js', `export const bad = ${E}('payload');\n`);

    const root = path.join(dir, 'root');
    writeFile(root, 'ok.js', 'export const ok = 1;\n');
    fs.symlinkSync(external, path.join(root, 'linked'), dirLinkType);
    fs.symlinkSync(root, path.join(root, 'loop'), dirLinkType);

    const report = checkWxSources({ inputs: [root], cwd: dir });
    assert.equal(report.filesScanned, 2, `symlinked directory must be traversed once: ${JSON.stringify(report)}`);
    assert.equal(report.violations.length, 1);
    assert.equal(report.violations[0].rule, 'no-eval');
    assert.equal(report.violations[0].file, 'root/linked/evil.js');
    assert.equal(report.pass, false);

    const danglingRoot = path.join(dir, 'dangling-root');
    writeFile(danglingRoot, 'clean.js', 'export const ok = 3;\n');
    fs.symlinkSync(path.join(dir, 'missing-target'), path.join(danglingRoot, 'dangling'), dirLinkType);

    assert.throws(
      () => checkWxSources({ inputs: [danglingRoot], cwd: dir }),
      (err) => err && (err.code === 'WX_AUDIT_ENTRY_UNREADABLE' || err.code === 'WX_AUDIT_TARGET_NOT_FOUND') && /dangling/i.test(err.message),
    );
    const cli = runCliProcess([danglingRoot], dir);
    assert.equal(cli.status, 2, `${cli.stdout}\n${cli.stderr}`);
    assert.match(cli.stderr, /dangling/i);
  });
});

test('CLI output path safety refuses overwrites, source collisions, and scanned-extension outputs (M220)', () => {
  withTempDir((dir) => {
    const srcDir = path.join(dir, 'src');
    const appFile = writeFile(srcDir, 'app.js', 'export const ok = 1;\n');
    const existing = writeFile(dir, 'report.json', '{"sentinel":"keep"}\n');

    const refused = runCliProcess([srcDir, '--out', existing], dir);
    assert.equal(refused.status, 2, `${refused.stdout}\n${refused.stderr}`);
    assert.match(refused.stderr, /refusing to overwrite existing --out/i);
    assert.equal(fs.readFileSync(existing, 'utf8'), '{"sentinel":"keep"}\n');

    const forced = runCliProcess([srcDir, '--out', existing, '--force'], dir);
    assert.equal(forced.status, 0, `${forced.stdout}\n${forced.stderr}`);
    const overwritten = JSON.parse(fs.readFileSync(existing, 'utf8'));
    assert.equal(overwritten.pass, true);
    assert.equal(overwritten.staticScanOnly, true);

    const sourceCollision = runCliProcess([appFile, '--out', appFile], dir);
    assert.equal(sourceCollision.status, 2, `${sourceCollision.stdout}\n${sourceCollision.stderr}`);
    assert.match(sourceCollision.stderr, /input source file/i);
    assert.equal(fs.readFileSync(appFile, 'utf8'), 'export const ok = 1;\n');
    const forcedCollision = runCliProcess([appFile, '--out', appFile, '--force'], dir);
    assert.equal(forcedCollision.status, 2, '--force must never overwrite a scanned input source file');

    const insideScan = path.join(srcDir, 'generated.mjs');
    const insideRefused = runCliProcess([srcDir, '--out', insideScan], dir);
    assert.equal(insideRefused.status, 2, `${insideRefused.stdout}\n${insideRefused.stderr}`);
    assert.match(insideRefused.stderr, /scanned input directory/i);
    assert.equal(fs.existsSync(insideScan), false);

    const allowedInside = path.join(srcDir, 'out', 'report.json');
    const allowed = runCliProcess([srcDir, '--out', allowedInside], dir);
    assert.equal(allowed.status, 0, `${allowed.stdout}\n${allowed.stderr}`);
    assert.equal(fs.existsSync(allowedInside), true);

    assert.throws(
      () => parseCheckWxSourcesArgs(['x.js', '--out', 'a.json', '--out', 'b.json']),
      /only once/i,
    );
    const duplicateCli = runCliProcess([appFile, '--out', 'a.json', '--out', 'b.json'], dir);
    assert.equal(duplicateCli.status, 2);
    assert.throws(() => parseCheckWxSourcesArgs(['x.js', '--out', '--']), /requires a value/i);
    const dashOut = runCliProcess([appFile, '--out', '--'], dir);
    assert.equal(dashOut.status, 2, `${dashOut.stdout}\n${dashOut.stderr}`);
    assert.equal(fs.existsSync(path.join(dir, '--')), false);

    const isolated = path.join(dir, 'isolated');
    writeFile(isolated, 'input.js', 'export const ok = 4;\n');
    const noOut = runCliProcess([path.join(isolated, 'input.js')], isolated);
    assert.equal(noOut.status, 0, `${noOut.stdout}\n${noOut.stderr}`);
    assert.deepEqual(fs.readdirSync(isolated), ['input.js'], 'a scan without --out must not write any default report file');
  });
});

test('malformed allowlist/input options fail honestly and missing inputs carry stable error codes (M220)', () => {
  withTempDir((dir) => {
    writeFile(dir, 'a.js', 'export const a = 1;\n');
    assert.throws(
      () => checkWxSources({ inputs: [dir], cwd: dir, allowFile: [42] }),
      /allowFile entries must be non-empty strings/,
    );
    assert.throws(
      () => checkWxSources({ inputs: [dir], cwd: dir, allowFiles: 42 }),
      /allowFiles entries must be non-empty strings/,
    );
    assert.throws(
      () => checkWxSources({ inputs: [dir], cwd: dir, allowFile: [''] }),
      /allowFile entries must be non-empty strings/,
    );
    assert.throws(
      () => checkWxSources({ inputs: 42, cwd: dir }),
      /inputs must be a string, array of strings, or omitted/,
    );
    assert.throws(
      () => checkWxSources({ inputs: [path.join(dir, 'missing.js')], cwd: dir }),
      (err) => err && err.code === 'WX_AUDIT_TARGET_NOT_FOUND' && /target not found or unreadable/i.test(err.message),
    );
  });
});

test('default directory scan covers .cjs alongside .js/.mjs and ignores unrelated extensions (M220)', () => {
  withTempDir((dir) => {
    writeFile(dir, 'a.cjs', `module.exports = ${E}('x');\n`);
    writeFile(dir, 'b.js', 'export const b = 2;\n');
    writeFile(dir, 'c.mjs', 'export const c = 3;\n');
    writeFile(dir, 'd.json', '{}\n');

    const report = checkWxSources({ inputs: [dir], cwd: dir });
    assert.equal(report.filesScanned, 3);
    assert.equal(report.violations.length, 1);
    assert.equal(report.violations[0].rule, 'no-eval');
    assert.equal(report.violations[0].file, 'a.cjs');
    assert.equal(report.pass, false);
  });
});
