/**
 * 行内样式对象：支持常见驼峰 props（也接受短横线键）、`cssText`、`setProperty`/
 * `getPropertyValue`/`removeProperty`、`item()` 与具名索引。每次实际变更都通过
 * onChange 回调写入节点（节点侧同步回属性表与脏位）。同值写入不触发 onChange。
 * 纯 JS，无 DOM 依赖。
 *
 * shorthand（M664）：margin/padding/inset/border-width/border-style/border-color/
 * border-radius（box 四值）与 overflow（双轴）写入时按顶层空白切分展开为长手
 * 条目（优先级随展开条目），属性序落在首个被替换长手的条目位；token 数非法
 * （box 0 或 >4、overflow >2、border-radius 含 `/`）整条写入忽略、不动既有
 * 条目；空值写入清除该 shorthand 的全部长手。shorthand 读取
 * （`style.margin`/`getPropertyValue('margin')`）仅当全部长手存在且优先级
 * 相同时合成最短等价串，否则返回 ''。cssText 只序列化长手条目，因此
 * `length`/`item()`/`Object.keys()` 均按长手计。非 shorthand 属性（含
 * `--custom` 与未知属性名）保持既有原样存储语义。
 */
import { toCamelStyleProp, toKebabStyleProp } from './helpers.mjs';

function normalizePriority(p) {
  return String(p == null ? '' : p).trim().toLowerCase() === 'important' ? 'important' : '';
}
/** 按顶层 `;` 切分 cssText（括号与引号内的 `;` 不切，如 `url(data:...;base64,...)`）。 */
function splitTopLevelSemicolons(text) {
  const out = [];
  let depth = 0; let quote = null; let cur = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && i + 1 < text.length) { cur += c + text[i + 1]; i++; continue; }
    if (quote) { cur += c; if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '(') depth++;
    else if (c === ')' && depth > 0) depth--;
    if (c === ';' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}
function parseCssText(text) {
  const out = [];
  for (const chunk of splitTopLevelSemicolons(String(text == null ? '' : text))) {
    const t = chunk.trim();
    if (!t) continue;
    const idx = t.indexOf(':');
    if (idx < 0) continue;
    const name = t.slice(0, idx).trim();
    let value = t.slice(idx + 1).trim();
    let priority = '';
    const m = /\s*!\s*important\s*$/i.exec(value);
    if (m) { priority = 'important'; value = value.slice(0, m.index).trim(); }
    if (name) out.push([toCamelStyleProp(name), value, priority]);
  }
  return out;
}
function serializeEntries(entries) {
  return entries.map(([k, v, p]) => `${toKebabStyleProp(k)}: ${v}${p ? ' !important' : ''}`).join('; ');
}

/** 按顶层空白切分 shorthand 值（`()`、引号内空白不切，分隔符为 ASCII 空白）。 */
function splitTopLevelWhitespace(text) {
  const out = [];
  let depth = 0; let quote = null; let cur = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && i + 1 < text.length) { cur += c + text[i + 1]; i++; continue; }
    if (quote) { cur += c; if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '(') depth++;
    else if (c === ')' && depth > 0) depth--;
    if (depth === 0 && (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f')) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}
/** shorthand camel 名 -> 长手 camel 名表（顺序即 TRBL / 适用轴序）。 */
const BOX_LONGHANDS = {
  margin: ['marginTop', 'marginRight', 'marginBottom', 'marginLeft'],
  padding: ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'],
  inset: ['top', 'right', 'bottom', 'left'],
  borderWidth: ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'],
  borderStyle: ['borderTopStyle', 'borderRightStyle', 'borderBottomStyle', 'borderLeftStyle'],
  borderColor: ['borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor'],
  borderRadius: ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius'],
};
const SHORTHAND_LONGHANDS = { ...BOX_LONGHANDS, overflow: ['overflowX', 'overflowY'] };
/** 1-4 token 展开为 [top,right,bottom,left] 序；null 表示非法（0 或 >4 个）。 */
function expandBoxTokens(tokens) {
  if (!tokens || tokens.length < 1 || tokens.length > 4) return null;
  const [a, b, c, d] = tokens;
  if (tokens.length === 1) return [a, a, a, a];
  if (tokens.length === 2) return [a, b, a, b];
  if (tokens.length === 3) return [a, b, c, b];
  return [a, b, c, d];
}
/** 长手值合成最短 shorthand 串；任一长手缺失或优先级不一致返回 null。 */
function collapseLonghandValues(values) {
  if (values.length === 4) {
    const [t, r, b, l] = values;
    if (t === r && r === b && b === l) return t;
    if (t === b && r === l) return `${t} ${r}`;
    if (r === l) return `${t} ${r} ${b}`;
    return `${t} ${r} ${b} ${l}`;
  }
  if (values.length === 2) {
    return values[0] === values[1] ? values[0] : `${values[0]} ${values[1]}`;
  }
  return null;
}
/**
 * 把一个 shorthand 值展开为长手 [name,value] 列表；非法返回 null（调用方忽略整条）。
 * overflow 接受 1-2 token；box 类接受 1-4 token；border-radius 含顶层 `/` 拒绝。
 * 每 token 至多出现一次 var() 是 CSS 允许的，但本容错实现不做 var 特殊处理。
 */
function expandShorthandValue(camelName, value) {
  const longhands = SHORTHAND_LONGHANDS[camelName];
  if (!longhands) return null;
  const tokens = splitTopLevelWhitespace(String(value == null ? '' : value).trim());
  if (camelName === 'borderRadius' && tokens.some((t) => t === '/')) return null;
  if (camelName === 'overflow') {
    if (tokens.length < 1 || tokens.length > 2) return null;
    const pair = tokens.length === 1 ? [tokens[0], tokens[0]] : tokens;
    return longhands.map((name, i) => [name, pair[i]]);
  }
  const quad = expandBoxTokens(tokens);
  if (!quad) return null;
  return longhands.map((name, i) => [name, quad[i]]);
}

export class VStyleDeclaration {
  constructor(onChange) {
    this._entries = []; // [camelName, value, priority]
    this._onChange = typeof onChange === 'function' ? onChange : null;
    return new Proxy(this, {
      get(target, prop) {
        if (typeof prop !== 'string') return Reflect.get(target, prop, target);
        if (prop === 'cssText') return serializeEntries(target._entries);
        if (prop === 'length') return target._entries.length;
        if (/^\d+$/.test(prop)) {
          const e = target._entries[Number(prop)];
          return e ? toKebabStyleProp(e[0]) : '';
        }
        // 驼峰与短横线键（如 style["font-size"]）统一映射到内部 camelCase 存储键。
        const camel = toCamelStyleProp(prop);
        const hit = target._entries.find((e) => e[0] === camel);
        if (hit) return hit[1];
        // shorthand 读取：全部长手存在且同优先级时合成（M664）。
        if (SHORTHAND_LONGHANDS[camel]) {
          const synth = target._synthesizeShorthand(camel);
          if (synth !== null) return synth;
        }
        if (prop in target) {
          const v = Reflect.get(target, prop, target);
          return typeof v === 'function' ? v.bind(target) : v;
        }
        return '';
      },
      set(target, prop, value) {
        if (prop === 'cssText') {
          target._applyCssText(value);
          return true;
        }
        if (typeof prop === 'string' && !prop.startsWith('_')) {
          const camel = toCamelStyleProp(prop);
          if (camel === 'length') return true;
          target._setProp(camel, String(value == null ? '' : value), '');
          return true;
        }
        return Reflect.set(target, prop, value, target);
      },
      deleteProperty(target, prop) {
        if (typeof prop === 'string') {
          const camel = toCamelStyleProp(prop);
          const longhands = SHORTHAND_LONGHANDS[camel];
          const before = target._entries.length;
          target._entries = target._entries.filter(
            (e) => e[0] !== camel && !(longhands && longhands.includes(e[0])),
          );
          if (target._entries.length !== before && target._onChange) target._onChange();
          return true;
        }
        return Reflect.deleteProperty(target, prop);
      },
      ownKeys(target) {
        const keys = target._entries.map((e) => e[0]);
        return [...new Set(keys)];
      },
      getOwnPropertyDescriptor(target, prop) {
        if (typeof prop === 'string') {
          const camel = toCamelStyleProp(prop);
          const hit = target._entries.find((e) => e[0] === camel);
          if (hit) return { value: hit[1], writable: true, enumerable: true, configurable: true };
          if (SHORTHAND_LONGHANDS[camel]) {
            const synth = target._synthesizeShorthand(camel);
            if (synth !== null) return { value: synth, writable: true, enumerable: true, configurable: true };
          }
          if (prop === 'cssText') return { value: serializeEntries(target._entries), writable: true, enumerable: true, configurable: true };
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
  }
  _synthesizeShorthand(camelName) {
    const longhands = SHORTHAND_LONGHANDS[camelName];
    if (!longhands) return null;
    const values = [];
    let prio = null;
    for (const name of longhands) {
      const hit = this._entries.find((e) => e[0] === name);
      if (!hit) return null;
      if (prio === null) prio = hit[2] || '';
      else if ((hit[2] || '') !== prio) return null;
      values.push(hit[1]);
    }
    return collapseLonghandValues(values);
  }
  /** 展开后的 [longhand,value,priority] 列表；非法 shorthand 返回 null。 */
  _expandForWrite(camelName, value, priority) {
    const expanded = expandShorthandValue(camelName, value);
    if (!expanded) return null;
    const prio = normalizePriority(priority);
    return expanded.map(([name, v]) => [name, v, prio]);
  }
  _applyCssText(value) {
    const parsed = parseCssText(value);
    const next = [];
    for (const [name, v, p] of parsed) {
      if (SHORTHAND_LONGHANDS[name]) {
        const expanded = this._expandForWrite(name, v, p);
        if (!expanded) continue;
        for (const e of expanded) {
          const at = next.findIndex((x) => x[0] === e[0]);
          if (at >= 0) next[at] = e; else next.push(e);
        }
      } else {
        const at = next.findIndex((x) => x[0] === name);
        if (at >= 0) next[at] = [name, v, p]; else next.push([name, v, p]);
      }
    }
    if (serializeEntries(next) === serializeEntries(this._entries)) return;
    this._entries = next;
    if (this._onChange) this._onChange();
  }
  _setProp(camelName, value, priority) {
    const prio = normalizePriority(priority);
    if (SHORTHAND_LONGHANDS[camelName]) {
      const longhands = SHORTHAND_LONGHANDS[camelName];
      if (value === '') {
        const before = this._entries.length;
        this._entries = this._entries.filter((e) => !longhands.includes(e[0]));
        if (this._entries.length === before) return;
        if (this._onChange) this._onChange();
        return;
      }
      const expanded = this._expandForWrite(camelName, value, prio);
      if (!expanded) return;
      // 落位：首个被替换长手的原索引；无一存在时追加到末尾。同值不触发变更。
      let at = this._entries.findIndex((e) => longhands.includes(e[0]));
      const rest = this._entries.filter((e) => !longhands.includes(e[0]));
      if (at < 0) at = rest.length;
      const next = [...rest.slice(0, at), ...expanded, ...rest.slice(at)];
      if (serializeEntries(next) === serializeEntries(this._entries)) return;
      this._entries = next;
      if (this._onChange) this._onChange();
      return;
    }
    const idx = this._entries.findIndex((e) => e[0] === camelName);
    if (value === '') {
      if (idx < 0) return;
      this._entries.splice(idx, 1);
    } else if (idx >= 0) {
      const cur = this._entries[idx];
      if (cur[1] === value && (cur[2] || '') === prio) return;
      this._entries[idx] = [camelName, value, prio];
    } else {
      this._entries.push([camelName, value, prio]);
    }
    if (this._onChange) this._onChange();
  }
  _entriesArray() {
    return this._entries.map((e) => [e[0], e[1], e[2]]);
  }
  _replaceEntries(entries) {
    // 属性路径（setAttribute('style')）与克隆走这里：shorthand 条目在此展开，
    // 非法条目丢弃、其余按序后写覆盖先写（与 _applyCssText 同口径）。
    const next = [];
    for (const e of entries || []) {
      const name = e[0]; const v = e[1]; const p = e[2] || '';
      if (SHORTHAND_LONGHANDS[name]) {
        const expanded = this._expandForWrite(name, v, p);
        if (!expanded) continue;
        for (const x of expanded) {
          const at = next.findIndex((y) => y[0] === x[0]);
          if (at >= 0) next[at] = x; else next.push(x);
        }
      } else {
        const at = next.findIndex((y) => y[0] === name);
        if (at >= 0) next[at] = [name, v, p]; else next.push([name, v, p]);
      }
    }
    this._entries = next;
  }
  get cssText() { return serializeEntries(this._entries); }
  set cssText(v) { this._applyCssText(v); }
  setProperty(name, value, priority) {
    const camel = toCamelStyleProp(String(name).trim());
    this._setProp(camel, value == null ? '' : String(value), normalizePriority(priority));
  }
  getPropertyValue(name) {
    const camel = toCamelStyleProp(String(name).trim());
    const hit = this._entries.find((e) => e[0] === camel);
    if (hit) return hit[1];
    if (SHORTHAND_LONGHANDS[camel]) {
      const synth = this._synthesizeShorthand(camel);
      return synth === null ? '' : synth;
    }
    return '';
  }
  getPropertyPriority(name) {
    const camel = toCamelStyleProp(String(name).trim());
    const hit = this._entries.find((e) => e[0] === camel);
    if (hit) return hit[2];
    if (SHORTHAND_LONGHANDS[camel]) {
      const longhands = SHORTHAND_LONGHANDS[camel];
      let prio = null;
      for (const lh of longhands) {
        const e = this._entries.find((x) => x[0] === lh);
        if (!e) return '';
        if (prio === null) prio = e[2] || '';
        else if ((e[2] || '') !== prio) return '';
      }
      return prio || '';
    }
    return '';
  }
  removeProperty(name) {
    const camel = toCamelStyleProp(String(name).trim());
    if (SHORTHAND_LONGHANDS[camel]) {
      const old = this.getPropertyValue(camel);
      const longhands = SHORTHAND_LONGHANDS[camel];
      const before = this._entries.length;
      this._entries = this._entries.filter((e) => e[0] !== camel && !longhands.includes(e[0]));
      if (this._entries.length !== before && this._onChange) this._onChange();
      return old;
    }
    const idx = this._entries.findIndex((e) => e[0] === camel);
    if (idx < 0) return '';
    const old = this._entries[idx][1];
    this._entries.splice(idx, 1);
    if (this._onChange) this._onChange();
    return old;
  }
  item(index) {
    const e = this._entries[Number(index)];
    return e ? toKebabStyleProp(e[0]) : '';
  }
  get length() { return this._entries.length; }
}

export function createStyleDeclaration(onChange) {
  return new VStyleDeclaration(onChange);
}
export function parseStyleTextToEntries(text) {
  return parseCssText(text);
}
export function serializeStyleEntries(entries) {
  return serializeEntries(entries);
}
