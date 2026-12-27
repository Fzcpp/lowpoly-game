import test from 'node:test';
import assert from 'node:assert/strict';

import { sampleAnimationProgress } from '../../src/air-style/values.mjs';

test('m641 sampler expiry boundary snaps float dust (2.007s at 2007ms)', () => {
  // 2.007 * 1000 is 2007.0000000000002 in float; the sample must not linger
  // one ulp short of the final phase.
  assert.deepEqual(
    sampleAnimationProgress({ duration: 2.007, iterationCount: 1, fillMode: 'forwards' }, 2007),
    { phase: 'after', progress: 1, iteration: 0 },
  );
  assert.equal(
    sampleAnimationProgress({ duration: 2.007, iterationCount: 1, fillMode: 'forwards' }, 2006.9).phase,
    'active',
  );
});

test('m641 sampler delay boundary snaps float dust', () => {
  assert.deepEqual(
    sampleAnimationProgress({ duration: 1, delay: 2.007, fillMode: 'both' }, 2007),
    { phase: 'active', progress: 0, iteration: 0 },
  );
  assert.equal(
    sampleAnimationProgress({ duration: 1, delay: 2.007, fillMode: 'both' }, 2006.9).phase,
    'before',
  );
  // Genuinely before the delay stays before (no over-snapping).
  assert.equal(
    sampleAnimationProgress({ duration: 1, delay: 2, fillMode: 'both' }, 1999.999999).phase,
    'before',
  );
});

test('m641 sampler multi-iteration and fractional-iteration expiry', () => {
  assert.deepEqual(
    sampleAnimationProgress({ duration: 2.007, iterationCount: 2, fillMode: 'forwards' }, 4014),
    { phase: 'after', progress: 1, iteration: 1 },
  );
  assert.deepEqual(
    sampleAnimationProgress({ duration: 2.007, iterationCount: 2.5, fillMode: 'forwards' }, 5017.5),
    { phase: 'after', progress: 0.5, iteration: 2 },
  );
  assert.deepEqual(
    sampleAnimationProgress({ duration: 2.007, iterationCount: 2, direction: 'alternate', fillMode: 'forwards' }, 4014),
    { phase: 'after', progress: 0, iteration: 1 },
  );
});

test('m641 sampler infinite iteration boundary rolls to next iteration start', () => {
  assert.deepEqual(
    sampleAnimationProgress({ duration: 2.007, iterationCount: 'infinite' }, 2007),
    { phase: 'active', progress: 0, iteration: 1 },
  );
  assert.deepEqual(
    sampleAnimationProgress({ duration: 2.007, iterationCount: 'infinite' }, 4014),
    { phase: 'active', progress: 0, iteration: 2 },
  );
});

test('m641 sampler mid-animation progress is untouched by snapping', () => {
  assert.deepEqual(
    sampleAnimationProgress({ duration: 0.3, iterationCount: 1, fillMode: 'forwards' }, 150),
    { phase: 'active', progress: 0.5, iteration: 0 },
  );
  const nearEnd = sampleAnimationProgress({ duration: 0.3, iterationCount: 1, fillMode: 'forwards' }, 299.999);
  assert.equal(nearEnd.phase, 'active');
  assert.ok(Math.abs(nearEnd.progress - 299.999 / 300) < 1e-12);
});

test('m641 sampler zero-duration and no-fill expiry with dust', () => {
  assert.deepEqual(
    sampleAnimationProgress({ duration: 0, fillMode: 'forwards' }, 0),
    { phase: 'after', progress: 1, iteration: 0 },
  );
  assert.deepEqual(
    sampleAnimationProgress({ duration: 0, delay: 2.007, fillMode: 'both' }, 2007),
    { phase: 'after', progress: 1, iteration: 0 },
  );
  assert.equal(sampleAnimationProgress({ duration: 2.007, iterationCount: 1, fillMode: 'none' }, 2007), null);
});
