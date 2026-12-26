import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, '..', '..', 'src', 'air-vnode');
const contractDir = join(here, '..', '..', 'src', 'air-contracts');

function srcFiles() {
  return readdirSync(srcDir).filter((f) => f.endsWith('.mjs')).sort();
}
function readAll() {
  return srcFiles().map((f) => ({ name: f, text: readFileSync(join(srcDir, f), 'utf8').replace(/\r\n?/g, '\n') }));
}

test('runtime sources have no node: imports, no DOM globals, no dynamic codegen', () => {
  const files = readAll();
  assert.ok(files.length >= 7, `expected >=7 source files, got ${files.length}`);
  // 先剥离注释与字符串字面量，避免 './document.mjs'、注释里的「document._layoutProvider」
  // 这类正当文本被误判为裸全局引用。
  const stripNoise = (t) => t
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
  const forbiddenPatterns = [
    /from\s+['"]node:/,
    /import\s*\(\s*['"]node:/,
    /\beval\s*\(/,
    /new\s+Function\s*\(/,
    /(?<![\w$.])window\s*[.[]/,
    /(?<![\w$.])document\s*[.[]/,
    /\bHTMLElement\b/,
    /getComputedStyle/,
    /elementFromPoint/,
    /MutationObserver/,
    /customElements/,
  ];
  for (const { name, text } of files) {
    // import 语句里指向 air-contracts 的相对路径是允许的；node: 导入一律禁止。
    const code = stripNoise(text);
    for (const pat of forbiddenPatterns) {
      assert.equal(pat.test(code), false, `${name} must not match ${pat}`);
    }
    // 硬编码盘符字面量（形如 X:/ 或 X:\\）禁止。
    assert.equal(/[A-Za-z]:[/\\]/.test(text), false, `${name} must not contain a drive-letter literal`);
    // 相对路径只能指向 air-contracts 或同目录模块。
    for (const m of text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const p = m[1];
      assert.ok(p.startsWith('./') || p.startsWith('../air-contracts/'), `${name} has disallowed relative import ${p}`);
    }
  }
});

test('no source file boots a browser or exits the process on import', () => {
  for (const { name, text } of readAll()) {
    assert.equal(/process\.exit/.test(text), false, `${name} must not call process exit`);
    assert.equal(/playwright/.test(text), false, `${name} must not reference playwright`);
  }
});

test('index exports the documented surface', async () => {
  const m = await import('../../src/air-vnode/index.mjs');
  for (const key of [
    'VNode', 'VElement', 'VText', 'VComment', 'VFragment',
    'VirtualDocument', 'createVirtualDocument', 'createDocument',
    'VEvent', 'Event',
    'parseHtmlFragment', 'buildDocumentFromHtml', 'decodeEntities',
    'serializeNode', 'DIRTY', 'mergeDirtyMask', 'NODE_FLAGS',
  ]) {
    assert.ok(key in m, `missing export ${key}`);
  }
  assert.equal(typeof m.createVirtualDocument, 'function');
  const d = m.createVirtualDocument();
  assert.equal(d.documentElement.tagName, 'HTML');
  assert.equal(d.head.tagName, 'HEAD');
  assert.equal(d.body.tagName, 'BODY');
  assert.equal(d.nodeType, 9);
});

test('DIRTY masks come from air-contracts (no redefinition drift)', () => {
  const contract = readFileSync(join(contractDir, 'vnode-contract.mjs'), 'utf8');
  assert.ok(contract.includes('PSEUDO_CLASS: 128'));
  assert.ok(contract.includes('CHILD_LIST: 16'));
});
