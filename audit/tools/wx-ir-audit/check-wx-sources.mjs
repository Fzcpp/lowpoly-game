#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT_CLEAN = 0;
export const EXIT_VIOLATIONS = 1;
export const EXIT_USAGE_ERROR = 2;

const DEFAULT_EXTENSIONS = Object.freeze(['.js', '.mjs']);

const RULE_DEFS = [
  {
    rule: 'no-eval',
    severity: 'error',
    label: 'JSVM disables direct/indirect eval',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:29,88-94',
  },
  {
    rule: 'no-new-function',
    severity: 'error',
    label: 'JSVM disables Function constructor',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:29,88-94',
  },
  {
    rule: 'no-text-decoder',
    severity: 'error',
    label: 'wx JSVM lacks native UTF-8 text decoder global; use Uint16Array pool',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:120-128',
  },
  {
    rule: 'no-text-encoder',
    severity: 'error',
    label: 'wx JSVM lacks native UTF-8 text encoder global; use pure-JS helpers',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:120-128',
  },
  {
    rule: 'no-wasm-streaming',
    severity: 'warn',
    label: 'wasm streaming compile/instantiate needs arrayBuffer + instantiate fallback on wx',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:149',
  },
  {
    rule: 'no-dynamic-import',
    severity: 'error',
    label: 'dynamic import is restricted inside wx minigame code packages',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:95',
  },
  {
    rule: 'no-runtime-inflate',
    severity: 'error',
    label: 'no runtime inflate / pako decompression hot path on JS main thread',
    docs: 'docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md:130-132,538',
  },
];

export const RULE_INFO = Object.freeze(RULE_DEFS.map((r) => Object.freeze({ ...r })));

function normalizeSeverity(value) {
  if (value === 'off' || value === false) return null;
  if (value === 'error' || value === 'warn') return value;
  return undefined;
}

export function buildRulePolicies(options = {}) {
  const policies = new Map(RULE_DEFS.map((r) => [r.rule, r.severity]));
  if (options.strict === true) {
    for (const [rule, sev] of policies) {
      if (sev === 'warn') policies.set(rule, 'error');
    }
  }

  const overrides = options.ruleSeverities || options.severities || options.rules;
  if (overrides && typeof overrides === 'object') {
    for (const [rule, value] of Object.entries(overrides)) {
      if (!policies.has(rule)) continue;
      const sev = normalizeSeverity(value);
      if (sev !== undefined) policies.set(rule, sev);
    }
  }
  return policies;
}

function isIdentifierStart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || ch === '_' || ch === '$' || code > 127 || ch === '\\';
}

function isIdentifierPart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || ch === '_' || ch === '$' || code > 127 || ch === '\\';
}

function isDigit(ch) {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

function isHexDigit(ch) {
  return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
}

function isLineTerminator(ch) {
  return ch === '\n' || ch === '\r' || ch === ' ' || ch === ' ';
}

const KEYWORD_REGEX_OK = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'of',
  'new', 'yield', 'await', 'else', 'do',
]);

const KEYWORD_PAREN_CONTROLS = new Set([
  'if', 'while', 'for', 'with', 'switch', 'catch',
]);

const KW = 'KW';
const VALUE = 'VALUE';
const PUNCT = 'PUNCT';
const CLOSE_PAREN = 'CLOSE_PAREN';
const CLOSE_BRACE = 'CLOSE_BRACE';
const CLOSE_BRACKET = 'CLOSE_BRACKET';
const CONTROL_PAREN = 'CONTROL_PAREN';

function blankRange(source, masked, from, to) {
  for (let p = from; p < to; p += 1) {
    const ch = source[p];
    masked[p] = isLineTerminator(ch) ? ch : ' ';
  }
}

function markCodeRange(source, masked, from, to) {
  for (let p = from; p < to; p += 1) {
    masked[p] = source[p];
  }
}

function skipEscapeSequence(source, start) {
  const next = source[start + 1];
  if (next === undefined) return start + 1;
  if (next === '\r') return start + (source[start + 2] === '\n' ? 3 : 2);
  if (isLineTerminator(next)) return start + 2;
  if (next === 'x') {
    return isHexDigit(source[start + 2]) && isHexDigit(source[start + 3]) ? start + 4 : start + 2;
  }
  if (next === 'u') {
    if (source[start + 2] === '{') {
      let j = start + 3;
      while (j < source.length && isHexDigit(source[j])) j += 1;
      return source[j] === '}' ? j + 1 : Math.max(start + 2, j);
    }
    let j = start + 2;
    while (j < start + 6 && j < source.length && isHexDigit(source[j])) j += 1;
    return j === start + 6 ? start + 6 : start + 2;
  }
  return start + 2;
}

function readStringLiteral(source, masked, start) {
  const quote = source[start];
  masked[start] = ' ';
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      const next = skipEscapeSequence(source, i);
      blankRange(source, masked, i, next);
      i = next;
      continue;
    }
    if (ch === quote) {
      masked[i] = ' ';
      return i + 1;
    }
    if (isLineTerminator(ch)) {
      masked[i] = ch;
      return i + 1;
    }
    masked[i] = ' ';
    i += 1;
  }
  return i;
}

function readRegexLiteral(source, start) {
  let i = start + 1;
  let inClass = false;
  let sawBody = false;
  while (i < source.length) {
    const ch = source[i];
    if (isLineTerminator(ch)) return -1;
    if (ch === '\\') {
      if (isLineTerminator(source[i + 1]) || source[i + 1] === undefined) return -1;
      i += 2;
      sawBody = true;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      if (!sawBody) return -1;
      let end = i + 1;
      while (end < source.length && isIdentifierPart(source[end])) end += 1;
      return end;
    }
    sawBody = true;
    i += 1;
  }
  return -1;
}

function readNumberLiteral(source, start) {
  let i = start;
  if (source[i] === '0' && (source[i + 1] === 'x' || source[i + 1] === 'X')) {
    i += 2;
    while (i < source.length && (isHexDigit(source[i]) || source[i] === '_')) i += 1;
    if (source[i] === 'n') i += 1;
    return i;
  }
  if (source[i] === '0' && (source[i + 1] === 'b' || source[i + 1] === 'B' || source[i + 1] === 'o' || source[i + 1] === 'O')) {
    i += 2;
    while (i < source.length && ((source[i] >= '0' && source[i] <= '7') || source[i] === '_')) i += 1;
    if (source[i] === 'n') i += 1;
    return i;
  }
  while (i < source.length && (isDigit(source[i]) || source[i] === '_')) i += 1;
  if (source[i] === '.') {
    i += 1;
    while (i < source.length && (isDigit(source[i]) || source[i] === '_')) i += 1;
  }
  if (source[i] === 'e' || source[i] === 'E') {
    let j = i + 1;
    if (source[j] === '+' || source[j] === '-') j += 1;
    if (isDigit(source[j])) {
      j += 1;
      while (j < source.length && (isDigit(source[j]) || source[j] === '_')) j += 1;
      i = j;
    }
  }
  if (source[i] === 'n') i += 1;
  return i;
}

function makeLexerState() {
  return {
    token: null,
    value: '',
    parenDepth: 0,
    braceDepth: 0,
    parenStack: [],
  };
}

function isRegexAllowedAfter(state) {
  const t = state.token;
  if (t === null) return true;
  if (t === KW) return KEYWORD_REGEX_OK.has(state.value) || KEYWORD_PAREN_CONTROLS.has(state.value);
  if (t === PUNCT) return state.value !== '.' && state.value !== '++' && state.value !== '--';
  if (t === CLOSE_PAREN) return state.value === CONTROL_PAREN;
  return false;
}

function scanCodeTokens(source, masked, start, initialState, stopAtBrace) {
  const state = initialState || makeLexerState();
  let i = start;

  while (i < source.length) {
    const ch = source[i];

    if (ch === '\n' || ch === '\r') {
      masked[i] = ch;
      i += 1;
      continue;
    }
    if (isLineTerminator(ch)) {
      masked[i] = ch;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f' || ch.charCodeAt(0) === 0xfeff || ch.charCodeAt(0) === 0xa0) {
      masked[i] = ' ';
      i += 1;
      continue;
    }

    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && !isLineTerminator(source[i])) {
        masked[i] = ' ';
        i += 1;
      }
      continue;
    }

    if (ch === '/' && source[i + 1] === '*') {
      masked[i] = ' ';
      masked[i + 1] = ' ';
      i += 2;
      while (i < source.length) {
        if (source[i] === '*' && source[i + 1] === '/') {
          masked[i] = ' ';
          masked[i + 1] = ' ';
          i += 2;
          break;
        }
        masked[i] = isLineTerminator(source[i]) ? source[i] : ' ';
        i += 1;
      }
      continue;
    }

    if (stopAtBrace && ch === '}' && state.braceDepth === 0) {
      masked[i] = ' ';
      state.token = PUNCT;
      state.value = '}';
      state.parenDepth = state.parenStack.length > 0 ? state.parenStack[state.parenStack.length - 1].parenDepth : 0;
      return i + 1;
    }

    if (ch === "'" || ch === '"') {
      i = readStringLiteral(source, masked, i);
      state.token = VALUE;
      state.value = '';

      continue;
    }

    if (ch === '`') {
      i = readTemplateLiteral(source, masked, i);
      state.token = VALUE;
      state.value = '';
      continue;
    }

    if (ch === '/') {
      const regexAllowed = isRegexAllowedAfter(state);
      let regexEnd = -1;
      if (regexAllowed) {
        regexEnd = readRegexLiteral(source, i);
      }
      if (regexEnd !== -1) {
        blankRange(source, masked, i, regexEnd);
        i = regexEnd;
        state.token = VALUE;
        state.value = '';
        continue;
      }
      if (source[i + 1] === '=') {
        masked[i] = '/';
        masked[i + 1] = '=';
        i += 2;
        state.token = PUNCT;
        state.value = '/=';
      } else {
        masked[i] = '/';
        i += 1;
        state.token = PUNCT;
        state.value = '/';
      }
      continue;
    }

    if (isIdentifierStart(ch)) {
      const wordStart = i;
      while (i < source.length && isIdentifierPart(source[i])) i += 1;
      const word = source.slice(wordStart, i);
      markCodeRange(source, masked, wordStart, i);
      state.token = KW;
      state.value = word;
      continue;
    }

    if (isDigit(ch) || (ch === '.' && isDigit(source[i + 1]))) {
      i = readNumberLiteral(source, i);
      state.token = VALUE;
      state.value = '';
      continue;
    }

    if (ch === '(') {
      masked[i] = '(';
      const isControl = state.token === KW && KEYWORD_PAREN_CONTROLS.has(state.value);
      state.parenStack.push({ parenDepth: state.parenDepth + 1, isControl, lastToken: null });
      state.parenDepth += 1;
      i += 1;
      state.token = PUNCT;
      state.value = '(';
      continue;
    }

    if (ch === ')') {
      masked[i] = ')';
      let isControl = false;
      if (state.parenStack.length > 0) {
        const top = state.parenStack.pop();
        isControl = top.isControl;
      }
      state.parenDepth = Math.max(0, state.parenDepth - 1);
      i += 1;
      state.token = CLOSE_PAREN;
      state.value = isControl ? CONTROL_PAREN : '';
      continue;
    }

    if (ch === '{') {
      masked[i] = '{';
      state.braceDepth += 1;
      i += 1;
      state.token = PUNCT;
      state.value = '{';
      continue;
    }

    if (ch === '}') {
      masked[i] = '}';
      state.braceDepth = Math.max(0, state.braceDepth - 1);
      i += 1;
      state.token = CLOSE_BRACE;
      state.value = '';
      continue;
    }

    if (ch === '[') {
      masked[i] = '[';
      i += 1;
      state.token = PUNCT;
      state.value = '[';
      continue;
    }

    if (ch === ']') {
      masked[i] = ']';
      i += 1;
      state.token = CLOSE_BRACKET;
      state.value = '';
      continue;
    }

    if (ch === '+' || ch === '-') {
      if (source[i + 1] === ch) {
        masked[i] = ch;
        masked[i + 1] = ch;
        i += 2;
        const isPostfix = state.token === VALUE || state.token === CLOSE_PAREN || state.token === CLOSE_BRACKET || (state.token === KW && !KEYWORD_REGEX_OK.has(state.value));
        state.token = isPostfix ? VALUE : PUNCT;
        state.value = isPostfix ? '' : `${ch}${ch}`;
        continue;
      }
    }

    masked[i] = ch;
    i += 1;
    if (ch === '.' || ch === ',' || ch === ';' || ch === ':' || ch === '?' || ch === '=' || ch === '!' || ch === '~' || ch === '*' || ch === '%' || ch === '&' || ch === '|' || ch === '^' || ch === '<' || ch === '>') {
      state.token = PUNCT;
      state.value = ch;
      continue;
    }

    state.token = PUNCT;
    state.value = ch;
  }

  return i;
}

function readTemplateLiteral(source, masked, start) {
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      const next = skipEscapeSequence(source, i);
      blankRange(source, masked, i, next);
      i = next;
      continue;
    }
    if (ch === '`') return i + 1;
    if (ch === '$' && source[i + 1] === '{') {
      masked[i] = ' ';
      masked[i + 1] = ' ';
      const exprState = makeLexerState();
      exprState.braceDepth = 0;
      i = scanCodeTokens(source, masked, i + 2, exprState, true);
      continue;
    }
    masked[i] = isLineTerminator(ch) ? ch : ' ';
    i += 1;
  }
  return i;
}

export function scanCodeMask(source) {
  if (typeof source !== 'string') throw new TypeError('scanCodeMask: expected a source string');
  const masked = new Array(source.length).fill(' ');
  let start = 0;
  if (source.startsWith('#!')) {
    let end = 0;
    while (end < source.length && !isLineTerminator(source[end])) end += 1;
    blankRange(source, masked, 0, end);
    start = end;
  }
  scanCodeTokens(source, masked, start, makeLexerState(), false);
  return masked.join('');
}

const HEX_CHARS = /^[0-9a-fA-F]{4}$/;

function decodeIdentifierEscapes(text) {
  let firstEscape = text.indexOf('\\');
  while (firstEscape !== -1) {
    if (text[firstEscape + 1] === 'u' && text[firstEscape + 2] === '{') {
      const close = text.indexOf('}', firstEscape + 3);
      if (close !== -1) {
        const hex = text.slice(firstEscape + 3, close);
        if (hex.length > 0 && hex.length <= 6 && /^[0-9a-fA-F]+$/.test(hex)) {
          break;
        }
      }
    } else if (text[firstEscape + 1] === 'u' && HEX_CHARS.test(text.slice(firstEscape + 2, firstEscape + 6))) {
      break;
    }
    firstEscape = text.indexOf('\\', firstEscape + 1);
  }
  if (firstEscape === -1) return { text, offsets: null };

  let out = '';
  const offsets = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\' && text[i + 1] === 'u') {
      let cp = null;
      let end = -1;
      if (text[i + 2] === '{') {
        const close = text.indexOf('}', i + 3);
        if (close !== -1) {
          const hex = text.slice(i + 3, close);
          if (hex.length > 0 && hex.length <= 6 && /^[0-9a-fA-F]+$/.test(hex)) {
            cp = parseInt(hex, 16);
            end = close + 1;
          }
        }
      } else {
        const hex = text.slice(i + 2, i + 6);
        if (HEX_CHARS.test(hex)) {
          cp = parseInt(hex, 16);
          end = i + 6;
        }
      }
      if (cp !== null && cp <= 0x10ffff) {
        for (const unitCh of String.fromCodePoint(cp)) {
          out += unitCh;
          offsets.push(i);
        }
        i = end;
        continue;
      }
    }
    out += text[i];
    offsets.push(i);
    i += 1;
  }
  return { text: out, offsets };
}

export function stripCommentsAndStrings(source) {
  return scanCodeMask(source);
}

function computeLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\r') {
      if (source[i + 1] === '\n') i += 1;
      starts.push(i + 1);
    } else if (ch === '\n' || ch === ' ' || ch === ' ') {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineCol(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, col: offset - lineStarts[lo] + 1 };
}

const RE_EVAL = new RegExp(`\\b${'ev' + 'al'}\\s*\\(`, 'g');
const RE_NEW_FUNCTION = new RegExp(`\\bnew\\s+${'Func' + 'tion'}\\b`, 'g');
const RE_TEXT_DECODER = new RegExp(`\\b${'Text' + 'Decoder'}\\b`, 'g');
const RE_TEXT_ENCODER = new RegExp(`\\b${'Text' + 'Encoder'}\\b`, 'g');
const RE_WASM_STREAMING = new RegExp(`\\b(?:compile${'Streaming'}|instantiate${'Streaming'})\\b`, 'g');
const RE_DYNAMIC_IMPORT = /\bimport\s*\(/g;
const RE_INFLATE_SYNC = new RegExp(`\\b${'inflate' + 'Sync'}\\b`, 'g');
const RE_PAKO = new RegExp(`\\b${'pa' + 'ko'}\\b`, 'g');
const RE_GZIP_INFLATE_FN = new RegExp(`\\b${'inflate' + 'Gzip'}\\s*\\(`, 'g');
const RE_INFLATE_CALL = new RegExp(`\\b${'inflate'}\\s*\\(`, 'g');

function isPropertyAccessAt(masked, index) {
  let i = index - 1;
  while (i >= 0 && (masked[i] === ' ' || masked[i] === '\n' || masked[i] === '\r' || masked[i] === '\t')) i -= 1;
  return i >= 0 && masked[i] === '.';
}

function precedingNonSpaceWord(masked, index, skipDot = false) {
  let i = index - 1;
  while (i >= 0 && /\s/.test(masked[i])) i -= 1;
  if (skipDot && i >= 0 && masked[i] === '.') {
    i -= 1;
    while (i >= 0 && /\s/.test(masked[i])) i -= 1;
  }
  const end = i + 1;
  while (i >= 0 && isIdentifierPart(masked[i])) i -= 1;
  return masked.slice(i + 1, end);
}

function computeSnippet(source, lineStarts, line, masked, startOffset) {
  const lineStart = lineStarts[line - 1];
  let lineEnd = source.indexOf('\n', lineStart);
  if (lineEnd === -1) lineEnd = source.length;
  const lineText = source.slice(lineStart, lineEnd).replace(/\r/g, '').trimEnd();

  if (masked.slice(startOffset, startOffset + 6) === 'import') {
    const parenIdx = masked.indexOf('(', startOffset);
    const closeIdx = parenIdx !== -1 ? masked.indexOf(')', parenIdx) : -1;
    if (closeIdx !== -1 && closeIdx - startOffset <= 160) {
      return source.slice(startOffset, closeIdx + 1).replace(/\s+/g, ' ').slice(0, 160);
    }
  }
  return lineText.length > 240 ? `${lineText.slice(0, 240)}...` : lineText;
}

export function scanSourceText(sourceText, fileName = '<input>', options = {}) {
  if (typeof sourceText !== 'string') throw new TypeError('scanSourceText: sourceText must be a string');
  const policies = options.policies || buildRulePolicies(options);
  const rawMasked = scanCodeMask(sourceText);
  const decoded = decodeIdentifierEscapes(rawMasked);
  const masked = decoded.text;
  const offsets = decoded.offsets;
  const lineStarts = computeLineStarts(sourceText);
  const violations = [];
  const seen = new Set();

  const toOriginalOffset = (offset) => (offsets ? offsets[offset] : offset);

  const pushMatch = (rule, offset) => {
    const severity = policies.get(rule);
    if (!severity) return;
    const originalOffset = toOriginalOffset(offset);
    const { line, col } = offsetToLineCol(lineStarts, originalOffset);
    const key = `${rule}:${line}:${col}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({
      file: fileName,
      line,
      col,
      rule,
      severity,
      snippet: computeSnippet(sourceText, lineStarts, line, offsets ? rawMasked : masked, originalOffset),
    });
  };

  const runRegex = (rule, re, predicate) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(masked)) !== null) {
      if (!predicate || predicate(m.index, m[0])) pushMatch(rule, m.index);
    }
  };

  runRegex('no-eval', RE_EVAL, (idx) => !isPropertyAccessAt(masked, idx) || precedingNonSpaceWord(masked, idx, true) === 'globalThis');
  runRegex('no-new-function', RE_NEW_FUNCTION);
  runRegex('no-text-decoder', RE_TEXT_DECODER);
  runRegex('no-text-encoder', RE_TEXT_ENCODER);
  runRegex('no-wasm-streaming', RE_WASM_STREAMING);
  runRegex('no-dynamic-import', RE_DYNAMIC_IMPORT, (idx) => !isPropertyAccessAt(masked, idx));
  runRegex('no-runtime-inflate', RE_INFLATE_SYNC);
  runRegex('no-runtime-inflate', RE_PAKO);
  runRegex('no-runtime-inflate', RE_GZIP_INFLATE_FN);
  runRegex('no-runtime-inflate', RE_INFLATE_CALL, (idx) => {
    if (!isPropertyAccessAt(masked, idx)) return true;
    const owner = precedingNonSpaceWord(masked, idx, true);
    return owner === 'zlib';
  });

  violations.sort((a, b) => a.line - b.line || a.col - b.col || a.rule.localeCompare(b.rule));
  return violations;
}

function normalizeRelativePath(value) {
  return String(value).replace(/\\/g, '/').replace(/^\.\//, '');
}

function isFileAllowed(absFile, cwd, allowEntries) {
  if (allowEntries.length === 0) return false;
  const relCwd = normalizeRelativePath(path.relative(cwd, absFile));
  const absPosix = normalizeRelativePath(path.resolve(absFile));
  const base = path.basename(absFile);

  for (const raw of allowEntries) {
    const entry = normalizeRelativePath(raw).replace(/^\/+/, '');
    if (!entry) continue;
    const hasSlash = entry.includes('/');
    if (entry.includes('*')) {
      const escaped = entry.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*');
      const re = new RegExp(`^${escaped}$`);
      if (re.test(relCwd) || (!hasSlash && re.test(base))) return true;
      continue;
    }
    if (hasSlash) {
      if (relCwd === entry) return true;
      const absCandidate = normalizeRelativePath(path.resolve(cwd, entry));
      if (absCandidate === absPosix) return true;
    } else if (base === entry || relCwd === entry) {
      return true;
    }
  }
  return false;
}

function collectFilesFromTarget(target, cwd, extensions, out, seen, isExplicitFile = false) {
  const abs = path.resolve(cwd, target);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (err) {
    const e = new Error(`wx-ir-audit: target not found or unreadable: ${target} (${err.code || err.message})`);
    e.code = 'WX_AUDIT_TARGET_NOT_FOUND';
    throw e;
  }

  if (stat.isDirectory()) {
    const entries = fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      const child = path.join(abs, ent.name);
      if (ent.isDirectory()) {
        collectFilesFromTarget(child, cwd, extensions, out, seen, false);
      } else if (ent.isFile() && extensions.has(path.extname(ent.name).toLowerCase())) {
        const key = path.resolve(child);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(key);
        }
      }
    }
    return;
  }

  if (stat.isFile()) {
    if (isExplicitFile || extensions.has(path.extname(abs).toLowerCase())) {
      if (!seen.has(abs)) {
        seen.add(abs);
        out.push(abs);
      }
    }
  }
}

export function checkWxSources(options = {}) {
  if (typeof options === 'string' || Array.isArray(options)) {
    options = { inputs: typeof options === 'string' ? [options] : options };
  }
  const cwd = path.resolve(options.cwd || process.cwd());
  let inputs = options.inputs || options.files || options.paths || options.targets;
  if (inputs === undefined && options.input !== undefined) inputs = [options.input];
  if (inputs === undefined && options.dir) inputs = [options.dir];
  if (typeof inputs === 'string') inputs = [inputs];
  if (!Array.isArray(inputs) || inputs.length === 0) {
    const err = new Error('checkWxSources: expected non-empty inputs (file paths or directories)');
    err.code = 'WX_AUDIT_EMPTY_INPUT';
    throw err;
  }

  const extensions = new Set(
    (options.extensions || DEFAULT_EXTENSIONS).map((ext) => (ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`)),
  );
  const allowList = []
    .concat(options.allowFile || [])
    .concat(options.allowFiles || []);
  const allowEntries = allowList.map(String);

  const collected = [];
  const seen = new Set();
  for (const target of inputs) {
    if (typeof target !== 'string' || target.length === 0) {
      throw new TypeError('checkWxSources: each input must be a non-empty string path');
    }
    collectFilesFromTarget(target, cwd, extensions, collected, seen, true);
  }
  collected.sort((a, b) => a.localeCompare(b));

  const policies = buildRulePolicies(options);
  const summaryByRule = {};
  for (const rule of RULE_INFO) summaryByRule[rule.rule] = 0;

  const violations = [];
  let filesScanned = 0;
  let skippedFiles = 0;

  for (const absFile of collected) {
    if (isFileAllowed(absFile, cwd, allowEntries)) {
      skippedFiles += 1;
      continue;
    }
    filesScanned += 1;
    const source = fs.readFileSync(absFile, 'utf8');
    const relFile = normalizeRelativePath(path.relative(cwd, absFile)) || path.basename(absFile);
    const fileViolations = scanSourceText(source, relFile, { policies });
    for (const v of fileViolations) {
      summaryByRule[v.rule] = (summaryByRule[v.rule] || 0) + 1;
      violations.push(v);
    }
  }

  const errorCount = violations.reduce((acc, v) => acc + (v.severity === 'error' ? 1 : 0), 0);
  const warnCount = violations.length - errorCount;

  return {
    pass: errorCount === 0,
    filesScanned,
    skippedFiles,
    violations,
    summaryByRule,
    errorCount,
    warnCount,
    ruleSeverities: Object.fromEntries(policies.entries()),
  };
}

export function parseCheckWxSourcesArgs(argv) {
  if (!Array.isArray(argv)) throw new TypeError('argv must be an array');
  const options = {
    inputs: [],
    out: null,
    allowFiles: [],
    strict: false,
    warnOnly: false,
    ruleSeverities: {},
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string') throw new Error(`Invalid CLI argument at index ${i}`);
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--strict') {
      options.strict = true;
      continue;
    }
    if (arg === '--warn-only') {
      options.warnOnly = true;
      continue;
    }

    const eq = arg.indexOf('=');
    const flag = eq > 0 && arg.startsWith('--') ? arg.slice(0, eq) : arg;
    if (flag === '--out' || flag === '--allow-file' || flag === '--rules') {
      let value;
      if (eq > 0) value = arg.slice(eq + 1);
      else {
        value = argv[i + 1];
        i += 1;
      }
      if (typeof value !== 'string' || value.length === 0 || (value.startsWith('--') && value !== '--')) {
        throw new Error(`Option ${flag} requires a value`);
      }
      if (flag === '--out') options.out = value;
      else if (flag === '--allow-file') options.allowFiles.push(value);
      else if (flag === '--rules') {
        for (const pair of value.split(',')) {
          if (!pair) continue;
          const [rule, sev] = pair.split(':');
          options.ruleSeverities[rule] = sev || 'off';
        }
      }
      continue;
    }

    if (arg.startsWith('--') && flag !== '--') {
      throw new Error(`Unknown option: ${arg}`);
    }
    options.inputs.push(arg);
  }

  return options;
}

export function usageText() {
  return [
    'Usage:',
    '  node tools/wx-ir-audit/check-wx-sources.mjs <dir|file>... [options]',
    '',
    'Options:',
    '  --out <path.json>          Write structured JSON report to file',
    '  --allow-file <relPath>     Exclude a known platform shim file (repeatable; exact path or basename)',
    '  --strict                   Promote warn-severity rules (no-wasm-streaming) to error',
    '  --warn-only                Downgrade all rules to warn (report still emitted; exit 0)',
    '  --rules r:sev,...          Override per-rule severity (error|warn|off)',
    '  -h, --help                 Show this help',
    '',
    'Rules and default severity:',
    ...RULE_INFO.map((r) => `  ${r.rule.padEnd(21)} ${r.severity.padEnd(6)} ${r.label}`),
    '',
    'Exit codes:',
    '  0  no error-severity violations',
    '  1  one or more error-severity violations found',
    '  2  invalid CLI arguments or input path errors',
  ].join('\n');
}

export function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const cwd = io.cwd || process.cwd();

  let opts;
  try {
    opts = parseCheckWxSourcesArgs(argv);
  } catch (err) {
    stderr.write(`[wx-ir-audit] CLI error: ${err.message}\n${usageText()}\n`);
    return EXIT_USAGE_ERROR;
  }

  if (opts.help) {
    stdout.write(`${usageText()}\n`);
    return EXIT_CLEAN;
  }

  if (opts.inputs.length === 0) {
    stderr.write(`[wx-ir-audit] error: at least one file or directory input is required\n\n${usageText()}\n`);
    return EXIT_USAGE_ERROR;
  }

  if (opts.warnOnly) {
    for (const rule of RULE_INFO) {
      if (opts.ruleSeverities[rule.rule] === undefined) opts.ruleSeverities[rule.rule] = 'warn';
    }
  }

  let report;
  try {
    report = checkWxSources({
      inputs: opts.inputs,
      cwd,
      allowFiles: opts.allowFiles,
      strict: opts.strict,
      ruleSeverities: opts.ruleSeverities,
    });
  } catch (err) {
    stderr.write(`[wx-ir-audit] input error: ${err.message}\n`);
    return EXIT_USAGE_ERROR;
  }

  if (opts.out) {
    try {
      const outAbs = path.resolve(cwd, opts.out);
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } catch (err) {
      stderr.write(`[wx-ir-audit] failed to write --out ${opts.out}: ${err.message}\n`);
      return EXIT_USAGE_ERROR;
    }
  }

  for (const v of report.violations) {
    const level = v.severity === 'error' ? 'ERROR' : 'WARN ';
    stdout.write(`${v.file}:${v.line}:${v.col} ${level} [${v.rule}] ${v.snippet}\n`);
  }
  stdout.write(`[wx-ir-audit] ${report.pass ? 'PASS' : 'FAIL'}: filesScanned=${report.filesScanned}, skipped=${report.skippedFiles}, errors=${report.errorCount}, warnings=${report.warnCount}\n`);

  return report.pass ? EXIT_CLEAN : EXIT_VIOLATIONS;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath && invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = runCli(process.argv.slice(2));
}
