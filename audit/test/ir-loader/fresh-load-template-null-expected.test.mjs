import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTemplatePackage,
  createValidatedContext,
  isValidPackage,
  openTemplatePackage,
  validatePackage,
} from '../../src/ir-loader/index.mjs';

// options.expected: null is the JavaScript idiom for "no expectation".
// checkExpectedHashes already treats null as absent (opts.expected || {}),
// but internalValidatePackage read opts.expected before that guard and
// crashed with "Cannot read properties of null". The fresh-open, validated
// (createValidatedContext) and token-reuse paths must all accept null.

function fixture() {
  return buildTemplatePackage({
    schemaHash: 0x11223344,
    engineHash: 0x05060708,
    templates: [{ templateKeyU32: 1, templateId: 1, defaultBytes: { f32: [1] } }],
  });
}

test('expected: null behaves as no expectation on the fresh-open path', () => {
  const bytes = fixture();
  assert.equal(validatePackage(bytes, { expected: null }).valid, true);
  assert.equal(isValidPackage(bytes, { expected: null }), true);
  assert.equal(openTemplatePackage(bytes, { expected: null }).templateIndex, 0);
});

test('expected: null behaves as no expectation on the token paths', () => {
  const bytes = fixture();
  const token = createValidatedContext(bytes, { expected: null });
  assert.equal(validatePackage(bytes, { validatedContext: token, expected: null }).valid, true);
  assert.equal(openTemplatePackage(bytes, { validatedContext: token, expected: null }).templateIndex, 0);
});

test('non-object expected is still rejected honestly (no silent skip)', () => {
  const bytes = fixture();
  assert.throws(() => validatePackage(bytes, { expected: 42 }), /options\.expected must be an object/i);
  assert.throws(() => validatePackage(bytes, { expected: 'x' }), /options\.expected must be an object/i);
  assert.equal(isValidPackage(bytes, { expected: 42 }), false);
});

test('object expected still binds hashes; wrong value still rejected', () => {
  const bytes = fixture();
  assert.equal(validatePackage(bytes, { expected: { schemaHash: 0x11223344 } }).valid, true);
  assert.throws(
    () => validatePackage(bytes, { expected: { schemaHash: 0x11223345 } }),
    /schemaHash mismatch/i,
  );
});
