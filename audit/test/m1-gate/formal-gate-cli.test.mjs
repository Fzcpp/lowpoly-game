import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { cloneReport, deletePath, peakStats } from './helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const CLI = path.join(AUDIT_DIR, 'tools', 'm1', 'evaluate-formal-gate-report.mjs');

function withTempDir(t, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-m1-gate-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return fn(dir);
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: AUDIT_DIR,
    encoding: 'utf8',
    input: options.input,
    timeout: 30000,
  });
}

test('CLI: good 报告退出码 0，输出可解析 JSON 且 formalPass=true', (t) => {
  withTempDir(t, (dir) => {
    const reportPath = path.join(dir, 'good.json');
    fs.writeFileSync(reportPath, JSON.stringify(cloneReport()), 'utf8');
    const res = runCli(['--report', reportPath]);
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.formalPass, true);
    assert.equal(out.accepted, true);
    assert.equal(out.schema.ok, true);
    assert.equal(out.summary.passedCount, 17);
    assert.equal(out.thresholds.coldMountFrameMs, 20);
    assert.deepEqual(out.rejectedReasons, []);
    assert.equal(fs.existsSync(path.join(dir, 'good.verdict.json')), false, 'CLI 是 dry evaluator，不得写盘');
    assert.equal(fs.readdirSync(dir).length, 1, 'CLI 不得在报告目录产生任何文件');
  });
});

test('CLI: 超阈值 bad 报告退出码 1，JSON 输出含 gate-failed 与失败门 ID', (t) => {
  withTempDir(t, (dir) => {
    const reportPath = path.join(dir, 'bad.json');
    fs.writeFileSync(reportPath, JSON.stringify(cloneReport((r) => {
      r.coldMount.frameMs = peakStats(25.5);
      r.vsChrome.inkMass = 0.2;
    })), 'utf8');
    const res = runCli(['--report', reportPath]);
    assert.equal(res.status, 1, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.formalPass, false);
    assert.equal(out.summary.failedCount, 2);
    const gateFailed = out.rejectedReasons.find((r) => r.code === 'gate-failed');
    assert.ok(gateFailed);
    assert.ok(gateFailed.failedGateIds.includes('cold-mount-frame-ms'));
    assert.ok(gateFailed.failedGateIds.includes('vs-chrome-ink-mass'));
  });
});

test('CLI: 自报 windowValid=true 但缺 outerMeta / outerMeta 无效均退出码 1', (t) => {
  withTempDir(t, (dir) => {
    const noMetaPath = path.join(dir, 'no-meta.json');
    fs.writeFileSync(noMetaPath, JSON.stringify(cloneReport((r) => deletePath(r, 'outerMeta'))), 'utf8');
    const noMeta = runCli(['--report', noMetaPath]);
    assert.equal(noMeta.status, 1, `stdout=${noMeta.stdout}\nstderr=${noMeta.stderr}`);
    const noMetaOut = JSON.parse(noMeta.stdout);
    assert.equal(noMetaOut.formalPass, false);
    assert.ok(noMetaOut.rejectedReasons.some((r) => r.code === 'outer-meta-missing'));

    const badMetaPath = path.join(dir, 'bad-meta.json');
    fs.writeFileSync(badMetaPath, JSON.stringify(cloneReport((r) => { r.outerMeta.probes.postWindow.ratioValues = [1.4]; })), 'utf8');
    const badMeta = runCli(['--report', badMetaPath]);
    assert.equal(badMeta.status, 1, `stdout=${badMeta.stdout}\nstderr=${badMeta.stderr}`);
    const badMetaOut = JSON.parse(badMeta.stdout);
    assert.equal(badMetaOut.formalPass, false);
    assert.equal(badMetaOut.window.conflict, true);
    assert.ok(badMetaOut.rejectedReasons.some((r) => r.code === 'window-invalid'));
  });
});

test('CLI: 已落盘 reports/m1/batch-prototype.json 退出码 1（非正式报告不得假绿）', () => {
  const res = runCli(['--report', 'reports/m1/batch-prototype.json']);
  assert.equal(res.status, 1, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  const out = JSON.parse(res.stdout);
  assert.equal(out.formalPass, false);
  assert.equal(out.schema.ok, false);
});

test('CLI: --schema-only 仅按 schema 裁决（good=0 / 缺字段=1）', (t) => {
  withTempDir(t, (dir) => {
    const goodPath = path.join(dir, 'good.json');
    fs.writeFileSync(goodPath, JSON.stringify(cloneReport()), 'utf8');
    const good = runCli(['--report', goodPath, '--schema-only']);
    assert.equal(good.status, 0, `stdout=${good.stdout}\nstderr=${good.stderr}`);
    const goodOut = JSON.parse(good.stdout);
    assert.equal(goodOut.schema.ok, true);
    assert.equal(goodOut.mode, 'schema-only');

    const badPath = path.join(dir, 'bad.json');
    fs.writeFileSync(badPath, JSON.stringify(cloneReport((r) => deletePath(r, 'hudL1.slotJsMs.samples'))), 'utf8');
    const bad = runCli(['--report', badPath, '--schema-only']);
    assert.equal(bad.status, 1, `stdout=${bad.stdout}\nstderr=${bad.stderr}`);
    const badOut = JSON.parse(bad.stdout);
    assert.equal(badOut.schema.ok, false);
    assert.ok(badOut.schema.errors.some((e) => e.path === 'hudL1.slotJsMs.samples'));
  });
});

test('CLI: --markdown 输出 PASS/REJECT 摘要文本', (t) => {
  withTempDir(t, (dir) => {
    const reportPath = path.join(dir, 'good.json');
    fs.writeFileSync(reportPath, JSON.stringify(cloneReport()), 'utf8');
    const res = runCli(['--report', reportPath, '--markdown']);
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.ok(res.stdout.includes('# M1'));
    assert.ok(res.stdout.includes('PASS'));
    assert.ok(res.stdout.includes('cold-mount-frame-ms'));
  });
});

test('CLI: --report - 从 stdin 读取报告', (t) => {
  withTempDir(t, () => {
    const res = runCli(['--report', '-'], { input: JSON.stringify(cloneReport()) });
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.formalPass, true);
  });
});

test('CLI: 用法错误/文件缺失/非法 JSON 返回退出码 2 且 stderr 有明确信息', (t) => {
  withTempDir(t, (dir) => {
    const noArgs = runCli([]);
    assert.equal(noArgs.status, 2);
    assert.ok(noArgs.stderr.length > 0);

    const unknown = runCli(['--report', 'x.json', '--write-out', 'y.json']);
    assert.equal(unknown.status, 2);
    assert.ok(unknown.stderr.includes('unknown argument') || unknown.stderr.includes('usage'));

    const missingValue = runCli(['--report']);
    assert.equal(missingValue.status, 2);

    const missingFile = runCli(['--report', path.join(dir, 'does-not-exist.json')]);
    assert.equal(missingFile.status, 2);
    assert.ok(missingFile.stderr.length > 0);

    const malformedPath = path.join(dir, 'malformed.json');
    fs.writeFileSync(malformedPath, '{not json', 'utf8');
    const malformed = runCli(['--report', malformedPath]);
    assert.equal(malformed.status, 2);
    assert.ok(malformed.stderr.length > 0);
  });
});

test('CLI: --help 退出码 0 并打印用法', () => {
  const res = runCli(['--help']);
  assert.equal(res.status, 0);
  assert.ok(res.stdout.includes('evaluate-formal-gate-report.mjs'));
  assert.ok(res.stdout.includes('--report'));
});
