import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseSelector,
  SelectorSyntaxError,
} from '../../tools/css-state-compiler/selector-ast.mjs';
import {
  compileSelectorList,
} from '../../tools/css-state-compiler/state-conditions.mjs';

test('ADV-1 compileSelectorList collectErrors 对 list 级语法错误诚实收集而非抛错绕过', () => {
  for (const sel of ['', '   ', ',', '.a,', '.a /* unterminated']) {
    const compiled = compileSelectorList(sel, { collectErrors: true });
    assert.equal(compiled.conditions.length, 0, `${JSON.stringify(sel)} 不应产生 condition`);
    assert.ok(compiled.unsupported.length >= 1, `${JSON.stringify(sel)} 应收集 unsupported 条目`);
    assert.equal(compiled.unsupported[0].kind, 'syntax-error');
    assert.equal(compiled.evaluate({ self: { classes: ['a'] } }), false);
  }
  assert.throws(() => compileSelectorList('', { collectErrors: true, strict: true }), SelectorSyntaxError);
  assert.throws(() => compileSelectorList(''), SelectorSyntaxError);
});

test('ADV-2 属性名大小写：实体侧大小写变体键与 selector 侧对称回退', () => {
  const byName = compileSelectorList('[data-x="v"]');
  assert.equal(byName.evaluate({ self: { attrs: { 'data-x': 'v' } } }), true);
  assert.equal(byName.evaluate({ self: { attrs: { 'DATA-X': 'v' } } }), true);
  assert.equal(byName.evaluate({ self: { attrs: { 'Data-X': 'v' } } }), true);
  assert.equal(byName.evaluate({ self: { attrs: new Map([['DATA-X', 'v']]) } }), true);
  assert.equal(byName.evaluate({ self: { attrs: new Map([['data-x', 'v']]) } }), true);
  assert.equal(byName.evaluate({ self: { attrs: { 'data-x': 'other' } } }), false);

  const byId = compileSelectorList('#main');
  assert.equal(byId.evaluate({ self: { attrs: { ID: 'main' } } }), true);
  assert.equal(byId.evaluate({ self: { attrs: { id: 'main' } } }), true);
  assert.equal(byId.evaluate({ self: { attrs: new Map([['ID', 'main']]) } }), true);
});

test('ADV-3 非法 CSS 标识符起始被诚实拒绝，合法转义与 --custom 仍可解析', () => {
  const bad = ['.123', '#123', '[123="v"]', '.-5x', '.-', '#-5', 'div.-5x'];
  for (const sel of bad) {
    assert.throws(
      () => parseSelector(sel),
      (err) => err instanceof SelectorSyntaxError && err.syntax === true,
      `${sel} 应抛 SelectorSyntaxError`,
    );
  }
  assert.deepEqual(parseSelector('.\\31 23').selectors[0][0].classes, ['123']);
  assert.deepEqual(parseSelector('.--x').selectors[0][0].classes, ['--x']);
  assert.deepEqual(parseSelector('.-foo').selectors[0][0].classes, ['-foo']);
});

test('ADV-4 :enabled 与 :disabled 在缺 pseudoStates 时互补，不同时为假', () => {
  const en = compileSelectorList(':enabled');
  const dis = compileSelectorList(':disabled');
  assert.equal(en.evaluate({ self: {} }), true);
  assert.equal(dis.evaluate({ self: {} }), false);
  assert.equal(en.evaluate({}), true);
  assert.equal(en.evaluate({ self: { pseudoStates: {} } }), true);
  assert.equal(en.evaluate({ self: { pseudoStates: { disabled: true } } }), false);
  assert.equal(dis.evaluate({ self: { pseudoStates: { disabled: true } } }), true);
  assert.equal((en.evaluate({ self: {} }) ? 1 : 0) + (dis.evaluate({ self: {} }) ? 1 : 0), 1);
});

test('ADV-5 编译结果公开字段防别名篡改：外部修改不回污染求值与 toJSON', () => {
  const c1 = compileSelectorList('[data-x="v"]');
  try { c1.conditions[0].attrChecks[0].value = 'other'; } catch { /* frozen copy rejects writes in strict mode */ }
  assert.equal(c1.evaluate({ self: { attrs: { 'data-x': 'v' } } }), true);

  const c2 = compileSelectorList('.card');
  const cond2 = c2.conditions[0];
  try { cond2.requiredClasses.push('bogus'); } catch { /* defensive copy */ }
  try { cond2.selfMask.requiredClasses.push('bogus'); } catch { /* frozen */ }
  assert.equal(c2.evaluate({ self: { classes: ['card'] } }), true);

  const c3 = compileSelectorList('.card::before');
  c3.pseudoElements.push('bogus');
  assert.deepEqual(c3.toJSON().pseudoElements, ['before']);

  const c4 = compileSelectorList('.card:hover');
  try { c4.conditions[0].pseudoRequirements.hover = false; } catch { /* frozen copy */ }
  assert.equal(c4.evaluate({ self: { classes: ['card'], pseudoStates: { hover: true } } }), true);
});

test('ADV-6 options === null 不应崩溃：公开 API 容忍 null options', () => {
  assert.doesNotThrow(() => parseSelector('.a', null));
  assert.doesNotThrow(() => compileSelectorList('.a', null));
  assert.equal(compileSelectorList('.a', null).evaluate({ self: { classes: ['a'] } }), true);
});
