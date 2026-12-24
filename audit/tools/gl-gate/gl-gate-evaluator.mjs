// M101 GL hard-gate evaluator (docs/06 §2.3, §5.3–§5.4).
// Pure JS, zero node:* imports, zero DOM access: safe to import from Node or execute inside a browser page.

export const GL_GATE_THRESHOLDS = Object.freeze({
  battleNoBackdrop: 40,
  battleTwoLiveBackdrop: 120,
  deckScrollPrebaked: 45,
  deckScrollLive: 100,
});

export const GL_GATE_SCENARIO_ALIASES = Object.freeze({
  battleNoBackdrop: ['battleNoBackdrop', 'battle-no-backdrop', 'glDrawBattleNoBackdrop', 'battle', 'noBackdropBattle'],
  battleTwoLiveBackdrop: [
    'battleTwoLiveBackdrop',
    'battleTwoBackdrops',
    'battle-two-live-backdrop',
    'battle-two-backdrops',
    'battle-2-backdrops',
    'twoBackdrops',
  ],
  deckScrollPrebaked: [
    'deckScrollPrebaked',
    'scrollPrebakedBackdrop',
    'deckScrollPrebakedBackdrop',
    'deck-scroll-prebaked',
    'scroll-prebaked-backdrop',
  ],
  deckScrollLive: [
    'deckScrollLive',
    'scrollLiveBackdrop',
    'deckScrollLiveBackdrop',
    'deck-scroll-live',
    'scroll-live-backdrop',
  ],
});

// Fields that MUST be present as non-negative integers on every record before any gate may pass.
export const REQUIRED_COUNTER_FIELDS = Object.freeze([
  'glDrawCallsUi',
  'glDrawCallsDirect',
  'glDrawCallsBuildRun',
  'otherUiBucket',
  'irGlDrawCallsBatch',
  'irGlDrawCallsSlot',
  'irGlDrawCallsBackdrop',
  'irGlDrawCallsText',
  'otherIrPass',
  'irGlDrawCallsUi',
  'otherDrawCalls',
  'allGlDrawCalls',
  'fboBindCalls',
  'fboSwitches',
  'redundantFboBinds',
  'programSwitches',
  'useProgramCalls',
  'uniformCalls',
  'instancesDrawnTotal',
]);

const OPTIONAL_NONNEG_INT_FIELDS = Object.freeze([
  'instanceDrawCalls',
  'nonInstancedDrawCallsUi',
  'instanceBufferUploads',
  'texUploadCalls',
  'texUploadPixels',
  'resolveBlitCalls',
  'readPixelsCalls',
  'programSwitches',
]);

const DEFAULT_MIN_UI_FRAMES = 1;
const DEFAULT_STAT_RULE = 'mean-and-median';
const VALID_STAT_RULES = new Set(['mean-and-median', 'mean', 'median']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function median(sortedValues) {
  const n = sortedValues.length;
  if (n === 0) return null;
  const mid = n >> 1;
  return (n & 1) === 1 ? sortedValues[mid] : (sortedValues[mid - 1] + sortedValues[mid]) / 2;
}

function summarizeNumbers(values) {
  if (!values.length) return { count: 0, mean: null, median: null, max: null, sum: 0 };
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) sum += values[i];
  const sorted = values.slice().sort((a, b) => a - b);
  return {
    count: values.length,
    mean: sum / values.length,
    median: median(sorted),
    max: sorted[sorted.length - 1],
    sum,
  };
}

function parseJsonCandidate(input, reasonCodes, label) {
  if (typeof input === 'string') {
    try {
      return JSON.parse(input);
    } catch {
      reasonCodes.push('json-parse-failed:' + label);
      return null;
    }
  }
  return input;
}

function normalizeWindowInfo(options) {
  const opts = isPlainObject(options) ? options : {};
  const nested = isPlainObject(opts.windowInfo) ? opts.windowInfo : (isPlainObject(opts.window) ? opts.window : {});
  const pick = (key) => {
    if (Object.prototype.hasOwnProperty.call(opts, key)) return opts[key];
    return nested[key];
  };
  return {
    windowValid: pick('windowValid'),
    chromeLockHeld: pick('chromeLockHeld'),
    uiPassDepthBalanced: pick('uiPassDepthBalanced'),
    wrapperLosslessPass: pick('wrapperLosslessPass'),
  };
}

function validateWindowInfo(win, reasonCodes) {
  // Strict: missing flags (undefined) are just as invalid as false or 0.
  if (win.windowValid !== true) reasonCodes.push('window-valid-not-true');
  if (win.chromeLockHeld !== true) reasonCodes.push('chrome-lock-not-held');
  if (win.uiPassDepthBalanced !== true) {
    reasonCodes.push('window-ui-pass-depth-unbalanced');
    reasonCodes.push('ui-pass-depth-not-zero');
  }
  if (win.wrapperLosslessPass !== true) reasonCodes.push('wrapper-lossless-not-pass');
}

function resolveThresholds(options, reasonCodes, invalidReasonCodes) {
  const opts = isPlainObject(options) ? options : {};
  const custom = isPlainObject(opts.thresholds) ? opts.thresholds : {};
  const effective = {};
  for (const key of Object.keys(GL_GATE_THRESHOLDS)) {
    const def = GL_GATE_THRESHOLDS[key];
    if (!Object.prototype.hasOwnProperty.call(custom, key)) {
      effective[key] = def;
      continue;
    }
    const raw = custom[key];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      reasonCodes.push('invalid-threshold-override:' + key);
      invalidReasonCodes.push('invalid-threshold-override:' + key);
      effective[key] = def;
    } else if (raw > def) {
      // Loosening attempts are rejected AND clamped down to the official ceiling.
      reasonCodes.push('threshold-loosening-attempt:' + key);
      invalidReasonCodes.push('threshold-loosening-attempt:' + key);
      effective[key] = def;
    } else {
      effective[key] = raw;
    }
  }
  return effective;
}

function collectScenarioFrames(records, scenarioKey, reasonCodes) {
  // Accepted shapes:
  // 1) [frameRecord, ...]                       -> applies to scenarioKey passed via options.scenario (or evaluated for all scenarios)
  // 2) { battleNoBackdrop: [...], ... }         -> scenario map (arrays or JSON strings of arrays)
  // 3) { records: [...], windowValid, ... }     -> envelope object carrying records
  // 4) JSON string of any of the above
  const parseReasons = [];
  const root = parseJsonCandidate(records, parseReasons, 'records');
  reasonCodes.push(...parseReasons);
  if (root === null || root === undefined) return { kind: 'missing', scenarios: {} };

  if (Array.isArray(root)) {
    return { kind: 'flat', records: root };
  }
  if (!isPlainObject(root)) {
    reasonCodes.push('records-invalid-shape');
    return { kind: 'invalid', scenarios: {} };
  }

  if (Array.isArray(root.records) || typeof root.records === 'string') {
    const parsed = parseJsonCandidate(root.records, parseReasons, 'records.records');
    reasonCodes.push(...parseReasons);
    if (Array.isArray(parsed)) return { kind: 'flat', records: parsed };
    if (isPlainObject(parsed)) return extractScenarioMap(parsed, parseReasons);
  }
  return extractScenarioMap(root, reasonCodes);
}

function extractScenarioMap(obj, reasonCodes) {
  const out = {};
  let matched = 0;
  for (const [canonical, aliases] of Object.entries(GL_GATE_SCENARIO_ALIASES)) {
    for (const alias of aliases) {
      if (Object.prototype.hasOwnProperty.call(obj, alias)) {
        const val = parseJsonCandidate(obj[alias], reasonCodes, 'scenario.' + alias);
        if (Array.isArray(val)) {
          out[canonical] = val;
          matched += 1;
          break;
        }
        if (isPlainObject(val) && Array.isArray(val.records)) {
          out[canonical] = val.records;
          matched += 1;
          break;
        }
      }
    }
  }
  if (matched > 0) return { kind: 'map', scenarios: out };

  // Check whether object itself looks like a single frame record.
  if (Object.prototype.hasOwnProperty.call(obj, 'glDrawCallsUi') || Object.prototype.hasOwnProperty.call(obj, 'allGlDrawCalls')) {
    return { kind: 'flat', records: [obj] };
  }
  reasonCodes.push('records-invalid-shape');
  return { kind: 'invalid', scenarios: {} };
}

function validateFrameRecord(raw, index, contextReasons, invalidReasonCodes, opts) {
  const frameReasons = [];
  const rec = parseJsonCandidate(raw, frameReasons, 'frame[' + index + ']');
  contextReasons.push(...frameReasons);
  if (!isPlainObject(rec)) {
    frameReasons.push('record-not-object');
  }

  // Per-frame window / lock override attempts are ignored for gating and flagged.
  const perFrameFlags = {};
  if (isPlainObject(rec)) {
    if (Object.prototype.hasOwnProperty.call(rec, 'windowValid')) {
      perFrameFlags.hasWindowValid = true;
      if (rec.windowValid !== true) frameReasons.push('frame-window-valid-false');
    }
    if (Object.prototype.hasOwnProperty.call(rec, 'uiPassDepth')) {
      if (rec.uiPassDepth !== 0) frameReasons.push('ui-pass-depth-not-zero');
    }
    if (Object.prototype.hasOwnProperty.call(rec, 'uiPassDepthBalanced') && rec.uiPassDepthBalanced !== true) {
      frameReasons.push('ui-pass-depth-not-zero');
    }
    if (rec.gl !== undefined && isPlainObject(rec.gl) && rec.glDrawCallsUi === undefined) {
      // Support { gl: { ...counters }, uiPassDepth: 0 } records while still requiring all fields.
      return finalizeValidation(Object.assign({}, rec.gl, {
        uiPassDepth: rec.uiPassDepth !== undefined ? rec.uiPassDepth : 0,
      }), index, contextReasons, invalidReasonCodes, opts, frameReasons, perFrameFlags);
    }
  }
  return finalizeValidation(rec, index, contextReasons, invalidReasonCodes, opts, frameReasons, perFrameFlags);
}

function finalizeValidation(rec, index, contextReasons, invalidReasonCodes, opts, frameReasons, perFrameFlags) {
  const reasons = frameReasons;
  if (!isPlainObject(rec)) {
    return { valid: false, index, reasons: reasons.length ? reasons : ['record-not-object'], record: null, contextInvalid: true };
  }

  let contextInvalid = false;
  for (const r of reasons) {
    if (r === 'record-not-object' || r === 'json-parse-failed:frame[' + index + ']') contextInvalid = true;
  }

  for (const field of REQUIRED_COUNTER_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(rec, field) || rec[field] === undefined || rec[field] === null) {
      reasons.push('missing-field:' + field);
      contextInvalid = true;
    } else if (!isNonNegativeInt(rec[field])) {
      reasons.push('non-integer-or-negative-field:' + field);
      contextInvalid = true;
    }
  }
  for (const field of OPTIONAL_NONNEG_INT_FIELDS) {
    if (rec[field] !== undefined && !isNonNegativeInt(rec[field])) {
      reasons.push('non-integer-or-negative-field:' + field);
      contextInvalid = true;
    }
  }
  if (contextInvalid) {
    return { valid: false, index, reasons: Array.from(new Set(reasons)), record: null, contextInvalid: true };
  }

  const instanceDrawCalls = rec.instanceDrawCalls !== undefined ? rec.instanceDrawCalls : null;

  // Cross-field identities (docs/06 §5.3).
  if (rec.allGlDrawCalls !== rec.glDrawCallsUi + rec.otherDrawCalls) {
    reasons.push('identity-total-draw-mismatch');
    invalidReasonCodes.push('identity-total-draw-mismatch@' + index);
  }
  if (rec.glDrawCallsUi !== rec.glDrawCallsDirect + rec.glDrawCallsBuildRun + rec.otherUiBucket) {
    reasons.push('identity-ui-subbuckets-mismatch');
    invalidReasonCodes.push('identity-ui-subbuckets-mismatch@' + index);
  }
  if (rec.irGlDrawCallsUi !== rec.irGlDrawCallsBatch + rec.irGlDrawCallsSlot
    + rec.irGlDrawCallsBackdrop + rec.irGlDrawCallsText + rec.otherIrPass) {
    reasons.push('identity-ir-subbuckets-mismatch');
    invalidReasonCodes.push('identity-ir-subbuckets-mismatch@' + index);
  }
  if (rec.irGlDrawCallsUi > rec.glDrawCallsUi) {
    reasons.push('identity-ir-ui-exceeds-total-ui');
    invalidReasonCodes.push('identity-ir-ui-exceeds-total-ui@' + index);
  }

  // FBO & program consistency.
  if (rec.fboSwitches > rec.fboBindCalls || rec.redundantFboBinds > rec.fboBindCalls
    || rec.fboBindCalls !== rec.fboSwitches + rec.redundantFboBinds) {
    reasons.push('fbo-bind-partition-mismatch');
  }
  if (rec.programSwitches > rec.useProgramCalls) {
    reasons.push('program-switches-exceed-calls');
  }

  // Instance count vs draw count consistency:
  // - instancesDrawnTotal > 0 implies instanceDrawCalls > 0
  // - instanceDrawCalls <= glDrawCallsUi + otherDrawCalls (= allGlDrawCalls)
  // - instancesDrawnTotal >= instanceDrawCalls when instanceCount >= 1 per instanced draw
  if (instanceDrawCalls !== null) {
    if (rec.instancesDrawnTotal > 0 && instanceDrawCalls === 0) {
      reasons.push('instances-without-instance-draw-calls');
      invalidReasonCodes.push('instances-without-instance-draw-calls@' + index);
    }
    if (instanceDrawCalls > rec.allGlDrawCalls) {
      reasons.push('instance-draw-calls-exceed-total-draw-calls');
      invalidReasonCodes.push('instance-draw-calls-exceed-total-draw-calls@' + index);
    }
    if (instanceDrawCalls > 0 && rec.instancesDrawnTotal < instanceDrawCalls) {
      reasons.push('instances-drawn-less-than-instance-draw-calls');
      invalidReasonCodes.push('instances-drawn-less-than-instance-draw-calls@' + index);
    }
  } else if (rec.instancesDrawnTotal > 0 && rec.allGlDrawCalls === 0) {
    reasons.push('instances-without-draw-calls');
    invalidReasonCodes.push('instances-without-draw-calls@' + index);
  }
  if (rec.nonInstancedDrawCallsUi !== undefined && rec.nonInstancedDrawCallsUi > rec.glDrawCallsUi) {
    reasons.push('non-instanced-ui-draws-exceed-ui-draws');
    invalidReasonCodes.push('non-instanced-ui-draws-exceed-ui-draws@' + index);
  }

  if (opts.requireUiPassDepthField === true && !Object.prototype.hasOwnProperty.call(rec, 'uiPassDepth')) {
    reasons.push('missing-field:uiPassDepth');
    invalidReasonCodes.push('missing-field:uiPassDepth@' + index);
  }

  return {
    valid: reasons.length === 0,
    index,
    reasons: Array.from(new Set(reasons)),
    record: rec,
    contextInvalid: contextInvalid || reasons.some((r) => r.startsWith('identity-')),
    perFrameFlags,
  };
}

function resolveRecordSetForScenario(collected, scenarioKey, options, reasons) {
  const opts = isPlainObject(options) ? options : {};
  if (collected.kind === 'flat') {
    const explicitScenario = typeof opts.scenario === 'string' ? opts.scenario : null;
    if (explicitScenario && explicitScenario !== scenarioKey) {
      // Only evaluate the explicitly requested scenario for a flat record list.
      if (explicitScenario !== scenarioKey) return null;
    }
    return collected.records;
  }
  if (collected.kind === 'map') {
    if (Object.prototype.hasOwnProperty.call(collected.scenarios, scenarioKey)) {
      return collected.scenarios[scenarioKey];
    }
    return null;
  }
  return null;
}

function evaluateOneScenario(scenarioKey, scenarioRecords, win, thresholds, globalReasons, options) {
  const scenarioReasons = globalReasons.slice();
  const invalidReasonCodes = [];
  const limit = thresholds[scenarioKey];
  const opts = isPlainObject(options) ? options : {};
  const minUiFrames = isNonNegativeInt(opts.minUiFrames) && opts.minUiFrames >= 1 ? opts.minUiFrames : DEFAULT_MIN_UI_FRAMES;

  let statRule = typeof opts.statRule === 'string' ? opts.statRule : DEFAULT_STAT_RULE;
  if (!VALID_STAT_RULES.has(statRule)) {
    invalidReasonCodes.push('invalid-stat-rule:' + String(opts.statRule));
    scenarioReasons.push('invalid-stat-rule');
    statRule = DEFAULT_STAT_RULE;
  }

  if (!Array.isArray(scenarioRecords) || scenarioRecords.length === 0) {
    scenarioReasons.push(scenarioRecords === undefined ? 'scenario-missing' : 'empty-records');
    invalidReasonCodes.push('empty-records');
  }

  const allUiValues = [];
  const allUiInstanceValues = [];
  const totalUiValues = [];
  const validatedSummaries = [];
  let invalidFrameCount = 0;
  const invalidFrameReasonSet = new Set();
  let contextInvalid = false;
  let nonUiFrames = 0;

  if (Array.isArray(scenarioRecords)) {
    for (let i = 0; i < scenarioRecords.length; i += 1) {
      const v = validateFrameRecord(scenarioRecords[i], i, [], [], opts);
      if (!v.valid || !v.record) {
        invalidFrameCount += 1;
        contextInvalid = contextInvalid || v.contextInvalid;
        for (const r of v.reasons) {
          invalidFrameReasonSet.add(r);
          // Missing/NaN/identity-breaking frames poison the whole scenario (fail-closed, never skipped).
          if (r.startsWith('missing-field:') || r.startsWith('non-integer-or-negative-field')
            || r.startsWith('identity-') || r === 'record-not-object'
            || r === 'ui-pass-depth-not-zero') {
            contextInvalid = true;
          }
        }
        continue;
      }
      const rec = v.record;
      if (rec.uiPassDepth !== undefined && rec.uiPassDepth !== 0) {
        contextInvalid = true;
        invalidFrameReasonSet.add('ui-pass-depth-not-zero');
        continue;
      }
      if (rec.glDrawCallsUi > 0) {
        allUiValues.push(rec.glDrawCallsUi);
        allUiInstanceValues.push(rec.instancesDrawnTotal);
      } else {
        nonUiFrames += 1;
      }
      totalUiValues.push(rec.glDrawCallsUi);
      validatedSummaries.push({
        index: i,
        glDrawCallsUi: rec.glDrawCallsUi,
        glDrawCallsDirect: rec.glDrawCallsDirect,
        glDrawCallsBuildRun: rec.glDrawCallsBuildRun,
        irGlDrawCallsUi: rec.irGlDrawCallsUi,
        otherDrawCalls: rec.otherDrawCalls,
        allGlDrawCalls: rec.allGlDrawCalls,
        instancesDrawnTotal: rec.instancesDrawnTotal,
      });
    }
  }

  for (const r of invalidFrameReasonSet) {
    if (r === 'ui-pass-depth-not-zero') scenarioReasons.push('ui-pass-depth-not-zero');
    else scenarioReasons.push('invalid-frame:' + r);
    invalidReasonCodes.push(r);
  }

  const stats = summarizeNumbers(allUiValues);
  const instanceStats = summarizeNumbers(allUiInstanceValues);
  const totalFrameStats = summarizeNumbers(totalUiValues);

  const hasData = stats.count >= minUiFrames;
  if (!hasData) {
    scenarioReasons.push('insufficient-ui-draw-frames');
    invalidReasonCodes.push('insufficient-ui-draw-frames');
  }

  // Window & structural gates: any invalid condition blocks pass.
  const windowValidAll = win.windowValid === true
    && win.chromeLockHeld === true
    && win.uiPassDepthBalanced === true
    && win.wrapperLosslessPass === true;

  const invalidGate = !windowValidAll
    || contextInvalid
    || scenarioReasons.some((r) => (
      r === 'window-valid-not-true'
      || r === 'chrome-lock-not-held'
      || r === 'window-ui-pass-depth-unbalanced'
      || r === 'wrapper-lossless-not-pass'
      || r === 'ui-pass-depth-not-zero'
      || r === 'json-parse-failed:records'
      || r === 'json-parse-failed:records.records'
      || r === 'records-invalid-shape'
      || r === 'scenario-missing'
      || r === 'empty-records'
      || r === 'insufficient-ui-draw-frames'
      || r.startsWith('invalid-frame:')
      || r.startsWith('invalid-threshold-override:')
      || r.startsWith('invalid-stat-rule')
      || r === 'threshold-loosening-attempt:' + scenarioKey
      || r.startsWith('threshold-loosening-attempt:')
    ));

  const reasonCodes = [];
  for (const r of scenarioReasons) if (!reasonCodes.includes(r)) reasonCodes.push(r);

  let pass = false;
  let gateStatus;
  let thresholdExceeded = false;

  if (invalidGate) {
    gateStatus = 'invalid';
    pass = false;
  } else {
    const checks = [];
    if (statRule === 'mean-and-median' || statRule === 'mean') checks.push(['mean', stats.mean]);
    if (statRule === 'mean-and-median' || statRule === 'median') checks.push(['median', stats.median]);
    const failed = checks.filter(([, val]) => !(typeof val === 'number' && Number.isFinite(val) && val <= limit));
    thresholdExceeded = failed.length > 0;
    pass = !thresholdExceeded;
    if (pass) {
      gateStatus = 'pass';
      reasonCodes.push('ok');
    } else {
      gateStatus = 'fail';
      for (const [name, val] of failed) {
        reasonCodes.push('threshold-exceeded:' + name + '>' + limit);
      }
    }
  }

  const uniqueInvalidReasons = [];
  for (const r of (invalidGate ? reasonCodes.filter((c) => c !== 'ok' && !c.startsWith('threshold-exceeded:')) : [])) {
    if (!uniqueInvalidReasons.includes(r)) uniqueInvalidReasons.push(r);
  }

  return {
    scenario: scenarioKey,
    label: SCENARIO_LABELS[scenarioKey],
    gateStatus,
    status: gateStatus,
    pass,
    threshold: limit,
    officialThreshold: GL_GATE_THRESHOLDS[scenarioKey],
    thresholdSource: limit === GL_GATE_THRESHOLDS[scenarioKey] ? 'official' : 'stricter-override',
    statRule,
    passCriterion: statRule + ' <= ' + limit + ' on UI-drawing frames (glDrawCallsUi > 0)',
    window: { ...win },
    samplingWindow: {
      totalFramesInWindow: Array.isArray(scenarioRecords) ? scenarioRecords.length : 0,
      uiDrawingFrameCount: stats.count,
      nonUiDrawingFrameCount: nonUiFrames,
      minUiFrames,
    },
    glDrawCallsUi: stats,
    stats: stats,
    instancesDrawnTotal: instanceStats,
    allWindowFramesGlDrawCallsUi: totalFrameStats,
    otherDrawCallsDisclosure: summarizeNumbers(
      validatedSummaries.map((s) => s.otherDrawCalls),
    ),
    auxiliarySums: {
      glDrawCallsDirect: validatedSummaries.reduce((acc, s) => acc + s.glDrawCallsDirect, 0),
      glDrawCallsBuildRun: validatedSummaries.reduce((acc, s) => acc + s.glDrawCallsBuildRun, 0),
      irGlDrawCallsUi: validatedSummaries.reduce((acc, s) => acc + s.irGlDrawCallsUi, 0),
      otherDrawCalls: validatedSummaries.reduce((acc, s) => acc + s.otherDrawCalls, 0),
      allGlDrawCalls: validatedSummaries.reduce((acc, s) => acc + s.allGlDrawCalls, 0),
    },
    invalidFrameCount,
    invalidReasonCodes: Array.from(new Set(invalidReasonCodes)),
    reasonCodes,
  };
}

export const SCENARIO_LABELS = Object.freeze({
  battleNoBackdrop: '对战无实时 backdrop（M1 GL draw ≤40）',
  battleTwoLiveBackdrop: '对战保留 2 个实时 backdrop（M1 GL draw ≤120）',
  deckScrollPrebaked: '卡组滚动预烘 backdrop（M1 GL draw ≤45）',
  deckScrollLive: '卡组滚动实时 backdrop（M1 GL draw ≤100）',
});

/**
 * Evaluate M1 GL hard gates for one or more scenarios.
 *
 * @param {Array|Object|string} records
 *   - Array of per-frame counter records (plain objects or JSON strings of records); evaluated against
 *     `options.scenario` if provided, otherwise against all four scenarios.
 *   - Object mapping scenario keys (battleNoBackdrop, battleTwoLiveBackdrop, deckScrollPrebaked, deckScrollLive)
 *     to frame arrays (or JSON strings of them).
 *   - JSON string of either form.
 * @param {Object} options
 *   - Window validity flags: `windowValid`, `chromeLockHeld`, `uiPassDepthBalanced`, `wrapperLosslessPass`
 *     (all four must be strictly `=== true`, either directly in `options` or in `options.windowInfo` / `options.window`,
 *     or in an envelope object `{ records, windowValid, ... }`).
 *   - `scenario`: optional single scenario key to evaluate (default: all four).
 *   - `thresholds`: optional map of scenario key -> stricter numeric ceiling (values > official are rejected).
 *   - `statRule`: 'mean-and-median' (default) | 'mean' | 'median'.
 * @returns {Object} evaluation result with `gateStatus` ('pass'|'fail'|'invalid'), `pass`, `reasonCodes`,
 *   per-scenario `scenarios` map, `byScenario` alias, and `scenariosEvaluated` array.
 */
export function evaluateGlGates(records, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const globalReasons = [];
  const invalidReasonCodes = [];

  // Envelope support: evaluateGlGates({ records: ..., windowValid: true, ... }, { ... })
  let rootInput = records;
  let winOptions = opts;
  const parsedRoot = parseJsonCandidate(records, globalReasons, 'records');
  if (isPlainObject(parsedRoot) && (parsedRoot.records !== undefined || parsedRoot.windowValid !== undefined)) {
    rootInput = parsedRoot.records !== undefined ? parsedRoot.records : parsedRoot;
    const mergedWin = {};
    for (const k of ['windowValid', 'chromeLockHeld', 'uiPassDepthBalanced', 'wrapperLosslessPass', 'windowInfo', 'window']) {
      if (parsedRoot[k] !== undefined) mergedWin[k] = parsedRoot[k];
    }
    winOptions = { ...mergedWin, ...opts };
  }

  const win = normalizeWindowInfo(winOptions);
  validateWindowInfo(win, globalReasons);

  const thresholds = resolveThresholds(winOptions, globalReasons, invalidReasonCodes);
  const collected = collectScenarioFrames(rootInput, opts.scenario, globalReasons);

  if (collected.kind === 'missing') {
    const scenarioKey = typeof opts.scenario === 'string' ? opts.scenario : null;
    if (scenarioKey && Object.prototype.hasOwnProperty.call(GL_GATE_THRESHOLDS, scenarioKey)) {
      const single = evaluateOneScenario(scenarioKey, null, win, thresholds, globalReasons, opts);
      return buildTopLevelResult(single.gateStatus, false, single.reasonCodes, { [scenarioKey]: single }, [single], win, thresholds);
    }
    const scenarios = {};
    for (const key of Object.keys(GL_GATE_THRESHOLDS)) {
      scenarios[key] = evaluateOneScenario(key, null, win, thresholds, globalReasons, opts);
    }
    const list = Object.values(scenarios);
    return buildTopLevelResult('invalid', false, dedupe(list.flatMap((s) => s.reasonCodes)), scenarios, list, win, thresholds);
  }

  let targetKeys;
  let explicitScenario = false;
  if (typeof opts.scenario === 'string') {
    const resolvedKey = resolveScenarioKey(opts.scenario);
    if (!resolvedKey) {
      const badReason = 'unknown-scenario:' + opts.scenario;
      return buildTopLevelResult('invalid', false, dedupe([...globalReasons, badReason]), {}, [], win, thresholds, [badReason], [], opts);
    }
    targetKeys = [resolvedKey];
    explicitScenario = true;
  } else if (collected.kind === 'flat') {
    // A flat record array cannot be applied blindly to four mutually exclusive scene thresholds.
    const badReason = 'scenario-required-for-flat-records';
    return buildTopLevelResult('invalid', false, dedupe([...globalReasons, badReason]), {}, [], win, thresholds, [badReason], Object.keys(GL_GATE_THRESHOLDS), opts);
  } else {
    // Scenario map: evaluate the scenarios present in the map.
    targetKeys = Object.keys(GL_GATE_THRESHOLDS).filter((k) => Object.prototype.hasOwnProperty.call(collected.scenarios || {}, k));
  }

  const scenarios = {};
  const list = [];
  for (const key of targetKeys) {
    const scenarioRecords = explicitScenario ? resolveRecordSetForScenario(collected, key, opts, globalReasons)
      : (collected.kind === 'map' ? collected.scenarios[key] : resolveRecordSetForScenario(collected, key, opts, globalReasons));
    const res = evaluateOneScenario(key, scenarioRecords, win, thresholds, globalReasons, opts);
    scenarios[key] = res;
    list.push(res);
  }

  const missingScenarios = Object.keys(GL_GATE_THRESHOLDS).filter((k) => !Object.prototype.hasOwnProperty.call(scenarios, k));
  const requireAll = opts.requireAllScenarios === true;
  const allPass = list.length > 0 && list.every((s) => s.pass && s.gateStatus === 'pass') && (!requireAll || missingScenarios.length === 0);
  const anyInvalid = list.length === 0 || list.some((s) => s.gateStatus === 'invalid') || (requireAll && missingScenarios.length > 0);
  const gateStatus = allPass ? 'pass' : (anyInvalid ? 'invalid' : 'fail');

  const allReasons = dedupe(list.flatMap((s) => s.reasonCodes));
  if (requireAll && missingScenarios.length > 0) {
    for (const m of missingScenarios) allReasons.push('missing-scenario:' + m);
  }
  return buildTopLevelResult(gateStatus, allPass, dedupe(allReasons), scenarios, list, win, thresholds, invalidReasonCodes, missingScenarios, opts);
}

function resolveScenarioKey(raw) {
  if (Object.prototype.hasOwnProperty.call(GL_GATE_THRESHOLDS, raw)) return raw;
  for (const [canonical, aliases] of Object.entries(GL_GATE_SCENARIO_ALIASES)) {
    if (aliases.includes(raw)) return canonical;
  }
  return null;
}

function dedupe(arr) {
  return Array.from(new Set(arr));
}

function buildTopLevelResult(gateStatus, pass, reasonCodes, scenarios, list, win, thresholds, invalidReasonCodes = [], missingScenarios = Object.keys(GL_GATE_THRESHOLDS).filter((k) => !Object.prototype.hasOwnProperty.call(scenarios, k)), options = {}) {
  return {
    gateStatus,
    pass: gateStatus === 'pass' && pass === true,
    status: gateStatus,
    window: { ...win },
    windowValid: win.windowValid === true,
    thresholds: { ...thresholds },
    officialThresholds: { ...GL_GATE_THRESHOLDS },
    reasonCodes: dedupe(reasonCodes),
    invalidReasonCodes: dedupe(invalidReasonCodes),
    scenarios,
    byScenario: scenarios,
    scenariosEvaluated: list,
    evaluatedScenarioKeys: list.map((s) => s.scenario),
    missingScenarios: missingScenarios.slice(),
    allFourScenariosEvaluated: missingScenarios.length === 0,
    fullM1FourScenarioCertificate: Boolean(gateStatus === 'pass' && missingScenarios.length === 0 && options.requireAllScenarios !== false),
  };
}

export default evaluateGlGates;
