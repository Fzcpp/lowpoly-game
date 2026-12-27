import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCanvasBackend,
  createCanvasTexturePresenter,
} from '../../src/air-canvas-host/index.mjs';
import { GL, createFakeHostCanvas, createVirtualCanvasElement } from './helpers.mjs';

// Pixel-simulating mock GL: holds a real RGBA pixel buffer per texture and
// honours UNPACK_FLIP_Y_WEBGL / UNPACK_SKIP_PIXELS / UNPACK_SKIP_ROWS exactly
// like the WebGL2 source-overload semantics the presenter relies on.
function createPixelMockGL() {
  const calls = [];
  const textures = [];
  const boundByUnit = new Map();
  let activeUnit = 0;
  let nextId = 1;
  let failNextSub = null;
  const pixelStore = new Map([
    [GL.UNPACK_ALIGNMENT, 4],
    [GL.UNPACK_SKIP_PIXELS, 0],
    [GL.UNPACK_SKIP_ROWS, 0],
    [GL.UNPACK_FLIP_Y_WEBGL, false],
    [GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
  ]);
  function rec(method, args) { calls.push({ method, args: Array.from(args), activeUnit }); }
  function bound() { return boundByUnit.get(activeUnit) || null; }
  const gl = {
    ...GL,
    drawingBufferWidth: 800,
    drawingBufferHeight: 600,
    calls,
    textures,
    pixelStore,
    get activeUnit() { return activeUnit; },
    callsTo(m) { return calls.filter((c) => c.method === m); },
    resetCalls() { calls.length = 0; },
    injectSubImageFailure(err) { failNextSub = err || new Error('injected'); },
    createTexture() {
      rec('createTexture', arguments);
      const h = { id: nextId++, deleted: false, immutable: false, storage: null, pixels: null, width: 0, height: 0, subUploads: [] };
      nextId += 1;
      textures.push(h);
      return h;
    },
    deleteTexture(h) { rec('deleteTexture', arguments); if (h) h.deleted = true; },
    activeTexture(u) {
      rec('activeTexture', arguments);
      activeUnit = u - GL.TEXTURE0;
    },
    bindTexture(t, h) {
      rec('bindTexture', arguments);
      boundByUnit.set(activeUnit, h || null);
    },
    getParameter(p) {
      rec('getParameter', arguments);
      switch (p) {
        case GL.ACTIVE_TEXTURE: return GL.TEXTURE0 + activeUnit;
        case GL.TEXTURE_BINDING_2D: return bound();
        case GL.UNPACK_ALIGNMENT:
        case GL.UNPACK_SKIP_PIXELS:
        case GL.UNPACK_SKIP_ROWS:
        case GL.UNPACK_FLIP_Y_WEBGL:
        case GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL:
          return pixelStore.get(p);
        case GL.MAX_TEXTURE_SIZE: return 4096;
        case GL.VIEWPORT: return Int32Array.from([0, 0, 800, 600]);
        default: return null;
      }
    },
    pixelStorei(p, v) {
      rec('pixelStorei', arguments);
      pixelStore.set(p, v);
    },
    texParameteri() { rec('texParameteri', arguments); },
    texStorage2D(t, levels, internal, w, h) {
      rec('texStorage2D', arguments);
      const b = bound();
      assert.ok(b, 'bound texture for texStorage2D');
      b.immutable = true;
      b.storage = { levels, internal, w, h };
      b.width = w;
      b.height = h;
      b.pixels = new Uint8ClampedArray(w * h * 4);
    },
    texSubImage2D(target, level, ...rest) {
      rec('texSubImage2D', [target, level, ...rest]);
      if (failNextSub) { const e = failNextSub; failNextSub = null; throw e; }
      const b = bound();
      assert.ok(b && b.immutable, 'texSubImage2D needs immutable bound texture');
      const xoff = rest[0];
      const yoff = rest[1];
      // 7-arg: (x, y, format, type, source); 9-arg: (x, y, w, h, format, type, source).
      const format = rest.length === 7 ? rest[4] : rest[2];
      const type = rest.length === 7 ? rest[5] : rest[3];
      const source = rest.length === 7 ? rest[6] : rest[4];
      assert.equal(type, GL.UNSIGNED_BYTE);
      const skipX = pixelStore.get(GL.UNPACK_SKIP_PIXELS) || 0;
      const skipY = pixelStore.get(GL.UNPACK_SKIP_ROWS) || 0;
      const flipY = pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL) === true;
      const premul = pixelStore.get(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL) === true;
      const srcData = source && source.__pixels;
      assert.ok(srcData, 'pixel source carries __pixels');
      const sw = source.width;
      const sh = source.height;
      // The 9-arg overload carries an explicit window; the 7-arg overload
      // reads the whole source after the skip origin, so its window is
      // (sw - skipX) x (sh - skipY) and must fit the destination offset.
      // The presenter only ever uses the 9-arg form for sub-rects (below).
      let dw;
      let dh;
      if (rest.length === 7) {
        dw = rest[2];
        dh = rest[3];
      } else {
        dw = sw - skipX;
        dh = sh - skipY;
      }
      assert.ok(dw > 0 && dh > 0, 'skip leaves a positive window');
      assert.ok(xoff + dw <= b.width && yoff + dh <= b.height, 'destination fits storage');
      for (let row = 0; row < dh; row += 1) {
        const srcRow = flipY ? (sh - 1 - (skipY + row)) : (skipY + row);
        for (let col = 0; col < dw; col += 1) {
          const srcCol = skipX + col;
          const si = (srcRow * sw + srcCol) * 4;
          const di = ((yoff + row) * b.width + (xoff + col)) * 4;
          let r = srcData[si];
          let g = srcData[si + 1];
          let bl = srcData[si + 2];
          const a = srcData[si + 3];
          if (premul) {
            r = Math.round((r * a) / 255);
            g = Math.round((g * a) / 255);
            bl = Math.round((bl * a) / 255);
          }
          b.pixels[di] = r;
          b.pixels[di + 1] = g;
          b.pixels[di + 2] = bl;
          b.pixels[di + 3] = a;
        }
      }
      b.subUploads.push({ x: xoff, y: yoff, skipX, skipY, flipY, width: dw, height: dh, source });
    },
    viewport() { rec('viewport', arguments); },
    drawArrays() { rec('drawArrays', arguments); },
    useProgram() { rec('useProgram', arguments); },
    createProgram() { rec('createProgram', arguments); return { id: nextId++ }; },
    createShader() { rec('createShader', arguments); return { id: nextId++ }; },
    shaderSource() { rec('shaderSource', arguments); },
    compileShader() { rec('compileShader', arguments); },
    getShaderParameter() { rec('getShaderParameter', arguments); return true; },
    getShaderInfoLog() { rec('getShaderInfoLog', arguments); return ''; },
    attachShader() { rec('attachShader', arguments); },
    linkProgram() { rec('linkProgram', arguments); },
    getProgramParameter() { rec('getProgramParameter', arguments); return true; },
    getProgramInfoLog() { rec('getProgramInfoLog', arguments); return ''; },
    detachShader() { rec('detachShader', arguments); },
    deleteShader() { rec('deleteShader', arguments); },
    createBuffer() { rec('createBuffer', arguments); return { id: nextId++ }; },
    bindBuffer() { rec('bindBuffer', arguments); },
    bufferData() { rec('bufferData', arguments); },
    enableVertexAttribArray() { rec('enableVertexAttribArray', arguments); },
    vertexAttribPointer() { rec('vertexAttribPointer', arguments); },
    createVertexArray() { rec('createVertexArray', arguments); return { id: nextId++ }; },
    bindVertexArray() { rec('bindVertexArray', arguments); },
    getUniformLocation(p, n) { rec('getUniformLocation', arguments); return { name: n }; },
    uniform1i() { rec('uniform1i', arguments); },
    uniform1f() { rec('uniform1f', arguments); },
    uniform4f() { rec('uniform4f', arguments); },
    enable() { rec('enable', arguments); },
    disable() { rec('disable', arguments); },
    blendFunc() { rec('blendFunc', arguments); },
    blendFuncSeparate() { rec('blendFuncSeparate', arguments); },
    blendEquation() { rec('blendEquation', arguments); },
  };
  return gl;
}

// Pixel-backed fake host canvas + 2D context that really paints fillRect.
function createPixelHostCanvas(w, h) {
  const pixels = new Uint8ClampedArray(w * h * 4);
  const canvas = {
    tagName: 'CANVAS',
    __isFakeHostCanvas: true,
    __pixels: pixels,
    width: w,
    height: h,
    _ctx: null,
    getContext(kind) {
      if (kind !== '2d') return null;
      if (!this._ctx) this._ctx = createPixel2DContext(this);
      return this._ctx;
    },
    toDataURL() { return 'data:,'; },
  };
  return canvas;
}

function createPixel2DContext(canvas) {
  const ctx = {
    canvas,
    fillStyle: '#000000',
    strokeStyle: '#000000',
    font: '10px sans-serif',
    lineWidth: 1,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    shadowBlur: 0,
    shadowColor: 'rgba(0, 0, 0, 0)',
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    filter: 'none',
    textAlign: 'start',
  };
  const parseColor = (c) => {
    if (typeof c !== 'string') return [0, 0, 0, 255];
    const m = /^#([0-9a-f]{6})$/i.exec(c.trim());
    if (m) {
      const n = parseInt(m[1], 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 255];
    }
    const m3 = /^#([0-9a-f]{3})$/i.exec(c.trim());
    if (m3) {
      const s = m3[1];
      return [parseInt(s[0] + s[0], 16), parseInt(s[1] + s[1], 16), parseInt(s[2] + s[2], 16), 255];
    }
    return [0, 0, 0, 255];
  };
  const paint = (x, y, w2, h2, erase) => {
    const [r, g, b, a] = erase ? [0, 0, 0, 0] : parseColor(ctx.fillStyle);
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(canvas.width, Math.ceil(x + w2));
    const y1 = Math.min(canvas.height, Math.ceil(y + h2));
    for (let yy = y0; yy < y1; yy += 1) {
      for (let xx = x0; xx < x1; xx += 1) {
        const i = (yy * canvas.width + xx) * 4;
        canvas.__pixels[i] = r;
        canvas.__pixels[i + 1] = g;
        canvas.__pixels[i + 2] = b;
        canvas.__pixels[i + 3] = a;
      }
    }
  };
  ctx.fillRect = (x, y, w2, h2) => paint(x, y, w2, h2, false);
  ctx.clearRect = (x, y, w2, h2) => paint(x, y, w2, h2, true);
  ctx.strokeRect = (x, y, w2, h2) => {
    const lw = ctx.lineWidth || 1;
    paint(x, y, w2, lw, false);
    paint(x, y + h2 - lw, w2, lw, false);
    paint(x, y, lw, h2, false);
    paint(x + w2 - lw, y, lw, h2, false);
  };
  ctx.drawImage = (src, dx, dy) => {
    const dw = src.width;
    const dh = src.height;
    for (let yy = 0; yy < dh; yy += 1) {
      for (let xx = 0; xx < dw; xx += 1) {
        const tx = dx + xx;
        const ty = dy + yy;
        if (tx < 0 || ty < 0 || tx >= canvas.width || ty >= canvas.height) continue;
        const si = (yy * dw + xx) * 4;
        const di = (ty * canvas.width + tx) * 4;
        canvas.__pixels[di] = src.__pixels[si];
        canvas.__pixels[di + 1] = src.__pixels[si + 1];
        canvas.__pixels[di + 2] = src.__pixels[si + 2];
        canvas.__pixels[di + 3] = src.__pixels[si + 3];
      }
    }
  };
  ctx.putImageData = (img, dx, dy) => {
    for (let yy = 0; yy < img.height; yy += 1) {
      for (let xx = 0; xx < img.width; xx += 1) {
        const tx = dx + xx;
        const ty = dy + yy;
        if (tx < 0 || ty < 0 || tx >= canvas.width || ty >= canvas.height) continue;
        const si = (yy * img.width + xx) * 4;
        const di = (ty * canvas.width + tx) * 4;
        canvas.__pixels[di] = img.data[si];
        canvas.__pixels[di + 1] = img.data[si + 1];
        canvas.__pixels[di + 2] = img.data[si + 2];
        canvas.__pixels[di + 3] = img.data[si + 3];
      }
    }
  };
  ctx.fillText = () => {};
  ctx.strokeText = () => {};
  ctx.measureText = (t) => ({ width: String(t).length * 6 });
  ctx.fill = () => {};
  ctx.stroke = () => {};
  ctx.beginPath = () => {};
  ctx.moveTo = () => {};
  ctx.lineTo = () => {};
  ctx.closePath = () => {};
  ctx.rect = () => {};
  ctx.arc = () => {};
  ctx.save = () => {};
  ctx.restore = () => {};
  ctx.translate = () => {};
  ctx.rotate = () => {};
  ctx.scale = () => {};
  ctx.setTransform = () => {};
  ctx.getTransform = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  ctx.createLinearGradient = () => ({ addColorStop() {} });
  ctx.createRadialGradient = () => ({ addColorStop() {} });
  ctx.createPattern = () => ({});
  ctx.getImageData = (x, y, w2, h2) => ({ data: new Uint8ClampedArray(w2 * h2 * 4), width: w2, height: h2 });
  ctx.createImageData = (w2, h2) => ({ data: new Uint8ClampedArray(w2 * h2 * 4), width: w2, height: h2 });
  return ctx;
}

function setupPixel(w = 100, h = 80, presenterOpts = {}) {
  const gl = createPixelMockGL();
  const hosts = [];
  const backend = createCanvasBackend({
    createHostCanvas: (width, height) => {
      const c = createPixelHostCanvas(width, height);
      hosts.push(c);
      return c;
    },
  });
  const el = createVirtualCanvasElement({ width: w, height: h });
  const ctx = backend.getContext(el, '2d');
  const host = hosts[0];
  ctx.fillStyle = '#101010';
  ctx.fillRect(0, 0, w, h);
  const presenter = createCanvasTexturePresenter({ gl, backend, ...presenterOpts });
  presenter.upload(el, { backend });
  const tex = gl.textures.find((t) => !t.deleted);
  return { gl, backend, el, ctx, host, presenter, tex };
}

function subCalls(gl) {
  return gl.callsTo('texSubImage2D');
}

function referencePixels(host) {
  // What a full upload would produce (flipY:false ordering), sized to the
  // host's CURRENT dimensions — after a resize the backing buffer is
  // reallocated by the fake factory path only when the backend mints a new
  // canvas; an adopted/synced canvas keeps its old buffer length, so pad or
  // trim to width*height*4 (the presenter storage follows canvas dims).
  const out = new Uint8ClampedArray(host.width * host.height * 4);
  out.set(host.__pixels.subarray(0, out.length));
  return out;
}

test('M943 small fillRect issues texSubImage2D with exact sub-rect args and pixel-equal texture', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(100, 80);
  assert.equal(backend.peekDirtyRect(el), null, 'clean after first full upload');
  const subsBefore = subCalls(gl).length;
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(10, 20, 30, 40);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 10, y: 20, width: 30, height: 40 });
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.deepEqual(res.dirtyRect, { x: 10, y: 20, width: 30, height: 40 });
  assert.equal(res.bytesUploaded, 30 * 40 * 4);
  const subs = subCalls(gl);
  assert.equal(subs.length, subsBefore + 1);
  const last = subs.at(-1);
  assert.equal(last.args.length, 9);
  assert.deepEqual(last.args.slice(0, 8), [GL.TEXTURE_2D, 0, 10, 20, 30, 40, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.equal(last.args[8], backend.getHostCanvas(el));
  const rec = tex.subUploads.at(-1);
  assert.equal(rec.x, 10);
  assert.equal(rec.y, 20);
  assert.equal(rec.skipX, 10);
  assert.equal(rec.skipY, 20);
  assert.equal(rec.width, 30);
  assert.equal(rec.height, 40);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(backend.getHostCanvas(el)), 'texture pixels equal full upload');
  assert.equal(backend.peekDirtyRect(el), null, 'dirty resets after successful upload');
  assert.equal(presenter.getStats().subRectUploads, 1);
});

test('M943 multiple rects coalesce into one bounding box upload with pixel equality', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(120, 90);
  ctx.fillStyle = '#00ff00';
  ctx.fillRect(5, 5, 10, 10);
  ctx.fillStyle = '#0000ff';
  ctx.fillRect(50, 30, 20, 15);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 5, y: 5, width: 65, height: 40 });
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.deepEqual(res.dirtyRect, { x: 5, y: 5, width: 65, height: 40 });
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(backend.getHostCanvas(el)));
});

test('M943 off-canvas rects clip to the canvas with pixel equality', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(60, 50);
  ctx.fillStyle = '#ff00ff';
  ctx.fillRect(-10, -5, 30, 20);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 0, y: 0, width: 20, height: 15 });
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(backend.getHostCanvas(el)));
  ctx.fillStyle = '#00ffff';
  ctx.fillRect(200, 200, 10, 10);
  assert.equal(backend.peekDirtyRect(el), null, 'fully off-canvas op dirties nothing');
  const subsBefore = subCalls(gl).length;
  const res2 = presenter.upload(el, { backend });
  assert.equal(res2.uploaded, false);
  assert.equal(subCalls(gl).length, subsBefore, 'no GL upload for an empty dirty box');
});

test('M943 resize always reallocates and uploads full with pixel equality', () => {
  const { gl, backend, el, ctx, presenter } = setupPixel(80, 60);
  const storagesBefore = gl.callsTo('texStorage2D').length;
  el.setAttribute('width', '40');
  el.setAttribute('height', '30');
  backend.getContext(el, '2d');
  ctx.fillStyle = '#123456';
  ctx.fillRect(2, 2, 5, 5);
  assert.equal(backend.peekDirtyRect(el), 'full', 'resize faults full');
  const res = presenter.upload(el, { backend, frameId: 99 });
  assert.equal(res.uploaded, true);
  assert.equal(res.reason, 'resized');
  assert.equal(gl.callsTo('texStorage2D').length, storagesBefore + 1);
  const host = backend.getHostCanvas(el);
  assert.equal(host.width, 40);
  const tex = gl.textures.filter((t) => !t.deleted).at(-1);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(host));
});

test('M943 full-canvas clear and >50% coalescing fall back to a full upload', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(100, 100);
  ctx.clearRect(0, 0, 100, 100);
  assert.equal(backend.peekDirtyRect(el), 'full');
  const subsBefore = subCalls(gl).length;
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.equal(res.dirtyRect, undefined, 'full upload carries no dirtyRect');
  const last = subCalls(gl).at(-1);
  assert.deepEqual(last.args.slice(0, 6), [GL.TEXTURE_2D, 0, 0, 0, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.equal(subCalls(gl).length, subsBefore + 1);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(backend.getHostCanvas(el)));

  // Two small rects whose union exceeds half the canvas coarsen to full.
  ctx.fillStyle = '#abcdef';
  ctx.fillRect(0, 0, 60, 60);
  ctx.fillRect(60, 60, 40, 40);
  assert.equal(backend.peekDirtyRect(el), 'full');
  presenter.upload(el, { backend });
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(backend.getHostCanvas(el)));
});

test('M943 flipY:true sub-rect mirrors destination y and stays pixel-equal', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(100, 80, { flipY: true });
  ctx.fillStyle = '#ff8800';
  ctx.fillRect(10, 20, 30, 40);
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.deepEqual(res.dirtyRect, { x: 10, y: 20, width: 30, height: 40 });
  const last = subCalls(gl).at(-1);
  // Driver FLIP_Y flips the source first: dest y = H - y - h = 80 - 20 - 40 = 20;
  // the 9-arg form carries rect.width/rect.height explicitly.
  assert.equal(last.args.length, 9);
  assert.deepEqual(last.args.slice(0, 8), [GL.TEXTURE_2D, 0, 10, 20, 30, 40, GL.RGBA, GL.UNSIGNED_BYTE]);
  const rec = tex.subUploads.at(-1);
  assert.equal(rec.flipY, true);
  assert.equal(rec.skipX, 10);
  assert.equal(rec.skipY, 20);
  // Expected texture under flipY: host row r lands at texture row H-1-r.
  const host = backend.getHostCanvas(el);
  const expected = new Uint8ClampedArray(host.width * host.height * 4);
  for (let y = 0; y < host.height; y += 1) {
    for (let x = 0; x < host.width; x += 1) {
      const si = (y * host.width + x) * 4;
      const di = ((host.height - 1 - y) * host.width + x) * 4;
      expected[di] = host.__pixels[si];
      expected[di + 1] = host.__pixels[si + 1];
      expected[di + 2] = host.__pixels[si + 2];
      expected[di + 3] = host.__pixels[si + 3];
    }
  }
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), expected, 'flipped texture equals flipped full upload');
});

test('M943 zero-area ops are no-ops and failed uploads keep the dirty box', () => {
  const { gl, backend, el, ctx, presenter, tex } = setupPixel(50, 50);
  const v0 = backend.getDirtyVersion(el);
  ctx.fillRect(5, 5, 0, 10);
  ctx.fillRect(5, 5, 10, 0);
  ctx.fillRect(Number.NaN, 0, 10, 10);
  assert.equal(backend.peekDirtyRect(el), null);
  assert.ok(backend.getDirtyVersion(el) > v0, 'version still advances for painting calls');
  ctx.fillStyle = '#010203';
  ctx.fillRect(3, 4, 6, 7);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 3, y: 4, width: 6, height: 7 });
  gl.injectSubImageFailure(new Error('boom'));
  assert.throws(() => presenter.upload(el, { backend }), (e) => e.code === 'ERR_AIR_CANVAS_UPLOAD_FAILED');
  assert.deepEqual(backend.peekDirtyRect(el), { x: 3, y: 4, width: 6, height: 7 }, 'dirty box survives a failed upload');
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.equal(backend.peekDirtyRect(el), null);
  assert.deepEqual(Uint8ClampedArray.from(tex.pixels), referencePixels(backend.getHostCanvas(el)));
});

test('M943 dirtySubRect:false disables the optimization and always uploads full', () => {
  const { gl, backend, el, ctx, presenter } = setupPixel(100, 80, { dirtySubRect: false });
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(10, 20, 30, 40);
  const res = presenter.upload(el, { backend });
  assert.equal(res.uploaded, true);
  assert.equal(res.dirtyRect, undefined);
  const last = subCalls(gl).at(-1);
  assert.deepEqual(last.args.slice(0, 6), [GL.TEXTURE_2D, 0, 0, 0, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.equal(presenter.getStats().subRectUploads, 0);
});

test('M943 backend dirty API: aliases, consume/reset shapes, and hostile inputs never throw', () => {
  const gl = createPixelMockGL();
  const backend = createCanvasBackend({
    createHostCanvas: (w, h) => createPixelHostCanvas(w, h),
  });
  const el = createVirtualCanvasElement({ width: 40, height: 40 });
  const ctx = backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  // Initial state is full until a successful consume.
  assert.equal(backend.peekDirtyRect(el), 'full');
  ctx.fillStyle = '#111111';
  ctx.fillRect(1, 1, 4, 4);
  assert.equal(backend.resetDirtyRects(el), true);
  assert.equal(backend.peekDirtyRect(el), null);
  assert.equal(backend.consumeDirtyRects(el), null);
  ctx.fillRect(2, 2, 5, 5);
  assert.deepEqual(backend.consumeDirtyRects(el), { x: 2, y: 2, width: 5, height: 5 });
  assert.equal(backend.peekDirtyRect(el), null, 'consume resets by default');
  ctx.fillRect(3, 3, 2, 2);
  assert.deepEqual(backend.consumeDirtyRects(el, { reset: false }), { x: 3, y: 3, width: 2, height: 2 });
  assert.deepEqual(backend.peekDirtyRect(el), { x: 3, y: 3, width: 2, height: 2 }, 'reset:false keeps the box');
  // Host-canvas alias resolves to the same record.
  assert.deepEqual(backend.peekDirtyRect(host), { x: 3, y: 3, width: 2, height: 2 });
  assert.equal(backend.resetDirtyRects({ canvasEl: host }), true);
  // Hostile inputs never throw and never produce NaN dimensions.
  assert.equal(backend.peekDirtyRect(null), null);
  assert.equal(backend.peekDirtyRect(42), null);
  assert.equal(backend.consumeDirtyRects(Symbol('x')), null);
  assert.throws(() => ctx.fillRect(Symbol('bad'), 0, 5, 5), 'hostile Symbol arg reaches the host and throws there (pre-existing wrapper semantics)');
  const afterHostile = backend.peekDirtyRect(el);
  assert.ok(afterHostile === 'full' || afterHostile === null);
  if (afterHostile && afterHostile !== 'full') {
    assert.ok(Number.isFinite(afterHostile.width) && afterHostile.width > 0);
  }
  // Disposed peeks never throw.
  backend.dispose();
  assert.equal(backend.peekDirtyRect(el), null);
  assert.equal(backend.consumeDirtyRects(el), 'full');
});

test('M943 drawImage and putImageData dest rects track; unbounded draws fault full', () => {
  const backend = createCanvasBackend({
    createHostCanvas: (w, h) => createPixelHostCanvas(w, h),
  });
  const el = createVirtualCanvasElement({ width: 80, height: 60 });
  const ctx = backend.getContext(el, '2d');
  const src = createPixelHostCanvas(10, 8);
  backend.resetDirtyRects(el);
  ctx.drawImage(src, 12, 9);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 12, y: 9, width: 10, height: 8 });
  backend.resetDirtyRects(el);
  ctx.drawImage(src, 0, 0, 10, 8, 20, 15, 5, 4);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 20, y: 15, width: 5, height: 4 });
  backend.resetDirtyRects(el);
  ctx.putImageData({ data: new Uint8ClampedArray(3 * 2 * 4), width: 3, height: 2 }, 7, 6);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 7, y: 6, width: 3, height: 2 });
  backend.resetDirtyRects(el);
  ctx.drawImage(src);
  assert.equal(backend.peekDirtyRect(el), 'full', 'unbounded drawImage faults full');
});

test('M943 raw host canvas without a backend still full-uploads (no behavior change)', () => {
  const gl = createPixelMockGL();
  const host = createPixelHostCanvas(30, 20);
  const presenter = createCanvasTexturePresenter({ gl });
  const r1 = presenter.upload(host, { frameId: 1 });
  assert.equal(r1.uploaded, true);
  assert.equal(r1.dirtyRect, undefined);
  const r2 = presenter.upload(host, { frameId: 2 });
  assert.equal(r2.uploaded, true);
  const last = subCalls(gl).at(-1);
  assert.deepEqual(last.args.slice(0, 6), [GL.TEXTURE_2D, 0, 0, 0, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.equal(presenter.getStats().subRectUploads, 0);
});

test('M943 getStats exposes subRectUploads on presenter and backend stats stay stable', () => {
  const { presenter, backend, el } = setupPixel(20, 20);
  const pStats = presenter.getStats();
  assert.equal(typeof pStats.subRectUploads, 'number');
  const bStats = backend.getStats();
  assert.equal(bStats.trackedElements, 1);
  assert.equal(bStats.disposed, false);
});
