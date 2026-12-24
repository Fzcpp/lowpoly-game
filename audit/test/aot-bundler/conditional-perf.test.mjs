import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  compileConditionalTemplateBundle,
  extractConditionalFragmentModel,
  instantiateConditionalTemplate,
  matchConditionalHtml,
  __matchConditionalHtmlWithOptions,
} from '../../tools/aot-bundler/conditional-fragments.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');

function readJsonLf(rel) {
  return JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, rel), 'utf8').replace(/\r\n?/g, '\n'));
}

function makePrng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// P1 perf Repro 1: 3 isomorphic variants maxCount:32 with WRONG_TAIL negative control

test('perf R2-1: 3-variant maxCount:32 negative controls (WRONG_TAIL) at n=8/10/12/16 return matched:false under 300ms each', () => {
  const model = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL_FIXED</span></div>', {
    conditionalSlots: [{
      name: 'items',
      position: 1,
      maxCount: 32,
      variantTemplates: ['<i class="a">__M0_EXPR_1__</i>', '<i class="a">__M0_EXPR_2__</i>', '<i class="a">__M0_EXPR_3__</i>'],
    }],
  });

  const timings = [];
  for (const n of [8, 10, 12, 16]) {
    const html = '<div class="wrap"><span class="h">H</span>'
      + Array.from({ length: n }, (_, i) => `<i class="a">v${i}</i>`).join('')
      + '<span class="t">WRONG_TAIL</span></div>';
    const t0 = performance.now();
    const r = matchConditionalHtml(model, html);
    const ms = performance.now() - t0;
    timings.push(`${n}:${ms.toFixed(2)}ms`);
    assert.equal(r.matched, false, `n=${n} must return matched:false`);
    assert.equal(r.variantSelection, null);
    assert.equal(r.slotValues, null);
    assert.ok(ms < 300, `n=${n} match took ${ms.toFixed(2)}ms, expected <300ms`);
  }
  console.log(`[M89 perf] synthetic 3-var maxCount:32 WRONG_TAIL timings: ${timings.join(', ')}`);
});

// ---------------------------------------------------------------------------
// P1 perf Repro 2: childIndex point insertion with isomorphic variants n=16

test('perf R2-2: childIndex point insertion with 3 isomorphic variants maxCount:32 at n=16 negative control under 300ms', () => {
  const model = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL_FIXED</span></div>', {
    conditionalSlots: [{
      name: 'items',
      position: { parentNodeIndex: 0, childIndex: 2 },
      maxCount: 32,
      variantTemplates: ['<i class="a">__M0_EXPR_1__</i>', '<i class="a">__M0_EXPR_2__</i>', '<i class="a">__M0_EXPR_3__</i>'],
    }],
  });
  const timings = [];
  for (const n of [8, 16]) {
    const html = '<div class="wrap"><span class="h">H</span>'
      + Array.from({ length: n }, (_, i) => `<i class="a">v${i}</i>`).join('')
      + '<span class="t">WRONG_TAIL</span></div>';
    const t0 = performance.now();
    const r = matchConditionalHtml(model, html);
    const ms = performance.now() - t0;
    timings.push(`${n}:${ms.toFixed(2)}ms`);
    assert.equal(r.matched, false);
    assert.equal(r.variantSelection, null);
    assert.equal(r.slotValues, null);
    assert.ok(ms < 300, `childIndex n=${n} match took ${ms.toFixed(2)}ms, expected <300ms`);
  }
  console.log(`[M89 perf] childIndex 3-var maxCount:32 WRONG_TAIL timings: ${timings.join(', ')}`);
});

// ---------------------------------------------------------------------------
// P1 perf Repro 3 & 4: real M0a 363:10 .detail-stats with 2 isomorphic variants maxCount:16

function build363Model() {
  const snapshot = readJsonLf('tools/aot-bundler/m0a-template-skeletons.json');
  const baseRec = snapshot.games['clash-royale']['src/main.ts:363:10'];
  const itemRec = snapshot.games['clash-royale']['src/main.ts:374:39'];
  return compileConditionalTemplateBundle(baseRec.rawSkeletonText, {
    exprs: baseRec.exprs,
    conditionalSlots: [{
      name: 'stats',
      slotIndex: 8,
      maxCount: 16,
      variantTemplates: [
        { key: 's1', template: itemRec.rawSkeletonText, exprs: itemRec.exprs },
        { key: 's2', template: itemRec.rawSkeletonText, exprs: itemRec.exprs },
      ],
    }],
  });
}

test('perf R2-3/R2-4: real M0a 363:10 with two isomorphic detail-stat variants (maxCount:16) rejects rogue sibling fast and accepts n=16 positive', () => {
  const model = build363Model();
  const baseVals = { 0: '#7fa8c9', 1: 'icon.png', 2: '普通', 3: '部队', 4: '骑士', 5: '3', 6: '未加入当前卡组', 7: '近战单位描述' };
  const negTimings = [];
  for (const n of [12, 14, 16]) {
    const stats = Array.from({ length: n }, (_, i) => ({ 0: '生命', 1: String(660 + i) }));
    // Mix s1/s2 isomorphic variants in input to exercise cross-variant ambiguity.
    const sel = Array.from({ length: n }, (_, i) => (i % 2 === 0 ? 's1' : 's2'));
    const goodHtml = instantiateConditionalTemplate(model, { ...baseVals, stats }, { stats: sel });
    const openTag = '<div class="detail-stats">';
    const openIdx = goodHtml.indexOf(openTag) + openTag.length;
    // 363:10 is a multi-root fragment whose last root is .detail-stats: ends with '\n    </div>\n  '.
    const closeStatsIdx = goodHtml.indexOf('\n    </div>\n  ', openIdx);
    assert.ok(openIdx > openTag.length && closeStatsIdx > openIdx, 'locate .detail-stats closing tag');
    const negHtml = `${goodHtml.slice(0, closeStatsIdx)}<u class="rogue">?</u>${goodHtml.slice(closeStatsIdx)}`;

    const t0 = performance.now();
    const r = matchConditionalHtml(model, negHtml);
    const ms = performance.now() - t0;
    negTimings.push(`${n}:${ms.toFixed(2)}ms`);
    assert.equal(r.matched, false, `363:10 n=${n} rogue sibling must return matched:false`);
    assert.equal(r.variantSelection, null);
    assert.equal(r.slotValues, null);
    assert.ok(ms < 300, `363:10 n=${n} negative match took ${ms.toFixed(2)}ms, expected <300ms`);

    // Positive check: without rogue element, matched:true, instance count == n and lossless round-trip.
    // (s1 and s2 intentionally share identical item HTML, so s1 is deterministically chosen first.)
    const tp0 = performance.now();
    const rPos = matchConditionalHtml(model, goodHtml);
    const msPos = performance.now() - tp0;
    assert.equal(rPos.matched, true, `363:10 n=${n} valid HTML must match`);
    assert.equal(Array.isArray(rPos.variantSelection.stats), true);
    assert.equal(rPos.variantSelection.stats.length, n);
    assert.ok(rPos.variantSelection.stats.every((vk) => vk === 's1' || vk === 's2'));
    assert.equal(instantiateConditionalTemplate(model, rPos.slotValues, rPos.variantSelection), goodHtml);
    assert.ok(msPos < 300, `363:10 n=${n} positive match took ${msPos.toFixed(2)}ms, expected <300ms`);
    if (n === 16) {
      console.log(`[M89 perf] 363:10 n=16 positive match: ${msPos.toFixed(2)}ms`);
    }
  }
  console.log(`[M89 perf] 363:10 dual-isomorphic maxCount:16 rogue negative timings: ${negTimings.join(', ')}`);
});

// ---------------------------------------------------------------------------
// Hard evidence: failCache + pruning ON vs brute-force (failCache + pruning OFF)

test('memoization & pruning equivalence: 300+ model x HTML fuzz combinations give identical results to brute-force (no cache, no pruning)', () => {
  const rand = makePrng(0xF0222025);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];

  const bases = [
    '<div class="w"><span class="h">H</span><span class="t">T</span></div>',
    '<ul><li class="a">1</li><li class="b">2</li><li class="c">3</li></ul>',
    '<div><i>A</i> | <i>B</i> | <i>C</i></div>',
    '<div><span>pre-__M0_EXPR_0__-post</span><b>END</b></div>',
  ];
  const vPools = [
    ['<i class="a">x1</i>', '<i class="a">__M0_EXPR_1__</i>', '<i class="b">Y</i>'],
    ['<li class="opt">__M0_EXPR_2__</li>', '<li class="opt"><b>Z</b></li>'],
    ['<em class="e1">a</em>', '<em class="e2">__M0_EXPR_3__</em>', '<u class="u1">u</u>'],
  ];

  const models = [];
  for (let mIdx = 0; mIdx < 36; mIdx += 1) {
    const base = bases[mIdx % bases.length];
    const mode = mIdx % 4;
    let model;
    if (mode === 0) {
      // Same-position multiple variants (some isomorphic, some distinct) + overlapping wrap
      model = compileConditionalTemplateBundle(base, {
        conditionalSlots: [{ name: 'items', position: 1, maxCount: 3, variantTemplates: vPools[mIdx % vPools.length] }],
      });
    } else if (mode === 1) {
      // Multiple slots where earlier fragment choice affects whether later fixed elements align
      model = compileConditionalTemplateBundle(base, {
        conditionalSlots: [
          { name: 'a', position: 1, maxCount: 2, variantTemplates: ['<i class="a">__M0_EXPR_10__</i>', '<i class="a">vX</i>'] },
          { name: 'b', position: 2, maxCount: 2, variantTemplates: ['<i class="b">__M0_EXPR_11__</i>', '<u>U</u>'] },
        ],
      });
    } else if (mode === 2) {
      // Auto-induced model (exercises childSpan wrap + induced slots)
      const s = (p, q, r, salt) => `<div class="w"><span class="h">${salt}</span>${p ? `<i class="x">P${salt}</i>` : ''}<span class="t">T</span>${q ? `<em class="q">Q${salt}</em>` : ''}${r ? `<b class="r">R${salt}</b>` : ''}</div>`;
      model = extractConditionalFragmentModel(bases[0], [
        s(true, true, false, 1), s(false, true, true, 2), s(true, false, true, 3),
        s(false, false, false, 4), s(true, true, true, 5), s(false, true, false, 6),
      ]);
    } else {
      // Inline slot with custom plain-text wraps + 2 variants
      model = compileConditionalTemplateBundle(base, {
        conditionalSlots: [{ name: 'x', slotIndex: 0, beforeHtml: '[', afterHtml: ']', emptyHtml: '-', maxCount: 2, variantTemplates: ['<b class="x">__M0_EXPR_5__</b>', '<i class="y">Y</i>'] }],
      });
    }
    models.push(model);
  }

  const cases = [];
  for (let mIdx = 0; mIdx < models.length; mIdx += 1) {
    const model = models[mIdx];
    const htmlSet = new Set();
    // Generate valid model outputs with random variants and slot values.
    for (let k = 0; k < 12; k += 1) {
      const sel = {};
      const vals = {};
      for (const s of model.slots) if (s.m0aSlotType !== 'FragmentSlot') vals[s.slotIndex] = `v${Math.floor(rand() * 4)}`;
      for (const cs of model.conditional.slots) {
        const c = Math.floor(rand() * Math.min(cs.maxCount + 1, 3));
        const arr = [];
        const subArr = [];
        for (let j = 0; j < c; j += 1) {
          const v = cs.variants[Math.floor(rand() * cs.variants.length)];
          arr.push(v.key);
          const sub = {};
          for (const sd of v.slots) sub[sd.slotIndex] = pick(['alpha', 'beta', 'v0', 'x1', 'A', 'B', 'vX']);
          subArr.push(sub);
        }
        sel[cs.name] = arr.length === 0 ? null : arr.length === 1 ? arr[0] : arr;
        if (c === 1) vals[cs.name] = subArr[0];
        else if (c > 1) vals[cs.name] = subArr;
      }
      try {
        htmlSet.add(instantiateConditionalTemplate(model, vals, sel));
      } catch { /* skip invalid random combination */ }
    }

    // Mutate HTMLs in ways that flip success/failure at different positions (prefix, middle, tail).
    const originals = Array.from(htmlSet);
    for (const h of originals) {
      htmlSet.add(h.replace('</span>', '</span><u class="rogue">?</u>'));
      htmlSet.add(h.replace(/<\/div>$/, '<span class="rogue">R</span></div>'));
      htmlSet.add(h.replace('T</span>', 'WRONG</span>'));
      htmlSet.add(h.replace('class="a"', 'class="b"'));
      htmlSet.add(h.replace('<li class="c">3</li>', ''));
      htmlSet.add(h.replace('<li class="c">3</li>', '<li class="c">3</li><li class="a">1</li>'));
      // Swap first two sibling elements to break ordering while preserving element shapes
      const swapped = h.replace(/(<i class="a">[^<]*<\/i>)(<i class="a">[^<]*<\/i>)/, '$2$1');
      htmlSet.add(swapped);
    }
    // Purely unrelated structures
    for (let k = 0; k < 5; k += 1) {
      htmlSet.add(`<div><i class="a">${pick(['x1', 'y', 'v2', 'vX'])}</i>${pick(['', '<em>Z</em>', '<i>Y</i>'])}</div>`);
    }
    for (const html of htmlSet) cases.push({ model, html, tag: mIdx });
  }
  assert.ok(cases.length >= 300, `fuzz corpus must contain >=300 cases (got ${cases.length})`);

  let matchedTrueCount = 0;
  let matchedFalseCount = 0;
  for (let i = 0; i < cases.length; i += 1) {
    const { model, html, tag } = cases[i];
    const withCache = matchConditionalHtml(model, html);
    const brute = __matchConditionalHtmlWithOptions(model, html, { disableFailCache: true, disablePruning: true });
    assert.equal(withCache.matched, brute.matched, `case #${i} (model #${tag}) matched mismatch with cache=${withCache.matched} brute=${brute.matched}: ${html}`);
    if (withCache.matched) {
      matchedTrueCount += 1;
      assert.deepEqual(withCache.variantSelection, brute.variantSelection, `case #${i} variantSelection mismatch`);
      assert.deepEqual(withCache.slotValues, brute.slotValues, `case #${i} slotValues mismatch`);
    } else {
      matchedFalseCount += 1;
      assert.equal(withCache.variantSelection, null);
      assert.equal(withCache.slotValues, null);
    }
  }
  console.log(`[M89 fuzz] cache+pruning vs brute-force equivalence: ${cases.length} cases verified (${matchedTrueCount} matched:true, ${matchedFalseCount} matched:false), 0 mismatches`);
});

// Test hook source guardrail: internal hook is pure data/JS with no node: imports
test('source guardrails on updated conditional-fragments.mjs (pure LF, no node:, no eval/new Function)', () => {
  const src = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'aot-bundler', 'conditional-fragments.mjs'), 'utf8');
  assert.equal(src.includes('\r'), false);
  assert.equal(/\bnode:/.test(src), false);
  assert.equal(/\beval\s*\(|new\s+Function\s*\(/.test(src), false);
});

test('perf R2-4b: n=16 positive match with distinguishable variants recovers exact variantSelection and finishes under 300ms', () => {
  const keyedModel = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL_FIXED</span></div>', {
    conditionalSlots: [{
      name: 'items',
      position: 1,
      maxCount: 32,
      variantTemplates: [
        { key: 'v1', template: '<i class="a">T:__M0_EXPR_1__</i>' },
        { key: 'v2', template: '<i class="a">K-fixed</i>' },
        { key: 'v3', template: '<i class="b">B-fixed</i>' },
      ],
    }],
  });
  const selArr2 = Array.from({ length: 16 }, (_, i) => ['v1', 'v2', 'v3'][i % 3]);
  const vals = { items: selArr2.map((vk, i) => (vk === 'v1' ? { 0: `v${i}` } : {})) };
  const html = instantiateConditionalTemplate(keyedModel, vals, { items: selArr2 });
  const t0 = performance.now();
  const r = matchConditionalHtml(keyedModel, html);
  const ms = performance.now() - t0;
  assert.equal(r.matched, true);
  assert.deepEqual(r.variantSelection, { items: selArr2 });
  assert.ok(ms < 300, `distinguishable positive n=16 took ${ms.toFixed(2)}ms, expected <300ms`);
});
