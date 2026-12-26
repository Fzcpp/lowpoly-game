import test from 'node:test';
import assert from 'node:assert/strict';

import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import {
  compileCssTextsToRules,
  combineMediaQueries,
  parseCssTextToRules,
} from '../../src/air-assembly/css-text.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  decodeDrawInstances,
  colorMatches,
  assertClose,
} from './helpers.mjs';

const WASM = readFontShaperWasm();

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.viewport || { width: 800, height: 600, dpr: 1 },
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    cssTexts: options.cssTexts,
  });
  return { gl, platform, handle };
}

test('partial invalid selector list keeps valid complex selectors and drops only the invalid ones', () => {
  const compiled = compileCssTextsToRules(['.good, .bad..syntax { color: red; width: 20px; }']);
  assert.equal(compiled.rules.length, 1, 'rule with one valid selector survives');
  assert.equal(compiled.rules[0].selector, '.good');
  assert.deepEqual(compiled.rules[0].declarations, [
    { prop: 'color', value: 'red', important: false },
    { prop: 'width', value: '20px', important: false },
  ]);
  assert.equal(compiled.stats.skippedSelectors.length, 1);
  assert.equal(compiled.stats.skippedSelectors[0].selector, '.bad..syntax');
  assert.equal(compiled.stats.skippedRules, 0);
  assert.equal(compiled.stats.ruleCount, 1);

  const allInvalid = compileCssTextsToRules(['.bad..a, .bad..b { color: red; }']);
  assert.equal(allInvalid.rules.length, 0, 'rule with no valid selector is skipped');
  assert.equal(allInvalid.stats.skippedRules, 1);
  assert.equal(allInvalid.stats.skippedSelectors.length, 2);

  const reordered = compileCssTextsToRules(['.bad..syntax, .first, #ok { color: red; }']);
  assert.equal(reordered.rules.length, 1);
  assert.equal(reordered.rules[0].selector, '.first, #ok');
  assert.equal(reordered.stats.skippedSelectors.length, 1);
});

test('partial invalid selector list renders through the assembly while keeping stats', () => {
  const { gl, handle } = build({
    html: '<div class="good"></div>',
    cssTexts: ['.good, .bad..syntax { width: 40px; height: 20px; background: #00ff00; }'],
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.instanceCount, 1);
    const stats = handle.getStats().css;
    assert.equal(stats.ruleCount, 1);
    assert.equal(stats.skippedRules, 0);
    assert.equal(stats.skippedSelectors.length, 1);
    assert.equal(stats.skippedSelectors[0].selector, '.bad..syntax');
    const [instance] = decodeDrawInstances(gl);
    assertClose(assert, instance.posSize[2], 40);
    assertClose(assert, instance.posSize[3], 20);
    assert.ok(colorMatches(instance.color, [0, 1, 0, 1]));
  } finally {
    closeHandle(handle);
  }
});

test('nested @media with comma lists distributes into a cross-product of AND groups', () => {
  assert.equal(combineMediaQueries('screen, print', '(min-width: 500px)'), 'screen and (min-width: 500px), print and (min-width: 500px)');
  assert.equal(
    combineMediaQueries('(min-width: 400px), (min-height: 900px)', '(max-width: 1000px)'),
    '(min-width: 400px) and (max-width: 1000px), (min-height: 900px) and (max-width: 1000px)',
  );
  assert.equal(combineMediaQueries(null, ' (min-width: 500px) '), '(min-width: 500px)');

  const parsed = parseCssTextToRules('@media screen, print { @media (min-width: 500px) { .a { color: red; } } }');
  assert.equal(parsed.rules.length, 1);
  assert.equal(parsed.rules[0].media, 'screen and (min-width: 500px), print and (min-width: 500px)');
});

test('nested comma @media applies inner condition to every outer group in the assembly', () => {
  const html = [
    '<style>',
    '@media screen, print {',
    '  @media (min-width: 500px) {',
    '    .m { width: 50px; height: 20px; background: #00ff00; }',
    '  }',
    '}',
    '</style>',
    '<div class="m"></div>',
  ].join('');
  const wide = build({ html, viewport: { width: 800, height: 600, dpr: 1 } });
  const narrow = build({ html, viewport: { width: 400, height: 300, dpr: 1 } });
  try {
    const wideRes = wide.handle.renderFrame(10);
    const narrowRes = narrow.handle.renderFrame(10);
    assert.equal(wideRes.instanceCount, 1, 'wide viewport matches screen and (min-width: 500px)');
    assert.equal(wideRes.drawCalls, 1);
    assert.equal(narrowRes.instanceCount, 0, 'narrow viewport must not match via bare screen group');
    assert.equal(narrowRes.drawCalls, 0);
    const [instance] = decodeDrawInstances(wide.gl);
    assertClose(assert, instance.posSize[2], 50);
    assert.ok(colorMatches(instance.color, [0, 1, 0, 1]));
  } finally {
    closeHandle(wide.handle);
    closeHandle(narrow.handle);
  }
});

test('@media height and nested min-height queries evaluate against viewport height', () => {
  const exactHtml = [
    '<style>@media (height: 600px) { .h { width: 40px; height: 20px; background: #0000ff; } }</style>',
    '<div class="h"></div>',
  ].join('');
  const exact = build({ html: exactHtml, viewport: { width: 800, height: 600, dpr: 1 } });
  const shorter = build({ html: exactHtml, viewport: { width: 800, height: 500, dpr: 1 } });
  try {
    const exactRes = exact.handle.renderFrame(10);
    assert.equal(exactRes.instanceCount, 1);
    assert.equal(exactRes.drawCalls, 1);
    const [instance] = decodeDrawInstances(exact.gl);
    assertClose(assert, instance.posSize[2], 40);
    assert.ok(colorMatches(instance.color, [0, 0, 1, 1]));
    assert.equal(shorter.handle.renderFrame(10).instanceCount, 0, 'height:600px must not match 500px viewport');
  } finally {
    closeHandle(exact.handle);
    closeHandle(shorter.handle);
  }

  const nestedHtml = [
    '<style>',
    '@media screen, print {',
    '  @media (min-height: 600px) {',
    '    .tall { width: 60px; height: 20px; background: #ff8000; }',
    '  }',
    '}',
    '</style>',
    '<div class="tall"></div>',
  ].join('');
  const tallScreen = build({ html: nestedHtml, viewport: { width: 800, height: 700, dpr: 1 } });
  const shortScreen = build({ html: nestedHtml, viewport: { width: 800, height: 500, dpr: 1 } });
  try {
    assert.equal(tallScreen.handle.renderFrame(10).instanceCount, 1, 'nested min-height matches tall viewport');
    assert.equal(shortScreen.handle.renderFrame(10).instanceCount, 0, 'nested min-height rejects short viewport');
  } finally {
    closeHandle(tallScreen.handle);
    closeHandle(shortScreen.handle);
  }
});
