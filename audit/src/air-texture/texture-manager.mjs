// WebGL2 immutable texture manager with upload accounting, bind dedup and refcounts.
// Pure JS, host-agnostic: receives WebGL2 context via options.gl and uses no host globals.

const FALLBACK_GL = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  NEAREST: 0x2600,
  LINEAR: 0x2601,
  CLAMP_TO_EDGE: 0x812f,
  REPEAT: 0x2900,
  UNPACK_ALIGNMENT: 0x0cf5,
  TEXTURE0: 0x84c0,
  RGBA: 0x1908,
  RGBA8: 0x8058,
  R8: 0x8229,
  RED: 0x1903,
  RGBA32F: 0x8814,
  UNSIGNED_BYTE: 0x1401,
  FLOAT: 0x1406,
});

const FORMAT_SPECS = Object.freeze({
  rgba8: Object.freeze({ bytesPerPixel: 4, internalName: 'RGBA8', formatName: 'RGBA', typeName: 'UNSIGNED_BYTE' }),
  r8: Object.freeze({ bytesPerPixel: 1, internalName: 'R8', formatName: 'RED', typeName: 'UNSIGNED_BYTE' }),
  rgba32f: Object.freeze({ bytesPerPixel: 16, internalName: 'RGBA32F', formatName: 'RGBA', typeName: 'FLOAT' }),
});

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function requirePositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`createTextureManager: ${label} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

function requireNonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`createTextureManager: ${label} must be a non-negative integer, got ${String(value)}`);
  }
  return value;
}

function unwrapSource(source) {
  if (isObjectLike(source) && source.__raw !== undefined && source.__raw !== null) {
    return source.__raw;
  }
  return source;
}

function asByteView(data, formatName, label) {
  if (data instanceof ArrayBuffer) {
    return formatName === 'rgba32f' ? new Float32Array(data) : new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return data;
  }
  if (Array.isArray(data)) {
    return formatName === 'rgba32f' ? new Float32Array(data) : new Uint8Array(data);
  }
  throw new TypeError(`createTextureManager: ${label} must be an ArrayBuffer or typed array`);
}

export function createTextureManager(options = {}) {
  if (!isObjectLike(options) || !isObjectLike(options.gl)) {
    throw new TypeError('createTextureManager: options.gl must be a WebGL2 context or compatible mock');
  }
  const gl = options.gl;
  for (const method of ['createTexture', 'texStorage2D', 'texSubImage2D', 'texParameteri', 'bindTexture']) {
    if (typeof gl[method] !== 'function') {
      throw new TypeError(`createTextureManager: gl.${method} must be a function`);
    }
  }

  const maxTextureBytes = options.maxTextureBytes === undefined || options.maxTextureBytes === null
    ? Infinity
    : Number(options.maxTextureBytes);
  if (Number.isNaN(maxTextureBytes) || maxTextureBytes < 0) {
    throw new RangeError('createTextureManager: maxTextureBytes must be a non-negative number');
  }

  function constOf(name) {
    return gl[name] !== undefined ? gl[name] : FALLBACK_GL[name];
  }

  const TEXTURE_2D = constOf('TEXTURE_2D');
  const TEXTURE0 = constOf('TEXTURE0');
  const TEXTURE_MIN_FILTER = constOf('TEXTURE_MIN_FILTER');
  const TEXTURE_MAG_FILTER = constOf('TEXTURE_MAG_FILTER');
  const TEXTURE_WRAP_S = constOf('TEXTURE_WRAP_S');
  const TEXTURE_WRAP_T = constOf('TEXTURE_WRAP_T');
  const NEAREST = constOf('NEAREST');
  const LINEAR = constOf('LINEAR');
  const CLAMP_TO_EDGE = constOf('CLAMP_TO_EDGE');
  const REPEAT = constOf('REPEAT');
  const UNPACK_ALIGNMENT = constOf('UNPACK_ALIGNMENT');

  const byId = new Map();
  const byKey = new Map();
  const byHandle = new Map();
  let nextTexId = 1;

  let totalTextureBytes = 0;
  let uploadBytesFrame = 0;
  let uploadsFrame = 0;
  let uploadBytesTotal = 0;
  let uploadsTotal = 0;
  let lastBindChanges = 0;
  let totalBindChanges = 0;
  let suppressedBindsFrame = 0;
  let suppressedBindsTotal = 0;

  let activeUnit = 0;
  const boundHandleByUnit = new Map();
  const boundTexIdByUnit = new Map();
  boundHandleByUnit.set(0, null);
  boundTexIdByUnit.set(0, null);
  let primaryBoundTexId = null;

  function bindHandleOnUnit(texIdOrNull, handle, unit) {
    const targetUnit = unit === undefined ? 0 : unit;
    if (!boundHandleByUnit.has(targetUnit) || !Object.is(boundHandleByUnit.get(targetUnit), handle)) {
      const needSwitch = targetUnit !== activeUnit && typeof gl.activeTexture === 'function';
      if (needSwitch) {
        gl.activeTexture(TEXTURE0 + targetUnit);
      }
      gl.bindTexture(TEXTURE_2D, handle);
      if (needSwitch) {
        gl.activeTexture(TEXTURE0 + activeUnit);
      }
      boundHandleByUnit.set(targetUnit, handle);
      boundTexIdByUnit.set(targetUnit, texIdOrNull);
      if (targetUnit === 0) {
        primaryBoundTexId = texIdOrNull;
      }
      lastBindChanges += 1;
      totalBindChanges += 1;
      return true;
    }
    suppressedBindsFrame += 1;
    suppressedBindsTotal += 1;
    return false;
  }

  function resolveRecord(texIdOrKey) {
    if (texIdOrKey === null || texIdOrKey === undefined) return null;
    if (typeof texIdOrKey === 'number') {
      return byId.get(texIdOrKey) || null;
    }
    if (byKey.has(texIdOrKey)) {
      return byId.get(byKey.get(texIdOrKey)) || null;
    }
    if (isObjectLike(texIdOrKey)) {
      if (texIdOrKey.texId !== undefined && byId.has(texIdOrKey.texId)) {
        return byId.get(texIdOrKey.texId);
      }
      if (byHandle.has(texIdOrKey)) {
        return byId.get(byHandle.get(texIdOrKey));
      }
    }
    return null;
  }

  function requireRecord(texIdOrKey, operation) {
    const rec = resolveRecord(texIdOrKey);
    if (!rec) {
      throw new Error(`createTextureManager.${operation}: unknown texture ${String(texIdOrKey)}`);
    }
    return rec;
  }

  function formatEnumInfo(formatName) {
    const spec = FORMAT_SPECS[formatName];
    return {
      internalFormat: constOf(spec.internalName),
      format: constOf(spec.formatName),
      type: constOf(spec.typeName),
      bytesPerPixel: spec.bytesPerPixel,
    };
  }

  function destroyRecord(rec) {
    if (!byId.has(rec.texId)) return false;
    byId.delete(rec.texId);
    byHandle.delete(rec.handle);
    if (rec.key !== undefined && rec.key !== null && byKey.get(rec.key) === rec.texId) {
      byKey.delete(rec.key);
    }
    if (typeof gl.deleteTexture === 'function') {
      gl.deleteTexture(rec.handle);
    }
    totalTextureBytes -= rec.byteLength;
    for (const [unit, handle] of boundHandleByUnit) {
      if (Object.is(handle, rec.handle)) {
        boundHandleByUnit.set(unit, null);
        boundTexIdByUnit.set(unit, null);
      }
    }
    if (primaryBoundTexId === rec.texId) {
      primaryBoundTexId = null;
    }
    return true;
  }

  const api = {
    createTexture(createOptions = {}) {
      if (!isObjectLike(createOptions)) {
        throw new TypeError('createTexture: options must be an object');
      }
      const key = createOptions.key !== undefined && createOptions.key !== null ? createOptions.key : undefined;
      if (key !== undefined && byKey.has(key)) {
        const existing = byId.get(byKey.get(key));
        existing.refCount += 1;
        return existing.texId;
      }

      const width = requirePositiveInt(createOptions.width, 'width');
      const height = requirePositiveInt(createOptions.height, 'height');
      const formatName = createOptions.format === undefined || createOptions.format === null
        ? 'rgba8'
        : String(createOptions.format).toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(FORMAT_SPECS, formatName)) {
        throw new RangeError(`createTexture: unsupported format "${String(createOptions.format)}" (expected rgba8, r8 or rgba32f)`);
      }
      const enums = formatEnumInfo(formatName);

      const filterName = createOptions.filter === undefined || createOptions.filter === null
        ? (formatName === 'rgba32f' ? 'nearest' : 'linear')
        : String(createOptions.filter).toLowerCase();
      if (filterName !== 'linear' && filterName !== 'nearest') {
        throw new RangeError(`createTexture: unsupported filter "${String(createOptions.filter)}" (expected linear or nearest)`);
      }
      const wrapName = createOptions.wrap === undefined || createOptions.wrap === null
        ? 'clamp'
        : String(createOptions.wrap).toLowerCase();
      if (wrapName !== 'clamp' && wrapName !== 'repeat') {
        throw new RangeError(`createTexture: unsupported wrap "${String(createOptions.wrap)}" (expected clamp or repeat)`);
      }

      const byteLength = width * height * enums.bytesPerPixel;
      if (totalTextureBytes + byteLength > maxTextureBytes) {
        throw new RangeError(
          `createTexture: texture budget exceeded (${totalTextureBytes} + ${byteLength} > ${maxTextureBytes} bytes)`,
        );
      }

      const hasData = createOptions.data !== undefined && createOptions.data !== null;
      const hasSource = !hasData && createOptions.source !== undefined && createOptions.source !== null;
      let pixels = null;
      let nativeSource = null;
      if (hasData) {
        pixels = asByteView(createOptions.data, formatName, 'data');
        if (pixels.byteLength < byteLength) {
          throw new RangeError(`createTexture: data byteLength ${pixels.byteLength} is smaller than required ${byteLength}`);
        }
      } else if (hasSource) {
        nativeSource = unwrapSource(createOptions.source);
      }

      const handle = gl.createTexture();
      if (!handle) {
        throw new Error('createTexture: gl.createTexture returned no texture handle');
      }

      const minFilter = filterName === 'nearest' ? NEAREST : LINEAR;
      const magFilter = filterName === 'nearest' ? NEAREST : LINEAR;
      const wrapMode = wrapName === 'repeat' ? REPEAT : CLAMP_TO_EDGE;

      try {
        if (formatName === 'r8' && typeof gl.pixelStorei === 'function') {
          gl.pixelStorei(UNPACK_ALIGNMENT, 1);
        }
        bindHandleOnUnit(null, handle, 0);
        gl.texStorage2D(TEXTURE_2D, 1, enums.internalFormat, width, height);
        gl.texParameteri(TEXTURE_2D, TEXTURE_MIN_FILTER, minFilter);
        gl.texParameteri(TEXTURE_2D, TEXTURE_MAG_FILTER, magFilter);
        gl.texParameteri(TEXTURE_2D, TEXTURE_WRAP_S, wrapMode);
        gl.texParameteri(TEXTURE_2D, TEXTURE_WRAP_T, wrapMode);

        if (hasData) {
          if (formatName === 'r8' && typeof gl.pixelStorei === 'function') {
            gl.pixelStorei(UNPACK_ALIGNMENT, 1);
          }
          gl.texSubImage2D(TEXTURE_2D, 0, 0, 0, width, height, enums.format, enums.type, pixels);
          uploadBytesFrame += byteLength;
          uploadBytesTotal += byteLength;
          uploadsFrame += 1;
          uploadsTotal += 1;
        } else if (hasSource) {
          if (formatName === 'r8' && typeof gl.pixelStorei === 'function') {
            gl.pixelStorei(UNPACK_ALIGNMENT, 1);
          }
          gl.texSubImage2D(TEXTURE_2D, 0, 0, 0, enums.format, enums.type, nativeSource);
          uploadBytesFrame += byteLength;
          uploadBytesTotal += byteLength;
          uploadsFrame += 1;
          uploadsTotal += 1;
        }
      } catch (err) {
        for (const [unit, boundHandle] of boundHandleByUnit) {
          if (Object.is(boundHandle, handle)) {
            boundHandleByUnit.delete(unit);
            boundTexIdByUnit.delete(unit);
          }
        }
        if (typeof gl.deleteTexture === 'function') {
          gl.deleteTexture(handle);
        }
        throw err;
      }

      const texId = nextTexId;
      nextTexId += 1;
      const rec = {
        texId,
        handle,
        key,
        width,
        height,
        format: formatName,
        filter: filterName,
        wrap: wrapName,
        internalFormat: enums.internalFormat,
        glFormat: enums.format,
        type: enums.type,
        bytesPerPixel: enums.bytesPerPixel,
        byteLength,
        refCount: 1,
      };
      byId.set(texId, rec);
      byHandle.set(handle, texId);
      if (key !== undefined) byKey.set(key, texId);
      for (const [unit, boundHandle] of boundHandleByUnit) {
        if (Object.is(boundHandle, handle)) {
          boundTexIdByUnit.set(unit, texId);
          if (unit === 0) primaryBoundTexId = texId;
        }
      }
      totalTextureBytes += byteLength;
      return texId;
    },

    acquire(texIdOrKeyOrOptions) {
      if (isObjectLike(texIdOrKeyOrOptions) && texIdOrKeyOrOptions.texId === undefined && texIdOrKeyOrOptions.width !== undefined) {
        return api.createTexture(texIdOrKeyOrOptions);
      }
      const rec = requireRecord(texIdOrKeyOrOptions, 'acquire');
      rec.refCount += 1;
      return rec.texId;
    },

    release(texIdOrKey) {
      const rec = resolveRecord(texIdOrKey);
      if (!rec) return false;
      if (rec.refCount > 1) {
        rec.refCount -= 1;
        return false;
      }
      rec.refCount = 0;
      return destroyRecord(rec);
    },

    has(texIdOrKey) {
      return resolveRecord(texIdOrKey) !== null;
    },

    getTextureHandle(texIdOrKey) {
      return requireRecord(texIdOrKey, 'getTextureHandle').handle;
    },

    getHandle(texIdOrKey) {
      return requireRecord(texIdOrKey, 'getHandle').handle;
    },

    getTextureInfo(texIdOrKey) {
      const rec = requireRecord(texIdOrKey, 'getTextureInfo');
      return {
        texId: rec.texId,
        key: rec.key,
        width: rec.width,
        height: rec.height,
        format: rec.format,
        filter: rec.filter,
        wrap: rec.wrap,
        refCount: rec.refCount,
        byteLength: rec.byteLength,
      };
    },

    bindTexture(texIdOrNull, unit) {
      if (texIdOrNull === null || texIdOrNull === undefined) {
        return bindHandleOnUnit(null, null, unit === undefined ? 0 : requireNonNegInt(unit, 'unit'));
      }
      const rec = requireRecord(texIdOrNull, 'bindTexture');
      const targetUnit = unit === undefined ? 0 : requireNonNegInt(unit, 'unit');
      return bindHandleOnUnit(rec.texId, rec.handle, targetUnit);
    },

    updateSubTexture(texIdOrKey, update = {}) {
      if (!isObjectLike(update)) {
        throw new TypeError('updateSubTexture: update must be an object');
      }
      const rec = requireRecord(texIdOrKey, 'updateSubTexture');
      const x = requireNonNegInt(update.x === undefined ? 0 : update.x, 'x');
      const y = requireNonNegInt(update.y === undefined ? 0 : update.y, 'y');
      const width = requirePositiveInt(update.width, 'width');
      const height = requirePositiveInt(update.height, 'height');
      if (x + width > rec.width || y + height > rec.height) {
        throw new RangeError(
          `updateSubTexture: region (${x}, ${y}, ${width}, ${height}) exceeds texture size ${rec.width}x${rec.height}`,
        );
      }

      const byteLength = width * height * rec.bytesPerPixel;
      const hasPixels = update.data !== undefined && update.data !== null;
      const hasSource = !hasPixels && update.source !== undefined && update.source !== null;
      if (!hasPixels && !hasSource) {
        throw new TypeError('updateSubTexture: data (tightly packed pixels) or source is required');
      }

      let pixels = null;
      let nativeSource = null;
      if (hasPixels) {
        pixels = asByteView(update.data, rec.format, 'data');
        if (pixels.byteLength < byteLength) {
          throw new RangeError(`updateSubTexture: data byteLength ${pixels.byteLength} is smaller than required ${byteLength}`);
        }
      } else {
        nativeSource = unwrapSource(update.source);
      }

      bindHandleOnUnit(rec.texId, rec.handle, 0);
      if (rec.format === 'r8' && typeof gl.pixelStorei === 'function') {
        gl.pixelStorei(UNPACK_ALIGNMENT, 1);
      }
      if (hasPixels) {
        gl.texSubImage2D(TEXTURE_2D, 0, x, y, width, height, rec.glFormat, rec.type, pixels);
      } else {
        gl.texSubImage2D(TEXTURE_2D, 0, x, y, width, height, rec.glFormat, rec.type, nativeSource);
      }
      uploadBytesFrame += byteLength;
      uploadBytesTotal += byteLength;
      uploadsFrame += 1;
      uploadsTotal += 1;
      return byteLength;
    },

    invalidateBindCache() {
      boundHandleByUnit.clear();
      boundTexIdByUnit.clear();
      boundHandleByUnit.set(0, null);
      boundTexIdByUnit.set(0, null);
      activeUnit = 0;
    },

    resetFrameCounters() {
      uploadBytesFrame = 0;
      uploadsFrame = 0;
      lastBindChanges = 0;
      suppressedBindsFrame = 0;
      return api.getStats();
    },

    getStats() {
      return {
        textures: byId.size,
        boundTexId: primaryBoundTexId,
        uploadBytes: uploadBytesFrame,
        totalTextureBytes,
        uploads: uploadsFrame,
        lastBindChanges,
      };
    },

    getCumulativeStats() {
      return {
        uploadBytes: uploadBytesTotal,
        uploads: uploadsTotal,
        bindChanges: totalBindChanges,
        suppressedBinds: suppressedBindsTotal,
        suppressedBindsFrame,
      };
    },

    destroyAll() {
      for (const rec of Array.from(byId.values())) {
        destroyRecord(rec);
      }
      boundHandleByUnit.clear();
      boundTexIdByUnit.clear();
      boundHandleByUnit.set(0, null);
      boundTexIdByUnit.set(0, null);
      activeUnit = 0;
      primaryBoundTexId = null;
    },
  };

  return api;
}
