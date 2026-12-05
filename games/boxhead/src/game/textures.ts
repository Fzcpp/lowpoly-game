import * as THREE from 'three';

/** Small procedural textures shared by every session (never disposed). */

let glow: THREE.Texture | null = null;
let blob: THREE.Texture | null = null;
let backdrop: THREE.Texture | null = null;
let scorch: THREE.Texture | null = null;
let wallMark: THREE.Texture | null = null;

function canvasTexture(draw: (ctx: CanvasRenderingContext2D, size: number) => void): THREE.Texture {
  const canvas = document.createElement('canvas');
  const size = 128;
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  draw(ctx, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.userData.shared = true;
  return texture;
}

/** Soft white radial falloff for additive glow sprites. */
export function getGlowTexture(): THREE.Texture {
  if (!glow) {
    glow = canvasTexture((ctx, s) => {
      const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
      g.addColorStop(0, 'rgba(255,255,255,1)');
      g.addColorStop(0.18, 'rgba(255,255,255,0.75)');
      g.addColorStop(0.45, 'rgba(255,255,255,0.22)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, s, s);
    });
  }
  return glow;
}

/** Charred ground decal left by explosions (original `Draw_ScorchMark`). */
export function getScorchTexture(): THREE.Texture {
  if (!scorch) {
    scorch = canvasTexture((ctx, s) => {
      const c = s / 2;
      const g = ctx.createRadialGradient(c, c, 0, c, c, c * 0.86);
      g.addColorStop(0, 'rgba(12,9,7,0.92)');
      g.addColorStop(0.45, 'rgba(28,20,14,0.68)');
      g.addColorStop(0.78, 'rgba(46,33,22,0.24)');
      g.addColorStop(1, 'rgba(30,22,16,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, s, s);
      // Broken, sooty edge instead of a perfect circle.
      ctx.globalCompositeOperation = 'destination-out';
      for (let i = 0; i < 26; i++) {
        const a = (i / 26) * Math.PI * 2 + Math.random() * 0.16;
        const r = c * (0.7 + Math.random() * 0.2);
        ctx.beginPath();
        ctx.arc(c + Math.cos(a) * r, c + Math.sin(a) * r, 2 + Math.random() * 7, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalCompositeOperation = 'source-over';
    });
  }
  return scorch;
}

/** Small dark impact/crack decal for wall hits (original `Effect.WallMark`). */
export function getWallMarkTexture(): THREE.Texture {
  if (!wallMark) {
    wallMark = canvasTexture((ctx, s) => {
      const c = s / 2;
      const g = ctx.createRadialGradient(c, c, 0, c, c, c * 0.52);
      g.addColorStop(0, 'rgba(9,7,5,0.95)');
      g.addColorStop(0.38, 'rgba(20,15,11,0.8)');
      g.addColorStop(0.72, 'rgba(30,22,16,0.32)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, s, s);
      // Radiating cracks.
      ctx.strokeStyle = 'rgba(14,10,7,0.8)';
      ctx.lineWidth = 2;
      for (let i = 0; i < 7; i++) {
        const a = (i / 7) * Math.PI * 2 + Math.random() * 0.5;
        const len = c * (0.3 + Math.random() * 0.26);
        ctx.beginPath();
        ctx.moveTo(c + Math.cos(a) * 3, c + Math.sin(a) * 3);
        ctx.lineTo(c + Math.cos(a) * len, c + Math.sin(a) * len);
        ctx.stroke();
      }
      // Pale chipped rim.
      ctx.strokeStyle = 'rgba(205,195,175,0.28)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(c, c, c * 0.2, 0, Math.PI * 2);
      ctx.stroke();
    });
  }
  return wallMark;
}

/** Dark radial backdrop; replaces the pure-black void behind the level. */
export function getBackdropTexture(): THREE.Texture {
  if (!backdrop) {
    backdrop = canvasTexture((ctx, s) => {
      const g = ctx.createRadialGradient(s / 2, s * 0.42, s * 0.05, s / 2, s / 2, s * 0.75);
      g.addColorStop(0, '#1f2940');
      g.addColorStop(0.5, '#121824');
      g.addColorStop(1, '#07090d');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, s, s);
    });
  }
  return backdrop;
}

/** Dark elliptical falloff used as a cheap contact shadow under characters. */
export function getBlobTexture(): THREE.Texture {
  if (!blob) {
    blob = canvasTexture((ctx, s) => {
      const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
      g.addColorStop(0, 'rgba(0,0,0,0.85)');
      g.addColorStop(0.45, 'rgba(0,0,0,0.4)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, s, s);
    });
  }
  return blob;
}
