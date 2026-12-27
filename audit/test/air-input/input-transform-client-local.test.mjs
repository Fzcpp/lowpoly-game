import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clientToDocumentPoint,
  documentToClientPoint,
  documentToLocalPoint,
  hitTestDocument,
  inverseTransform,
  inverseTransformPoint,
  localToDocumentPoint,
  localToScreenPoint,
  normalizeClientPoint,
  normalizeScrollOffsets,
  offsetPointOf,
  rectContainsPoint,
  screenToLocalPoint,
  transformPoint,
} from '../../src/air-input/index.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';

function assertClose(actual, expected, eps = 1e-9, msg = 'value') {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${msg}: expected ${expected} (+/-${eps}), got ${actual}`,
  );
}

function assertPointClose(actual, expected, eps = 1e-9) {
  assert.ok(actual && typeof actual === 'object', 'point must exist');
  assertClose(actual.x, expected.x, eps, 'point.x');
  assertClose(actual.y, expected.y, eps, 'point.y');
}

function assertMatrixClose(actual, expected, eps = 1e-12) {
  assert.ok(actual && actual.length === 6, 'matrix must be a 6-tuple');
  for (let i = 0; i < 6; i += 1) assertClose(actual[i], expected[i], eps, `m[${i}]`);
}

function assertFinitePoint(p) {
  assert.ok(p && Number.isFinite(p.x) && Number.isFinite(p.y), `point must be finite, got ${JSON.stringify(p)}`);
}



const BOX = { x: 100, y: 100, width: 50, height: 50 };
const SCROLL = { scrollX: 5, scrollY: 7 };

test('inverseTransform uses det = a*d - b*c (no b/c swap, negative-det safe)', () => {
  // m = [2, 1, -1, 3, 10, 20], det = 2*3 - 1*(-1) = 7.
  // inv = [d, -b, -c, a, c*ty - d*tx, b*tx - a*ty] / det
  //     = [3, -1, 1, 2, -50, -30] / 7.
  assertMatrixClose(inverseTransform([2, 1, -1, 3, 10, 20]), [3 / 7, -1 / 7, 1 / 7, 2 / 7, -50 / 7, -30 / 7]);
  assert.deepEqual(transformPoint([2, 1, -1, 3, 10, 20], 3, 4), { x: 12, y: 35 });
  assertPointClose(inverseTransformPoint([2, 1, -1, 3, 10, 20], 12, 35), { x: 3, y: 4 });

  // Negative determinant (x-flip): det = -1 must not drop the sign.
  assertMatrixClose(inverseTransform([-1, 0, 0, 1, 5, 5]), [-1, 0, 0, 1, 5, -5]);
  assert.deepEqual(transformPoint([-1, 0, 0, 1, 5, 5], 3, 4), { x: 2, y: 9 });
  assertPointClose(inverseTransformPoint([-1, 0, 0, 1, 5, 5], 2, 9), { x: 3, y: 4 });

  // Rotation 90deg: inverse is rotation -90deg, i.e. [0, -1, 1, 0, 0, 0].
  assertMatrixClose(inverseTransform('rotate(90deg)'), [0, -1, 1, 0, 0, 0]);
});

test('singular / non-invertible matrices degrade to null, never NaN or Infinity points', () => {
  for (const m of ['scale(0)', [0, 0, 0, 0, 10, 20], [2, 4, 1, 2, 0, 0], [1, 0, 0, 1e-15, 0, 0]]) {
    assert.equal(inverseTransform(m), null, `inverse of ${JSON.stringify(m)}`);
    assert.equal(inverseTransformPoint(m, 125, 125), null);
    assert.equal(screenToLocalPoint(BOX, m, 125, 125), null);
    assert.equal(offsetPointOf(BOX, m, { clientX: 125, clientY: 125 }), null);
    assert.equal(documentToLocalPoint(BOX, m, 125, 125), null);
  }
  // Forward mapping of a singular matrix is still defined (everything collapses
  // to the origin point) and must stay finite.
  assertFinitePoint(localToDocumentPoint(BOX, 'scale(0)', 10, 10));
  assertFinitePoint(localToScreenPoint(BOX, 'scale(0)', 10, 10));
  // Overflow in the forward product degrades to null rather than Infinity.
  assert.equal(transformPoint([1e308, 0, 0, 1e308, 0, 0], 10, 10), null);
  assert.equal(inverseTransform([1e200, 0, 0, 1e200, 0, 0]), null);
});

test('client <-> document conversion adds/subtracts scroll exactly once', () => {
  assert.deepEqual(clientToDocumentPoint(105, 113, SCROLL), { x: 110, y: 120 });
  assert.deepEqual(documentToClientPoint(110, 120, SCROLL), { x: 105, y: 113 });
  assert.deepEqual(documentToClientPoint({ x: 110, y: 120 }, SCROLL), { x: 105, y: 113 });
  assert.deepEqual(clientToDocumentPoint({ x: 105, y: 113 }, SCROLL), { x: 110, y: 120 });
  // scrollLeft/scrollTop element aliases are accepted.
  assert.deepEqual(clientToDocumentPoint(105, 113, { scrollLeft: 5, scrollTop: 7 }), { x: 110, y: 120 });
  // No scroll supplied behaves as zero offset (never NaN).
  assert.deepEqual(clientToDocumentPoint(105, 113), { x: 105, y: 113 });
  assert.deepEqual(documentToClientPoint(105, 113, null), { x: 105, y: 113 });
  assert.deepEqual(normalizeScrollOffsets({ scrollX: NaN, scrollTop: 7 }), { scrollX: 0, scrollY: 7 });
  assert.deepEqual(normalizeScrollOffsets(undefined), { scrollX: 0, scrollY: 0 });

  for (const p of [{ x: 0, y: 0 }, { x: -12.5, y: 3.25 }, { x: 999.5, y: -0.5 }]) {
    const client = documentToClientPoint(p, SCROLL);
    assertFinitePoint(client);
    assertPointClose(clientToDocumentPoint(client, SCROLL), p);
    assertPointClose(documentToClientPoint(clientToDocumentPoint(p, SCROLL), SCROLL), p);
  }
  assert.equal(clientToDocumentPoint(NaN, 1, SCROLL), null);
  assert.equal(documentToClientPoint(1, Infinity, SCROLL), null);
});

test('normalizeClientPoint prefers client+scroll, then page, then x/y — with no double scroll', () => {
  assert.deepEqual(normalizeClientPoint({ clientX: 105, clientY: 113 }, SCROLL), { x: 110, y: 120 });
  // pageX/pageY are already document coordinates: scroll must not be added again.
  assert.deepEqual(normalizeClientPoint({ pageX: 110, pageY: 120 }, SCROLL), { x: 110, y: 120 });
  assert.deepEqual(normalizeClientPoint({ x: 110, y: 120 }, SCROLL), { x: 110, y: 120 });
  // Non-finite client fields fall through to the next source instead of poisoning.
  assert.deepEqual(normalizeClientPoint({ clientX: NaN, clientY: 113, pageX: 110, pageY: 120 }, SCROLL), { x: 110, y: 120 });
  assert.deepEqual(normalizeClientPoint({ clientX: 105, clientY: Infinity, pageY: 120 }, SCROLL), { x: 110, y: 120 });
  assert.equal(normalizeClientPoint({ clientX: NaN, clientY: NaN }, SCROLL), null);
  assert.equal(normalizeClientPoint({}, SCROLL), null);
  assert.equal(normalizeClientPoint(null, SCROLL), null);
  assert.equal(normalizeClientPoint(105, SCROLL), null);
});

test('local <-> document mapping for identity, translate and scale(2) about the center origin', () => {
  assert.deepEqual(localToDocumentPoint(BOX, null, 10, 20), { x: 110, y: 120 });
  assert.deepEqual(documentToLocalPoint(BOX, null, 110, 120), { x: 10, y: 20 });
  assert.deepEqual(localToDocumentPoint(BOX, 'translate(30px, -10px)', 10, 20), { x: 140, y: 110 });
  assert.deepEqual(documentToLocalPoint(BOX, 'translate(30px, -10px)', 140, 110), { x: 10, y: 20 });

  // scale(2) about the default 50%/50% origin (box center 125,125):
  // corners (0,0)/(50,50) map to (75,75)/(175,175), center stays fixed.
  assert.deepEqual(localToDocumentPoint(BOX, 'scale(2)', 0, 0), { x: 75, y: 75 });
  assert.deepEqual(localToDocumentPoint(BOX, 'scale(2)', 50, 50), { x: 175, y: 175 });
  assert.deepEqual(documentToLocalPoint(BOX, 'scale(2)', 125, 125), { x: 25, y: 25 });
  assert.deepEqual(documentToLocalPoint(BOX, 'scale(2)', 75, 75), { x: 0, y: 0 });
});

test('local <-> document mapping for combined translate+scale and rotated boxes', () => {
  // translate(30,-10) scale(0.5) about center (125,125):
  // doc pt (110,120) -> rel (-15,-5) -> 0.5*rel + (30,-10) + center = (147.5, 112.5).
  assert.deepEqual(localToDocumentPoint(BOX, 'translate(30px, -10px) scale(0.5)', 10, 20), { x: 147.5, y: 112.5 });
  assert.deepEqual(documentToLocalPoint(BOX, 'translate(30px, -10px) scale(0.5)', 147.5, 112.5), { x: 10, y: 20 });

  // rotate(90deg) about the top-left corner: local (10,0) -> doc (100,110).
  const rot = { transform: 'rotate(90deg)', origin: '0 0' };
  assertPointClose(localToDocumentPoint(BOX, rot, 10, 0), { x: 100, y: 110 });
  assertPointClose(documentToLocalPoint(BOX, rot, 100, 110), { x: 10, y: 0 });
  // rotate(90deg) about the default center: local (10,20) -> doc (130,110).
  assertPointClose(localToDocumentPoint(BOX, 'rotate(90deg)', 10, 20), { x: 130, y: 110 });
  assertPointClose(documentToLocalPoint(BOX, 'rotate(90deg)', 130, 110), { x: 10, y: 20 });
});

test('localToScreenPoint(screenToLocalPoint(p)) round-trips for scaled/translated/rotated/flipped boxes', () => {
  const cases = [
    ['identity + scroll', null, { x: 10, y: 20 }, { scroll: SCROLL }],
    ['scale(2) + scroll', 'scale(2)', { x: 10, y: 20 }, { scroll: SCROLL }],
    ['scale(0.5)', 'scale(0.5)', { x: 49, y: 1 }, {}],
    ['rotate(37deg) origin 0 0 + scroll', { transform: 'rotate(37deg)', origin: '0 0' }, { x: 12, y: 34 }, { scroll: SCROLL }],
    ['rotate(90deg) center origin', 'rotate(90deg)', { x: 10, y: 20 }, {}],
    ['translate+scale', 'translate(30px, -10px) scale(0.5)', { x: 10, y: 20 }, {}],
    ['flip scale(-1,1)', 'scale(-1, 1)', { x: 10, y: 20 }, {}],
    ['skewX(20deg)', 'skewX(20deg)', { x: 10, y: 20 }, {}],
    ['raw matrix [2,1,-1,3,0,0]', [2, 1, -1, 3, 0, 0], { x: 3, y: 4 }, {}],
    ['zero-area box scale(2)', 'scale(2)', { x: 0, y: 0 }, {}],
  ];
  for (const [label, transform, p, opts] of cases) {
    const box = label.startsWith('zero-area') ? { x: 10, y: 10, width: 0, height: 0 } : BOX;
    const screen = localToScreenPoint(box, transform, p.x, p.y, opts);
    assertFinitePoint(screen);
    assertClose(screen.clientX, screen.x, 0, `${label} clientX alias`);
    assertClose(screen.clientY, screen.y, 0, `${label} clientY alias`);
    // Numeric, plain-object and {clientX, clientY} input forms must all agree.
    assertPointClose(screenToLocalPoint(box, transform, screen.x, screen.y, opts), p, 1e-9, label);
    assertPointClose(screenToLocalPoint(box, transform, screen, opts), p, 1e-9, `${label} (object form)`);
    assertPointClose(
      screenToLocalPoint(box, transform, { clientX: screen.clientX, clientY: screen.clientY }, opts),
      p, 1e-9, `${label} (clientX form)`,
    );
    // Document-space round-trip through the same box/transform.
    const doc = localToDocumentPoint(box, transform, p.x, p.y);
    assertFinitePoint(doc);
    assertPointClose(documentToLocalPoint(box, transform, doc), p, 1e-9, `${label} (document)`);
  }
});

test('offsetPointOf matches pointer offset semantics under scale, rotation-independent scroll and page coords', () => {
  // Center of a scale(2) box: pointer at the visual center is offset (25,25) local.
  assert.deepEqual(offsetPointOf(BOX, 'scale(2)', { x: 125, y: 125 }), { x: 25, y: 25 });
  assert.deepEqual(offsetPointOf(BOX, null, { clientX: 105, clientY: 113 }, { scroll: SCROLL }), { x: 10, y: 20 });
  // pageX/pageY express the same document point without any scroll adjustment.
  assert.deepEqual(offsetPointOf(BOX, null, { pageX: 110, pageY: 120 }, { scroll: SCROLL }), { x: 10, y: 20 });
  assert.deepEqual(offsetPointOf(BOX, null, { x: 110, y: 120 }), { x: 10, y: 20 });
  // The object returned by localToScreenPoint feeds straight back as an offset point.
  const screen = localToScreenPoint(BOX, 'scale(2)', 10, 20, { scroll: SCROLL });
  assertPointClose(offsetPointOf(BOX, 'scale(2)', screen, { scroll: SCROLL }), { x: 10, y: 20 });
  // Offsets are pure math (not hit testing): the right-edge point maps to x = width.
  assert.deepEqual(offsetPointOf(BOX, null, { x: 150, y: 125 }), { x: 50, y: 25 });
  assert.equal(rectContainsPoint(BOX, 150, 125), false, 'half-open containment still excludes the right edge');
});

test('scroll is applied consistently: mismatched scroll shifts the recovered local point', () => {
  const screenNoScroll = localToScreenPoint(BOX, null, 10, 20);
  const screenScrolled = localToScreenPoint(BOX, null, 10, 20, { scroll: SCROLL });
  assert.deepEqual(screenNoScroll, { x: 110, y: 120, clientX: 110, clientY: 120 });
  assert.deepEqual(screenScrolled, { x: 105, y: 113, clientX: 105, clientY: 113 });
  // Feeding the scrolled screen point back with the matching scroll recovers (10,20);
  // with zero scroll it recovers (5,13) — exactly the scroll difference, proving the
  // offset is applied once and in the right direction.
  assert.deepEqual(screenToLocalPoint(BOX, null, screenScrolled.x, screenScrolled.y, { scroll: SCROLL }), { x: 10, y: 20 });
  assert.deepEqual(screenToLocalPoint(BOX, null, screenScrolled.x, screenScrolled.y), { x: 5, y: 13 });
});

test('zero-area boxes and bad inputs never produce NaN', () => {
  const flat = { x: 10, y: 10, width: 0, height: 0 };
  assert.deepEqual(localToScreenPoint(flat, null, 0, 0), { x: 10, y: 10, clientX: 10, clientY: 10 });
  assert.deepEqual(screenToLocalPoint(flat, null, 10, 10), { x: 0, y: 0 });
  assertFinitePoint(localToScreenPoint(flat, 'scale(2)', 0, 0));
  assertPointClose(screenToLocalPoint(flat, 'scale(2)', 10, 10), { x: 0, y: 0 });

  assert.equal(screenToLocalPoint(BOX, null, NaN, 5), null);
  assert.equal(screenToLocalPoint(BOX, null, 5, Infinity), null);
  assert.equal(offsetPointOf(BOX, null, { clientX: NaN, clientY: 0 }), null);
  assert.equal(offsetPointOf(BOX, null, null), null);
  assert.equal(localToScreenPoint(null, null, 1, 1), null);
  assert.equal(localToScreenPoint({ x: 0, y: 0 }, null, 1, 1), null);
  assert.equal(screenToLocalPoint(BOX, 'bogus(', 125, 125), null);
  assert.equal(localToDocumentPoint(BOX, 'bogus(', 1, 1), null);
});

test("CSS 'none' transform degrades to identity in local/screen/offset helpers (P2-1)", () => {
  // Mirrors getHitRect: null/undefined/'none' all mean "no transform".
  const identityDoc = { x: 110, y: 120 };
  for (const t of [null, undefined, 'none', ' NONE ', 'None', 'matrix(1, 0, 0, 1, 0, 0)', [1, 0, 0, 1, 0, 0]]) {
    assert.deepEqual(localToDocumentPoint(BOX, t, 10, 20), identityDoc, `localToDocumentPoint(${JSON.stringify(t)})`);
    assert.deepEqual(documentToLocalPoint(BOX, t, 110, 120), { x: 10, y: 20 }, `documentToLocalPoint(${JSON.stringify(t)})`);
    assert.deepEqual(offsetPointOf(BOX, t, { x: 110, y: 120 }), { x: 10, y: 20 }, `offsetPointOf(${JSON.stringify(t)})`);
    assert.deepEqual(screenToLocalPoint(BOX, t, 110, 120), { x: 10, y: 20 }, `screenToLocalPoint(${JSON.stringify(t)})`);
    assert.deepEqual(
      localToScreenPoint(BOX, t, 10, 20, { scroll: SCROLL }),
      { x: 105, y: 113, clientX: 105, clientY: 113 },
      `localToScreenPoint(${JSON.stringify(t)})`,
    );
  }
  // Descriptor form carrying 'none' behaves the same (raw style strings reach
  // boxTransformParams through the {matrix|transform} unwrapping too).
  assert.deepEqual(localToDocumentPoint(BOX, { transform: 'none' }, 10, 20), identityDoc);
  assert.deepEqual(localToDocumentPoint(BOX, { matrix: ' none ' }, 10, 20), identityDoc);
  // A 'none' with an origin override still contributes no rotation/scale:
  // the origin term cancels for the identity matrix.
  assert.deepEqual(localToDocumentPoint(BOX, { transform: 'none', origin: '0 0' }, 10, 20), identityDoc);
  // Malformed transforms still degrade to null (never NaN) alongside 'none'.
  assert.equal(localToDocumentPoint(BOX, 'bogus(', 10, 20), null);
  assert.equal(screenToLocalPoint(BOX, 'none ', NaN, 5), null);
});

test('page-only and client-only host events normalize to the same document point (P2-2 contract)', () => {
  // In-scope contract for the follow-up bridge mission: when bridge.readNormalized
  // adopts normalizeClientPoint, page-only and client+scroll events for the same
  // document point must agree exactly (and page coords must not be double-scrolled).
  const docPt = { x: 110, y: 120 };
  assert.deepEqual(normalizeClientPoint({ pageX: 110, pageY: 120 }, SCROLL), docPt);
  assert.deepEqual(normalizeClientPoint({ clientX: 105, clientY: 113 }, SCROLL), docPt);
  assert.deepEqual(normalizeClientPoint({ pageX: 110, pageY: 120, clientX: 105, clientY: 113 }, SCROLL), docPt);
  // Same agreement through the offset helper on a scrolled, scaled box.
  assert.deepEqual(offsetPointOf(BOX, 'scale(2)', { pageX: 125, pageY: 125 }, { scroll: SCROLL }), { x: 25, y: 25 });
  assert.deepEqual(offsetPointOf(BOX, 'scale(2)', { clientX: 120, clientY: 118 }, { scroll: SCROLL }), { x: 25, y: 25 });
  // Non-finite client fields fall through to page coords instead of poisoning.
  assert.deepEqual(normalizeClientPoint({ clientX: NaN, clientY: Infinity, pageX: 110, pageY: 120 }, SCROLL), docPt);
});

test('hit-test agrees with screenToLocalPoint for a rotated element (shared inverse convention)', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<div id="rot"></div>';
  const el = doc.getElementById('rot');
  const layout = new Map([[el, { x: 100, y: 100, width: 50, height: 50 }]]);
  const styles = new Map([[el, { transform: 'rotate(90deg)', transformOrigin: '0 0' }]]);
  const hit = (x, y) => hitTestDocument({
    doc,
    x,
    y,
    getLayoutOf: (n) => layout.get(n) || null,
    styleOf: (n) => styles.get(n) || null,
  });

  // Local (10,5) rotates to document (95,110): hit-test must find the element there,
  // and screenToLocalPoint at the same document point must give back (10,5).
  assert.equal(hit(95, 110)?.target, el);
  assertPointClose(screenToLocalPoint(BOX, { transform: 'rotate(90deg)', origin: '0 0' }, 95, 110), { x: 10, y: 5 });
  // The unrotated box interior point (105,105) maps to local (5,-5): outside the box.
  assert.equal(hit(105, 105), null);
  assertPointClose(screenToLocalPoint(BOX, { transform: 'rotate(90deg)', origin: '0 0' }, 105, 105), { x: 5, y: -5 });
});
