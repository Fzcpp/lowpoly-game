/**
 * M768 (follow-up to the M759 webhost R6 finding): document.currentScript is
 * never set by webhost/scripts execution. The air-vnode side of that
 * cross-scope gap lands here as the tracking API a host evaluator wrapper
 * drives: a read-only `currentScript` getter plus stack-shaped
 * enter/exit/withCurrentScript helpers. The webhost-side wiring (wrapping
 * the three evaluator call sites in scripts.mjs) is documented in
 * audit/out/m768-air-vnode/report.md and stays for the webhost owner.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument, buildDocumentFromHtml } from '../../src/air-vnode/index.mjs';

test('currentScript is null outside script execution and read-only', () => {
  const doc = createVirtualDocument();
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScript, null);
  const s = doc.createElement('script');
  // Assignment is ignored (read-only IDL surface), never installs a value.
  doc.currentScript = s;
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScript, null);
  // Even while a script is active, assignment cannot replace it.
  doc.withCurrentScript(s, () => {
    doc.currentScript = doc.createElement('script');
    assert.equal(doc.currentScript, s);
  });
  assert.equal(doc.currentScript, null);
});

test('withCurrentScript exposes the element synchronously and restores after', () => {
  const doc = createVirtualDocument();
  const s = doc.createElement('script');
  const seen = doc.withCurrentScript(s, () => {
    assert.equal(doc._currentScript, s); // synced cache tracks the getter inside
    return doc.currentScript;
  });
  assert.equal(seen, s);
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScript, null);
  // Return values pass through untouched.
  assert.equal(doc.withCurrentScript(s, () => 42), 42);
  // Non-function callback is a TypeError before any stack mutation.
  assert.throws(() => doc.withCurrentScript(s), TypeError);
  assert.throws(() => doc.withCurrentScript(s, 'nope'), TypeError);
  assert.equal(doc.currentScript, null);
});

test('withCurrentScript restores the previous script on throw (sync)', () => {
  const doc = createVirtualDocument();
  const outer = doc.createElement('script');
  const inner = doc.createElement('script');
  const boom = new Error('boom');
  let caught = null;
  doc.withCurrentScript(outer, () => {
    assert.equal(doc.currentScript, outer);
    try {
      doc.withCurrentScript(inner, () => {
        assert.equal(doc.currentScript, inner);
        throw boom;
      });
    } catch (err) {
      caught = err;
    }
    // Inner failure unwound to the outer script, not to null.
    assert.equal(doc.currentScript, outer);
  });
  assert.equal(caught, boom);
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScriptStack.length, 0);
});

test('withCurrentScript holds across async evaluation and restores on rejection', async () => {
  const doc = createVirtualDocument();
  const s = doc.createElement('script');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const pending = doc.withCurrentScript(s, async () => {
    assert.equal(doc.currentScript, s);
    await gate;
    // Still current after the await suspension (async evaluator prefix).
    assert.equal(doc.currentScript, s);
    return 'done';
  });
  release();
  assert.equal(await pending, 'done');
  assert.equal(doc.currentScript, null);

  const boom = new Error('async boom');
  await assert.rejects(
    doc.withCurrentScript(s, async () => { throw boom; }),
    (err) => err === boom,
  );
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScriptStack.length, 0);
});

test('nested withCurrentScript stacks and unwinds in LIFO order', () => {
  const doc = createVirtualDocument();
  const a = doc.createElement('script');
  const b = doc.createElement('script');
  const seq = [];
  doc.withCurrentScript(a, () => {
    seq.push(doc.currentScript === a);
    doc.withCurrentScript(b, () => {
      seq.push(doc.currentScript === b);
      // Re-entering the same element stacks a second frame for it.
      doc.withCurrentScript(b, () => seq.push(doc.currentScript === b));
      seq.push(doc.currentScript === b);
    });
    seq.push(doc.currentScript === a);
  });
  assert.deepEqual(seq, [true, true, true, true, true]);
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScriptStack.length, 0);
});

test('non-script and SVG script entries normalize to null on the stack', () => {
  const doc = createVirtualDocument();
  const div = doc.createElement('div');
  const s = doc.createElement('script');
  // A div (or null/garbage) still pushes a frame so nested unwind stays
  // aligned, but currentScript reads null rather than the div.
  assert.equal(doc.withCurrentScript(div, () => doc.currentScript), null);
  assert.equal(doc.withCurrentScript(null, () => doc.currentScript), null);
  assert.equal(doc.withCurrentScript(undefined, () => doc.currentScript), null);
  assert.equal(doc.withCurrentScript('script', () => doc.currentScript), null);
  // Inside a real script, a non-script frame shadows to null (spec: only the
  // currently executing HTML script element is exposed), then restores.
  doc.withCurrentScript(s, () => {
    assert.equal(doc.currentScript, s);
    assert.equal(doc.withCurrentScript(div, () => doc.currentScript), null);
    assert.equal(doc.currentScript, s);
  });
  // SVG <script> is not an HTML script element: no stack exposure, no
  // script reflection surface.
  const svgScript = doc.createElementNS('http://www.w3.org/2000/svg', 'script');
  assert.equal(svgScript._tagLower, 'script');
  assert.equal(svgScript.src, undefined);
  assert.equal(doc.withCurrentScript(svgScript, () => doc.currentScript), null);
  assert.equal(doc.currentScript, null);
});

test('cross-document script elements are rejected without stack mutation', () => {
  const doc = createVirtualDocument();
  const other = createVirtualDocument();
  const foreign = other.createElement('script');
  assert.throws(() => doc.withCurrentScript(foreign, () => 1), TypeError);
  assert.throws(() => doc.enterScript(foreign), TypeError);
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScriptStack.length, 0);
  // A detached element whose ownerDocument matches (this doc) is accepted;
  // connection to the tree is not required (host may run detached scripts).
  const detached = doc.createElement('script');
  assert.equal(doc.withCurrentScript(detached, () => doc.currentScript), detached);
});

test('enterScript/exitScript are a matched pair; mismatches throw and preserve the stack', () => {
  const doc = createVirtualDocument();
  const a = doc.createElement('script');
  const b = doc.createElement('script');
  assert.throws(() => doc.exitScript(a), TypeError); // empty stack
  assert.equal(doc.enterScript(a), a);
  assert.equal(doc.currentScript, a);
  assert.equal(doc._currentScript, a);
  // Exiting with the wrong element (or a non-script) must not pop.
  assert.throws(() => doc.exitScript(b), TypeError);
  assert.throws(() => doc.exitScript(doc.createElement('div')), TypeError);
  assert.equal(doc.currentScript, a);
  assert.equal(doc._currentScriptStack.length, 1);
  assert.equal(doc.exitScript(a), null);
  assert.equal(doc.currentScript, null);
  assert.equal(doc._currentScript, null);
  // Null frames pair with null exits (enter null is legal, mirrors with(null)).
  assert.equal(doc.enterScript(null), null);
  assert.equal(doc.exitScript(null), null);
  assert.equal(doc._currentScriptStack.length, 0);
});

test('HTMLScriptElement reflections: src/type strings, async/defer/noModule booleans', () => {
  const doc = createVirtualDocument();
  const s = doc.createElement('script');
  assert.equal(s.src, '');
  assert.equal(s.type, '');
  assert.equal(s.async, false);
  assert.equal(s.defer, false);
  assert.equal(s.noModule, false);
  s.src = 'js/app.js';
  assert.equal(s.getAttribute('src'), 'js/app.js');
  s.type = 'module';
  assert.equal(s.getAttribute('type'), 'module');
  assert.equal(s.type, 'module');
  s.async = true;
  s.defer = true;
  s.noModule = true;
  assert.equal(s.hasAttribute('async'), true);
  assert.equal(s.hasAttribute('defer'), true);
  assert.equal(s.getAttribute('nomodule'), '');
  s.async = false;
  s.defer = 0;
  s.noModule = null;
  assert.equal(s.hasAttribute('async'), false);
  assert.equal(s.hasAttribute('defer'), false);
  assert.equal(s.hasAttribute('nomodule'), false);
  s.src = null;
  assert.equal(s.src, '');
  // Attribute path reads back identically (single source of truth).
  s.setAttribute('src', 'b.js');
  s.setAttribute('type', 'text/javascript');
  s.setAttribute('defer', '');
  assert.equal(s.src, 'b.js');
  assert.equal(s.type, 'text/javascript');
  assert.equal(s.defer, true);
  // Non-script elements keep the undefined surface.
  assert.equal(doc.createElement('div').src, undefined);
  assert.equal(doc.createElement('img').type, undefined);
  assert.equal(doc.createElement('div').async, undefined);
});

test('parsed scripts carry reflections and can drive currentScript directly', () => {
  const doc = buildDocumentFromHtml(
    '<html><body><script id="a" src="a.js"></script><script id="b">inline()</script></body></html>',
  );
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  assert.equal(a.src, 'a.js');
  assert.equal(b.src, '');
  assert.equal(doc.scripts.length, 2);
  // Host-style drive: the element the runner picked is the current script
  // for exactly the evaluation window.
  const observed = [];
  for (const el of doc.scripts) {
    doc.withCurrentScript(el, () => observed.push(doc.currentScript && doc.currentScript.id));
  }
  assert.deepEqual(observed, ['a', 'b']);
  assert.equal(doc.currentScript, null);
});

test('cloneNode keeps the script reflections (attributes are the state)', () => {
  const doc = createVirtualDocument();
  const s = doc.createElement('script');
  s.setAttribute('src', 'c.js');
  s.setAttribute('defer', '');
  const copy = s.cloneNode(false);
  assert.equal(copy.src, 'c.js');
  assert.equal(copy.defer, true);
  assert.equal(doc.withCurrentScript(copy, () => doc.currentScript), copy);
});
