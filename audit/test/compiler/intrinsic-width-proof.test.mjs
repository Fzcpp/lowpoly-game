import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  INTRINSIC_WIDTH_PROOF_POLICIES,
  INTRINSIC_WIDTH_PROOF_VERSION,
  INTRINSIC_WIDTH_REASON_CODES,
  SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION,
  SEC_SLOTS,
  compileAir1Package,
  compileAir1PackageWithIntrinsicProof,
  proveIntrinsicWidthIsolation,
  proveTemplatesIntrinsicWidth,
  verifyCompiledPackage,
} from '../../tools/compiler/compile-templates.mjs';
import {
  compileM0aReportToAir1,
  loadM0aReport,
  DEFAULT_M0A_REPORT_PATH,
} from '../../tools/compiler/from-m0a.mjs';
import {
  openContainer,
} from '../../src/ir/container.mjs';
import {
  openTemplateDescriptors,
  validatePackage,
} from '../../src/ir-loader/load-template.mjs';
import { decodeIntrinsicWidthIsolation } from '../../src/ir-loader/patch-codec.mjs';
import { validateAir1Bytes } from '../../src/package-validator/validate-bundle.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');

function baseTemplateWithNodes(extraSlots = [], extraNodes = []) {
  const nodes = [
    { tag: 'div', parentLocalIndex: null, staticClasses: 'root', childStartIndex: 1, childCount: 1 },
    ...extraNodes,
  ];
  // Ensure node[1] exists as parent for node[0]'s children unless extraNodes provided.
  return { nodes, extraSlots };
}

test('static prover: fixed px block width proven true and compiled AIR1 slotFlags bit0 round-trips via M27 openTemplateDescriptors', () => {
  const templates = [{
    templateSourceId: 'test/hud-score',
    nodes: [
      { tag: 'div', parentLocalIndex: null, staticClasses: 'hud', childStartIndex: 1, childCount: 1 },
      { tag: 'div', parentLocalIndex: 0, staticClasses: 'score', childStartIndex: 1, childCount: 0 },
    ],
    slots: [
      { name: 'scoreText', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: 1 },
      { name: 'bar', kind: 'progress', byteOffset: 4, targetType: 'f32', ownerNodeLocalIndex: 1 },
    ],
  }];
  const styleRules = [
    { selector: '.hud', declarations: 'width: 400px; display: block; white-space: nowrap; overflow: hidden;' },
    { selector: '.hud .score', declarations: { width: '150px', display: 'block', 'white-space': 'nowrap', overflow: 'hidden' } },
  ];

  // Direct prover API:
  const direct = proveIntrinsicWidthIsolation(templates[0].slots[0], { rules: styleRules, nodes: templates[0].nodes });
  assert.equal(direct.proven, true);
  assert.equal(direct.reasonCode, 'fixed-px-block-width');
  assert.ok(Array.isArray(direct.evidence) && direct.evidence.length > 0);

  // Non-text slot never proven:
  const nonText = proveIntrinsicWidthIsolation(templates[0].slots[1], { rules: styleRules, nodes: templates[0].nodes });
  assert.equal(nonText.proven, false);
  assert.equal(nonText.reasonCode, INTRINSIC_WIDTH_REASON_CODES.NOT_TEXT_SLOT);

  // Default off: no auto inference, byte-identical to baseline input.
  const baselineAb = compileAir1Package({ templates });
  assert.equal(baselineAb.intrinsicProofs, undefined, 'proof metadata not attached when proof not enabled');
  const baselineDescs = openTemplateDescriptors(baselineAb);
  assert.equal(baselineDescs[0].slots[0].slotFlags & SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION, 0);

  // Opt-in via intrinsicWidthProof: true:
  const input = { templates, styleRules, intrinsicWidthProof: true };
  const snapshotBefore = JSON.stringify(input);
  const ab = compileAir1Package(input);
  assert.equal(JSON.stringify(input), snapshotBefore, 'compiler must not mutate caller input when proving');
  assert.ok(ab instanceof ArrayBuffer);
  assert.ok(Array.isArray(ab.intrinsicProofs), 'non-enumerable intrinsicProofs audit array attached');
  assert.equal(ab.intrinsicProofs.length, 1);
  assert.equal(ab.intrinsicProofs[0].proven, true);
  assert.equal(ab.intrinsicProofs[0].appliedIntrinsicWidthIsolation, true);
  assert.equal(ab.intrinsicProofSummary.provenCount, 1);
  assert.equal(ab.intrinsicProofSummary.textSlotCount, 1);

  // Byte layout unchanged in section set/count; slotFlags bit0 written in SEC_SLOTS.
  const container = openContainer(ab);
  const slotsU32 = container.viewU32(container.sectionByType(SEC_SLOTS).index);
  assert.equal(slotsU32[4] & SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION, SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION, 'SEC_SLOTS word 4 slotFlags bit0 set');
  assert.equal(slotsU32[8 + 4] & SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION, 0, 'non-text progress slot never gets bit0 from proof');

  // End-to-end M27 loader read-back:
  const descs = openTemplateDescriptors(ab);
  assert.equal(descs[0].slots[0].slotFlags & 1, 1);
  assert.equal(descs[0].slots[0].intrinsicWidthIsolation, true);
  assert.equal(descs[0].slots[0].flags & 1, 1);
  assert.equal(descs[0].slots[1].intrinsicWidthIsolation, false);
  assert.equal(decodeIntrinsicWidthIsolation(descs[0].slots[0].slotFlags), true);

  // M27 validatePackage and M67 validateAir1Bytes package checks pass:
  assert.equal(validatePackage(ab).valid, true);
  const m67 = validateAir1Bytes(ab, { expectedSchemaHash: false, allowSyntheticSlotOffsets: true });
  assert.equal(m67.ok, true, `M67 validateAir1Bytes must pass: ${JSON.stringify(m67.errors)}`);
  assert.equal(verifyCompiledPackage(ab).valid, true);
  // Byte-for-byte deterministic on repeat with proof enabled:
  const ab2 = compileAir1Package({ templates, styleRules, intrinsicWidthProof: true });
  assert.deepEqual(new Uint8Array(ab), new Uint8Array(ab2));
});

test('static prover: flex item min-width:auto trap and flex:0 0 / min-width:0 + flex-shrink:0 lock rules', () => {
  const slot = { type: 'text', nodeIndex: 1 };
  const flexNodesOnlyWidth = [
    { tag: 'div', parentLocalIndex: null, style: 'display:flex; width:300px;' },
    { tag: 'span', parentLocalIndex: 0, style: 'display:block; width:150px;' },
  ];
  // 1) Only width:150px on flex item: min-width:auto -> proven false even with shrink:0 (auto min content can enlarge):
  const r1 = proveIntrinsicWidthIsolation(slot, { nodes: flexNodesOnlyWidth });
  assert.equal(r1.proven, false);
  assert.equal(r1.reasonCode, 'flex-item-auto-min-width');

  // Also when flex-shrink is explicitly 0 but min-width still auto -> still false!
  const r1b = proveIntrinsicWidthIsolation(slot, {
    rules: [{ selector: '.it', style: 'width:150px; flex-shrink:0;' }],
    nodes: [
      { tag: 'div', staticClasses: 'row', style: 'display:flex; width:300px;' },
      { tag: 'div', staticClasses: 'it', parentLocalIndex: 0 },
    ],
  });
  assert.equal(r1b.proven, false);
  assert.equal(r1b.reasonCode, 'flex-item-auto-min-width');

  // And default flex-shrink:1 with min-width:0 -> shrinkable -> false with flex-item-shrinkable:
  const r1c = proveIntrinsicWidthIsolation(slot, {
    nodes: [
      { tag: 'div', style: 'display:flex; width:300px;' },
      { tag: 'span', parentLocalIndex: 0, style: 'width:150px; min-width:0px;' },
    ],
  });
  assert.equal(r1c.proven, false);
  assert.equal(r1c.reasonCode, 'flex-item-shrinkable');

  // 2) Adding min-width:0px AND flex-shrink:0 -> proven true:
  const lockedNodes = [
    { tag: 'div', style: 'display:flex; width:300px;' },
    { tag: 'span', parentLocalIndex: 0, style: 'display:block; width:150px; min-width:0px; flex-shrink:0;' },
  ];
  const r2 = proveIntrinsicWidthIsolation(slot, { nodes: lockedNodes });
  assert.equal(r2.proven, true);
  assert.equal(r2.reasonCode, 'flex-fixed-px-width-locked');
  assert.equal(r2.provenWidthPx, 150);

  // 3) flex: 0 0 150px + min-width:0px -> proven true with flex-fixed-basis-min-zero; without min-width:0 -> false:
  const r3 = proveIntrinsicWidthIsolation(slot, {
    nodes: [
      { tag: 'div', style: 'display:flex; width:300px;' },
      { tag: 'span', parentLocalIndex: 0, style: 'flex: 0 0 150px; min-width: 0px;' },
    ],
  });
  assert.equal(r3.proven, true);
  assert.equal(r3.reasonCode, 'flex-fixed-basis-min-zero');

  const r4 = proveIntrinsicWidthIsolation(slot, {
    nodes: [
      { tag: 'div', style: 'display:flex; width:300px;' },
      { tag: 'span', parentLocalIndex: 0, style: 'flex: 0 0 150px;' },
    ],
  });
  assert.equal(r4.proven, false);
  assert.equal(r4.reasonCode, 'flex-item-auto-min-width');

  // 4) Compile -> flag integration: flex item auto min-width slotFlags has no 0x01, locked slot gets 0x01.
  // Use flex-shrink:1 + min-width:0px so reasonCode is flex-item-shrinkable OR auto-min-width (both unproven):
  const unprovenTpl = [{
    templateSourceId: 'test/flex-unproven',
    nodes: flexNodesOnlyWidth,
    slots: [{ name: 'label', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: 1 }],
  }];
  const abBad = compileAir1Package({ templates: unprovenTpl, intrinsicWidthProof: true });
  const descBad = openTemplateDescriptors(abBad);
  assert.equal(descBad[0].slots[0].slotFlags & 1, 0, 'unproven flex item must not get 0x01');
  assert.equal(descBad[0].slots[0].intrinsicWidthIsolation, false);
  assert.equal(abBad.intrinsicProofs[0].proven, false);

  const provenTpl = [{
    ...unprovenTpl[0],
    nodes: lockedNodes,
  }];
  const abGood = compileAir1Package({ templates: provenTpl, intrinsicWidthProof: true });
  const descGood = openTemplateDescriptors(abGood);
  assert.equal(descGood[0].slots[0].slotFlags & 1, 1);
  assert.equal(descGood[0].slots[0].intrinsicWidthIsolation, true);
  assert.equal(abGood.intrinsicProofs[0].proven, true);
});

test('negative library: >= 26 conservative patterns all proven false (prevent text overlap from false-positive width isolation)', () => {
  const cases = [
    {
      label: 'width:auto on block',
      slot: { type: 'text', style: { display: 'block', width: 'auto' } },
      ctx: null,
      reasonCode: 'width-auto',
    },
    {
      label: 'inline-block shrink-to-fit width:auto',
      slot: { type: 'text', style: { display: 'inline-block', width: 'auto' } },
      ctx: null,
      reasonCode: 'shrink-to-fit',
    },
    {
      label: 'inline span with width:150px still shrink-wraps (UA display:inline)',
      slot: { type: 'text', tag: 'span', style: { width: '150px' } },
      ctx: null,
      reasonCode: 'inline-non-blockified',
    },
    {
      label: 'pure percentage width without fixed containing block',
      slot: { type: 'text', style: { display: 'block', width: '100%' } },
      ctx: { ancestors: [{ tag: 'div', style: 'width: auto;' }] },
      reasonCode: 'percentage-unproven-containing-block',
    },
    {
      label: 'percentage chain broken by middle width:auto ancestor',
      slot: { type: 'text', nodeIndex: 2, style: { display: 'block', width: '100%' } },
      ctx: {
        nodes: [
          { tag: 'div', style: 'width: 300px;' },
          { tag: 'div', parentLocalIndex: 0, style: 'width: auto;' },
          { tag: 'div', parentLocalIndex: 1, style: 'width: 100%;' },
        ],
      },
      reasonCode: 'percentage-unproven-containing-block',
    },
    {
      label: 'max-width smaller than width conflict',
      slot: { type: 'text', style: { display: 'block', width: '150px', maxWidth: '80px' } },
      ctx: null,
      reasonCode: 'max-width-less-than-width',
    },
    {
      label: 'display:contents has no own box',
      slot: { type: 'text', style: { display: 'contents', width: '150px' } },
      ctx: null,
      reasonCode: 'display-contents',
    },
    {
      label: 'width:min-content intrinsic keyword',
      slot: { type: 'text', style: { display: 'block', width: 'min-content' } },
      ctx: null,
      reasonCode: 'width-intrinsic-keyword',
    },
    {
      label: 'width:fit-content intrinsic keyword',
      slot: { type: 'text', style: { display: 'block', width: 'fit-content' } },
      ctx: null,
      reasonCode: 'width-intrinsic-keyword',
    },
    {
      label: 'width:max-content intrinsic keyword',
      slot: { type: 'text', style: { display: 'block', width: 'max-content' } },
      ctx: null,
      reasonCode: 'width-intrinsic-keyword',
    },
    {
      label: 'flex item width:150px min-width:auto (content min enlarges)',
      slot: { type: 'text', style: { width: '150px', minWidth: 'auto' } },
      ctx: { ancestors: [{ style: 'display:flex; width:500px;' }] },
      reasonCode: 'flex-item-auto-min-width',
    },
    {
      label: 'min-width:min-content overrides width',
      slot: { type: 'text', style: { display: 'block', width: '150px', minWidth: 'min-content' } },
      ctx: null,
      reasonCode: 'min-width-intrinsic-or-auto',
    },
    {
      label: 'display:none has no layout box',
      slot: { type: 'text', style: { display: 'none', width: '150px' } },
      ctx: null,
      reasonCode: 'display-none',
    },
    {
      label: 'unresolved var()/calc() width expression',
      slot: { type: 'text', style: { display: 'block', width: 'var(--slot-w, 150px)' } },
      ctx: null,
      reasonCode: 'width-unresolved-expression',
    },
    {
      label: 'em unit width depends on font metrics',
      slot: { type: 'text', style: { display: 'block', width: '10em' } },
      ctx: null,
      reasonCode: 'width-non-px-length',
    },
    {
      label: 'grid item with min-width:auto default content minimum',
      slot: { type: 'text', style: { width: '150px' } },
      ctx: { ancestors: [{ style: 'display:grid; width:600px;' }] },
      reasonCode: 'grid-item-auto-min-width',
    },
    {
      label: '@media conditional rule not statically resolved',
      slot: { type: 'text', staticClasses: 'score', style: 'display:block' },
      ctx: { cssText: '@media (min-width: 600px) { .score { width: 150px; } }' },
      reasonCode: 'conditional-css-unresolved',
    },
    {
      label: '::first-line pseudo-element rule targeting host must not set host width',
      slot: { type: 'text', staticClasses: 'score', style: 'display:block' },
      ctx: { cssText: '.score::first-line { width: 150px; }' },
      reasonCode: 'width-auto',
    },
    {
      label: ':empty selector matched on slot is content-dependent side effect',
      slot: { type: 'text', staticClasses: 'score', style: { display: 'block', width: '150px' }, structural: { hasChildren: false, hasText: false } },
      ctx: { rules: [{ selector: '.score:empty', declarations: 'width: 150px;' }] },
      reasonCode: 'text-state-pseudo-unsafe',
    },
    {
      label: 'vertical writing-mode swaps axes',
      slot: { type: 'text', style: { display: 'block', width: '150px', writingMode: 'vertical-rl' } },
      ctx: null,
      reasonCode: 'writing-mode-vertical',
    },
    {
      label: 'flex item flex-grow:1 stretches into leftover space affected by sibling text',
      slot: { type: 'text', style: { width: '150px', minWidth: '0px', flexShrink: 0, flexGrow: 1 } },
      ctx: { ancestors: [{ style: 'display:flex; width:500px;' }] },
      reasonCode: 'flex-item-unproven-flex',
    },
    {
      label: 'table-cell participates in auto table column sizing (content min-width expands column)',
      slot: { type: 'text', style: { display: 'table-cell', width: '150px' } },
      ctx: null,
      reasonCode: 'shrink-to-fit',
    },
    {
      label: 'display:table with default table-layout:auto widens with content',
      slot: { type: 'text', style: { display: 'table', width: '150px' } },
      ctx: null,
      reasonCode: 'shrink-to-fit',
    },
    {
      label: 'width:auto on absolutely positioned shrink-to-fit box',
      slot: { type: 'text', style: { position: 'absolute', left: '10px', width: 'auto' } },
      ctx: { containingBlockWidthPx: 400 },
      reasonCode: 'shrink-to-fit',
    },
    {
      label: 'strict requireNoWrap rejects white-space:normal width lock',
      slot: { type: 'text', style: { display: 'block', width: '150px' } },
      ctx: null,
      options: { requireNoWrap: true },
      reasonCode: 'white-space-wrap-unfixed-line-count',
    },
    {
      label: 'requireOverflowClip rejects overflow-x:visible without containment',
      slot: { type: 'text', style: { display: 'block', width: '150px', overflow: 'visible' } },
      ctx: null,
      options: { requireOverflowClip: true },
      reasonCode: 'overflow-visible-no-contain',
    },
  ];
  assert.ok(cases.length >= 25, `negative library has ${cases.length} cases (>=25)`);
  for (const c of cases) {
    const r = proveIntrinsicWidthIsolation(c.slot, c.ctx, c.options || {});
    assert.equal(r.proven, false, `${c.label}: expected proven=false, got ${JSON.stringify(r)}`);
    assert.equal(r.reasonCode, c.reasonCode, `${c.label}: reasonCode mismatch (${r.evidence.join('; ')})`);
    assert.ok(Array.isArray(r.evidence) && r.evidence.length >= 1 && r.evidence.every((e) => typeof e === 'string' && e.length > 0), `${c.label}: structured evidence strings`);
  }
});

test('positive composition: ancestor 100% chain, min=max px lock, box-sizing:border-box, CSS cascade specificity and !important', () => {
  // 1) Ancestor 100% chain: 400px root -> 50% middle (200px) -> 100% target.
  const chain = proveIntrinsicWidthIsolation(
    { type: 'text', nodeIndex: 2, style: { display: 'block', overflow: 'hidden' } },
    {
      nodes: [
        { tag: 'div', style: 'width: 400px;' },
        { tag: 'div', parentLocalIndex: 0, style: 'width: 50%;' },
        { tag: 'div', parentLocalIndex: 1, style: 'width: 100%;' },
      ],
    },
  );
  assert.equal(chain.proven, true);
  assert.equal(chain.reasonCode, 'ancestor-100-percent-chain');

  // 1b) Same chain via explicit ancestors array (nearest-first):
  const chainExplicit = proveIntrinsicWidthIsolation(
    { type: 'text', style: { width: '100%', display: 'block' } },
    { ancestors: [{ tag: 'div', style: 'width: 50%' }, { tag: 'div', style: 'width: 300px' }] },
  );
  assert.equal(chainExplicit.proven, true);
  assert.equal(chainExplicit.reasonCode, 'ancestor-100-percent-chain');

  // 2) min-width === max-width identical px lock with width:auto:
  const lock = proveIntrinsicWidthIsolation(
    { type: 'text', computedStyle: { display: 'block', 'min-width': '120px', 'max-width': '120px', 'white-space': 'nowrap', overflow: 'hidden' } },
    { containingBlockWidthPx: 500 },
  );
  assert.equal(lock.proven, true);
  assert.equal(lock.reasonCode, 'min-max-px-lock');
  assert.equal(lock.provenWidthPx, 120);

  // 3) box-sizing:border-box with fixed padding/border still has fixed border-box width:
  const borderBox = proveIntrinsicWidthIsolation(
    { type: 'text', style: { display: 'block', width: '160px', boxSizing: 'border-box', paddingLeft: '10px', paddingRight: '10px', border: '2px solid #000' } },
    null,
  );
  assert.equal(borderBox.proven, true);
  assert.equal(borderBox.provenWidthPx, 160);

  // 4) Cascade: specificity beats source order; !important beats normal inline; inline normal beats non-important rule.
  const specA = proveIntrinsicWidthIsolation(
    { type: 'text', staticClasses: 'score active', style: { display: 'block' } },
    {
      rules: [
        { selector: '.score', declarations: 'width: auto;' },
        { selector: '.score.active', declarations: 'width: 175px;' },
      ],
    },
  );
  assert.equal(specA.proven, true);
  assert.equal(specA.provenWidthPx, 175);

  const imp = proveIntrinsicWidthIsolation(
    { type: 'text', tag: 'div', style: 'width: 150px' },
    { rules: [{ selector: 'div', declarations: 'width: auto !important' }] },
  );
  assert.equal(imp.proven, false, 'stylesheet !important overrides normal inline width:150px');
  assert.equal(imp.reasonCode, 'width-auto');

  // 5) Specificity from selectors on ancestor chain: .hud > .score vs .score, structural :nth-child, non-matching :hover must not apply.
  const ancRules = proveIntrinsicWidthIsolation(
    { type: 'text', nodeIndex: 1 },
    {
      nodes: [
        { tag: 'div', staticClasses: 'hud', parentLocalIndex: null },
        { tag: 'div', staticClasses: 'score', parentLocalIndex: 0 },
      ],
      rules: [
        { selector: '.hud', declarations: 'width: 320px' },
        { selector: '.score', declarations: 'width: auto' },
        { selector: '.hud > .score:nth-child(1)', declarations: 'width: 128px; overflow: hidden; white-space: nowrap' },
        { selector: '.score:hover', declarations: 'width: 999px' },
      ],
    },
  );
  assert.equal(ancRules.proven, true);
  assert.equal(ancRules.provenWidthPx, 128);

  // 6) display:contents ancestor is transparent to child's containing block chain (child still inside fixed 400px grandparent):
  const contentsAnc = proveIntrinsicWidthIsolation(
    { type: 'text', nodeIndex: 2 },
    {
      nodes: [
        { tag: 'div', style: 'width: 400px' },
        { tag: 'div', parentLocalIndex: 0, style: 'display: contents' },
        { tag: 'div', parentLocalIndex: 1, style: 'display: block; width: 100%; overflow: hidden; white-space: nowrap' },
      ],
    },
  );
  assert.equal(contentsAnc.proven, true);
  assert.equal(contentsAnc.reasonCode, 'ancestor-100-percent-chain');

  // Explicit styleContext.ancestors overrides node.parentLocalIndex links (e.g. cross-template wrapper context):
  const explicitOverNodes = proveIntrinsicWidthIsolation(
    { type: 'text', style: { display: 'block', width: '100%', overflow: 'hidden', whiteSpace: 'nowrap' } },
    {
      nodes: [{ tag: 'div', style: 'width: auto' }],
      ancestors: [{ tag: 'section', style: 'width: 260px' }],
    },
  );
  assert.equal(explicitOverNodes.proven, true);
  assert.equal(explicitOverNodes.reasonCode, 'ancestor-100-percent-chain');

  // display:table with explicit table-layout:fixed + fixed px width is fixed (auto table-layout is rejected in negatives).
  const fixedTable = proveIntrinsicWidthIsolation(
    { type: 'text', style: { display: 'table', tableLayout: 'fixed', width: '200px' } },
    null,
  );
  assert.equal(fixedTable.proven, true);
  assert.equal(fixedTable.reasonCode, 'fixed-px-block-width');
});

test('compile-time options policies: default pass-through, preserve-explicit vs strict, non-text safety, and binary format invariance', () => {
  const mkInput = (extra) => ({
    templates: [{
      templateSourceId: 'test/policy',
      nodes: [
        { tag: 'div', parentLocalIndex: null, style: 'width: 400px' },
        { tag: 'div', parentLocalIndex: 0, style: 'display:block; width: 150px; white-space: nowrap; overflow: hidden' },
        { tag: 'div', parentLocalIndex: 0, style: 'display:block; width: auto' },
      ],
      slots: [
        { name: 'fixedSlot', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: 1 },
        { name: 'autoSlotExplicitTrue', kind: 'text', byteOffset: 4, targetType: 'f32', ownerNodeLocalIndex: 2, intrinsicWidthIsolation: true },
        { name: 'autoSlotDefault', kind: 'text', byteOffset: 8, targetType: 'f32', ownerNodeLocalIndex: 2 },
      ],
    }],
    ...extra,
  });

  // Default (proof not enabled): pass-through only explicit true on slot 1.
  const defaultAb = compileAir1Package(mkInput({}));
  const defaultSlots = openTemplateDescriptors(defaultAb)[0].slots;
  assert.deepEqual(defaultSlots.map((s) => s.slotFlags & 1), [0, 1, 0]);

  // preserve-explicit policy (default when intrinsicWidthProof === true):
  // proven=true sets 0x01 even when s.intrinsicWidthIsolation was undefined; proven=false does NOT clear explicit true.
  const preserveAb = compileAir1Package(mkInput({ intrinsicWidthProof: true }));
  const preserveDescs = openTemplateDescriptors(preserveAb);
  assert.deepEqual(preserveDescs[0].slots.map((s) => s.slotFlags & 1), [1, 1, 0]);
  assert.deepEqual(preserveDescs[0].slots.map((s) => s.intrinsicWidthIsolation), [true, true, false]);
  assert.equal(preserveAb.intrinsicProofs[0].proven, true);
  assert.equal(preserveAb.intrinsicProofs[1].proven, false);
  assert.equal(preserveAb.intrinsicProofs[1].appliedIntrinsicWidthIsolation, true);
  assert.equal(preserveAb.intrinsicProofSummary.policy, 'preserve-explicit');
  assert.equal(preserveAb.intrinsicProofSummary.provenCount, 1);
  assert.equal(preserveAb.intrinsicProofSummary.appliedFlagCount, 2);
  // Only text slots appear in intrinsicProofs:
  assert.ok(preserveAb.intrinsicProofs.every((p) => p.slotKind === undefined || typeof p.name === 'string'));

  // strict policy: proven=false clears bit0 even when explicitly requested (strongest overlap protection):
  const strictAb = compileAir1Package(mkInput({ intrinsicWidthProof: true, intrinsicWidthProofPolicy: 'strict' }));
  const strictDescs = openTemplateDescriptors(strictAb);
  assert.deepEqual(strictDescs[0].slots.map((s) => s.slotFlags & 1), [1, 0, 0]);
  assert.equal(strictAb.intrinsicProofSummary.appliedFlagCount, 1);
  assert.equal(strictAb.intrinsicProofs[1].proven, false);
  assert.equal(strictAb.intrinsicProofs[1].appliedIntrinsicWidthIsolation, false);

  // 'strict' shorthand:
  const strictShorthand = compileAir1Package(mkInput({ intrinsicWidthProof: 'strict' }));
  assert.deepEqual(openTemplateDescriptors(strictShorthand)[0].slots.map((s) => s.slotFlags & 1), [1, 0, 0]);

  // styleRules provided alone enables proof (unless intrinsicWidthProof === false):
  const viaStyleRules = compileAir1Package(mkInput({
    styleRules: [{ selector: '.fixed', style: 'width: 150px' }],
    templates: [{
      templateSourceId: 'test/styleRules-only',
      nodes: [
        { tag: 'div', staticClasses: 'fixed' },
      ],
      slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'f32', staticClasses: 'fixed' }],
    }],
  }));
  assert.equal(openTemplateDescriptors(viaStyleRules)[0].slots[0].slotFlags & 1, 1);

  const explicitlyOffWithRules = compileAir1Package(mkInput({
    intrinsicWidthProof: false,
    styleRules: [{ selector: '.fixed', style: 'width: 150px' }],
    templates: [{
      templateSourceId: 'test/off',
      nodes: [{ tag: 'div', staticClasses: 'fixed' }],
      slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'f32', ownerNodeLocalIndex: 0 }],
    }],
  }));
  assert.equal(openTemplateDescriptors(explicitlyOffWithRules)[0].slots[0].slotFlags & 1, 0);
  assert.equal(explicitlyOffWithRules.intrinsicProofs, undefined);

  // Nested input.options.{ intrinsicWidthProof, intrinsicWidthProofPolicy } is accepted too:
  const nestedAb = compileAir1Package(mkInput({ options: { intrinsicWidthProof: true, intrinsicWidthProofPolicy: 'strict' } }));
  assert.deepEqual(openTemplateDescriptors(nestedAb)[0].slots.map((s) => s.slotFlags & 1), [1, 0, 0]);

  // Wrapper helper compileAir1PackageWithIntrinsicProof returns structured object:
  const wrapped = compileAir1PackageWithIntrinsicProof(mkInput({}));
  assert.ok(wrapped.arrayBuffer instanceof ArrayBuffer);
  assert.equal(wrapped.intrinsicProofs.length, 3);
  assert.equal(wrapped.intrinsicProofSummary.provenCount, 1);
  assert.deepEqual(openTemplateDescriptors(wrapped.arrayBuffer)[0].slots.map((s) => s.slotFlags & 1), [1, 1, 0]);

  // Binary format compatibility: proof on vs proof off with explicit bit produce IDENTICAL bytes.
  const explicitBitInput = mkInput({});
  explicitBitInput.templates[0].slots[0].intrinsicWidthIsolation = true;
  explicitBitInput.templates[0].slots[2].intrinsicWidthIsolation = true;
  const explicitBytes = new Uint8Array(compileAir1Package(explicitBitInput));
  const provenBytes = new Uint8Array(compileAir1Package(mkInput({
    intrinsicWidthProof: true,
    intrinsicWidthProofPolicy: 'preserve-explicit',
  })));
  // Slot 2 is unproven; make a matching explicit baseline where only proven slots get bit0:
  const explicitMatching = mkInput({});
  explicitMatching.templates[0].slots[0].intrinsicWidthIsolation = true;
  explicitMatching.templates[0].slots[1].intrinsicWidthIsolation = true;
  const explicitMatchingBytes = new Uint8Array(compileAir1Package(explicitMatching));
  assert.deepEqual(provenBytes, explicitMatchingBytes, 'proof-enabled package must be byte-identical to same-slotFlags AIR1 package');
  void explicitBytes;
});

test('from-m0a integration: default manifest byte-identical to committed artifact; opt-in proof metadata exposed in manifest', () => {
  const loaded = loadM0aReport(DEFAULT_M0A_REPORT_PATH);
  const def = compileM0aReportToAir1(loaded.report, { reportBytes: loaded.reportBytes });
  const diskManifest = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'compiled-ir', 'manifest.json'), 'utf8').replace(/\r\n?/g, '\n'));
  assert.deepEqual(def.manifest, diskManifest, 'default from-m0a manifest remains byte-identical to committed manifest (zero regression)');

  // M0a TextSlots have synthetic offsets (u32 targets); proving with rules still applies bit0 safely when proven:
  const proven = compileM0aReportToAir1(loaded.report, {
    reportBytes: loaded.reportBytes,
    intrinsicWidthProof: true,
    styleRules: [{ selector: '*', style: 'width: 120px; display: block;' }],
  });
  assert.ok(proven.manifest.intrinsicProofSummary, 'manifest exposes intrinsicProofSummary when enabled');
  assert.ok(proven.manifest.intrinsicProofSummary.games.length === 4);
  for (const gm of proven.manifest.games) {
    assert.ok(gm.intrinsicProofSummary);
    assert.ok(gm.templates.some((t) => Array.isArray(t.intrinsicWidthProofs) && t.intrinsicWidthProofs.length > 0));
  }
});

test('proveTemplatesIntrinsicWidth batch API returns per-template and flat proof arrays with summary counts', () => {
  const templates = [
    {
      templateSourceId: 'a',
      nodes: [{ tag: 'div', style: 'width: 200px; white-space: nowrap; overflow: hidden' }],
      slots: [
        { name: 't0', type: 'text', style: { display: 'block', width: '80px' } },
        { name: 'p0', type: 'progress' },
      ],
    },
    {
      templateSourceId: 'b',
      nodes: [{ tag: 'div', style: 'display: inline-block' }],
      slots: [
        { name: 't1', type: 'text', style: { display: 'inline-block' } },
      ],
    },
  ];
  const before = JSON.stringify(templates);
  const out = proveTemplatesIntrinsicWidth(templates, { rules: [{ selector: 'div', declarations: 'box-sizing: border-box' }] });
  assert.equal(JSON.stringify(templates), before, 'batch API does not mutate templates');
  assert.equal(out.version, INTRINSIC_WIDTH_PROOF_VERSION);
  assert.equal(out.summary.templateCount, 2);
  assert.equal(out.summary.slotCount, 3);
  assert.equal(out.summary.textSlotCount, 2);
  assert.equal(out.summary.provenCount, 1);
  assert.equal(out.summary.unprovenTextCount, 1);
  assert.equal(out.templates.length, 2);
  assert.equal(out.templates[0].proofs.length, 2);
  assert.equal(out.proofs.length, 3);
  assert.equal(out.proofs[0].proven, true);
  assert.equal(out.proofs[1].reasonCode, 'not-text-slot');
  assert.equal(out.proofs[2].reasonCode, 'shrink-to-fit');
});

test('intrinsic-width-proof module hygiene: browser-safe (no node:* imports), pure LF, zero dynamic-code markers, no caller mutation', () => {
  const srcPath = path.join(AUDIT_DIR, 'tools', 'compiler', 'intrinsic-width-proof.mjs');
  const raw = fs.readFileSync(srcPath, 'utf8');
  assert.equal(raw.includes('\r'), false, 'file uses pure LF line endings');
  assert.equal(/from\s+['"]node:/.test(raw), false, 'no node:* imports (browser-safe)');
  const evMarker = ['ev', 'al('].join('');
  const fnMarker = ['new ', 'Function'].join('');
  assert.equal(raw.includes(evMarker), false);
  assert.equal(raw.includes(fnMarker), false);

  const slot = { type: 'text', style: 'width: 100px', computedStyle: { display: 'block' }, ancestors: [{ style: 'width: 300px' }] };
  const snap = JSON.stringify(slot);
  const r1 = proveIntrinsicWidthIsolation(slot, { rules: [{ selector: 'div', style: 'width: 150px' }] });
  const r2 = proveIntrinsicWidthIsolation(slot, { rules: [{ selector: 'div', style: 'width: 150px' }] });
  assert.equal(JSON.stringify(slot), snap, 'input slot not mutated');
  assert.deepEqual(r1, r2, 'proof result is pure and deterministic');
});
