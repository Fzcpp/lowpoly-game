/**
 * Glyph-atlas mutation tracker for the AIR1 runtime assembly.
 *
 * `createAssemblyTexturePipeline` re-uploads an atlas page to the GPU when its content changes.
 * Atlas mutations (repacking on `clear()`, evict-lru page refills, new glyph rasterization onto an
 * existing page) often reuse the same page object and pixel buffer, and the atlas does not append
 * to `page.placements` for platform-rasterized glyphs, so a cheap structural signature alone is
 * not enough to decide when to hash and re-upload.
 *
 * This module wraps an atlas's mutating methods once (idempotently, via a WeakMap keyed by the
 * atlas). Each call that actually changes a page advances that page's content token and the
 * global mutation generation; calls that change nothing (for example adding an already-present
 * glyph) leave both untouched. The texture pipeline then:
 *   - compares a cheap per-page structural signature (page/buffer identity, dimensions, format,
 *     byteLength, glyphCount, shelf identity and cursor) on every sync;
 *   - compares the page content token on every sync;
 *   - only hashes the page pixel buffer when either changed since the last sync, so dirty frames
 *     that never mutate the atlas (animation/hover/scroll/style-only dirt) perform zero full-page
 *     pixel hashing and zero uploads.
 *
 * Raw out-of-band edits to `page.data` (for example `page.data.fill(200)` outside the atlas API)
 * bypass the wrapped methods. Call `invalidateAtlasContent(atlas, page)` (or the pipeline's
 * `invalidate(page)`): the next sync re-hashes that page (or every page when `page` is omitted)
 * and uploads only pages whose pixel hash actually changed.
 *
 * Per-frame residency (M1056): dynamic text screens swap glyph subsets between frames
 * (menu -> battle -> deck), so the tracker also records which atlas pages the glyph runs of
 * the frame currently being built reference. The contract is a double buffer: while frame N
 * is building (`beginFrame()` .. `endFrame()`), reads report the completed frame N-1 pinned
 * set, so a page referenced by the frame under construction is also pinned by the previous
 * frame and can never be evicted mid-frame; `endFrame()` swaps the building set in as the
 * pinned set and unpins everything the completed frame did not reference. Repeated references
 * to the same page increment once (Set semantics), releasing a page that was never recorded is
 * a safe no-op, and an unbalanced `endFrame()` is a safe no-op. Consult `isResident(page)` /
 * `residentPages()` / `evictablePages()` before evicting atlas pages; note the atlas itself
 * still owns placement and eviction, this tracker only reports residency.
 */

const MUTATING_METHODS = Object.freeze([
  'addGlyph',
  'addGlyphFromPlatform',
  'ensureGlyph',
  'loadPresetPage',
  'clear',
]);

const trackers = new WeakMap();

function pageState(page) {
  if (!page || typeof page !== 'object') return null;
  const shelf = page.shelf && typeof page.shelf === 'object' ? page.shelf : null;
  const data = page.data;
  const byteLength = data && Number.isFinite(data.byteLength) ? data.byteLength : -1;
  return {
    page,
    width: page.width,
    height: page.height,
    format: page.format,
    data,
    byteLength,
    glyphCount: page.glyphCount,
    shelf,
    cursorX: shelf ? shelf.cursorX : undefined,
    cursorY: shelf ? shelf.cursorY : undefined,
    shelfHeight: shelf ? shelf.shelfHeight : undefined,
  };
}

function samePageState(a, b) {
  if (!a || !b) return false;
  return a.page === b.page
    && a.width === b.width
    && a.height === b.height
    && a.format === b.format
    && a.data === b.data
    && a.byteLength === b.byteLength
    && a.glyphCount === b.glyphCount
    && a.shelf === b.shelf
    && a.cursorX === b.cursorX
    && a.cursorY === b.cursorY
    && a.shelfHeight === b.shelfHeight;
}

function snapshotPages(atlas) {
  if (!atlas || typeof atlas.getPages !== 'function') return null;
  let pages;
  try {
    pages = atlas.getPages();
  } catch (_pagesError) {
    return null;
  }
  if (!Array.isArray(pages)) return null;
  const states = [];
  for (const page of pages) {
    const state = pageState(page);
    if (state) states.push(state);
  }
  return states;
}

/**
 * Install (or fetch) the idempotent mutation tracker for a glyph atlas.
 * @param {object} atlas
 * @returns {{ tracksPages: boolean, generation: number, invalidation: number,
 *   pageToken: function(object): string, invalidate: function(object=): void,
 *   beginFrame: function(): void, recordPageReference: function(object): void,
 *   releasePageReference: function(object): boolean,
 *   endFrame: function(): number, isResident: function(object): boolean,
 *   residentPages: function(): object[], evictablePages: function(): object[],
 *   frameIndex: number, buildingFrame: boolean } | null}
 */
export function trackAtlasMutations(atlas) {
  if (!atlas || (typeof atlas !== 'object' && typeof atlas !== 'function')) return null;
  const existing = trackers.get(atlas);
  if (existing) return existing;

  const pageTokens = new WeakMap();
  let touchSeq = 0;
  let generation = 0;
  let invalidation = 0;
  const tracksPages = snapshotPages(atlas) !== null;

  let frameIndex = 0;
  let building = null;
  let pinned = new Set();

  function livePages() {
    if (!tracksPages) return [];
    const states = snapshotPages(atlas);
    return states ? states.map((state) => state.page) : [];
  }

  function unpinVanishedPages() {
    if (pinned.size === 0 || !tracksPages) return;
    const live = new Set(livePages());
    for (const page of pinned) {
      if (!live.has(page)) pinned.delete(page);
    }
  }

  function markPage(page) {
    touchSeq += 1;
    pageTokens.set(page, touchSeq);
  }

  const tracker = {
    tracksPages,
    get generation() {
      return generation;
    },
    get invalidation() {
      return invalidation;
    },
    pageToken(page) {
      const epoch = page && typeof page === 'object' ? (pageTokens.get(page) || 0) : 0;
      return `${invalidation}:${epoch}`;
    },
    invalidate(page) {
      generation += 1;
      if (page && typeof page === 'object') {
        markPage(page);
      } else {
        invalidation += 1;
      }
    },
    get frameIndex() {
      return frameIndex;
    },
    get buildingFrame() {
      return building !== null;
    },
    beginFrame() {
      if (building !== null) return;
      unpinVanishedPages();
      building = new Set();
    },
    recordPageReference(page) {
      if (!page || typeof page !== 'object') return;
      if (building === null) building = new Set();
      building.add(page);
    },
    releasePageReference(page) {
      if (!page || typeof page !== 'object') return false;
      const fromBuilding = building !== null ? building.delete(page) : false;
      const fromPinned = pinned.delete(page);
      return fromBuilding || fromPinned;
    },
    endFrame() {
      if (building === null) return frameIndex;
      pinned = building;
      building = null;
      frameIndex += 1;
      unpinVanishedPages();
      return frameIndex;
    },
    isResident(page) {
      if (!page || typeof page !== 'object') return false;
      if (pinned.has(page)) return true;
      return building !== null && building.has(page);
    },
    residentPages() {
      const resident = new Set(pinned);
      if (building !== null) {
        for (const page of building) resident.add(page);
      }
      const live = tracksPages ? livePages() : [];
      const liveSet = new Set(live);
      const ordered = live.filter((page) => resident.has(page));
      for (const page of resident) {
        if (!liveSet.has(page)) ordered.push(page);
      }
      return ordered;
    },
    evictablePages() {
      return livePages().filter((page) => !pinned.has(page) && !(building !== null && building.has(page)));
    },
  };

  function trackCall(name) {
    const original = atlas[name];
    if (typeof original !== 'function') return;
    atlas[name] = function trackedAtlasMutation(...args) {
      const before = tracksPages ? snapshotPages(atlas) : null;
      try {
        return original.apply(this, args);
      } finally {
        if (!before) {
          // No page snapshot support: conservatively invalidate every page on any mutation.
          invalidation += 1;
          generation += 1;
        } else {
          const after = snapshotPages(atlas);
          if (!after) {
            invalidation += 1;
            generation += 1;
          } else {
            const beforeByPage = new Map();
            for (const state of before) beforeByPage.set(state.page, state);
            let changed = after.length !== before.length;
            for (const state of after) {
              const previous = beforeByPage.get(state.page);
              if (!previous || !samePageState(previous, state)) {
                markPage(state.page);
                changed = true;
              }
            }
            if (changed) generation += 1;
          }
        }
      }
    };
  }

  for (const name of MUTATING_METHODS) trackCall(name);
  trackers.set(atlas, tracker);
  return tracker;
}

/**
 * Explicitly mark atlas pixel content as dirty for raw out-of-band edits not performed through
 * the wrapped atlas methods. Pass a specific page to re-hash one page, or omit it to re-hash all
 * pages on the next texture sync.
 * @param {object} atlas
 * @param {object} [page]
 * @returns {boolean}
 */
export function invalidateAtlasContent(atlas, page) {
  const tracker = trackAtlasMutations(atlas);
  if (!tracker) return false;
  tracker.invalidate(page);
  return true;
}

export default trackAtlasMutations;
