import { toByteView } from './strings.mjs';
import { parseHeader, parseDirectory, decodeSectionBytes, kindName } from './sections.mjs';
import { airError, AIR_ERROR_CODES } from './errors.mjs';

function toAirError(err) {
  if (err && err.name === 'AirFormatError') return err;
  const message = err && err.message ? String(err.message) : String(err);
  return airError(AIR_ERROR_CODES.BAD_INPUT, `air package bytes: ${message}`);
}

function parsePackage(bytes) {
  let u8;
  try {
    u8 = toByteView(bytes, 'air package bytes');
  } catch (err) {
    throw toAirError(err);
  }
  let header;
  let sections;
  try {
    header = parseHeader(u8);
    sections = parseDirectory(u8, header.sectionCount);
  } catch (err) {
    throw toAirError(err);
  }
  try {
    u8 = u8.slice();
  } catch (err) {
    throw toAirError(err);
  }
  return { u8, header, sections };
}

function safeKindName(kind) {
  try {
    return kindName(kind);
  } catch {
    let label;
    try {
      label = String(kind);
    } catch {
      try {
        label = Object.prototype.toString.call(kind);
      } catch {
        label = 'object';
      }
    }
    return `UNKNOWN(${label})`;
  }
}

export function decodeAirPackage(bytes) {
  const { u8, header, sections } = parsePackage(bytes);

  const byKind = new Map();
  for (const s of sections) {
    byKind.set(s.kind, Object.freeze({ ...s }));
  }

  const headerCopy = Object.freeze({ ...header });
  const sectionsCopy = Object.freeze(sections.map((s) => Object.freeze({ ...s })));

  function getSection(kind) {
    const entry = byKind.get(kind);
    if (!entry) return null;
    const slice = u8.subarray(entry.offset, entry.offset + entry.byteLength);
    const value = decodeSectionBytes(entry.kind, slice, entry.itemCount);
    return {
      kind: entry.kind,
      byteLength: entry.byteLength,
      itemCount: entry.itemCount,
      aux: entry.aux,
      offset: entry.offset,
      value,
    };
  }

  function hasSection(kind) {
    return byKind.has(kind);
  }

  return {
    header: headerCopy,
    sections: sectionsCopy,
    getSection,
    hasSection,
    kindName: safeKindName,
  };
}
