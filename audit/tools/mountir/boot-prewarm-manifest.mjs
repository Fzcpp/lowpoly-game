// M252: engine-level boot prewarm boundary + disclosure manifest for the M1 mountIR cold mount.
// Pure JS (no node:* imports, no IO) so the browser prototype, Node runner, bundle builder and tests
// share one manifest.
//
// User decision (verbatim context): M1 cold mount allows engine-level boot prewarm (wasm
// compile/instantiate, shader compile, FontShaper/font open, module load) and discloses it
// separately; prewarming anything for the measured template is forbidden. The cold-mount clock
// starts at the mountIR invocation and the cold-mount gate stays conservative max(frameMs, syncMs).

export const MOUNTIR_BOOT_PREWARM_SCHEMA = 'mountir-boot-prewarm/1';
export const MOUNTIR_BOOT_PREWARM_STAGE = 'engine-level-boot-prewarm';
export const MOUNTIR_BOOT_PREWARM_DISCLOSURE_SCHEMA = 'mountir-boot-prewarm-disclosure/1';

function freezeItems(items) {
  return Object.freeze(items.map((item) => Object.freeze({ ...item })));
}

export const ENGINE_BOOT_PREWARM_ALLOWED = freezeItems([
  {
    id: 'module-load',
    category: 'module',
    label: 'ES module graph load/parse + same-origin wasm/font byte fetch (bytes only; no target template/component assets)',
  },
  {
    id: 'wasm-compile',
    category: 'wasm',
    label: 'WebAssembly.compile/instantiate compilation of the engine wasm modules (audit layout kernel, FontShaper)',
  },
  {
    id: 'wasm-instantiate',
    category: 'wasm',
    label: 'WebAssembly instantiate + exports/session binding (audit_session_new) for engine wasm',
  },
  {
    id: 'font-shaper-open',
    category: 'font',
    label: 'FontShaper engine init + OS font bytes open/parse (no target template string shaping)',
  },
  {
    id: 'webgl-context-shader-compile-link',
    category: 'webgl',
    label: 'WebGL2 context creation + vertex/fragment shader compile + program link',
  },
  {
    id: 'gl-pipeline-static-resources',
    category: 'webgl',
    label: 'VAO + static quad VBO + engine-sized empty instance buffer + blank param/glyph textures (no target data uploaded)',
  },
  {
    id: 'engine-init',
    category: 'engine',
    label: 'core engine object initialization (empty runtime skeleton, counters probe, inert placeholder drawPlan slot)',
  },
]);

export const ENGINE_BOOT_PREWARM_ALLOWED_IDS = Object.freeze(ENGINE_BOOT_PREWARM_ALLOWED.map((item) => item.id));

export const ENGINE_BOOT_PREWARM_FORBIDDEN = freezeItems([
  {
    id: 'template-compile-target-bundle',
    category: 'template',
    label: 'normalizeBundle/template compile of the measured target template bundle before mountIR',
  },
  {
    id: 'mount-tree-target-template',
    category: 'kernel',
    label: 'layout kernel mountTree for measured target template components',
  },
  {
    id: 'audit-step-target-template',
    category: 'kernel',
    label: 'layout kernel audit_step (FULL/delta) for measured target template components',
  },
  {
    id: 'style-text-encode-target-template',
    category: 'kernel',
    label: 'kernel style/text encoding or style/text registration for measured target templates',
  },
  {
    id: 'text-shaping-target-strings',
    category: 'font',
    label: 'FontShaper shaping of measured target template text strings',
  },
  {
    id: 'draw-plan-target-template',
    category: 'drawplan',
    label: 'MountDrawPlan construction / component bindings / nodeParts for measured target templates',
  },
  {
    id: 'instance-pool-target-instances',
    category: 'drawplan',
    label: 'instance pool allocation/fill (16384x52 Float32Array or target slot writes) for measured target instances',
  },
  {
    id: 'glyph-atlas-rasterize',
    category: 'font',
    label: 'glyph atlas rasterization/advance bake (Canvas2D measureText/fillText); deferred into the timed first mountIR',
  },
  {
    id: 'gl-buffer-upload-target-data',
    category: 'webgl',
    label: 'uploading target instance/param/glyph data into GL buffers/textures during boot',
  },
]);

export const ENGINE_BOOT_PREWARM_FORBIDDEN_IDS = Object.freeze(ENGINE_BOOT_PREWARM_FORBIDDEN.map((item) => item.id));

export const BOOT_PREWARM_GATE_POLICY = Object.freeze({
  includedIn20msGate: false,
  countedInColdMountSyncMs: false,
  countedInColdMountFrameMs: false,
  coldMountGateTimingStart: 'mountIR-invocation',
  coldMountFrameMsRule: 'conservative max(raw rAF frameMs samples, reported per-DPR peak, cold syncMs max over DPR1/DPR2)',
  note: 'Engine-level boot prewarm completes before any mountIR call and is disclosed separately as bootPrewarmMs; it is NOT counted toward the M1 cold-mount <=20ms gate (syncMs / coldMount.frameMs), whose clock starts at the mountIR invocation with cold template state.',
});

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Boundary assertions over a boot prewarm record. Returns a list of human-readable violations;
 * an empty list proves the record never touched measured templates/components during boot.
 * @param {object} record
 * @returns {string[]}
 */
export function findBootPrewarmBoundaryViolations(record) {
  const violations = [];
  if (!isPlainObject(record)) return ['boot prewarm record must be an object'];
  if (record.includedIn20msGate === true) {
    violations.push('boot prewarm must not be counted in the 20ms cold-mount gate (includedIn20msGate must be false)');
  }
  if (isPlainObject(record.gate) && record.gate.includedIn20msGate === true) {
    violations.push('boot prewarm gate policy must set includedIn20msGate=false');
  }
  const performed = Array.isArray(record.performed) ? record.performed : [];
  for (const id of performed) {
    if (!ENGINE_BOOT_PREWARM_ALLOWED_IDS.includes(id)) {
      violations.push(`performed contains non-engine-level prewarm item '${id}'`);
    }
  }
  if (Array.isArray(record.forbidden)) {
    const missingForbidden = ENGINE_BOOT_PREWARM_FORBIDDEN_IDS.filter((id) => !record.forbidden.includes(id));
    if (missingForbidden.length > 0) {
      violations.push(`forbidden manifest incomplete (missing: ${missingForbidden.join(', ')})`);
    }
  }
  const ev = record.evidence;
  if (!isPlainObject(ev)) {
    violations.push('boot prewarm evidence missing');
    return violations;
  }
  const zeroChecks = [
    ['mountIRCallCountAtBoot', 'mountIR was called during boot prewarm'],
    ['targetMountTreeCallsAtBoot', 'layout kernel mountTree ran for measured templates during boot'],
    ['targetUpdateDeltaCallsAtBoot', 'layout kernel updateDelta ran for measured templates during boot'],
    ['targetAuditStepCallsAtBoot', 'layout kernel audit_step ran for measured templates during boot'],
    ['targetAuditStepFullCallsAtBoot', 'layout kernel audit_step(FULL) ran for measured templates during boot'],
    ['targetStyleTextEncodeCallsAtBoot', 'style/text encoding ran for measured templates during boot'],
    ['glTargetDataUploadsAtBoot', 'target data upload to GL buffers/textures ran during boot'],
  ];
  for (const [key, message] of zeroChecks) {
    if (ev[key] !== undefined && ev[key] !== 0) violations.push(`${message} (${key}=${ev[key]})`);
  }
  const trueChecks = [
    ['targetTemplatesCompiledAtBoot', 'target template bundle was compiled during boot'],
    ['targetDrawPlanConstructedAtBoot', 'target MountDrawPlan was constructed during boot'],
    ['targetInstancePoolAllocatedAtBoot', 'target instance pool was allocated during boot'],
    ['glyphAtlasBuiltAtBoot', 'glyph atlas was rasterized during boot'],
  ];
  for (const [key, message] of trueChecks) {
    if (ev[key] === true) violations.push(`${message} (${key}=true)`);
  }
  if (isPlainObject(ev.kernelCountersBeforeFirstMount)) {
    const kc = ev.kernelCountersBeforeFirstMount;
    for (const key of ['mountTreeCalls', 'updateDeltaCalls', 'auditStepCalls', 'auditStepFullCalls']) {
      if (kc[key] !== undefined && kc[key] !== 0) {
        violations.push(`kernel counter ${key}=${kc[key]} was non-zero before the first mountIR`);
      }
    }
  }
  return violations;
}

export function assertBootPrewarmBoundary(record, label = 'bootPrewarm') {
  const violations = findBootPrewarmBoundaryViolations(record);
  if (violations.length > 0) {
    throw new Error(`${label}: boot prewarm boundary violated: ${violations.join('; ')}`);
  }
  return record;
}

/**
 * Normalize a page-side boot prewarm measurement into the shared record shape.
 * @param {object} input
 * @returns {object}
 */
export function createBootPrewarmRecord(input = {}) {
  const evidence = isPlainObject(input.evidence) ? input.evidence : {};
  const normalizedEvidence = { ...evidence };
  for (const key of [
    'mountIRCallCountAtBoot',
    'targetMountTreeCallsAtBoot',
    'targetStyleTextEncodeCallsAtBoot',
    'glTargetDataUploadsAtBoot',
  ]) {
    if (normalizedEvidence[key] === undefined) normalizedEvidence[key] = 0;
  }
  if (normalizedEvidence.targetUpdateDeltaCallsAtBoot === undefined) normalizedEvidence.targetUpdateDeltaCallsAtBoot = 0;
  if (normalizedEvidence.targetAuditStepCallsAtBoot === undefined) normalizedEvidence.targetAuditStepCallsAtBoot = 0;
  if (normalizedEvidence.targetAuditStepFullCallsAtBoot === undefined) normalizedEvidence.targetAuditStepFullCallsAtBoot = 0;
  for (const key of ['targetTemplatesCompiledAtBoot', 'targetDrawPlanConstructedAtBoot', 'targetInstancePoolAllocatedAtBoot', 'glyphAtlasBuiltAtBoot']) {
    normalizedEvidence[key] = normalizedEvidence[key] === true;
  }
  const stageTimingsMs = {};
  if (isPlainObject(input.stageTimingsMs)) {
    for (const [key, value] of Object.entries(input.stageTimingsMs)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) stageTimingsMs[key] = round6(value);
    }
  }
  const performed = Array.isArray(input.performed)
    ? Array.from(new Set(input.performed.filter((id) => typeof id === 'string')))
    : [];
  const skipped = ENGINE_BOOT_PREWARM_ALLOWED_IDS.filter((id) => !performed.includes(id));
  const bootPrewarmMs = typeof input.bootPrewarmMs === 'number' && Number.isFinite(input.bootPrewarmMs) && input.bootPrewarmMs >= 0
    ? round6(input.bootPrewarmMs)
    : null;
  const record = {
    schema: MOUNTIR_BOOT_PREWARM_SCHEMA,
    stage: MOUNTIR_BOOT_PREWARM_STAGE,
    kernelMode: typeof input.kernelMode === 'string' && input.kernelMode ? input.kernelMode : 'prototype',
    completedBeforeFirstMountIR: input.completedBeforeFirstMountIR !== false,
    bootPrewarmMs,
    startedAtPerfNow: typeof input.startedAtPerfNow === 'number' && Number.isFinite(input.startedAtPerfNow) ? round6(input.startedAtPerfNow) : null,
    endedAtPerfNow: typeof input.endedAtPerfNow === 'number' && Number.isFinite(input.endedAtPerfNow) ? round6(input.endedAtPerfNow) : null,
    stageTimingsMs,
    allowed: [...ENGINE_BOOT_PREWARM_ALLOWED_IDS],
    forbidden: [...ENGINE_BOOT_PREWARM_FORBIDDEN_IDS],
    performed,
    skipped,
    forbiddenPerformed: performed.filter((id) => ENGINE_BOOT_PREWARM_FORBIDDEN_IDS.includes(id)),
    gate: { ...BOOT_PREWARM_GATE_POLICY },
    includedIn20msGate: BOOT_PREWARM_GATE_POLICY.includedIn20msGate,
    countedInColdMountSyncMs: BOOT_PREWARM_GATE_POLICY.countedInColdMountSyncMs,
    evidence: normalizedEvidence,
    boundaryViolations: [],
  };
  record.boundaryViolations = findBootPrewarmBoundaryViolations(record);
  return record;
}

/**
 * Read a boot prewarm record out of a results object for one DPR. Supports new runner results
 * (dprEvidence[*].bootPrewarm / coldMount.bootPrewarm / ownRustBoot.bootPrewarm / results.bootPrewarm)
 * and returns null for legacy M35/M243 results that never recorded boot prewarm.
 */
export function readBootPrewarmRecordFromResults(results, dpr) {
  if (!isPlainObject(results)) return null;
  const ev = isPlainObject(results.dprEvidence) ? results.dprEvidence[dpr] : null;
  const candidates = [
    ev && ev.bootPrewarm,
    ev && isPlainObject(ev.coldMount) && ev.coldMount.bootPrewarm,
    ev && isPlainObject(ev.ownRustBoot) && ev.ownRustBoot.bootPrewarm,
    ev && isPlainObject(ev.pageBoot) && ev.pageBoot.bootPrewarm,
    isPlainObject(results.bootPrewarm) && isPlainObject(results.bootPrewarm.perDpr) && results.bootPrewarm.perDpr[dpr],
    isPlainObject(results.bootPrewarm) && results.bootPrewarm[`dpr${dpr}`],
  ];
  for (const candidate of candidates) {
    if (isPlainObject(candidate) && (
      candidate.schema === MOUNTIR_BOOT_PREWARM_SCHEMA
      || typeof candidate.bootPrewarmMs === 'number'
      || isPlainObject(candidate.evidence)
    )) {
      return candidate;
    }
  }
  return null;
}

/**
 * Build the disclosure block carried by the measurement bundle and reports.
 * Legacy results without any boot prewarm record still get the static policy fields with
 * measured=false and bootPrewarmMs=null (never fabricated numbers).
 * @param {{ perDpr?: Record<string, object|null> }} [input]
 * @returns {object}
 */
export function buildBootPrewarmDisclosure(input = {}) {
  const perDprInput = isPlainObject(input.perDpr) ? input.perDpr : {};
  const perDpr = {};
  const msByDpr = {};
  let measured = false;
  for (const dpr of ['1', '2']) {
    const record = perDprInput[dpr];
    if (!record) {
      perDpr[dpr] = null;
      msByDpr[dpr] = null;
      continue;
    }
    if (!isPlainObject(record)) throw new Error(`buildBootPrewarmDisclosure: perDpr[${dpr}] must be an object or null`);
    assertBootPrewarmBoundary(record, `bootPrewarm[DPR${dpr}]`);
    const ms = typeof record.bootPrewarmMs === 'number' && Number.isFinite(record.bootPrewarmMs) && record.bootPrewarmMs >= 0
      ? round6(record.bootPrewarmMs)
      : null;
    if (ms === null) {
      throw new Error(`buildBootPrewarmDisclosure: perDpr[${dpr}].bootPrewarmMs must be a finite non-negative number when a boot prewarm record is present`);
    }
    measured = true;
    msByDpr[dpr] = ms;
    perDpr[dpr] = {
      bootPrewarmMs: ms,
      stageTimingsMs: isPlainObject(record.stageTimingsMs) ? { ...record.stageTimingsMs } : {},
      performed: Array.isArray(record.performed) ? record.performed.filter((id) => ENGINE_BOOT_PREWARM_ALLOWED_IDS.includes(id)) : [],
      skipped: Array.isArray(record.skipped) ? record.skipped.slice() : [],
      kernelMode: typeof record.kernelMode === 'string' ? record.kernelMode : null,
      evidence: isPlainObject(record.evidence) ? { ...record.evidence } : null,
      boundaryViolations: [],
    };
  }
  const measuredMs = Object.values(msByDpr).filter((v) => typeof v === 'number');
  const bootPrewarmMs = measuredMs.length > 0 ? round6(Math.max(...measuredMs)) : null;
  const performedSet = new Set();
  for (const dpr of ['1', '2']) {
    if (perDpr[dpr]) for (const id of perDpr[dpr].performed) performedSet.add(id);
  }
  const performed = ENGINE_BOOT_PREWARM_ALLOWED_IDS.filter((id) => performedSet.has(id));
  const forbiddenPerformed = [];
  for (const dpr of ['1', '2']) {
    if (!perDpr[dpr]) continue;
    for (const id of perDpr[dpr].performed) {
      if (ENGINE_BOOT_PREWARM_FORBIDDEN_IDS.includes(id) && !forbiddenPerformed.includes(id)) forbiddenPerformed.push(id);
    }
  }
  return {
    schema: MOUNTIR_BOOT_PREWARM_DISCLOSURE_SCHEMA,
    stage: MOUNTIR_BOOT_PREWARM_STAGE,
    measured,
    includedIn20msGate: false,
    excludedFrom20msGate: true,
    countedInColdMountSyncMs: false,
    countedInColdMountFrameMs: false,
    coldMountGateTimingStart: BOOT_PREWARM_GATE_POLICY.coldMountGateTimingStart,
    coldMountFrameMsRule: BOOT_PREWARM_GATE_POLICY.coldMountFrameMsRule,
    coldMountFrameMsStillConservativeMax: true,
    boundary: 'Engine-level boot prewarm is allowed and disclosed separately (bootPrewarmMs); it is NOT counted toward the M1 cold-mount <=20ms gate. The cold-mount gate clock starts at the real mountIR invocation with cold template state and coldMount.frameMs remains the conservative max(raw frameMs samples, syncMs). Any prewarm of the measured template/components at boot is forbidden and fail-closed (target template compile, mountTree/audit_step, style/text encode, drawPlan/instance pool, glyph-atlas rasterization, target GL buffer/texture uploads); the glyph atlas is built inside the timed first mountIR call.',
    allowed: [...ENGINE_BOOT_PREWARM_ALLOWED_IDS],
    forbidden: [...ENGINE_BOOT_PREWARM_FORBIDDEN_IDS],
    allowedDetails: ENGINE_BOOT_PREWARM_ALLOWED.map((item) => ({ ...item })),
    forbiddenDetails: ENGINE_BOOT_PREWARM_FORBIDDEN.map((item) => ({ ...item })),
    performed,
    forbiddenPerformed,
    bootPrewarmMs,
    bootPrewarmMsPerDpr: { 1: msByDpr['1'], 2: msByDpr['2'] },
    perDpr,
    gate: { ...BOOT_PREWARM_GATE_POLICY },
  };
}

/**
 * Summarize per-DPR page boot prewarm records into the runner results section.
 * Returns null when the results carry no boot prewarm record (legacy prototype runs).
 */
export function buildResultsBootPrewarmSummary(results) {
  const perDpr = {
    1: readBootPrewarmRecordFromResults(results, '1'),
    2: readBootPrewarmRecordFromResults(results, '2'),
  };
  if (!perDpr['1'] && !perDpr['2']) return null;
  const disclosure = buildBootPrewarmDisclosure({ perDpr });
  return {
    schema: 'mountir-boot-prewarm-results/1',
    stage: MOUNTIR_BOOT_PREWARM_STAGE,
    measured: disclosure.measured,
    includedIn20msGate: false,
    bootPrewarmMsMax: disclosure.bootPrewarmMs,
    bootPrewarmMsPerDpr: disclosure.bootPrewarmMsPerDpr,
    perDpr,
    disclosure,
  };
}
