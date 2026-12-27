import test from 'node:test';
import assert from 'node:assert/strict';

import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';
import { invalidateAtlasContent, trackAtlasMutations } from '../../src/air-assembly/atlas-tracker.mjs';

// A 58x58 glyph + padding 2 no longer fits a second glyph on a 64x64 page, so each
// addGlyph below lands on its own page: page 0, page 1, page 2.
function makeGlyph(key, codePoint, fill = 7) {
  return {
    key,
    codePoint,
    width: 58,
    height: 58,
    data: new Uint8Array(58 * 58).fill(fill),
    bearingX: 0,
    baselineY: 58,
    advancePx: 58,
  };
}

function makeAtlasWithPages() {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 4 });
  const tracker = trackAtlasMutations(atlas);
  assert.ok(tracker, 'tracker installed');
  atlas.addGlyph(makeGlyph('menu-a', 65)); // page 0
  atlas.addGlyph(makeGlyph('menu-b', 66)); // page 1
  atlas.addGlyph(makeGlyph('battle-a', 67)); // page 2
  const pages = atlas.getPages();
  assert.equal(pages.length, 3, 'setup produced three atlas pages');
  return { atlas, tracker, pages };
}

function indicesOf(pages) {
  return pages.map((page) => page.pageIndex);
}

test('two consecutive frames with disjoint glyph sets: frame 1 pages become evictable only after frame 2 completes', () => {
  const { tracker, pages } = makeAtlasWithPages();
  const [menuPageA, menuPageB, battlePage] = pages;

  tracker.beginFrame();
  tracker.recordPageReference(menuPageA);
  tracker.recordPageReference(menuPageB);
  assert.equal(tracker.frameIndex, 0, 'first frame has not completed yet');
  // Mid-frame: the building frame is visible as resident, but nothing is pinned yet,
  // so the unreferenced battle page is already evictable.
  assert.equal(tracker.isResident(menuPageA), true, 'building reference counts as resident');
  assert.equal(tracker.isResident(battlePage), false, 'page not yet referenced stays non-resident');
  assert.deepEqual(indicesOf(tracker.residentPages()), [0, 1]);
  assert.deepEqual(indicesOf(tracker.evictablePages()), [2], 'referenced pages are never evictable mid-frame');
  assert.equal(tracker.endFrame(), 1, 'frame 1 completes');

  assert.deepEqual(indicesOf(tracker.residentPages()), [0, 1], 'frame 1 pages pinned by completed frame 1');
  assert.deepEqual(indicesOf(tracker.evictablePages()), [2], 'page never referenced by any completed frame is evictable');

  // Frame 2 shows a disjoint glyph set (the battle screen).
  tracker.beginFrame();
  tracker.recordPageReference(battlePage);
  // Mid-frame 2: frame 1 pages are still pinned by the completed frame 1 (double buffer),
  // so eviction during frame 2 must not touch the previous screen's pages yet.
  assert.equal(tracker.isResident(menuPageA), true, 'previous-frame page stays resident until frame 2 completes');
  assert.equal(tracker.isResident(menuPageB), true);
  assert.equal(tracker.isResident(battlePage), true, 'current-frame page is resident');
  assert.deepEqual(indicesOf(tracker.evictablePages()), [], 'no page is evictable while frame 2 is building');
  assert.equal(tracker.frameIndex, 1, 'frame 2 has not completed yet');

  assert.equal(tracker.endFrame(), 2, 'frame 2 completes');
  assert.deepEqual(indicesOf(tracker.residentPages()), [2], 'only frame 2 pages remain pinned');
  assert.equal(tracker.isResident(menuPageA), false, 'stale frame 1 page released after frame 2 completes');
  assert.equal(tracker.isResident(menuPageB), false);
  assert.deepEqual(indicesOf(tracker.evictablePages()), [0, 1], 'frame 1 pages are evictable after frame 2 completes');

  // Frame 3 returns to the menu screen: the same pages pin again.
  tracker.beginFrame();
  tracker.recordPageReference(menuPageA);
  tracker.recordPageReference(menuPageB);
  assert.equal(tracker.endFrame(), 3);
  assert.deepEqual(indicesOf(tracker.residentPages()), [0, 1]);
  assert.deepEqual(indicesOf(tracker.evictablePages()), [2], 'battle page now evictable');
});

test('repeated references to the same page within a frame are deduplicated (set semantics)', () => {
  const { tracker, pages } = makeAtlasWithPages();
  const [pageA, pageB] = pages;

  tracker.beginFrame();
  tracker.recordPageReference(pageA);
  tracker.recordPageReference(pageA);
  tracker.recordPageReference(pageA);
  tracker.recordPageReference(pageB);
  tracker.recordPageReference(pageB);
  assert.equal(tracker.endFrame(), 1);
  assert.deepEqual(indicesOf(tracker.residentPages()), [0, 1], 'duplicate references appear exactly once');

  // The next frame references nothing: both pages drop out in one step, proving the
  // duplicated references did not accumulate into a ref-count that would need balancing.
  tracker.beginFrame();
  assert.equal(tracker.endFrame(), 2);
  assert.deepEqual(indicesOf(tracker.residentPages()), []);
  assert.deepEqual(indicesOf(tracker.evictablePages()), [0, 1, 2]);
});

test('releasing a page that was never recorded is a safe no-op and unbalanced endFrame does not advance', () => {
  const { tracker, pages } = makeAtlasWithPages();
  const neverRecorded = { pageIndex: 99, width: 64, height: 64 };

  assert.equal(tracker.releasePageReference(neverRecorded), false, 'unknown page release reports no removal');
  assert.equal(tracker.releasePageReference(null), false);
  assert.equal(tracker.releasePageReference(undefined), false);
  assert.equal(tracker.isResident(neverRecorded), false);
  assert.equal(tracker.isResident(null), false);
  tracker.recordPageReference(null);
  tracker.recordPageReference('not-a-page');

  assert.equal(tracker.endFrame(), 0, 'endFrame without beginFrame is a no-op');
  assert.equal(tracker.frameIndex, 0);
  assert.equal(tracker.buildingFrame, false);

  tracker.beginFrame();
  tracker.recordPageReference(pages[0]);
  assert.equal(tracker.releasePageReference(pages[0]), true, 'recorded page release removes it');
  assert.equal(tracker.releasePageReference(pages[0]), false, 'second release of the same page is a no-op');
  assert.equal(tracker.isResident(pages[0]), false);
  assert.equal(tracker.endFrame(), 1);
  assert.deepEqual(indicesOf(tracker.residentPages()), []);
  assert.equal(tracker.endFrame(), 1, 'double endFrame does not advance the frame index');
});

test('beginFrame while a frame is building does not discard references recorded so far', () => {
  const { tracker, pages } = makeAtlasWithPages();

  tracker.beginFrame();
  tracker.recordPageReference(pages[0]);
  tracker.beginFrame();
  assert.equal(tracker.buildingFrame, true);
  tracker.recordPageReference(pages[1]);
  assert.equal(tracker.endFrame(), 1);
  assert.deepEqual(indicesOf(tracker.residentPages()), [0, 1], 'both references survive the nested beginFrame');
});

test('pages removed by atlas.clear() are pruned at the next frame boundary instead of staying pinned', () => {
  const { atlas, tracker, pages } = makeAtlasWithPages();
  const [pageA] = pages;

  tracker.beginFrame();
  tracker.recordPageReference(pageA);
  assert.equal(tracker.endFrame(), 1);
  assert.equal(tracker.isResident(pageA), true);

  atlas.clear();
  assert.equal(atlas.getPages().length, 0, 'atlas clear removed every page');

  tracker.beginFrame();
  assert.equal(tracker.endFrame(), 2);
  assert.equal(tracker.isResident(pageA), false, 'vanished page is no longer resident after the frame boundary');
  assert.deepEqual(tracker.residentPages(), []);
  assert.deepEqual(tracker.evictablePages(), []);
});

test('tracker without getPages support still reports recorded references until released', () => {
  const fakeAtlas = {
    addGlyph(value) {
      return value;
    },
    clear() {},
  };
  const tracker = trackAtlasMutations(fakeAtlas);
  assert.equal(tracker.tracksPages, false);

  const page = { pageIndex: 0 };
  tracker.beginFrame();
  tracker.recordPageReference(page);
  tracker.recordPageReference(page);
  assert.equal(tracker.isResident(page), true);
  assert.deepEqual(tracker.residentPages(), [page], 'no live-page list to prune against, recorded page reported once');
  assert.deepEqual(tracker.evictablePages(), [], 'no pages listed by the atlas, nothing evictable');
  assert.equal(tracker.endFrame(), 1);
  assert.equal(tracker.isResident(page), true, 'completed frame pins the page');

  assert.equal(tracker.releasePageReference(page), true);
  assert.equal(tracker.isResident(page), false);
  assert.deepEqual(tracker.residentPages(), []);
});

test('residency tracking leaves mutation generation, tokens and invalidation untouched', () => {
  const { atlas, tracker, pages } = makeAtlasWithPages();
  const [pageA] = pages;

  const generation = tracker.generation;
  const token = tracker.pageToken(pageA);
  const invalidation = tracker.invalidation;

  tracker.beginFrame();
  tracker.recordPageReference(pageA);
  tracker.endFrame();
  tracker.releasePageReference(pageA);

  assert.equal(tracker.generation, generation, 'frame lifecycle does not advance mutation generation');
  assert.equal(tracker.pageToken(pageA), token, 'page token unchanged by residency operations');
  assert.equal(tracker.invalidation, invalidation);

  // Mutation tracking still works after residency operations.
  const before = tracker.generation;
  assert.ok(atlas.addGlyph(makeGlyph('deck-a', 68)), 'addGlyph returns glyph info');
  assert.ok(tracker.generation > before, 'mutation generation advances on a real atlas mutation');
  assert.equal(invalidateAtlasContent(atlas, pageA), true);
  assert.notEqual(tracker.pageToken(pageA), token, 'page invalidation advances the page token');
});

test('trackAtlasMutations stays idempotent and shares one residency state per atlas', () => {
  const { tracker } = makeAtlasWithPages();
  const atlas2 = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 2 });
  const first = trackAtlasMutations(atlas2);
  const second = trackAtlasMutations(atlas2);
  assert.equal(first, second, 'same atlas returns the same tracker instance');

  const page = { pageIndex: 0 };
  first.beginFrame();
  first.recordPageReference(page);
  assert.equal(second.isResident(page), true, 'reference recorded through one handle is visible through the other');
  assert.equal(first.frameIndex, 0);
  assert.equal(tracker.frameIndex, 0, 'other atlases keep independent frame state');
});
