/**
 * Deterministic JSON + self-contained HTML reports for the AIR visual-diff tool.
 *
 * JSON schema `air-visual-diff/1` (`buildVisualDiffReport`): pure function of
 * its inputs — no timestamps, no random values, no absolute host paths beyond
 * the caller-supplied labels. Identical inputs always stringify identically
 * via `stableStringify` (sorted keys), which the tests pin byte-for-byte.
 *
 * The HTML report (`buildVisualDiffHtmlReport`) is fully self-contained:
 * original / AIR / diff-overlay PNGs are embedded as base64 `data:` URIs,
 * plus the top diff regions as a table and a hotspot tile grid rendered with
 * inline CSS (`<div>` tiles, no external assets, no scripts).
 */

import { createHash } from 'node:crypto';
import { encodeImagePng, buildDiffOverlayImage } from './diff.mjs';

export const VISUAL_DIFF_SCHEMA = 'air-visual-diff/1';
export const REPORT_SCHEMA_VERSION = 1;

function isObjectLike(v) {
  return v !== null && typeof v === 'object';
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function stableSortObject(value) {
  if (Array.isArray(value)) return value.map(stableSortObject);
  if (isObjectLike(value) && !Array.isArray(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = stableSortObject(value[key]);
    return out;
  }
  return value;
}

/** Deterministic JSON: keys sorted recursively, 2-space indent, no trailing newline. */
export function stableStringify(value) {
  return JSON.stringify(stableSortObject(value), null, 2);
}

function toByteArray(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

function byteSummary(bytes) {
  if (!bytes) return { present: false, byteLength: 0, sha256: null };
  return { present: bytes.byteLength > 0, byteLength: bytes.byteLength, sha256: sha256Hex(bytes) };
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return String(value);
  return String(value);
}

function formatRatio(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return String(value);
  return value.toFixed(6);
}

/**
 * Build the deterministic `air-visual-diff/1` report.
 *
 * `input`: `{ original, air, diff, originalBytes, airBytes, meta }` where
 * `original`/`air` are decoded images (or null), `originalBytes`/`airBytes`
 * are the PNG byte inputs (any view/ArrayBuffer; omitted when images are used),
 * `diff` is the `computeVisualDiff` result, and `meta` carries caller labels:
 * `{ gameId, viewport: { width, height, dpr }, label, notes, capture }`.
 * Missing pieces are recorded as `null` summaries and grow `reasons`; the
 * report never invents numbers.
 */
export function buildVisualDiffReport(input = {}) {
  const src = isObjectLike(input) ? input : {};
  const meta = isObjectLike(src.meta) ? src.meta : {};
  const diff = isObjectLike(src.diff) ? src.diff : null;
  const reasons = [];

  const originalBytes = toByteArray(src.originalBytes);
  const airBytes = toByteArray(src.airBytes);
  const originalImage = isObjectLike(src.original) ? src.original : null;
  const airImage = isObjectLike(src.air) ? src.air : null;

  if (!diff) reasons.push('diff result missing (fail-closed)');
  if (!originalImage && !originalBytes) reasons.push('original image missing (fail-closed)');
  if (!airImage && !airBytes) reasons.push('air image missing (fail-closed)');

  const viewport = isObjectLike(meta.viewport)
    ? {
      width: typeof meta.viewport.width === 'number' ? meta.viewport.width : null,
      height: typeof meta.viewport.height === 'number' ? meta.viewport.height : null,
      dpr: typeof meta.viewport.dpr === 'number' ? meta.viewport.dpr : null,
    }
    : { width: diff ? diff.width : null, height: diff ? diff.height : null, dpr: null };

  let overlaySummary = { present: false, byteLength: 0, sha256: null };
  if (originalImage && airImage) {
    try {
      const overlay = buildDiffOverlayImage(originalImage, airImage, {
        tolerance: diff ? diff.tolerance : 0,
        maskRegions: diff && diff.mask ? diff.mask.regions : [],
      });
      overlaySummary = byteSummary(encodeImagePng(overlay));
    } catch (err) {
      reasons.push(`diff overlay build failed: ${err && err.message ? err.message : String(err)}`);
    }
  }

  const summary = diff
    ? {
      width: diff.width,
      height: diff.height,
      totalPixels: diff.totalPixels,
      countedPixels: diff.countedPixels,
      diffPixels: diff.diffPixels,
      diffRatio: diff.diffRatio,
      maxChannelDiff: diff.maxChannelDiff,
      meanAbsDiff: diff.meanAbsDiff,
      inkMass: diff.inkMass,
      tolerance: diff.tolerance,
      tileSize: diff.tileSize,
      boundingBox: diff.diffBoundingBox,
      maskedPixels: diff.maskedPixels,
      maskedDiffPixels: diff.maskedDiffPixels,
      identical: diff.diffPixels === 0 && (diff.maskedDiffPixels ?? 0) === 0,
    }
    : null;

  return {
    schema: VISUAL_DIFF_SCHEMA,
    schemaVersion: REPORT_SCHEMA_VERSION,
    pass: reasons.length === 0,
    ok: reasons.length === 0,
    gameId: typeof meta.gameId === 'string' && meta.gameId ? meta.gameId : null,
    label: typeof meta.label === 'string' && meta.label ? meta.label : null,
    viewport,
    images: {
      original: byteSummary(originalBytes) ,
      air: byteSummary(airBytes),
      overlay: overlaySummary,
    },
    summary,
    grid: diff ? diff.grid : null,
    topRegions: diff && Array.isArray(diff.topRegions) ? diff.topRegions.map((t) => ({ ...t })) : [],
    tiles: diff && Array.isArray(diff.tiles) ? diff.tiles.map((t) => ({ ...t })) : [],
    mask: diff && isObjectLike(diff.mask)
      ? {
        regions: Array.isArray(diff.mask.regions) ? diff.mask.regions.map((r) => ({ ...r, visible: { ...r.visible } })) : [],
        maskedPixels: diff.mask.maskedPixels ?? 0,
        maskedDiffPixels: diff.mask.maskedDiffPixels ?? 0,
      }
      : { regions: [], maskedPixels: 0, maskedDiffPixels: 0 },
    capture: isObjectLike(meta.capture) ? meta.capture : null,
    notes: typeof meta.notes === 'string' && meta.notes ? meta.notes : null,
    reasons,
  };
}

/**
 * Build the self-contained HTML report. Embeds original, AIR and diff-overlay
 * PNGs (base64 data URIs), a summary table, the top-regions table and a
 * hotspot tile grid. `input`: same shape as `buildVisualDiffReport` plus
 * `overlayBytes` (precomputed overlay PNG, wins over recomputation) — when
 * neither overlay bytes nor both images are available the overlay panel
 * records `overlay unavailable` instead of fabricating pixels.
 */
export function buildVisualDiffHtmlReport(input = {}) {
  const src = isObjectLike(input) ? input : {};
  const report = buildVisualDiffReport(src);
  const diff = isObjectLike(src.diff) ? src.diff : null;

  const dataUri = (bytes) => {
    const arr = toByteArray(bytes);
    if (!arr || arr.byteLength === 0) return null;
    return `data:image/png;base64,${Buffer.from(arr).toString('base64')}`;
  };

  let originalUri = dataUri(src.originalBytes);
  let airUri = dataUri(src.airBytes);
  let overlayUri = dataUri(src.overlayBytes);

  if (!originalUri && isObjectLike(src.original)) {
    try { originalUri = dataUri(encodeImagePng(src.original)); } catch { originalUri = null; }
  }
  if (!airUri && isObjectLike(src.air)) {
    try { airUri = dataUri(encodeImagePng(src.air)); } catch { airUri = null; }
  }
  if (!overlayUri && isObjectLike(src.original) && isObjectLike(src.air)) {
    try {
      const overlay = buildDiffOverlayImage(src.original, src.air, {
        tolerance: diff ? diff.tolerance : 0,
        maskRegions: diff && diff.mask ? diff.mask.regions : [],
      });
      overlayUri = dataUri(encodeImagePng(overlay));
    } catch {
      overlayUri = null;
    }
  }

  const title = report.gameId ? `AIR visual diff — ${report.gameId}` : 'AIR visual diff';
  const summary = report.summary;
  const panel = (label, uri, metaLine) => {
    const img = uri
      ? `<img alt="${escapeHtml(label)}" src="${uri}">`
      : '<div class="missing">unavailable</div>';
    return `<section><h2>${escapeHtml(label)}</h2>${img}<p class="meta">${escapeHtml(metaLine)}</p></section>`;
  };

  const summaryRows = summary
    ? [
      ['size', `${formatNumber(summary.width)}x${formatNumber(summary.height)}`],
      ['totalPixels', formatNumber(summary.totalPixels)],
      ['countedPixels', formatNumber(summary.countedPixels)],
      ['diffPixels', formatNumber(summary.diffPixels)],
      ['diffRatio', formatRatio(summary.diffRatio)],
      ['maxChannelDiff', formatNumber(summary.maxChannelDiff)],
      ['meanAbsDiff', formatRatio(summary.meanAbsDiff)],
      ['inkMass', formatRatio(summary.inkMass)],
      ['tolerance', formatNumber(summary.tolerance)],
      ['tileSize', formatNumber(summary.tileSize)],
      ['maskedPixels', formatNumber(summary.maskedPixels)],
      ['maskedDiffPixels', formatNumber(summary.maskedDiffPixels)],
      ['identical', summary.identical ? 'yes' : 'no'],
    ]
    : [['summary', 'missing']];
  const summaryHtml = summaryRows.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join('');

  const topRows = report.topRegions.length > 0
    ? report.topRegions.map((t) => [
      String(t.index), `${formatNumber(t.x)},${formatNumber(t.y)}`,
      `${formatNumber(t.width)}x${formatNumber(t.height)}`,
      formatNumber(t.diffPixels), formatRatio(t.diffRatio), formatNumber(t.maxChannelDiff),
    ].map((c) => `<td>${escapeHtml(c)}</td>`).join(''))
    : ['<td colspan="6">no differing tiles</td>'];
  const topHtml = topRows.map((r) => (r.startsWith('<td') ? `<tr>${r}</tr>` : `<tr>${r}</tr>`)).join('');

  const tiles = report.tiles;
  const maxDiff = tiles.reduce((max, t) => Math.max(max, t.diffRatio || 0), 0);
  const tileHtml = tiles.map((t) => {
    const ratio = typeof t.diffRatio === 'number' && Number.isFinite(t.diffRatio) ? t.diffRatio : 0;
    const heat = maxDiff > 0 ? Math.min(1, ratio / maxDiff) : 0;
    const bg = heat <= 0 ? '#1d2733' : `rgb(${Math.round(120 + heat * 135)},${Math.round(40 * (1 - heat) + 20)},30)`;
    const titleText = `tile ${t.index} (${t.column},${t.row}) diff ${t.diffPixels}/${t.totalPixels}`;
    return `<div class="tile" title="${escapeHtml(titleText)}" style="background:${bg}"></div>`;
  }).join('');
  const cols = report.grid && Number.isInteger(report.grid.columns) ? report.grid.columns : Math.max(1, tiles.length);

  const reasonsHtml = report.reasons.length > 0
    ? `<section><h2>Reasons</h2><ul>${report.reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul></section>`
    : '';

  const sizeLine = summary ? `${formatNumber(summary.width)}x${formatNumber(summary.height)}` : 'unknown size';
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    'body{font-family:system-ui,sans-serif;background:#0f141a;color:#e6edf3;margin:24px}',
    'h1{font-size:20px} h2{font-size:15px;margin:16px 0 8px}',
    '.panels{display:flex;gap:16px;flex-wrap:wrap} section{max-width:480px}',
    'img{max-width:480px;width:100%;border:1px solid #33404f;background:#fff}',
    '.missing{border:1px dashed #6b7a8d;padding:24px;text-align:center}',
    '.meta{color:#9fb0c3;font-size:12px;word-break:break-all}',
    'table{border-collapse:collapse;font-size:13px} th,td{border:1px solid #33404f;padding:4px 8px;text-align:left}',
    '.grid{display:grid;gap:2px;max-width:640px}',
    '.tile{aspect-ratio:1;border:1px solid #0f141a}',
    '</style>',
    '</head>',
    '<body>',
    `<h1>${escapeHtml(title)}</h1>`,
    `<p>schema ${escapeHtml(report.schema)} · pass ${escapeHtml(String(report.pass))} · ${escapeHtml(sizeLine)}</p>`,
    `<section><h2>Summary</h2><table>${summaryHtml}</table></section>`,
    '<div class="panels">',
    panel('Original', originalUri, `sha256 ${report.images.original.sha256 || 'n/a'} · ${formatNumber(report.images.original.byteLength)} B`),
    panel('AIR', airUri, `sha256 ${report.images.air.sha256 || 'n/a'} · ${formatNumber(report.images.air.byteLength)} B`),
    panel('Diff overlay', overlayUri, `sha256 ${report.images.overlay.sha256 || 'n/a'} · ${formatNumber(report.images.overlay.byteLength)} B`),
    '</div>',
    `<section><h2>Top diff regions</h2><table><tr><th>tile</th><th>origin</th><th>size</th><th>diffPixels</th><th>diffRatio</th><th>maxChannelDiff</th></tr>${topHtml}</table></section>`,
    `<section><h2>Hotspot grid (${escapeHtml(String(cols))} cols)</h2><div class="grid" style="grid-template-columns:repeat(${escapeHtml(String(cols))},1fr)">${tileHtml}</div></section>`,
    reasonsHtml,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
