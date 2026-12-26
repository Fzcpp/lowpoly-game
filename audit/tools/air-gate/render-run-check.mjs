/**
 * RenderPlan / instance-buffer validators against the frozen instance-layout
 * contract. Decodes interleaved Float32Array instances (stride 40 floats)
 * with contract offsets, validates rendered-run shapes, rejects occluded
 * and unknown kinds, and verifies instance counts.
 */
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';
import { RENDERED_RUN_KINDS } from '../../src/air-contracts/diagnostics-contract.mjs';

export { INSTANCE_STRIDE_FLOATS, INSTANCE_ATTRIBS, RENDER_KIND, RENDERED_RUN_KINDS };

const VALID_KINDS = new Set(Object.values(RENDER_KIND));
const PARAMS_ATTRIB = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams');
const POS_SIZE_ATTRIB = INSTANCE_ATTRIBS.find((a) => a.name === 'aPosSize');

function isPlainObjectLike(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function attribOffset(name) {
  const attrib = INSTANCE_ATTRIBS.find((a) => a.name === name);
  return attrib ? attrib.offsetFloats : -1;
}

export function decodeInstances(buffer) {
  if (!(buffer instanceof Float32Array)) {
    throw new TypeError('instance buffer must be a Float32Array');
  }
  if (buffer.byteLength % 4 !== 0) {
    throw new TypeError('instance buffer byteLength must be a multiple of 4');
  }
  if (buffer.length % INSTANCE_STRIDE_FLOATS !== 0) {
    throw new Error(
      `instance buffer length ${buffer.length} is not a multiple of INSTANCE_STRIDE_FLOATS=${INSTANCE_STRIDE_FLOATS}`,
    );
  }
  const count = buffer.length / INSTANCE_STRIDE_FLOATS;
  const instances = [];
  for (let i = 0; i < count; i++) {
    const base = i * INSTANCE_STRIDE_FLOATS;
    const fields = {};
    for (const attrib of INSTANCE_ATTRIBS) {
      const values = [];
      for (let k = 0; k < attrib.size; k++) {
        values.push(buffer[base + attrib.offsetFloats + k]);
      }
      fields[attrib.name] = values;
    }
    const params = fields.aParams;
    instances.push({
      index: i,
      fields,
      posSize: fields.aPosSize,
      params,
      kind: params ? params[0] : Number.NaN,
      texOrAtlasPage: params ? params[1] : Number.NaN,
      auxHandle: params ? params[2] : Number.NaN,
      flags: params ? params[3] : Number.NaN,
    });
  }
  return instances;
}

export function validateInstances(buffer, options = {}) {
  const errors = [];
  if (!(buffer instanceof Float32Array)) {
    return { ok: false, errors: ['instance buffer must be a Float32Array'], instanceCount: 0, instances: [] };
  }
  if (buffer.length % INSTANCE_STRIDE_FLOATS !== 0) {
    errors.push(`instance buffer length ${buffer.length} is not a multiple of INSTANCE_STRIDE_FLOATS=${INSTANCE_STRIDE_FLOATS}`);
    return { ok: false, errors, instanceCount: 0, instances: [] };
  }
  let instances;
  try {
    instances = decodeInstances(buffer);
  } catch (err) {
    return { ok: false, errors: [err.message], instanceCount: 0, instances: [] };
  }
  const allowZeroSize = options.allowZeroSize === true;
  for (let i = 0; i < instances.length; i++) {
    const inst = instances[i];
    for (const attrib of INSTANCE_ATTRIBS) {
      const values = inst.fields[attrib.name];
      for (let k = 0; k < values.length; k++) {
        if (!Number.isFinite(values[k])) {
          errors.push(`instance ${i} attrib ${attrib.name}[${k}] must be finite, got ${values[k]}`);
        }
      }
    }
    const kind = inst.kind;
    if (!Number.isInteger(kind) || !VALID_KINDS.has(kind)) {
      errors.push(`instance ${i} kind ${kind} is not a known RENDER_KIND (${[...VALID_KINDS].sort((a, b) => a - b).join(', ')})`);
    }
    const page = inst.texOrAtlasPage;
    if (!Number.isInteger(page) || page < 0) {
      errors.push(`instance ${i} texOrAtlasPage must be a non-negative integer float, got ${page}`);
    }
    const aux = inst.auxHandle;
    if (!(aux === -1 || (Number.isInteger(aux) && aux >= 0))) {
      errors.push(`instance ${i} auxHandle must be -1 or a non-negative integer float, got ${aux}`);
    }
    const flags = inst.flags;
    if (!Number.isInteger(flags) || flags < 0) {
      errors.push(`instance ${i} flags must be a non-negative integer float, got ${flags}`);
    }
    const [x, y, w, h] = inst.posSize;
    if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(w) || !isFiniteNumber(h)) {
      errors.push(`instance ${i} aPosSize must be finite numbers`);
    } else {
      if (w < 0 || h < 0) {
        errors.push(`instance ${i} aPosSize width/height must be >= 0, got w=${w} h=${h}`);
      }
      void allowZeroSize;
    }
  }
  if (typeof options.expectedCount === 'number') {
    if (instances.length !== options.expectedCount) {
      errors.push(`instanceCount ${instances.length} does not equal expectedCount ${options.expectedCount}`);
    }
  }
  return { ok: errors.length === 0, errors, instanceCount: instances.length, instances };
}

export function detectZeroSizeAnomalies(buffer) {
  const anomalies = [];
  let instances;
  try {
    instances = decodeInstances(buffer);
  } catch {
    return anomalies;
  }
  for (const inst of instances) {
    const [x, y, w, h] = inst.posSize;
    const isGlyphOrText = inst.kind === RENDER_KIND.GLYPH || inst.kind === RENDER_KIND.ART_TEXT_QUAD;
    if (isGlyphOrText && (w === 0 || h === 0)) {
      anomalies.push({
        index: inst.index,
        kind: inst.kind,
        reason: `glyph/text instance has zero size aPosSize=[${x}, ${y}, ${w}, ${h}] (invisible glyph anomaly)`,
      });
    } else if ((w === 0 || h === 0) && inst.kind === RENDER_KIND.BOX) {
      anomalies.push({
        index: inst.index,
        kind: inst.kind,
        reason: `box instance has zero size aPosSize=[${x}, ${y}, ${w}, ${h}]`,
      });
    }
  }
  return anomalies;
}

export function validateRenderedRuns(runs) {
  const errors = [];
  if (!Array.isArray(runs)) {
    return { ok: false, errors: ['renderedRuns must be an array'] };
  }
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    if (!isPlainObjectLike(run)) {
      errors.push(`renderedRuns[${i}] must be an object`);
      continue;
    }
    if ('occluded' in run) {
      errors.push(`renderedRuns[${i}] must not carry self-reported 'occluded' (gates compute occlusion independently)`);
    }
    if (!RENDERED_RUN_KINDS.includes(run.kind)) {
      errors.push(`renderedRuns[${i}].kind must be "box"|"text"|"image", got ${JSON.stringify(run.kind)}`);
    }
    if (!Array.isArray(run.rect) || run.rect.length !== 4 || !run.rect.every((n) => isFiniteNumber(n))) {
      errors.push(`renderedRuns[${i}].rect must be [x, y, w, h] of 4 finite numbers`);
    } else {
      const [x, y, w, h] = run.rect;
      if (!isFiniteNumber(x) || !isFiniteNumber(y)) {
        errors.push(`renderedRuns[${i}].rect x/y must be finite`);
      }
      if (w < 0 || h < 0) {
        errors.push(`renderedRuns[${i}].rect width/height must be >= 0, got w=${w} h=${h}`);
      }
    }
    if (run.text !== undefined && typeof run.text !== 'string') {
      errors.push(`renderedRuns[${i}].text must be a string when present`);
    }
    if (run.instanceIndex !== undefined && (!Number.isInteger(run.instanceIndex) || run.instanceIndex < 0)) {
      errors.push(`renderedRuns[${i}].instanceIndex must be an integer >= 0`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function validateRenderPlan(plan, options = {}) {
  const errors = [];
  if (!isPlainObjectLike(plan)) {
    return { ok: false, errors: ['render plan must be an object'], instanceCount: 0 };
  }
  let instanceCount = 0;
  const buffer = plan.instances ?? plan.instanceBuffer ?? plan.buffer;
  if (buffer !== undefined && buffer !== null) {
    const check = validateInstances(buffer, options);
    for (const e of check.errors) errors.push(e);
    instanceCount = check.instanceCount;
    if (options.strictZeroSize) {
      for (const anomaly of detectZeroSizeAnomalies(buffer)) {
        errors.push(`instances[${anomaly.index}]: ${anomaly.reason}`);
      }
    }
  }
  const runs = plan.renderedRuns ?? plan.runs;
  if (runs !== undefined && runs !== null) {
    const runCheck = validateRenderedRuns(runs);
    for (const e of runCheck.errors) errors.push(e);
  }
  const declared = plan.instanceCount;
  if (declared !== undefined && declared !== null) {
    if (!Number.isInteger(declared) || declared < 0) {
      errors.push(`render plan instanceCount must be an integer >= 0, got ${declared}`);
    } else if (buffer !== undefined && buffer !== null && declared !== instanceCount) {
      errors.push(`render plan instanceCount ${declared} does not equal packed instance count ${instanceCount}`);
    }
  }
  if (typeof options.expectedInstanceCount === 'number' && declared !== undefined && declared !== options.expectedInstanceCount) {
    errors.push(`render plan instanceCount ${declared} does not equal expected ${options.expectedInstanceCount}`);
  }
  const deduped = [...new Set(errors)];
  return { ok: deduped.length === 0, errors: deduped, instanceCount };
}

export function assertNoDomUiEvidence(evidence) {
  const failures = [];
  if (!isPlainObjectLike(evidence)) {
    return {
      pass: false,
      failures: ['zero-DOM evidence must be an object with canvasCount, visibleNonCanvas, and queryLog'],
    };
  }
  const { canvasCount, visibleNonCanvas, queryLog } = evidence;
  if (typeof canvasCount !== 'number' || !Number.isFinite(canvasCount)) {
    failures.push('canvasCount must be a finite number (exactly 1 screen canvas required)');
  } else if (canvasCount !== 1) {
    failures.push(`expected exactly 1 screen canvas, got canvasCount=${canvasCount}`);
  }
  if (!Array.isArray(visibleNonCanvas)) {
    failures.push('visibleNonCanvas must be an array (empty required for zero-DOM UI)');
  } else if (visibleNonCanvas.length > 0) {
    const sample = visibleNonCanvas.slice(0, 5).map((v) => JSON.stringify(v)).join(', ');
    failures.push(`zero-DOM violation: ${visibleNonCanvas.length} visible non-canvas element(s): ${sample}`);
  }
  if (!Array.isArray(queryLog)) {
    failures.push('queryLog must be an array (empty or canvas-only required)');
  } else {
    const forbidden = [];
    for (let i = 0; i < queryLog.length; i++) {
      const entry = queryLog[i];
      const text = typeof entry === 'string' ? entry : JSON.stringify(entry);
      if (typeof text === 'string' && /(getComputedStyle|elementFromPoint|querySelector|getElementById|createElement|outerHTML|innerHTML)/.test(text)) {
        forbidden.push(`queryLog[${i}] ${text}`);
      }
    }
    if (forbidden.length > 0) {
      failures.push(`zero-DOM violation: forbidden DOM query log entries: ${forbidden.slice(0, 5).join('; ')}`);
    }
  }
  // Fail-closed: any missing channel is a failure, never a pass.
  if (canvasCount === undefined) failures.push('missing canvasCount evidence (fail-closed)');
  if (visibleNonCanvas === undefined) failures.push('missing visibleNonCanvas evidence (fail-closed)');
  if (queryLog === undefined) failures.push('missing queryLog evidence (fail-closed)');
  const deduped = [...new Set(failures)];
  return { pass: deduped.length === 0, failures: deduped };
}

export function evaluateRenderRunGate(planOrSnapshot, options = {}) {
  const errors = [];
  let instanceCount = 0;
  if (!isPlainObjectLike(planOrSnapshot)) {
    return { pass: false, reasons: ['input must be a render plan or diagnostics snapshot object'] };
  }
  const hasInstances = planOrSnapshot.instances !== undefined || planOrSnapshot.instanceBuffer !== undefined || planOrSnapshot.buffer !== undefined;
  if (hasInstances || planOrSnapshot.instanceCount !== undefined) {
    const planCheck = validateRenderPlan(planOrSnapshot, options);
    errors.push(...planCheck.errors);
    instanceCount = planCheck.instanceCount;
  }
  if (Array.isArray(planOrSnapshot.renderedRuns)) {
    const runCheck = validateRenderedRuns(planOrSnapshot.renderedRuns);
    errors.push(...runCheck.errors);
    if (options.requireRenderedRuns && planOrSnapshot.renderedRuns.length === 0) {
      errors.push('renderedRuns must be non-empty for this gate');
    }
  }
  const deduped = [...new Set(errors)];
  return { pass: deduped.length === 0, reasons: deduped, instanceCount };
}
