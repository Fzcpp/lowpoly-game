/**
 * Visibility recall accounting: expected visible text runs vs diagnostics
 * renderedRuns. Multiset matching on normalized text so duplicates are
 * counted honestly; ordering of every returned list is deterministic.
 */

function normalizeText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.textContent === 'string') return value.textContent;
  }
  return null;
}

function extractExpected(expected) {
  if (!Array.isArray(expected)) return [];
  const out = [];
  for (const item of expected) {
    const text = normalizeText(item);
    if (text === null) continue;
    if (text === '') continue;
    out.push(text);
  }
  return out;
}

function extractRenderedTextRuns(renderedRuns) {
  if (!Array.isArray(renderedRuns)) return [];
  const out = [];
  for (const run of renderedRuns) {
    if (!run || typeof run !== 'object') continue;
    if (run.kind !== 'text') continue;
    if (typeof run.text !== 'string') continue;
    if (run.text === '') continue;
    out.push(run.text);
  }
  return out;
}

function countOccurrences(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  return counts;
}

export function computeRecall(expectedInput, renderedRunsInput) {
  const expected = extractExpected(expectedInput);
  const rendered = extractRenderedTextRuns(renderedRunsInput);
  const expectedCounts = countOccurrences(expected);
  const renderedCounts = countOccurrences(rendered);

  const keys = [...new Set([...expectedCounts.keys(), ...renderedCounts.keys()])].sort();

  let matched = 0;
  const missing = [];
  const falseExtra = [];
  for (const key of keys) {
    const e = expectedCounts.get(key) || 0;
    const r = renderedCounts.get(key) || 0;
    const shared = Math.min(e, r);
    matched += shared;
    for (let i = shared; i < e; i++) missing.push(key);
    for (let i = shared; i < r; i++) falseExtra.push(key);
  }

  const expectedTotal = expected.length;
  const recall = expectedTotal === 0 ? 1 : matched / expectedTotal;
  const precision = rendered.length === 0 ? 0 : matched / rendered.length;

  return {
    expectedTotal,
    renderedTotal: rendered.length,
    matched,
    recall,
    precision,
    missing,
    falseExtra,
    // Deterministic ordering guarantee for snapshot-style assertions.
    missingCount: missing.length,
    falseExtraCount: falseExtra.length,
  };
}

export function strictRecallPass(recallResult, thresholds = {}) {
  const reasons = [];
  if (!recallResult || typeof recallResult !== 'object') {
    return { pass: false, reasons: ['missing recall result'] };
  }
  const threshold = thresholds.threshold !== undefined ? thresholds.threshold : thresholds.minRecall;
  const maxMissing = thresholds.maxMissing !== undefined ? thresholds.maxMissing : thresholds.maxMissingCount;
  if (threshold !== undefined) {
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      reasons.push(`recall threshold must be a finite number in [0, 1], got ${threshold}`);
    } else if (typeof recallResult.recall !== 'number' || recallResult.recall < threshold) {
      reasons.push(`recall ${recallResult.recall} is below strict threshold ${threshold}`);
    }
  }
  if (maxMissing !== undefined) {
    if (!Number.isInteger(maxMissing) || maxMissing < 0) {
      reasons.push(`maxMissing must be an integer >= 0, got ${maxMissing}`);
    } else if ((recallResult.missingCount ?? (recallResult.missing ? recallResult.missing.length : 0)) > maxMissing) {
      reasons.push(`missingCount ${recallResult.missingCount} exceeds maxMissing ${maxMissing}`);
    }
  }
  if (thresholds.requireNoMissing === true && (recallResult.missingCount ?? 0) > 0) {
    reasons.push(`strict recall requires zero missing, got ${recallResult.missingCount}`);
  }
  return { pass: reasons.length === 0, reasons };
}

export function evaluateRecallGate(expectedInput, renderedRunsInput, thresholds = {}) {
  const recall = computeRecall(expectedInput, renderedRunsInput);
  const verdict = strictRecallPass(recall, thresholds);
  return { pass: verdict.pass, reasons: verdict.reasons, ...recall };
}
