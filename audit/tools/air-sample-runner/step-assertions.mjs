/**
 * Pure step-assertion generators for the air sample runner (M1253).
 *
 * Runner steps use `{ type: 'eval', expr }` returning strings capped at
 * `STEP_EVAL_RESULT_CAP = 2000` chars (run-sample.mjs). Real past bugs this
 * module exists to stop:
 *   - boxhead screenshot taken 3s after click before async GLB load finished
 *     (needed polling `html.in-game && !html.loading`, not a fixed wait);
 *   - clash `#start-battle` zero-size box clicked at a fabricated centre.
 *
 * These helpers RETURN runner step objects / compact eval expression
 * strings; they never modify run-sample.mjs and never touch Chrome. Every
 * generated expression is self-contained IIFE-safe (no reliance on outer
 * lexical vars), wrapped in try/catch returning a compact error code, and
 * sized to stay < 1700 chars (margin under the 2000 cap) even on
 * pathological DOMs. Legend/tag mapping for button rects is emitted
 * Node-side (`buttonRectLegend`), never inside the capped JSON.
 *
 * Eval binding (M978): expressions run with
 * `(boot, document, gameWindow, win, getComputedStyle)` where `document`
 * is the game's virtual document and `window` stays the host globalThis.
 * The expressions therefore resolve the game document defensively from
 * `document` first, then the `window.__airSampleBoot` ladder — same
 * fallback order as run-sample's selector probe.
 */

export const STEP_ASSERTION_RESULT_CAP = 1700;
export const BUTTON_RECT_MAX_SELECTORS = 20;
export const POLL_UNTIL_DEFAULT_TIMEOUT_MS = 15000;
export const POLL_UNTIL_DEFAULT_INTERVAL_MS = 200;
export const POLL_UNTIL_MAX_TIMEOUT_MS = 120000;
export const POLL_UNTIL_MAX_INTERVAL_MS = 5000;
export const POLL_UNTIL_MAX_EXPR_CHARS = 18000;

const LEGEND_SELECTOR_CAP = 120;
const BOOT_CLASS_CAP = 12;
const BOOT_CLASS_CHARS = 24;
const OVERFLOW_MAX_ROWS = 40;
const OVERFLOW_ID_CHARS = 24;
const OVERFLOW_TEXT_TAGS = new Set(['SPAN', 'P', 'DIV', 'BUTTON', 'LI', 'TD', 'LABEL', 'A', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

function safeFiniteNumber(value, fallback) {
  let n;
  try {
    n = typeof value === 'number' ? value : Number(value);
  } catch {
    return fallback;
  }
  return Number.isFinite(n) ? n : fallback;
}

function clampPollMs(value, fallback, min, max) {
  const n = safeFiniteNumber(value, NaN);
  if (!Number.isFinite(n)) return fallback;
  const t = Math.trunc(n);
  if (t < min) return fallback;
  return Math.min(t, max);
}

/**
 * Node-side legend for `buttonRectCheckExpr` rows: `[{tag:'b0', selector}, ...]`
 * in input order, capped at `BUTTON_RECT_MAX_SELECTORS` entries with each
 * selector truncated to `LEGEND_SELECTOR_CAP` chars. Non-string entries are
 * stringified best-effort; junk input yields `[]`. Never throws.
 */
export function buttonRectLegend(selectors) {
  const list = Array.isArray(selectors) ? selectors : [];
  const out = [];
  for (let i = 0; i < list.length && out.length < BUTTON_RECT_MAX_SELECTORS; i += 1) {
    let sel = '';
    try { sel = typeof list[i] === 'string' ? list[i] : String(list[i] ?? ''); } catch { sel = ''; }
    out.push({ tag: `b${out.length}`, selector: sel.slice(0, LEGEND_SELECTOR_CAP) });
  }
  return out;
}

/**
 * Poll until a JS expression is truthy, as ordered runner steps:
 * `[eval, wait, eval, wait, ..., eval]` in the real run-sample schema
 * (`{type:'eval', expr}` / `{type:'wait', ms}` — no `op` field).
 *
 * The first eval runs immediately (the boxhead GLB bug was a fixed 3s
 * sleep); subsequent evals are separated by `intervalMs` waits. Total
 * scheduled wait never exceeds `timeoutMs` (default 15000) and each wait
 * clamps to [1, 5000] and the runner's STEP_WAIT_MAX_MS doctrine. Options:
 * `{ timeoutMs = 15000, intervalMs = 200, label }`. `label` is embedded as
 * a bounded trailing comment so failures are attributable. Empty/non-string
 * expressions poll a harmless `false` (still bounded, still sanitises).
 * Each poll eval wraps the user expression in try/catch (`"1"`/`"0"`), so a
 * not-yet-ready DOM (e.g. `documentElement` still null) reads falsy instead
 * of failing the step across the CDP boundary. Never throws on hostile
 * input. Note: runner steps are a fixed ordered sequence, so polling runs
 * the full bounded schedule; consumers read the final eval result.
 */
export function pollUntilStep(expression, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const timeoutMs = clampPollMs(opts.timeoutMs, POLL_UNTIL_DEFAULT_TIMEOUT_MS, 1, POLL_UNTIL_MAX_TIMEOUT_MS);
  const intervalMs = clampPollMs(opts.intervalMs, POLL_UNTIL_DEFAULT_INTERVAL_MS, 1, POLL_UNTIL_MAX_INTERVAL_MS);
  let expr = typeof expression === 'string' && expression.trim().length > 0
    ? expression.slice(0, POLL_UNTIL_MAX_EXPR_CHARS)
    : 'false';
  let label = '';
  try { label = typeof opts.label === 'string' ? opts.label.replace(/[\r\n]+/g, ' ').slice(0, 60) : ''; } catch { label = ''; }
  if (label) expr = `${expr} /* pollUntil:${label} */`;
  const pollExpr = `JSON.stringify((() => { try { return ((${expr})) ? "1" : "0"; } catch (e) { return "0"; } })())`;
  const polls = Math.max(1, Math.ceil(timeoutMs / intervalMs));
  const steps = [];
  for (let i = 0; i < polls; i += 1) {
    steps.push({ type: 'eval', expr: pollExpr });
    if (i < polls - 1) steps.push({ type: 'wait', ms: intervalMs });
  }
  return steps;
}

// Shared page-side document ladder (virtual doc first, host last). Kept as
// a fixed string so every generated expression stays self-contained.
const DOC_LADDER = [
  '  let doc = null;',
  '  try {',
  '    const b = (typeof boot !== "undefined" && boot) || (window && window.__airSampleBoot) || null;',
  '    const gw = b && b.window && typeof b.window === "object" ? b.window : (typeof gameWindow !== "undefined" && gameWindow && typeof gameWindow === "object" ? gameWindow : null);',
  '    if (typeof document !== "undefined" && document && typeof document.querySelector === "function") doc = document;',
  '    if (!doc && gw && gw.document) doc = gw.document;',
  '    if (!doc && b && b.webhost && b.webhost.document) doc = b.webhost.document;',
  '    if (!doc && b && b.webhost && b.webhost.window && b.webhost.window.document) doc = b.webhost.window.document;',
  '    if (!doc && window && window.document) doc = window.document;',
  '  } catch (e) { doc = null; }',
].join('\n');

/**
 * Single JS expression string for a compact button-rect check. Returns
 * `{"b":[[x,y,w,h,disp],...]}` (JSON string) with fixed short keys, coords
 * rounded to ints, one row per selector (max 20, input order — see
 * `buttonRectLegend` for the b0.. mapping). Missing/zero-size/throwing
 * elements degrade to compact rows (`[0,0,0,0,'']`, `'none'` when computed
 * display says so); the whole expression never throws and its JSON result
 * stays < 1700 chars for <= 20 selectors regardless of selector length or
 * rect magnitude (selectors are staged as a JSON array literal capped at
 * 20 short entries node-side... actually long selectors are truncated
 * node-side to 80 chars each before embedding; rows carry ints only).
 */
export function buttonRectCheckExpr(selectors) {
  const legend = buttonRectLegend(selectors);
  const staged = legend.map((e) => e.selector.slice(0, 80));
  const stagedJson = JSON.stringify(staged);
  const lines = [
    'JSON.stringify((() => {',
    DOC_LADDER,
    '  const sels = ' + stagedJson + ';',
    '  const out = [];',
    '  function dispOf(el) {',
    '    try {',
    '      if (typeof getComputedStyle === "function") { const cs = getComputedStyle(el); if (cs && typeof cs.display === "string") return cs.display.slice(0, 12); }',
    '    } catch (e) { /* fall through */ }',
    '    try { if (el && el.style && typeof el.style.display === "string" && el.style.display) return el.style.display.slice(0, 12); } catch (e) { /* fall through */ }',
    '    return "";',
    '  }',
    '  for (let i = 0; i < sels.length; i += 1) {',
    '    let el = null;',
    '    try { el = doc && typeof doc.querySelector === "function" ? doc.querySelector(sels[i]) : null; } catch (e) { el = null; }',
    '    if (!el) { out.push([0, 0, 0, 0, ""]); continue; }',
    '    let x = 0, y = 0, w = 0, h = 0;',
    '    try {',
    '      if (typeof el.getBoundingClientRect === "function") {',
    '        const r = el.getBoundingClientRect();',
    '        if (r) { x = Math.round(Number(r.left) || 0); y = Math.round(Number(r.top) || 0); w = Math.round(Number(r.width) || 0); h = Math.round(Number(r.height) || 0); }',
    '      }',
    '    } catch (e) { x = 0; y = 0; w = 0; h = 0; }',
    '    if (!(w > 0) || !(h > 0)) {',
    '      try { w = Math.round(Number(el.clientWidth) || 0); } catch (e) { w = 0; }',
    '      try { h = Math.round(Number(el.clientHeight) || 0); } catch (e) { h = 0; }',
    '    }',
    '    out.push([x, y, w, h, dispOf(el)]);',
    '  }',
    '  return { b: out };',
    '})())',
  ];
  return lines.join('\n');
}

/**
 * Compact boot summary expression: JSON `{"m":mode,"e":errors,"f":frames,
 * "c":[classes]}` read from `window.__airSampleBoot` diagnostics (falling
 * back to `boot` binding / `window.__airSample`), mode from
 * `diagnostics.mode` or `boot.mode`, errors from `diagnostics.errors.length`,
 * frames preferring webgl2-3d evidence (`sharedGlFrames` then
 * `sharedGlPresentedFrames`, then `renderedFrames`), classes from the game
 * document's `documentElement.classList`. Missing/throwing sources stay
 * `null` (never fabricated); class list is truncated to a bounded prefix
 * so the result stays < 1700 chars. Never throws.
 */
export function bootSummaryExpr() {
  const lines = [
    'JSON.stringify((() => {',
    DOC_LADDER,
    '  function num(v) { return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null; }',
    '  let mode = null, errs = null, frames = null, diag = null, b2 = null;',
    '  try { b2 = (typeof boot !== "undefined" && boot) || (window && window.__airSampleBoot) || null; } catch (e) { b2 = null; }',
    '  try {',
    '    if (b2 && typeof b2.getDiagnostics === "function") diag = b2.getDiagnostics();',
    '  } catch (e) { diag = null; }',
    '  try {',
    '    if (!diag && window && window.__airSample && window.__airSample.diagnostics) diag = window.__airSample.diagnostics;',
    '  } catch (e) { /* keep null */ }',
    '  try {',
    '    if (diag && diag.frames && typeof diag.frames === "object") {',
    '      const f = diag.frames;',
    '      frames = num(f.sharedGlFrames);',
    '      if (frames === null) frames = num(f.sharedGlPresentedFrames);',
    '      if (frames === null) frames = num(f.renderedFrames);',
    '    }',
    '  } catch (e) { frames = null; }',
    '  try { mode = diag && typeof diag.mode === "string" && diag.mode ? diag.mode.slice(0, 32) : null; } catch (e) { mode = null; }',
    '  try { if (mode === null && b2 && typeof b2.mode === "string" && b2.mode) mode = b2.mode.slice(0, 32); } catch (e) { /* keep */ }',
    '  try { errs = diag && Array.isArray(diag.errors) ? diag.errors.length : null; } catch (e) { errs = null; }',
    '  try {',
    '    if (errs === null && window && window.__airSample && typeof window.__airSample.runtimeErrorCount === "number") errs = num(window.__airSample.runtimeErrorCount);',
    '  } catch (e) { /* keep */ }',
    '  const classes = [];',
    '  try {',
    '    const de = doc && doc.documentElement ? doc.documentElement : null;',
    '    const cl = de ? de.classList : null;',
    '    if (cl && typeof cl.length === "number") {',
    '      const n = Math.min(cl.length, ' + BOOT_CLASS_CAP + ');',
    '      for (let i = 0; i < n; i += 1) { try { const v = cl[i]; if (typeof v === "string" && v) classes.push(v.slice(0, ' + BOOT_CLASS_CHARS + ')); } catch (e) { break; } }',
    '    } else if (cl && typeof cl.forEach === "function") {',
    '      cl.forEach((v) => { if (classes.length < ' + BOOT_CLASS_CAP + ' && typeof v === "string" && v) classes.push(v.slice(0, ' + BOOT_CLASS_CHARS + ')); });',
    '    }',
    '  } catch (e) { /* classes stay [] */ }',
    '  return { m: mode, e: errs, f: frames, c: classes };',
    '})())',
  ];
  return lines.join('\n');
}

/**
 * Compact text-overflow scan: JSON array of `[idOrTag, dx, dy]` rows for
 * text elements whose `scrollWidth/clientWidth` (or scrollHeight) exceeds
 * their client box, or whose bounding box exceeds their parent's box.
 * `selector` scopes the scan to that container's subtree (descendants);
 * without one the whole game document is scanned best-effort. A missing
 * container degrades to `[]` (never throws). Rows are capped (count and id
 * length) so the result stays < 1700 chars even with 2000 elements.
 */
export function airLayoutTextOverflowExpr(selector) {
  const hasSel = typeof selector === 'string' && selector.length > 0;
  const selJson = hasSel ? JSON.stringify(selector.slice(0, 200)) : 'null';
  const tagList = [...OVERFLOW_TEXT_TAGS].map((t) => JSON.stringify(t)).join(',');
  const lines = [
    'JSON.stringify((() => {',
    DOC_LADDER,
    '  const rootSel = ' + selJson + ';',
    '  const textTags = new Set([' + tagList + ']);',
    '  function tagOf(el) { try { return typeof el.tagName === "string" ? el.tagName.toUpperCase() : ""; } catch (e) { return ""; } }',
    '  function rectOf(el) {',
    '    try { if (el && typeof el.getBoundingClientRect === "function") { const r = el.getBoundingClientRect(); if (r) return r; } } catch (e) { return null; }',
    '    return null;',
    '  }',
    '  function collect(root) {',
    '    const out = [];',
    '    try {',
    '      const all = root && typeof root.querySelectorAll === "function" ? root.querySelectorAll("*") : null;',
    '      if (all && typeof all.length === "number" && all.length > 0) { for (let i = 0; i < all.length; i += 1) out.push(all[i]); return out; }',
    '      if (all && typeof all.forEach === "function") { all.forEach((el) => out.push(el)); if (out.length > 0) return out; }',
    '    } catch (e) { /* fall through to the child walk */ }',
    '    // Fallback for element scopes without querySelectorAll (virtual docs):',
    '    // bounded depth-first walk over children (incl. the scope element).',
    '    try {',
    '      const stack = root ? [root] : [];',
    '      let seen = 0;',
    '      while (stack.length > 0 && seen < 5000) {',
    '        const cur = stack.pop();',
    '        seen += 1;',
    '        if (cur && cur !== root) out.push(cur);',
    '        const kids = cur && cur.children && typeof cur.children.length === "number" ? cur.children : null;',
    '        if (kids) for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);',
    '      }',
    '    } catch (e) { /* bounded best-effort */ }',
    '    return out;',
    '  }',
    '  let scope = doc;',
    '  if (rootSel !== null) {',
    '    try { scope = doc && typeof doc.querySelector === "function" ? doc.querySelector(rootSel) : null; } catch (e) { scope = null; }',
    '    if (!scope) return [];',
    '  }',
    '  const els = collect(scope);',
    '  const rows = [];',
    '  for (let i = 0; i < els.length && rows.length < ' + OVERFLOW_MAX_ROWS + '; i += 1) {',
    '    const el = els[i];',
    '    if (!el || el.nodeType !== 1) continue;',
    '    const tag = tagOf(el);',
    '    if (!textTags.has(tag)) continue;',
    '    let dx = 0, dy = 0;',
    '    try { dx = Math.max(0, Math.round((Number(el.scrollWidth) || 0) - (Number(el.clientWidth) || 0))); } catch (e) { dx = 0; }',
    '    try { dy = Math.max(0, Math.round((Number(el.scrollHeight) || 0) - (Number(el.clientHeight) || 0))); } catch (e) { dy = 0; }',
    '    let parentBoxOver = false;',
    '    try {',
    '      const par = el.parentElement || null;',
    '      const r = rectOf(el); const pr = par ? rectOf(par) : null;',
    '      if (r && pr) {',
    '        const overR = (Number(r.right) || 0) - (Number(pr.right) || 0);',
    '        const overB = (Number(r.bottom) || 0) - (Number(pr.bottom) || 0);',
    '        if (overR > 1) { dx = Math.max(dx, Math.round(overR)); parentBoxOver = true; }',
    '        if (overB > 1) { dy = Math.max(dy, Math.round(overB)); parentBoxOver = true; }',
    '      }',
    '    } catch (e) { /* keep scroll signal */ }',
    '    if (dx > 1 || dy > 1 || parentBoxOver) {',
    '      let key = "";',
    '      try { key = typeof el.id === "string" && el.id ? el.id.slice(0, ' + OVERFLOW_ID_CHARS + ') : tag.toLowerCase().slice(0, ' + OVERFLOW_ID_CHARS + '); } catch (e) { key = tag.toLowerCase(); }',
    '      rows.push([key, dx, dy]);',
    '    }',
    '  }',
    '  return rows;',
    '})())',
  ];
  return lines.join('\n');
}
