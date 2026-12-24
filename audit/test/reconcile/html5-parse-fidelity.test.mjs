import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  tokenizeHtml,
  parseHtml,
  parseTemplate,
  serializeHtml,
  serializeNodeToHtml,
  nodeToHtml,
  textContentOf,
  commentDataFromRaw,
  shapeKeysOfPlan,
} from '../../src/reconcile/skeleton.mjs';
import { planReconcile } from '../../src/reconcile/reconcile.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKELETON_PATH = path.resolve(TEST_DIR, '../../src/reconcile/skeleton.mjs');
const RECONCILE_PATH = path.resolve(TEST_DIR, '../../src/reconcile/reconcile.mjs');

function elementTags(node) {
  return (node.children || []).filter((c) => c.type === 'element').map((c) => c.tag);
}

function nodeSummary(node) {
  if (node.type === 'text') return { type: 'text', text: node.text };
  if (node.type === 'comment') return { type: 'comment', text: node.text };
  return { type: node.type, tag: node.tag, children: (node.children || []).map(nodeSummary) };
}

function applyVirtualOps(oldTree, ops) {
  const clone = structuredClone(oldTree);
  const findParentAndIndex = (root, target) => {
    const search = (parent) => {
      const kids = parent.children || [];
      for (let i = 0; i < kids.length; i += 1) {
        if (kids[i].id === target.id) return { arr: kids, index: i };
      }
      for (const k of kids) {
        if (k.children) {
          const found = search(k);
          if (found) return found;
        }
      }
      return null;
    };
    return search(root);
  };
  const locate = (ref) => {
    if (!ref) return null;
    if (ref.type === 'root' || ref.tag === '#root') return { arr: clone.children, index: -1 };
    return findParentAndIndex(clone, ref);
  };
  for (const op of ops) {
    if (op.op === 'reuse') continue;
    if (op.op === 'updateText') {
      const info = locate(op.node);
      info.arr[info.index].text = op.text;
    } else if (op.op === 'updateComment') {
      const info = locate(op.node);
      info.arr[info.index].text = op.text;
    } else if (op.op === 'remove') {
      const info = locate(op.node);
      info.arr.splice(info.index, 1);
    } else if (op.op === 'insertBefore' || op.op === 'moveBefore') {
      const p = locate(op.parent);
      if (op.op === 'moveBefore') {
        const cur = findParentAndIndex(clone, op.node);
        cur.arr.splice(cur.index, 1);
      }
      const arr = p.arr;
      const at = op.before == null ? arr.length : arr.findIndex((n) => n.id === op.before.id);
      arr.splice(at, 0, structuredClone(op.node));
    } else if (op.op === 'replaceNode') {
      const info = locate(op.oldNode);
      info.arr[info.index] = structuredClone(op.node);
    } else {
      assert.fail(`unexpected op ${op.op}`);
    }
  }
  return clone;
}

test('HTML5 stray </p> recovery: in-scope check, empty <p></p> insertion and no false generation for other stray end tags', () => {
  const cases = [
    ['<p>para<div>block</div></p>', '<p>para</p><div>block</div><p></p>', 'parablock', ['p', 'div', 'p']],
    ['<p>a</p></p>', '<p>a</p><p></p>', 'a', ['p', 'p']],
    ['<div>x</div></p>', '<div>x</div><p></p>', 'x', ['div', 'p']],
    ['<p>hello <span>world</span></p>', '<p>hello <span>world</span></p>', 'hello world', ['p']],
    ['<p>one<p>two', '<p>one</p><p>two</p>', 'onetwo', ['p', 'p']],
    ['</p>', '<p></p>', '', ['p']],
    ['<div><p>a</div></p>', '<div><p>a</p></div><p></p>', 'a', ['div', 'p']],
    ['<div><span></p></div>', '<div><span><p></p></span></div>', '', ['div']],
    ['<p><span>text</p>after', '<p><span>text</span></p>after', 'textafter', ['p']],
    ['<ul><li></p>', '<ul><li><p></p></li></ul>', '', ['ul']],
  ];
  for (const [html, expectedHtml, expectedText, expectedTags] of cases) {
    const root = parseHtml(html);
    assert.equal(serializeHtml(root), expectedHtml, `parseHtml(${JSON.stringify(html)}) serialization`);
    assert.equal(textContentOf(root), expectedText, `parseHtml(${JSON.stringify(html)}) textContent`);
    assert.deepEqual(elementTags(root), expectedTags, `parseHtml(${JSON.stringify(html)}) root element tags`);

    const tpl = parseTemplate(html);
    assert.equal(serializeHtml(tpl.root), expectedHtml, `parseTemplate(${JSON.stringify(html)}) serialization`);
  }

  const c1 = parseHtml('<p>para<div>block</div></p>');
  assert.equal(c1.children.length, 3);
  assert.deepEqual(c1.children.map(nodeSummary), [
    { type: 'element', tag: 'p', children: [{ type: 'text', text: 'para' }] },
    { type: 'element', tag: 'div', children: [{ type: 'text', text: 'block' }] },
    { type: 'element', tag: 'p', children: [] },
  ]);

  // Stray non-p close tags never fabricate elements.
  const strayNonPCases = [
    ['</div>', ''],
    ['<p>x</p></div>', '<p>x</p>'],
    ['<div>x</div></span></br></section>', '<div>x</div>'],
    ['</ul><p>a</p></ol>', '<p>a</p>'],
  ];
  for (const [html, expected] of strayNonPCases) {
    const root = parseHtml(html);
    assert.equal(serializeHtml(root), expected, `no fabricated elements for ${JSON.stringify(html)}`);
    assert.equal(serializeHtml(parseTemplate(html).root), expected, `parseTemplate stray close for ${JSON.stringify(html)}`);
  }
  assert.equal(serializeHtml(parseHtml('</div><p>x</p></span>')), '<p>x</p>');
  assert.equal(serializeHtml(parseHtml('</div>')), '');

  // HTML5 button scope: a <p> above an open <button> is out of scope, so </p> appends an empty p
  // inside the button without popping the button or the outer p.
  assert.equal(
    serializeHtml(parseHtml('<p><button></p>')),
    '<p><button><p></p></button></p>',
  );
  assert.equal(
    serializeHtml(parseHtml('<button><p></button></p>')),
    '<button><p></p></button><p></p>',
  );
});

test('HTML comments preserved in parseHtml: node shape, boundary text nodes, textContent and HTML serialization match Chrome', () => {
  const rootComment = parseHtml('<!-- note -->');
  assert.equal(rootComment.children.length, 1);
  const cn = rootComment.children[0];
  assert.equal(cn.type, 'comment');
  assert.equal(cn.nodeType, 8);
  assert.equal(cn.tag, '#comment');
  assert.equal(cn.text, ' note ');
  assert.equal(cn.data, ' note ');
  assert.equal(cn.nodeValue, ' note ');
  assert.equal(serializeHtml(rootComment), '<!-- note -->');
  assert.equal(textContentOf(rootComment), '', 'container textContent excludes comment data');
  assert.equal(textContentOf(cn), ' note ', 'comment node own textContent/data is its data');

  const inDiv = parseHtml('<div>a<!--c-->b</div>');
  const div = inDiv.children[0];
  assert.deepEqual(div.children.map(nodeSummary), [
    { type: 'text', text: 'a' },
    { type: 'comment', text: 'c' },
    { type: 'text', text: 'b' },
  ], 'text nodes on both sides of the comment stay separate and unmerged');
  assert.equal(serializeHtml(inDiv), '<div>a<!--c-->b</div>');
  assert.equal(serializeHtml(div), '<div>a<!--c-->b</div>');
  assert.equal(textContentOf(inDiv), 'ab');
  assert.equal(textContentOf(div), 'ab');

  const inUl = parseHtml('<ul><!--item--><li>x</li></ul>');
  assert.equal(inUl.children[0].children.length, 2);
  assert.equal(inUl.children[0].children[0].type, 'comment');
  assert.equal(inUl.children[0].children[0].text, 'item');
  assert.equal(serializeHtml(inUl), '<ul><!--item--><li>x</li></ul>');
  assert.equal(textContentOf(inUl), 'x');

  // M102 html-029 structure: Chrome innerHTML keeps <!--c--> and textContent is 'Hello &  world ' (two spaces).
  const html029 = parseHtml('Hello &amp; <!--c--> world ');
  assert.equal(textContentOf(html029), 'Hello &  world ');
  assert.equal(serializeHtml(html029), 'Hello &amp; <!--c--> world ');
  const rootKids = html029.children;
  assert.equal(rootKids.length, 3);
  assert.equal(rootKids[0].text, 'Hello & ');
  assert.equal(rootKids[1].text, 'c');
  assert.equal(rootKids[2].text, ' world ');

  // Text nodes separated by adjacent comments are not merged either.
  assert.equal(serializeHtml(parseHtml('<div>a<!--1--><!--2-->b</div>')), '<div>a<!--1--><!--2-->b</div>');
  assert.equal(textContentOf(parseHtml('<div>a<!--1--><!--2-->b</div>')), 'ab');

  // Backwards-compatible opt-out for element+text consumers.
  const noComments = parseHtml('<div>a<!--c-->b</div>', { preserveComments: false });
  assert.equal(serializeHtml(noComments), '<div>ab</div>');
  assert.deepEqual(elementTags(noComments), ['div']);
  assert.deepEqual(noComments.children[0].children.map(nodeSummary), [
    { type: 'text', text: 'a' },
    { type: 'text', text: 'b' },
  ], 'even when comments are filtered, text on opposite sides of a comment is never merged into one node');
  assert.equal(textContentOf(noComments), 'ab');
});

test('HTML comment tokenizer handles abrupt closings, bang closings, EOF and never parses markup or entities inside comments', () => {
  const tokenEdges = [
    ['<!-->', '<!---->', ''],
    ['<!--->', '<!---->', ''],
    ['<!---->', '<!---->', ''],
    ['<!--abc', '<!--abc-->', 'abc'],
    ['<!--abc--', '<!--abc-->', 'abc'],
    ['<!--abc-', '<!--abc-->', 'abc'],
    ['<!--a--!>b', '<!--a--!>b', 'a'],
    ['<!--a--b-->', '<!--a--b-->', 'a--b'],
    ['<!--a-->b', '<!--a-->b', 'a'],
  ];
  for (const [input, expectedSer, expectedData] of tokenEdges) {
    const toks = tokenizeHtml(input);
    assert.equal(toks[0].type, 'comment');
    assert.equal(toks[0].data, expectedData, `token data for ${JSON.stringify(input)}`);
    assert.equal(commentDataFromRaw(toks[0].raw), expectedData);
    const parsed = parseHtml(input);
    const commentSer = serializeNodeToHtml(parsed.children[0]);
    if (input.endsWith('b') && input.includes('--!>')) {
      assert.equal(commentSer, '<!--a-->');
      assert.equal(serializeHtml(parsed), '<!--a-->b');
    } else if (input === '<!--a-->b') {
      assert.equal(serializeHtml(parsed), '<!--a-->b');
    } else {
      assert.equal(commentSer, expectedSer, `comment serialization for ${JSON.stringify(input)}`);
    }
  }

  const hostileComment = '<div><!--<script>globalThis.__m107Pwn = 1;</script>&lt;b&gt;--></div>';
  globalThis.__m107Pwn = undefined;
  const tpl = parseTemplate(hostileComment);
  assert.equal(tpl.flags.hasScriptTag, false, 'script tag inside comment must not set hasScriptTag flag');
  assert.equal(elementTags(tpl.root).join(','), 'div', 'no script element created inside comment');

  const concrete = parseHtml(hostileComment);
  const divKids = concrete.children[0].children;
  assert.equal(divKids.length, 1);
  assert.equal(divKids[0].type, 'comment');
  assert.equal(divKids[0].text, '<script>globalThis.__m107Pwn = 1;</script>&lt;b&gt;');
  assert.equal(
    serializeHtml(concrete),
    '<div><!--<script>globalThis.__m107Pwn = 1;</script>&lt;b&gt;--></div>',
    'comment body is verbatim (entities not decoded, tags not parsed)',
  );
  assert.equal(textContentOf(concrete), '');
  assert.equal(globalThis.__m107Pwn, undefined, 'script inside comment is never executed');
});

test('parseTemplate comment contracts: backward-compatible skeleton default, host fallback, and preserveComments option', () => {
  // Default template contract: plan tree omits comments (preserving fragment anchor semantics and
  // shape keys), flags hasComments, marks comment templates ineligible for fast reconcile, and
  // planReconcile returns fullReplace so the host innerHTML HTML5 parser handles comments natively.
  const tplDefault = parseTemplate('<div>a<!--c-->b</div>');
  assert.equal(tplDefault.hasComments, true);
  assert.equal(tplDefault.preserveComments, false);
  assert.equal(tplDefault.fastEligible, false);
  assert.equal(tplDefault.ineligibleReason, 'comment-nodes');
  assert.deepEqual(tplDefault.root.children[0].children.map((n) => n.type), ['text', 'text']);
  const fr = planReconcile(null, tplDefault, {});
  assert.equal(fr.fullReplace, true);
  assert.equal(fr.reason, 'ineligible-template:comment-nodes');
  assert.deepEqual(fr.ops, [{ op: 'fullReplace', reason: 'ineligible-template:comment-nodes' }]);
  assert.equal(parseTemplate('<div>${x}<!-- c -->${y}</div>').root.children[0].children.length, 2, 'comment between text slots does not create phantom text nodes');

  // Explicit preserveComments option on parseTemplate (and on input object).
  const tplKeep = parseTemplate('<div>a<!--c-->b<span>${label}</span></div>', { preserveComments: true });
  assert.equal(tplKeep.hasComments, true);
  assert.equal(tplKeep.preserveComments, true);
  assert.equal(tplKeep.ineligibleReason, 'comment-nodes');
  assert.deepEqual(tplKeep.root.children[0].children.map((n) => n.type), ['text', 'comment', 'text', 'element']);
  assert.equal(tplKeep.root.children[0].children[1].text, 'c');
  assert.equal(
    serializeHtml(tplKeep.root, { slotData: { label: 'L1' } }),
    '<div>a<!--c-->b<span>L1</span></div>',
  );

  const tplObjKeep = parseTemplate({ html: '<p><!--k-->x</p>', preserveComments: true });
  assert.deepEqual(tplObjKeep.root.children[0].children[0].text, 'k');

  // Shape keys never depend on comment presence or comment content.
  const bare = parseTemplate('<div><span>${x}</span></div>');
  const commented = parseTemplate('<div><!--c1--><span>${x}</span><!--c2--></div>', { preserveComments: true });
  const commentedDifferent = parseTemplate('<div><!--other--><span>${x}</span></div>', { preserveComments: true });
  assert.equal(commented.componentShapeKey, bare.componentShapeKey);
  assert.equal(commented.tagShapeKey, bare.tagShapeKey);
  assert.equal(commentedDifferent.componentShapeKey, bare.componentShapeKey);
  assert.equal(shapeKeysOfPlan(parseHtml('<div><!--x--><span>a</span></div>').children.length ? parseTemplate('<div><span>a</span></div>').root : null).componentShapeKey, bare.componentShapeKey);
  assert.equal(parseHtml('<div>a<!--1-->b</div>').shapeKey, parseHtml('<div>a<!--2-->b</div>').shapeKey);
  assert.equal(parseHtml('<div><span>a</span></div>').shapeKey, bare.componentShapeKey);

  // Pure virtual-tree reconcile with preserveComments + allowIneligible reuses comments and
  // keeps adjacent text nodes distinct across multiple writes.
  const cmtTpl = parseTemplate('<div class="box">a<!--static-->${msg}<!--${note}--></div>', { preserveComments: true });
  // Dynamic `${...}` inside an HTML comment is not an HTML slot (HTML5 comments are raw text).
  assert.equal(cmtTpl.slots.length, 1);

  const dynCmt = parseTemplate('<div>${left}<!--note-->${right}</div>', { preserveComments: true });
  const r0 = planReconcile(null, dynCmt, { left: 'X', right: 'Y' }, { allowIneligible: true });
  assert.equal(r0.fullReplace, false);
  assert.equal(serializeHtml(r0.tree), '<div>X<!--note-->Y</div>');
  assert.equal(textContentOf(r0.tree), 'XY');

  const betweenTpl = parseTemplate('<div>a<!--mid-->${v}b</div>', { preserveComments: true });
  const p0 = planReconcile(null, betweenTpl, { v: '1' }, { allowIneligible: true });
  const p1 = planReconcile(p0.tree, betweenTpl, { v: '2' }, { allowIneligible: true });
  assert.equal(p1.fullReplace, false);
  assert.equal(serializeHtml(p1.tree), '<div>a<!--mid-->2b</div>');
  assert.equal(textContentOf(p1.tree), 'a2b');
  const p2 = planReconcile(p1.tree, betweenTpl, { v: '2' }, { allowIneligible: true });
  assert.deepEqual(p2.ops.map((o) => o.op), ['reuse']);
  const simulated = applyVirtualOps(p1.tree, p1.ops);
  assert.deepEqual(simulated, p1.tree, 'ops applied to old virtual tree reproduce new tree');

  // Changing static comment text emits updateComment and keeps node identity id.
  const tA = parseTemplate('<div><!--one-->x</div>', { preserveComments: true });
  const tB = parseTemplate('<div><!--two-->x</div>', { preserveComments: true });
  const m0 = planReconcile(null, tA, {}, { allowIneligible: true });
  const m1 = planReconcile(m0.tree, tB, {}, { allowIneligible: true });
  assert.equal(m1.fullReplace, false);
  assert.ok(m1.ops.some((o) => o.op === 'updateComment'));
  assert.equal(serializeHtml(applyVirtualOps(m0.tree, m1.ops)), '<div><!--two-->x</div>');
  assert.equal(m1.tree.children[0].children[0].id, m0.tree.children[0].children[0].id);
});

test('HTML5 input stream newline normalization (\\r\\n and \\r -> \\n) is consistent across tokenizeHtml, parseHtml and parseTemplate', () => {
  const src = '<p>a\r\nb\rc</p>';
  const htmlRoot = parseHtml(src);
  assert.equal(htmlRoot.children[0].children[0].text, 'a\nb\nc');
  assert.equal(serializeHtml(htmlRoot), '<p>a\nb\nc</p>');
  assert.equal(textContentOf(htmlRoot), 'a\nb\nc');

  const tpl = parseTemplate(src);
  assert.equal(tpl.root.children[0].children[0].parts[0].value, 'a\nb\nc');
  assert.equal(serializeHtml(tpl.root), '<p>a\nb\nc</p>');

  const toks = tokenizeHtml(src);
  assert.deepEqual(toks.map((t) => (t.type === 'text' ? t.text : t.raw)), ['<p>', 'a\nb\nc', '</p>']);
  const toksRaw = tokenizeHtml(src, { normalizeNewlines: false });
  assert.equal(toksRaw[1].text, 'a\r\nb\rc', 'normalizeNewlines:false opt-out preserves raw CR');

  // Attribute values, comments, raw text and interpolation expressions also see normalized newlines.
  assert.equal(parseHtml('<div title="a\r\nb\rc">t\r\nu</div>').children[0].attrs.title, 'a\nb\nc');
  assert.equal(serializeHtml(parseHtml('<!--a\r\nb\rc-->')), '<!--a\nb\nc-->');
  assert.equal(parseHtml('<script>var x = "a\r\nb";</script>').children[0].children[0].text, 'var x = "a\nb";');

  const interp = parseTemplate('<div>${a\r\n  + b}</div>');
  assert.equal(interp.fastEligible, true);
  assert.equal(interp.slots[0].expr, 'a\n  + b');

  // HTML5 spec: character references are decoded AFTER input stream preprocessing, so &#13; stays CR.
  assert.equal(parseHtml('<p>&#13;</p>').children[0].children[0].text, '\r');
});

test('serialization security and determinism: text nodes never bypass escaping and comment data cannot break out of <!--...-->', () => {
  // Entity-encoded markup stays plain text and serializes back escaped.
  const encoded = '<div>&lt;img src=x onerror=1&gt;</div>';
  const parsedEncoded = parseHtml(encoded);
  assert.equal(parsedEncoded.children[0].children.length, 1);
  assert.equal(parsedEncoded.children[0].children[0].type, 'text');
  assert.equal(parsedEncoded.children[0].children[0].text, '<img src=x onerror=1>');
  assert.equal(elementTags(parsedEncoded.children[0]).length, 0, 'no img element materialized from encoded text');
  assert.equal(serializeHtml(parsedEncoded), encoded);

  // Literal `-->` text is plain text (escaped `>`), never comment markup.
  const dashText = parseHtml('<p>--&gt;&lt;script&gt;window.__xss=1&lt;/script&gt;</p>');
  assert.equal(dashText.children[0].children[0].type, 'text');
  const serDash = serializeHtml(dashText);
  assert.ok(serDash.includes('&lt;script&gt;'), 'script text must be entity-escaped');
  assert.ok(!serDash.includes('<!--'));

  // Hostile constructed comment data containing `-->` or `--!>` is neutralized so it can never
  // terminate the comment early and expose `<script>` to an HTML parser.
  const hostileCommentNode = { type: 'comment', text: '--><script>globalThis.__m107Xss = 1;</script>' };
  const serHostile = serializeNodeToHtml(hostileCommentNode);
  assert.ok(serHostile.startsWith('<!--') && serHostile.endsWith('-->'));
  assert.equal((serHostile.match(/-->/g) || []).length, 1, 'only the trailing delimiter is a raw -->');
  assert.ok(!serHostile.slice(0, -3).includes('--!>'));

  const hostileBang = serializeNodeToHtml({ type: 'comment', text: 'x--!><script>x()</script>' });
  assert.equal((hostileBang.match(/-->/g) || []).length, 1);
  assert.equal(hostileBang.slice(0, -3).includes('--!>'), false);

  // Serialization determinism & round-trip idempotence.
  const sample = '<div class="b a" title="a &quot;b&quot;">x &amp; y<!-- note --><br><p>a</p></p>';
  const first = serializeHtml(parseHtml(sample));
  const second = serializeHtml(parseHtml(sample));
  assert.equal(first, second);
  assert.equal(serializeHtml(parseHtml(first)), first);
  assert.equal(nodeToHtml(parseHtml(sample).children[0]), nodeToHtml(parseHtml(first).children[0]));

  // Raw-text elements (script/style) are not entity-escaped on serialization; normal text is.
  const raw = parseHtml('<style>.a > .b { content: "&amp;"; }</style><p>a &gt; b &amp; c</p>');
  assert.equal(
    serializeHtml(raw),
    '<style>.a > .b { content: "&amp;"; }</style><p>a &gt; b &amp; c</p>',
  );
});

test('src/reconcile files keep pure LF and browser-safe hygiene', () => {
  for (const file of [SKELETON_PATH, RECONCILE_PATH]) {
    const buf = readFileSync(file);
    assert.equal(buf.includes(13), false, `${path.basename(file)} must contain pure LF line endings`);
    const src = buf.toString('utf8');
    assert.equal(/from\s+['"]node:/.test(src), false);
    assert.equal(src.includes('eval('), false);
    assert.equal(src.includes('new Function'), false);
    assert.equal(src.includes('TextEncoder'), false);
    assert.equal(src.includes('TextDecoder'), false);
  }
});
