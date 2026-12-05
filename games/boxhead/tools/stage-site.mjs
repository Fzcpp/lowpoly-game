import { cpSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Stage only the files the browser actually needs into `site/`.
 * Shared by local checks and CI so what you test is what gets deployed.
 */

const root = process.cwd();
const site = join(root, 'site');

rmSync(site, { recursive: true, force: true });
mkdirSync(site, { recursive: true });

copyFileSync(join(root, 'game.html'), join(site, 'game.html'));
// Pages serves index.html at the site root, so mirror the entry page there.
copyFileSync(join(site, 'game.html'), join(site, 'index.html'));
cpSync(join(root, 'ui'), join(site, 'ui'), { recursive: true });
cpSync(join(root, 'demo'), join(site, 'demo'), { recursive: true });

for (const dir of ['assets/levels', 'assets/models/generated', 'assets/data/original', 'assets/sounds']) {
  mkdirSync(join(site, dir), { recursive: true });
}

for (const f of readdirSync(join(root, 'assets/levels'))) {
  if (f.endsWith('.json')) copyFileSync(join(root, 'assets/levels', f), join(site, 'assets/levels', f));
}
copyFileSync(join(root, 'assets/models/joints.json'), join(site, 'assets/models/joints.json'));
for (const f of readdirSync(join(root, 'assets/models/generated'))) {
  if (f.startsWith('char_') && f.endsWith('.glb')) {
    copyFileSync(join(root, 'assets/models/generated', f), join(site, 'assets/models/generated', f));
  }
}
copyFileSync(join(root, 'assets/data/original/upgrades.json'), join(site, 'assets/data/original/upgrades.json'));
// 运行时音效：从原作 SWF 提取的采样，文件名保持可追溯的原 ID。
for (const f of readdirSync(join(root, 'assets/sounds'))) {
  if (f.endsWith('.mp3')) copyFileSync(join(root, 'assets/sounds', f), join(site, 'assets/sounds', f));
}

// GitHub Pages runs Jekyll by default, which can swallow files it doesn't know.
writeFileSync(join(site, '.nojekyll'), '');

// --- verify the staged site is complete ------------------------------------
const required = [
  'game.html', 'demo/game-demo.js',
  'ui/core.js', 'ui/audio.js', 'ui/menu.js', 'ui/hud.js', 'ui/game.css',
  'assets/levels/index.json', 'assets/models/joints.json',
  'assets/data/original/upgrades.json', 'assets/sounds/558_Weapon.Pistol.Fire.wav.mp3',
];
for (const p of required) {
  if (!existsSync(join(site, p))) throw new Error(`staged site missing ${p}`);
}
const levels = readdirSync(join(site, 'assets/levels')).filter(f => f.endsWith('.json')).length;
if (levels < 19) throw new Error(`only ${levels} level JSON files staged`);
const chars = readdirSync(join(site, 'assets/models/generated')).filter(f => f.startsWith('char_') && f.endsWith('.glb')).length;
if (chars !== 6) throw new Error(`only ${chars} character GLBs staged`);
const sounds = readdirSync(join(site, 'assets/sounds')).filter(f => f.endsWith('.mp3')).length;
if (sounds !== 26) throw new Error(`only ${sounds} sound files staged`);

let bytes = 0;
const walk = dir => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else bytes += statSync(p).size;
  }
};
walk(site);
console.log(`site staged: ${(bytes / 1024 / 1024).toFixed(2)} MB (${levels} levels, ${chars} characters, ${sounds} sounds)`);
if (bytes > 4 * 1024 * 1024) throw new Error('staged site unexpectedly large');
