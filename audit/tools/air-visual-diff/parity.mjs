/**
 * Unified parity report for the AIR visual-diff matrix + sample gate (M666).
 *
 * The matrix verdict (`air-visual-diff-matrix/1`) is a pixel verdict only:
 * a cell passes when its compare report passes, which in turn accepts the
 * AIR capture on `ok`/exit-code/`report.pass`/bytes alone
 * (`evaluateAirCapture` in `compare.mjs`). The standalone sample gate
 * (`air-sample-gate/1` in `../air-gate/sample-gate.mjs`) is stricter — it
 * cross-checks the runner report blocks (zero-dom, console, runtime,
 * diagnostics), screenshot digests, and re-derives the visual diff from
 * the supplied bytes. This module joins the two verdicts into one
 * deterministic parity summary:
 *
 *   parity cell pass = visual report pass AND sample-gate pass
 *   parity pass      = every cell passes (AND of cells)
 *
 * Neither upstream verdict is edited or weakened: the sample gate is
 * reused as-is (`evaluateSampleGate`), the matrix summary is rebuilt
 * with `buildMatrixSummary`, and per-cell visual reports are rebuilt
 * with `buildVisualDiffReport` when the caller supplies only evidence.
 *
 * Thresholds: when the caller supplies none, the parity ladder uses the
 * strict-zero sample-gate defaults (`DEFAULT_SAMPLE_GATE_THRESHOLDS`),
 * i.e. pixel-identical screenshots are required — unlike the opt-in
 * visual-diff ladder, which stays `null` (pass unchanged) without
 * caller thresholds. The default literals in the two modules are pinned
 * equal by test; parity reports the resolved thresholds it applied.
 *
 * Inputs (`evaluateParityCell` / `buildParitySummary` cells):
 * `{ gameId, viewport, sampleReport, sampleExitCode, originalBytes,
 * airBytes, visualReport?, visualDiff?, thresholds? }` where
 * `visualReport` is an `air-visual-diff/1` report. When it is absent,
 * the report is rebuilt from the bytes + visualDiff (a rebuild that
 * cannot run yields `visualPass: false` with a recorded reason).
 * Missing sample evidence fails closed through `evaluateSampleGate`.
 *
 * CLI: `node tools/air-visual-diff/parity.mjs --input <json>
 *   [--out-dir <out/...>] [--thresholds <json>]`
 * The input JSON is `{ cells: [...], thresholds? }` with PNG bytes as
 * base64 (`originalBytesB64` / `airBytesB64`). Outputs
 * `parity-report.json` (+ `.md` / `.html`) under the out dir; exits
 * 0 (all pass), 1 (fail-closed, reports still written), 2 (usage).
 * No timestamps, no absolute host paths, no randomness: cells are sorted
 * by the matrix rules and keys by `stableStringify`, so identical inputs
 * stringify byte-identically.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  evaluateSampleGate,
  exitCodeForSampleGateReport,
  SAMPLE_GATE_CHECK_IDS,
  DEFAULT_SAMPLE_GATE_THRESHOLDS,
} from '../air-gate/sample-gate.mjs';
import {
  buildVisualDiffReport,
  stableStringify,
  DEFAULT_VISUAL_DIFF_THRESHOLDS,
  resolveVisualDiffThresholds,
  evaluateVisualDiffThresholds,
} from './report.mjs';
import { computeVisualDiff, normalizeImageInput } from './diff.mjs';
import {
  buildMatrixSummary,
  sortMatrixCells,
  formatViewportLabel,
  normalizeViewportSpec,
} from './matrix.mjs';
import {
  assertVisualDiffPathAllowed,
  canonicalizePathForGuardNative,
} from './capture.mjs';
import { UsageConfigError } from './compare.mjs';
import { AUDIT_ROOT } from '../air-sample-runner/serve-sample.mjs';

export const MODULE_PATH = fileURLToPath(import.meta.url);
export const PARITY_SCHEMA = 'air-visual-diff-parity/1';
export const PARITY_SCHEMA_VERSION = 1;

function isObjectLike(v) {
  return v !== null && typeof v === 'object';
}

function toByteArray(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

function errorMessage(err) {
  return err && err.message ? String(err.message) : String(err);
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeMarkdownCell(text) {
  return String(text).replaceAll('|', '\\|').replaceAll('\n', ' ').replaceAll('\r', ' ');
}

function formatNum(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : 'n/a';
}

/**
 * Sanitize one sample-gate report into the parity cell row: only the
 * verdict fields are kept (checks reduce to id/pass/reason-count), so the
 * parity report stays byte-stable regardless of upstream report size.
 * A malformed/junk gate report fails closed by construction here.
 */
export function summarizeSampleGateReport(gate) {
  const g = isObjectLike(gate) ? gate : null;
  const checks = {};
  for (const id of SAMPLE_GATE_CHECK_IDS) {
    const check = g && isObjectLike(g.checks) ? g.checks[id] : null;
    checks[id] = {
      pass: Boolean(check && check.pass === true),
      reasonCount: check && Array.isArray(check.reasons) ? check.reasons.length : 0,
    };
  }
  const failedChecks = g && Array.isArray(g.failedChecks)
    ? g.failedChecks.filter((id) => SAMPLE_GATE_CHECK_IDS.includes(id))
    : [...SAMPLE_GATE_CHECK_IDS];
  const pass = Boolean(g && g.pass === true && exitCodeForSampleGateReport(g) === 0);
  return {
    schema: g && typeof g.schema === 'string' ? g.schema : null,
    pass,
    failedChecks,
    checks,
    reasons: g && Array.isArray(g.reasons) ? g.reasons.filter((r) => typeof r === 'string') : [],
  };
}

/**
 * Evaluate one parity cell. Pure and never throws: any unexpected error
 * is folded into a fail-closed row. The visual leg is the supplied
 * `visualReport` when present, else a `buildVisualDiffReport` rebuild
 * from the cell bytes/diff; the sample leg is `evaluateSampleGate`
 * over the same bytes, so its visual re-derivation cross-checks the
 * visual leg. `pass` is the AND of both legs.
 */
export function evaluateParityCell(cell = {}) {
  const c = isObjectLike(cell) ? cell : {};
  const label = typeof c.label === 'string' && c.label
    ? c.label
    : (isObjectLike(c.viewport) ? formatViewportLabel(c.viewport) : null);
  const reasons = [];

  let visualReport = isObjectLike(c.visualReport) ? c.visualReport : null;
  let visualRebuilt = false;
  if (!visualReport) {
    const origBytes = toByteArray(c.originalBytes);
    const airBytesArr = toByteArray(c.airBytes);
    const hasBytes = Boolean(origBytes && origBytes.byteLength > 0 && airBytesArr && airBytesArr.byteLength > 0);
    const effectiveTolerance = typeof c.thresholds?.tolerance === 'number' && Number.isFinite(c.thresholds.tolerance)
      ? c.thresholds.tolerance
      : (typeof c.tolerance === 'number' && Number.isFinite(c.tolerance) ? c.tolerance : 0);
    const effectiveThresholds = { ...(c.thresholds ?? DEFAULT_SAMPLE_GATE_THRESHOLDS), tolerance: effectiveTolerance };
    let diff = isObjectLike(c.visualDiff) ? c.visualDiff : null;
    try {
      if (!diff && hasBytes) {
        diff = computeVisualDiff(
          normalizeImageInput(origBytes, 'original'),
          normalizeImageInput(airBytesArr, 'air'),
          { tolerance: effectiveTolerance, tileSize: c.tileSize, topRegions: c.topRegions },
        );
      }
      if (diff && hasBytes) {
        visualReport = buildVisualDiffReport({
          originalBytes: c.originalBytes,
          airBytes: c.airBytes,
          diff,
          thresholds: effectiveThresholds,
          meta: { gameId: c.gameId ?? null, label, viewport: c.viewport ?? null },
        });
      } else if (diff && !hasBytes) {
        const resolved = resolveVisualDiffThresholds(effectiveThresholds);
        const verdict = evaluateVisualDiffThresholds(diff, resolved.thresholds);
        const verdictReasons = [...resolved.problems, ...(verdict ? verdict.reasons : [])];
        visualReport = {
          schema: 'air-visual-diff/1',
          pass: verdictReasons.length === 0 && verdict !== null && verdict.pass === true,
          reasons: verdictReasons,
          summary: {
            identical: diff.diffPixels === 0 && (diff.maskedDiffPixels ?? 0) === 0,
            diffPixels: typeof diff.diffPixels === 'number' ? diff.diffPixels : null,
          },
        };
      }
      visualRebuilt = visualReport !== null;
    } catch (err) {
      visualReport = null;
      reasons.push(`visual report rebuild failed: ${errorMessage(err)}`);
    }
  }
  const visualPass = Boolean(visualReport && visualReport.pass === true);
  if (visualReport && visualReport.pass !== true) {
    for (const r of Array.isArray(visualReport.reasons) ? visualReport.reasons : []) {
      if (typeof r === 'string' && r.length > 0) reasons.push(`visual: ${r}`);
    }
    if (reasons.length === 0) reasons.push('visual: report pass !== true (fail-closed)');
  }
  if (!visualReport && !reasons.some((r) => r.startsWith('visual report rebuild failed'))) {
    reasons.push('visual: report missing (fail-closed)');
  }

  let gate = null;
  try {
    gate = evaluateSampleGate(
      {
        gameId: c.gameId ?? undefined,
        sampleReport: c.sampleReport ?? null,
        sampleExitCode: c.sampleExitCode,
        originalBytes: c.originalBytes,
        airBytes: c.airBytes,
        visualDiff: c.visualDiff,
        thresholds: c.thresholds,
      },
      {
        thresholds: c.thresholds,
        tolerance: typeof c.tolerance === 'number' ? c.tolerance : undefined,
        tileSize: c.tileSize,
        topRegions: c.topRegions,
        requestedViewport: c.viewport ?? undefined,
      },
    );
  } catch (err) {
    reasons.push(`sample gate evaluation failed: ${errorMessage(err)}`);
  }
  const sample = summarizeSampleGateReport(gate);
  for (const id of sample.failedChecks) {
    const check = gate && isObjectLike(gate.checks) ? gate.checks[id] : null;
    const list = check && Array.isArray(check.reasons) ? check.reasons : [];
    for (const r of list) {
      if (typeof r === 'string' && r.length > 0) reasons.push(`sample:${id}: ${r}`);
    }
    if (list.length === 0) reasons.push(`sample:${id}: check failed (fail-closed)`);
  }
  const samplePass = sample.pass;

  return {
    gameId: typeof c.gameId === 'string' && c.gameId ? c.gameId : null,
    label,
    viewport: c.viewport ?? null,
    pass: visualPass && samplePass,
    visualPass,
    visualRebuilt,
    samplePass,
    sample,
    visual: {
      schema: visualReport && typeof visualReport.schema === 'string' ? visualReport.schema : null,
      identical: visualReport && isObjectLike(visualReport.summary)
        ? visualReport.summary.identical === true
        : null,
      diffPixels: visualReport && isObjectLike(visualReport.summary)
        && typeof visualReport.summary.diffPixels === 'number'
        ? visualReport.summary.diffPixels
        : null,
    },
    thresholds: gate && isObjectLike(gate.thresholds) ? { ...gate.thresholds } : { ...DEFAULT_SAMPLE_GATE_THRESHOLDS },
    reasons,
  };
}

/**
 * Fold parity cells into the deterministic parity summary. Cells are
 * evaluated once each (O(n)), then sorted by the matrix rules; the
 * embedded matrix summary is rebuilt from the per-cell visual reports
 * with the same ordering. `runParityReport` wraps this for evidence
 * inputs; this builder accepts already-evaluated rows via `cells` when
 * they carry a `parity` row (used by the matrix `--parity` fold).
 */
export function buildParitySummary(cells = [], options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const list = Array.isArray(cells) ? cells : [];
  const rows = list.map((cell) => {
    const preEvaluated = isObjectLike(cell) && typeof cell.pass === 'boolean'
      && typeof cell.visualPass === 'boolean' && isObjectLike(cell.sample);
    const evaluated = preEvaluated
      ? cell
      : (isObjectLike(cell) && isObjectLike(cell.parity) && typeof cell.parity.pass === 'boolean'
        ? cell.parity
        : evaluateParityCell(cell));
    return { ...evaluated };
  });
  const sorted = sortMatrixCells(rows);
  const passed = sorted.filter((r) => r.pass).length;
  const allPass = sorted.length > 0 && passed === sorted.length;
  const reasons = allPass
    ? []
    : [`parity failed: ${sorted.length - passed} of ${sorted.length} cell(s) failed`];
  for (const row of sorted) {
    if (!row.pass) {
      for (const r of row.reasons) {
        if (!reasons.includes(r)) reasons.push(r);
      }
    }
  }
  const thresholds = isObjectLike(opts.thresholds)
    ? { ...opts.thresholds }
    : (sorted[0] && isObjectLike(sorted[0].thresholds) ? { ...sorted[0].thresholds } : { ...DEFAULT_SAMPLE_GATE_THRESHOLDS });
  return {
    schema: PARITY_SCHEMA,
    schemaVersion: PARITY_SCHEMA_VERSION,
    pass: allPass,
    ok: allPass,
    windowValid: false,
    perfClaim: false,
    thresholds,
    cellCount: sorted.length,
    passedCells: passed,
    failedCells: sorted.length - passed,
    failedChecks: [...new Set(sorted.flatMap((r) => (r.sample ? r.sample.failedChecks : [])))].sort(),
    worstCell: (() => {
      if (sorted.length === 0) return null;
      const ranked = [...sorted].sort((a, b) => {
        const passDelta = (a.pass ? 1 : 0) - (b.pass ? 1 : 0);
        if (passDelta !== 0) return passDelta;
        const diffA = a.visual && typeof a.visual.diffPixels === 'number' ? a.visual.diffPixels : -1;
        const diffB = b.visual && typeof b.visual.diffPixels === 'number' ? b.visual.diffPixels : -1;
        if (diffB !== diffA) return diffB - diffA;
        const ka = `${a.gameId}|${a.label}`;
        const kb = `${b.gameId}|${b.label}`;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      return `${ranked[0].gameId}|${ranked[0].label}`;
    })(),
    cells: sorted,
    reasons,
  };
}

/** Deterministic Markdown summary for a parity summary object. */
export function buildParityMarkdownReport(summary) {
  const s = isObjectLike(summary) ? summary : buildParitySummary([]);
  const cells = sortMatrixCells(Array.isArray(s.cells) ? s.cells : []);
  const lines = [];
  lines.push('# AIR parity report');
  lines.push('');
  lines.push(`- schema: ${s.schema || PARITY_SCHEMA}`);
  lines.push(`- pass: ${s.pass === true} · windowValid=false · perfClaim=false`);
  lines.push(`- cells: ${formatNum(s.cellCount)} (${formatNum(s.passedCells)} passed, ${formatNum(s.failedCells)} failed) · worstCell ${escapeMarkdownCell(s.worstCell || 'n/a')}`);
  if (Array.isArray(s.failedChecks) && s.failedChecks.length > 0) {
    lines.push(`- failed sample checks: ${s.failedChecks.map(escapeMarkdownCell).join(', ')}`);
  }
  lines.push('');
  lines.push('| game | viewport | pass | visual | sample | failed checks | diffPixels |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  if (cells.length === 0) lines.push('| no cells | | | | | | |');
  for (const c of cells) {
    const failed = c.sample && Array.isArray(c.sample.failedChecks) && c.sample.failedChecks.length > 0
      ? c.sample.failedChecks.join(',')
      : '';
    lines.push(`| ${escapeMarkdownCell(c.gameId ?? 'n/a')} | ${escapeMarkdownCell(c.label ?? 'n/a')} | ${c.pass ? 'yes' : 'no'} | ${c.visualPass ? 'yes' : 'no'} | ${c.samplePass ? 'yes' : 'no'} | ${escapeMarkdownCell(failed)} | ${formatNum(c.visual ? c.visual.diffPixels : null)} |`);
  }
  const reasons = Array.isArray(s.reasons) ? s.reasons : [];
  if (reasons.length > 0) {
    lines.push('');
    lines.push('## Reasons');
    lines.push('');
    for (const r of reasons) lines.push(`- ${escapeMarkdownCell(r)}`);
  }
  lines.push('');
  return lines.join('\n');
}

/** Deterministic self-contained HTML summary for a parity summary object. */
export function buildParityHtmlReport(summary) {
  const s = isObjectLike(summary) ? summary : buildParitySummary([]);
  const rows = (Array.isArray(s.cells) ? s.cells : []).map((c) => [
    c.gameId ?? 'n/a',
    c.label ?? 'n/a',
    c.pass ? 'yes' : 'no',
    c.visualPass ? 'yes' : 'no',
    c.samplePass ? 'yes' : 'no',
    c.sample && Array.isArray(c.sample.failedChecks) ? c.sample.failedChecks.join(',') : '',
    c.visual && typeof c.visual.diffPixels === 'number' ? String(c.visual.diffPixels) : 'n/a',
  ]);
  const bodyRows = rows.length > 0
    ? rows.map((r) => `<tr>${r.map((v) => `<td>${escapeHtml(v)}</td>`).join('')}</tr>`).join('')
    : '<tr><td colspan="7">no cells</td></tr>';
  const reasons = (Array.isArray(s.reasons) ? s.reasons : []).map((r) => `<li>${escapeHtml(r)}</li>`).join('');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<title>AIR parity report</title>',
    '<style>',
    'body{font-family:system-ui,sans-serif;background:#0f141a;color:#e6edf3;margin:24px}',
    'table{border-collapse:collapse;font-size:13px} th,td{border:1px solid #33404f;padding:4px 8px;text-align:left}',
    '</style>',
    '</head>',
    '<body>',
    '<h1>AIR parity report</h1>',
    `<p>schema ${escapeHtml(s.schema)} · pass ${escapeHtml(String(s.pass))} · cells ${escapeHtml(String(s.cellCount))} (${escapeHtml(String(s.passedCells))} passed, ${escapeHtml(String(s.failedCells))} failed) · worstCell ${escapeHtml(s.worstCell || 'n/a')} · windowValid=false · perfClaim=false</p>`,
    `<table><tr><th>game</th><th>viewport</th><th>pass</th><th>visual</th><th>sample</th><th>failed checks</th><th>diffPixels</th></tr>${bodyRows}</table>`,
    reasons ? `<h2>Reasons</h2><ul>${reasons}</ul>` : '',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/** Exit code for a parity summary: 0 only when the summary cross-checks green. */
export function exitCodeForParityReport(summary) {
  if (!isObjectLike(summary)) return 1;
  if (summary.schema !== PARITY_SCHEMA) return 1;
  if (summary.pass !== true || summary.ok !== true) return 1;
  if (!Array.isArray(summary.cells) || summary.cells.length === 0) return 1;
  if (summary.passedCells !== summary.cells.length || summary.failedCells !== 0) return 1;
  for (const cell of summary.cells) {
    if (!isObjectLike(cell) || cell.pass !== true || cell.visualPass !== true || cell.samplePass !== true) return 1;
    if (cell.sample && Array.isArray(cell.sample.failedChecks) && cell.sample.failedChecks.length > 0) return 1;
  }
  return 0;
}

function decodeBase64Field(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new UsageConfigError(`${label} must be a non-empty base64 string when present`);
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.byteLength === 0 || bytes.toString('base64') !== value.replace(/\s+/g, '')) {
    throw new UsageConfigError(`${label} is not valid base64 PNG data (fail-closed)`);
  }
  return new Uint8Array(bytes);
}

/**
 * Normalize one CLI/input cell: base64 PNG fields decode to bytes,
 * viewport labels normalize, and every cell must carry a gameId.
 * Throws `UsageConfigError` on malformed evidence (exit-2 class).
 */
export function normalizeParityCellInput(raw, index = 0) {
  const c = isObjectLike(raw) ? raw : {};
  if (typeof c.gameId !== 'string' || !c.gameId.trim()) {
    throw new UsageConfigError(`parity cell ${index}: gameId is required`);
  }
  let viewport = null;
  if (c.viewport !== undefined && c.viewport !== null) {
    try {
      viewport = normalizeViewportSpec(c.viewport, `parity cell ${index} viewport`);
    } catch (err) {
      throw err instanceof UsageConfigError ? err : new UsageConfigError(errorMessage(err));
    }
  }
  return {
    gameId: c.gameId.trim(),
    label: typeof c.label === 'string' && c.label ? c.label : null,
    viewport,
    sampleReport: c.sampleReport ?? null,
    sampleExitCode: c.sampleExitCode,
    originalBytes: decodeBase64Field(c.originalBytesB64 ?? c.originalBytes, `parity cell ${index} originalBytesB64`),
    airBytes: decodeBase64Field(c.airBytesB64 ?? c.airBytes, `parity cell ${index} airBytesB64`),
    visualReport: isObjectLike(c.visualReport) ? c.visualReport : undefined,
    visualDiff: isObjectLike(c.visualDiff) ? c.visualDiff : undefined,
    thresholds: c.thresholds,
    tolerance: c.tolerance,
    tileSize: c.tileSize,
    topRegions: c.topRegions,
  };
}

export function parseParityInput(raw) {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!isObjectLike(parsed) || Array.isArray(parsed)) {
    throw new UsageConfigError('parity input must be a JSON object with a "cells" array');
  }
  if (!Array.isArray(parsed.cells) || parsed.cells.length === 0) {
    throw new UsageConfigError('parity input "cells" must be a non-empty array');
  }
  const cells = parsed.cells.map((cell, i) => normalizeParityCellInput(cell, i));
  const seen = new Set();
  for (const cell of cells) {
    const key = `${cell.gameId}|${cell.label || ''}`;
    if (seen.has(key)) throw new UsageConfigError(`duplicate parity cell: ${key}`);
    seen.add(key);
  }
  return { cells, thresholds: parsed.thresholds };
}

/**
 * Full parity run over evidence cells. Returns
 * `{ summary, matrix, markdown, html, exitCode, outPaths }` where
 * `matrix` is the rebuilt `air-visual-diff-matrix/1` summary.
 * When `options.outDir`/`options.reportPath` are given, reports are
 * written under the shared visual-diff path guard; usage refusals
 * (guard, malformed input, duplicates) throw before anything is written.
 */
export function runParityReport(input = {}, options = {}) {
  const opts = isObjectLike(options) ? options : {};
  let parsed;
  try {
    parsed = parseParityInput(input);
  } catch (err) {
    if (err instanceof UsageConfigError) throw err;
    throw new UsageConfigError(errorMessage(err));
  }
  const thresholds = opts.thresholds !== undefined ? opts.thresholds : parsed.thresholds;
  const cells = parsed.cells.map((cell) => ({
    ...cell,
    ...(cell.thresholds === undefined && thresholds !== undefined ? { thresholds } : {}),
  }));
  const summary = buildParitySummary(cells, { thresholds });
  const matrix = buildMatrixSummary(cells.map((cell) => {
    const row = summary.cells.find((r) => r.gameId === cell.gameId && (r.label || '') === (cell.label || ''));
    return {
      gameId: cell.gameId,
      label: cell.label || (cell.viewport ? formatViewportLabel(cell.viewport) : null),
      viewport: cell.viewport,
      status: row && row.visualPass ? 'pass' : 'fail',
      report: cell.visualReport ?? (row ? {
        pass: row.visualPass,
        summary: {
          identical: row.visual ? row.visual.identical : null,
          diffPixels: row.visual ? row.visual.diffPixels : null,
          diffRatio: null, inkMass: null, maxChannelDiff: null, hotspotTiles: null,
        },
        reasons: row.reasons.filter((r) => r.startsWith('visual:')),
        tiles: [], topRegions: [],
      } : null),
    };
  }));
  const markdown = buildParityMarkdownReport(summary);
  const html = buildParityHtmlReport(summary);
  const exitCode = summary.pass ? exitCodeForParityReport(summary) : 1;

  let outPaths = null;
  if (opts.outDir !== undefined || opts.reportPath !== undefined || opts.markdownPath !== undefined || opts.htmlPath !== undefined) {
    const outDir = path.resolve(
      opts.outDir || (opts.reportPath ? path.dirname(path.resolve(opts.reportPath)) : path.join(AUDIT_ROOT, 'out', 'air-parity')),
    );
    outPaths = {
      outDir,
      reportPath: path.resolve(opts.reportPath || path.join(outDir, 'parity-report.json')),
      markdownPath: path.resolve(opts.markdownPath || path.join(outDir, 'parity-report.md')),
      htmlPath: path.resolve(opts.htmlPath || path.join(outDir, 'parity-report.html')),
    };
    const guardOpts = { gameId: opts.gameId, gameDir: opts.gameDir, gamesRoot: opts.gamesRoot };
    assertVisualDiffPathAllowed(outPaths.reportPath, guardOpts);
    assertVisualDiffPathAllowed(outPaths.markdownPath, guardOpts);
    assertVisualDiffPathAllowed(outPaths.htmlPath, guardOpts);
    const seen = new Map();
    for (const [name, target] of [['parity-report', outPaths.reportPath], ['parity-markdown', outPaths.markdownPath], ['parity-html', outPaths.htmlPath]]) {
      const key = canonicalizePathForGuardNative(target).toLowerCase();
      if (seen.has(key)) {
        throw new UsageConfigError(`refusing to write colliding parity output paths: ${name} (${target}) collides with ${seen.get(key).name} (${seen.get(key).target})`);
      }
      seen.set(key, { name, target });
    }
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outPaths.reportPath, stableStringify(summary) + '\n');
    fs.writeFileSync(outPaths.markdownPath, markdown);
    fs.writeFileSync(outPaths.htmlPath, html);
  }

  return { summary, matrix, markdown, html, exitCode, outPaths };
}

/**
 * Fold already-run matrix cells (as returned by `runVisualDiffMatrix`:
 * `{ summary, cells: [{ gameId, label, viewport, result }] }`, where
 * `result` is a `runVisualDiffCompare` result carrying the additive
 * `sampleReport`/`sampleExitCode` fields) into a parity summary.
 * Pure: no I/O, no capture. Missing evidence fails closed per cell.
 */
export function buildParityFromMatrixResult(matrixResult = {}, options = {}) {
  const mr = isObjectLike(matrixResult) ? matrixResult : {};
  const opts = isObjectLike(options) ? options : {};
  const rawCells = Array.isArray(mr.cells) ? mr.cells : [];
  const cells = rawCells.map((entry) => {
    const e = isObjectLike(entry) ? entry : {};
    const result = isObjectLike(e.result) ? e.result : null;
    return {
      gameId: e.gameId ?? (result && result.report ? result.report.gameId : null),
      label: e.label ?? null,
      viewport: e.viewport ?? null,
      sampleReport: result ? result.sampleReport ?? null : null,
      sampleExitCode: result ? result.sampleExitCode : undefined,
      originalBytes: result ? result.originalBytes : null,
      airBytes: result ? result.airBytes : null,
      visualReport: result && isObjectLike(result.report) ? result.report : undefined,
      thresholds: opts.thresholds,
      tolerance: opts.tolerance,
      tileSize: opts.tileSize,
      topRegions: opts.topRegions,
    };
  });
  return buildParitySummary(cells, { thresholds: opts.thresholds });
}

export function parseParityArgs(argv = process.argv.slice(2)) {
  const options = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const rawArg = String(argv[i]);
    const eqIndex = rawArg.indexOf('=');
    const arg = eqIndex === -1 ? rawArg : rawArg.slice(0, eqIndex);
    const inline = eqIndex === -1 ? undefined : rawArg.slice(eqIndex + 1);
    const consume = () => {
      if (inline !== undefined) return inline;
      i += 1;
      const v = argv[i];
      if (v === undefined) throw new Error(`missing value for ${arg}`);
      return v;
    };
    switch (arg) {
      case '--input': options.input = consume(); break;
      case '--input-file': options.inputFile = consume(); break;
      case '--out-dir': options.outDir = consume(); break;
      case '--report': options.reportPath = consume(); break;
      case '--markdown': options.markdownPath = consume(); break;
      case '--html': options.htmlPath = consume(); break;
      case '--thresholds': options.thresholdsJson = consume(); break;
      case '--game-dir': options.gameDir = consume(); break;
      case '--games-root': options.gamesRoot = consume(); break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        if (arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
        positional.push(rawArg);
        break;
    }
  }
  if (positional.length > 0) options.positional = positional;
  if (options.positional && options.positional.length > 0) {
    if (options.outDir) throw new Error('positional outDir and --out-dir both given; pass only one');
    options.outDir = options.positional[0];
  }
  return options;
}

export function formatParityHelp() {
  return [
    'Usage: node tools/air-visual-diff/parity.mjs --input <json|@file> [options]',
    '  --input <json>          Parity input JSON: {"cells":[{"gameId":"brick-breaker","viewport":{"width":1000,"height":900,"dpr":1},"sampleReport":{...},"sampleExitCode":0,"originalBytesB64":"...","airBytesB64":"..."}]}',
    '  --input-file <file>     Read the parity input JSON from a file instead of --input',
    '  --out-dir <dir>         Parity output directory inside an out/ directory (default: out/air-parity; reports/ refused)',
    '  --report <file>         Parity report JSON path (default: <out-dir>/parity-report.json)',
    '  --markdown <file>       Parity Markdown summary path (default: <out-dir>/parity-report.md)',
    '  --html <file>           Parity HTML summary path (default: <out-dir>/parity-report.html)',
    '  --thresholds <json>     Threshold ladder JSON (default: strict-zero sample-gate defaults)',
    '  <out-dir>               Positional alias for --out-dir (refused when --out-dir is also given)',
    'Exit codes: 0 = every cell passed visual AND sample gate, 1 = FAIL (fail-closed, reports still written), 2 = usage/config refusal (nothing written).',
  ].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseParityArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatParityHelp());
      process.exit(2);
      return;
    }
    if (options.help) {
      console.log(formatParityHelp());
      process.exit(0);
      return;
    }
    try {
      let inputRaw;
      if (options.inputFile) {
        inputRaw = fs.readFileSync(options.inputFile, 'utf8');
      } else if (options.input !== undefined) {
        inputRaw = options.input;
      } else {
        throw new UsageConfigError('parity input required: pass --input <json> or --input-file <file>');
      }
      let parsedInput;
      try {
        parsedInput = typeof inputRaw === 'string' ? JSON.parse(inputRaw) : inputRaw;
      } catch (err) {
        throw new UsageConfigError(`parity input JSON parse failed: ${errorMessage(err)}`);
      }
      const outDir = options.outDir
        || (options.reportPath || options.markdownPath || options.htmlPath
          ? undefined
          : path.join(AUDIT_ROOT, 'out', 'air-parity'));
      const result = runParityReport(parsedInput, {
        outDir,
        reportPath: options.reportPath,
        markdownPath: options.markdownPath,
        htmlPath: options.htmlPath,
        gameDir: options.gameDir,
        gamesRoot: options.gamesRoot,
        thresholds: options.thresholdsJson !== undefined ? JSON.parse(options.thresholdsJson) : undefined,
      });
      console.log(stableStringify({
        pass: result.summary.pass,
        ok: result.summary.ok,
        windowValid: result.summary.windowValid,
        perfClaim: result.summary.perfClaim,
        exitCode: result.exitCode,
        schema: result.summary.schema,
        cellCount: result.summary.cellCount,
        passedCells: result.summary.passedCells,
        failedCells: result.summary.failedCells,
        failedChecks: result.summary.failedChecks,
        worstCell: result.summary.worstCell,
        reasons: result.summary.reasons.slice(0, 10),
        reportPath: result.outPaths ? result.outPaths.reportPath : null,
        markdownPath: result.outPaths ? result.outPaths.markdownPath : null,
        htmlPath: result.outPaths ? result.outPaths.htmlPath : null,
      }));
      process.exit(result.exitCode);
    } catch (err) {
      const message = errorMessage(err);
      if (err instanceof UsageConfigError
        || /refusing to write|refusing to overwrite|unknown argument|missing value|must be a|is required|duplicate parity|non-empty|valid base64/.test(message)) {
        console.error(message);
        process.exit(2);
        return;
      }
      console.error(err && err.stack ? err.stack : message);
      process.exit(1);
    }
  })();
}
