import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertValidGameId,
  buildGameAdapter,
  injectOverlayScript,
  main,
  parseArgs,
  resolveGameEntry,
} from '../../tools/browser-adapter/build-game-adapter.mjs';
import { parseColor, parseLinearGradient } from '../../tools/browser-adapter/runtime/overlay.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const BUILDER = path.join(AUDIT_ROOT, 'tools', 'browser-adapter', 'build-game-adapter.mjs');
const RUNTIME_SRC = path.join(AUDIT_ROOT, 'tools', 'browser-adapter', 'runtime', 'overlay.mjs');

function writeText(fileAbs, text) {
  fs.mkdirSync(path.dirname(fileAbs), { recursive: true });
  fs.writeFileSync(fileAbs, String(text).replace(/\r\n?/g, '\n'), 'utf8');
}

function readText(fileAbs) {
  return fs.readFileSync(fileAbs, 'utf8').replace(/\r\n?/g, '\n');
}

function makeGameWithSite(gamesRoot, id, title, entry) {
  const gameDir = path.join(gamesRoot, id);
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id, title, entry }, null, 2)}\n`);
  const site = path.join(gameDir, 'site');
  const body = '<div id="app"></div><canvas id="stage"></canvas>';
  writeText(path.join(site, 'index.html'), `<!doctype html><html><head><title>${title}</title><link rel="stylesheet" href="./ui/style.css"></head><body>${body}<script type="module" src="./src/main.js"></script></body></html>\n`);
  writeText(path.join(site, 'game.html'), `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><script src="./src/main.js"></script></body></html>\n`);
  writeText(path.join(site, 'ui', 'style.css'), `.card{background:rgba(10,20,40,.8)}\n`);
  writeText(path.join(site, 'src', 'main.js'), `window.__gameBooted = true;\n`);
  writeText(path.join(site, 'src', 'main.js.map'), `{"mappings":""}\n`);
  writeText(path.join(site, 'assets', 'tex.bin'), 'FAKE-TEX');
  return gameDir;
}

function makeTwoGameRoot(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-browser-adapter-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const gamesRoot = path.join(tmp, 'games');
  makeGameWithSite(gamesRoot, 'alpha-game', '阿尔法游戏', 'game.html');
  makeGameWithSite(gamesRoot, 'beta-game', '贝塔游戏', 'index.html');
  return { tmp, gamesRoot, outRoot: path.join(tmp, 'site', 'audit') };
}

function collectRelFiles(dirAbs) {
  const out = [];
  const walk = (d, prefix) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(path.join(d, ent.name), rel);
      else out.push(rel);
    }
  };
  walk(dirAbs, '');
  return out;
}

function assertNoRuntimeMarker(text, label) {
  assert.equal(/20\d\d-\d\d-\d\dT/.test(text), false, `${label} 不得含运行期时间戳`);
  assert.equal(/generatedAt/i.test(text), false, `${label} 不得含 generatedAt`);
}

function assertNoMachineAbsPath(text, label) {
  assert.equal(/[A-Za-z]:\\/.test(text), false, `${label} 不得含 Windows 机器绝对路径`);
  assert.equal(/file:\/\//i.test(text), false, `${label} 不得含 file://`);
  assert.equal(/\/Users\//.test(text), false, `${label} 不得含机器绝对路径`);
  assert.equal(/\/home\//.test(text), false, `${label} 不得含机器绝对路径`);
}

test('构建两款假游戏：自包含复制、注入、scene 元数据与确定性', (t) => {
  const { gamesRoot, outRoot } = makeTwoGameRoot(t);
  const alpha = buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot });
  const beta = buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot });
  assert.equal(alpha.ok, true);
  assert.equal(beta.ok, true);

  for (const [id, entry] of [['alpha-game', 'game.html'], ['beta-game', 'index.html']]) {
    const gameOut = path.join(outRoot, id);
    const files = collectRelFiles(gameOut);
    // 原站资源完整复制（.map 除外），入口与运行时齐全。
    assert.equal(files.includes('src/main.js'), true, `${id} 应复制 src/main.js`);
    assert.equal(files.includes('ui/style.css'), true, `${id} 应复制 ui/style.css`);
    assert.equal(files.includes('assets/tex.bin'), true, `${id} 应复制 assets/tex.bin`);
    assert.equal(files.includes('src/main.js.map'), false, `${id} 不应复制 .map`);
    assert.equal(files.includes('__audit/overlay.mjs'), true, `${id} 应有 __audit/overlay.mjs`);
    assert.equal(files.includes('scene.json'), true, `${id} 应有 scene.json`);
    assert.equal(files.includes('index.html'), true, `${id} 应有 index.html`);

    const indexText = readText(path.join(gameOut, 'index.html'));
    assert.equal(indexText.includes('<script type="module" src="./__audit/overlay.mjs"></script>'), true, `${id} index.html 应注入 overlay`);
    const origIndexHtml = readText(path.join(gamesRoot, id, 'site', entry));
    const expectedIndex = injectOverlayScript(origIndexHtml);
    assert.equal(indexText, expectedIndex, `${id} index.html 除约定标签外应与原 entry 一字不差`);
    assert.equal(/<base[\s>]/i.test(indexText), false, `${id} 不得写 base 标签`);

    const sceneText = readText(path.join(gameOut, 'scene.json'));
    const scene = JSON.parse(sceneText);
    assert.equal(scene.schema, 'audit-adapter-project/1');
    assert.equal(scene.gameId, id);
    assert.equal(scene.entry, entry);
    assert.equal(scene.overlay, '__audit/overlay.mjs');
    assertNoRuntimeMarker(sceneText, `${id} scene.json`);
    assertNoMachineAbsPath(sceneText, `${id} scene.json`);
    assertNoMachineAbsPath(indexText, `${id} index.html`);

    // overlay 是 runtime 源文件的字节副本。
    const runtimeBuf = fs.readFileSync(RUNTIME_SRC);
    const overlayBuf = fs.readFileSync(path.join(gameOut, '__audit', 'overlay.mjs'));
    assert.equal(Buffer.compare(runtimeBuf, overlayBuf), 0, `${id} overlay 应与 runtime 源字节一致`);

    // 原 script/link 相对路径保留，游戏自身脚本仍在。
    assert.equal(readText(path.join(gameOut, 'src', 'main.js')).includes('__gameBooted'), true);
  }

  // alpha 的 entry 是 game.html：原 game.html 原样保留，index.html 由它注入生成。
  const alphaOut = path.join(outRoot, 'alpha-game');
  const origGameHtml = readText(path.join(gamesRoot, 'alpha-game', 'site', 'game.html'));
  const keptGameHtml = readText(path.join(alphaOut, 'game.html'));
  assert.equal(keptGameHtml, origGameHtml, 'alpha 原 game.html 应原样保留（未注入）');
  const alphaIndex = readText(path.join(alphaOut, 'index.html'));
  assert.equal(alphaIndex.includes('<h1>阿尔法游戏</h1>'), true, 'alpha index.html 应源自原 game.html');
  assert.equal(alphaIndex.includes('./src/main.js'), true, 'alpha index.html 应保留原相对脚本路径');

  // beta 的 entry 是 index.html：直接在其上注入，原 script 保留且在注入之前。
  const betaIndex = readText(path.join(outRoot, 'beta-game', 'index.html'));
  assert.equal(betaIndex.includes('./src/main.js'), true, 'beta 应保留原 script');
  assert.ok(betaIndex.indexOf('./src/main.js') < betaIndex.indexOf('./__audit/overlay.mjs'),
    'beta 注入应在原脚本之后（</body> 前）');

  // 两次构建逐字节一致（全目录）。
  const snap = (root) => {
    const m = new Map();
    for (const rel of collectRelFiles(root)) {
      m.set(rel, fs.readFileSync(path.join(root, ...rel.split('/'))));
    }
    return m;
  };
  const beforeA = snap(alphaOut);
  const beforeB = snap(path.join(outRoot, 'beta-game'));
  buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot });
  buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot });
  for (const [label, before, root] of [['alpha', beforeA, alphaOut], ['beta', beforeB, path.join(outRoot, 'beta-game')]]) {
    const after = snap(root);
    assert.deepEqual(Array.from(after.keys()).sort(), Array.from(before.keys()).sort(), `${label} 文件集应一致`);
    for (const [rel, buf] of before) {
      assert.equal(Buffer.compare(buf, after.get(rel)), 0, `${label} ${rel} 两次构建应逐字节一致`);
    }
  }
});

test('entry 读取顺序：--entry 优先级高于 lowpoly.json', (t) => {
  const { gamesRoot, outRoot } = makeTwoGameRoot(t);
  assert.equal(resolveGameEntry({ gameId: 'alpha-game', gamesRoot }).entry, 'game.html');
  assert.equal(resolveGameEntry({ gameId: 'alpha-game', gamesRoot, entryArg: 'index.html' }).entry, 'index.html');
  const res = buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot, entryArg: 'index.html' });
  assert.equal(res.scene.entry, 'index.html');
  const scene = JSON.parse(readText(path.join(outRoot, 'alpha-game', 'scene.json')));
  assert.equal(scene.entry, 'index.html');
});

test('注入函数：插在 </body> 前，无 </body> 时追加末尾', () => {
  const withBody = injectOverlayScript('<html><body><p>hi</p></body></html>', { gameId: 'g1', entry: 'game.html' });
  const bodyIdx = withBody.indexOf('</body>');
  const tagIdx = withBody.indexOf('./__audit/overlay.mjs');
  assert.ok(tagIdx !== -1 && tagIdx < bodyIdx, '注入应在 </body> 之前');
  assert.equal(withBody.includes('<p>hi</p>'), true, '原 HTML 应保留');
  const noBody = injectOverlayScript('<html><p>hi</p>', { gameId: 'g1', entry: 'index.html' });
  assert.ok(noBody.endsWith('</script>\n'), '无 </body> 时应在末尾追加');
  assert.equal(noBody, '<html><p>hi</p>\n<script type="module" src="./__audit/overlay.mjs"></script>\n');
});

test('缺少原站目录时构建失败（非零退出面）', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-browser-adapter-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const gamesRoot = path.join(tmp, 'games');
  const gameDir = path.join(gamesRoot, 'ghost-game');
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id: 'ghost-game', entry: 'index.html' })}\n`);
  assert.throws(
    () => buildGameAdapter({ gameId: 'ghost-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot: path.join(tmp, 'out') }),
    /原站目录不存在/,
  );
  assert.throws(() => assertValidGameId('../evil'), /非法游戏 id/);
  assert.throws(() => assertValidGameId('a/b'), /非法游戏 id/);
});

test('CLI 参数解析、必填校验与子进程退出码', (t) => {
  const { gamesRoot, outRoot } = makeTwoGameRoot(t);
  const opts = parseArgs(['--game', 'alpha-game', '--games-root', '/tmp/games', '--out-root', '/tmp/out']);
  assert.equal(opts.game, 'alpha-game');
  assert.equal(opts.gamesRoot, '/tmp/games');
  const batch = parseArgs(['--games', 'alpha-game, beta-game', '--games-root=/tmp/games', '--out-root=/tmp/out', '--engine-root=/tmp/engine']);
  assert.deepEqual(batch.games, ['alpha-game', 'beta-game']);
  assert.throws(() => main(['--game', 'x']), /--games-root/);
  assert.throws(() => main(['--game', 'x', '--games-root', '/tmp/games']), /--out-root/);
  assert.throws(() => main(['--games-root', '/tmp/games', '--out-root', '/tmp/out']), /--game 或 --games/);

  const run = spawnSync(process.execPath, [BUILDER, '--game', 'alpha-game', '--games-root', gamesRoot, '--engine-root', AUDIT_ROOT, '--out-root', outRoot], { encoding: 'utf8' });
  assert.equal(run.status, 0, `单款构建应成功：${run.stderr}`);
  const lines = run.stdout.trim().split(/\r?\n/).filter(Boolean);
  const last = JSON.parse(lines[lines.length - 1]);
  assert.deepEqual(Object.keys(last).sort(), ['game', 'ok', 'out']);
  assert.equal(last.game, 'alpha-game');
  assert.equal(last.ok, true);

  const batchRun = spawnSync(process.execPath, [BUILDER, '--games', 'alpha-game,beta-game', '--games-root', gamesRoot, '--engine-root', AUDIT_ROOT, '--out-root', outRoot], { encoding: 'utf8' });
  assert.equal(batchRun.status, 0, `批量构建应成功：${batchRun.stderr}`);
  const batchLines = batchRun.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(batchLines.map((x) => x.game), ['alpha-game', 'beta-game']);

  const bad = spawnSync(process.execPath, [BUILDER, '--game', 'alpha-game', '--out-root', outRoot], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--games-root/);
  const ghost = spawnSync(process.execPath, [BUILDER, '--game', 'no-such-game', '--games-root', gamesRoot, '--engine-root', AUDIT_ROOT, '--out-root', path.join(outRoot, 'bad')], { encoding: 'utf8' });
  assert.notEqual(ghost.status, 0);
});

test('overlay.mjs 静态检查：零 import、无动态执行、含中文浮标与 fail-open', () => {
  const src = readText(RUNTIME_SRC);
  assert.equal(/^\s*import\s/m.test(src), false, 'overlay 不得有 import 语句');
  assert.equal(src.includes('ev' + 'al('), false, 'overlay 不得含动态执行字面量');
  assert.equal(src.includes('new ' + 'Function('), false, 'overlay 不得含动态执行字面量');
  assert.equal(src.includes('Audit UI · WebGL2'), true, '应含中文浮标文案');
  assert.equal(src.includes('切回原版'), true, '应含切回原版入口');
  assert.equal(src.includes('大厅'), true, '应含大厅按钮');
  assert.equal(src.includes('lowpoly:exit'), true, '大厅按钮应 postMessage lowpoly:exit');
  assert.equal(src.includes('data-au-b'), true, '应含背景隐藏规则标记 data-au-b');
  assert.equal(src.includes('data-au-t'), true, '应含文字隐藏规则标记 data-au-t');
  assert.equal(src.includes('已回退原 DOM'), true, '应有 fail-open 回退分支');
  assert.equal(src.includes('webgl2'), true, '应使用 webgl2 上下文');
  assert.equal(src.includes('__auditAdapter'), true, '应发布 __auditAdapter 状态');
  assert.equal(/from\s+['"]node:/.test(src), false, '不得引入 node 内置模块');
});

test('parseColor / parseLinearGradient 纯函数', () => {
  assert.deepEqual(parseColor('rgb(255, 0, 0)'), [1, 0, 0, 1]);
  assert.deepEqual(parseColor('rgba(10, 20, 30, 0.5)'), [10 / 255, 20 / 255, 30 / 255, 0.5]);
  assert.deepEqual(parseColor('#35e0ff'), [53 / 255, 224 / 255, 1, 1]);
  assert.deepEqual(parseColor('#fff'), [1, 1, 1, 1]);
  assert.deepEqual(parseColor('transparent'), [0, 0, 0, 0]);
  assert.equal(parseColor('not-a-color'), null);
  assert.equal(parseColor(''), null);
  assert.equal(parseColor(null), null);

  const g1 = parseLinearGradient('linear-gradient(180deg, rgba(255,0,0,1), rgba(0,0,255,0.5))');
  assert.equal(g1.angleDeg, 180);
  assert.equal(g1.stops.length, 2);
  assert.deepEqual(g1.stops[0].color, [1, 0, 0, 1]);
  assert.equal(g1.stops[0].pos, 0);
  assert.equal(g1.stops[1].pos, 1);

  const g2 = parseLinearGradient('linear-gradient(to right, #000 0%, #ffffff 100%)');
  assert.equal(g2.angleDeg, 90);
  assert.deepEqual(g2.stops[1].color, [1, 1, 1, 1]);

  const g3 = parseLinearGradient('linear-gradient(90deg, #ff8794, #e63b52 42%, #9e1f36)');
  assert.equal(g3.stops.length, 3);
  assert.equal(g3.stops[1].pos, 0.42);

  assert.equal(parseLinearGradient('radial-gradient(circle, red, blue)'), null);
  assert.equal(parseLinearGradient('none'), null);
});
