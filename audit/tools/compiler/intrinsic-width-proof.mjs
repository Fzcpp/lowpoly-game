import { parseSelector, splitSelectorListText } from '../css-state-compiler/selector-ast.mjs';
import { compileSelectorList } from '../css-state-compiler/state-conditions.mjs';

export const INTRINSIC_WIDTH_PROOF_VERSION = 'intrinsic-width-proof-2';

export const INTRINSIC_WIDTH_REASON_CODES = Object.freeze({
  NOT_TEXT_SLOT: 'not-text-slot',
  NO_STYLE_CONTEXT: 'no-style-context',
  INVALID_STYLE_CONTEXT: 'invalid-style-context',
  FIXED_PX_BLOCK_WIDTH: 'fixed-px-block-width',
  FLEX_FIXED_BASIS_MIN_ZERO: 'flex-fixed-basis-min-zero',
  FLEX_FIXED_PX_WIDTH_LOCKED: 'flex-fixed-px-width-locked',
  ANCESTOR_100_PERCENT_CHAIN: 'ancestor-100-percent-chain',
  MIN_MAX_PX_LOCK: 'min-max-px-lock',
  DISPLAY_CONTENTS: 'display-contents',
  DISPLAY_NONE: 'display-none',
  DISPLAY_UNRESOLVED: 'display-unresolved',
  DISPLAY_UNPROVEN_TYPE: 'display-unproven-type',
  INLINE_NON_BLOCKIFIED: 'inline-non-blockified',
  SHRINK_TO_FIT: 'shrink-to-fit',
  MAX_WIDTH_LESS_THAN_WIDTH: 'max-width-less-than-width',
  FLEX_ITEM_AUTO_MIN_WIDTH: 'flex-item-auto-min-width',
  FLEX_ITEM_SHRINKABLE: 'flex-item-shrinkable',
  FLEX_ITEM_UNPROVEN_FLEX: 'flex-item-unproven-flex',
  FLEX_ITEM_PARENT_UNPROVEN: 'flex-item-parent-unproven',
  FLEX_BASIS_CONTENT_DEPENDENT: 'flex-basis-content-dependent',
  GRID_ITEM_AUTO_MIN_WIDTH: 'grid-item-auto-min-width',
  GRID_TRACK_WIDTH_UNPROVEN: 'grid-track-width-unproven',
  PERCENTAGE_UNPROVEN_CONTAINING_BLOCK: 'percentage-unproven-containing-block',
  WIDTH_AUTO: 'width-auto',
  WIDTH_INTRINSIC_KEYWORD: 'width-intrinsic-keyword',
  WIDTH_NON_PX_LENGTH: 'width-non-px-length',
  WIDTH_UNRESOLVED_EXPRESSION: 'width-unresolved-expression',
  MIN_WIDTH_INTRINSIC_OR_AUTO: 'min-width-intrinsic-or-auto',
  MIN_MAX_CONFLICT: 'min-max-conflict',
  BOX_MODEL_UNPROVEN: 'box-sizing-padding-border-unproven',
  WRITING_MODE_VERTICAL: 'writing-mode-vertical',
  PSEUDO_ELEMENT_SLOT: 'pseudo-element-slot',
  TEXT_STATE_PSEUDO_UNSAFE: 'text-state-pseudo-unsafe',
  WHITE_SPACE_WRAP_UNFIXED_LINES: 'white-space-wrap-unfixed-line-count',
  OVERFLOW_VISIBLE_NO_CONTAIN: 'overflow-visible-no-contain',
  MARGIN_UNSAFE: 'margin-auto-or-negative-unsafe',
  POSITION_CONSTRAINT_UNSAFE: 'position-constraint-unsafe',
  ANCESTOR_CHAIN_UNPROVEN: 'ancestor-chain-unproven',
  ANCESTOR_CYCLE: 'ancestor-chain-cycle',
  CONDITIONAL_CSS_UNRESOLVED: 'conditional-css-unresolved',
  UNSAFE_RULE_SELECTOR: 'unsafe-rule-selector',
  UNSAFE_WIDTH_RULE_SELECTOR: 'unsafe-width-rule-selector',
  SELECTOR_UNCERTAIN_WIDTH_RULE: 'selector-uncertain-width-rule',
  UNPROVEN_WIDTH: 'intrinsic-width-unproven',
});

const PX_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))px$/i;
const NUM_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))$/;
const NON_PX_UNIT_RE = /(?:\d|\.\d)(?:em|rem|vw|vh|vmin|vmax|ch|ex|cap|ic|lh|rlh|cm|mm|q|in|pt|pc|svw|svh|lvw|lvh|dvw|dvh)\b/i;
const INTRINSIC_WIDTH_KEYWORDS = new Set([
  'auto', 'fit-content', 'max-content', 'min-content', 'stretch', 'fill-available',
  '-webkit-fill-available', '-moz-fit-content', '-moz-max-content', '-moz-min-content',
]);
const GLOBAL_KEYWORDS = new Set(['initial', 'unset', 'inherit', 'revert', 'revert-layer']);
const CLIP_OVERFLOW = new Set(['hidden', 'clip', 'scroll', 'auto', 'overlay']);
const NO_WRAP_WHITE_SPACES = new Set(['nowrap', 'pre']);
const CONTAIN_WIDTH_TOKENS = new Set(['strict', 'content', 'size', 'inline-size']);
const ABSOLUTE_POSITIONS = new Set(['absolute', 'fixed']);
const PROVEN_DISPLAY_TYPES = new Set(['block', 'inline-block', 'flow-root', 'flex', 'inline-flex', 'grid', 'inline-grid']);

// Only explicit block-level HTML tags get UA display:block. Everything else (inline elements,
// unknown tags, and custom elements like <score-badge>) defaults to UA display:inline.
const UA_BLOCK_TAGS = new Set([
  'html', 'body', 'div', 'p', 'section', 'article', 'header', 'footer', 'main', 'nav', 'aside',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'form', 'fieldset', 'legend', 'figure', 'figcaption', 'blockquote', 'pre', 'hr',
  'details', 'summary', 'address', 'center', 'dir', 'menu',
]);
const UA_SPECIAL_DISPLAY = Object.freeze({
  table: 'table',
  thead: 'table-header-group',
  tbody: 'table-row-group',
  tfoot: 'table-footer-group',
  tr: 'table-row',
  td: 'table-cell',
  th: 'table-cell',
  caption: 'table-caption',
  colgroup: 'table-column-group',
  col: 'table-column',
  // Form controls (input/button/select/textarea) are replaced elements whose intrinsic sizing is
  // engine-specific: intentionally omitted here so they fall back to conservative UA 'inline'.
});

const WIDTH_RELEVANT_PROPS = new Set([
  'width', 'min-width', 'max-width', 'box-sizing', 'display', 'position',
  'flex', 'flex-grow', 'flex-shrink', 'flex-basis', 'flex-direction', 'flex-wrap',
  'grid-template-columns', 'grid-template-rows', 'grid-auto-columns', 'grid-auto-rows',
  'grid-column', 'grid-column-start', 'grid-column-end', 'grid-area', 'grid-auto-flow', 'justify-self', 'justify-items',
  'height', 'min-height', 'max-height',
  'padding', 'padding-left', 'padding-right', 'padding-top', 'padding-bottom',
  'margin', 'margin-left', 'margin-right', 'margin-top', 'margin-bottom',
  'border', 'border-left', 'border-right', 'border-width',
  'border-left-width', 'border-right-width', 'border-left-style', 'border-right-style',
  'left', 'right',
]);

const SHORTHAND_PROPS = new Set(['padding', 'margin', 'border', 'border-left', 'border-right', 'border-width', 'flex', 'grid-column']);

const TRACKED_PROPERTIES = new Set([
  ...WIDTH_RELEVANT_PROPS,
  'overflow', 'overflow-x', 'overflow-y', 'white-space', 'writing-mode', 'direction', 'contain', 'float', 'table-layout',
  'align-items', 'align-self',
]);

function isPlainObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normalizePropName(name) {
  const s = String(name).trim();
  if (s.startsWith('--')) return s;
  return s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

function normVal(v) {
  return String(v).trim().toLowerCase().replace(/\s+/g, ' ');
}

function stripComments(text) {
  return String(text).replace(/\/\*[\s\S]*?\*\//g, ' ');
}

function splitTopLevel(text, sep) {
  const out = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') paren += 1;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === sep && paren === 0 && bracket === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

function splitWhitespaceTopLevel(text) {
  const out = [];
  let cur = '';
  let paren = 0;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\') { i += 1; if (i < text.length) cur += text[i]; }
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(') paren += 1;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    if (paren === 0 && /\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function isUnitlessZeroToken(tok) {
  if (typeof tok === 'number') return tok === 0;
  const s = String(tok).trim();
  if (!NUM_RE.test(s)) return false;
  return Number(s) === 0;
}

// Strict CSS <length>: '150px' or unitless numeric zero only. Unitless non-zero (e.g. 150) is invalid CSS.
function parsePxStrict(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number') return raw === 0 ? 0 : null;
  const s = String(raw).trim().toLowerCase();
  if (s === '') return null;
  if (isUnitlessZeroToken(s)) return 0;
  const m = s.match(PX_RE);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function isFlexFactorToken(tok) {
  return NUM_RE.test(String(tok).trim()) && Number(tok) >= 0;
}

function isValidBasisToken(tok) {
  const t = normVal(tok);
  if (t === 'auto' || t === 'content' || t === 'max-content' || t === 'min-content' || t === 'fit-content') return true;
  if (/(?:var|env|calc|min|max|clamp)\s*\(/i.test(t)) return true;
  if (t.endsWith('%')) {
    const n = Number(t.slice(0, -1));
    return t.slice(0, -1).match(NUM_RE) !== null && Number.isFinite(n);
  }
  return parsePxStrict(t) !== null;
}

// Strictly expand a CSS `flex` shorthand per CSS Flexbox §7.1.1; returns null when the shorthand is syntactically invalid
// (invalid declarations are dropped whole by browsers, so no flex-* sub-property is written).
function expandFlexShorthandValue(rawValue) {
  const v = normVal(rawValue);
  if (v === 'none') return [['flex-grow', '0'], ['flex-shrink', '0'], ['flex-basis', 'auto']];
  if (v === 'auto') return [['flex-grow', '1'], ['flex-shrink', '1'], ['flex-basis', 'auto']];
  if (v === 'initial') return [['flex-grow', '0'], ['flex-shrink', '1'], ['flex-basis', 'auto']];
  if (v === 'inherit' || v === 'unset' || v === 'revert' || v === 'revert-layer') {
    return [['flex-grow', v], ['flex-shrink', v], ['flex-basis', v]];
  }
  const tokens = splitWhitespaceTopLevel(v);
  if (tokens.length < 1 || tokens.length > 3) return null;

  let grow = null;
  let shrink = '1';
  let basis = null;

  if (isFlexFactorToken(tokens[0])) {
    grow = tokens[0];
    let idx = 1;
    if (idx < tokens.length && isFlexFactorToken(tokens[idx])) {
      shrink = tokens[idx];
      idx += 1;
      if (idx < tokens.length) {
        // After two flex factors, a unitless 0 is a valid <length> basis (0px).
        if (isUnitlessZeroToken(tokens[idx])) basis = '0px';
        else if (isValidBasisToken(tokens[idx])) basis = tokens[idx];
        else return null;
        idx += 1;
      } else {
        basis = '0%';
      }
    } else {
      // Single flex factor: flex: 2 -> 2 1 0%.
      if (idx < tokens.length) {
        if (isUnitlessZeroToken(tokens[idx])) return null; // bare zero after one factor without second factor ambiguity avoided? CSS treats non-preceded-by-two-factors unitless zero as flex factor, handled above since '0' is factor
        if (isValidBasisToken(tokens[idx])) basis = tokens[idx];
        else return null;
        idx += 1;
      }
      if (basis === null) basis = '0%';
    }
    if (idx !== tokens.length) return null;
    return [['flex-grow', grow], ['flex-shrink', shrink], ['flex-basis', basis]];
  }

  // Single flex-basis token only (e.g. flex: 150px): grow 1, shrink 1, basis <token>.
  if (tokens.length !== 1) return null;
  if (!isValidBasisToken(tokens[0])) return null;
  basis = isUnitlessZeroToken(tokens[0]) ? '0px' : tokens[0];
  return [['flex-grow', '1'], ['flex-shrink', '1'], ['flex-basis', basis]];
}

function isValidLengthOrPercentOrKeywordValue(value, keywords) {
  const v = normVal(value);
  if (keywords && keywords.has(v)) return true;
  if (/(?:var|env|calc|min|max|clamp)\s*\(/i.test(v)) return true;
  if (v.endsWith('%')) {
    const body = v.slice(0, -1);
    return NUM_RE.test(body) && Number.isFinite(Number(body));
  }
  return parsePxStrict(v) !== null;
}

function expandShorthands(list) {
  const out = [];
  const pushProp = (prop, value, important) => {
    if (TRACKED_PROPERTIES.has(prop) && value !== undefined && value !== null) {
      out.push({ prop, value: String(value).trim(), important: Boolean(important) });
    }
  };
  for (const item of list) {
    const { prop, value, important } = item;
    if (prop === 'padding' || prop === 'margin') {
      const t = splitWhitespaceTopLevel(value);
      const kws = prop === 'margin' ? new Set(['auto']) : new Set(['auto']);
      if (t.length >= 1 && t.length <= 4 && t.every((tok) => isValidLengthOrPercentOrKeywordValue(tok, kws))) {
        const top = t[0];
        const right = t.length > 1 ? t[1] : t[0];
        const bottom = t.length > 2 ? t[2] : t[0];
        const left = t.length > 3 ? t[3] : right;
        pushProp(`${prop}-left`, left, important);
        pushProp(`${prop}-right`, right, important);
        pushProp(`${prop}-top`, top, important);
        pushProp(`${prop}-bottom`, bottom, important);
      }
    } else if (prop === 'border-width') {
      const t = splitWhitespaceTopLevel(value);
      if (t.length >= 1 && t.length <= 4 && t.every((tok) => isValidLengthOrPercentOrKeywordValue(tok, new Set(['thin', 'medium', 'thick'])))) {
        const left = t.length > 3 ? t[3] : (t[1] !== undefined ? t[1] : t[0]);
        const right = t.length > 1 ? t[1] : t[0];
        pushProp('border-left-width', left, important);
        pushProp('border-right-width', right, important);
      }
    } else if (prop === 'border' || prop === 'border-left' || prop === 'border-right') {
      const sides = prop === 'border' ? ['left', 'right'] : [prop.slice(7)];
      const tokens = splitWhitespaceTopLevel(value);
      for (const side of sides) {
        let widthSet = false;
        let styleNone = false;
        for (const tok of tokens) {
          if (parsePxStrict(tok) !== null || /^(?:thin|medium|thick)$/i.test(tok)) {
            pushProp(`border-${side}-width`, tok, important);
            widthSet = true;
          } else if (/^(?:none|hidden)$/i.test(tok)) {
            styleNone = true;
          }
        }
        if (!widthSet && styleNone) pushProp(`border-${side}-width`, '0px', important);
      }
    } else if (prop === 'flex') {
      const expanded = expandFlexShorthandValue(value);
      if (expanded) {
        for (const [ep, ev] of expanded) pushProp(ep, ev, important);
      }
      // Invalid `flex` declarations (e.g. `flex: 0 0 150`) are ignored whole, matching CSS error recovery.
    } else if (prop === 'grid-column') {
      const parts = value.split('/').map((s) => s.trim());
      if (parts[0]) pushProp('grid-column-start', parts[0], important);
      if (parts.length > 1 && parts[1]) pushProp('grid-column-end', parts[1], important);
    } else {
      pushProp(prop, value, important);
    }
  }
  return out;
}

export function parseDeclarations(input) {
  const list = [];
  const push = (propRaw, valRaw) => {
    const prop = normalizePropName(propRaw);
    if (!prop || prop.startsWith('--')) return;
    if (!TRACKED_PROPERTIES.has(prop) && !SHORTHAND_PROPS.has(prop)) return;
    let value = stripComments(String(valRaw == null ? '' : valRaw)).trim();
    let important = false;
    if (/!\s*important\s*$/i.test(value)) {
      important = true;
      value = value.replace(/!\s*important\s*$/i, '').trim();
    }
    if (!value) return;
    value = value.replace(/\s+/g, ' ');

    // CSS Values error recovery: unitless non-zero <length> values are invalid and the declaration is dropped.
    // (Integers such as grid line numbers or flex factors are unitless by grammar and are exempt.)
    const LENGTH_PROPS = new Set([
      'width', 'min-width', 'max-width', 'height', 'min-height', 'max-height',
      'padding-left', 'padding-right', 'padding-top', 'padding-bottom', 'padding',
      'margin-left', 'margin-right', 'margin-top', 'margin-bottom', 'margin',
      'border-left-width', 'border-right-width', 'border-width', 'left', 'right',
    ]);
    if (LENGTH_PROPS.has(prop) && NUM_RE.test(value) && Number(value) !== 0) {
      return;
    }
    if (prop === 'flex-grow' || prop === 'flex-shrink') {
      if (!NUM_RE.test(value) && !GLOBAL_KEYWORDS.has(normVal(value))) return;
    }
    list.push({ prop, value, important });
  };

  if (input == null) return expandShorthands(list);
  if (typeof input === 'string') {
    for (const chunk of splitTopLevel(stripComments(input), ';')) {
      let depth = 0;
      let colon = -1;
      for (let i = 0; i < chunk.length; i += 1) {
        if (chunk[i] === '(') depth += 1;
        else if (chunk[i] === ')') depth = Math.max(0, depth - 1);
        else if (chunk[i] === ':' && depth === 0) { colon = i; break; }
      }
      if (colon > 0) push(chunk.slice(0, colon), chunk.slice(colon + 1));
    }
    return expandShorthands(list);
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      if (Array.isArray(item) && item.length >= 2) push(item[0], item[1]);
      else if (isPlainObj(item)) {
        for (const [k, v] of Object.entries(item)) {
          if (v !== undefined && v !== null && (typeof v !== 'object' || v.value !== undefined)) {
            push(k, isPlainObj(v) ? v.value : v);
          }
        }
      }
    }
    return expandShorthands(list);
  }
  if (typeof input.getPropertyValue === 'function') {
    const seen = new Set();
    const len = Number.isInteger(input.length) ? input.length : 0;
    for (let i = 0; i < len; i += 1) {
      const p = input[i];
      if (typeof p === 'string') seen.add(p);
    }
    for (const p of TRACKED_PROPERTIES) seen.add(p);
    for (const p of seen) {
      const v = input.getPropertyValue(p);
      if (v) {
        const imp = typeof input.getPropertyPriority === 'function' && input.getPropertyPriority(p) === 'important';
        push(p, imp ? `${v} !important` : v);
      }
    }
    return expandShorthands(list);
  }
  if (isPlainObj(input)) {
    for (const [k, v] of Object.entries(input)) {
      if (v === undefined || v === null) continue;
      if (isPlainObj(v) && v.value !== undefined) {
        const imp = v.important === true || /!\s*important\s*$/i.test(String(v.value));
        push(k, imp && !/!\s*important\s*$/i.test(String(v.value)) ? `${v.value} !important` : String(v.value));
      } else if (typeof v !== 'object') {
        push(k, v);
      }
    }
  }
  return expandShorthands(list);
}

function classifyLength(raw, defaultValue) {
  const v = raw === undefined || raw === '' ? defaultValue : normVal(raw);
  if (v === 'initial' || v === 'unset' || v === 'revert' || v === 'revert-layer') return { kind: 'keyword', value: defaultValue, raw: v };
  if (/(?:var|env|calc|min|max|clamp)\s*\(/i.test(v)) return { kind: 'unresolved', value: v, raw: v };
  if (v.endsWith('%')) {
    const body = v.slice(0, -1);
    const num = Number(body);
    return NUM_RE.test(body) && Number.isFinite(num) ? { kind: 'percent', value: num, raw: v } : { kind: 'unknown', value: v, raw: v };
  }
  if (INTRINSIC_WIDTH_KEYWORDS.has(v)) return { kind: 'keyword', value: v, raw: v };
  if (v === 'none') return { kind: 'none', value: v, raw: v };
  if (NON_PX_UNIT_RE.test(v)) return { kind: 'non-px', value: v, raw: v };
  if (v === 'inherit') return { kind: 'keyword', value: 'inherit', raw: v };
  const px = parsePxStrict(v);
  if (px !== null) return { kind: 'px', value: px, raw: v };
  return { kind: 'unknown', value: v, raw: v };
}

function maxSpecificityList(chains) {
  let best = [0, 0, 0];
  if (!Array.isArray(chains)) return best;
  for (const chain of chains) {
    const s = chainSpecificity(chain);
    if (s[0] > best[0] || (s[0] === best[0] && (s[1] > best[1] || (s[1] === best[1] && s[2] > best[2])))) best = s;
  }
  return best;
}

function compoundSpecificity(comp) {
  let a = 0;
  let b = 0;
  let c = 0;
  if (comp.id) a += 1;
  b += comp.classes.length + comp.attributes.length;
  if (comp.tag && comp.tag !== '*') c += 1;
  c += comp.pseudoElements.length;
  for (const p of comp.pseudoClasses || []) {
    const name = p.name;
    if (name === 'where') continue; // :where() and its arguments contribute zero specificity
    if (name === 'is' || name === 'not' || name === 'has') {
      // Pseudo-class itself does NOT count; specificity is max of argument selector list.
      const s = maxSpecificityList(p.selectors);
      a += s[0]; b += s[1]; c += s[2];
      continue;
    }
    b += 1; // ordinary pseudo-class (:hover, :nth-child(...), etc.)
  }
  return [a, b, c];
}

function chainSpecificity(chain) {
  const out = [0, 0, 0];
  for (let i = 0; i < chain.length; i += 2) {
    const s = compoundSpecificity(chain[i]);
    out[0] += s[0]; out[1] += s[1]; out[2] += s[2];
  }
  return out;
}

function compareCand(a, b) {
  if (a.important !== b.important) return a.important ? 1 : -1;
  if (a.layer !== b.layer) {
    const rank = (l) => (l === 'inline' ? 3 : l === 'computed' ? 2 : 1);
    const ra = rank(a.layer);
    const rb = rank(b.layer);
    if (ra !== rb) return ra - rb;
  }
  for (let i = 0; i < 3; i += 1) {
    if (a.specificity[i] !== b.specificity[i]) return a.specificity[i] - b.specificity[i];
  }
  return a.order - b.order;
}

const KNOWN_SIMPLE_PSEUDOS = new Set([
  'not', 'is', 'where', 'nth-child', 'nth-last-child',
  'first-child', 'last-child', 'only-child', 'first-of-type', 'last-of-type', 'only-of-type',
  'empty', 'root',
  'hover', 'active', 'focus', 'focus-visible', 'focus-within',
  'checked', 'indeterminate', 'required', 'optional', 'valid', 'invalid',
  'read-only', 'read-write', 'link', 'visited', 'target',
  'in-range', 'out-of-range', 'default', 'enabled', 'disabled',
]);

function chainHasUnsupportedPseudo(chain) {
  for (let i = 0; i < chain.length; i += 2) {
    const comp = chain[i];
    for (const p of comp.pseudoClasses || []) {
      if (!KNOWN_SIMPLE_PSEUDOS.has(p.name)) return true;
    }
  }
  return false;
}

function chainHasTextStatePseudo(chain) {
  const comps = chain.filter((_, idx) => idx % 2 === 0);
  const last = comps[comps.length - 1];
  if (!last) return false;
  for (const pe of last.pseudoElements || []) {
    if (pe === 'first-line' || pe === 'first-letter') return true;
  }
  for (const p of last.pseudoClasses || []) {
    if (p.name === 'empty') return true;
  }
  return false;
}

function parseSingleBranchSelector(branch) {
  try {
    const ast = parseSelector(branch);
    const compiled = compileSelectorList(branch, { collectErrors: true });
    const chainAst = ast.selectors && ast.selectors.length === 1 ? ast.selectors[0] : null;
    const cond = compiled.conditions && compiled.conditions.length === 1 ? compiled.conditions[0] : null;
    if (!chainAst || !cond) {
      return { ok: false, error: 'selector branch did not compile to exactly one plain element condition', unsupportedFeature: compiled.unsupported && compiled.unsupported[0] && compiled.unsupported[0].feature };
    }
    if (chainAst.length > 0 && chainAst[chainAst.length - 1].pseudoElements && chainAst[chainAst.length - 1].pseudoElements.length > 0) {
      return { ok: true, pseudoElementOnly: true };
    }
    if (chainHasUnsupportedPseudo(chainAst)) {
      return { ok: false, error: 'selector branch uses unsupported pseudo-class outside static subset' };
    }
    return { ok: true, cond, chainAst, specificity: chainSpecificity(chainAst), hasTextStatePseudo: chainHasTextStatePseudo(chainAst) };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

export function parseStylesheetText(cssText) {
  const clean = stripComments(String(cssText || '').replace(/\r\n?/g, '\n'));
  const rules = [];
  let nonFlat = false;
  let pos = 0;
  const skipWs = (i) => {
    while (i < clean.length && /\s/.test(clean[i])) i += 1;
    return i;
  };
  while (pos < clean.length) {
    pos = skipWs(pos);
    if (pos >= clean.length) break;
    if (clean[pos] === '@') {
      nonFlat = true;
      let i = pos;
      let depth = 0;
      let quote = '';
      while (i < clean.length) {
        const ch = clean[i];
        if (quote) {
          if (ch === '\\') i += 1;
          else if (ch === quote) quote = '';
          i += 1;
          continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '{') { depth += 1; break; }
        else if (ch === ';' && depth === 0) break;
        i += 1;
      }
      if (clean[i] === '{') {
        let d = 1;
        i += 1;
        while (i < clean.length && d > 0) {
          if (clean[i] === '{') d += 1;
          else if (clean[i] === '}') d -= 1;
          i += 1;
        }
        pos = i;
      } else {
        pos = i + 1;
      }
      continue;
    }
    const open = clean.indexOf('{', pos);
    if (open === -1) break;
    const selector = clean.slice(pos, open).trim();
    let d = 1;
    let i = open + 1;
    while (i < clean.length && d > 0) {
      if (clean[i] === '{') d += 1;
      else if (clean[i] === '}') d -= 1;
      i += 1;
    }
    const body = clean.slice(open + 1, d === 0 ? i - 1 : i);
    if (selector) rules.push({ selector, declarations: body });
    pos = i;
  }
  return { rules, nonFlat };
}

function hasWidthRelevantDeclarations(declSource) {
  const decls = parseDeclarations(declSource);
  for (const d of decls) {
    if (WIDTH_RELEVANT_PROPS.has(d.prop)) return true;
  }
  return false;
}

function normalizeRuleList(ctx, opts) {
  const entries = [];
  let nonFlat = false;
  let sawStyleSheet = false;
  const sources = [];
  const pushSource = (src) => {
    if (src === undefined || src === null) return;
    sources.push(src);
  };
  pushSource(ctx.rules);
  pushSource(ctx.styleRules);
  if (ctx.styleSheet != null) {
    sawStyleSheet = true;
    if (Array.isArray(ctx.styleSheet)) pushSource(ctx.styleSheet);
    else if (isPlainObj(ctx.styleSheet) && Array.isArray(ctx.styleSheet.rules)) pushSource(ctx.styleSheet.rules);
    else nonFlat = true;
  }
  if (ctx.stylesheet != null) {
    sawStyleSheet = true;
    if (Array.isArray(ctx.stylesheet)) pushSource(ctx.stylesheet);
    else if (isPlainObj(ctx.stylesheet) && Array.isArray(ctx.stylesheet.rules)) pushSource(ctx.stylesheet.rules);
    else nonFlat = true;
  }
  if (Array.isArray(ctx.stylesheets)) {
    for (const sh of ctx.stylesheets) {
      sawStyleSheet = true;
      if (Array.isArray(sh)) pushSource(sh);
      else if (isPlainObj(sh) && Array.isArray(sh.rules)) pushSource(sh.rules);
      else nonFlat = true;
    }
  }
  if (typeof ctx.cssText === 'string' && ctx.cssText.trim()) pushSource(ctx.cssText);
  if (typeof ctx.css === 'string' && ctx.css.trim()) pushSource(ctx.css);
  pushSource(opts.rules);
  pushSource(opts.styleRules);
  if (typeof opts.cssText === 'string' && opts.cssText.trim()) pushSource(opts.cssText);

  let order = 0;
  for (const src of sources) {
    if (typeof src === 'string') {
      const parsed = parseStylesheetText(src);
      if (parsed.nonFlat) nonFlat = true;
      for (const r of parsed.rules) entries.push({ ...r, _order: order++ });
    } else if (Array.isArray(src)) {
      for (const r of src) {
        if (!isPlainObj(r)) { nonFlat = true; continue; }
        if ((r.type !== undefined && r.type !== 1 && r.type !== 'style') || r.atRule || r.media || r.supports || r.container || r.conditionText || r.layer) {
          nonFlat = true;
          continue;
        }
        entries.push({ ...r, _order: order++ });
      }
    } else if (isPlainObj(src)) {
      if (src.selector !== undefined || src.selectorText !== undefined) {
        entries.push({ ...src, _order: order++ });
      } else {
        for (const [sel, decls] of Object.entries(src)) {
          entries.push({ selector: sel, declarations: decls, _order: order++ });
        }
      }
    }
  }

  const branchCache = new Map();
  const flatRules = [];
  const unprovenWidthRules = [];

  for (const r of entries) {
    const selRaw = r.selector !== undefined ? r.selector : r.selectorText;
    if (selRaw === undefined || selRaw === null) continue;
    const selText = String(selRaw).trim();
    if (!selText) continue;
    const declSource = r.declarations !== undefined ? r.declarations : (r.style !== undefined ? r.style : (r.cssText !== undefined ? r.cssText : null));
    if (declSource == null) continue;
    const affectsWidth = hasWidthRelevantDeclarations(declSource);

    for (const branch of splitSelectorListText(selText)) {
      if (!branch) continue;
      if (!branchCache.has(branch)) branchCache.set(branch, parseSingleBranchSelector(branch));
      const parsed = branchCache.get(branch);
      if (parsed.pseudoElementOnly) {
        // Pseudo-element rules style the pseudo-element box, never the element's own box width.
        continue;
      }
      if (!parsed.ok) {
        if (affectsWidth) unprovenWidthRules.push(`${branch} (${parsed.error})`);
        continue;
      }
      flatRules.push({
        branchSelector: branch,
        declSource,
        order: r._order,
        parsed,
        affectsWidth,
      });
    }
  }

  return {
    flatRules,
    nonFlat: nonFlat && opts.allowNonFlatCss !== true,
    sawStyleSheet: sawStyleSheet || entries.length > 0 || sources.length > 0,
    unprovenWidthRules,
  };
}

function readNodeStringsPool(ctx, slot) {
  const raw = ctx && ctx.strings !== undefined ? ctx.strings
    : (slot && slot.strings !== undefined ? slot.strings : null);
  if (!raw) return null;
  if (Array.isArray(raw)) return raw;
  return null;
}

function tagOfNode(node, stringsPool) {
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node) || ArrayBuffer.isView(node)) {
    if (stringsPool && node[1] !== undefined && stringsPool[node[1]] !== undefined) return String(stringsPool[node[1]]).toLowerCase();
    return '';
  }
  let raw;
  if (node.tag !== undefined) raw = node.tag;
  else if (node.tagName !== undefined) raw = node.tagName;
  else if (node.nodeName !== undefined) raw = node.nodeName;
  else if (node.tagStrIdx !== undefined && stringsPool && stringsPool[node.tagStrIdx] !== undefined) raw = stringsPool[node.tagStrIdx];
  if (raw === undefined || raw === null) return '';
  const s = String(raw).toLowerCase().trim();
  if (s === '#text' || s === '#document' || s === '#comment') return '';
  return s;
}

function uaDefaultDisplayForTag(tag) {
  if (!tag) return 'inline';
  if (UA_BLOCK_TAGS.has(tag)) return 'block';
  if (Object.prototype.hasOwnProperty.call(UA_SPECIAL_DISPLAY, tag)) return UA_SPECIAL_DISPLAY[tag];
  return 'inline';
}

function normalizeClasses(node, stringsPool) {
  let raw;
  if (node) {
    if (node.staticClasses !== undefined) raw = node.staticClasses;
    else if (node.staticClassList !== undefined) raw = node.staticClassList;
    else if (node.classes !== undefined) raw = node.classes;
    else if (node.className !== undefined) raw = node.className;
    else if (node.attrs && node.attrs.class !== undefined) raw = node.attrs.class;
    else if (node.staticClassListStrIdx !== undefined && stringsPool && stringsPool[node.staticClassListStrIdx] !== undefined) raw = stringsPool[node.staticClassListStrIdx];
    else if ((Array.isArray(node) || ArrayBuffer.isView(node)) && stringsPool && stringsPool[node[2]] !== undefined) raw = stringsPool[node[2]];
  }
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  if (raw instanceof Set) return Array.from(raw).map(String);
  if (typeof raw === 'string') return raw.split(/\s+/).filter(Boolean);
  return [];
}

function normalizeAttrs(node) {
  const out = {};
  if (node && isPlainObj(node.attrs)) {
    for (const [k, v] of Object.entries(node.attrs)) {
      if (v !== undefined && v !== null && typeof v !== 'object') out[k] = v;
    }
  }
  if (node && isPlainObj(node.attributes) && node.attributes.id !== undefined && out.id === undefined) out.id = node.attributes.id;
  if (node && node.id !== undefined && node.id !== null && !Array.isArray(node)) out.id = node.id;
  return out;
}

function readParentIdxFromFields(obj, nodeCount) {
  if (!obj || typeof obj !== 'object') return null;
  let p;
  if (obj.parentLocalIndex !== undefined) p = obj.parentLocalIndex;
  else if (obj.parentIndex !== undefined) p = obj.parentIndex;
  else if (obj.parentLocalIdx !== undefined) p = obj.parentLocalIdx;
  else if (typeof obj.parent === 'number' || obj.parent === null) p = obj.parent;
  else if (Array.isArray(obj) || ArrayBuffer.isView(obj)) p = obj[0];
  else return null;
  if (p === null || p === undefined || p === -1 || p === 0xffffffff) return null;
  if (typeof p === 'string' && /^\d+$/.test(p)) p = Number(p);
  return typeof p === 'number' && Number.isInteger(p) && p >= 0 && p < nodeCount ? p : null;
}

function prepareNodesModel(ctx, slot) {
  const rawNodes = Array.isArray(ctx.nodes) ? ctx.nodes
    : (Array.isArray(ctx.elements) ? ctx.elements : (Array.isArray(slot && slot.nodes) ? slot.nodes : null));
  const stringsPool = readNodeStringsPool(ctx, slot);

  if (!rawNodes) {
    return { hasNodes: false, flat: [], parentIdx: [], childrenOfParent: new Map(), rawIndexOf: new Map(), stringsPool };
  }

  const flat = [];
  const parentIdx = [];
  const rawIndexOf = new Map();
  let hasNestedObjectChildren = false;
  for (const n of rawNodes) {
    if (isPlainObj(n) && Array.isArray(n.children) && n.children.some((c) => c && typeof c === 'object')) {
      hasNestedObjectChildren = true;
      break;
    }
  }

  if (hasNestedObjectChildren) {
    // Flatten nested `children: [childObj, ...]` tree into parentLocalIndex-linked records (preorder).
    const visit = (nodeObj, parentFlatIdx) => {
      const idx = flat.length;
      flat.push(nodeObj);
      parentIdx.push(parentFlatIdx);
      if (nodeObj && typeof nodeObj === 'object') rawIndexOf.set(nodeObj, idx);
      if (isPlainObj(nodeObj) && Array.isArray(nodeObj.children)) {
        for (const ch of nodeObj.children) {
          if (ch && typeof ch === 'object') visit(ch, idx);
        }
      }
    };
    for (const root of rawNodes) {
      if (root && typeof root === 'object') visit(root, null);
    }
  } else {
    for (let i = 0; i < rawNodes.length; i += 1) {
      flat.push(rawNodes[i]);
      parentIdx.push(readParentIdxFromFields(rawNodes[i], rawNodes.length));
      if (rawNodes[i] && typeof rawNodes[i] === 'object') rawIndexOf.set(rawNodes[i], i);
    }
    // Supplement missing parentLocalIndex from numeric `children: [idx, ...]` arrays if present.
    for (let i = 0; i < flat.length; i += 1) {
      const n = flat[i];
      if (isPlainObj(n) && Array.isArray(n.children)) {
        for (const chIdx of n.children) {
          if (typeof chIdx === 'number' && Number.isInteger(chIdx) && chIdx >= 0 && chIdx < flat.length && parentIdx[chIdx] === null) {
            parentIdx[chIdx] = i;
          }
        }
      }
    }
  }

  const childrenOfParent = new Map();
  for (let i = 0; i < flat.length; i += 1) {
    let p = parentIdx[i];
    if (p !== null && (p === i || p < 0 || p >= flat.length)) { parentIdx[i] = null; p = null; }
    if (!childrenOfParent.has(p)) childrenOfParent.set(p, []);
    childrenOfParent.get(p).push(i);
  }

  return { hasNodes: true, flat, parentIdx, childrenOfParent, rawIndexOf, stringsPool };
}

function buildStructuralForFlatIdx(flatIdx, model, explicitStructural) {
  if (explicitStructural && typeof explicitStructural === 'object') {
    return { hasChildren: false, hasText: false, isRoot: false, ...explicitStructural };
  }
  if (!model.hasNodes || flatIdx === null || flatIdx === undefined || flatIdx < 0 || flatIdx >= model.flat.length) return undefined;
  const p = model.parentIdx[flatIdx];
  const sibs = model.childrenOfParent.get(p) || [flatIdx];
  const pos = sibs.indexOf(flatIdx);
  const idx1 = pos >= 0 ? pos + 1 : 1;
  const tag = tagOfNode(model.flat[flatIdx], model.stringsPool);
  const typeSibs = sibs.filter((si) => tagOfNode(model.flat[si], model.stringsPool) === tag);
  const typeIdx = typeSibs.indexOf(flatIdx) + 1;
  const kids = model.childrenOfParent.get(flatIdx) || [];
  const nodeObj = model.flat[flatIdx];
  const hasChildren = Array.isArray(nodeObj && nodeObj.children) ? nodeObj.children.length > 0 : kids.length > 0;
  const hasText = Boolean(nodeObj && typeof nodeObj.text === 'string' && nodeObj.text.length > 0);
  return {
    index: idx1,
    prevSiblingCount: Math.max(0, idx1 - 1),
    siblingCount: sibs.length,
    nextSiblingCount: Math.max(0, sibs.length - idx1),
    typeIndex: Math.max(1, typeIdx),
    typeCount: Math.max(1, typeSibs.length),
    hasChildren,
    hasText,
    isRoot: p === null,
    parentCount: p === null ? 0 : 1,
  };
}

function summarizeForSelector(node, stringsPool, structural, prevSiblingsSummary) {
  const pseudoStates = {};
  if (isPlainObj(node.pseudoStates)) Object.assign(pseudoStates, node.pseudoStates);
  const out = {
    tag: tagOfNode(node, stringsPool),
    classes: normalizeClasses(node, stringsPool),
    attrs: normalizeAttrs(node),
    pseudoStates,
  };
  if (node.id !== undefined && !Array.isArray(node)) out.id = node.id;
  if (structural) out.structural = structural;
  if (prevSiblingsSummary) out.prevSiblings = prevSiblingsSummary;
  return out;
}

function getInlineStyleSource(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
  if (node.style !== undefined && node.style !== null) return node.style;
  if (node.inlineStyle !== undefined && node.inlineStyle !== null) return node.inlineStyle;
  if (node.cssText !== undefined && node.cssText !== null) return node.cssText;
  return null;
}

function computeResolvedStyleMap(info, flatRules, model, opts, contextFlags) {
  // info: { node, flatIdx, ancestorNodesNearestFirst, ancestorStructuresNearestFirst, prevSiblingNodes, structural, allowContext }
  const candidates = new Map();
  const pseudoSelectors = [];
  const uncertainSelectors = [];
  const stringsPool = model.stringsPool;

  const stateContext = {
    self: summarizeForSelector(info.node || {}, stringsPool, info.structural, info.prevSiblings && info.prevSiblings.length >= 0 && contextFlags.knowsPrevSiblings ? [] : undefined),
  };
  // Ancestors: pass array ONLY when the ancestor chain is known (even if empty, when known to be a root node).
  // When unknown, leave undefined so M66 returns uncertain:true instead of assuming "no ancestors".
  if (contextFlags.knowsAncestors) {
    stateContext.ancestors = info.ancestorNodesNearestFirst.map((n, i) => summarizeForSelector(n, stringsPool, info.ancestorStructuresNearestFirst[i]));
  }
  if (contextFlags.knowsPrevSiblings) {
    stateContext.prevSiblings = info.prevSiblingNodes.map((n) => summarizeForSelector(n, stringsPool));
    stateContext.prevSiblingsFromNearest = true;
  }

  let order = 0;
  for (const r of flatRules) {
    const { parsed, branchSelector } = r;
    if (parsed.hasTextStatePseudo) {
      // Check text-sensitive pseudo only when its host conditions match; conservative check on host chain:
      const hostMatch = evaluateHostWithoutTextStatePseudo(branchSelector, stateContext);
      if (hostMatch) {
        if (!pseudoSelectors.includes(branchSelector)) pseudoSelectors.push(branchSelector);
        // Still continue to normal matching below; M66 ignores pseudoElements in compound terms anyway.
      }
    }
    const res = parsed.cond.evaluateDetailed(stateContext);
    if (res && res.matched) {
      const decls = parseDeclarations(r.declSource);
      for (const d of decls) {
        const cand = {
          value: d.value,
          important: d.important,
          layer: 'rule',
          specificity: parsed.specificity,
          order: order++,
          originSelector: branchSelector,
        };
        const prev = candidates.get(d.prop);
        if (!prev || compareCand(cand, prev) >= 0) candidates.set(d.prop, cand);
      }
    } else if (res && res.uncertain && r.affectsWidth) {
      uncertainSelectors.push(`${branchSelector} (reasons: ${(res.reasons || []).join(',') || 'unknown'})`);
    }
  }

  const putLocal = (source, layer) => {
    const decls = parseDeclarations(source);
    let localOrder = 0;
    for (const d of decls) {
      const cand = {
        value: d.value,
        important: d.important,
        layer,
        specificity: layer === 'inline' ? [1, 0, 0, 0] : [0, 0, 0],
        order: 100000 + localOrder++,
      };
      const prev = candidates.get(d.prop);
      if (!prev || compareCand(cand, prev) >= 0) candidates.set(d.prop, cand);
    }
  };

  if (info.node) {
    const inlineSrc = getInlineStyleSource(info.node);
    if (inlineSrc != null) putLocal(inlineSrc, 'inline');
    if (opts.allowComputedStyleOverlay === true) {
      const compSrc = info.node.computedStyle != null ? info.node.computedStyle : info.node.computedStyles;
      if (compSrc != null) putLocal(compSrc, 'computed');
    }
  }

  const values = new Map();
  const meta = new Map();
  for (const [prop, cand] of candidates.entries()) {
    values.set(prop, cand.value);
    meta.set(prop, cand);
  }
  return { values, meta, pseudoSelectors, uncertainSelectors };
}

function evaluateHostWithoutTextStatePseudo(branchSelector, stateContext) {
  const stripped = branchSelector
    .replace(/::?(?:first-line|first-letter)\b/gi, '')
    .replace(/:empty\b/gi, '')
    .trim();
  const simpleSel = stripped || '*';
  try {
    const c = compileSelectorList(simpleSel);
    const r = c.evaluateDetailed(stateContext);
    return Boolean(r && r.matched && !r.uncertain);
  } catch {
    return true;
  }
}

function applySlotStyleOverlay(baseValues, baseMeta, slot, opts) {
  const merged = new Map(baseValues);
  const meta = new Map(baseMeta);
  const applyDecls = (src, layer, baseOrder) => {
    if (src == null) return;
    const decls = parseDeclarations(src);
    let k = 0;
    for (const d of decls) {
      const cand = {
        value: d.value,
        important: d.important,
        layer,
        specificity: layer === 'inline' ? [1, 0, 0, 0] : [0, 0, 0],
        order: baseOrder + k,
      };
      k += 1;
      const prev = meta.get(d.prop);
      if (!prev || compareCand(cand, prev) >= 0) {
        merged.set(d.prop, cand.value);
        meta.set(d.prop, cand);
      }
    }
  };
  // Only explicit CSS declaration sources are accepted — never runtime scalar snapshots like slot.width.
  applyDecls(slot && slot.style, 'inline', 300000);
  if (opts.allowComputedStyleOverlay === true && slot && slot.computedStyle != null) {
    applyDecls(slot.computedStyle, 'computed', 200000);
  }
  return { values: merged, meta };
}

function findTargetAndAncestors(slot, ctx, model) {
  const { flat, parentIdx, childrenOfParent, rawIndexOf, stringsPool } = model;

  let targetNode = null;
  let targetFlatIdx = null;

  // Binary-consistent target resolution: ownerNodeLocalIndex takes precedence over nodeIndex when nodes exist.
  if (model.hasNodes) {
    if (slot && slot.ownerNodeLocalIndex !== undefined && slot.ownerNodeLocalIndex !== null) {
      const idx = Number(slot.ownerNodeLocalIndex);
      if (Number.isInteger(idx) && idx >= 0 && idx < flat.length) {
        targetFlatIdx = idx;
        targetNode = flat[idx];
      }
    } else if (slot && slot.nodeIndex !== undefined && slot.nodeIndex !== null) {
      const idx = Number(slot.nodeIndex);
      if (Number.isInteger(idx) && idx >= 0 && idx < flat.length) {
        targetFlatIdx = idx;
        targetNode = flat[idx];
      }
    } else if (slot && slot.nodeId !== undefined && slot.nodeId !== null) {
      const idx = flat.findIndex((n) => isPlainObj(n) && (n.id === slot.nodeId || n.nodeId === slot.nodeId || n.key === slot.nodeId));
      if (idx !== -1) { targetFlatIdx = idx; targetNode = flat[idx]; }
    }
  }

  const explicitObj = (slot && isPlainObj(slot.node)) ? slot.node
    : ((slot && isPlainObj(slot.element)) ? slot.element
      : (isPlainObj(ctx.node) ? ctx.node : (isPlainObj(ctx.element) ? ctx.element : null)));

  if (explicitObj && (!model.hasNodes || targetNode === null)) {
    // If explicit node object is one of flatNodes, use its flat index so siblings/parent indices resolve:
    if (model.hasNodes && rawIndexOf.has(explicitObj)) {
      targetFlatIdx = rawIndexOf.get(explicitObj);
      targetNode = flat[targetFlatIdx];
    } else {
      targetNode = explicitObj;
      targetFlatIdx = null;
    }
  } else if (explicitObj && model.hasNodes && slot.ownerNodeLocalIndex === undefined && slot.nodeIndex === undefined && slot.nodeId === undefined) {
    if (rawIndexOf.has(explicitObj)) {
      targetFlatIdx = rawIndexOf.get(explicitObj);
      targetNode = flat[targetFlatIdx];
    } else {
      targetNode = explicitObj;
      targetFlatIdx = null;
    }
  }

  if (!targetNode && slot && typeof slot === 'object' && (slot.tag !== undefined || slot.tagName !== undefined || slot.staticClasses !== undefined || slot.className !== undefined || slot.classes !== undefined || slot.attrs !== undefined || slot.style !== undefined)) {
    targetNode = slot;
  }

  const knowsExplicitAnc = Boolean(
    (slot && Array.isArray(slot.ancestors)) || Array.isArray(ctx.ancestors) || (targetNode && Array.isArray(targetNode.ancestors)),
  );
  const knowsPrevExplicit = Boolean(
    (slot && Array.isArray(slot.prevSiblings)) || Array.isArray(ctx.prevSiblings) || (targetNode && Array.isArray(targetNode.prevSiblings)),
  );

  // Build ancestor list (root-most -> nearest parent) and track whether we KNOW the complete chain.
  let ancestorsRootFirst = [];
  let knowsAncestors = false;
  let cycle = false;

  if (knowsExplicitAnc) {
    const arr = (slot && Array.isArray(slot.ancestors)) ? slot.ancestors
      : (Array.isArray(ctx.ancestors) ? ctx.ancestors : targetNode.ancestors);
    // Explicit `ancestors` convention is nearest-first (same as M66).
    ancestorsRootFirst = arr.slice().reverse();
    knowsAncestors = true;
  } else if (targetFlatIdx !== null) {
    // Flat nodes list with parentLocalIndex links: chain is complete up to root parentLocalIndex=null.
    const nearestFirst = [];
    let cur = parentIdx[targetFlatIdx];
    const visited = new Set([targetFlatIdx]);
    while (cur !== null && cur !== undefined) {
      if (visited.has(cur)) { cycle = true; break; }
      visited.add(cur);
      nearestFirst.push(flat[cur]);
      cur = parentIdx[cur];
    }
    ancestorsRootFirst = nearestFirst.reverse();
    knowsAncestors = !cycle;
  } else if (targetNode) {
    // Object reference parent chain (parentNode or object parent).
    const nearestFirst = [];
    const seen = new Set([targetNode]);
    let cur = targetNode.parentNode || (isPlainObj(targetNode.parent) ? targetNode.parent : null);
    let chainComplete = false;
    while (cur && typeof cur === 'object') {
      if (seen.has(cur)) { cycle = true; break; }
      seen.add(cur);
      nearestFirst.push(cur);
      const next = cur.parentNode || (isPlainObj(cur.parent) ? cur.parent : null);
      if (!next) { chainComplete = true; break; }
      cur = next;
    }
    if (nearestFirst.length > 0) {
      ancestorsRootFirst = nearestFirst.reverse();
      knowsAncestors = chainComplete && !cycle;
    }
  }

  // Ancestor info structs (nearest-first for M66):
  const ancestorNodesNearestFirst = ancestorsRootFirst.slice().reverse();
  const ancestorStructuresNearestFirst = ancestorNodesNearestFirst.map((n) => {
    const fIdx = model.hasNodes ? (rawIndexOf.get(n) !== undefined ? rawIndexOf.get(n) : null) : null;
    return buildStructuralForFlatIdx(fIdx, model, n && n.structural);
  });

  const rootChainInfos = ancestorsRootFirst.map((a, i) => {
    const fIdx = model.hasNodes ? (rawIndexOf.has(a) ? rawIndexOf.get(a) : null) : null;
    const higherAncRootFirst = ancestorsRootFirst.slice(0, i);
    return {
      node: a,
      flatIdx: fIdx,
      ancestorNodesNearestFirst: higherAncRootFirst.slice().reverse(),
      ancestorStructuresNearestFirst: higherAncRootFirst.slice().reverse().map((ancNode) => {
        const af = model.hasNodes ? (rawIndexOf.has(ancNode) ? rawIndexOf.get(ancNode) : null) : null;
        return buildStructuralForFlatIdx(af, model, ancNode && ancNode.structural);
      }),
      prevSiblingNodes: [],
      knowsPrevSiblingsForSelf: fIdx !== null,
      structural: buildStructuralForFlatIdx(fIdx, model, a && a.structural),
    };
  });

  let targetInfo = null;
  if (targetNode) {
    const prevSiblingNodes = [];
    let knowsPrevSiblings = false;
    if (targetFlatIdx !== null) {
      const p = parentIdx[targetFlatIdx];
      const sibs = childrenOfParent.get(p) || [];
      const pos = sibs.indexOf(targetFlatIdx);
      if (pos > 0) for (let k = pos - 1; k >= 0; k -= 1) prevSiblingNodes.push(flat[sibs[k]]);
      knowsPrevSiblings = true;
    } else if (knowsPrevExplicit) {
      const arr = (slot && Array.isArray(slot.prevSiblings)) ? slot.prevSiblings : (Array.isArray(ctx.prevSiblings) ? ctx.prevSiblings : targetNode.prevSiblings);
      prevSiblingNodes.push(...arr);
      knowsPrevSiblings = true;
    }
    targetInfo = {
      node: targetNode,
      flatIdx: targetFlatIdx,
      ancestorNodesNearestFirst,
      ancestorStructuresNearestFirst,
      prevSiblingNodes,
      structural: buildStructuralForFlatIdx(targetFlatIdx, model, targetNode.structural),
      knowsAncestorsForSelf: knowsAncestors,
      knowsPrevSiblingsForSelf: knowsPrevSiblings,
    };
  }

  void stringsPool;
  return {
    rootChainInfos,
    targetInfo,
    targetNode,
    targetFlatIdx,
    cycle,
    knowsAncestors,
    knowsPrevExplicit,
  };
}

function isFlexDisplay(d) {
  return d === 'flex' || d === 'inline-flex';
}

function isGridDisplay(d) {
  return d === 'grid' || d === 'inline-grid';
}

function analyzeBoxSizing(map) {
  const bsRaw = map.get('box-sizing');
  let bs = bsRaw ? normVal(bsRaw) : 'content-box';
  if (bs === 'initial' || bs === 'unset' || bs === 'revert' || bs === 'revert-layer') bs = 'content-box';
  if (bs === 'inherit') return { ok: false, reason: 'box-sizing:inherit requires parent computed box-sizing (conservatively rejected)' };
  const borderBox = bs === 'border-box';
  const padL = classifyLength(map.get('padding-left'), '0');
  const padR = classifyLength(map.get('padding-right'), '0');
  const bL = classifyLength(map.get('border-left-width'), '0');
  const bR = classifyLength(map.get('border-right-width'), '0');
  const bStyleL = map.get('border-left-style');
  const bStyleR = map.get('border-right-style');
  const bLEff = bStyleL && /^(none|hidden)$/.test(normVal(bStyleL)) ? { kind: 'px', value: 0 } : bL;
  const bREff = bStyleR && /^(none|hidden)$/.test(normVal(bStyleR)) ? { kind: 'px', value: 0 } : bR;
  const parts = [padL, padR, bLEff, bREff];
  const nonNeg = parts.every((p) => (p.kind === 'px' && p.value >= 0) || (p.kind === 'percent' && p.value >= 0));
  if (borderBox && nonNeg) {
    return { ok: true, boxSizing: 'border-box', note: 'box-sizing:border-box with non-negative fixed/% padding+border (border-box width fixed by css width, not text)' };
  }
  if ((bs === 'content-box' || bs === '') && nonNeg) {
    return { ok: true, boxSizing: 'content-box', note: 'box-sizing:content-box with non-negative padding/border (content width fixed by css width)' };
  }
  return { ok: false, reason: `box-sizing:${bs} with non-px/unresolved/negative padding or border` };
}

function checkMinMaxForElement(map, opts) {
  const minL = classifyLength(map.get('min-width'), 'auto');
  const maxL = classifyLength(map.get('max-width'), 'none');
  let minKind = minL.kind;
  if (minL.kind === 'keyword') {
    if (minL.value === 'auto') {
      minKind = opts.isFlexOrGridItem ? 'auto-flex-grid' : 'px';
    } else {
      return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_WIDTH_INTRINSIC_OR_AUTO, detail: `min-width:${minL.raw} is content-dependent or unproven keyword` };
    }
  } else if (minL.kind === 'px') {
    // CSS clamps negative min-width to 0
  } else if (minL.kind === 'percent') {
    if (!opts.containingBlockFixed || minL.value < 0) {
      return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_WIDTH_INTRINSIC_OR_AUTO, detail: `min-width:${minL.raw} (% of unproven containing block)` };
    }
  } else {
    return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_WIDTH_INTRINSIC_OR_AUTO, detail: `min-width:${minL.raw || minL.value} unresolved` };
  }

  if (maxL.kind !== 'none' && maxL.kind !== 'px' && maxL.kind !== 'percent') {
    return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, detail: `max-width:${maxL.raw || maxL.value} is intrinsic/unresolved` };
  }
  if (maxL.kind === 'percent' && (!opts.containingBlockFixed || maxL.value < 0)) {
    return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, detail: `max-width:${maxL.raw} (% of unproven containing block)` };
  }
  return { ok: true, minL, maxL, minKind, minAutoContent: minKind === 'auto-flex-grid' };
}

function flexInfoOf(map) {
  const fgS = map.get('flex-grow');
  const fsS = map.get('flex-shrink');
  const fbRawExplicit = map.get('flex-basis');
  const fgRaw = fgS !== undefined ? normVal(fgS) : '0';
  const fsRaw = fsS !== undefined ? normVal(fsS) : '1';
  const fbRaw = fbRawExplicit !== undefined ? normVal(fbRawExplicit) : 'auto';
  const fg = NUM_RE.test(fgRaw) ? Number(fgRaw) : NaN;
  const fs = NUM_RE.test(fsRaw) ? Number(fsRaw) : NaN;
  return { fg, fs, fgRaw, fsRaw, fbRaw, fbExplicit: fbRawExplicit !== undefined, fbL: classifyLength(fbRaw, 'auto') };
}

function evaluateElementWidth(map, env) {
  // map already has resolved `display` (global keywords resolved, UA fallback applied, flex/grid blockification applied)
  // and resolved `position` for this node. env: { cbFixed, cbLabel, label, isFlexItem, flexMainAxisHorizontal, isGridItem, gridTrackFixedPx, gridTrackLabel, parentAlignItems }
  const display = map.get('display');
  const position = map.get('position');
  const ev = [];

  if (display === null || display === undefined) {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_UNRESOLVED, evidence: [`display:inherit on ${env.label} with unknown parent display (cannot resolve computed display)`] };
  }
  if (display === 'none') return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_NONE, evidence: [`display:none on ${env.label}`] };
  if (display === 'contents') return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_CONTENTS, evidence: [`display:contents on ${env.label} has no own principal box`] };
  if (display === 'inline') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.INLINE_NON_BLOCKIFIED, evidence: [`display:inline (computed) ignores css width and shrink-wraps text (${env.label})`] };
  }
  if (display === 'table' || display === 'inline-table') {
    const tl = normVal(map.get('table-layout') || 'auto');
    if (tl !== 'fixed') {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.SHRINK_TO_FIT, evidence: [`display:${display} has table-layout:${tl} (auto table layout widens with content); explicit table-layout:fixed required`] };
    }
  } else if (!PROVEN_DISPLAY_TYPES.has(display)) {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_UNPROVEN_TYPE, evidence: [`display:${display} is a table-internal/ruby/other display type not proven for fixed width isolation (${env.label})`] };
  }

  const wm = map.get('writing-mode') ? normVal(map.get('writing-mode')) : 'horizontal-tb';
  if (wm === 'inherit') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WRITING_MODE_VERTICAL, evidence: [`writing-mode:inherit not statically resolved (${env.label})`] };
  }
  if (wm !== 'horizontal-tb' && wm !== '' && wm !== 'initial' && wm !== 'unset' && wm !== 'revert' && wm !== 'revert-layer') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WRITING_MODE_VERTICAL, evidence: [`writing-mode:${wm} swaps inline/block axes`] };
  }

  const isOutOfFlow = position === 'absolute' || position === 'fixed';
  const asFlexItem = Boolean(env.isFlexItem) && !isOutOfFlow;
  const asGridItem = Boolean(env.isGridItem) && !isOutOfFlow;

  const mm = checkMinMaxForElement(map, { isFlexOrGridItem: asFlexItem || asGridItem, containingBlockFixed: env.cbFixed });
  if (!mm.ok) return { fixed: false, reasonCode: mm.reasonCode, evidence: [mm.detail] };

  const box = analyzeBoxSizing(map);
  if (!box.ok) return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.BOX_MODEL_UNPROVEN, evidence: [box.reason] };

  const wL = classifyLength(map.get('width'), 'auto');
  const maxLessThanPx = (targetPx, sourceLabel) => {
    if (mm.maxL.kind === 'px' && mm.maxL.value < targetPx) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MAX_WIDTH_LESS_THAN_WIDTH, evidence: [`max-width:${mm.maxL.raw} (${mm.maxL.value}px) < ${sourceLabel} (${targetPx}px) — conservative conflict rejection`] };
    }
    return null;
  };

  // 1) Flex item in horizontal main axis (row / row-reverse): flex-basis and flex-grow/shrink govern main (horizontal) size.
  if (asFlexItem && env.flexMainAxisHorizontal !== false) {
    if (mm.minAutoContent) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_AUTO_MIN_WIDTH, evidence: [`flex item ${env.label} has min-width:auto (automatic minimum content size can enlarge item on main axis)`] };
    }
    const flex = flexInfoOf(map);

    // Non-auto flex-basis takes precedence over CSS width (CSS Flexbox §9.2).
    // Note: max-content/min-content/fit-content/content classify as keyword/other kinds — only exact 'auto'
    // (and its CSS-wide equivalents initial/unset/revert) means "use width"; EVERY other basis must be fixed px.
    const isAutoBasis = !flex.fbExplicit || flex.fbRaw === 'auto' || flex.fbRaw === 'initial' || flex.fbRaw === 'unset' || flex.fbRaw === 'revert' || flex.fbRaw === 'revert-layer';
    if (!isAutoBasis) {
      if (flex.fbL.kind !== 'px' || flex.fbL.value < 0) {
        return {
          fixed: false,
          reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_BASIS_CONTENT_DEPENDENT,
          evidence: [`flex item ${env.label} flex-basis:${flex.fbRaw} is non-auto and not a fixed px length (percent/content/max-content/min-content/unresolved basis takes precedence over width:${wL.raw || 'auto'})`],
        };
      }
      // Fixed px flex-basis:
      if (!(Number.isFinite(flex.fs) && flex.fs === 0)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_SHRINKABLE, evidence: [`flex item flex-basis:${flex.fbRaw} has flex-shrink:${flex.fsRaw} (can shrink below basis)`] };
      }
      if (!(Number.isFinite(flex.fg) && flex.fg === 0)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX, evidence: [`flex item flex-basis:${flex.fbRaw} has flex-grow:${flex.fgRaw} != 0 (can stretch into leftover space affected by sibling text)`] };
      }
      if (!env.cbFixed) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.PERCENTAGE_UNPROVEN_CONTAINING_BLOCK, evidence: [`flex item flex-basis:${flex.fbRaw} sits inside unproven-width flex container (${env.cbLabel})`] };
      }
      const maxBad = maxLessThanPx(flex.fbL.value, `flex-basis:${flex.fbRaw}`);
      if (maxBad) return maxBad;
      const minPx = mm.minL.kind === 'px' ? Math.max(0, mm.minL.value) : 0;
      const finalPx = Math.max(minPx, flex.fbL.value);
      return {
        fixed: true,
        widthPx: finalPx,
        mode: 'flex-basis-px',
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_FIXED_BASIS_MIN_ZERO,
        evidence: [
          `flex item fixed flex-basis:${flex.fbRaw} + flex-grow:0 + flex-shrink:0 + non-auto min-width:${map.get('min-width')} locks main size to ${finalPx}px`,
          box.note,
        ],
      };
    }

    // flex-basis: inherit is unresolvable without parent flex-basis -> conservatively false.
    if (flex.fbExplicit && flex.fbL.kind === 'keyword' && flex.fbL.value === 'inherit') {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX, evidence: [`flex-basis:inherit requires parent computed flex-basis (not statically resolved)`] };
    }

    // flex-basis: auto -> flex base size uses `width` property; if width is also auto, base size is max-content (content-dependent).
    if (wL.kind === 'px' && wL.value >= 0) {
      if (!(Number.isFinite(flex.fs) && flex.fs === 0)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_SHRINKABLE, evidence: [`flex item width:${wL.raw} has flex-shrink:${flex.fsRaw} (default 1 shrinks item below width)`] };
      }
      if (!(Number.isFinite(flex.fg) && flex.fg === 0)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX, evidence: [`flex item width:${wL.raw} has flex-grow:${flex.fgRaw} != 0 (stretches into leftover main-axis space)`] };
      }
      if (!env.cbFixed) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.PERCENTAGE_UNPROVEN_CONTAINING_BLOCK, evidence: [`flex item width:${wL.raw} sits inside unproven-width flex container (${env.cbLabel})`] };
      }
      const maxBad = maxLessThanPx(wL.value, `width:${wL.raw}`);
      if (maxBad) return maxBad;
      const minPx = mm.minL.kind === 'px' ? Math.max(0, mm.minL.value) : 0;
      const finalPx = Math.max(minPx, wL.value);
      return {
        fixed: true,
        widthPx: finalPx,
        mode: 'flex-fixed-px',
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_FIXED_PX_WIDTH_LOCKED,
        evidence: [
          `flex item width:${wL.raw} with flex-basis:auto, flex-shrink:0, flex-grow:0, explicit min-width:${map.get('min-width')} inside fixed-width flex container`,
          box.note,
        ],
      };
    }

    if (wL.kind === 'percent') {
      if (wL.value < 0) return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, evidence: [`negative width:${wL.raw}`] };
      if (!(Number.isFinite(flex.fs) && flex.fs === 0)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_SHRINKABLE, evidence: [`flex item width:${wL.raw} has flex-shrink:${flex.fsRaw} != 0`] };
      }
      if (!(Number.isFinite(flex.fg) && flex.fg === 0)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX, evidence: [`flex item width:${wL.raw} (basis auto) has flex-grow:${flex.fgRaw} != 0; free-space growth changes item width`] };
      }
      if (!env.cbFixed) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.PERCENTAGE_UNPROVEN_CONTAINING_BLOCK, evidence: [`flex item width:${wL.raw} inside unproven-width flex container (${env.cbLabel})`] };
      }
      return {
        fixed: true,
        widthPx: null,
        percentOfCb: wL.value,
        mode: 'flex-percent-width',
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.ANCESTOR_100_PERCENT_CHAIN,
        evidence: [`flex item width:${wL.raw} (flex-basis:auto) with flex-grow:0 flex-shrink:0 and non-auto min-width resolves against fixed flex container width`],
      };
    }

    // width is auto/intrinsic/keyword inside flex item with auto basis:
    if (wL.kind === 'keyword' && wL.value === 'auto') {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX, evidence: [`flex item width:auto and flex-basis:auto sizes to content (max-content flex base) and flex-grow:${flex.fgRaw}`] };
    }
    // Fall through to common non-px width diagnostics below.
  }

  // 2) Grid item: width:100% (and any % width) is relative to the grid area / track, NOT the container border-box!
  if (asGridItem) {
    if (mm.minAutoContent || normVal(map.get('min-width') || 'auto') === 'auto') {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.GRID_ITEM_AUTO_MIN_WIDTH, evidence: [`grid item ${env.label} has min-width:auto (automatic minimum content size can exceed the track) — require explicit min-width:0px`] };
    }
    if (env.gridTrackFixedPx !== true) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.GRID_TRACK_WIDTH_UNPROVEN, evidence: [`grid item ${env.label} containing block is its grid area (track width), not container width; track width not proven fixed px (${env.gridTrackLabel || 'unproven grid track'})`] };
    }
    if (wL.kind === 'percent') {
      if (wL.value < 0) return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, evidence: [`negative width:${wL.raw}`] };
      if (mm.maxL.kind === 'px' && env.gridTrackWidthPx !== null && mm.maxL.value < (env.gridTrackWidthPx * wL.value / 100)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MAX_WIDTH_LESS_THAN_WIDTH, evidence: [`max-width:${mm.maxL.raw} smaller than grid track percentage width`] };
      }
      return {
        fixed: true,
        widthPx: env.gridTrackWidthPx !== null && env.gridTrackWidthPx !== undefined ? (env.gridTrackWidthPx * wL.value) / 100 : null,
        percentOfCb: wL.value,
        mode: 'grid-track-percent',
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.ANCESTOR_100_PERCENT_CHAIN,
        evidence: [`grid item width:${wL.raw} with min-width non-auto resolves against proven fixed px grid track (${env.gridTrackLabel})`],
      };
    }
    if (wL.kind === 'px' && wL.value >= 0) {
      const maxBad = maxLessThanPx(wL.value, `width:${wL.raw}`);
      if (maxBad) return maxBad;
      return {
        fixed: true,
        widthPx: wL.value,
        mode: 'grid-track-fixed-px',
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.FIXED_PX_BLOCK_WIDTH,
        evidence: [`grid item explicit width:${wL.raw} with min-width non-auto inside proven fixed px grid track (${env.gridTrackLabel})`],
      };
    }
  }

  // 3) Normal non-flex-item (or column-direction flex cross-axis non-flex-sized element): css width fixed px.
  if (wL.kind === 'px') {
    const wVal = wL.value;
    if (wVal < 0) return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, evidence: [`negative width:${wL.raw}`] };
    const maxBad = maxLessThanPx(wVal, `width:${wL.raw}`);
    if (maxBad) return maxBad;
    const minPx = mm.minL.kind === 'px' ? Math.max(0, mm.minL.value) : 0;
    const finalPx = Math.max(minPx, wVal);
    return {
      fixed: true,
      widthPx: finalPx,
      mode: 'fixed-px',
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.FIXED_PX_BLOCK_WIDTH,
      evidence: [
        `width:${wL.raw} (${wVal}px) is fixed px on non-flex-item (${env.label}, display:${display})`,
        minPx > wVal ? `min-width:${mm.minL.raw} clamps to fixed ${finalPx}px (still text-independent)` : box.note,
      ],
    };
  }

  // Percentage width against fixed containing block.
  if (wL.kind === 'percent') {
    if (wL.value < 0) return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, evidence: [`negative width:${wL.raw}`] };
    if (!env.cbFixed) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.PERCENTAGE_UNPROVEN_CONTAINING_BLOCK, evidence: [`width:${wL.raw} but containing block width is not proven fixed (${env.cbLabel || 'unknown containing block'})`] };
    }
    return {
      fixed: true,
      widthPx: null,
      percentOfCb: wL.value,
      mode: 'percent-of-fixed-cb',
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.ANCESTOR_100_PERCENT_CHAIN,
      evidence: [`width:${wL.raw} resolves against proven fixed containing block (${env.cbLabel}), independent of text length`, box.note],
    };
  }

  // min-width === max-width identical fixed px lock.
  if (wL.kind === 'keyword' && wL.value === 'auto' && mm.minL.kind === 'px' && mm.maxL.kind === 'px' && mm.minL.value >= 0 && mm.minL.value === mm.maxL.value) {
    return {
      fixed: true,
      widthPx: mm.minL.value,
      mode: 'min-max-lock',
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_PX_LOCK,
      evidence: [`width:auto locked by min-width:${mm.minL.raw} === max-width:${mm.maxL.raw} (${mm.minL.value}px)`, box.note],
    };
  }

  if (wL.kind === 'unresolved') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WIDTH_UNRESOLVED_EXPRESSION, evidence: [`width:${wL.raw} uses var()/calc()/min()/max()/clamp() — not statically proven`] };
  }
  if (wL.kind === 'non-px') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WIDTH_NON_PX_LENGTH, evidence: [`width:${wL.raw} is a non-px unit (em/rem/vw/ch...) — font/viewport dependent`] };
  }
  if (wL.kind === 'keyword' && wL.value !== 'auto') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WIDTH_INTRINSIC_KEYWORD, evidence: [`width:${wL.raw} is an intrinsic/stretch sizing keyword`] };
  }
  if (wL.kind === 'keyword' && wL.value === 'auto') {
    const floatVal = normVal(map.get('float') || 'none');
    const isShrinkWrapBox = (display === 'inline-block' || display === 'inline-flex' || display === 'inline-grid')
      || floatVal === 'left' || floatVal === 'right'
      || (position === 'absolute' && (normVal(map.get('left') || 'auto') === 'auto' || normVal(map.get('right') || 'auto') === 'auto'));
    if (isShrinkWrapBox) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.SHRINK_TO_FIT, evidence: [`width:auto on shrink-to-fit box (${display}, float:${floatVal}, position:${position}) sizes to text intrinsic width`] };
    }
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WIDTH_AUTO, evidence: [`width:auto is auto/fill-available width — conservatively not proven without fixed lock (${env.label})`] };
  }
  return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.UNPROVEN_WIDTH, evidence: [`width:${wL.raw || wL.kind} could not be proven text-independent`] };
}

function parseFixedPxTrackList(rawValue) {
  if (rawValue === undefined || rawValue === null) return null;
  const v = normVal(rawValue);
  if (!v || v === 'none' || v === 'auto' || GLOBAL_KEYWORDS.has(v)) return null;
  if (v.includes('repeat(') || v.includes('minmax(') || v.includes('fit-content(') || v.includes('subgrid') || v.includes('masonry')) return null;
  const tokens = splitWhitespaceTopLevel(v);
  if (tokens.length === 0) return null;
  const out = [];
  for (const t of tokens) {
    const px = parsePxStrict(t);
    if (px === null || px < 0) return null;
    out.push(px);
  }
  return out;
}

function readGridLineStart(map) {
  const raw = map.get('grid-column-start');
  if (raw === undefined) return null;
  const v = normVal(raw);
  if (v === 'auto' || GLOBAL_KEYWORDS.has(v)) return null;
  if (/^\d+$/.test(v)) return Number(v);
  return 'unsupported';
}

function resolveGridTrackWidth(parentMap, childMap, childStructural) {
  void childStructural;
  if (!parentMap) return { fixed: false, label: 'no grid parent map' };
  const colEndRaw = childMap.get('grid-column-end');
  if (colEndRaw !== undefined) {
    const e = normVal(colEndRaw);
    if (e !== 'auto') {
      return { fixed: false, label: `grid-column-end:${e} explicitly set (span/range placement conservatively rejected)` };
    }
  }
  const lineStart = readGridLineStart(childMap);
  if (lineStart === 'unsupported') return { fixed: false, label: 'grid-column-start value not a plain positive integer line number' };

  // Only prove tracks for explicitly positioned positive integer column lines (grid-column-start: N).
  // Auto-placed items conservatively fall back to false (L2 layout) rather than guessing placement.
  if (typeof lineStart !== 'number' || lineStart <= 0) {
    return { fixed: false, label: 'grid item has auto column placement (grid-column-start not an explicit positive integer); pass grid-column-start to prove a specific fixed px track' };
  }

  const colNumber = lineStart;
  const explicitTracks = parseFixedPxTrackList(parentMap.get('grid-template-columns'));
  if (explicitTracks && colNumber <= explicitTracks.length) {
    return { fixed: true, widthPx: explicitTracks[colNumber - 1], label: `grid-template-columns track #${colNumber} = ${explicitTracks[colNumber - 1]}px` };
  }

  // Beyond explicit tracks: implicit columns only proven when grid-auto-columns is a single fixed px track.
  const autoCols = parseFixedPxTrackList(parentMap.get('grid-auto-columns'));
  if (autoCols && autoCols.length === 1) {
    return { fixed: true, widthPx: autoCols[0], label: `grid-auto-columns single fixed track ${autoCols[0]}px at column ${colNumber}` };
  }
  return { fixed: false, label: `grid-template-columns:${parentMap.get('grid-template-columns') || 'auto (default)'} / grid-auto-columns:${parentMap.get('grid-auto-columns') || 'auto'} do not prove a fixed px track for column ${colNumber}` };
}

function checkNegativeOrAutoMargin(map) {
  for (const k of ['margin-left', 'margin-right']) {
    const raw = map.get(k);
    if (raw === undefined) continue;
    const l = classifyLength(raw, '0');
    if (l.kind === 'px' && l.value < 0) return `${k}:${raw} negative margin shifts outer box position`;
    if (l.kind === 'keyword' && l.value === 'auto') return `${k}:auto margin absorbs leftover space`;
    if (l.kind !== 'px' && l.kind !== 'percent') return `${k}:${raw} unresolved margin`;
  }
  return null;
}

function checkPositionConstraints(map, cbFixed) {
  const pos = normVal(map.get('position') || 'static');
  if (pos !== 'absolute') return null;
  const l = map.get('left');
  const r = map.get('right');
  const lAuto = l === undefined || normVal(l) === 'auto';
  const rAuto = r === undefined || normVal(r) === 'auto';
  if (!lAuto && !rAuto && !cbFixed) {
    return 'position:absolute with both left and right non-auto requires a proven fixed containing block';
  }
  return null;
}

function checkSlotTextSideEffects(map, opts, slot, pseudoSelectors) {
  const advisories = [];
  if (slot) {
    if (slot.hasFirstLine === true || slot.hasFirstLineRule === true || slot.hasEmptySelector === true || slot.hasHasSelector === true) {
      return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.TEXT_STATE_PSEUDO_UNSAFE, detail: 'slot declares hasFirstLine/hasEmptySelector/hasHasSelector flag (pen-run.mjs:395-397)' };
    }
  }
  if (pseudoSelectors && pseudoSelectors.length > 0) {
    return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.TEXT_STATE_PSEUDO_UNSAFE, detail: `slot matches content-sensitive pseudo selector(s) ${pseudoSelectors.join(', ')} (docs/04:673 & pen-run.mjs:395-397)` };
  }

  const dir = normVal(map.get('direction') || 'ltr');
  if (dir === 'rtl') advisories.push('note: direction:rtl — M26 penRun separately rejects RTL fastPath regardless of box width');

  const ws = normVal(map.get('white-space') || 'normal');
  const nowrapOk = NO_WRAP_WHITE_SPACES.has(ws);
  if (opts.requireNoWrap === true && !nowrapOk) {
    return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WHITE_SPACE_WRAP_UNFIXED_LINES, detail: `white-space:${ws} allows wrapping (requireNoWrap:true requires nowrap|pre)` };
  }
  if (!nowrapOk) advisories.push(`advisory: white-space:${ws} can wrap lines when text exceeds width (gated by pen-run.mjs:410-412)`);

  const overflowShorthand = map.get('overflow') !== undefined ? normVal(map.get('overflow')) : '';
  const ox = map.get('overflow-x') !== undefined ? normVal(map.get('overflow-x')) : (overflowShorthand || 'visible');
  const pos = normVal(map.get('position') || 'static');
  const containRaw = map.get('contain') !== undefined ? normVal(map.get('contain')) : '';
  const hasSizeContain = containRaw !== '' && containRaw !== 'none' && containRaw.split(/\s+/).every((t) => CONTAIN_WIDTH_TOKENS.has(t));
  const clipped = CLIP_OVERFLOW.has(ox) || hasSizeContain || pos === 'fixed';
  const requireClip = opts.requireOverflowClip === true || opts.allowOverflowVisible === false;
  if (!clipped && requireClip) {
    return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.OVERFLOW_VISIBLE_NO_CONTAIN, detail: `overflow-x:${ox} has no hidden/clip/scroll/auto or size containment (strict containment requested)` };
  }
  if (!clipped) advisories.push(`advisory: overflow-x:${ox} has no overflow clip; text wider than fixed slot width is not visually clipped by CSS`);
  return { ok: true, advisories };
}

function blockifyDisplayForContainerItem(display) {
  // CSS Display 3 §2.7 blockification for flex/grid items (and out-of-flow elements for inline types):
  if (display === 'inline') return 'block';
  if (display === 'inline-block') return 'block';
  if (display === 'inline-flex') return 'flex';
  if (display === 'inline-grid') return 'grid';
  if (display === 'inline-table') return 'table';
  return display;
}

function resolveGlobalDisplay(rawDisplay, uaDisplay, parentResolvedDisplay, hasKnownDomParent) {
  if (rawDisplay === undefined || rawDisplay === null || rawDisplay === '') return uaDisplay;
  const r = normVal(rawDisplay);
  if (r === 'initial' || r === 'unset' || r === 'revert' || r === 'revert-layer') return uaDisplay;
  if (r === 'inherit') return hasKnownDomParent ? parentResolvedDisplay : null;
  return r;
}

function resolveGlobalPosition(rawPos, parentResolvedPos, hasKnownDomParent) {
  if (rawPos === undefined || rawPos === null || rawPos === '') return 'static';
  const r = normVal(rawPos);
  if (r === 'initial' || r === 'unset' || r === 'revert' || r === 'revert-layer') return 'static';
  if (r === 'inherit') return hasKnownDomParent ? parentResolvedPos : null;
  return r;
}

function runSlotProof(slot, ctx, opts, prepared) {
  // Early conservative rejection for rules whose selectors are uncertain or unparseable AND set width-affecting properties.
  if (prepared.unprovenWidthRules.length > 0) {
    if (opts.strictSelectorCoverage === true) {
      return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.UNSAFE_RULE_SELECTOR, evidence: [`unparseable/unsupported width-affecting rules present: ${prepared.unprovenWidthRules.slice(0, 4).join(' | ')}`] };
    }
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.UNSAFE_WIDTH_RULE_SELECTOR,
      evidence: [`styleContext contains ${prepared.unprovenWidthRules.length} width-affecting rule(s) whose selectors cannot be statically evaluated (unsupported pseudo-class/syntax), so they cannot be proven not to override width: ${prepared.unprovenWidthRules.slice(0, 4).join(' | ')}`],
    };
  }

  if (slot && (slot.pseudoElement || slot.pseudo === true || slot.isPseudo === true || slot.isPseudoSlot === true)) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.PSEUDO_ELEMENT_SLOT, evidence: ['slot targets a pseudo-element, not a normal element box'] };
  }

  const model = prepareNodesModel(ctx, slot);
  const located = findTargetAndAncestors(slot, ctx, model);
  if (located.cycle) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.ANCESTOR_CYCLE, evidence: ['cycle detected in ancestor/parent chain'] };
  }

  const chainInfos = located.rootChainInfos.slice();
  if (located.targetInfo) {
    chainInfos.push(located.targetInfo);
  } else {
    chainInfos.push({
      node: slot || {},
      flatIdx: null,
      ancestorNodesNearestFirst: located.rootChainInfos.length > 0 ? located.rootChainInfos.slice().reverse().map((r) => r.node) : (Array.isArray(ctx.ancestors) ? ctx.ancestors : []),
      ancestorStructuresNearestFirst: [],
      prevSiblingNodes: [],
      structural: undefined,
      syntheticTarget: true,
      knowsAncestorsForSelf: Array.isArray(ctx.ancestors) || Array.isArray(slot.ancestors),
      knowsPrevSiblingsForSelf: false,
    });
  }

  const lastIdx = chainInfos.length - 1;
  const maps = [];
  const allUncertain = [];
  for (let i = 0; i < chainInfos.length; i += 1) {
    const info = chainInfos[i];
    const resolved = computeResolvedStyleMap(info, prepared.flatRules, model, opts, {
      knowsAncestors: info.syntheticTarget ? Boolean(info.knowsAncestorsForSelf) : (info.flatIdx !== null ? true : Boolean(info.ancestorNodesNearestFirst.length > 0 || info.knowsAncestorsForSelf || located.knowsAncestors)),
      knowsPrevSiblings: Boolean(info.knowsPrevSiblingsForSelf),
    });
    let mapEntry;
    if (i === lastIdx) {
      mapEntry = applySlotStyleOverlay(resolved.values, resolved.meta, slot, opts);
      mapEntry.pseudoSelectors = resolved.pseudoSelectors;
      mapEntry.uncertainSelectors = resolved.uncertainSelectors;
    } else {
      mapEntry = { values: resolved.values, meta: resolved.meta, pseudoSelectors: resolved.pseudoSelectors, uncertainSelectors: resolved.uncertainSelectors };
    }
    if (mapEntry.uncertainSelectors && mapEntry.uncertainSelectors.length > 0) {
      for (const u of mapEntry.uncertainSelectors) allUncertain.push(`${i === lastIdx ? 'target' : `chain[${i}]`}: ${u}`);
    }
    maps.push(mapEntry);
  }

  if (allUncertain.length > 0) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.SELECTOR_UNCERTAIN_WIDTH_RULE,
      evidence: [`${allUncertain.length} width-affecting CSS rule selector(s) evaluated with uncertain=true on the target element (missing ancestor/structural/sibling context — cannot rule out width override): ${allUncertain.slice(0, 5).join(' | ')}`],
    };
  }

  // Resolve `display` and `position` with CSS-wide keywords (inherit/unset/initial/revert) bottom-up (root -> target),
  // THEN apply flex/grid item blockification to obtain each node's effective computed display.
  const domParentIndexOf = (idx) => {
    const info = chainInfos[idx];
    if (info.flatIdx !== null && model.hasNodes) {
      const pFlat = model.parentIdx[info.flatIdx];
      if (pFlat !== null && pFlat !== undefined) {
        for (let j = idx - 1; j >= 0; j -= 1) {
          if (chainInfos[j].flatIdx === pFlat) return j;
        }
      }
    }
    const obj = info.node;
    const pObj = obj && (obj.parentNode || (isPlainObj(obj.parent) ? obj.parent : null));
    if (pObj && typeof pObj === 'object') {
      for (let j = idx - 1; j >= 0; j -= 1) {
        if (chainInfos[j].node === pObj) return j;
      }
    }
    // rootChainInfos + targetInfo are ordered root-first so index i-1 is the immediate DOM parent when i > 0;
    // for i === 0 (root-most element in chain), DOM parent is outside the supplied chain.
    if (idx > 0) return idx - 1;
    return -1;
  };

  const resolvedDisplayPreBlock = new Array(chainInfos.length).fill(null);
  const resolvedPositionArr = new Array(chainInfos.length).fill('static');

  for (let i = 0; i < chainInfos.length; i += 1) {
    const rawDisp = maps[i].values.get('display');
    const tag = tagOfNode(chainInfos[i].node, model.stringsPool);
    const uaDisp = uaDefaultDisplayForTag(tag);
    const dp = domParentIndexOf(i);
    const hasKnownParent = dp !== null && dp !== undefined && dp >= 0;
    const parentPreDisp = hasKnownParent ? resolvedDisplayPreBlock[dp] : null;
    resolvedDisplayPreBlock[i] = resolveGlobalDisplay(rawDisp, uaDisp, parentPreDisp, hasKnownParent);
    resolvedPositionArr[i] = resolveGlobalPosition(maps[i].values.get('position'), hasKnownParent ? resolvedPositionArr[dp] : 'static', hasKnownParent);
  }

  // Determine layout parent index (skipping display:none and display:contents) based on resolved pre-block display:
  const layoutParentIndexOf = (idx) => {
    const selfPos = resolvedPositionArr[idx] || 'static';
    if (selfPos === 'absolute') {
      for (let p = idx - 1; p >= 0; p -= 1) {
        const pd = resolvedDisplayPreBlock[p];
        if (pd === 'none' || pd === 'contents') continue;
        const pp = resolvedPositionArr[p] || 'static';
        if (pp !== 'static' && pp !== 'relative' && pp !== 'sticky') return p;
        if (pp === 'relative' || pp === 'sticky') return p;
      }
      return -1;
    }
    if (selfPos === 'fixed') return -2;
    for (let p = idx - 1; p >= 0; p -= 1) {
      const pd = resolvedDisplayPreBlock[p];
      if (pd === null || pd === undefined) return null;
      if (pd === 'none' || pd === 'contents') continue;
      return p;
    }
    return -1;
  };

  const effectiveDisplay = new Array(chainInfos.length).fill('block');
  for (let i = 0; i < chainInfos.length; i += 1) {
    const pre = resolvedDisplayPreBlock[i];
    const pos = resolvedPositionArr[i] || 'static';
    if (pre === null || pre === undefined) { effectiveDisplay[i] = null; continue; }
    const lp = layoutParentIndexOf(i);
    const isFlexItem = lp !== null && lp >= 0 && !ABSOLUTE_POSITIONS.has(pos) && isFlexDisplay(resolvedDisplayPreBlock[lp]);
    const isGridItem = lp !== null && lp >= 0 && !ABSOLUTE_POSITIONS.has(pos) && isGridDisplay(resolvedDisplayPreBlock[lp]);
    const isOutOfFlowOrFloat = ABSOLUTE_POSITIONS.has(pos) || normVal(maps[i].values.get('float') || 'none') === 'left' || normVal(maps[i].values.get('float') || 'none') === 'right';
    let eff = pre;
    if (isFlexItem || isGridItem || isOutOfFlowOrFloat) {
      eff = blockifyDisplayForContainerItem(pre);
    }
    effectiveDisplay[i] = eff;
  }

  // Resolve flex-direction global keywords (non-inherited property: initial/unset/revert -> row; inherit -> parent chain).
  const resolvedFlexDirection = new Array(chainInfos.length).fill('row');
  for (let i = 0; i < chainInfos.length; i += 1) {
    const rawDir = maps[i].values.get('flex-direction');
    const r = rawDir === undefined ? 'row' : normVal(rawDir);
    if (r === 'inherit') {
      const dp = domParentIndexOf(i);
      resolvedFlexDirection[i] = (dp !== null && dp >= 0) ? resolvedFlexDirection[dp] : null;
    } else if (r === 'initial' || r === 'unset' || r === 'revert' || r === 'revert-layer' || r === '') {
      resolvedFlexDirection[i] = 'row';
    } else {
      resolvedFlexDirection[i] = r;
    }
  }

  // Compute maps with resolved `display` / `position` into values for downstream evaluation.
  for (let i = 0; i < chainInfos.length; i += 1) {
    const mergedVals = new Map(maps[i].values);
    mergedVals.set('display', effectiveDisplay[i] === null ? 'inherit-unresolved' : effectiveDisplay[i]);
    if (effectiveDisplay[i] === null) mergedVals.delete('display');
    mergedVals.set('position', resolvedPositionArr[i] === null ? 'static' : resolvedPositionArr[i]);
    maps[i] = { ...maps[i], values: mergedVals };
  }

  const externalCbPx = opts.containingBlockWidthPx !== undefined ? opts.containingBlockWidthPx
    : (ctx.containingBlockWidthPx !== undefined ? ctx.containingBlockWidthPx : null);
  const viewportWidthPx = opts.viewportWidthPx !== undefined ? opts.viewportWidthPx
    : (ctx.viewportWidthPx !== undefined ? ctx.viewportWidthPx : null);
  const hasExternalFixedCb = typeof externalCbPx === 'number' && Number.isFinite(externalCbPx) && externalCbPx >= 0;
  const hasFixedViewport = typeof viewportWidthPx === 'number' && Number.isFinite(viewportWidthPx) && viewportWidthPx >= 0;

  const results = new Array(chainInfos.length).fill(null);

  const cbEnvForNode = (idx) => {
    const pos = resolvedPositionArr[idx] || 'static';
    const lp = layoutParentIndexOf(idx);
    if (pos === 'fixed') {
      return {
        cbFixed: hasFixedViewport,
        cbLabel: hasFixedViewport ? `viewport (${viewportWidthPx}px)` : 'viewport (viewportWidthPx not provided)',
        isFlexItem: false,
        isGridItem: false,
      };
    }
    if (pos === 'absolute') {
      if (lp !== null && lp >= 0) {
        const pr = results[lp];
        return { cbFixed: Boolean(pr && pr.fixed), cbLabel: `positioned ancestor chain[${lp}]`, isFlexItem: false, isGridItem: false };
      }
      return {
        cbFixed: hasFixedViewport,
        cbLabel: hasFixedViewport ? `initial containing block (viewport ${viewportWidthPx}px)` : 'initial containing block (viewportWidthPx not provided)',
        isFlexItem: false,
        isGridItem: false,
      };
    }
    if (lp !== null && lp >= 0) {
      const pDisp = effectiveDisplay[lp];
      const pPos = resolvedPositionArr[lp] || 'static';
      const pr = results[lp];
      const pMap = maps[lp].values;
      const parentFlexDir = resolvedFlexDirection[lp];
      const dirKnown = parentFlexDir === 'row' || parentFlexDir === 'row-reverse' || parentFlexDir === 'column' || parentFlexDir === 'column-reverse';
      const mainAxisHorizontal = parentFlexDir === 'row' || parentFlexDir === 'row-reverse';
      const trackInfo = isGridDisplay(pDisp) ? resolveGridTrackWidth(pMap, maps[idx].values, chainInfos[idx].structural || buildStructuralForFlatIdx(chainInfos[idx].flatIdx, model, null)) : null;
      return {
        cbFixed: Boolean(pr && pr.fixed),
        cbLabel: `containing block chain[${lp}] (display:${pDisp}, width ${pr && pr.fixed ? 'proven fixed' : 'unproven'})`,
        isFlexItem: !ABSOLUTE_POSITIONS.has(pPos) && isFlexDisplay(pDisp) && dirKnown,
        flexDirectionUnproven: isFlexDisplay(pDisp) && !dirKnown,
        flexMainAxisHorizontal: mainAxisHorizontal,
        parentFlexDirection: parentFlexDir,
        isGridItem: !ABSOLUTE_POSITIONS.has(pPos) && isGridDisplay(pDisp),
        gridTrackFixedPx: trackInfo ? trackInfo.fixed : false,
        gridTrackWidthPx: trackInfo && trackInfo.widthPx !== undefined ? trackInfo.widthPx : null,
        gridTrackLabel: trackInfo ? trackInfo.label : null,
      };
    }
    // Root-most layout element in supplied chain:
    return {
      cbFixed: hasExternalFixedCb || hasFixedViewport,
      cbLabel: hasExternalFixedCb ? `explicit containingBlockWidthPx=${externalCbPx}px` : (hasFixedViewport ? `viewport (${viewportWidthPx}px)` : 'unproven root containing block'),
      isFlexItem: false,
      isGridItem: false,
    };
  };

  for (let i = 0; i < chainInfos.length; i += 1) {
    const map = maps[i].values;
    const disp = effectiveDisplay[i];
    if (disp === null || disp === undefined) {
      results[i] = { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_UNRESOLVED, display: null, evidence: [`chain[${i}] display could not be resolved (display:inherit with unknown parent display)`] };
      continue;
    }
    if (disp === 'none') {
      results[i] = { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_NONE, display: disp, evidence: [`chain[${i}] display:none`] };
      continue;
    }
    if (disp === 'contents') {
      results[i] = { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_CONTENTS, display: disp, evidence: [`chain[${i}] display:contents (transparent box, skipped for child containing block)`] };
      continue;
    }
    const env = cbEnvForNode(i);
    const evaluated = evaluateElementWidth(map, { ...env, label: i === lastIdx ? 'slot element' : `chain[${i}]` });
    results[i] = { ...evaluated, display: disp };
  }

  // If target's flex direction on parent could not be resolved, refuse rather than guess horizontal axis.
  const targetCbEnv = cbEnvForNode(lastIdx);
  // Consistency guard: if the target declares flex-item layout properties (flex-shrink/flex-basis/flex-grow)
  // but its parent layout container is not proven to be display:flex/inline-flex, the parent flex container
  // styling context is incomplete (e.g. missing parent rule / lost parent tag-class on tuple nodes) -> refuse.
  {
    const pos = resolvedPositionArr[lastIdx] || 'static';
    const lp = layoutParentIndexOf(lastIdx);
    const parentIsFlex = lp !== null && lp >= 0 && !ABSOLUTE_POSITIONS.has(pos) && isFlexDisplay(effectiveDisplay[lp]);
    if (!parentIsFlex && !ABSOLUTE_POSITIONS.has(pos)) {
      const tMap = maps[lastIdx].values;
      const hasFlexItemProp = tMap.get('flex-shrink') !== undefined || tMap.get('flex-grow') !== undefined || tMap.get('flex-basis') !== undefined;
      if (hasFlexItemProp && tMap.get('flex') === undefined) {
        // Note: `flex` shorthand already expands into the three longhands above, so checking them covers `flex` too.
      }
      if (hasFlexItemProp) {
        return {
          proven: false,
          reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_PARENT_UNPROVEN,
          evidence: [`target element declares flex item property (flex-shrink:${tMap.get('flex-shrink')}, flex-grow:${tMap.get('flex-grow') || '0'}, flex-basis:${tMap.get('flex-basis') || 'auto'}) but parent layout container is not proven display:flex/inline-flex (parent chain container style incomplete)`],
        };
      }
    }
  }
  if (targetCbEnv.flexDirectionUnproven) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX,
      evidence: [`flex container parent flex-direction:${targetCbEnv.parentFlexDirection} is not a known keyword — cannot determine main axis`],
    };
  }

  const targetRes = results[lastIdx];
  if (!targetRes || !targetRes.fixed) {
    return {
      proven: false,
      reasonCode: targetRes ? targetRes.reasonCode : INTRINSIC_WIDTH_REASON_CODES.UNPROVEN_WIDTH,
      evidence: targetRes ? targetRes.evidence : ['no target width resolved'],
    };
  }

  // Containing block chain verification: every layout ancestor between target and root must have proven fixed width.
  const targetPos = resolvedPositionArr[lastIdx] || 'static';
  if (!ABSOLUTE_POSITIONS.has(targetPos)) {
    let cur = layoutParentIndexOf(lastIdx);
    const visited = new Set();
    while (cur !== null && cur >= 0 && !visited.has(cur)) {
      visited.add(cur);
      const pr = results[cur];
      if (!pr || !pr.fixed) {
        return {
          proven: false,
          reasonCode: INTRINSIC_WIDTH_REASON_CODES.ANCESTOR_CHAIN_UNPROVEN,
          evidence: [
            ...(targetRes.evidence || []),
            `containing block chain broken at ancestor chain[${cur}]: width not proven fixed (${pr ? (pr.evidence[0] || pr.reasonCode) : 'missing'})`,
          ],
        };
      }
      cur = layoutParentIndexOf(cur);
    }
  }

  const tMap = maps[lastIdx].values;
  const posIssue = checkPositionConstraints(tMap, cbEnvForNode(lastIdx).cbFixed);
  if (posIssue) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.POSITION_CONSTRAINT_UNSAFE, evidence: [...targetRes.evidence, posIssue] };
  }

  const marginIssue = checkNegativeOrAutoMargin(tMap);
  if (marginIssue) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MARGIN_UNSAFE, evidence: [...targetRes.evidence, marginIssue] };
  }

  const sideEffects = checkSlotTextSideEffects(tMap, opts, slot, maps[lastIdx].pseudoSelectors || []);
  if (!sideEffects.ok) {
    return { proven: false, reasonCode: sideEffects.reasonCode, evidence: [...targetRes.evidence, sideEffects.detail] };
  }

  const evidence = [...targetRes.evidence, ...sideEffects.advisories];
  if (opts.allowComputedStyleOverlay !== true && ((slot && slot.computedStyle != null) || (located.targetInfo && located.targetInfo.node && located.targetInfo.node.computedStyle != null))) {
    evidence.push('note: computedStyle fields were present but ignored by default (runtime computed px snapshots are not static CSS declarations; pass allowComputedStyleOverlay:true only for trusted precomputed declarations)');
  }

  const out = { proven: true, reasonCode: targetRes.reasonCode, evidence };
  if (targetRes.widthPx !== null && targetRes.widthPx !== undefined) out.provenWidthPx = targetRes.widthPx;
  else if (targetRes.percentOfCb !== undefined) out.widthPercentOfContainingBlock = targetRes.percentOfCb;
  return out;
}

function hasSlotOwnStyles(slot, opts) {
  if (!slot || typeof slot !== 'object') return false;
  if (slot.style != null) return true;
  if (opts && opts.allowComputedStyleOverlay === true && slot.computedStyle != null) return true;
  return false;
}

function normalizeCtx(styleContext) {
  if (styleContext === undefined || styleContext === null) return { ctx: {}, invalid: false };
  if (Array.isArray(styleContext)) return { ctx: { rules: styleContext }, invalid: false };
  if (typeof styleContext === 'string') return { ctx: { cssText: styleContext }, invalid: false };
  if (isPlainObj(styleContext)) return { ctx: styleContext, invalid: false };
  return { ctx: {}, invalid: true };
}

function isTextSlotDescriptor(slot) {
  if (!slot || typeof slot !== 'object') return false;
  const kind = slot.kind !== undefined ? slot.kind : (slot.type !== undefined ? slot.type : slot.slotKind);
  if (kind === 1) return true;
  if (typeof kind === 'string') return kind.toLowerCase().replace(/[_\-\s]/g, '') === 'text';
  return slot.textSlot === true || slot.isTextSlot === true;
}

function slotKindText(slot) {
  if (!slot || typeof slot !== 'object') return String(slot);
  const kind = slot.kind !== undefined ? slot.kind : (slot.type !== undefined ? slot.type : slot.slotKind);
  return String(kind);
}

/**
 * Statically prove that a text slot's CSS box width is independent of its text content length.
 * Conservative "better miss than false-positive" safety contract (see docs/04 §6.2.5 and M26 pen-run.mjs).
 *
 * Pure function, browser-safe (zero node:* imports), never mutates inputs.
 * Only explicit CSS declarations (`node.style` / `slot.style` / matched static CSS rules) are trusted by default;
 * runtime scalar fields like `slot.width` never override CSS, and `computedStyle` is ignored unless
 * `options.allowComputedStyleOverlay === true`.
 */
export function proveIntrinsicWidthIsolation(slot, styleContext, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!isTextSlotDescriptor(slot)) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.NOT_TEXT_SLOT,
      evidence: [`slot kind/type '${slotKindText(slot)}' is not a text slot`],
    };
  }

  const norm = normalizeCtx(styleContext);
  if (norm.invalid) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.INVALID_STYLE_CONTEXT, evidence: [`styleContext must be an object, rules array, or CSS string (got ${typeof styleContext})`] };
  }

  const ctx = { ...norm.ctx };
  for (const k of ['containingBlockWidthPx', 'viewportWidthPx']) {
    if (opts[k] !== undefined && ctx[k] === undefined) ctx[k] = opts[k];
  }
  let effSlot = slot;
  if (opts.allowComputedStyleOverlay === true && opts.computedStyle && slot.computedStyle === undefined) {
    effSlot = { ...slot, computedStyle: opts.computedStyle };
  }

  const ruleBag = normalizeRuleList(ctx, opts);
  const hasSlotStyles = hasSlotOwnStyles(effSlot, opts);
  const hasNodeTree = Boolean(
    ctx.node || ctx.element || Array.isArray(ctx.nodes) || Array.isArray(ctx.elements)
    || Array.isArray(ctx.ancestors) || (effSlot && Array.isArray(effSlot.ancestors))
    || (effSlot && isPlainObj(effSlot.node)) || (effSlot && isPlainObj(effSlot.element)),
  );

  if (!ruleBag.sawStyleSheet && !hasSlotStyles && !hasNodeTree) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.NO_STYLE_CONTEXT,
      evidence: ['no CSS rules, node.style/slot.style, or node/ancestor style chain provided — static prover never guesses without CSS evidence'],
    };
  }

  if (ruleBag.nonFlat) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.CONDITIONAL_CSS_UNRESOLVED,
      evidence: ['styleContext contains conditional group rules (@media/@supports/@container/@layer or non-style rule.type) whose activation state is not statically known; pre-filter active rules'],
    };
  }

  return runSlotProof(effSlot, ctx, opts, {
    flatRules: ruleBag.flatRules,
    unprovenWidthRules: ruleBag.unprovenWidthRules,
  });
}

/**
 * Prove intrinsic width isolation for all slots across an array of template descriptors.
 * Pure JS (browser-safe, no node: imports, does not mutate inputs).
 */
export function proveTemplatesIntrinsicWidth(templates, styleContext, options = {}) {
  if (!Array.isArray(templates)) throw new TypeError('proveTemplatesIntrinsicWidth: templates must be an array');
  const opts = options && typeof options === 'object' ? options : {};
  const perTemplate = [];
  const flat = [];
  let slotCount = 0;
  let textSlotCount = 0;
  let provenCount = 0;

  for (let ti = 0; ti < templates.length; ti += 1) {
    const tpl = templates[ti] || {};
    const slots = Array.isArray(tpl.slots) ? tpl.slots : [];
    let baseCtx = styleContext;
    if (isPlainObj(styleContext) && isPlainObj(styleContext.byTemplate)) {
      const key = tpl.templateSourceId !== undefined ? tpl.templateSourceId : (tpl.templateId !== undefined ? tpl.templateId : (tpl.name !== undefined ? tpl.name : ti));
      if (styleContext.byTemplate[key] !== undefined) baseCtx = styleContext.byTemplate[key];
    }
    const tplCtx = isPlainObj(baseCtx) ? { ...baseCtx } : { rules: baseCtx };
    if (!tplCtx.nodes) {
      const tplNodes = Array.isArray(tpl.nodes) ? tpl.nodes : (tpl.layout && Array.isArray(tpl.layout.nodes) ? tpl.layout.nodes : undefined);
      if (tplNodes) tplCtx.nodes = tplNodes;
    }
    if (!tplCtx.rules && !tplCtx.styleRules) {
      if (Array.isArray(tpl.styleRules)) tplCtx.rules = tpl.styleRules;
      else if (Array.isArray(tpl.rules)) tplCtx.rules = tpl.rules;
    }

    const tProofs = [];
    for (let si = 0; si < slots.length; si += 1) {
      const s = slots[si] || {};
      slotCount += 1;
      const isText = isTextSlotDescriptor(s);
      const res = proveIntrinsicWidthIsolation(s, tplCtx, opts);
      const entry = {
        templateIndex: ti,
        templateSourceId: tpl.templateSourceId !== undefined ? String(tpl.templateSourceId) : undefined,
        slotIndex: si,
        name: s.name !== undefined ? String(s.name) : `slot_${si}`,
        slotKind: isText ? 'text' : String(s.kind !== undefined ? s.kind : s.type),
        proven: Boolean(res.proven),
        reasonCode: res.reasonCode,
        evidence: Array.isArray(res.evidence) ? res.evidence.slice() : [],
      };
      if (res.provenWidthPx !== undefined) entry.provenWidthPx = res.provenWidthPx;
      if (res.widthPercentOfContainingBlock !== undefined) entry.widthPercentOfContainingBlock = res.widthPercentOfContainingBlock;
      if (isText) {
        textSlotCount += 1;
        if (entry.proven) provenCount += 1;
      }
      tProofs.push(entry);
      flat.push(entry);
    }
    perTemplate.push({
      templateIndex: ti,
      templateSourceId: tpl.templateSourceId !== undefined ? String(tpl.templateSourceId) : undefined,
      proofs: tProofs,
    });
  }

  return {
    version: INTRINSIC_WIDTH_PROOF_VERSION,
    summary: {
      templateCount: templates.length,
      slotCount,
      textSlotCount,
      provenCount,
      unprovenTextCount: textSlotCount - provenCount,
    },
    proofs: flat,
    templates: perTemplate,
  };
}
