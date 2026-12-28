import {
  AIR_HEADER_BYTES,
  AIR_DIR_ENTRY_BYTES,
  AIR_SECTION_ALIGN,
  SECTION_KIND,
  encodeAirHeader,
  encodeDirEntry,
} from '../air-contracts/abi.mjs';
import { airError, AIR_ERROR_CODES } from './errors.mjs';
import { toByteView } from './strings.mjs';
import { encodeSection } from './sections.mjs';

function alignUp(value, align) {
  return Math.ceil(value / align) * align;
}

const KNOWN_KINDS = new Set(Object.values(SECTION_KIND));

function safeRead(input, key, label) {
  try {
    return input[key];
  } catch {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, `encodeAirPackage.${label} must be readable`);
  }
}

function describeValue(value) {
  try {
    return String(value);
  } catch {
    return typeof value;
  }
}

function safeMessage(err, fallback) {
  try {
    if (err && typeof err.message === 'string') return err.message;
  } catch {
    // fall through to the fixed fallback
  }
  return fallback;
}

function assertUint32(value, label, code) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff || Object.is(value, -0)) {
    throw airError(code, `${label} must be a uint32, got ${describeValue(value)}`);
  }
  return value;
}

function readSectionField(section, key, index) {
  try {
    return section[key];
  } catch {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, `sections[${index}].${key} must be readable`);
  }
}

function hasSectionBytes(section, index) {
  try {
    return 'bytes' in section;
  } catch {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, `sections[${index}].bytes must be readable`);
  }
}

function sectionEntriesFromInput(input) {
  if (input === undefined || input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeAirPackage expects { sections, meta? }');
  }
  const entries = [];

  const sectionsInput = safeRead(input, 'sections', 'sections');
  if (sectionsInput !== undefined) {
    if (!Array.isArray(sectionsInput)) {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeAirPackage.sections must be an array');
    }
    let sectionCount;
    try {
      sectionCount = sectionsInput.length;
    } catch {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeAirPackage.sections length must be readable');
    }
    if (!Number.isInteger(sectionCount) || sectionCount < 0) {
      throw airError(AIR_ERROR_CODES.BAD_INPUT, 'encodeAirPackage.sections length must be a non-negative integer');
    }
    for (let i = 0; i < sectionCount; i++) {
      let s;
      try {
        s = sectionsInput[i];
      } catch {
        throw airError(AIR_ERROR_CODES.BAD_INPUT, `sections[${i}] must be readable`);
      }
      if (!s || typeof s !== 'object') {
        throw airError(AIR_ERROR_CODES.BAD_INPUT, `sections[${i}] must be an object`);
      }
      if (hasSectionBytes(s, i)) {
        const kind = readSectionField(s, 'kind', i);
        let bytes;
        try {
          bytes = toByteView(readSectionField(s, 'bytes', i), `sections[${i}].bytes`).slice();
        } catch (err) {
          if (err instanceof Error && err.name === 'AirFormatError' && typeof err.code === 'string') {
            throw err;
          }
          throw airError(AIR_ERROR_CODES.BAD_INPUT, `sections[${i}].bytes must be a readable byte view`);
        }
        const itemCountRaw = readSectionField(s, 'itemCount', i);
        const auxRaw = readSectionField(s, 'aux', i);
        entries.push({
          kind,
          bytes,
          itemCount: itemCountRaw ?? 0,
          aux: auxRaw ?? 0,
        });
      } else {
        const kind = readSectionField(s, 'kind', i);
        const value = readSectionField(s, 'value', i);
        const auxRaw = readSectionField(s, 'aux', i);
        let enc;
        try {
          enc = encodeSection(kind, value);
        } catch (err) {
          if (err instanceof Error && err.name === 'AirFormatError' && typeof err.code === 'string') {
            throw err;
          }
          const detail = safeMessage(err, 'unreadable section value');
          throw airError(AIR_ERROR_CODES.BAD_VALUE, `sections[${i}] could not be encoded: ${detail}`);
        }
        entries.push({ kind, bytes: enc.bytes, itemCount: enc.itemCount, aux: auxRaw ?? 0 });
      }
    }
  }

  const meta = safeRead(input, 'meta', 'meta');
  if (meta !== undefined) {
    const enc = encodeSection(SECTION_KIND.META, meta);
    entries.push({ kind: SECTION_KIND.META, bytes: enc.bytes, itemCount: enc.itemCount, aux: 0 });
  }

  return entries;
}

export function encodeAirPackage(input) {
  const entries = sectionEntriesFromInput(input);
  const seen = new Set();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    assertUint32(e.kind, `sections[${i}].kind`, AIR_ERROR_CODES.BAD_VALUE);
    if (!KNOWN_KINDS.has(e.kind)) {
      throw airError(AIR_ERROR_CODES.UNKNOWN_KIND, `sections[${i}].kind ${describeValue(e.kind)} is not a known AIR section kind`);
    }
    if (seen.has(e.kind)) {
      throw airError(AIR_ERROR_CODES.DUPLICATE_KIND, `duplicate section kind ${describeValue(e.kind)} in encodeAirPackage input`);
    }
    seen.add(e.kind);
    let bytes;
    try {
      bytes = toByteView(e.bytes, `sections[${i}].bytes`);
    } catch (err) {
      if (err instanceof Error && err.name === 'AirFormatError' && typeof err.code === 'string') {
        throw err;
      }
      throw airError(AIR_ERROR_CODES.BAD_INPUT, `sections[${i}].bytes must be a readable byte view`);
    }
    e.bytes = bytes;
    assertUint32(e.itemCount, `sections[${i}].itemCount`, AIR_ERROR_CODES.BAD_VALUE);
    assertUint32(e.aux, `sections[${i}].aux`, AIR_ERROR_CODES.BAD_VALUE);
    assertUint32(bytes.byteLength, `sections[${i}].byteLength`, AIR_ERROR_CODES.BAD_VALUE);
  }

  let flags = 0;
  if (input !== null && typeof input === 'object') {
    const flagsInput = safeRead(input, 'flags', 'flags');
    if (flagsInput !== undefined && flagsInput !== null) {
      if (!Number.isInteger(flagsInput) || flagsInput < 0 || flagsInput > 0xffff || Object.is(flagsInput, -0)) {
        throw airError(AIR_ERROR_CODES.BAD_VALUE, `encodeAirPackage.flags must be a uint16, got ${describeValue(flagsInput)}`);
      }
      flags = flagsInput >>> 0;
    }
  }
  const sectionCount = entries.length;
  const dirEnd = AIR_HEADER_BYTES + sectionCount * AIR_DIR_ENTRY_BYTES;

  let cursor = dirEnd;
  for (const e of entries) {
    cursor = alignUp(cursor, AIR_SECTION_ALIGN);
    e.offset = cursor;
    cursor += e.bytes.byteLength;
  }
  const total = entries.length === 0 ? dirEnd : cursor;

  let out;
  try {
    out = new Uint8Array(total);
    out.set(encodeAirHeader(sectionCount, flags), 0);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      out.set(
        encodeDirEntry({
          kind: e.kind,
          offset: e.offset,
          byteLength: e.bytes.byteLength,
          itemCount: e.itemCount,
          aux: e.aux,
        }),
        AIR_HEADER_BYTES + i * AIR_DIR_ENTRY_BYTES,
      );
      out.set(e.bytes, e.offset);
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AirFormatError') {
      if (typeof err.code !== 'string') err.code = AIR_ERROR_CODES.BAD_VALUE;
      throw err;
    }
    const detail = safeMessage(err, 'package assembly failed');
    throw airError(AIR_ERROR_CODES.BAD_VALUE, `encodeAirPackage could not assemble output: ${detail}`);
  }
  return out;
}
