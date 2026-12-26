import test from 'node:test';
import assert from 'node:assert/strict';
import { StyleResolver } from '../../src/air-style/index.mjs';
import { serializeSvgNode } from '../../src/air-svg/index.mjs';
import { parseSvg, makeDoc } from './helpers.mjs';

test('real StyleResolver bakes computed color and opacity into every element', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color: rgb(255, 0, 0)"><path d="M0 0" stroke="currentColor"/></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'path', declarations: { opacity: '0.25' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<svg[^>]*color="rgb\(255, 0, 0\)"[^>]*width="24"/);
  assert.match(out, /<path d="M0 0" stroke="rgb\(255, 0, 0\)" color="rgb\(255, 0, 0\)" opacity="0\.25"\/>/);
});

test('real StyleResolver bakes computed color and keeps authored opacity over default', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color: #010203"><path d="M0 0" style="fill: currentColor; opacity: 0.9"/></svg>',
  );
  const resolver = new StyleResolver();
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<path d="M0 0" color="rgb\(1, 2, 3\)" opacity="0\.9" style="fill: rgb\(1, 2, 3\)"\/>/);
});

test('cascade rules by class reach the standalone svg via resolveStyle', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g class="hot"><path d="M0 0" fill="currentColor"/></g></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.hot', declarations: { color: '#ff8800' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<g class="hot" color="rgb\(255, 136, 0\)">/);
  assert.match(out, /<path d="M0 0" fill="rgb\(255, 136, 0\)" color="rgb\(255, 136, 0\)"\/>/);
});


test('real StyleResolver class fill/stroke rules reach standalone SVG and override authored paints (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path class="icon" d="M0 0" fill="red"/></svg>');
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.icon',
    declarations: { fill: '#00ff00', stroke: '#0000ff', 'fill-opacity': '50%', 'stroke-width': '2px' },
  }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(
    out,
    /<path class="icon" d="M0 0" fill="#00ff00" stroke="#0000ff" color="rgb\(0, 0, 0\)" fill-opacity="0\.5" stroke-width="2px"\/>/,
  );
});

test('real StyleResolver group class fill/stroke emits inherited presentation attributes (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><g class="hot"><path d="M0 0"/></g></svg>');
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.hot', declarations: { fill: '#ff8800', stroke: '#123456' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<g class="hot" fill="#ff8800" stroke="#123456" color="rgb\(0, 0, 0\)">/);
  assert.match(out, /<path d="M0 0" color="rgb\(0, 0, 0\)"\/>/);
});

test('real StyleResolver rules with unsafe paint URLs are dropped (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path class="icon" d="M0 0" fill="red"/></svg>');
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.icon',
    declarations: { fill: 'url(https://evil.example/p.svg#g)', stroke: 'url(#ok)' },
  }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.doesNotMatch(out, /evil\.example/);
  assert.match(out, /fill="red" stroke="url\(#ok\)"/);
});

test('real StyleResolver opacity 1 !important overrides stale inline opacity (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" style="opacity: 0.9"/></svg>');
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'path', declarations: { opacity: '1 !important' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<path d="M0 0" color="rgb\(0, 0, 0\)" opacity="1"\/>/);
  assert.doesNotMatch(out, /opacity: 0\.9/);
});

test('real StyleResolver default opacity does not clobber an authored opacity attribute (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" opacity="0.5"/></svg>');
  const resolver = new StyleResolver();
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<path d="M0 0" opacity="0\.5" color="rgb\(0, 0, 0\)"\/>/);
  assert.doesNotMatch(out, /opacity="1"/);
});

test('real StyleResolver rule opacity overrides an authored presentation attribute (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" opacity="0.5"/></svg>');
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'path', declarations: { opacity: '1' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.match(out, /<path d="M0 0" opacity="1" color="rgb\(0, 0, 0\)"\/>/);
});


test('computed fill matching inline style still replaces a stale conflicting attribute (P1-4)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path class="icon" d="M0 0" fill="red" style="fill: #00ff00"/></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.icon', declarations: { fill: '#00ff00' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  assert.doesNotMatch(out, /fill="red"|fill: #00ff00/);
  assert.match(out, /fill="#00ff00"/);
});
