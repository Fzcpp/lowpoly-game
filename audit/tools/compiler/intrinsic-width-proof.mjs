import {
  parseSelector,
} from '../css-state-compiler/selector-ast.mjs';
import {
  compileSelectorList,
} from '../css-state-compiler/state-conditions.mjs';
import { splitSelectorListText } from '../css-state-compiler/selector-ast.mjs';

export const INTRINSIC_WIDTH_PROOF_VERSION = 'intrinsic-width-proof-1';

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
  INLINE_NON_BLOCKIFIED: 'inline-non-blockified',
  SHRINK_TO_FIT: 'shrink-to-fit',
  MAX_WIDTH_LESS_THAN_WIDTH: 'max-width-less-than-width',
  FLEX_ITEM_AUTO_MIN_WIDTH: 'flex-item-auto-min-width',
  FLEX_ITEM_SHRINKABLE: 'flex-item-shrinkable',
  FLEX_ITEM_UNPROVEN_FLEX: 'flex-item-unproven-flex',
  GRID_ITEM_AUTO_MIN_WIDTH: 'grid-item-auto-min-width',
  PERCENTAGE_UNPROVEN_CONTAINING_BLOCK: 'percentage-unproven-containing-block',
  WIDTH_AUTO: 'width-auto',
  WIDTH_INTRINSIC_KEYWORD: 'width-intrinsic-keyword',
  WIDTH_NON_PX_LENGTH: 'width-non-px-length',
  WIDTH_UNRESOLVED_EXPRESSION: 'width-unresolved-expression',
  MIN_WIDTH_INTRINSIC_OR_AUTO: 'min-width-intrinsic-or-auto',
  MIN_MAX_CONFLICT: 'min-max-conflict',
  BOX_MODEL_UNPROVEN: 'box-sizing-padding-border-unproven',
  WRITING_MODE_VERTICAL: 'writing-mode-vertical',
  DIRECTION_RTL: 'direction-rtl',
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
  UNPROVEN_WIDTH: 'intrinsic-width-unproven',
});

const PX_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(?:px)?$/i;
const NUM_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))$/;
const NON_PX_UNIT_RE = /(?:\d|\.\d)(?:em|rem|vw|vh|vmin|vmax|ch|ex|cap|ic|lh|rlh|cm|mm|q|in|pt|pc|svw|svh|lvw|lvh|dvw|dvh)\b/i;
const INTRINSIC_WIDTH_KEYWORDS = new Set([
  'auto', 'fit-content', 'max-content', 'min-content', 'stretch', 'fill-available',
  '-webkit-fill-available', '-moz-fit-content', '-moz-max-content', '-moz-min-content',
]);
const CLIP_OVERFLOW = new Set(['hidden', 'clip', 'scroll', 'auto', 'overlay']);
const NO_WRAP_WHITE_SPACES = new Set(['nowrap', 'pre']);
const CONTAIN_WIDTH_TOKENS = new Set(['strict', 'content', 'size', 'inline-size']);
const ABSOLUTE_POSITIONS = new Set(['absolute', 'fixed']);

const TRACKED_PROPERTIES = new Set([
  'width', 'min-width', 'max-width', 'box-sizing', 'display', 'position',
  'flex', 'flex-grow', 'flex-shrink', 'flex-basis',
  'height', 'min-height', 'max-height',
  'padding-left', 'padding-right', 'padding-top', 'padding-bottom',
  'border-left-width', 'border-right-width', 'border-left-style', 'border-right-style',
  'margin-left', 'margin-right', 'left', 'right',
  'overflow', 'overflow-x', 'overflow-y', 'white-space', 'writing-mode', 'direction', 'contain', 'float', 'table-layout',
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

export function parseDeclarations(input) {
  const list = [];
  const push = (propRaw, valRaw) => {
    const prop = normalizePropName(propRaw);
    if (!prop || prop.startsWith('--')) return;
    if (!TRACKED_PROPERTIES.has(prop) && !['padding', 'margin', 'border', 'border-left', 'border-right', 'border-width'].includes(prop)) return;
    let value = stripComments(String(valRaw == null ? '' : valRaw)).trim();
    let important = false;
    if (/!\s*important\s*$/i.test(value)) {
      important = true;
      value = value.replace(/!\s*important\s*$/i, '').trim();
    }
    if (!value) return;
    list.push({ prop, value: value.replace(/\s+/g, ' '), important });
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
      const t = value.split(/\s+/).filter(Boolean);
      if (t.length >= 1 && t.length <= 4) {
        const top = t[0];
        const right = t.length > 1 ? t[1] : t[0];
        const bottom = t.length > 2 ? t[2] : t[0];
        const left = t.length > 3 ? t[3] : right;
        pushProp(`${prop}-left`, left, important);
        pushProp(`${prop}-right`, right, important);
      }
    } else if (prop === 'border-width') {
      const t = value.split(/\s+/).filter(Boolean);
      if (t.length >= 1 && t.length <= 4) {
        const left = t.length > 3 ? t[3] : (t[1] !== undefined ? t[1] : t[0]);
        const right = t.length > 1 ? t[1] : t[0];
        pushProp('border-left-width', left, important);
        pushProp('border-right-width', right, important);
      }
    } else if (prop === 'border' || prop === 'border-left' || prop === 'border-right') {
      const sides = prop === 'border' ? ['left', 'right'] : [prop.slice(7)];
      const tokens = value.split(/\s+/).filter(Boolean);
      for (const side of sides) {
        let widthSet = false;
        let styleNone = false;
        for (const tok of tokens) {
          if (PX_RE.test(tok) || /^(?:thin|medium|thick)$/i.test(tok)) {
            pushProp(`border-${side}-width`, tok, important);
            widthSet = true;
          } else if (/^(?:none|hidden)$/i.test(tok)) {
            styleNone = true;
          }
        }
        if (!widthSet && styleNone) pushProp(`border-${side}-width`, '0px', important);
      }
    } else if (prop === 'flex') {
      const v = normVal(value);
      if (v === 'none') {
        pushProp('flex-grow', '0', important);
        pushProp('flex-shrink', '0', important);
        pushProp('flex-basis', 'auto', important);
      } else if (v === 'auto') {
        pushProp('flex-grow', '1', important);
        pushProp('flex-shrink', '1', important);
        pushProp('flex-basis', 'auto', important);
      } else if (v === 'initial') {
        pushProp('flex-grow', '0', important);
        pushProp('flex-shrink', '1', important);
        pushProp('flex-basis', 'auto', important);
      } else {
        const tokens = v.split(/\s+/).filter(Boolean);
        const gIdx = tokens.findIndex((t) => NUM_RE.test(t));
        if (gIdx !== -1) {
          const grow = tokens[gIdx];
          const rest = tokens.slice(gIdx + 1);
          let shrink = '1';
          let basis = '0%';
          if (rest.length > 0) {
            if (NUM_RE.test(rest[0])) {
              shrink = rest[0];
              if (rest.length > 1) basis = rest[1];
            } else {
              basis = rest[0];
            }
          }
          pushProp('flex-grow', grow, important);
          pushProp('flex-shrink', shrink, important);
          pushProp('flex-basis', basis, important);
        } else if (tokens.length === 1 && (PX_RE.test(tokens[0]) || tokens[0].endsWith('%') || tokens[0] === 'content')) {
          pushProp('flex-basis', tokens[0], important);
        }
      }
    } else {
      pushProp(prop, value, important);
    }
  }
  return out;
}

function parsePx(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === '' || s === 'auto' || s === 'none') return null;
  const m = s.match(PX_RE);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function classifyLength(raw, defaultValue) {
  const v = raw === undefined || raw === '' ? defaultValue : normVal(raw);
  if (v === 'initial' || v === 'unset' || v === 'revert') return { kind: 'keyword', value: defaultValue, raw: v };
  if (/(?:var|env|calc|min|max|clamp)\s*\(/i.test(v)) return { kind: 'unresolved', value: v };
  if (v.endsWith('%')) {
    const num = Number(v.slice(0, -1));
    return Number.isFinite(num) ? { kind: 'percent', value: num, raw: v } : { kind: 'unknown', value: v };
  }
  if (INTRINSIC_WIDTH_KEYWORDS.has(v)) return { kind: 'keyword', value: v, raw: v };
  if (v === 'none') return { kind: 'none', value: v, raw: v };
  if (NON_PX_UNIT_RE.test(v)) return { kind: 'non-px', value: v, raw: v };
  const px = parsePx(v);
  if (px !== null) return { kind: 'px', value: px, raw: v };
  return { kind: 'unknown', value: v, raw: v };
}

function compoundSpecificity(comp) {
  let a = 0;
  let b = 0;
  let c = 0;
  if (comp.id) a += 1;
  b += comp.classes.length + comp.attributes.length;
  if (comp.tag && comp.tag !== '*') c += 1;
  b += comp.pseudoClasses.length;
  c += comp.pseudoElements.length;
  for (const p of comp.pseudoClasses) {
    if (p.name === 'where') continue;
    if ((p.name === 'is' || p.name === 'not') && Array.isArray(p.selectors)) {
      let best = [0, 0, 0];
      for (const chain of p.selectors) {
        const s = chainSpecificity(chain);
        if (s[0] > best[0] || (s[0] === best[0] && (s[1] > best[1] || (s[1] === best[1] && s[2] > best[2])))) best = s;
      }
      a += best[0]; b += best[1]; c += best[2];
    }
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
    if (a.layer === 'inline') return 1;
    if (b.layer === 'inline') return -1;
    if (a.layer === 'computed') return 1;
    if (b.layer === 'computed') return -1;
    if (a.layer === 'slot-computed') return 1;
    if (b.layer === 'slot-computed') return -1;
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

function buildSelectorCache() {
  const cache = new Map();
  return {
    lookup(selText) {
      if (cache.has(selText)) return cache.get(selText);
      let res;
      try {
        const ast = parseSelector(selText);
        const compiled = compileSelectorList(selText, { collectErrors: true });
        res = { ok: true, chains: ast.selectors, compiled };
      } catch (err) {
        res = { ok: false, error: String((err && err.message) || err) };
      }
      cache.set(selText, res);
      return res;
    },
  };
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
    else if (Array.isArray(ctx.styleSheet.rules)) pushSource(ctx.styleSheet.rules);
    else nonFlat = true;
  }
  if (ctx.stylesheet != null) {
    sawStyleSheet = true;
    if (Array.isArray(ctx.stylesheet)) pushSource(ctx.stylesheet);
    else if (Array.isArray(ctx.stylesheet.rules)) pushSource(ctx.stylesheet.rules);
    else nonFlat = true;
  }
  if (Array.isArray(ctx.stylesheets)) {
    for (const sh of ctx.stylesheets) {
      sawStyleSheet = true;
      if (Array.isArray(sh)) pushSource(sh);
      else if (sh && Array.isArray(sh.rules)) pushSource(sh.rules);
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
      // Allow { [selector]: declarationsObject } map form too.
      if (src.selector !== undefined || src.selectorText !== undefined) {
        entries.push({ ...src, _order: order++ });
      } else {
        for (const [sel, decls] of Object.entries(src)) {
          entries.push({ selector: sel, declarations: decls, _order: order++ });
        }
      }
    }
  }

  const selectorCache = buildSelectorCache();
  const flatRules = [];
  const unsafeSelectors = [];
  for (const r of entries) {
    const selRaw = r.selector !== undefined ? r.selector : r.selectorText;
    if (selRaw === undefined || selRaw === null) continue;
    const selText = String(selRaw).trim();
    if (!selText) continue;
    const declSource = r.declarations !== undefined ? r.declarations : (r.style !== undefined ? r.style : (r.cssText !== undefined ? r.cssText : null));
    if (declSource == null) continue;
    for (const branch of splitSelectorListText(selText)) {
      if (!branch) continue;
      const looked = selectorCache.lookup(branch);
      if (!looked.ok) {
        unsafeSelectors.push(`${branch} (${looked.error})`);
        continue;
      }
      flatRules.push({ branchSelector: branch, fullSelector: selText, declSource, order: r._order, looked });
    }
  }

  return {
    flatRules,
    nonFlat: nonFlat && opts.allowNonFlatCss !== true,
    sawStyleSheet: sawStyleSheet || entries.length > 0 || sources.length > 0,
    unsafeSelectors,
    selectorCache,
  };
}

function normalizeClasses(node) {
  const raw = node.staticClasses !== undefined ? node.staticClasses
    : (node.classes !== undefined ? node.classes : (node.className !== undefined ? node.className : (node.attrs && node.attrs.class)));
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  if (raw instanceof Set) return Array.from(raw).map(String);
  if (typeof raw === 'string') return raw.split(/\s+/).filter(Boolean);
  return [];
}

function normalizeAttrs(node) {
  const out = {};
  if (isPlainObj(node.attrs)) {
    for (const [k, v] of Object.entries(node.attrs)) {
      if (v !== undefined && v !== null && typeof v !== 'object') out[k] = v;
    }
  }
  if (isPlainObj(node.attributes) && node.attributes.id !== undefined && out.id === undefined) out.id = node.attributes.id;
  if (node.id !== undefined && node.id !== null) out.id = node.id;
  return out;
}

const UA_DEFAULT_DISPLAY = Object.freeze({
  span: 'inline', a: 'inline', label: 'inline', strong: 'inline', em: 'inline', b: 'inline', i: 'inline',
  small: 'inline', code: 'inline', time: 'inline', mark: 'inline', abbr: 'inline', sub: 'inline', sup: 'inline',
  font: 'inline', u: 'inline', s: 'inline', strike: 'inline', cite: 'inline', q: 'inline', kbd: 'inline', samp: 'inline',
  '::before': 'inline', '::after': 'inline',
});

function tagOf(node) {
  if (!node || typeof node !== 'object') return 'div';
  const raw = node.tag !== undefined ? node.tag : (node.tagName !== undefined ? node.tagName : (node.nodeName !== undefined ? node.nodeName : 'div'));
  const s = String(raw || 'div').toLowerCase();
  return s === '#text' || s === '#document' ? 'div' : s;
}

function readParentIdx(rawNode, nodeCount) {
  if (!rawNode || typeof rawNode !== 'object') return null;
  let p;
  if (rawNode.parentLocalIndex !== undefined) p = rawNode.parentLocalIndex;
  else if (rawNode.parentIndex !== undefined) p = rawNode.parentIndex;
  else if (typeof rawNode.parent === 'number' || rawNode.parent === null) p = rawNode.parent;
  else return null;
  if (p === null || p === undefined || p === -1 || p === 0xffffffff) return null;
  return typeof p === 'number' && Number.isInteger(p) && p >= 0 && p < nodeCount ? p : null;
}

function buildStructural(nodeIdx, nodes, indexInfo, explicitStructural) {
  if (explicitStructural && typeof explicitStructural === 'object') {
    return {
      isRoot: !explicitStructural.parentCount && explicitStructural.isRoot !== false,
      hasChildren: false,
      hasText: false,
      ...explicitStructural,
    };
  }
  if (nodes && nodeIdx !== null && nodeIdx !== undefined && nodeIdx >= 0 && nodeIdx < nodes.length) {
    const { childrenOfParent } = indexInfo;
    const p = readParentIdx(nodes[nodeIdx], nodes.length);
    const sibs = childrenOfParent.get(p) || [nodeIdx];
    const pos = sibs.indexOf(nodeIdx);
    const idx1 = pos >= 0 ? pos + 1 : 1;
    const tag = tagOf(nodes[nodeIdx]);
    const typeSibs = sibs.filter((si) => tagOf(nodes[si]) === tag);
    const typeIdx = typeSibs.indexOf(nodeIdx) + 1;
    const kids = childrenOfParent.get(nodeIdx) || [];
    const hasChildren = Array.isArray(nodes[nodeIdx].children) ? nodes[nodeIdx].children.length > 0 : kids.length > 0;
    const hasText = typeof nodes[nodeIdx].text === 'string' && nodes[nodeIdx].text.length > 0;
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
  return undefined;
}

function buildIndexInfo(nodes) {
  const childrenOfParent = new Map();
  if (Array.isArray(nodes)) {
    for (let i = 0; i < nodes.length; i += 1) {
      const p = readParentIdx(nodes[i], nodes.length);
      if (!childrenOfParent.has(p)) childrenOfParent.set(p, []);
      childrenOfParent.get(p).push(i);
    }
  }
  return { childrenOfParent };
}

function summarizeForSelector(node, structural) {
  const pseudoStates = {};
  if (isPlainObj(node.pseudoStates)) Object.assign(pseudoStates, node.pseudoStates);
  const out = {
    tag: tagOf(node),
    classes: normalizeClasses(node),
    attrs: normalizeAttrs(node),
    pseudoStates,
  };
  if (node.id !== undefined) out.id = node.id;
  if (structural) out.structural = structural;
  return out;
}

function matchChainWithCompiled(looked, branchSelector, stateContext) {
  // Find branch index inside full selectorText by matching compiled.conditions[i].selector === branchSelector,
  // while verifying pseudoElements on that specific branch only.
  const conditions = looked.compiled.conditions;
  for (let i = 0; i < conditions.length; i += 1) {
    const cond = conditions[i];
    if (cond.selector !== branchSelector && cond.selector !== branchSelector.trim()) continue;
    if (cond.targetPseudo !== null || (cond.pseudoElements && cond.pseudoElements.length > 0)) continue;
    const chainAst = looked.chains[i] || null;
    if (chainAst) {
      if (chainHasUnsupportedPseudo(chainAst)) continue;
      if (chainHasTextStatePseudo(chainAst)) return { matched: false, textStatePseudo: true };
    }
    const r = cond.evaluateDetailed(stateContext);
    if (r && r.matched) return { matched: true, specificity: chainAst ? chainSpecificity(chainAst) : [0, 0, 1] };
  }
  return { matched: false, textStatePseudo: false };
}

function computeResolvedStyleMap(nodeInfo, allRules, ctxForStructural) {
  // nodeInfo: { node, nodeIndex, ancestors (nearest-first), prevSiblings (nearest-first) }
  const candidates = new Map();
  const pseudoSelectors = [];
  const ancestorsSummaries = nodeInfo.ancestors.map((a) => {
    const s = summarizeForSelector(a.node || a, undefined);
    return s;
  });

  const structural = buildStructural(nodeInfo.nodeIndex, ctxForStructural.nodes, ctxForStructural.indexInfo, nodeInfo.node && nodeInfo.node.structural);
  const stateContext = {
    self: summarizeForSelector(nodeInfo.node || {}, structural),
    ancestors: ancestorsSummaries,
    structural,
  };
  if (nodeInfo.prevSiblings && nodeInfo.prevSiblings.length > 0) {
    stateContext.prevSiblings = nodeInfo.prevSiblings.map((s) => summarizeForSelector(s.node || s, undefined));
    stateContext.prevSiblingsFromNearest = true;
  }

  let order = 0;
  for (const r of allRules) {
    const looked = r.looked;
    const m = matchChainWithCompiled(looked, r.branchSelector, stateContext);
    if (m.textStatePseudo) {
      // Only flag when it actually matches this node! Re-check without the early bail:
      const realMatch = checkTextStateSelectorActuallyMatches(r, stateContext);
      if (realMatch) pseudoSelectors.push(r.branchSelector);
    }
    if (!m.matched) continue;
    const decls = parseDeclarations(r.declSource);
    for (const d of decls) {
      const cand = {
        value: d.value,
        important: d.important,
        layer: 'rule',
        specificity: m.specificity,
        order: order++,
        originSelector: r.branchSelector,
      };
      const prev = candidates.get(d.prop);
      if (!prev || compareCand(cand, prev) >= 0) candidates.set(d.prop, cand);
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
        order: order * 10000 + (localOrder++),
      };
      const prev = candidates.get(d.prop);
      if (!prev || compareCand(cand, prev) >= 0) candidates.set(d.prop, cand);
    }
  };

  if (nodeInfo.node) {
    if (nodeInfo.node.computedStyle != null) putLocal(nodeInfo.node.computedStyle, 'computed');
    else if (nodeInfo.node.computedStyles != null) putLocal(nodeInfo.node.computedStyles, 'computed');
    const inlineSrc = nodeInfo.node.style !== undefined ? nodeInfo.node.style : (nodeInfo.node.inlineStyle !== undefined ? nodeInfo.node.inlineStyle : nodeInfo.node.cssText);
    if (inlineSrc != null) putLocal(inlineSrc, 'inline');
    for (const [field, prop] of [['minWidth', 'min-width'], ['maxWidth', 'max-width'], ['boxSizing', 'box-sizing'], ['whiteSpace', 'white-space'], ['flexBasis', 'flex-basis']]) {
      if (nodeInfo.node[field] !== undefined && nodeInfo.node[field] !== null) {
        putLocal({ [prop]: nodeInfo.node[field] }, 'computed');
      }
    }
  }

  // UA default display for common HTML tags (only when no rule/inline/computed display was declared).
  // In real CSS, span{width:150px} without display:block stays inline and ignores width -> conservative proof must know this.
  if (!candidates.has('display') && nodeInfo.node) {
    const tag = tagOf(nodeInfo.node);
    const uaDisplay = UA_DEFAULT_DISPLAY[tag];
    if (uaDisplay !== undefined) candidates.set('display', { value: uaDisplay, important: false, layer: 'ua', specificity: [0, 0, 0], order: -1 });
  }

  const values = new Map();
  const meta = new Map();
  for (const [prop, cand] of candidates.entries()) {
    values.set(prop, cand.value);
    meta.set(prop, cand);
  }
  return { values, meta, pseudoSelectors };
}

function checkTextStateSelectorActuallyMatches(r, stateContext) {
  // Test if selector without pseudo-elements matches by stripping ::first-line / ::first-letter tokens.
  const stripped = r.branchSelector.replace(/::?(?:first-line|first-letter)\b/gi, '').trim() || '*';
  try {
    const c = compileSelectorList(stripped);
    const detailed = c.evaluateDetailed(stateContext);
    if (!detailed || !detailed.matched) return false;
    if (/:empty\b/.test(r.branchSelector)) {
      const hasEmpty = c.evaluateDetailed(stateContext);
      return Boolean(hasEmpty && hasEmpty.matched);
    }
    return true;
  } catch {
    return true; // conservative: if selector with :empty/first-line cannot be disproven, flag it
  }
}

function findTargetAndAncestors(slot, ctx) {
  const nodes = Array.isArray(ctx.nodes) ? ctx.nodes : (Array.isArray(ctx.elements) ? ctx.elements : (Array.isArray(slot && slot.nodes) ? slot.nodes : null));
  const indexInfo = buildIndexInfo(nodes);

  let targetNode = null;
  let targetNodeIndex = null;
  if (slot && isPlainObj(slot.node)) targetNode = slot.node;
  else if (slot && isPlainObj(slot.element)) targetNode = slot.element;
  else if (nodes) {
    if (slot && slot.nodeIndex !== undefined && slot.nodeIndex !== null) {
      targetNodeIndex = Number(slot.nodeIndex);
      targetNode = nodes[targetNodeIndex] || null;
    } else if (slot && slot.nodeId !== undefined && slot.nodeId !== null) {
      targetNode = nodes.find((n) => n && (n.id === slot.nodeId || n.nodeId === slot.nodeId || n.key === slot.nodeId)) || null;
      targetNodeIndex = targetNode ? nodes.indexOf(targetNode) : null;
    } else if (slot && slot.ownerNodeLocalIndex !== undefined && slot.ownerNodeLocalIndex !== null) {
      targetNodeIndex = Number(slot.ownerNodeLocalIndex);
      targetNode = nodes[targetNodeIndex] || null;
    }
  }
  if (!targetNode && isPlainObj(ctx.node)) targetNode = ctx.node;
  if (!targetNode && isPlainObj(ctx.element)) targetNode = ctx.element;
  if (!targetNode && isPlainObj(slot) && (slot.tag !== undefined || slot.tagName !== undefined || slot.staticClasses !== undefined || slot.className !== undefined || slot.classes !== undefined || slot.attrs !== undefined)) {
    // Slot itself carries the owner element's tag/class identity (rules-only context without nodes array).
    targetNode = slot;
  }
  if (!targetNode && slot && slot.computedStyle == null && slot.style == null && slot.width === undefined && !slot.fixedWidth) {
    // Last resort: if ctx itself looks like a DOM/computed node (has width/display/computedStyle fields directly), treat ctx as target node.
    if (ctx.width !== undefined || ctx.computedStyle !== undefined || ctx['width'] !== undefined) {
      targetNode = ctx;
    }
  }

  // Ancestor chain (root-most -> nearest-parent):
  let ancestorsRootFirst = [];
  let explicitAncestorsGiven = false;
  let cycle = false;
  if (slot && Array.isArray(slot.ancestors)) {
    ancestorsRootFirst = slot.ancestors.slice().reverse(); // slot.ancestors convention: nearest-first
    explicitAncestorsGiven = true;
  } else if (Array.isArray(ctx.ancestors)) {
    ancestorsRootFirst = ctx.ancestors.slice().reverse();
    explicitAncestorsGiven = true;
  } else if (targetNode && Array.isArray(targetNode.ancestors)) {
    ancestorsRootFirst = targetNode.ancestors.slice().reverse();
    explicitAncestorsGiven = true;
  }

  if (!explicitAncestorsGiven) {
    const nearestFirst = [];
    const seen = new Set();
    if (targetNode) seen.add(targetNode);
    let cur = targetNode;
    while (cur && cur.parentNode && typeof cur.parentNode === 'object') {
      if (seen.has(cur.parentNode)) { cycle = true; break; }
      seen.add(cur.parentNode);
      nearestFirst.push(cur.parentNode);
      cur = cur.parentNode;
    }
    if (nearestFirst.length === 0) {
      cur = targetNode;
      while (cur && isPlainObj(cur.parent)) {
        if (seen.has(cur.parent)) { cycle = true; break; }
        seen.add(cur.parent);
        nearestFirst.push(cur.parent);
        cur = cur.parent;
      }
    }
    if (nearestFirst.length === 0 && nodes && targetNode) {
      const idx = nodes.indexOf(targetNode);
      if (idx !== -1) {
        let p = readParentIdx(nodes[idx], nodes.length);
        const seenIdx = new Set([idx]);
        while (p !== null) {
          if (seenIdx.has(p) || !nodes[p]) { cycle = true; break; }
          seenIdx.add(p);
          nearestFirst.push(nodes[p]);
          p = readParentIdx(nodes[p], nodes.length);
        }
      }
    } else if (nearestFirst.length === 0 && typeof (slot && slot.parentNodeIndex) === 'number' && Array.isArray(nodes)) {
      let p = slot.parentNodeIndex;
      const seenIdx = new Set();
      while (p !== null && p !== undefined && p !== -1 && p !== 0xffffffff) {
        if (seenIdx.has(p) || !nodes[p]) { cycle = true; break; }
        seenIdx.add(p);
        nearestFirst.push(nodes[p]);
        p = readParentIdx(nodes[p], nodes.length);
      }
    }
    ancestorsRootFirst = nearestFirst.reverse();
  }

  const nodeIndexOf = (n) => {
    if (!nodes || !n) return null;
    const idx = nodes.indexOf(n);
    return idx >= 0 ? idx : null;
  };

  const rootChain = ancestorsRootFirst.map((a, i) => {
    const nodeIdx = nodeIndexOf(a);
    const structural = buildStructural(nodeIdx, nodes, indexInfo, a && a.structural);
    return {
      node: a,
      nodeIndex: nodeIdx,
      ancestors: ancestorsRootFirst.slice(0, i).reverse(), // nearest-first
      prevSiblings: null,
      structural,
    };
  });

  let targetInfo = null;
  if (targetNode) {
    const tIdx = nodeIndexOf(targetNode);
    const structural = buildStructural(tIdx !== null ? tIdx : targetNodeIndex, nodes, indexInfo, targetNode.structural);
    const prevSibs = [];
    if (tIdx !== null) {
      const p = readParentIdx(nodes[tIdx], nodes.length);
      const sibs = indexInfo.childrenOfParent.get(p) || [];
      const pos = sibs.indexOf(tIdx);
      if (pos > 0) {
        for (let k = pos - 1; k >= 0; k -= 1) prevSibs.push(nodes[sibs[k]]);
      }
    } else if (targetNode && Array.isArray(targetNode.prevSiblings)) {
      prevSibs.push(...targetNode.prevSiblings);
    }
    targetInfo = {
      node: targetNode,
      nodeIndex: tIdx !== null ? tIdx : (targetNodeIndex !== null ? targetNodeIndex : null),
      ancestors: ancestorsRootFirst.slice().reverse(), // nearest-first
      prevSiblings: prevSibs,
      structural,
    };
  }

  return { rootChain, targetInfo, targetNode, targetNodeIndex, nodes, indexInfo, cycle };
}

function isFlexDisplay(d) {
  return d === 'flex' || d === 'inline-flex';
}

function isGridDisplay(d) {
  return d === 'grid' || d === 'inline-grid';
}

function analyzeBoxSizing(map) {
  const bsRaw = map.get('box-sizing');
  const bs = bsRaw ? normVal(bsRaw) : 'content-box';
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
    const fixedExtra = parts.every((p) => p.kind === 'px') ? parts.reduce((s, p) => s + p.value, 0) : null;
    return { ok: true, boxSizing: 'border-box', extraPx: fixedExtra, note: `box-sizing:border-box (padding+border non-negative ${fixedExtra !== null ? fixedExtra + 'px' : 'fixed %'}, border-box width does not expand with text)` };
  }
  if ((bs === 'content-box' || bs === '' || bs === 'initial' || bs === 'unset') && nonNeg) {
    return { ok: true, boxSizing: 'content-box', extraPx: parts.every((p) => p.kind === 'px') ? parts.reduce((s, p) => s + p.value, 0) : null, note: 'box-sizing:content-box with non-negative padding/border (content width fixed by css width)' };
  }
  return { ok: false, reason: `box-sizing:${bs} with non-px/unresolved/negative padding or border` };
}

function checkMinMaxForElement(map, opts) {
  // opts: { isFlexOrGridItem, containingBlockFixed, forMinMaxLockOnly }
  const minL = classifyLength(map.get('min-width'), 'auto');
  const maxL = classifyLength(map.get('max-width'), 'none');
  let minKind = minL.kind;
  if (minL.kind === 'keyword') {
    if (minL.value === 'auto') {
      minKind = opts.isFlexOrGridItem ? 'auto-flex-grid' : 'px';
    } else {
      return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_WIDTH_INTRINSIC_OR_AUTO, detail: `min-width:${minL.raw} is content-dependent` };
    }
  } else if (minL.kind === 'px') {
    if (minL.value < 0) minKind = 'px'; // CSS clamps negative min-width to 0
  } else if (minL.kind === 'percent') {
    if (!opts.containingBlockFixed || minL.value < 0) {
      return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_WIDTH_INTRINSIC_OR_AUTO, detail: `min-width:${minL.raw} (% of unproven containing block)` };
    }
  } else if (minL.kind !== 'keyword') {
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
  const fbS = map.get('flex-basis');
  const fgRaw = fgS !== undefined ? normVal(fgS) : '0';
  const fsRaw = fsS !== undefined ? normVal(fsS) : '1';
  const fbRaw = fbS !== undefined ? normVal(fbS) : 'auto';
  const fg = NUM_RE.test(fgRaw) ? Number(fgRaw) : NaN;
  const fs = NUM_RE.test(fsRaw) ? Number(fsRaw) : NaN;
  return { fg, fs, fgRaw, fsRaw, fbRaw, fbL: classifyLength(fbRaw, 'auto') };
}

function evaluateElementWidth(map, env) {
  // env: { isFlexItem, isGridItem, cbFixed, cbLabel, label }
  const rawDisplay = map.has('display') ? normVal(map.get('display')) : 'block';
  const position = map.has('position') ? normVal(map.get('position')) : 'static';
  const isOutOfFlow = position === 'absolute' || position === 'fixed';
  const asFlexItem = Boolean(env.isFlexItem) && !isOutOfFlow;
  const asGridItem = Boolean(env.isGridItem) && !isOutOfFlow;
  // CSS Display 3 §2.7: flex/grid items are blockified (inline -> block, inline-block -> block, inline-flex -> flex).
  const display = (asFlexItem || asGridItem) && rawDisplay === 'inline' ? 'block'
    : ((asFlexItem || asGridItem) && rawDisplay === 'inline-block' ? 'block' : rawDisplay);

  if (display === 'none') return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_NONE, evidence: [`display:none on ${env.label}`] };
  if (display === 'contents') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_CONTENTS, evidence: [`display:contents on ${env.label} has no own box (width belongs to parent formatting context)`] };
  }

  const wm = map.get('writing-mode') ? normVal(map.get('writing-mode')) : 'horizontal-tb';
  if (wm !== 'horizontal-tb' && wm !== '' && wm !== 'initial' && wm !== 'unset') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WRITING_MODE_VERTICAL, evidence: [`writing-mode:${wm} swaps inline/block axes (width no longer horizontal inline extent)`] };
  }

  if (display === 'inline') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.INLINE_NON_BLOCKIFIED, evidence: [`display:inline ignores css width and shrink-wraps text (${env.label})`] };
  }

  // CSS 2.1 §17.5.2: auto table layout computes column widths from cell min-content/max-content;
  // a fixed css width on a table or table-cell does NOT prevent wide text from widening the column.
  if (display === 'table-cell' || display === 'table-column' || display === 'table-caption') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.SHRINK_TO_FIT, evidence: [`display:${display} column/cell width participates in table auto column sizing and can expand with content min-content width`] };
  }
  if (display === 'table' || display === 'inline-table') {
    const tl = normVal(map.get('table-layout') || 'auto');
    if (tl !== 'fixed') {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.SHRINK_TO_FIT, evidence: [`display:${display} has default table-layout:${tl} (auto table layout widens with content); explicit table-layout:fixed required`] };
    }
  }

  const mm = checkMinMaxForElement(map, { isFlexOrGridItem: asFlexItem || asGridItem, containingBlockFixed: env.cbFixed });
  if (!mm.ok) return { fixed: false, reasonCode: mm.reasonCode, evidence: [mm.detail] };

  const box = analyzeBoxSizing(map);
  if (!box.ok) return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.BOX_MODEL_UNPROVEN, evidence: [box.reason] };

  const wL = classifyLength(map.get('width'), 'auto');
  const maxLessThanWidthPx = (widthPx) => {
    if (mm.maxL.kind === 'px' && mm.maxL.value < widthPx) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MAX_WIDTH_LESS_THAN_WIDTH, evidence: [`max-width:${mm.maxL.raw} (${mm.maxL.value}px) is smaller than width:${wL.raw} (${widthPx}px) — conflicting width constraints conservatively rejected`] };
    }
    return null;
  };

  if (wL.kind === 'px') {
    const wVal = wL.value;
    if (wVal < 0) return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, evidence: [`negative width:${wL.raw}`] };

    if (asGridItem && normVal(map.get('min-width') || 'auto') === 'auto') {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.GRID_ITEM_AUTO_MIN_WIDTH, evidence: [`grid item ${env.label} has default min-width:auto (content minimum)`] };
    }

    if (asFlexItem) {
      if (mm.minAutoContent) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_AUTO_MIN_WIDTH, evidence: [`flex item ${env.label} has width:${wL.raw} but min-width defaults to auto (content minimum can enlarge item); set min-width:0px (or fixed px) and flex-shrink:0`] };
      }
      const flex = flexInfoOf(map);
      if (!(Number.isFinite(flex.fs) && flex.fs === 0)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_SHRINKABLE, evidence: [`flex item ${env.label} has flex-shrink:${flex.fsRaw} (default 1 can shrink item below width:${wL.raw} under main-axis pressure); set flex-shrink:0`] };
      }
      if (!(Number.isFinite(flex.fg) && flex.fg === 0)) {
        return {
          fixed: false,
          reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX,
          evidence: [`flex item flex-grow:${flex.fgRaw} != 0 can stretch item into leftover main-axis space freed/shifted by sibling text changes; require flex-grow:0`],
        };
      }
      if (!env.cbFixed) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.PERCENTAGE_UNPROVEN_CONTAINING_BLOCK, evidence: [`flex item ${env.label} sits inside a flex container whose own width is not proven fixed (${env.cbLabel})`] };
      }
      const maxBad = maxLessThanWidthPx(wVal);
      if (maxBad) return maxBad;
      const minPx = mm.minL.kind === 'px' ? Math.max(0, mm.minL.value) : 0;
      const finalPx = Math.max(minPx, wVal);
      return {
        fixed: true,
        widthPx: finalPx,
        mode: 'flex-fixed-px',
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_FIXED_PX_WIDTH_LOCKED,
        evidence: [
          `flex item width:${wL.raw} + flex-shrink:0 + explicit non-auto min-width:${map.get('min-width')} inside fixed-width flex container (${env.cbLabel})`,
          box.note,
        ],
      };
    }

    const maxBad = maxLessThanWidthPx(wVal);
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
        minPx > wVal ? `min-width:${mm.minL.raw} raises fixed width to ${minPx}px (still fixed px, text-independent)` : box.note,
      ],
    };
  }

  // Flex item locked via flex: 0 0 <px> and min-width explicit non-auto.
  if (asFlexItem) {
    const flex = flexInfoOf(map);
    if (Number.isFinite(flex.fg) && flex.fg === 0 && Number.isFinite(flex.fs) && flex.fs === 0 && flex.fbL.kind === 'px' && flex.fbL.value >= 0) {
      if (mm.minAutoContent) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_AUTO_MIN_WIDTH, evidence: [`flex:0 0 ${flex.fbL.raw} on flex item still has min-width:auto (content minimum); set min-width:0px`] };
      }
      if (!env.cbFixed) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.PERCENTAGE_UNPROVEN_CONTAINING_BLOCK, evidence: [`flex:0 0 ${flex.fbL.raw} inside unproven-width flex container (${env.cbLabel})`] };
      }
      const maxBad = mm.maxL.kind === 'px' && mm.maxL.value < flex.fbL.value
        ? { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MAX_WIDTH_LESS_THAN_WIDTH, evidence: [`max-width:${mm.maxL.raw} < flex-basis:${flex.fbL.raw} conflict conservatively rejected`] }
        : null;
      if (maxBad) return maxBad;
      const minPx = mm.minL.kind === 'px' ? Math.max(0, mm.minL.value) : 0;
      const finalPx = Math.max(minPx, flex.fbL.value);
      return {
        fixed: true,
        widthPx: finalPx,
        mode: 'flex-basis-px',
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_FIXED_BASIS_MIN_ZERO,
        evidence: [
          `flex:0 0 ${flex.fbL.raw} (flex-grow:0 flex-shrink:0 flex-basis:${flex.fbL.raw}) + min-width:${map.get('min-width')} locks main size to ${finalPx}px`,
          box.note,
        ],
      };
    }
    if (wL.kind === 'keyword' && wL.value === 'auto' && mm.minAutoContent) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_AUTO_MIN_WIDTH, evidence: [`flex item width:auto with min-width:auto and flex-basis:${flex.fbRaw} is content-sized`] };
    }
  }

  // Percentage width resolved along fixed containing block chain.
  if (wL.kind === 'percent') {
    if (wL.value < 0) return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, evidence: [`negative width:${wL.raw}`] };
    if (asGridItem && normVal(map.get('min-width') || 'auto') === 'auto') {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.GRID_ITEM_AUTO_MIN_WIDTH, evidence: [`grid item width:${wL.raw} has min-width:auto`] };
    }
    if (asFlexItem) {
      if (mm.minAutoContent) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_AUTO_MIN_WIDTH, evidence: [`flex item width:${wL.raw} has min-width:auto`] };
      }
      const flex = flexInfoOf(map);
      if (!(Number.isFinite(flex.fs) && flex.fs === 0)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_SHRINKABLE, evidence: [`flex item width:${wL.raw} has flex-shrink:${flex.fsRaw} != 0`] };
      }
    }
    if (!env.cbFixed) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.PERCENTAGE_UNPROVEN_CONTAINING_BLOCK, evidence: [`width:${wL.raw} but containing block width is not proven fixed (${env.cbLabel || 'unknown containing block'})`] };
    }
    return {
      fixed: true,
      widthPx: null,
      percentOfCb: wL.value,
      mode: 'percent-of-fixed-cb',
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.ANCESTOR_100_PERCENT_CHAIN,
      evidence: [
        `width:${wL.raw} resolves against proven fixed containing block (${env.cbLabel}); percentage of fixed width does not depend on text length`,
        box.note,
      ],
    };
  }

  // min-width === max-width identical fixed px lock.
  if (wL.kind === 'keyword' && wL.value === 'auto' && mm.minL.kind === 'px' && mm.maxL.kind === 'px' && mm.minL.value >= 0 && mm.minL.value === mm.maxL.value) {
    if (asFlexItem) {
      if (mm.minAutoContent || flexInfoOf(map).fs !== 0) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_SHRINKABLE, evidence: [`flex item min/max lock requires flex-shrink:0 and min-width fixed`] };
      }
      if (!env.cbFixed) return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.PERCENTAGE_UNPROVEN_CONTAINING_BLOCK, evidence: [`flex item min/max lock inside unproven-width flex container`] };
    }
    return {
      fixed: true,
      widthPx: mm.minL.value,
      mode: 'min-max-lock',
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_PX_LOCK,
      evidence: [`width:auto locked by min-width:${mm.minL.raw} === max-width:${mm.maxL.raw} (${mm.minL.value}px)`, box.note],
    };
  }

  if (wL.kind === 'unresolved') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WIDTH_UNRESOLVED_EXPRESSION, evidence: [`width:${wL.raw} uses var()/calc()/min()/max()/clamp() — not statically proven text-independent`] };
  }
  if (wL.kind === 'non-px') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WIDTH_NON_PX_LENGTH, evidence: [`width:${wL.raw} is a non-px unit (em/rem/vw/ch...) — font/viewport dependent`] };
  }
  if (wL.kind === 'keyword' && wL.value !== 'auto') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WIDTH_INTRINSIC_KEYWORD, evidence: [`width:${wL.raw} is an intrinsic/stretch sizing keyword (shrink-to-fit / content-sized)`] };
  }
  if (wL.kind === 'keyword' && wL.value === 'auto') {
    const floatVal = normVal(map.get('float') || 'none');
    const isShrinkWrapBox = (display === 'inline-block' || display === 'inline-flex' || display === 'inline-grid')
      || (floatVal === 'left' || floatVal === 'right')
      || (position === 'absolute' && (normVal(map.get('left') || 'auto') === 'auto' || normVal(map.get('right') || 'auto') === 'auto'));
    if (isShrinkWrapBox && !asFlexItem && !asGridItem) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.SHRINK_TO_FIT, evidence: [`width:auto on shrink-to-fit box (${display}, float:${floatVal}, position:${position}) sizes to text intrinsic width`] };
    }
    if (asFlexItem) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX, evidence: [`flex item width:auto (flex-basis:${flexInfoOf(map).fbRaw}, flex-grow:${flexInfoOf(map).fgRaw}) distributes space/content`] };
    }
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WIDTH_AUTO, evidence: [`width:auto is auto/fill-available width — conservatively not proven without explicit px lock (${env.label})`] };
  }
  return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.UNPROVEN_WIDTH, evidence: [`width:${wL.raw || wL.kind} could not be proven text-independent`] };
}

function checkNegativeOrAutoMargin(map) {
  for (const k of ['margin-left', 'margin-right']) {
    const raw = map.get(k);
    if (raw === undefined) continue;
    const l = classifyLength(raw, '0');
    if (l.kind === 'px' && l.value < 0) return `${k}:${raw} negative margin shifts outer box position`;
    if (l.kind === 'keyword' && l.value === 'auto') return `${k}:auto margin absorbs leftover space (position depends on sibling widths)`;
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
    return 'position:absolute with both left and right non-auto requires a proven fixed containing block (left+right over-constrain width from CB width)';
  }
  return null;
}

function checkSlotTextSideEffects(map, opts, slot, pseudoSelectors) {
  const advisories = [];
  if (slot) {
    if (slot.hasFirstLine === true || slot.hasFirstLineRule === true || slot.hasEmptySelector === true || slot.hasHasSelector === true) {
      return {
        ok: false,
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.TEXT_STATE_PSEUDO_UNSAFE,
        detail: 'slot declares hasFirstLine/hasEmptySelector/hasHasSelector flag (pen-run.mjs:395-397 forces needsLayout=true)',
      };
    }
  }
  if (pseudoSelectors && pseudoSelectors.length > 0) {
    return {
      ok: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.TEXT_STATE_PSEUDO_UNSAFE,
      detail: `slot element matches content-sensitive selector(s) ${pseudoSelectors.join(', ')} (:empty/:has()/::first-line can change style/box with text content, docs/04:673 & pen-run.mjs:395-397)`,
    };
  }

  const dir = normVal(map.get('direction') || 'ltr');
  if (dir === 'rtl') {
    advisories.push('note: direction:rtl — M26 penRun separately rejects RTL fastPath (pen-run.mjs:259-260,407-409) regardless of box width');
  }

  const ws = normVal(map.get('white-space') || 'normal');
  const nowrapOk = NO_WRAP_WHITE_SPACES.has(ws);
  if (opts.requireNoWrap === true && !nowrapOk) {
    return {
      ok: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.WHITE_SPACE_WRAP_UNFIXED_LINES,
      detail: `white-space:${ws} allows wrapping when text exceeds fixed width (height/lineCount change; requireNoWrap:true enforces nowrap|pre). Note M26 pen-run.mjs:410-412 already gates lineCount>1 unless fixedLineCount matches`,
    };
  }
  if (!nowrapOk) {
    advisories.push(`advisory: white-space:${ws} can wrap lines when text exceeds the fixed width (changes lineCount/height, gated separately by pen-run.mjs:410-412); pair with white-space:nowrap or fixedLineCount for L1`);
  }

  const overflowShorthand = map.get('overflow') !== undefined ? normVal(map.get('overflow')) : '';
  const ox = map.get('overflow-x') !== undefined ? normVal(map.get('overflow-x')) : (overflowShorthand || 'visible');
  const pos = normVal(map.get('position') || 'static');
  const containRaw = map.get('contain') !== undefined ? normVal(map.get('contain')) : '';
  const hasSizeContain = containRaw !== '' && containRaw !== 'none' && containRaw.split(/\s+/).every((t) => CONTAIN_WIDTH_TOKENS.has(t));
  const clipped = CLIP_OVERFLOW.has(ox) || hasSizeContain || pos === 'fixed';
  const requireClip = opts.requireOverflowClip === true || opts.allowOverflowVisible === false;
  if (!clipped && requireClip) {
    return {
      ok: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.OVERFLOW_VISIBLE_NO_CONTAIN,
      detail: `overflow-x:${ox} has no hidden/clip/scroll/auto or size containment (requireOverflowClip:true / allowOverflowVisible:false requires docs/04 §6.2.5 row 3 containment so overflowing glyphs cannot visually overlap neighbours)`,
    };
  }
  if (!clipped) {
    advisories.push(`advisory: overflow-x:${ox} (no overflow clip): text wider than the fixed slot width is not clipped by CSS and may overdraw neighbours visually; set overflow:hidden or options.requireOverflowClip:true for strict containment`);
  }
  return { ok: true, advisories };
}

function applySlotOverlay(baseValues, baseMeta, slot, isSyntheticTarget) {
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
  applyDecls(slot && slot.computedStyle, 'slot-computed', 200000);
  applyDecls(slot && slot.style, 'inline', 300000);

  if (isSyntheticTarget && slot) {
    const scalar = {};
    for (const [k, v] of Object.entries(slot)) {
      if (v === undefined || v === null || typeof v === 'object') continue;
      const prop = normalizePropName(k);
      if (!TRACKED_PROPERTIES.has(prop)) continue;
      scalar[prop] = typeof v === 'number' && prop !== 'flex-grow' && prop !== 'flex-shrink' ? `${v}px` : String(v);
    }
    applyDecls(scalar, 'inline', 400000);
  } else if (slot) {
    const scalar = {};
    for (const k of ['width', 'minWidth', 'maxWidth', 'whiteSpace', 'display', 'overflow', 'overflowX', 'boxSizing', 'flexShrink', 'flexGrow', 'flexBasis', 'min-width', 'max-width', 'flex-shrink', 'white-space']) {
      if (slot[k] !== undefined && slot[k] !== null && typeof slot[k] !== 'object') {
        scalar[k] = typeof slot[k] === 'number' && k !== 'flexShrink' && k !== 'flexGrow' ? `${slot[k]}px` : slot[k];
      }
    }
    if (Object.keys(scalar).length > 0) applyDecls(scalar, 'inline', 400000);
  }
  return { values: merged, meta };
}

function runSlotProof(slot, ctx, opts, prepared) {
  const { rootChain, targetInfo, targetNode, nodes, indexInfo, cycle } = findTargetAndAncestors(slot, ctx);
  if (cycle) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.ANCESTOR_CYCLE, evidence: ['cycle detected in ancestor/parent chain'] };
  }

  // Build root-to-target chain entries (ancestors + target last).
  const chainInfos = rootChain.slice();
  if (targetInfo) {
    chainInfos.push(targetInfo);
  } else {
    // No target node object: target is described purely by slot.style / slot.computedStyle (+ optional ancestors chain).
    chainInfos.push({
      node: {},
      nodeIndex: null,
      ancestors: rootChain.slice().reverse().map((r) => r.node),
      prevSiblings: [],
      structural: undefined,
      syntheticTarget: true,
    });
  }

  const isTargetLast = true;
  const lastIdx = chainInfos.length - 1;
  const maps = [];
  for (let i = 0; i < chainInfos.length; i += 1) {
    const info = chainInfos[i];
    const resolved = computeResolvedStyleMap(info, prepared.flatRules, { nodes, indexInfo });
    if (i === lastIdx && isTargetLast) {
      maps.push(applySlotOverlay(resolved.values, resolved.meta, slot, Boolean(info.syntheticTarget)));
      maps[i].pseudoSelectors = resolved.pseudoSelectors;
    } else {
      maps.push({ values: resolved.values, meta: resolved.meta, pseudoSelectors: resolved.pseudoSelectors });
    }
  }

  const layoutParentIndexOf = (idx) => {
    const selfMap = maps[idx].values;
    const selfPos = normVal(selfMap.get('position') || 'static');
    if (selfPos === 'absolute') {
      for (let p = idx - 1; p >= 0; p -= 1) {
        const pm = maps[p].values;
        const pd = normVal(pm.get('display') || 'block');
        if (pd === 'none' || pd === 'contents') continue;
        const pp = normVal(pm.get('position') || 'static');
        if (pp !== 'static') return p;
      }
      return -1; // initial containing block
    }
    if (selfPos === 'fixed') return -2; // viewport
    for (let p = idx - 1; p >= 0; p -= 1) {
      const pm = maps[p].values;
      const pd = normVal(pm.get('display') || 'block');
      if (pd === 'none' || pd === 'contents') continue;
      return p;
    }
    return -1;
  };

  const externalCbPx = opts.containingBlockWidthPx !== undefined ? opts.containingBlockWidthPx
    : (ctx.containingBlockWidthPx !== undefined ? ctx.containingBlockWidthPx : null);
  const viewportWidthPx = opts.viewportWidthPx !== undefined ? opts.viewportWidthPx
    : (ctx.viewportWidthPx !== undefined ? ctx.viewportWidthPx : null);
  const hasExternalFixedCb = typeof externalCbPx === 'number' && Number.isFinite(externalCbPx) && externalCbPx >= 0;
  const hasFixedViewport = typeof viewportWidthPx === 'number' && Number.isFinite(viewportWidthPx) && viewportWidthPx >= 0;

  const results = new Array(chainInfos.length).fill(null);

  const cbEnvForNode = (idx) => {
    const selfMap = maps[idx].values;
    const pos = normVal(selfMap.get('position') || 'static');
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
      if (lp >= 0) {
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
    if (lp >= 0) {
      const pm = maps[lp].values;
      const pd = normVal(pm.get('display') || 'block');
      const pp = normVal(pm.get('position') || 'static');
      const pr = results[lp];
      return {
        cbFixed: Boolean(pr && pr.fixed),
        cbLabel: `containing block chain[${lp}] (width ${pr && pr.fixed ? 'proven fixed' : 'unproven'})`,
        isFlexItem: !ABSOLUTE_POSITIONS.has(pp) && isFlexDisplay(pd),
        isGridItem: !ABSOLUTE_POSITIONS.has(pp) && isGridDisplay(pd),
      };
    }
    // Root-most layout element in the supplied chain.
    if (hasExternalFixedCb) {
      return { cbFixed: true, cbLabel: `explicit containingBlockWidthPx=${externalCbPx}px`, isFlexItem: false, isGridItem: false };
    }
    if (hasFixedViewport) {
      return { cbFixed: true, cbLabel: `viewport (${viewportWidthPx}px)`, isFlexItem: false, isGridItem: false };
    }
    return { cbFixed: false, cbLabel: 'unproven root containing block (pass containingBlockWidthPx or include fixed-width ancestors)', isFlexItem: false, isGridItem: false };
  };

  for (let i = 0; i < chainInfos.length; i += 1) {
    const map = maps[i].values;
    const display = normVal(map.get('display') || 'block');
    if (display === 'none') {
      results[i] = { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_NONE, display, evidence: [`chain[${i}] display:none`] };
      continue;
    }
    if (display === 'contents') {
      // display:contents is transparent to descendants' containing block: do NOT overwrite results[i].fixed used by children.
      // Children skip display:contents in layoutParentIndexOf, so results[i] is never consulted as a parent.
      results[i] = { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_CONTENTS, display, evidence: [`chain[${i}] display:contents (transparent box, skipped for child containing block)`] };
      continue;
    }
    const env = cbEnvForNode(i);
    const evaluated = evaluateElementWidth(map, { ...env, label: i === lastIdx ? 'slot element' : `chain[${i}]` });
    results[i] = { ...evaluated, display };
  }

  const targetRes = results[lastIdx];
  if (!targetRes || !targetRes.fixed) {
    return {
      proven: false,
      reasonCode: targetRes ? targetRes.reasonCode : INTRINSIC_WIDTH_REASON_CODES.UNPROVEN_WIDTH,
      evidence: targetRes ? targetRes.evidence : ['no target width resolved'],
    };
  }

  // Verify every layout ancestor between target and root has proven fixed width (no unproven link in containing block chain).
  const targetPos = normVal(maps[lastIdx].values.get('position') || 'static');
  if (!ABSOLUTE_POSITIONS.has(targetPos)) {
    let cur = layoutParentIndexOf(lastIdx);
    const visited = new Set();
    while (cur >= 0 && !visited.has(cur)) {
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

  // Target element itself must have a box (not display:contents / display:none) — evaluateElementWidth already enforced.
  void targetNode;

  const tMap = maps[lastIdx].values;
  const posIssue = checkPositionConstraints(tMap, cbEnvForNode(lastIdx).cbFixed);
  if (posIssue) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.POSITION_CONSTRAINT_UNSAFE, evidence: [...targetRes.evidence, posIssue] };
  }

  const marginIssue = checkNegativeOrAutoMargin(tMap);
  if (marginIssue) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MARGIN_UNSAFE, evidence: [...targetRes.evidence, marginIssue] };
  }

  const sideEffects = checkSlotTextSideEffects(tMap, opts, slot, maps[lastIdx].pseudoSelectors);
  if (!sideEffects.ok) {
    return { proven: false, reasonCode: sideEffects.reasonCode, evidence: [...targetRes.evidence, sideEffects.detail] };
  }

  const evidence = [...targetRes.evidence, ...sideEffects.advisories];
  if (prepared.unsafeSelectors.length > 0) {
    if (opts.strictSelectorCoverage === true) {
      return {
        proven: false,
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.UNSAFE_RULE_SELECTOR,
        evidence: [`styleContext has unparseable selectors while strictSelectorCoverage=true: ${prepared.unsafeSelectors.slice(0, 3).join(' | ')}`],
      };
    }
    evidence.push(`note: ${prepared.unsafeSelectors.length} rule selector(s) could not be parsed and were skipped; pass fully parsed static CSS rules for complete cascade coverage`);
  }

  const out = { proven: true, reasonCode: targetRes.reasonCode, evidence };
  if (targetRes.widthPx !== null && targetRes.widthPx !== undefined) out.provenWidthPx = targetRes.widthPx;
  else if (targetRes.percentOfCb !== undefined) out.widthPercentOfContainingBlock = targetRes.percentOfCb;
  return out;
}

function hasSlotOwnStyles(slot) {
  if (!slot || typeof slot !== 'object') return false;
  if (slot.computedStyle != null || slot.style != null) return true;
  for (const k of ['width', 'minWidth', 'maxWidth', 'display', 'whiteSpace', 'flexShrink', 'min-width', 'max-width', 'white-space']) {
    if (slot[k] !== undefined && slot[k] !== null) return true;
  }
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
 *
 * Pure function, browser-safe (zero node:* imports), never mutates inputs.
 *
 * Contract (verified against source):
 * - AIR1 slotFlags bit0 (0x01, INTRINSIC_WIDTH_ISOLATION) sets slot.intrinsicWidthIsolation
 *   (compile-templates.mjs:681, src/ir-loader/load-template.mjs:523).
 * - Runtime L1 admission (src/runtime/slots-update.mjs:59-68) requires it === true; the slot's f32
 *   field holds the fixed slot width and updateTextSlot only writes FIELD-class slot ops
 *   (src/runtime/slots-update.mjs:122-167), i.e. it does NOT trigger layout recompute when text changes.
 * - M26 penRun (src/text-l1/pen-run.mjs:392-416) routes intrinsicWidthIsolation === false to tier 2
 *   ('intrinsic-width-not-isolated'), while lineCount > 1 without matching fixedLineCount
 *   (pen-run.mjs:410-412) and :first-line/:empty/:has flags (pen-run.mjs:395-397) route to tier 2 independently.
 * - Therefore `proven` certifies horizontal box-width independence from text content. Options
 *   `requireNoWrap: true` and `requireOverflowClip: true` additionally enforce white-space:nowrap|pre and
 *   overflow clip/size containment for full docs/04 §6.2.5 HUD geometry containment; advisories for
 *   white-space wrapping / visible overflow are always included in `evidence` when applicable.
 *
 * @param {object} slot Slot descriptor ({ type|kind:'text', nodeIndex?|nodeId?|ownerNodeLocalIndex?, node?, style?, computedStyle?, ... }).
 * @param {object|Array|string} [styleContext] Style context: { rules | styleRules, cssText, nodes, ancestors, node, element, containingBlockWidthPx, viewportWidthPx }
 *   or a rules array [{ selector, declarations|style }] or a flat CSS string. Inline `style` / `computedStyle` on nodes/slots are cascaded too.
 * @param {object} [options] Options:
 *   - requireNoWrap (default false): require white-space:nowrap|pre (strict no-line-count-change guard).
 *   - requireOverflowClip (default false; `allowOverflowVisible:false` also enables): require overflow-x hidden/clip/scroll/auto or size containment.
 *   - strictSelectorCoverage (default false): reject if any selector failed to parse.
 *   - allowNonFlatCss (default false): allow rules from unresolved @media/@supports blocks.
 *   - containingBlockWidthPx / viewportWidthPx / computedStyle / rules / styleRules / cssText: convenience overrides.
 * @returns {{ proven: boolean, reasonCode: string, evidence: string[], provenWidthPx?: number, widthPercentOfContainingBlock?: number }}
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
  if (opts.computedStyle && slot.computedStyle === undefined) effSlot = { ...slot, computedStyle: opts.computedStyle };

  const ruleBag = normalizeRuleList(ctx, opts);
  const hasSlotStyles = hasSlotOwnStyles(effSlot);
  const hasNodeTree = Boolean(
    ctx.node || ctx.element || Array.isArray(ctx.nodes) || Array.isArray(ctx.elements)
    || Array.isArray(ctx.ancestors) || (effSlot && Array.isArray(effSlot.ancestors))
    || (effSlot && isPlainObj(effSlot.node)) || (effSlot && isPlainObj(effSlot.element))
    || (effSlot && effSlot.width !== undefined),
  );

  if (!ruleBag.sawStyleSheet && !hasSlotStyles && !hasNodeTree) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.NO_STYLE_CONTEXT,
      evidence: ['no CSS rules, computedStyle/style, or node/ancestor style chain provided — static prover never guesses without style evidence'],
    };
  }

  if (ruleBag.nonFlat) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.CONDITIONAL_CSS_UNRESOLVED,
      evidence: ['styleContext contains conditional group rules (@media/@supports/@container/@layer or non-style rule.type) whose activation state is not statically known; pre-filter active rules or pass allowNonFlatCss:true'],
    };
  }

  return runSlotProof(effSlot, ctx, opts, {
    flatRules: ruleBag.flatRules,
    unsafeSelectors: ruleBag.unsafeSelectors,
  });
}

/**
 * Prove intrinsic width isolation for all slots across an array of template descriptors.
 *
 * Pure JS (browser-safe, no node: imports, does not mutate inputs).
 *
 * @param {Array<object>} templates Template descriptors (each with slots[], optional nodes[] / styleRules[] / rules[]).
 * @param {object|Array|string} [styleContext] Shared style context, rules array, CSS string, or { byTemplate: { [key]: styleContext } }.
 * @param {object} [options] Options forwarded to proveIntrinsicWidthIsolation.
 * @returns {{ version: string, summary: { templateCount: number, slotCount: number, textSlotCount: number, provenCount: number, unprovenTextCount: number }, proofs: Array<object>, templates: Array<{ templateIndex: number, templateSourceId: (string|undefined), proofs: Array<object> }> }}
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
