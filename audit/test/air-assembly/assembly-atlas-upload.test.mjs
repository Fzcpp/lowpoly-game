import test from 'node:test';
import assert from 'node:assert/strict';

import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { createAssemblyTexturePipeline } from '../../src/air-assembly/texture-pipeline.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  replayGpuTextures,
  readGpuR8Region,
  readCpuR8Region,
  countNonZeroBytes,
  countRegionMismatches,
  decodeNewInstances,
} from './helpers.mjs';

const WASM = readFontShaperWasm();

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

function makeAtlasGlyph(key, codePoint, width, height, fill) {
  const data = new Uint8Array(width * height).fill(fill);
  return {
    key,
    codePoint,
    width,
    height,
    data,
    bearingX: 0,
    baselineY: height,
    advancePx: width,
  };
}

function pageGpuRecord(gl, handle, pageIndex) {
  const glTexture = handle.textureManager.getTexture(pageIndex);
  assert.ok(glTexture, `GL texture handle for page ${pageIndex}`);
  const textures = replayGpuTextures(gl);
  const record = textures.get(glTexture);
  assert.ok(record, 'simulated GPU memory for glyph page texture');
  return record;
}

function assertGpuMatchesCpuPage(gl, handle, pageIndex = 0) {
  const page = handle.atlas.getPages()[pageIndex];
  assert.ok(page, `atlas page ${pageIndex} exists`);
  const record = pageGpuRecord(gl, handle, pageIndex);
  assert.equal(record.width, page.width);
  assert.equal(record.height, page.height);
  assert.equal(record.memory.length, page.data.length, 'GPU texture memory matches r8 page byte size');
  assert.equal(countRegionMismatches(record.memory, page.data), 0, 'GPU page bytes equal CPU atlas page bytes');
  return { page, record };
}

test('adding a glyph to an existing atlas page re-uploads the page texture and syncs GPU pixels (A -> AB)', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div id="label" style="font-size: 20px; color: #ffffff; width: 200px; height: 40px">A</div>',
  });
  try {
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, true);
    assert.equal(first.drawnGlyphs, 1);
    const infoA = handle.atlas.getGlyph(65);
    assert.ok(infoA, 'glyph A recorded in atlas');
    const firstState = assertGpuMatchesCpuPage(gl, handle, 0);
    const uploadsAfterFirst = firstState.record.uploads;
    assert.equal(uploadsAfterFirst, 1, 'initial page creation uploads once');
    assert.ok(handle.getStats().textures.totalGlyphUploads === 1);
    const coverageA = countNonZeroBytes(readCpuR8Region(firstState.page.data, firstState.page.width, infoA.x, infoA.y, infoA.width, infoA.height));
    assert.ok(coverageA > 0, 'glyph A has non-zero coverage bytes');

    handle.doc.getElementById('label').textContent = 'AB';
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true);
    assert.equal(second.drawnGlyphs, 2);
    assert.equal(handle.atlas.getGlyph(65).pageIndex, 0);
    const infoB = handle.atlas.getGlyph(66);
    assert.ok(infoB, 'glyph B recorded in atlas');
    assert.equal(infoB.pageIndex, 0, 'glyph B landed on existing page 0');
    const secondState = assertGpuMatchesCpuPage(gl, handle, 0);
    assert.ok(secondState.record.uploads > uploadsAfterFirst, 'texSubImage2D re-upload fired for new glyph on existing page');
    assert.ok(handle.getStats().textures.totalGlyphUploads >= 2);
    const gpuB = readGpuR8Region(secondState.record, infoB.x, infoB.y, infoB.width, infoB.height);
    const cpuB = readCpuR8Region(secondState.page.data, secondState.page.width, infoB.x, infoB.y, infoB.width, infoB.height);
    assert.ok(countNonZeroBytes(gpuB) > 0, 'glyph B GPU rect contains coverage');
    assert.deepEqual(Array.from(gpuB), Array.from(cpuB), 'glyph B GPU rect matches CPU atlas page');
    const gpuA = readGpuR8Region(secondState.record, infoA.x, infoA.y, infoA.width, infoA.height);
    assert.ok(countNonZeroBytes(gpuA) > 0, 'glyph A GPU rect still intact');

    const uploadsBeforeClean = secondState.record.uploads;
    const third = handle.renderFrame(30);
    assert.equal(third.rendered, false);
    assert.equal(third.reason, 'clean');
    assert.equal(pageGpuRecord(gl, handle, 0).uploads, uploadsBeforeClean, 'clean frame does not re-upload');
    const directSync = handle.textureManager.sync();
    assert.equal(directSync.textureUploads, 0, 'unchanged atlas page is not re-uploaded by sync');
  } finally {
    closeHandle(handle);
  }
});

test('atlas.clear() followed by different text repacks page 0 and re-uploads GPU pixels', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div id="label" style="font-size: 20px; color: #ffffff; width: 200px; height: 40px">A</div>',
  });
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    const oldPage = handle.atlas.getPages()[0];
    const uploadsBeforeClear = pageGpuRecord(gl, handle, 0).uploads;
    handle.atlas.clear();
    assert.equal(handle.atlas.getStats().pageCount, 0);
    handle.doc.getElementById('label').textContent = 'V';
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true);
    assert.equal(second.drawnGlyphs, 1);
    const newPage = handle.atlas.getPages()[0];
    assert.ok(newPage);
    assert.notEqual(newPage, oldPage, 'clear() repack allocates a new page object');
    const infoV = handle.atlas.getGlyph(86);
    assert.ok(infoV, 'glyph V recorded after clear');
    const state = assertGpuMatchesCpuPage(gl, handle, 0);
    assert.ok(state.record.uploads > uploadsBeforeClear, 'cleared and repacked page re-uploaded to GPU');
    const gpuV = readGpuR8Region(state.record, infoV.x, infoV.y, infoV.width, infoV.height);
    assert.ok(countNonZeroBytes(gpuV) > 0, 'glyph V GPU rect contains coverage after clear repack');
    assert.deepEqual(
      Array.from(gpuV),
      Array.from(readCpuR8Region(state.page.data, state.page.width, infoV.x, infoV.y, infoV.width, infoV.height)),
    );
    handle.atlas.clear();
    handle.doc.getElementById('label').textContent = 'A';
    const third = handle.renderFrame(30);
    assert.equal(third.rendered, true);
    assertGpuMatchesCpuPage(gl, handle, 0);
  } finally {
    closeHandle(handle);
  }
});

test('evict-lru page eviction refilling the same page buffer triggers a full texture re-upload', () => {
  const gl = createMockGL2({});
  const atlas = createGlyphAtlas({
    maxWidth: 64,
    maxHeight: 64,
    padding: 2,
    maxPages: 1,
    overflowPolicy: 'evict-lru',
  });
  const pipeline = createAssemblyTexturePipeline({ gl, atlas });
  try {
    for (let i = 1; i <= 4; i += 1) {
      const added = atlas.addGlyph(makeAtlasGlyph(`g${i}`, 64 + i, 24, 24, i * 10));
      assert.ok(added, `glyph g${i} added`);
      const synced = pipeline.sync();
      assert.equal(synced.textureUploads, 1, `upload for g${i}`);
    }
    const page = atlas.getPages()[0];
    const handle = pipeline.getTexture(0);
    let textures = replayGpuTextures(gl);
    let record = textures.get(handle);
    assert.equal(record.uploads, 4);
    assert.equal(countRegionMismatches(record.memory, page.data), 0);
    assert.ok(record.memory.includes(10) && record.memory.includes(40), 'all four glyph fills present on GPU');
    assert.equal(pipeline.sync().textureUploads, 0, 'unchanged page sync performs no upload');

    const pageRefBefore = page;
    const dataRefBefore = page.data;
    const evicting = atlas.addGlyph(makeAtlasGlyph('g5', 69, 24, 24, 99));
    assert.ok(evicting, 'g5 placed by evicting the single page');
    assert.equal(atlas.hasGlyph('g1'), false, 'old page glyphs invalidated by eviction');
    assert.equal(atlas.getPages()[0], pageRefBefore, 'page object reused by eviction');
    assert.equal(atlas.getPages()[0].data, dataRefBefore, 'page pixel buffer reused by eviction');
    assert.equal(atlas.hasGlyph('g5'), true);

    const synced = pipeline.sync();
    assert.equal(synced.textureUploads, 1, 'eviction refill triggers re-upload');
    textures = replayGpuTextures(gl);
    record = textures.get(handle);
    assert.equal(record.uploads, 5);
    assert.equal(countRegionMismatches(record.memory, page.data), 0, 'GPU matches repacked page buffer');
    assert.equal(countNonZeroBytes(record.memory), 24 * 24, 'only g5 coverage remains on GPU');
    assert.equal(record.memory.includes(10), false, 'evicted glyph fill removed from GPU');
    assert.equal(record.memory.includes(40), false, 'evicted glyph fill removed from GPU');
    assert.ok(record.memory.includes(99), 'new glyph fill present on GPU');
    assert.equal(pipeline.sync().textureUploads, 0, 'second unchanged sync performs no upload');
  } finally {
    pipeline.dispose();
  }
});

test('in-place pixel overwrite with unchanged glyph count is detected by the content hash', () => {
  const gl = createMockGL2({});
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 1 });
  const pipeline = createAssemblyTexturePipeline({ gl, atlas });
  try {
    assert.ok(atlas.addGlyph(makeAtlasGlyph('only', 65, 20, 20, 5)));
    assert.equal(pipeline.sync().textureUploads, 1);
    const page = atlas.getPages()[0];
    assert.equal(pipeline.sync().textureUploads, 0);
    // Same page object, same glyphCount, same shelf; only pixel bytes change in place.
    page.data.fill(200);
    const directUpload = pipeline.sync();
    assert.equal(directUpload.textureUploads, 1, 'content change without structural change re-uploads');
    const record = replayGpuTextures(gl).get(pipeline.getTexture(0));
    assert.equal(countRegionMismatches(record.memory, page.data), 0);
    assert.equal(countNonZeroBytes(record.memory), page.width * page.height);
    assert.equal(pipeline.sync().textureUploads, 0);
  } finally {
    pipeline.dispose();
  }
});

test('assembly glyph texture upload is observable in GL calls after text mutation', () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div id="t" style="font-size: 20px; color: #fff; width: 200px; height: 40px">A</div>',
  });
  try {
    handle.renderFrame(10);
    const subImageCallsBefore = gl.callsOf('texSubImage2D').length;
    handle.doc.getElementById('t').textContent = 'AB';
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true);
    const subImageCallsAfter = gl.callsOf('texSubImage2D').length;
    assert.ok(subImageCallsAfter > subImageCallsBefore, 'GL texSubImage2D issued for updated glyph page');
    const instances = decodeNewInstances(gl);
    const glyphInstances = instances.filter((i) => i.params[0] === RENDER_KIND.GLYPH);
    assert.ok(glyphInstances.length >= 2, 'both glyph quads submitted');
    for (const glyph of glyphInstances) {
      assert.ok(glyph.uv[2] > glyph.uv[0] && glyph.uv[3] > glyph.uv[1], 'glyph quad carries positive atlas UV rect');
    }
  } finally {
    closeHandle(handle);
  }
});
