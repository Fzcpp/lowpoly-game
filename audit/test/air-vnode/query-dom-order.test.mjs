import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/index.mjs';

const ids = (list) => [...list].map((e) => e.getAttribute('id'));

function buildTree() {
  const d = createVirtualDocument();
  d.body.innerHTML = [
    '<div id="root" class="wrap">',
    '  <ul id="list">',
    '    <li id="a" class="item card" data-n="1">one</li>',
    '    <li id="b" class="card" data-n="2">two</li>',
    '    <li id="c" class="item card" data-n="3">three</li>',
    '  </ul>',
    '  <div id="deep"><span id="deep-span" class="card">deep</span></div>',
    '  <p id="note" class="card">note</p>',
    '</div>',
  ].join('');
  return d;
}

test('querySelector returns first in depth-first tree order (never breadth/reverse order)', () => {
  const d = buildTree();
  // root div itself is first among all divs at document scope
  assert.equal(d.querySelector('div').getAttribute('id'), 'root');
  // inside root (self excluded), the first div descendant is #deep
  assert.equal(d.querySelector('#root').querySelector('div').getAttribute('id'), 'deep');
  // shallow sibling later in tree must not beat a deeper earlier branch
  assert.equal(d.querySelector('.card').getAttribute('id'), 'a');
  assert.equal(d.querySelector('#root').querySelector('.card').getAttribute('id'), 'a');
});

test('querySelectorAll returns tree-order static list; later mutations do not change it', () => {
  const d = buildTree();
  const all = d.querySelectorAll('.card');
  assert.deepEqual(ids(all), ['a', 'b', 'c', 'deep-span', 'note']);
  assert.equal(all.length, 5);
  assert.equal(all.item(0).getAttribute('id'), 'a');
  assert.equal(all.namedItem('note').getAttribute('id'), 'note');
  const extra = d.createElement('div');
  extra.id = 'later';
  extra.className = 'card';
  d.querySelector('#root').appendChild(extra);
  assert.equal(all.length, 5);
  assert.deepEqual(ids(all), ['a', 'b', 'c', 'deep-span', 'note']);
  assert.deepEqual(ids(d.querySelectorAll('.card')), ['a', 'b', 'c', 'deep-span', 'note', 'later']);
});

test('comma list querySelector still returns tree-order first, not list-order first', () => {
  const d = buildTree();
  // #note appears after #a in the tree but first in the selector list.
  assert.equal(d.querySelector('#note, #a').getAttribute('id'), 'a');
  assert.equal(d.querySelector('#c, #a').getAttribute('id'), 'a');
  assert.deepEqual(ids(d.querySelectorAll('#note, #a')), ['a', 'note']);
  assert.equal(d.querySelector('#missing, #b').getAttribute('id'), 'b');
});

test('document getElementById and single-#id querySelector agree in tree order', () => {
  const d = buildTree();
  assert.equal(d.getElementById('a').getAttribute('id'), 'a');
  assert.equal(d.querySelector('#a').getAttribute('id'), 'a');
  assert.equal(d.querySelector('#missing'), null);
  assert.equal(d.getElementById('missing'), null);
});
