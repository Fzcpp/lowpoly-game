import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSite } from "../tools/lib/build.mjs";
import { normalizeTextToLf } from "../tools/lib/util.mjs";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(testDir, "..");
const realAuditRoot = path.resolve(pkgRoot, "..", "audit");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const lfBuffer = (input) => Buffer.from(normalizeTextToLf(input), "utf8");
const TONES = new Set(["good", "warn", "bad", "neutral"]);
const VIEW_KEYS = new Set(["reference", "candidate", "diff"]);

function makeLayout() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "audit-lab-render-"));
  const project = path.join(dir, "audit-lab");
  const auditRoot = path.join(dir, "audit");
  cpSync(path.join(pkgRoot, "tools"), path.join(project, "tools"), { recursive: true });
  writeFileSync(path.join(project, "package.json"), "{\"name\":\"audit-lab\",\"private\":true,\"type\":\"module\"}\n", "utf8");
  mkdirSync(path.join(auditRoot, "reports", "m0a"), { recursive: true });
  for (const name of ["m0a-results.json", "M0A-REPORT.md"]) {
    cpSync(path.join(realAuditRoot, "reports", "m0a", name), path.join(auditRoot, "reports", "m0a", name));
  }
  cpSync(path.join(realAuditRoot, "typora-baseline.json"), path.join(auditRoot, "typora-baseline.json"));
  return { dir, project, auditRoot };
}

function runRefreshCli(project, auditRoot) {
  const childEnv = { ...process.env };
  delete childEnv.AUDIT_ROOT;
  return spawnSync(process.execPath, [path.join(project, "tools", "refresh.mjs"), "--audit-root", auditRoot], {
    cwd: project,
    encoding: "utf8",
    env: childEnv
  });
}

function copyRel(auditRoot, rel) {
  const src = path.join(realAuditRoot, ...rel.split("/"));
  if (!existsSync(src)) return false;
  const dest = path.join(auditRoot, ...rel.split("/"));
  mkdirSync(path.dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true });
  return true;
}

function listFilesRecursive(baseDir) {
  if (!existsSync(baseDir)) return [];
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(baseDir);
  return out.sort();
}

function snapshotDataDir(project) {
  const dataDir = path.join(project, "data");
  return listFilesRecursive(dataDir).map((file) => ({
    rel: path.relative(dataDir, file).split(path.sep).join("/"),
    sha256: sha256(readFileSync(file))
  }));
}

function assertNoMachinePaths(value, label) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  assert.equal(/[A-Za-z]:[\\/]/.test(text), false, label + " 不得含盘符路径");
  for (const bad of ["/usr/", "/home/", "/tmp/", "/opt/"]) {
    assert.equal(text.includes(bad), false, label + " 不得含机器绝对路径前缀 " + bad);
  }
  assert.equal(text.includes("Projects2027"), false, label + " 不得泄露本机目录");
}

function assertRenderingComparisonShape(rc, projectRoot) {
  assert.ok(rc && typeof rc === "object", "renderingComparison 应存在");
  assert.equal(rc.title, "渲染比对");
  assert.ok(Array.isArray(rc.groups) && rc.groups.length > 0);
  assert.ok(Array.isArray(rc.cases) && rc.cases.length > 0);
  assert.equal(rc.summary.groupCount, rc.groups.length);
  assert.equal(rc.summary.total, rc.cases.length);
  assert.equal(rc.summary.pass + rc.summary.fail + rc.summary.unmarked, rc.summary.total, "pass+fail+unmarked===total");
  const counted = { pass: 0, fail: 0, unmarked: 0 };
  for (const c of rc.cases) {
    if (c.pass === true) counted.pass += 1;
    else if (c.pass === false) counted.fail += 1;
    else {
      assert.equal(c.pass, null, c.id + " pass 只能是 true/false/null");
      counted.unmarked += 1;
    }
  }
  assert.deepEqual(counted, { pass: rc.summary.pass, fail: rc.summary.fail, unmarked: rc.summary.unmarked });

  const groupKeys = new Set(rc.groups.map((g) => g.key));
  assert.equal(groupKeys.size, rc.groups.length, "group key 唯一");
  for (const g of rc.groups) {
    assert.ok(g.key && g.label && g.sourceRel && g.note, "group 字段齐全：" + g.key);
    assert.match(g.sourceRel, /^\.\.\/audit\/reports\//);
    assert.ok(!g.sourceRel.includes("screenshots"), "分组出处不进 screenshots 目录");
    const members = rc.cases.filter((c) => c.group === g.key);
    assert.equal(g.caseCount, members.length, g.key + " caseCount");
    assert.equal(g.passCount, members.filter((c) => c.pass === true).length, g.key + " passCount");
    assert.equal(g.failCount, members.filter((c) => c.pass === false).length, g.key + " failCount");
    assert.equal(g.unmarkedCount, members.filter((c) => c.pass === null).length, g.key + " unmarkedCount");
    assert.equal(g.passCount + g.failCount + g.unmarkedCount, g.caseCount, g.key + " 三计数之和");
    assert.ok(members.length > 0, g.key + " 至少一个 case");
  }

  const caseIds = new Set();
  const prevIdByGroup = new Map();
  for (const c of rc.cases) {
    assert.ok(!caseIds.has(c.id), "case id 唯一：" + c.id);
    caseIds.add(c.id);
    const prevId = prevIdByGroup.get(c.group);
    if (prevId !== undefined) assert.ok(prevId < c.id, "组内 cases 按 id 固定升序：" + prevId + " < " + c.id);
    prevIdByGroup.set(c.group, c.id);
    assert.ok(groupKeys.has(c.group), c.id + " group 存在");
    assert.ok(c.title && c.title.trim().length > 0, c.id + " title 非空");
    assert.ok(c.pass === true || c.pass === false || c.pass === null, c.id + " pass 取值");
    assert.ok(c.reason === null || (typeof c.reason === "string" && c.reason.length > 0), c.id + " reason");
    if (c.pass === false) assert.ok(c.reason && c.reason.length > 0, c.id + " fail 必须给 reason");
    if (c.pass === true) assert.equal(c.reason, null, c.id + " pass 时 reason 为 null");
    assert.ok(Array.isArray(c.views) && c.views.length > 0, c.id + " views 非空");
    const keys = c.views.map((v) => v.key);
    assert.equal(new Set(keys).size, keys.length, c.id + " 每种 view key 至多一张");
    assert.ok(keys.filter((k) => k === "reference").length <= 1, c.id + " 至多一个 reference");
    assert.ok(keys.filter((k) => k === "candidate").length <= 1, c.id + " 至多一个 candidate");
    assert.ok(keys.filter((k) => k === "diff").length <= 1, c.id + " 至多一个 diff");
    for (const v of c.views) {
      assert.ok(VIEW_KEYS.has(v.key), c.id + " view key 合法：" + v.key);
      assert.ok(!v.label || v.label.trim().length > 0, c.id + " view label 非空");
      assert.match(v.src, /^data\/raw\/.+\?v=[0-9a-f]{10}$/, c.id + " view src 为 data/raw 指针带 10 位版本：" + v.src);
      assert.ok(!v.src.includes("screenshots"), c.id + " view 不得指向 screenshots 目录");
      const relPath = v.src.split("?")[0];
      const abs = path.join(projectRoot, ...relPath.split("/"));
      assert.ok(existsSync(abs), c.id + " view 文件存在：" + relPath);
      assert.equal(v.src.split("?")[1], "v=" + sha256(readFileSync(abs)).slice(0, 10), c.id + " view ?v= 与文件字节一致");
    }
    assert.ok(Array.isArray(c.metrics) && c.metrics.length > 0, c.id + " metrics 非空（不伪造空值）");
    for (const m of c.metrics) {
      assert.ok(m.label && m.label.trim().length > 0, c.id + " metric label 非空");
      assert.ok(m.display && String(m.display).trim().length > 0 && String(m.display) !== "—", c.id + " metric display 非空真实值：" + m.label);
      assert.ok(TONES.has(m.tone), c.id + " metric tone 合法：" + m.tone);
    }
    assert.ok(Array.isArray(c.caveats) && c.caveats.length > 0, c.id + " caveats 非空");
    assert.ok(Array.isArray(c.sources) && c.sources.length > 0, c.id + " sources 非空");
    for (const s of c.sources) {
      assert.match(s.sourceRel, /^\.\.\/audit\/reports\//, c.id + " sourceRel 为相对标签");
      assert.match(s.sha256, /^[0-9a-f]{64}$/, c.id + " source sha256 64 位");
      assert.match(s.raw, /^data\/raw\/.+\?v=[0-9a-f]{10}$/, c.id + " source raw 指针");
      assert.ok(existsSync(path.join(projectRoot, ...s.raw.split("?")[0].split("/"))), c.id + " source raw 存在");
      const srcAbs = path.join(realAuditRoot, ...s.sourceRel.replace("../audit/", "").split("/"));
      assert.ok(existsSync(srcAbs), c.id + " sourceRel 对应真实源文件：" + s.sourceRel);
      const rawBytes = readFileSync(path.join(projectRoot, ...s.raw.split("?")[0].split("/")));
      if (/\.(?:md|json)$/i.test(s.sourceRel)) {
        assert.ok(rawBytes.equals(lfBuffer(readFileSync(srcAbs))), c.id + " 文本 raw 与源 LF 规范化后一致");
      } else {
        assert.ok(rawBytes.equals(readFileSync(srcAbs)), c.id + " 二进制 raw 与源原字节一致");
      }
      assert.equal(s.sha256, sha256(rawBytes), c.id + " source sha256 与 raw 字节一致");
    }
    assertNoMachinePaths({ title: c.title, reason: c.reason, views: c.views, metrics: c.metrics, caveats: c.caveats, sources: c.sources }, c.id + " 结构化字段");
  }
  assertNoMachinePaths(rc, "renderingComparison");
  return counted;
}

test("真实完整 ../audit：renderingComparison 分组/计数/图片/指标自洽，两次刷新逐字节一致且 build 全指针通过", () => {
  for (const rel of [
    "reports/text-pixel-gate/text-pixel-gate-results.json",
    "reports/pixel-gates/pixel-gates-results.json",
    "reports/pixel-gates/updated/pixel-gates-results.json",
    "reports/m1/batch-prototype.json"
  ]) {
    assert.ok(existsSync(path.join(realAuditRoot, ...rel.split("/"))), "真实源应存在：" + rel);
  }

  const layout = makeLayout();
  try {
    const first = runRefreshCli(layout.project, realAuditRoot);
    assert.equal(first.status, 0, first.stderr);
    const reportPath = path.join(layout.project, "data", "report.json");
    const bytes1 = readFileSync(reportPath);
    const snap1 = snapshotDataDir(layout.project);

    const second = runRefreshCli(layout.project, realAuditRoot);
    assert.equal(second.status, 0, second.stderr);
    const bytes2 = readFileSync(reportPath);
    const snap2 = snapshotDataDir(layout.project);
    assert.ok(bytes1.equals(bytes2), "连续两次 refresh 的 report.json 必须逐字节一致");
    assert.deepEqual(snap2, snap1, "连续两次 refresh 的 data/ 全部文件必须逐字节一致");
    assert.equal(bytes1.includes(13), false, "report.json 不得包含 CR");

    const report = JSON.parse(bytes1.toString("utf8"));
    assert.equal(report.schemaVersion, "audit-lab-1");
    const rc = report.renderingComparison;
    const counted = assertRenderingComparisonShape(rc, layout.project);

    assert.deepEqual(rc.groups.map((g) => g.key), [
      "text-pixel-gate",
      "pixel-gates",
      "pixel-gates-updated",
      "batch-prototype-initial",
      "batch-prototype-updated"
    ]);
    assert.equal(rc.summary.total, 26);
    assert.deepEqual(counted, { pass: 20, fail: 2, unmarked: 4 });
    assert.equal(rc.summary.groupCount, 5);
    assert.deepEqual(
      Object.fromEntries(rc.groups.map((g) => [g.key, [g.caseCount, g.passCount, g.failCount, g.unmarkedCount]])),
      {
        "text-pixel-gate": [10, 10, 0, 0],
        "pixel-gates": [6, 5, 1, 0],
        "pixel-gates-updated": [6, 5, 1, 0],
        "batch-prototype-initial": [2, 0, 0, 2],
        "batch-prototype-updated": [2, 0, 0, 2]
      }
    );

    const byId = Object.fromEntries(rc.cases.map((c) => [c.id, c]));
    const textSrc = JSON.parse(normalizeTextToLf(readFileSync(path.join(realAuditRoot, "reports", "text-pixel-gate", "text-pixel-gate-results.json"))));
    const timer = byId["text-pixel-gate/dpr1/timer-l1-step"];
    assert.equal(timer.pass, textSrc.perDpr.dpr1.scenarios["timer-l1-step"].comparisons.l1UpdatedVsChromeUpdated.summary.pass);
    assert.ok(timer.metrics.some((m) => m.display.startsWith(Number(textSrc.perDpr.dpr1.scenarios["timer-l1-step"].comparisons.l1UpdatedVsChromeUpdated.summary.ink.toFixed(4)).toString())));
    assert.ok(timer.views.every((v) => v.src.startsWith("data/raw/experiments/text-pixel-gate/")), "文字门复用已登记 raw，不重复复制");
    const neg = byId["text-pixel-gate/dpr1/negative-shift2px"];
    assert.equal(neg.pass, textSrc.negativeControls.dpr1.shift2px.rejected);
    assert.equal(neg.views.length, 1);
    assert.equal(neg.views[0].key, "diff");

    const pgSrc = JSON.parse(normalizeTextToLf(readFileSync(path.join(realAuditRoot, "reports", "pixel-gates", "pixel-gates-results.json"))));
    const pgUpdatedSrc = JSON.parse(normalizeTextToLf(readFileSync(path.join(realAuditRoot, "reports", "pixel-gates", "updated", "pixel-gates-results.json"))));
    const dpr2Orig = byId["pixel-gates/dpr2/irOriginal"];
    assert.equal(dpr2Orig.pass, false);
    assert.equal(dpr2Orig.reason.includes(String(pgSrc.perDpr.dpr2.arms.irOriginal.irVsOld.deltaGt4Pixels)), true);
    assert.ok(dpr2Orig.metrics.some((m) => m.label.includes("内部停稳") && m.tone === "bad"));
    assert.ok(dpr2Orig.views.some((v) => v.key === "diff" && v.src.includes("-vsChrome-diff")), "diff 必须是 vsChrome 差异图");
    assert.equal(dpr2Orig.views.some((v) => v.src.includes("-vsOld-diff")), false, "绝不能用 vsOld diff 冒充");
    assert.ok(dpr2Orig.views.every((v) => v.src.startsWith("data/raw/render-compare/pixel-gates/")), "像素门新图落在 render-compare 下");
    assert.equal(byId["pixel-gates-updated/dpr2/irOriginal"].pass, false);
    assert.ok(byId["pixel-gates-updated/dpr2/irOriginal"].reason.includes(String(pgUpdatedSrc.perDpr.dpr2.arms.irOriginal.irVsOld.deltaGt4Pixels)));
    assert.equal(byId["pixel-gates/dpr1/irAlignedTemplate"].pass, true);
    assert.equal(byId["pixel-gates/dpr2/oldPipeline"].pass, pgSrc.perDpr.dpr2.oldPipeline.vsChrome.pass);
    const oldPipe = byId["pixel-gates/dpr1/oldPipeline"];
    assert.equal(oldPipe.views.find((v) => v.key === "candidate").label, "旧管线");

    const batchSrc = JSON.parse(normalizeTextToLf(readFileSync(path.join(realAuditRoot, "reports", "m1", "batch-prototype.json"))));
    const batchCase = byId["batch-prototype-initial/dpr1"];
    assert.equal(batchCase.pass, null);
    assert.ok(batchCase.reason.includes("未对夹具像素差设硬门布尔"));
    assert.ok(batchCase.views.every((v) => v.src.startsWith("data/raw/experiments/m1/")), "批原型复用已登记 raw");
    assert.equal(batchCase.views.find((v) => v.key === "reference").label, "fixture 基准（Chrome 参照页）");
    assert.ok(batchCase.metrics.every((m) => m.tone === "neutral"), "批原型无源阈值，tone 全 neutral");
    const expectedPct = (batchSrc.summary.pixelDiff.dpr1.base.paintDiffRatio * 100).toFixed(4) + "%";
    assert.ok(batchCase.metrics.some((m) => m.display === expectedPct), "paintDiffRatio 展示与源 JSON 一致：" + expectedPct);

    const built = buildSite({ root: layout.project, warn: () => {} });
    for (const pointer of built.rawPointers) {
      assert.ok(existsSync(path.join(layout.project, "site", ...pointer.split("?")[0].split("/"))), "site raw 存在：" + pointer);
    }
    const renderPointers = built.rawPointers.filter((p) => p.includes("render-compare/") || p.includes("text-pixel-gate/") || p.includes("experiments/m1/"));
    assert.ok(renderPointers.length >= 60, "build 应校验渲染比对全部图片指针，实际 rawPointers=" + built.rawPointers.length);
  } finally {
    rmSync(layout.dir, { recursive: true, force: true });
  }
});

test("缺某源时该组优雅跳过不崩：仅像素门 updated 存在时只产 updated 组；纯 M0a 时无 renderingComparison", () => {
  const onlyUpdated = makeLayout();
  try {
    assert.ok(copyRel(onlyUpdated.auditRoot, "reports/pixel-gates/updated/pixel-gates-results.json"));
    copyRel(onlyUpdated.auditRoot, "reports/pixel-gates/PIXEL-GATES-REPORT.md");
    for (const dpr of ["dpr1", "dpr2"]) {
      for (const name of ["chrome-fixture.png", "irOriginal.png", "irOriginal-vsChrome-diff.png", "irAlignedTemplate.png", "irAlignedTemplate-vsChrome-diff.png", "oldPipeline.png", "oldPipeline-vsChrome-diff.png"]) {
        copyRel(onlyUpdated.auditRoot, "reports/pixel-gates/updated/" + dpr + "/" + name);
      }
    }
    const run = runRefreshCli(onlyUpdated.project, onlyUpdated.auditRoot);
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(readFileSync(path.join(onlyUpdated.project, "data", "report.json"), "utf8"));
    assert.ok(report.renderingComparison, "仅像素门 updated 源存在时应产出 renderingComparison");
    assert.deepEqual(report.renderingComparison.groups.map((g) => g.key), ["pixel-gates-updated"]);
    assert.equal(report.renderingComparison.summary.total, 6);
    assert.deepEqual(
      [report.renderingComparison.summary.pass, report.renderingComparison.summary.fail, report.renderingComparison.summary.unmarked],
      [5, 1, 0]
    );
    assertRenderingComparisonShape(report.renderingComparison, onlyUpdated.project);
  } finally {
    rmSync(onlyUpdated.dir, { recursive: true, force: true });
  }

  const pure = makeLayout();
  try {
    const run = runRefreshCli(pure.project, pure.auditRoot);
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(readFileSync(path.join(pure.project, "data", "report.json"), "utf8"));
    assert.equal(Object.hasOwn(report, "renderingComparison"), false, "纯 M0a 时不得出现 renderingComparison（向前兼容）");
    assert.deepEqual(report.experiments, []);
    assert.equal(Object.hasOwn(report, "m0b"), false);
  } finally {
    rmSync(pure.dir, { recursive: true, force: true });
  }
});

test("临时目录部分源：只有文字门 JSON+PANG 时只产文字门组且结构化字段无机器路径", () => {
  const layout = makeLayout();
  try {
    assert.ok(copyRel(layout.auditRoot, "reports/text-pixel-gate/text-pixel-gate-results.json"));
    const srcDir = path.join(realAuditRoot, "reports", "text-pixel-gate");
    for (const name of readdirSync(srcDir)) {
      if (/\.png$/i.test(name)) copyRel(layout.auditRoot, "reports/text-pixel-gate/" + name);
    }
    const run = runRefreshCli(layout.project, layout.auditRoot);
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(readFileSync(path.join(layout.project, "data", "report.json"), "utf8"));
    assert.ok(report.renderingComparison, "仅文字门源存在时应产出渲染比对");
    assert.deepEqual(report.renderingComparison.groups.map((g) => g.key), ["text-pixel-gate"]);
    assert.equal(report.renderingComparison.summary.total, 10);
    assertRenderingComparisonShape(report.renderingComparison, layout.project);
    const rawTextCopy = readFileSync(path.join(layout.project, "data", "raw", "experiments", "text-pixel-gate", "text-pixel-gate-results.json"), "utf8");
    assert.ok(rawTextCopy.includes("/usr/share/fonts"), "raw 原样副本保留源字体路径（只约束结构化展示字段）");
    assert.equal(statSync(path.join(layout.project, "data", "raw", "experiments", "text-pixel-gate", "text-pixel-gate-results.json")).isFile(), true);
  } finally {
    rmSync(layout.dir, { recursive: true, force: true });
  }
});
