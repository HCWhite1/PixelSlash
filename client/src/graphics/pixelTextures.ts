import * as THREE from 'three';

/**
 * Procedural pixel-art texture factory.
 * Every texture is a CanvasTexture with NearestFilter, no mipmaps, sRGB colour space.
 * Textures are cached; call disposePixelTextures() on teardown.
 */

type Draw = (ctx: CanvasRenderingContext2D, w: number, h: number) => void;

const cache = new Map<string, THREE.CanvasTexture>();

function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

/** hex -> css rgb string, with brightness multiplier. */
function css(hex: number, mul = 1): string {
  const r = clamp255(((hex >> 16) & 255) * mul);
  const g = clamp255(((hex >> 8) & 255) * mul);
  const b = clamp255((hex & 255) * mul);
  return `rgb(${r},${g},${b})`;
}

function cssMix(a: number, b: number, t: number): string {
  const r = clamp255(((a >> 16) & 255) * (1 - t) + ((b >> 16) & 255) * t);
  const g = clamp255(((a >> 8) & 255) * (1 - t) + ((b >> 8) & 255) * t);
  const bl = clamp255((a & 255) * (1 - t) + (b & 255) * t);
  return `rgb(${r},${g},${bl})`;
}

function makeTexture(
  w: number,
  h: number,
  draw: Draw,
  repeat: boolean,
  key: string
): THREE.CanvasTexture {
  const hit = cache.get(key);
  if (hit) return hit;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  ctx.imageSmoothingEnabled = false;
  draw(ctx, w, h);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.NearestFilter;
  tex.minFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.anisotropy = 1;
  if (repeat) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
  } else {
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
  }
  tex.needsUpdate = true;
  cache.set(key, tex);
  return tex;
}

function px(ctx: CanvasRenderingContext2D, x: number, y: number, color: string, w = 1, h = 1): void {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, h);
}

const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
function bayer(x: number, y: number): number {
  return (BAYER4[(y & 3) * 4 + (x & 3)] + 0.5) / 16;
}

// ---------------------------------------------------------------------------
// Static environment textures
// ---------------------------------------------------------------------------

/** 32x32 dark slate/indigo cyber grid floor tile. */
export function getGridFloorTexture(): THREE.CanvasTexture {
  return makeTexture(
    32,
    32,
    (ctx, w, h) => {
      const rnd = mulberry32(1337);
      px(ctx, 0, 0, '#0d1021', w, h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const r = rnd();
          if (r < 0.14) px(ctx, x, y, '#12172e');
          else if (r < 0.22) px(ctx, x, y, '#0a0d1a');
          else if (r > 0.992) px(ctx, x, y, '#1b2250');
        }
      }
      // glow halo next to lines
      for (let i = 1; i < 32; i++) {
        px(ctx, i, 1, '#0b2a40');
        px(ctx, 1, i, '#0b2a40');
        px(ctx, i, 31, '#150f33');
        px(ctx, 31, i, '#150f33');
      }
      // primary cyan grid lines (top row / left column)
      px(ctx, 0, 0, '#19e3ff', w, 1);
      px(ctx, 0, 0, '#19e3ff', 1, h);
      // secondary purple dashed cross lines
      for (let i = 0; i < 32; i++) {
        if ((i >> 2) % 2 === 0) {
          px(ctx, i, 16, '#5b2bb5');
          px(ctx, 16, i, '#5b2bb5');
        }
      }
      // micro rivets
      const rivets: [number, number][] = [
        [3, 3],
        [28, 3],
        [3, 28],
        [28, 28],
        [16, 16],
      ];
      for (const [rx, ry] of rivets) {
        px(ctx, rx, ry, '#8fd8ff');
        px(ctx, rx + 1, ry + 1, '#05060f');
      }
    },
    true,
    'floor'
  );
}

/** 32x32 dark concrete panel with glowing neon trim along the top edge. */
export function getConcreteTexture(neonHex: number): THREE.CanvasTexture {
  return makeTexture(
    32,
    32,
    (ctx, w, h) => {
      const rnd = mulberry32(neonHex ^ 0x9e3779);
      px(ctx, 0, 0, '#1a1e38', w, h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const r = rnd();
          if (r < 0.16) px(ctx, x, y, '#20254a');
          else if (r < 0.3) px(ctx, x, y, '#14172d');
          else if (r > 0.985) px(ctx, x, y, '#2e3566');
        }
      }
      // panel seams
      px(ctx, 0, 16, '#0d0f20', w, 1);
      px(ctx, 0, 17, '#252b55', w, 1);
      px(ctx, 0, 0, '#0d0f20', 1, h);
      px(ctx, 16, 2, '#0d0f20', 1, 14);
      px(ctx, 8, 18, '#0d0f20', 1, 14);
      px(ctx, 24, 18, '#0d0f20', 1, 14);
      // neon trim top
      px(ctx, 0, 0, css(neonHex, 1), w, 1);
      px(ctx, 0, 1, css(neonHex, 0.55), w, 1);
      px(ctx, 0, 2, css(neonHex, 0.2), w, 1);
      // faint mid strip, dotted
      for (let x = 0; x < w; x += 2) px(ctx, x, 15, css(neonHex, 0.3));
      // lower trim hint
      px(ctx, 0, 31, css(neonHex, 0.35), w, 1);
      // rivets
      const rivets: [number, number][] = [
        [3, 5],
        [28, 5],
        [3, 21],
        [28, 21],
        [12, 27],
        [20, 27],
      ];
      for (const [rx, ry] of rivets) {
        px(ctx, rx, ry, '#7c86b8');
        px(ctx, rx + 1, ry + 1, '#090b17');
      }
    },
    true,
    `concrete:${neonHex}`
  );
}

/** 64x32 holographic billboard: directional glowing '>>>' chevrons (scroll offset.x each frame). */
export function getWallrunTexture(neonHex: number): THREE.CanvasTexture {
  return makeTexture(
    64,
    32,
    (ctx, w, h) => {
      const rnd = mulberry32(neonHex ^ 0x51ed27);
      px(ctx, 0, 0, css(neonHex, 0.1), w, h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (rnd() < 0.12) px(ctx, x, y, css(neonHex, 0.16));
          if (y % 4 === 0 && (x & 1) === 0) px(ctx, x, y, css(neonHex, 0.19)); // scanlines
        }
      }
      // frame
      px(ctx, 0, 0, css(neonHex, 0.9), w, 1);
      px(ctx, 0, h - 1, css(neonHex, 0.9), w, 1);
      px(ctx, 0, 1, css(neonHex, 0.35), w, 1);
      px(ctx, 0, h - 2, css(neonHex, 0.35), w, 1);
      // chevrons >>> pointing +u
      const levels = [0.55, 0.78, 1.0];
      const cy = 16;
      for (let i = 0; i < 3; i++) {
        const x0 = 4 + i * 20;
        const lv = levels[i];
        for (let r = -10; r <= 10; r++) {
          const dx = 10 - Math.abs(r);
          const x = x0 + dx * 0.9;
          const xi = Math.round(x);
          px(ctx, xi - 1, cy + r, css(neonHex, 0.45 * lv), 1, 1); // glow behind
          px(ctx, xi, cy + r, css(neonHex, lv), 3, 1);
          px(ctx, xi + 1, cy + r, cssMix(neonHex, 0xffffff, 0.65 * lv), 1, 1);
        }
      }
    },
    true,
    `wallrun:${neonHex}`
  );
}

/** 32x32 speed-pad chevron '^^^' arrows pointing up the canvas (+v). */
export function getRampTexture(neonHex: number): THREE.CanvasTexture {
  return makeTexture(
    32,
    32,
    (ctx, w, h) => {
      const rnd = mulberry32(neonHex ^ 0xabcdef);
      px(ctx, 0, 0, css(neonHex, 0.12), w, h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (rnd() < 0.1) px(ctx, x, y, css(neonHex, 0.2));
        }
      }
      // edge strips
      px(ctx, 0, 0, css(neonHex, 0.85), 1, h);
      px(ctx, w - 1, 0, css(neonHex, 0.85), 1, h);
      px(ctx, 1, 0, css(neonHex, 0.3), 1, h);
      px(ctx, w - 2, 0, css(neonHex, 0.3), 1, h);
      // three stacked chevrons, gold / lime / cyan tinted for variety
      const accent = [0xffd23a, neonHex, 0x2cf0ff];
      for (let i = 0; i < 3; i++) {
        const y0 = 4 + i * 9;
        for (let c = 4; c <= 27; c++) {
          const dy = Math.round(Math.abs(c - 15.5) * 0.6);
          const y = y0 + dy;
          px(ctx, c, y, css(accent[i], 0.5), 1, 1);
          px(ctx, c, y + 1, css(accent[i], 1), 1, 2);
          px(ctx, c, y + 2, cssMix(accent[i], 0xffffff, 0.5), 1, 1);
        }
      }
    },
    true,
    `ramp:${neonHex}`
  );
}

/** 32x32 round jump pad: concentric rings + up arrow. */
export function getJumpPadTexture(neonHex: number): THREE.CanvasTexture {
  return makeTexture(
    32,
    32,
    (ctx, w, h) => {
      px(ctx, 0, 0, '#06060f', w, h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const d = Math.hypot(x - 15.5, y - 15.5);
          if (d > 15.8) continue;
          let c = css(neonHex, 0.12);
          if (d > 14) c = css(neonHex, 1);
          else if (d > 12.5) c = css(neonHex, 0.35);
          else if (d > 10 && d < 11.5) c = css(neonHex, 0.8);
          else if (d > 6 && d < 7.2) c = css(neonHex, 0.55);
          px(ctx, x, y, c);
        }
      }
      // big up arrow
      for (let r = 0; r < 9; r++) px(ctx, 15 - r, 7 + r, '#ffe14a', (r + 1) * 2, 2);
      px(ctx, 13, 16, '#ffe14a', 6, 9);
      px(ctx, 14, 12, '#ffffff', 4, 2);
    },
    false,
    `pad:${neonHex}`
  );
}

/** 32x32 skyscraper window grid: tiny glowing cyan / pink / gold windows on a dark tower. */
export function getSkyscraperWindowTexture(): THREE.CanvasTexture {
  return makeTexture(
    32,
    32,
    (ctx, w, h) => {
      const rnd = mulberry32(777);
      px(ctx, 0, 0, '#07071a', w, h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (rnd() < 0.1) px(ctx, x, y, '#0c0c26');
        }
      }
      const palette = ['#22d3ee', '#22d3ee', '#f472b6', '#f472b6', '#fbbf24', '#e0f2fe', '#a78bfa'];
      for (let cy = 0; cy < 8; cy++) {
        for (let cx = 0; cx < 8; cx++) {
          const roll = rnd();
          const x = cx * 4;
          const y = cy * 4;
          if (roll < 0.42) {
            const col = palette[Math.floor(rnd() * palette.length)];
            px(ctx, x, y + 1, col, 3, 2);
          } else if (roll < 0.55) {
            px(ctx, x, y + 1, '#161a3d', 3, 2); // dim window
          }
        }
      }
      // structural vertical pylons
      px(ctx, 0, 0, '#10113a', 1, h);
      px(ctx, 16, 0, '#10113a', 1, h);
      // floor-band
      px(ctx, 0, 31, '#1a1f55', w, 1);
    },
    true,
    'skyscraper'
  );
}

/** 32x32 faint city-street grid for the ground far below the arena. */
export function getCityGroundTexture(): THREE.CanvasTexture {
  return makeTexture(
    32,
    32,
    (ctx, w, h) => {
      const rnd = mulberry32(4242);
      px(ctx, 0, 0, '#080716', w, h);
      for (let i = 0; i < 90; i++) px(ctx, Math.floor(rnd() * 32), Math.floor(rnd() * 32), '#0e0c24');
      px(ctx, 0, 0, '#b0197a', w, 1);
      px(ctx, 0, 0, '#b0197a', 1, h);
      px(ctx, 16, 0, '#12607a', 1, h);
      px(ctx, 0, 16, '#12607a', w, 1);
      // moving-car dots
      for (let i = 0; i < 6; i++) px(ctx, Math.floor(rnd() * 32), 0, '#ffd23a');
    },
    true,
    'cityground'
  );
}

// ---------------------------------------------------------------------------
// Destructible block textures
// ---------------------------------------------------------------------------

export type DestructibleTexKind = 'crate' | 'glass' | 'pillar' | 'bridge' | 'core' | 'wall';

function drawCrate(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const rnd = mulberry32(31);
  px(ctx, 0, 0, '#8a5316', w, h);
  // wood planks
  for (let y = 0; y < h; y += 8) {
    px(ctx, 0, y, '#5e3508', w, 1);
    px(ctx, 0, y + 1, '#a8691c', w, 1);
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const r = rnd();
      if (r < 0.15) px(ctx, x, y, '#7a4710');
      else if (r > 0.9) px(ctx, x, y, '#9a5e1a');
    }
  }
  // metal frame
  const frame = '#262a40';
  px(ctx, 0, 0, frame, w, 3);
  px(ctx, 0, h - 3, frame, w, 3);
  px(ctx, 0, 0, frame, 3, h);
  px(ctx, w - 3, 0, frame, 3, h);
  // neon gold inner trim
  px(ctx, 3, 3, '#ffb800', w - 6, 1);
  px(ctx, 3, h - 4, '#ffb800', w - 6, 1);
  px(ctx, 3, 3, '#ffb800', 1, h - 6);
  px(ctx, w - 4, 3, '#ffb800', 1, h - 6);
  // X brace
  for (let i = 4; i < w - 4; i++) {
    px(ctx, i, i, '#3a3e5c', 2, 1);
    px(ctx, w - 1 - i, i, '#3a3e5c', 2, 1);
    px(ctx, i, i + 1, '#171a2b');
  }
  // rivets
  for (const [x, y] of [
    [1, 1],
    [w - 2, 1],
    [1, h - 2],
    [w - 2, h - 2],
  ] as [number, number][]) {
    px(ctx, x, y, '#ffe9a0');
  }
}

function drawGlass(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  ctx.clearRect(0, 0, w, h);
  px(ctx, 0, 0, 'rgba(0,245,255,0.30)', w, h);
  // diagonal gloss streaks
  for (let i = -h; i < w; i += 11) {
    for (let k = 0; k < h; k++) {
      const x = i + k;
      if (x >= 0 && x < w) {
        px(ctx, x, h - 1 - k, 'rgba(210,255,255,0.45)');
        if (k % 3 !== 0 && x + 1 < w) px(ctx, x + 1, h - 1 - k, 'rgba(210,255,255,0.22)');
      }
    }
  }
  // cell grid
  px(ctx, 0, 0, 'rgba(120,255,255,0.95)', w, 1);
  px(ctx, 0, h - 1, 'rgba(120,255,255,0.95)', w, 1);
  px(ctx, 0, 0, 'rgba(120,255,255,0.95)', 1, h);
  px(ctx, w - 1, 0, 'rgba(120,255,255,0.95)', 1, h);
  px(ctx, 0, 16, 'rgba(120,255,255,0.45)', w, 1);
  px(ctx, 16, 0, 'rgba(120,255,255,0.45)', 1, h);
  px(ctx, 1, 1, '#ffffff', 2, 1);
  px(ctx, 1, 2, '#ffffff', 1, 1);
}

function drawBridge(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const rnd = mulberry32(99);
  px(ctx, 0, 0, '#0a1a52', w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const r = rnd();
      if (r < 0.2) px(ctx, x, y, '#10286e');
    }
  }
  // plasma current lines (zig-zag)
  for (let row = 0; row < 4; row++) {
    const baseY = 4 + row * 8;
    for (let x = 0; x < w; x++) {
      const y = baseY + Math.round(Math.sin(x * 0.55 + row) * 2);
      px(ctx, x, y, '#3b82f6');
      px(ctx, x, y + 1, '#93c5fd');
      if (x % 5 === row % 5) px(ctx, x, y, '#ffffff');
    }
  }
  // glowing border
  px(ctx, 0, 0, '#60a5fa', w, 2);
  px(ctx, 0, h - 2, '#60a5fa', w, 2);
  px(ctx, 0, 0, '#60a5fa', 2, h);
  px(ctx, w - 2, 0, '#60a5fa', 2, h);
  px(ctx, 0, 0, '#e0f2fe', w, 1);
}

function drawPillar(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const rnd = mulberry32(555);
  px(ctx, 0, 0, '#1d1038', w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const r = rnd();
      if (r < 0.18) px(ctx, x, y, '#27154a');
      else if (r < 0.28) px(ctx, x, y, '#150a2a');
    }
  }
  // vertical carbon grooves
  for (let x = 4; x < w; x += 8) {
    px(ctx, x, 0, '#0c0618', 1, h);
    px(ctx, x + 1, 0, '#33205e', 1, h);
  }
  // glowing violet bands
  for (const y of [2, 13, 24]) {
    px(ctx, 0, y, '#7e22ce', w, 1);
    px(ctx, 0, y + 1, '#c084fc', w, 1);
    px(ctx, 0, y + 2, '#7e22ce', w, 1);
    px(ctx, 0, y - 1, '#3b1370', w, 1);
    px(ctx, 0, y + 3, '#3b1370', w, 1);
  }
  px(ctx, 0, 0, '#0c0618', 1, h);
  px(ctx, w - 1, 0, '#0c0618', 1, h);
}

function drawCore(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const rnd = mulberry32(2024);
  px(ctx, 0, 0, '#2a0a22', w, h);
  // casing
  px(ctx, 0, 0, '#12040f', w, 2);
  px(ctx, 0, h - 2, '#12040f', w, 2);
  px(ctx, 0, 0, '#12040f', 2, h);
  px(ctx, w - 2, 0, '#12040f', 2, h);
  px(ctx, 2, 2, '#ff2a85', w - 4, 1);
  px(ctx, 2, h - 3, '#ff2a85', w - 4, 1);
  px(ctx, 2, 2, '#ff2a85', 1, h - 4);
  px(ctx, w - 3, 2, '#ff2a85', 1, h - 4);
  // unstable orb: noisy radial gradient
  for (let y = 3; y < h - 3; y++) {
    for (let x = 3; x < w - 3; x++) {
      const d = Math.hypot(x - 15.5, y - 15.5) + (rnd() - 0.5) * 3.2;
      let c: string;
      if (d < 3) c = '#ffffff';
      else if (d < 6) c = '#ffd6ec';
      else if (d < 9) c = '#ff5fa8';
      else if (d < 12) c = '#d1146e';
      else c = '#5a0f3a';
      px(ctx, x, y, c);
    }
  }
  // crackle bolts
  for (let i = 0; i < 4; i++) {
    let x = 16;
    let y = 16;
    const ang = (i / 4) * Math.PI * 2 + 0.4;
    for (let k = 0; k < 10; k++) {
      x += Math.round(Math.cos(ang + (rnd() - 0.5) * 1.2) * 1.4);
      y += Math.round(Math.sin(ang + (rnd() - 0.5) * 1.2) * 1.4);
      if (x < 3 || y < 3 || x > w - 4 || y > h - 4) break;
      px(ctx, x, y, '#fff3a0');
    }
  }
}

function drawWall(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const rnd = mulberry32(4242);
  px(ctx, 0, 0, '#18213d', w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const r = rnd();
      if (r < 0.16) px(ctx, x, y, '#10172b');
      else if (r > 0.86) px(ctx, x, y, '#243159');
    }
  }
  // horizontal armor panel seams
  px(ctx, 0, 10, '#090d1a', w, 1);
  px(ctx, 0, 11, '#2f3f70', w, 1);
  px(ctx, 0, 21, '#090d1a', w, 1);
  px(ctx, 0, 22, '#2f3f70', w, 1);
  // subtle pixel chevron glint
  for (let i = 0; i < 6; i++) {
    px(ctx, 8 + i, 16 - Math.abs(i - 2), '#66cfff');
    px(ctx, 18 + i, 16 - Math.abs(i - 2), '#66cfff');
  }
  // crisp cyber-armor bevel border
  px(ctx, 0, 0, '#9beeff', w, 1);
  px(ctx, 0, h - 1, '#39629c', w, 1);
  px(ctx, 0, 0, '#78bfff', 1, h);
  px(ctx, w - 1, 0, '#39629c', 1, h);
}

export function getDestructibleTexture(kind: DestructibleTexKind): THREE.CanvasTexture {
  switch (kind) {
    case 'crate':
      return makeTexture(32, 32, drawCrate, true, 'd:crate');
    case 'glass':
      return makeTexture(32, 32, drawGlass, true, 'd:glass');
    case 'bridge':
      return makeTexture(32, 32, drawBridge, true, 'd:bridge');
    case 'pillar':
      return makeTexture(32, 32, drawPillar, true, 'd:pillar');
    case 'core':
      return makeTexture(32, 32, drawCore, true, 'd:core');
    case 'wall':
      return makeTexture(32, 32, drawWall, true, 'd:wall');
  }
}

// ---------------------------------------------------------------------------
// VFX textures
// ---------------------------------------------------------------------------

/**
 * 64x32 pixel crescent slash. u (x) runs along the arc (tapered at both tips),
 * v (bottom -> top of canvas) runs inner -> outer edge. Bright jagged outer rim,
 * dithered alpha gradient toward the inner edge.
 */
export function getSlashTexture(): THREE.CanvasTexture {
  return makeTexture(
    64,
    32,
    (ctx, w, h) => {
      const rnd = mulberry32(8080);
      ctx.clearRect(0, 0, w, h);
      for (let y = 0; y < h; y++) {
        const v = 1 - y / (h - 1); // 0 inner .. 1 outer
        for (let x = 0; x < w; x++) {
          const u = x / (w - 1);
          const tip = Math.pow(Math.sin(Math.PI * u), 0.55);
          // jagged rim
          const jag = (rnd() - 0.5) * 0.08;
          const a = Math.pow(Math.max(0, v + jag), 2.3) * tip;
          if (a < 0.04) continue;
          const dith = bayer(x, y);
          if (a < dith * 0.9) continue;
          let col: string;
          let alpha: number;
          if (v > 0.9) {
            col = '#ffffff';
            alpha = 1;
          } else if (v > 0.72) {
            col = '#e8f6ff';
            alpha = 0.95;
          } else if (v > 0.45) {
            col = '#b9d4ff';
            alpha = 0.75;
          } else {
            col = '#8fa6ff';
            alpha = 0.5;
          }
          ctx.globalAlpha = alpha * Math.min(1, a * 1.8 + 0.25);
          px(ctx, x, y, col);
        }
      }
      ctx.globalAlpha = 1;
    },
    false,
    'slash'
  );
}

// ---- signature cursor-style slash crescents (64x32, same uv layout as getSlashTexture) ----------------

/** Plot one crescent pixel: hex colour + alpha, clipped to the canvas. */
function cpx(ctx: CanvasRenderingContext2D, x: number, y: number, hex: number, alpha: number): void {
  if (alpha <= 0.02) return;
  ctx.globalAlpha = alpha > 1 ? 1 : alpha;
  ctx.fillStyle = css(hex);
  ctx.fillRect(x, y, 1, 1);
}

/** 64x32 digital matrix crescent: stepped binary grid cells, cyan / mint scanline rim. */
export function getMatrixSlashTexture(): THREE.CanvasTexture {
  return makeTexture(
    64,
    32,
    (ctx, w, h) => {
      ctx.clearRect(0, 0, w, h);
      const rnd = mulberry32(1337);
      const cells = new Uint8Array(16 * 8);
      for (let i = 0; i < cells.length; i++) cells[i] = rnd() < 0.62 ? 1 : 0;
      for (let y = 0; y < h; y++) {
        const v = 1 - y / (h - 1);
        for (let x = 0; x < w; x++) {
          const u = x / (w - 1);
          const tip = Math.pow(Math.sin(Math.PI * u), 0.55);
          const reach = v * tip;
          if (reach < 0.12) continue;
          const cell = cells[((y >> 2) % 8) * 16 + (x >> 2)];
          const scan = (y & 1) === 0;
          if (v > 0.9) {
            cpx(ctx, x, y, 0xeafffb, 1); // razor mint-white rim
          } else if (v > 0.8) {
            cpx(ctx, x, y, scan ? 0x5dffd0 : 0x00e5ff, 0.95);
          } else if (reach > 0.28 && cell === 1) {
            const edgeCell = ((x >> 2) + (y >> 2)) % 3 === 0;
            cpx(ctx, x, y, edgeCell ? 0x9dfff0 : scan ? 0x00e5ff : 0x0a9fb0, scan ? 0.8 : 0.5);
          } else if (reach > 0.2 && (x & 3) === 0 && (y & 3) === 0) {
            cpx(ctx, x, y, 0x5dffd0, 0.7); // lone data bit
          }
        }
      }
      // sparse flying data bits beyond the rim
      for (let i = 0; i < 10; i++) {
        const x = 6 + Math.floor(rnd() * 52);
        const y = Math.floor(rnd() * 5);
        cpx(ctx, x, y, 0xeafffb, 0.9);
      }
      ctx.globalAlpha = 1;
    },
    false,
    'slash:matrix'
  );
}

/** 64x32 licking fire-tongue crescent: white-hot core -> gold -> molten orange -> ember tips. */
export function getFlameSlashTexture(): THREE.CanvasTexture {
  return makeTexture(
    64,
    32,
    (ctx, w, h) => {
      ctx.clearRect(0, 0, w, h);
      const rnd = mulberry32(4242);
      // per-column tongue reach (jagged, with tall flickers)
      const reachCol = new Float32Array(w);
      let tongue = 0.8;
      for (let x = 0; x < w; x++) {
        if (x % 3 === 0) tongue = 0.62 + rnd() * 0.38;
        reachCol[x] = tongue * (0.85 + 0.15 * Math.sin(x * 0.9));
      }
      for (let y = 0; y < h; y++) {
        const v = 1 - y / (h - 1);
        for (let x = 0; x < w; x++) {
          const u = x / (w - 1);
          const tip = Math.pow(Math.sin(Math.PI * u), 0.6);
          const top = reachCol[x] * tip; // how far the tongue licks outward
          if (v > top + 0.02 || top < 0.1) continue;
          const body = top > 0.01 ? v / top : 0; // 0 base .. 1 tongue tip
          let hex: number;
          let a: number;
          if (body > 0.93) {
            hex = 0x7a1408; // ember tip
            a = 0.75;
          } else if (body > 0.74) {
            hex = 0xff4d00; // molten orange
            a = 0.92;
          } else if (body > 0.5) {
            hex = 0xffa51f; // gold-orange
            a = 1;
          } else if (body > 0.28) {
            hex = 0xffe27a; // gold
            a = 1;
          } else {
            hex = 0xfff6d6; // white-hot
            a = 0.85;
          }
          // dithered fade toward the inner edge
          const fadeIn = Math.min(1, v * 3.2);
          if (fadeIn < bayer(x, y)) continue;
          cpx(ctx, x, y, hex, a);
        }
      }
      // stray embers above the tongues
      for (let i = 0; i < 14; i++) {
        const x = 5 + Math.floor(rnd() * 54);
        const u = x / (w - 1);
        if (Math.sin(Math.PI * u) < 0.35) continue;
        cpx(ctx, x, Math.floor(rnd() * 4), rnd() < 0.5 ? 0xffb347 : 0xff6a1a, 0.85);
      }
      ctx.globalAlpha = 1;
    },
    false,
    'slash:flame'
  );
}

/** 64x32 razor laser crescent: hard linear white core, prismatic magenta/cyan aura band. */
export function getLaserSlashTexture(): THREE.CanvasTexture {
  return makeTexture(
    64,
    32,
    (ctx, w, h) => {
      ctx.clearRect(0, 0, w, h);
      for (let y = 0; y < h; y++) {
        const v = 1 - y / (h - 1);
        for (let x = 0; x < w; x++) {
          const u = x / (w - 1);
          const tip = Math.pow(Math.sin(Math.PI * u), 0.4);
          const reach = v * tip;
          if (reach < 0.2) continue;
          // prism hue slides magenta <-> cyan along the arc
          const hueK = 0.5 + 0.5 * Math.sin(u * Math.PI * 3);
          const aura = hueK > 0.5 ? 0x00f5ff : 0xff2a85;
          const auraSoft = hueK > 0.5 ? 0x1fa6c4 : 0xa81858;
          if (v > 0.93) {
            cpx(ctx, x, y, 0xffffff, 1); // razor core
          } else if (v > 0.87) {
            cpx(ctx, x, y, 0xe8fcff, 0.95);
          } else if (v > 0.66) {
            const d = bayer(x, y);
            cpx(ctx, x, y, aura, d < 0.82 ? 0.9 : 0.55); // glowing prismatic band
          } else if (v > 0.45) {
            if (bayer(x, y) < (v - 0.45) / 0.21) cpx(ctx, x, y, auraSoft, 0.55);
          }
        }
      }
      ctx.globalAlpha = 1;
    },
    false,
    'slash:laser'
  );
}

/** 64x32 jagged forked electric arc: stepped zigzag path, white core, cyan aura, bright nodes. */
export function getLightningSlashTexture(): THREE.CanvasTexture {
  return makeTexture(
    64,
    32,
    (ctx, w, h) => {
      ctx.clearRect(0, 0, w, h);
      const rnd = mulberry32(7777);
      // zigzag spine v(x): stepped every 4px
      const spine = new Int16Array(w);
      let yy = 7;
      const nodes: number[] = [];
      for (let x = 0; x < w; x++) {
        if (x % 4 === 0) {
          const taper = Math.sin(Math.PI * (x / (w - 1)));
          const target = 6 + (1 - taper) * 12 + (rnd() < 0.5 ? -1 : 1) * (2 + rnd() * 4) * (0.4 + taper);
          yy = Math.max(2, Math.min(h - 6, Math.round(target)));
          nodes.push(x);
        }
        spine[x] = yy;
      }
      const dot = (x: number, y: number, hex: number, a: number): void => {
        if (x < 0 || y < 0 || x >= w || y >= h) return;
        cpx(ctx, x, y, hex, a);
      };
      // aura then core so the core wins
      for (let x = 0; x < w; x++) {
        const y = spine[x];
        for (let k = -3; k <= 3; k++) dot(x, y + k, Math.abs(k) >= 3 ? 0x1c6fa8 : 0x2fd3ff, Math.abs(k) >= 3 ? 0.45 : 0.75);
      }
      // vertical risers where the path steps
      for (let x = 4; x < w; x += 4) {
        const a = spine[x - 1];
        const b = spine[x];
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        for (let y = lo; y <= hi; y++) {
          dot(x - 1, y, 0x8ff0ff, 0.95);
          dot(x, y, 0xffffff, 1);
        }
      }
      for (let x = 0; x < w; x++) {
        dot(x, spine[x], 0xffffff, 1);
        dot(x, spine[x] - 1, 0xd6f8ff, 0.85);
      }
      // forks: short zigzag branches off the elbows toward the outer edge
      for (let i = 1; i < nodes.length - 1; i++) {
        if (rnd() < 0.5) continue;
        let x = nodes[i];
        let y = spine[x];
        const len = 5 + Math.floor(rnd() * 8);
        for (let s = 0; s < len; s++) {
          x += 1 + (s & 1);
          y -= s % 3 === 0 ? 2 : 1;
          dot(x, y, 0xffffff, 0.95);
          dot(x, y + 1, 0x5ee6ff, 0.7);
        }
      }
      // bright elbow nodes
      for (let i = 0; i < nodes.length; i++) {
        const x = nodes[i];
        const y = spine[x];
        dot(x - 1, y - 1, 0xffffff, 1);
        dot(x + 1, y - 1, 0xffffff, 1);
        dot(x - 1, y + 1, 0xb8f4ff, 1);
        dot(x + 1, y + 1, 0xb8f4ff, 1);
      }
      ctx.globalAlpha = 1;
    },
    false,
    'slash:lightning'
  );
}

/** 64x32 sleek iaijutsu crescent: ink / steel body, crisp white razor rim, crimson bloom outside. */
export function getKatanaSlashTexture(): THREE.CanvasTexture {
  return makeTexture(
    64,
    32,
    (ctx, w, h) => {
      ctx.clearRect(0, 0, w, h);
      for (let y = 0; y < h; y++) {
        const v = 1 - y / (h - 1);
        for (let x = 0; x < w; x++) {
          const u = x / (w - 1);
          const tip = Math.pow(Math.sin(Math.PI * u), 0.5);
          // sweep: the rim line itself is curved & very sharp, thinner than the other crescents
          const rimV = 0.74 + 0.1 * Math.sin(Math.PI * u);
          const d = v - rimV;
          if (d > 0) {
            // crimson bloom outside the rim, quickly dithered away
            const k = 1 - d / 0.26;
            if (k > 0 && k * tip > bayer(x, y) * 0.9) cpx(ctx, x, y, d < 0.07 ? 0xff5a7e : 0xd1103c, 0.5 + 0.5 * k);
            continue;
          }
          if (d > -0.045) {
            cpx(ctx, x, y, 0xffffff, 1); // razor white rim
          } else if (d > -0.12) {
            cpx(ctx, x, y, 0xeef2fa, 0.95); // mirror silver
          } else if (d > -0.3) {
            if (tip * 1.2 > bayer(x, y) + 0.12) cpx(ctx, x, y, 0x9aa7c2, 0.7); // steel
          } else if (d > -0.5) {
            if (bayer(x, y) < 0.5 * tip) cpx(ctx, x, y, 0x3a2a63, 0.55); // dark ink streaks
          }
        }
      }
      ctx.globalAlpha = 1;
    },
    false,
    'slash:katana'
  );
}

// ---- surface decals (slash scars / scorch craters) ------------------------------------------------

/** heat class -> [css colour, alpha]. 0 = empty. Higher class = hotter and wins on overlap. */
const HEAT_PALETTE: readonly (readonly [string, number])[] = [
  ['#000000', 0],
  ['#1a0f12', 0.8], // 1 soot
  ['#2c1812', 0.95], // 2 charred edge
  ['#b8300c', 0.97], // 3 ember red
  ['#ff8a1e', 1], // 4 molten orange
  ['#fff4c0', 1], // 5 white-hot core
];

function heatSet(cls: Uint8Array, w: number, x: number, y: number, c: number): void {
  if (x < 0 || y < 0 || x >= w || y >= w) return;
  const i = y * w + x;
  if (c === 1) {
    if (cls[i] === 0) cls[i] = 1;
  } else if (c > cls[i]) {
    cls[i] = c;
  }
}

function heatFlush(ctx: CanvasRenderingContext2D, cls: Uint8Array, w: number, h: number): void {
  ctx.clearRect(0, 0, w, h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = cls[y * w + x];
      if (c === 0) continue;
      const [col, a] = HEAT_PALETTE[c];
      ctx.globalAlpha = a;
      px(ctx, x, y, col);
    }
  }
  ctx.globalAlpha = 1;
}

/**
 * 32x32 glowing slash gash: white-hot core, molten orange / ember halves and jagged charred cyber edges.
 * Colour channel is tinted per-instance (white-hot -> orange -> char); alpha channel carries the shape.
 */
export function getSlashScarTexture(): THREE.CanvasTexture {
  return makeTexture(
    32,
    32,
    (ctx, w, h) => {
      const rnd = mulberry32(6161);
      const cls = new Uint8Array(w * h);
      const ax = 3;
      const ay = 27;
      const bx = 28;
      const by = 5;
      const dx = bx - ax;
      const dy = by - ay;
      const len = Math.hypot(dx, dy);
      const ux = dx / len;
      const uy = dy / len;
      const nx = -uy;
      const ny = ux;
      const steps = Math.ceil(len * 1.5);
      let off = 0;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        off += (rnd() - 0.5) * 1.2;
        off *= 0.82;
        const taper = Math.pow(Math.max(0, Math.sin(Math.PI * t)), 0.6);
        const half = 0.7 + taper * 3.1 + (rnd() - 0.5) * 0.8;
        const cx = ax + dx * t + nx * off;
        const cy = ay + dy * t + ny * off;
        const span = Math.ceil(half) + 2;
        for (let k = -span; k <= span; k++) {
          const d = Math.abs(k);
          const x = Math.round(cx + nx * k);
          const y = Math.round(cy + ny * k);
          if (d <= half * 0.26) heatSet(cls, w, x, y, 5);
          else if (d <= half * 0.5) heatSet(cls, w, x, y, 4);
          else if (d <= half * 0.75) heatSet(cls, w, x, y, 3);
          else if (d <= half + 0.4) heatSet(cls, w, x, y, 2);
          else if (d <= half + 1.5 && rnd() < 0.5) heatSet(cls, w, x, y, 1);
        }
      }
      // side fractures branching off the gash
      for (let b = 0; b < 5; b++) {
        const t = 0.18 + rnd() * 0.64;
        const side = rnd() < 0.5 ? -1 : 1;
        let x = ax + dx * t;
        let y = ay + dy * t;
        const ang = Math.atan2(ny * side, nx * side) + (rnd() - 0.5) * 0.9;
        const bl = 3 + Math.floor(rnd() * 5);
        for (let s = 0; s < bl; s++) {
          x += Math.cos(ang + (rnd() - 0.5) * 0.9);
          y += Math.sin(ang + (rnd() - 0.5) * 0.9);
          const xi = Math.round(x);
          const yi = Math.round(y);
          heatSet(cls, w, xi, yi, s < bl - 2 ? 4 : 3);
          if (s % 2 === 0) {
            heatSet(cls, w, xi + 1, yi, 2);
            heatSet(cls, w, xi, yi + 1, 2);
          }
        }
      }
      // flying hot specks
      for (let s = 0; s < 9; s++) {
        const t = rnd();
        const o = (rnd() - 0.5) * 11;
        heatSet(cls, w, Math.round(ax + dx * t + nx * o), Math.round(ay + dy * t + ny * o), rnd() < 0.5 ? 5 : 4);
      }
      heatFlush(ctx, cls, w, h);
    },
    false,
    'scar:slash'
  );
}

/** 32x32 radial burn crater: charred dithered rim, molten pit and glowing radial cracks. */
export function getScorchCraterTexture(): THREE.CanvasTexture {
  return makeTexture(
    32,
    32,
    (ctx, w, h) => {
      const rnd = mulberry32(9393);
      const cls = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const r = Math.hypot(x - 15.5, y - 15.5) + (rnd() - 0.5) * 2.2;
          if (r < 2.4) heatSet(cls, w, x, y, 4);
          else if (r < 9) heatSet(cls, w, x, y, 2);
          else if (r < 12.5) {
            if (bayer(x, y) < 0.8) heatSet(cls, w, x, y, 2);
            else heatSet(cls, w, x, y, 1);
          } else if (r < 15.4) {
            if (bayer(x, y) < 0.55 * (1 - (r - 12.5) / 3)) heatSet(cls, w, x, y, 1);
          }
        }
      }
      // radial glowing cracks (with forks)
      const walk = (sx: number, sy: number, ang0: number, steps: number, depth: number): void => {
        let x = sx;
        let y = sy;
        let ang = ang0;
        for (let s = 0; s < steps; s++) {
          ang += (rnd() - 0.5) * 0.7;
          x += Math.cos(ang) * 1.05;
          y += Math.sin(ang) * 1.05;
          const xi = Math.round(x);
          const yi = Math.round(y);
          const hot = s < steps * 0.4 ? 5 : s < steps * 0.75 ? 4 : 3;
          heatSet(cls, w, xi, yi, hot);
          if (s % 3 === 1) heatSet(cls, w, xi + 1, yi, 3);
          if (depth > 0 && s > 3 && rnd() < 0.16) {
            walk(x, y, ang + (rnd() < 0.5 ? -1 : 1) * (0.6 + rnd() * 0.5), Math.floor(steps * 0.45), depth - 1);
          }
        }
      };
      const n = 9;
      for (let i = 0; i < n; i++) {
        walk(15.5, 15.5, (i / n) * Math.PI * 2 + (rnd() - 0.5) * 0.5, 9 + Math.floor(rnd() * 6), 1);
      }
      // ember specks scattered across the burn
      for (let s = 0; s < 14; s++) {
        const a = rnd() * Math.PI * 2;
        const r = 5 + rnd() * 9;
        heatSet(cls, w, Math.round(15.5 + Math.cos(a) * r), Math.round(15.5 + Math.sin(a) * r), 3);
      }
      heatFlush(ctx, cls, w, h);
    },
    false,
    'scar:crater'
  );
}

/** 8x8 soft square pixel particle sprite. */
export function getParticleTexture(): THREE.CanvasTexture {
  return makeTexture(
    8,
    8,
    (ctx) => {
      ctx.clearRect(0, 0, 8, 8);
      const rings: [number, number, number][] = [
        [0, 8, 0.25],
        [1, 6, 0.5],
        [2, 4, 0.85],
        [3, 2, 1],
      ];
      for (const [o, s, a] of rings) {
        ctx.globalAlpha = a;
        px(ctx, o, o, '#ffffff', s, s);
        ctx.globalAlpha = 1;
      }
    },
    false,
    'particle'
  );
}

/** 64x16 shock-ring ramp: u around the ring, v inner -> outer, bright at the outer rim. */
export function getShockRingTexture(): THREE.CanvasTexture {
  return makeTexture(
    64,
    16,
    (ctx, w, h) => {
      ctx.clearRect(0, 0, w, h);
      for (let y = 0; y < h; y++) {
        const v = 1 - y / (h - 1);
        for (let x = 0; x < w; x++) {
          const a = Math.pow(v, 2.6);
          if (a < bayer(x, y) * 0.85) continue;
          ctx.globalAlpha = Math.min(1, 0.4 + a);
          px(ctx, x, y, v > 0.85 ? '#ffffff' : v > 0.55 ? '#d8f0ff' : '#9fc4ff');
        }
      }
      ctx.globalAlpha = 1;
    },
    true,
    'shockring'
  );
}

export function disposePixelTextures(): void {
  for (const t of cache.values()) t.dispose();
  cache.clear();
}
