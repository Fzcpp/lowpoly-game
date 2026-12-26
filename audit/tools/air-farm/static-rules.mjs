// air-core 纯 JS 静态规则扫描（零依赖纯函数）。
//
// stripCommentsAndStrings(source, { keepStrings }) 使用字符状态机把注释（// 与 /* */）
// 和字符串/模板字面量原始文本替换为等长空格（保留 \n / \r，因此行列号与原文件严格对齐）：
// - 模板字符串 ${...} 表达式递归按代码扫描，内部代码保留、内部字符串/注释按规则抹除；
// - 正则字面量采用「前一个有效 token」启发式识别（出现在 ( , = : [ ! & | ? { } ; 或 return/typeof
//   等关键字之后视为正则），避免 /document/ 之类正则内容误报，同时保留 a / b 除法语义。
//
// 启发式边界（已知近似，不做完整 JS parser）：
// 1. 正则与除法仅靠前导 token 判定，极特殊的标签模板/ASI 语境可能误判；
// 2. 模板字符串里嵌套正则或注释含反引号的怪写法按常规语法近似；
// 3. no-webgl1 只匹配 getContext('webgl1' | 'experimental-webgl') 直接字面量参数，
//    变量拼接或模板插值生成的上下文名不在匹配范围。

export const NO_DOM_GLOBALS = Object.freeze([
  'document',
  'window',
  'HTMLElement',
  'getComputedStyle',
  'elementFromPoint',
  'MutationObserver',
  'customElements',
]);

const REGEX_PRECEDING_PUNCT = new Set([
  '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '~', '^', '<', '>', '\n',
]);
const REGEX_PRECEDING_WORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case',
  'yield', 'await', 'else', 'do', 'export', 'default',
]);

export function stripCommentsAndStrings(source, options = {}) {
  const src = String(source ?? '');
  const keepStrings = Boolean(options && options.keepStrings);
  const out = src.split('');

  const blank = (from, to) => {
    const end = Math.min(to, out.length);
    for (let i = Math.max(0, from); i < end; i += 1) {
      if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' ';
    }
  };

  const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch);
  const isIdentPart = (ch) => /[A-Za-z0-9_$]/.test(ch);

  const canStartRegex = (i) => {
    let j = i - 1;
    while (j >= 0 && (out[j] === ' ' || out[j] === '\t' || out[j] === '\r' || out[j] === '\n')) {
      j -= 1;
    }
    if (j < 0) return true;
    const ch = src[j];
    if (ch === '\n') return true;
    if (isIdentPart(ch)) {
      let end = j + 1;
      while (j >= 0 && isIdentPart(src[j])) j -= 1;
      const word = src.slice(j + 1, end);
      return REGEX_PRECEDING_WORDS.has(word);
    }
    return REGEX_PRECEDING_PUNCT.has(ch);
  };

  const scanQuoted = (start, quote) => {
    let i = start + 1;
    while (i < src.length) {
      const ch = src[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) return i + 1;
      if ((ch === '\n' || ch === '\r') && quote !== '`') return i;
      i += 1;
    }
    return src.length;
  };

  const scanString = (start, quote) => {
    const end = scanQuoted(start, quote);
    if (!keepStrings) blank(start + 1, Math.max(start + 1, end - 1));
    return end;
  };

  const scanRegex = (start) => {
    let i = start + 1;
    let inClass = false;
    while (i < src.length) {
      const ch = src[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r') return start + 1;
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) {
        let end = i + 1;
        while (end < src.length && /[A-Za-z]/.test(src[end])) end += 1;
        blank(start + 1, i);
        return end;
      }
      i += 1;
    }
    return start + 1;
  };

  const scanTemplate = (start) => {
    let i = start + 1;
    let chunkStart = start + 1;
    while (i < src.length) {
      const ch = src[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        blank(chunkStart, i);
        return i + 1;
      }
      if (ch === '$' && src[i + 1] === '{') {
        blank(chunkStart, i);
        i = scanCode(i + 2, true);
        chunkStart = i;
        continue;
      }
      i += 1;
    }
    blank(chunkStart, src.length);
    return src.length;
  };

  const scanCode = (start, stopAtBrace) => {
    let i = start;
    let braceDepth = 0;
    while (i < src.length) {
      const ch = src[i];
      if (ch === '/' && src[i + 1] === '/') {
        let end = i + 2;
        while (end < src.length && src[end] !== '\n' && src[end] !== '\r') end += 1;
        blank(i, end);
        i = end;
        continue;
      }
      if (ch === '/' && src[i + 1] === '*') {
        let end = i + 2;
        while (end < src.length && !(src[end] === '*' && src[end + 1] === '/')) end += 1;
        const stop = end < src.length ? end + 2 : src.length;
        blank(i, stop);
        i = stop;
        continue;
      }
      if (ch === "'" || ch === '"') {
        i = scanString(i, ch);
        continue;
      }
      if (ch === '`') {
        i = scanTemplate(i);
        continue;
      }
      if (ch === '/' && canStartRegex(i)) {
        i = scanRegex(i);
        continue;
      }
      if (ch === '{') {
        braceDepth += 1;
        i += 1;
        continue;
      }
      if (ch === '}') {
        if (stopAtBrace && braceDepth === 0) return i + 1;
        braceDepth = Math.max(0, braceDepth - 1);
        i += 1;
        continue;
      }
      i += 1;
    }
    return i;
  };

  scanCode(0, false);
  return out.join('');
}

const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const buildLineIndex = (source) => {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === '\n') starts.push(i + 1);
  }
  return (pos) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
};

export function auditCoreSource(relPath, source, rules = undefined) {
  const src = String(source ?? '');
  let mode = 'air-core';
  let domGlobals = [...NO_DOM_GLOBALS];
  let enabled = null;
  if (Array.isArray(rules)) {
    enabled = new Set(rules);
  } else if (rules && typeof rules === 'object') {
    if (typeof rules.mode === 'string') mode = rules.mode;
    if (Array.isArray(rules.domGlobals)) domGlobals = [...rules.domGlobals];
    if (Array.isArray(rules.rules)) enabled = new Set(rules.rules);
    if (rules.strictWebgl2) mode = 'strict-webgl2';
  }
  if (enabled === null) {
    if (mode === 'air-core') enabled = new Set(['no-node-import', 'no-dom-globals', 'no-eval']);
    else if (mode === 'strict-webgl2') enabled = new Set(['no-node-import', 'no-dom-globals', 'no-eval', 'no-webgl1']);
    else if (mode === 'node-only') enabled = new Set(['no-dom-globals', 'no-eval']);
    else enabled = new Set(['no-node-import', 'no-dom-globals', 'no-eval']);
  }

  const codeOnly = stripCommentsAndStrings(src);
  const withStrings = stripCommentsAndStrings(src, { keepStrings: true });
  const lineOf = buildLineIndex(src);
  const lines = src.split('\n');
  const violations = [];
  const pushHit = (rule, pos) => {
    const line = lineOf(pos);
    violations.push({
      file: relPath,
      rule,
      line,
      excerpt: String(lines[line - 1] ?? '').trim().slice(0, 200),
    });
  };

  if (enabled.has('no-node-import')) {
    const patterns = [
      /\bimport\s+["']node:[^"'\n]+["']/g,
      /\bimport\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?(?:\{[^}]*\}|\*\s+as\s+[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*)\s+from\s*["']node:[^"'\n]+["']/g,
      /\bimport\s*\(\s*["']node:[^"'\n]+["']\s*\)/g,
      /\brequire\s*\(\s*["']node:[^"'\n]+["']\s*\)/g,
    ];
    const seen = new Set();
    for (const re of patterns) {
      let m;
      while ((m = re.exec(withStrings)) !== null) {
        const start = m.index;
        if (codeOnly[start] === ' ' || codeOnly[start] === '\t') continue;
        if (!seen.has(start)) {
          seen.add(start);
          pushHit('no-node-import', start);
        }
      }
    }
  }

  if (enabled.has('no-dom-globals') && domGlobals.length) {
    const names = domGlobals.map(escapeRegExp).join('|');
    const re = new RegExp(`\\b(?:${names})\\b`, 'g');
    let m;
    while ((m = re.exec(codeOnly)) !== null) {
      pushHit('no-dom-globals', m.index);
    }
  }

  if (enabled.has('no-eval')) {
    const re = /\beval\s*\(|\bnew\s+Function\b/g;
    let m;
    while ((m = re.exec(codeOnly)) !== null) {
      pushHit('no-eval', m.index);
    }
  }

  if (enabled.has('no-webgl1')) {
    const re = /\bgetContext\s*\(\s*['"`](?:webgl1|experimental-webgl)['"`]/g;
    let m;
    while ((m = re.exec(withStrings)) !== null) {
      if (codeOnly[m.index] === ' ' || codeOnly[m.index] === '\t') continue;
      pushHit('no-webgl1', m.index);
    }
  }

  violations.sort((a, b) => (a.line - b.line) || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
  return violations;
}
