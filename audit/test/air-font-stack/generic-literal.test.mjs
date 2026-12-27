import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GENERIC_FONT_FAMILIES,
  resolveGenericFamily,
  parseFontFamilyList,
  createFontStack,
} from '../../src/air-font-stack/index.mjs';

test('quoted generic keywords resolve literally, not through the generic map', () => {
  const stack = createFontStack();
  assert.deepEqual(stack.resolveChain('"serif"').map((f) => f.family), []);
  assert.deepEqual(stack.resolveChain('serif').map((f) => f.family), ['Times New Roman']);
  assert.deepEqual(stack.resolveChain('"sans-serif"').map((f) => f.family), []);
  assert.deepEqual(stack.resolveChain("'monospace'").map((f) => f.family), []);
});

test('escaped generic keywords resolve literally, not through the generic map', () => {
  const stack = createFontStack();
  assert.deepEqual(stack.resolveChain(String.raw`s\65 rif`).map((f) => f.family), []);
  assert.deepEqual(stack.resolveChain(String.raw`\73 erif`).map((f) => f.family), []);
  assert.deepEqual(stack.resolveChain(String.raw`s\61 ns-serif`).map((f) => f.family), []);
});

test('literal face named as a generic keyword wins for quoted and escaped input', () => {
  const literal = { family: 'serif', weight: 400, file: 'lit-serif.ttf' };
  const times = { family: 'Times New Roman', weight: 400, file: 'times.ttf' };
  const stack = createFontStack({ faces: [literal, times] });
  assert.deepEqual(stack.resolveChain('"serif"'), [literal]);
  assert.deepEqual(stack.resolveChain(String.raw`s\65 rif`), [literal]);
  assert.deepEqual(stack.resolveChain(String.raw`\73 erif`), [literal]);
  assert.deepEqual(stack.resolveChain('serif'), [times]);
});

test('parsed arrays keep literal/generic kind through resolveChain', () => {
  const stack = createFontStack();
  const quoted = parseFontFamilyList('"serif", Arial');
  assert.deepEqual(stack.resolveChain(quoted).map((f) => f.family), ['Arial']);
  const plain = parseFontFamilyList('serif, Arial');
  assert.deepEqual(stack.resolveChain(plain).map((f) => f.family), ['Times New Roman', 'Arial']);
  const escaped = parseFontFamilyList(String.raw`s\65 rif, Arial`);
  assert.deepEqual(stack.resolveChain(escaped).map((f) => f.family), ['Arial']);
});

test('hand-built family arrays keep legacy generic resolution', () => {
  const stack = createFontStack();
  assert.deepEqual(stack.resolveChain(['serif']).map((f) => f.family), ['Times New Roman']);
  assert.deepEqual(stack.resolveChain(['"serif"']).map((f) => f.family), []);
});

test('vendor system-ui aliases resolve to Segoe UI without changing the generic map', () => {
  assert.equal(resolveGenericFamily('-apple-system'), 'Segoe UI');
  assert.equal(resolveGenericFamily('BlinkMacSystemFont'), 'Segoe UI');
  assert.equal(resolveGenericFamily('blinkmacsystemfont'), 'Segoe UI');
  assert.equal(Object.prototype.hasOwnProperty.call(GENERIC_FONT_FAMILIES, '-apple-system'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(GENERIC_FONT_FAMILIES, 'blinkmacsystemfont'), false);
  const stack = createFontStack();
  assert.deepEqual(stack.resolveChain('-apple-system').map((f) => f.family), ['Segoe UI']);
  assert.deepEqual(stack.resolveChain('BlinkMacSystemFont').map((f) => f.family), ['Segoe UI']);
  assert.deepEqual(stack.resolveChain('-apple-system, BlinkMacSystemFont, system-ui').map((f) => f.family), ['Segoe UI']);
});

test('quoted vendor aliases stay literal', () => {
  const stack = createFontStack();
  assert.deepEqual(stack.resolveChain('"-apple-system"').map((f) => f.family), []);
  assert.deepEqual(stack.resolveChain('"BlinkMacSystemFont"').map((f) => f.family), []);
});

test('parseFontFamilyList output stays byte-identical for kind-tracked inputs', () => {
  assert.deepEqual(parseFontFamilyList('"serif", sans-serif'), ['serif', 'sans-serif']);
  assert.deepEqual(parseFontFamilyList(String.raw`s\65 rif, Arial`), ['serif', 'Arial']);
  assert.deepEqual(parseFontFamilyList('Arial, "Segoe UI", serif'), ['Arial', 'Segoe UI', 'serif']);
});

test('long quoted/escaped generic stacks stay linear and deduplicated', () => {
  const stack = createFontStack();
  const parts = [];
  for (let i = 0; i < 1200; i += 1) parts.push(`"serif"`);
  parts.push('serif', 'Arial', 'sans-serif');
  const chain = stack.resolveChain(parts.join(', '));
  assert.deepEqual(chain.map((f) => f.family), ['Times New Roman', 'Arial']);
});
