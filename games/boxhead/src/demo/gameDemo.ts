import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { Game, type GameMode } from '../game/Game';
import { getBackdropTexture } from '../game/textures';
import { MenuStage } from './menuStage';
import { thumb } from './levelThumbs';
import { portrait } from './portraits';

/**
 * App shell: owns the renderer, the post-processing chain and the two scenes
 * (menu backdrop / gameplay). Starting a run swaps the scene in place instead
 * of reloading the page, so restarts are instant and fullscreen survives.
 *
 * Effects are intentionally cheap: emissive sprites for glow, baked vertex AO
 * and a one-time static shadow bake. The composer is only HDR + vignette +
 * ACES output, so there is no multi-pass bloom or screen-space AO cost.
 */

export interface LaunchConfig {
  mode: GameMode;
  level: number;
  p1: string;
  p2: string;
  difficulty: number;
  speed: number;
  friendly: number;
  collisions: number;
  devils: number;
  games: number;
}

const params = new URLSearchParams(location.search);
const root = document.documentElement;
const ui = (window as any).BH;
const readSettings = (): Record<string, any> => ui?.settings?.get() ?? {};
const BACKGROUND = 0x101520;
// Gameplay camera keeps its original depression angle: only the ground target
// and the distance multiplier are animated. Game.aimPlane, ally markers and
// score pops all raycast/project through this camera, so a single consistent
// position + lookAt update keeps aiming in sync with what is on screen.
const CAM_LOOK_Y = 0.3;
const CAM_OFFSET_Y = 7.2;
const CAM_OFFSET_Z = 6.1;
const CAM_DISTANCE = Math.hypot(CAM_OFFSET_Y, CAM_OFFSET_Z);
// The original SWF stage was 640x480. Gameplay renders into a fixed 4:3
// logical viewport, letterboxed inside the window, so resizing never changes
// how much of the room the player can see. Menus still fill the whole window.
const GAME_ASPECT = 4 / 3;

const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.domElement.id = 'stage';
renderer.setPixelRatio(Math.min(devicePixelRatio, 2) * (readSettings().renderScale ?? 1));
renderer.setSize(innerWidth, innerHeight);
// The level shadow is baked once per run and then reused; no per-frame cost.
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate = false;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.15;
renderer.outputColorSpace = THREE.SRGBColorSpace;
document.body.prepend(renderer.domElement);

const pmrem = new THREE.PMREMGenerator(renderer);
const envMap = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
pmrem.dispose();

function addLights(scene: THREE.Scene, sky: number, ground: number, hemiIntensity: number, sunIntensity: number, shadows = false): THREE.DirectionalLight {
  scene.add(new THREE.HemisphereLight(sky, ground, hemiIntensity));
  const sun = new THREE.DirectionalLight(0xfff0d8, sunIntensity);
  sun.position.set(7, 14, 9);
  if (shadows) {
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 60;
    sun.shadow.camera.left = -12;
    sun.shadow.camera.right = 12;
    sun.shadow.camera.top = 12;
    sun.shadow.camera.bottom = -12;
    sun.shadow.camera.updateProjectionMatrix();
    sun.shadow.bias = -0.00015;
    sun.shadow.normalBias = 0.025;
  }
  const fill = new THREE.DirectionalLight(0x7fa8ff, 0.35);
  fill.position.set(-8, 6, -5);
  const rim = new THREE.DirectionalLight(0x9ab4ff, 0.25);
  rim.position.set(-4, 5, 8);
  scene.add(sun, fill, rim);
  return sun;
}

// ---------------------------------------------------------------- menu scene
const menuScene = new THREE.Scene();
menuScene.background = getBackdropTexture();
menuScene.fog = new THREE.Fog(0x0a0d13, 4.5, 15);
menuScene.environment = envMap;
const menuCamera = new THREE.PerspectiveCamera(46, innerWidth / innerHeight, 0.1, 100);
const menuSun = addLights(menuScene, 0xc8d8ff, 0x4a3b2f, 0.55, 1.0);

// ---------------------------------------------------------------- post chain
const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(innerWidth, innerHeight, {
  type: THREE.HalfFloatType,
  samples: 4,
  depthBuffer: true,
  stencilBuffer: false,
}));
const renderPass = new RenderPass(menuScene, menuCamera);
composer.addPass(renderPass);
// Gentle vignette in linear space before tone mapping.
composer.addPass(new ShaderPass(new THREE.ShaderMaterial({
  uniforms: { tDiffuse: { value: null }, strength: { value: 0.32 } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
  fragmentShader: `uniform sampler2D tDiffuse; uniform float strength; varying vec2 vUv;
    void main(){
      vec4 c = texture2D(tDiffuse, vUv);
      c.rgb *= 1.0 - smoothstep(0.28, 0.78, length(vUv - 0.5)) * strength;
      gl_FragColor = c;
    }`,
}), 'tDiffuse'));
composer.addPass(new OutputPass());

// ---------------------------------------------------------------- game session
interface Session {
  game: Game;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  sun: THREE.DirectionalLight;
  acc: number;
  /** Smoothed ground point the camera looks at. */
  focus: THREE.Vector3;
  /** Smoothed distance multiplier (>1 zooms out to fit both players). */
  zoom: number;
}
let session: Session | null = null;
let starting = false;
let stage: MenuStage | null = null;
let stageLoading = false;
let shadowBaked = false;

// Adaptive quality: only resolution and optional glow are left to trade away.
const QUALITY = [
  { scale: 1, glow: true },
  { scale: 0.85, glow: true },
  { scale: 0.72, glow: true },
  { scale: 0.6, glow: false },
];
let tier = 0;
let frameAvg = 16.7;
let workAvg = 4;
let lastCheck = 0;
let goodChecks = 0;
let capLocked = false;
let beforeDowngrade = 0;
let checksSinceDowngrade = 99;

/** CSS-pixel rect of the canvas: full window in menus, centred 4:3 in game. */
function gameViewport() {
  if (!session) return { x: 0, y: 0, w: innerWidth, h: innerHeight };
  let w = innerWidth, h = w / GAME_ASPECT;
  if (h > innerHeight) { h = innerHeight; w = h * GAME_ASPECT; }
  return { x: (innerWidth - w) / 2, y: (innerHeight - h) / 2, w, h };
}

function layout() {
  const v = gameViewport();
  const canvas = renderer.domElement;
  canvas.style.left = v.x + 'px';
  canvas.style.top = v.y + 'px';
  renderer.setSize(v.w, v.h);
  composer.setSize(v.w, v.h);
  // The HUD is pinned to the same rect so it never sits on the black bars.
  root.style.setProperty('--game-x', v.x + 'px');
  root.style.setProperty('--game-y', v.y + 'px');
}

function applySettings() {
  const s = readSettings();
  const auto = s.autoQuality !== false;
  const target = s.targetFps ?? 90;
  const q = QUALITY[auto ? tier : 0];
  const ratio = Math.min(devicePixelRatio, 2) * (s.renderScale ?? 1) * (auto ? q.scale : 1);
  renderer.setPixelRatio(ratio);
  composer.setPixelRatio(ratio);
  layout();
  if (session) session.game.setGlow(s.bloom !== false && (auto ? q.glow : true));
  window.dispatchEvent(new CustomEvent('bh:quality', {
    detail: { tier: auto ? tier : 0, target, fps: Math.round(1000 / frameAvg) },
  }));
}
applySettings();
addEventListener('bh:settings', function () {
  capLocked = false;
  tier = 0;
  checksSinceDowngrade = 99;
  applySettings();
});

function disposeTree(scene: THREE.Scene) {
  scene.traverse(o => {
    const mesh = o as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const m of mats) {
      for (const key of ['map', 'emissiveMap', 'alphaMap', 'normalMap'] as const) {
        const tex = (m as any)[key];
        if (tex && typeof tex.dispose === 'function' && tex !== envMap && !tex.userData?.shared) tex.dispose();
      }
      m.dispose();
    }
  });
  renderer.renderLists.dispose();
}

function stop() {
  if (!session) return;
  session.game.dispose();
  disposeTree(session.scene);
  session.sun.shadow.dispose();
  session = null;
  shadowBaked = false;
  layout();
  (window as any).__game = null;
  history.replaceState(null, '', location.pathname);
  ensureStage();
  window.dispatchEvent(new CustomEvent('bh:stop'));
}

function query(config: LaunchConfig): string {
  return '?mode=' + config.mode + '&difficulty=' + config.difficulty + '&level=' + config.level +
    '&p1=' + config.p1 + '&p2=' + config.p2 + '&speed=' + config.speed +
    '&friendly=' + config.friendly + '&collisions=' + config.collisions +
    '&devils=' + config.devils + '&games=' + config.games;
}

async function start(config: LaunchConfig) {
  if (starting) return;
  starting = true;
  stop();
  root.classList.add('loading');
  window.dispatchEvent(new CustomEvent('bh:loading'));
  try {
    const scene = new THREE.Scene();
    scene.background = getBackdropTexture();
    scene.fog = new THREE.Fog(0x0a0d13, 32, 80);
    scene.environment = envMap;
    const camera = new THREE.PerspectiveCamera(46, GAME_ASPECT, 0.1, 100);
    camera.position.set(0, CAM_LOOK_Y + CAM_OFFSET_Y, CAM_OFFSET_Z);
    camera.lookAt(0, CAM_LOOK_Y, 0);
    const sun = addLights(scene, 0xc8d8ff, 0x4a3b2f, 0.7, 3.0, true);
    const game = await Game.create(scene, camera, renderer, config.mode, {
      level: config.level,
      p1: config.p1,
      p2: config.p2,
      difficulty: config.difficulty,
      gameSpeed: config.speed,
      friendlyFire: config.friendly === 1,
      collisions: config.collisions !== 0,
      devils: config.devils !== 0,
      fragTarget: [5, 10, 20, 50][Math.min(3, Math.max(0, config.games - 1))] ?? 10,
      blood: readSettings().blood !== false,
    });
    const extent = Math.max(game.levelSize.w, game.levelSize.h) / 2 + 1.5;
    Object.assign(sun.shadow.camera, { left: -extent, right: extent, top: extent, bottom: -extent });
    sun.shadow.camera.updateProjectionMatrix();
    renderPass.scene = scene;
    renderPass.camera = camera;
    session = { game, scene, camera, sun, acc: 0, focus: new THREE.Vector3(0, CAM_LOOK_Y, 0), zoom: 1 };
    updateCamera(session, 0, true);
    shadowBaked = false;
    applySettings();
    (window as any).__game = game;
    history.replaceState(null, '', query(config));
    root.classList.add('in-game');
    window.dispatchEvent(new CustomEvent('bh:ready', { detail: { game, config } }));
  } catch (e) {
    console.error(e);
    window.dispatchEvent(new CustomEvent('bh:error', { detail: e }));
  } finally {
    starting = false;
    root.classList.remove('loading');
  }
}

// ---------------------------------------------------------------- frame loop
const FIXED = 1 / 60;
const clock = new THREE.Clock();
// Exponential smoothing rates per second, so the feel does not depend on FPS.
// Zoom is slower on purpose: a fast zoom on two sprinting players pumps badly.
const CAM_FOLLOW_RATE = 6.5;
const CAM_ZOOM_RATE = 3.5;
const CAM_MAX_ZOOM = 4;
// Keep the players inside the middle ~82% of the view before zooming out.
const CAM_FRAME_PAD = 0.82;
const camWanted = new THREE.Vector3();

function updateCamera(s: Session, dt: number, snap = false) {
  const players = s.game.cameraPlayers;
  let count = 0;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const p of players) {
    if (!p.alive) continue;
    count++;
    minX = Math.min(minX, p.pos.x);
    maxX = Math.max(maxX, p.pos.x);
    minZ = Math.min(minZ, p.pos.z);
    maxZ = Math.max(maxZ, p.pos.z);
  }
  if (count === 0) return; // everyone is down/respawning: hold the last framing

  const size = s.game.levelSize;
  camWanted.set(
    THREE.MathUtils.clamp((minX + maxX) / 2, -size.w / 2, size.w / 2),
    CAM_LOOK_Y,
    THREE.MathUtils.clamp((minZ + maxZ) / 2, -size.h / 2, size.h / 2),
  );

  // Exact perspective fit. A tilted camera sees a trapezoidal patch of floor,
  // so a plain distance ratio lets the player on the near side slip off screen.
  // Solve the zoom that keeps every player inside the framed middle portion.
  const halfFov = THREE.MathUtils.degToRad(s.camera.fov / 2);
  const tanV = Math.tan(halfFov);
  const tanH = tanV * s.camera.aspect;
  const zy = CAM_OFFSET_Y / CAM_DISTANCE;
  const zz = CAM_OFFSET_Z / CAM_DISTANCE;
  let wantedZoom = 1;
  for (const p of players) {
    if (!p.alive) continue;
    const dx = p.pos.x - camWanted.x;
    const dz = p.pos.z - camWanted.z;
    const eyeZ = dz * zz - CAM_LOOK_Y * zy; // distance along the view axis
    const camY = -CAM_LOOK_Y * zz - dz * zy;
    wantedZoom = Math.max(wantedZoom,
      (Math.abs(dx) / (CAM_FRAME_PAD * tanH) + eyeZ) / CAM_DISTANCE,
      (Math.abs(camY) / (CAM_FRAME_PAD * tanV) + eyeZ) / CAM_DISTANCE);
  }
  wantedZoom = THREE.MathUtils.clamp(wantedZoom, 1, CAM_MAX_ZOOM);

  if (snap) {
    s.focus.copy(camWanted);
    s.zoom = wantedZoom;
  } else {
    s.focus.lerp(camWanted, 1 - Math.exp(-CAM_FOLLOW_RATE * dt));
    s.zoom += (wantedZoom - s.zoom) * (1 - Math.exp(-CAM_ZOOM_RATE * dt));
  }
  // Explosion kick (original `World.Shake`): move the eye and its target
  // together so the framing jolts without shifting the ground aim point.
  const kick = s.game.cameraShake * 0.075 * s.zoom;
  const ox = (Math.random() * 2 - 1) * kick;
  const oy = (Math.random() * 2 - 1) * kick;
  const oz = (Math.random() * 2 - 1) * kick * 0.5;
  s.camera.position.set(s.focus.x + ox, CAM_LOOK_Y + CAM_OFFSET_Y * s.zoom + oy, s.focus.z + CAM_OFFSET_Z * s.zoom + oz);
  s.camera.lookAt(s.focus.x + ox, CAM_LOOK_Y + oy, s.focus.z + oz);
}

function autoQualityTick(ms: number, budget: number) {
  const auto = readSettings().autoQuality !== false;
  if (!auto || capLocked) return;
  if (checksSinceDowngrade < 3) {
    checksSinceDowngrade++;
    if (checksSinceDowngrade === 3 && ms >= beforeDowngrade * 0.94) {
      capLocked = true;
      tier = 0;
      goodChecks = 0;
      applySettings();
      return;
    }
  }
  if (ms > budget * 1.15 && workAvg > budget * 0.6 && tier < QUALITY.length - 1) {
    beforeDowngrade = frameAvg;
    checksSinceDowngrade = 0;
    tier++;
    goodChecks = 0;
    applySettings();
  } else if (ms < budget * 0.8 && workAvg < budget * 0.5 && tier > 0) {
    if (++goodChecks >= 3) { tier--; goodChecks = 0; applySettings(); }
  } else {
    goodChecks = 0;
  }
}

function frame() {
  requestAnimationFrame(frame);
  const started = performance.now();
  const dt = Math.min(clock.getDelta(), 0.1);
  const ms = dt * 1000;
  frameAvg += (ms - frameAvg) * 0.05;
  const s = session;
  if (s) {
    s.acc += dt;
    while (s.acc >= FIXED) {
      s.game.update(FIXED);
      s.acc -= FIXED;
    }
    updateCamera(s, dt);
    // Bake the level shadow on the first gameplay frame; characters have
    // castShadow=false and use blob shadows, so this stays valid forever.
    if (!shadowBaked) {
      renderer.shadowMap.needsUpdate = true;
      shadowBaked = true;
    }
    composer.render();
  } else {
    stage?.update(dt);
    renderer.render(menuScene, menuCamera);
  }
  workAvg += (performance.now() - started - workAvg) * 0.05;
  const now = performance.now();
  if (now - lastCheck > 1200) {
    autoQualityTick(frameAvg, 1000 / (readSettings().targetFps ?? 90));
    lastCheck = now;
  }
}

addEventListener('resize', () => {
  menuCamera.aspect = innerWidth / innerHeight;
  menuCamera.updateProjectionMatrix();
  // The gameplay camera keeps its fixed 4:3 aspect; only the letterbox changes.
  layout();
});

// ---------------------------------------------------------------- boot
function ensureStage() {
  if (stage || stageLoading) return;
  stageLoading = true;
  MenuStage.create(menuScene, menuCamera, menuSun).then(s => {
    stage = s;
    root.classList.add('has-stage');
    const state = ui?.stage ?? {};
    s.setCast(state.p1 ?? 'swat', state.p2 ?? null);
    s.setView(state.view === 'lobby' ? 'lobby' : 'title');
    addEventListener('bh:cast', e => {
      const d = (e as CustomEvent).detail;
      s.setCast(d.p1, d.p2);
    });
    addEventListener('bh:view', e => s.setView((e as CustomEvent).detail.view));
  }).catch(e => {
    console.warn('菜单 3D 背景加载失败，回退到静态立绘。', e);
  });
}

(window as any).__bh = {
  ready: true,
  start,
  stop,
  renderer,
  thumb: (n: number) => thumb(n, renderer),
  portrait: (id: string) => portrait(id, renderer),
  get game() { return session?.game ?? null; },
};

if (params.get('mode')) {
  const mode: GameMode = params.get('mode') === 'coop' || params.get('mode') === 'dm' ? params.get('mode') as GameMode : 'single';
  const pick = (name: string, fallback: string) => ['swat', 'gijoe', 'bond', 'bambo'].includes(params.get(name) ?? '') ? params.get(name)! : fallback;
  const num = (name: string, fallback: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number(params.get(name) ?? fallback) || fallback));
  start({
    mode,
    level: num('level', 1, 1, 18),
    p1: pick('p1', 'swat'),
    p2: pick('p2', 'gijoe'),
    difficulty: num('difficulty', 0, 0, 3),
    speed: num('speed', 1, 0.5, 2),
    friendly: num('friendly', 0, 0, 1),
    collisions: num('collisions', 1, 0, 1),
    devils: num('devils', 1, 0, 1),
    games: num('games', 2, 1, 4),
  });
} else {
  ensureStage();
}
frame();
