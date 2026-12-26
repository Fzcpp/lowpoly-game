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
