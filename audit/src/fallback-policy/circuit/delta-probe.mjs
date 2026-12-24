import { SET_F32, SET_U32, SET_I32, SET_VISIBLE, APPLY_STATE_PATCH } from '../../ir/slots.mjs';

export const PROBE_STRIDE_BYTES = 4;
export const DEFAULT_RING_SIZE = 6;
export const DEFAULT_PROBE_WINDOW_MS = 1000;
export const DEFAULT_PROBE_MAX_L3 = 5;

export const EMPTY_PROBE_RESULT = Object.freeze([]);

const TYPE_SIZES = Object.freeze({
  f32: 4,
  u32: 4,
  i32: 4,
  u16: 2,
  u8: 1,
});

const OPCODE_REGION = Object.freeze({
  [SET_F32]: 'f32',
  [SET_U32]: 'u32',
  [SET_I32]: 'i32',
  [SET_VISIBLE]: 'u16',
});

const REGION_NAMES = Object.freeze(['f32', 'u32', 'i32', 'u16', 'u8']);

function isNonNegInt(value) {
  return Number.isInteger(value) && value >= 0;
}

function assertNonNegInt(value, label) {
  if (!isNonNegInt(value)) {
    throw new RangeError(`${label}: expected non-negative integer, got ${String(value)}`);
  }
}

function normalizeRegion(region) {
  if (region === 'float32' || region === 'f32' || region === 1) return 'f32';
  if (region === 'uint32' || region === 'u32' || region === 2) return 'u32';
  if (region === 'int32' || region === 'i32' || region === 3) return 'i32';
  if (region === 'uint16' || region === 'u16' || region === 4) return 'u16';
  if (region === 'uint8' || region === 'u8' || region === 'byte' || region === 5) return 'u8';
  return null;
}

function pushBoundsFromItem(item, sOut, eOut, pos, label) {
  let start;
  let end;
  if (Array.isArray(item)) {
    start = item[0];
    end = item[1];
  } else if (item && typeof item === 'object') {
    start = item.start !== undefined ? item.start : (item.startByte !== undefined ? item.startByte : item.from);
    end = item.end !== undefined ? item.end : (item.endByte !== undefined ? item.endByte : item.to);
    if (start === undefined && isNonNegInt(item.byteOffset) && isNonNegInt(item.byteLength)) {
      start = item.byteOffset;
      end = item.byteOffset + item.byteLength;
    }
  } else {
    throw new TypeError(`${label}: range must be [start, end) or { start, end }`);
  }
  if (!isNonNegInt(start) || !isNonNegInt(end) || end < start) {
    throw new RangeError(`${label}: invalid half-open range [${String(start)}, ${String(end)})`);
  }
  sOut[pos] = start;
  eOut[pos] = end;
  return pos + 1;
}

function normalizeSlotDescriptor(raw, index, regions, label) {
  if (typeof raw === 'number') {
    assertNonNegInt(raw, `${label}[${index}] byteOffset`);
    return { slotId: index, spans: [[raw, raw + PROBE_STRIDE_BYTES, null]] };
  }
  if (typeof raw === 'string') {
    return { slotId: raw, spans: [] };
  }
  if (!raw || typeof raw !== 'object') {
    throw new TypeError(`${label}[${index}]: slot descriptor must be an object, string or byte offset`);
  }

  const slotId = raw.slotId !== undefined ? raw.slotId : (raw.id !== undefined ? raw.id : index);
  const spans = [];
  const pushSpan = (start, end, region) => {
    assertNonNegInt(start, `${label}[${index}] span start`);
    assertNonNegInt(end, `${label}[${index}] span end`);
    if (end > start) spans.push([start, end, normalizeRegion(region)]);
  };

  if (raw.spans === undefined && raw.blockOffset == null && raw.byteOffset === undefined && raw.offset === undefined && raw.start === undefined) {
    return { slotId, spans };
  }

  if (Array.isArray(raw.spans)) {
    for (const sp of raw.spans) {
      if (Array.isArray(sp)) pushSpan(sp[0], sp[1], sp[2]);
      else if (sp && typeof sp === 'object') pushSpan(sp.start, sp.end, sp.region || sp.type);
    }
  }

  if (isNonNegInt(raw.blockOffset)) {
    const region = normalizeRegion(raw.fieldType || raw.type || raw.region);
    const size = raw.size !== undefined ? raw.size : (TYPE_SIZES[region] || PROBE_STRIDE_BYTES);
    pushSpan(raw.blockOffset, raw.blockOffset + size, region);
    if (isNonNegInt(raw.contentBlockOffset)) {
      pushSpan(raw.contentBlockOffset, raw.contentBlockOffset + 4, 'u32');
    }
  } else if (isNonNegInt(raw.start) && isNonNegInt(raw.end)) {
    pushSpan(raw.start, raw.end, raw.region || raw.type);
  } else if (isNonNegInt(raw.byteOffset)) {
    const region = normalizeRegion(raw.region || raw.fieldType || raw.type);
    const size = raw.byteLength !== undefined
      ? raw.byteLength
      : (raw.size !== undefined ? raw.size : (TYPE_SIZES[region] || PROBE_STRIDE_BYTES));
    pushSpan(raw.byteOffset, raw.byteOffset + size, region);
  } else if (isNonNegInt(raw.offset)) {
    const region = normalizeRegion(raw.region || raw.fieldType || raw.type) || 'f32';
    const size = raw.byteLength !== undefined ? raw.byteLength : (raw.size !== undefined ? raw.size : (TYPE_SIZES[region] || PROBE_STRIDE_BYTES));
    const base = raw.offsetSpace === 'region' ? 0 : (regions && regions[region] ? regions[region].base : 0);
    pushSpan(base + raw.offset, base + raw.offset + size, region);
  } else if (isNonNegInt(raw.index)) {
    pushSpan(raw.index * PROBE_STRIDE_BYTES, (raw.index + 1) * PROBE_STRIDE_BYTES, 'f32');
  }

  return { slotId, spans };
}

export class DirtyProbeLayout {
  constructor(descriptor = {}) {
    if (!descriptor || typeof descriptor !== 'object') {
      throw new TypeError('DirtyProbeLayout: descriptor must be an object');
    }
    const template = descriptor.template || null;
    this.templateId = descriptor.templateId || (template && template.templateId) || null;
    this.regions = descriptor.regions || (template && template.regions) || null;

    let rawSlots = descriptor.slots || descriptor.slotTable || descriptor.descriptors;
    if (!rawSlots && template) rawSlots = template.slots;
    if (!rawSlots && Array.isArray(descriptor.fields)) rawSlots = descriptor.fields;
    if (!Array.isArray(rawSlots)) {
      throw new TypeError('DirtyProbeLayout: slots, fields or template.slots array is required');
    }

    this.coordinateSpace = descriptor.coordinateSpace || descriptor.offsetSpace || 'block';
    this.slotKey = descriptor.slotKey || 'index';
    this.slotCount = rawSlots.length;
    this.slots = rawSlots.map((s, i) => {
      const norm = normalizeSlotDescriptor(s, i, this.regions, 'DirtyProbeLayout');
      if (!Array.isArray(descriptor.slotIds) && this.slotKey === 'name' && s && typeof s === 'object' && typeof s.name === 'string') {
        norm.slotId = s.name;
      }
      if (Array.isArray(descriptor.slotIds) && i < descriptor.slotIds.length) {
        norm.slotId = descriptor.slotIds[i];
      }
      return norm;
    });

    const starts = [];
    const ends = [];
    const slotIndices = [];
    for (let s = 0; s < this.slots.length; s += 1) {
      for (const [start, end] of this.slots[s].spans) {
        starts.push(start);
        ends.push(end);
        slotIndices.push(s);
      }
    }
    const order = starts.map((_, i) => i).sort((a, b) => starts[a] - starts[b] || ends[a] - ends[b]);
    this._strideCount = order.length;
    this._strideStart = new Int32Array(this._strideCount);
    this._strideEnd = new Int32Array(this._strideCount);
    this._strideSlot = new Int32Array(this._strideCount);
    for (let i = 0; i < this._strideCount; i += 1) {
      this._strideStart[i] = starts[order[i]];
      this._strideEnd[i] = ends[order[i]];
      this._strideSlot[i] = slotIndices[order[i]];
    }

    this._byRegion = {};
    for (const region of REGION_NAMES) {
      const rs = [];
      const re = [];
      const ri = [];
      for (let s = 0; s < this.slots.length; s += 1) {
        for (const [start, end, reg] of this.slots[s].spans) {
          if (reg === region) {
            rs.push(start);
            re.push(end);
            ri.push(s);
          }
        }
      }
      const ord = rs.map((_, i) => i).sort((a, b) => rs[a] - rs[b] || re[a] - re[b]);
      this._byRegion[region] = {
        start: Int32Array.from(ord.map((i) => rs[i])),
        end: Int32Array.from(ord.map((i) => re[i])),
        slot: Int32Array.from(ord.map((i) => ri[i])),
      };
    }

    this._seen = new Uint32Array(this.slotCount);
    this._stamp = 0;
    this._rangeCap = 128;
    this._rangeS = new Int32Array(this._rangeCap);
    this._rangeE = new Int32Array(this._rangeCap);
    this._slotIdToIndex = new Map();
    for (let i = 0; i < this.slots.length; i += 1) {
      this._slotIdToIndex.set(this.slots[i].slotId, i);
    }

    this.stats = {
      probes: 0,
      binarySearchSteps: 0,
      strideVisits: 0,
      emittedSlots: 0,
    };
  }

  resetStats() {
    this.stats.probes = 0;
    this.stats.binarySearchSteps = 0;
    this.stats.strideVisits = 0;
    this.stats.emittedSlots = 0;
    return this.stats;
  }

  _nextStamp() {
    this._stamp = (this._stamp + 1) >>> 0;
    if (this._stamp === 0) {
      this._seen.fill(0);
      this._stamp = 1;
    }
    return this._stamp;
  }

  _emitSlot(slotIdx, out) {
    if (this._seen[slotIdx] === this._stamp) return;
    this._seen[slotIdx] = this._stamp;
    out.push(this.slots[slotIdx].slotId);
    this.stats.emittedSlots += 1;
  }

  _queryTable(table, qStart, qEnd, out) {
    const { start, end, slot } = table;
    const n = start.length;
    if (n === 0 || qEnd <= qStart) return;
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      this.stats.binarySearchSteps += 1;
      if (end[mid] <= qStart) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < n && start[i] < qEnd; i += 1) {
      this.stats.strideVisits += 1;
      this._emitSlot(slot[i], out);
    }
  }

  _queryAll(qStart, qEnd, out) {
    const n = this._strideCount;
    if (n === 0 || qEnd <= qStart) return;
    const start = this._strideStart;
    const end = this._strideEnd;
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      this.stats.binarySearchSteps += 1;
      if (end[mid] <= qStart) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < n && start[i] < qEnd; i += 1) {
      this.stats.strideVisits += 1;
      this._emitSlot(this._strideSlot[i], out);
    }
  }

  _ensureRangeCapacity(needed) {
    if (needed <= this._rangeCap) return;
    let cap = this._rangeCap;
    while (cap < needed) cap *= 2;
    this._rangeS = new Int32Array(cap);
    this._rangeE = new Int32Array(cap);
    this._rangeCap = cap;
  }

  _readRangesToScratch(ranges, label) {
    if (ranges == null) return 0;
    if (typeof ranges === 'string') {
      throw new TypeError(`${label}: HTML/tree string signatures are forbidden; pass dirtyRanges`);
    }

    if (ArrayBuffer.isView(ranges) && !(ranges instanceof DataView)) {
      const len = ranges.length;
      if (len % 2 !== 0) throw new RangeError(`${label}: flat typed range array length must be even`);
      this._ensureRangeCapacity(len >> 1);
      let m = 0;
      for (let i = 0; i < len; i += 2) {
        const s = ranges[i];
        const e = ranges[i + 1];
        if (!isNonNegInt(s) || !isNonNegInt(e) || e < s) throw new RangeError(`${label}: invalid range [${s}, ${e})`);
        this._rangeS[m] = s;
        this._rangeE[m] = e;
        m += 1;
      }
      return m;
    }

    if (!Array.isArray(ranges) && typeof ranges[Symbol.iterator] !== 'function') {
      throw new TypeError(`${label}: dirtyRanges must be an iterable of [start, end) ranges`);
    }

    const len = Array.isArray(ranges) ? ranges.length : -1;
    if (len >= 0) this._ensureRangeCapacity(len);
    let m = 0;
    for (const item of ranges) {
      if (m >= this._rangeCap) this._ensureRangeCapacity(m + 64);
      m = pushBoundsFromItem(item, this._rangeS, this._rangeE, m, label);
    }
    return m;
  }

  _sortAndMergeScratch(m) {
    if (m <= 1) return m;
    const sArr = this._rangeS;
    const eArr = this._rangeE;
    let sorted = true;
    for (let i = 1; i < m; i += 1) {
      if (sArr[i] < sArr[i - 1] || (sArr[i] === sArr[i - 1] && eArr[i] < eArr[i - 1])) {
        sorted = false;
        break;
      }
    }
    if (!sorted) {
      for (let i = 1; i < m; i += 1) {
        const s = sArr[i];
        const e = eArr[i];
        let j = i - 1;
        while (j >= 0 && (sArr[j] > s || (sArr[j] === s && eArr[j] > e))) {
          sArr[j + 1] = sArr[j];
          eArr[j + 1] = eArr[j];
          j -= 1;
        }
        sArr[j + 1] = s;
        eArr[j + 1] = e;
      }
    }

    let write = 0;
    let curS = sArr[0];
    let curE = eArr[0];
    for (let i = 1; i < m; i += 1) {
      const s = sArr[i];
      const e = eArr[i];
      if (e <= s) continue;
      if (s <= curE) {
        if (e > curE) curE = e;
      } else {
        if (curE > curS) {
          sArr[write] = curS;
          eArr[write] = curE;
          write += 1;
        }
        curS = s;
        curE = e;
      }
    }
    if (curE > curS) {
      sArr[write] = curS;
      eArr[write] = curE;
      write += 1;
    }
    return write;
  }

  _appendRanges(ranges, regionTable, out, reuseStamp = false) {
    const mRaw = this._readRangesToScratch(ranges, 'collectFromDirtyRanges');
    if (mRaw === 0) return out;
    if (!reuseStamp) this._nextStamp();
    const m = this._sortAndMergeScratch(mRaw);
    const table = regionTable || { start: this._strideStart, end: this._strideEnd, slot: this._strideSlot };
    const sArr = this._rangeS;
    const eArr = this._rangeE;
    for (let i = 0; i < m; i += 1) {
      this._queryTable(table, sArr[i], eArr[i], out);
    }
    return out;
  }

  collectFromDirtyRanges(dirtyRanges, out = [], options = undefined) {
    this.stats.probes += 1;
    out.length = 0;
    if (dirtyRanges == null || (Array.isArray(dirtyRanges) && dirtyRanges.length === 0) || (ArrayBuffer.isView(dirtyRanges) && dirtyRanges.length === 0)) {
      return out;
    }
    const base = options && options.poolByteOffset !== undefined ? options.poolByteOffset : (options && options.baseByteOffset !== undefined ? options.baseByteOffset : 0);
    if (!base) return this._appendRanges(dirtyRanges, null, out, false);
    this._nextStamp();
    const mRaw = this._readRangesToScratch(dirtyRanges, 'collectFromDirtyRanges');
    for (let i = 0; i < mRaw; i += 1) {
      this._rangeS[i] -= base;
      this._rangeE[i] -= base;
      if (this._rangeS[i] < 0) this._rangeS[i] = 0;
    }
    const m = this._sortAndMergeScratch(mRaw);
    for (let i = 0; i < m; i += 1) {
      if (this._rangeE[i] > this._rangeS[i]) this._queryAll(this._rangeS[i], this._rangeE[i], out);
    }
    return out;
  }

  collectFromRegionRanges(region, ranges, out = []) {
    this.stats.probes += 1;
    out.length = 0;
    const norm = normalizeRegion(region);
    if (!norm || ranges == null) return out;
    return this._appendRanges(ranges, this._byRegion[norm], out, false);
  }

  collectFromRegionRangesMap(map, out = []) {
    this.stats.probes += 1;
    out.length = 0;
    if (!map || typeof map !== 'object') return out;
    this._nextStamp();
    for (const region of Object.keys(map)) {
      const norm = normalizeRegion(region);
      if (!norm) continue;
      this._appendRanges(map[region], this._byRegion[norm], out, true);
    }
    return out;
  }

  collectFromSlotIndices(slotIndices, out = []) {
    this.stats.probes += 1;
    out.length = 0;
    if (slotIndices == null) return out;
    if (typeof slotIndices === 'string' || typeof slotIndices[Symbol.iterator] !== 'function') {
      throw new TypeError('collectFromSlotIndices: expected an iterable of slot indices');
    }
    this._nextStamp();
    for (const item of slotIndices) {
      if (isNonNegInt(item) && item < this.slotCount) {
        this._emitSlot(item, out);
      } else if (typeof item === 'string' && this._slotIdToIndex.has(item)) {
        this._emitSlot(this._slotIdToIndex.get(item), out);
      } else {
        throw new RangeError(`Slot index out of range [0, ${this.slotCount}): ${String(item)}`);
      }
    }
    return out;
  }

  collectFromSlotOps(ops, out = []) {
    this.stats.probes += 1;
    out.length = 0;
    if (ops == null) return out;
    if (typeof ops === 'string' || typeof ops[Symbol.iterator] !== 'function') {
      throw new TypeError('collectFromSlotOps: expected an iterable of slot ops');
    }
    this._nextStamp();
    for (const op of ops) {
      if (!op) continue;
      const code = Array.isArray(op) ? op[0] : (op.op !== undefined ? op.op : (op.opcode !== undefined ? op.opcode : op.type));
      if (code === APPLY_STATE_PATCH) {
        let table;
        let base = 0;
        if (Array.isArray(op)) {
          if (op[1] != null && typeof op[1] !== 'number' && typeof op[1][Symbol.iterator] === 'function') table = op[1];
          else { base = op[1] || 0; table = op[2]; }
        } else {
          table = op.patches || op.patchTable || op.table || op.patch || [];
          base = op.baseByteOffset !== undefined ? op.baseByteOffset : (op.instanceByteOffset !== undefined ? op.instanceByteOffset : (op.byteOffsetInPool || 0));
        }
        if (!table || typeof table[Symbol.iterator] !== 'function') continue;
        for (const entry of table) {
          const off = Array.isArray(entry)
            ? entry[0]
            : (entry.slotByteOffsetInPool !== undefined ? entry.slotByteOffsetInPool : (entry.byteOffsetInPool !== undefined ? entry.byteOffsetInPool : (entry.byteOffset !== undefined ? entry.byteOffset : entry.offset)));
          if (!isNonNegInt(off)) continue;
          const vt = normalizeRegion(Array.isArray(entry) ? entry[1] : (entry.valueType !== undefined ? entry.valueType : entry.type));
          const sz = TYPE_SIZES[vt] || PROBE_STRIDE_BYTES;
          this._queryAll(base + off, base + off + sz, out);
        }
      } else {
        const region = OPCODE_REGION[code];
        if (!region) continue;
        let byteOffset;
        if (Array.isArray(op)) byteOffset = op[1];
        else if (op.byteOffset !== undefined) byteOffset = op.byteOffset;
        else if (op.offset !== undefined) byteOffset = op.offset;
        else if (op.index !== undefined) byteOffset = op.index * (TYPE_SIZES[region] || 4);
        if (!isNonNegInt(byteOffset)) continue;
        const sz = TYPE_SIZES[region] || PROBE_STRIDE_BYTES;
        if (this.coordinateSpace === 'region') {
          this._queryTable(this._byRegion[region], byteOffset, byteOffset + sz, out);
        } else {
          const base = this.regions && this.regions[region] ? this.regions[region].base : 0;
          this._queryAll(base + byteOffset, base + byteOffset + sz, out);
        }
      }
    }
    if (out.length > 1 && out.every((v) => typeof v === 'number')) out.sort((a, b) => a - b);
    return out;
  }

  collectChangedSlots(input, out = []) {
    if (input == null) { out.length = 0; return out; }
    if (typeof input === 'string') {
      throw new TypeError('collectChangedSlots: HTML/tree string signatures are forbidden; pass dirtyRanges');
    }
    if (Array.isArray(input)) {
      out.length = 0;
      if (input.length === 0) return out;
      const first = input[0];
      if (isNonNegInt(first) && input.every((v) => isNonNegInt(v) && v < this.slotCount)) {
        this.stats.probes += 1;
        return this._appendSlotIndicesOnly(input, out);
      }
      this.stats.probes += 1;
      return this._appendRanges(input, null, out, false);
    }
    if (ArrayBuffer.isView(input)) {
      out.length = 0;
      if (input.length === 0) return out;
      this.stats.probes += 1;
      return this._appendRanges(input, null, out, false);
    }
    if (typeof input[Symbol.iterator] === 'function') {
      out.length = 0;
      this.stats.probes += 1;
      return this._appendSlotIndicesOnly(input, out);
    }
    if (typeof input === 'object') {
      if (input.dirtyRanges !== undefined) return this.collectFromDirtyRanges(input.dirtyRanges, out);
      if (input.fieldRanges !== undefined) return this.collectFromDirtyRanges(input.fieldRanges, out);
      if (input.byteRanges !== undefined) return this.collectFromDirtyRanges(input.byteRanges, out);
      if (input.byteRangesByRegion !== undefined) return this.collectFromRegionRangesMap(input.byteRangesByRegion, out);
      const keys = input.changedSlotIndices !== undefined
        ? input.changedSlotIndices
        : (input.changedSlots !== undefined ? input.changedSlots : input.slotIndices);
      if (keys !== undefined) return this.collectFromSlotIndices(keys, out);
      if (input.ops !== undefined) return this.collectFromSlotOps(input.ops, out);
    }
    throw new TypeError('collectChangedSlots: unsupported input shape');
  }

  _appendSlotIndicesOnly(iterable, out) {
    this._nextStamp();
    for (const item of iterable) {
      if (isNonNegInt(item) && item < this.slotCount) {
        this._emitSlot(item, out);
      } else if (typeof item === 'string' && this._slotIdToIndex.has(item)) {
        this._emitSlot(this._slotIdToIndex.get(item), out);
      } else {
        throw new RangeError(`Slot index out of range [0, ${this.slotCount}): ${String(item)}`);
      }
    }
    return out;
  }

  getSlotId(slotIndex) {
    assertNonNegInt(slotIndex, 'getSlotId');
    if (slotIndex >= this.slotCount) throw new RangeError(`getSlotId: slotIndex ${slotIndex} out of range`);
    return this.slots[slotIndex].slotId;
  }
}

export function createDirtyProbeLayout(descriptor) {
  return new DirtyProbeLayout(descriptor);
}

export class ComponentProbeTracker {
  constructor(options = {}) {
    if (!options || typeof options !== 'object') {
      throw new TypeError('ComponentProbeTracker: options must be an object');
    }
    let layout = options.layout || null;
    if (!layout && options.template) layout = new DirtyProbeLayout({ template: options.template });
    if (!layout && options.descriptor) layout = new DirtyProbeLayout(options.descriptor);
    if (!layout && (Array.isArray(options.slots) || Array.isArray(options.fields))) {
      layout = new DirtyProbeLayout({
        slots: options.slots,
        fields: options.fields,
        regions: options.regions,
        coordinateSpace: options.coordinateSpace,
      });
    }
    this.layout = layout;

    const ringSize = options.ringSize === undefined ? DEFAULT_RING_SIZE : options.ringSize;
    if (!Number.isInteger(ringSize) || ringSize < 6) {
      throw new RangeError(`ComponentProbeTracker: ringSize must be an integer >= 6, got ${String(ringSize)}`);
    }
    this.ringSize = ringSize;

    const windowMs = options.windowMs === undefined ? DEFAULT_PROBE_WINDOW_MS : options.windowMs;
    const maxL3PerWindow = options.maxL3PerWindow === undefined ? DEFAULT_PROBE_MAX_L3 : options.maxL3PerWindow;
    if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError(`ComponentProbeTracker: windowMs must be a positive finite number, got ${String(windowMs)}`);
    }
    if (!Number.isInteger(maxL3PerWindow) || maxL3PerWindow < 0 || maxL3PerWindow >= ringSize) {
      throw new RangeError(`ComponentProbeTracker: maxL3PerWindow must be an integer in [0, ${ringSize - 1}]`);
    }
    this.windowMs = windowMs;
    this.maxL3PerWindow = maxL3PerWindow;

    this.pinnedToL3 = false;
    this.visible = true;
    this.timestamps = new Float64Array(ringSize).fill(NaN);
    this.ringPtr = 0;
    this.l3FallbackCount = 0;
    this.probeCalls = 0;
    this.changedSlotVisitCount = 0;
    this._probeBuffer = [];
  }

  recordL3Fallback(nowMs) {
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
      throw new TypeError(`ComponentProbeTracker.recordL3Fallback: nowMs must be a finite number, got ${String(nowMs)}`);
    }
    this.l3FallbackCount += 1;
    if (!this.pinnedToL3) {
      this.timestamps[this.ringPtr] = nowMs;
      this.ringPtr = (this.ringPtr + 1) % this.ringSize;
    }
    const count = this.countInWindow(nowMs);
    const circuitOpened = !this.pinnedToL3 && count > this.maxL3PerWindow;
    if (circuitOpened) this.pinnedToL3 = true;
    return {
      pinnedToL3: this.pinnedToL3,
      pinned: this.pinnedToL3,
      circuitOpened,
      l3EventsInWindow: count,
      l3FallbackCount: this.l3FallbackCount,
    };
  }

  countInWindow(nowMs) {
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
      throw new TypeError(`ComponentProbeTracker.countInWindow: nowMs must be a finite number, got ${String(nowMs)}`);
    }
    let count = 0;
    const ts = this.timestamps;
    for (let i = 0; i < ts.length; i += 1) {
      const t = ts[i];
      if (Number.isNaN(t)) continue;
      const delta = nowMs - t;
      if (delta >= 0 && delta < this.windowMs) count += 1;
    }
    return count;
  }

  isPinned() {
    return this.pinnedToL3;
  }

  setVisible(visible) {
    const next = Boolean(visible);
    const wasPinned = this.pinnedToL3;
    this.visible = next;
    if (!next) this.clearPin();
    return { visible: next, pinnedToL3: this.pinnedToL3, unpinned: !next && wasPinned };
  }

  unmount() {
    const wasPinned = this.pinnedToL3;
    this.visible = false;
    this.clearPin();
    return { visible: false, pinnedToL3: false, unpinned: wasPinned };
  }

  clearPin() {
    const wasPinned = this.pinnedToL3;
    this.pinnedToL3 = false;
    this.timestamps.fill(NaN);
    this.ringPtr = 0;
    this.l3FallbackCount = 0;
    return wasPinned;
  }

  getState(nowMs) {
    return {
      pinnedToL3: this.pinnedToL3,
      pinned: this.pinnedToL3,
      visible: this.visible,
      l3EventsInWindow: typeof nowMs === 'number' ? this.countInWindow(nowMs) : this.l3FallbackCount,
      l3FallbackCount: this.l3FallbackCount,
      probeCalls: this.probeCalls,
      changedSlotVisitCount: this.changedSlotVisitCount,
    };
  }

  probe(input, out) {
    this.probeCalls += 1;
    if (input == null || (Array.isArray(input) && input.length === 0) || (input && typeof input === 'object' && !Array.isArray(input) && input.dirtyRanges !== undefined && input.dirtyRanges.length === 0 && input.changedSlotIndices === undefined && input.changedSlots === undefined && input.slotIndices === undefined)) {
      if (!out) return EMPTY_PROBE_RESULT;
      out.length = 0;
      return out;
    }
    if (typeof input === 'string') {
      throw new TypeError('ComponentProbeTracker.probe: string/HTML signatures are forbidden');
    }

    if (this.layout) {
      const target = out || this._probeBuffer;
      const list = this.layout.collectChangedSlots(input, target);
      this.changedSlotVisitCount += list.length;
      return list;
    }

    const target = out || this._probeBuffer;
    target.length = 0;
    const src = input && typeof input === 'object' && !Array.isArray(input) && !ArrayBuffer.isView(input) && typeof input[Symbol.iterator] !== 'function'
      ? (input.changedSlotIndices || input.changedSlots || input.slotIndices || [])
      : input;
    for (const item of src) target.push(item);
    this.changedSlotVisitCount += target.length;
    return target;
  }
}

export function createComponentProbeTracker(options = {}) {
  return new ComponentProbeTracker(options);
}
