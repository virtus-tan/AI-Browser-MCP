#!/usr/bin/env node
/**
 * Generates the extension icons as PNGs, with no image library.
 *
 * Design: a rounded dark square with a magenta/blue "tab strip" of three bars
 * and a highlighted cursor block, so it reads at 16px.
 */

import { deflateSync } from "node:zlib";
import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "..", "extension", "icons");

/* ------------------------------------------------------------------ canvas */

function makeCanvas(size) {
  const px = new Float32Array(size * size * 4);

  const set = (x, y, r, g, b, a = 1) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    const inv = 1 - a;
    px[i] = px[i] * inv + r * a;
    px[i + 1] = px[i + 1] * inv + g * a;
    px[i + 2] = px[i + 2] * inv + b * a;
    px[i + 3] = px[i + 3] * inv + a * 255;
  };

  const rect = (x0, y0, w, h, r, g, b, a = 1) => {
    for (let y = Math.round(y0); y < Math.round(y0 + h); y++) {
      for (let x = Math.round(x0); x < Math.round(x0 + w); x++) set(x, y, r, g, b, a);
    }
  };

  // Anti-aliased rounded rectangle via coverage sampling.
  const roundedRect = (x0, y0, w, h, radius, color, alpha = 1) => {
    const [r, g, b] = color;
    const sub = 3;
    for (let y = Math.floor(y0); y < Math.ceil(y0 + h); y++) {
      for (let x = Math.floor(x0); x < Math.ceil(x0 + w); x++) {
        let hits = 0;
        for (let sy = 0; sy < sub; sy++) {
          for (let sx = 0; sx < sub; sx++) {
            const px_ = x + (sx + 0.5) / sub;
            const py_ = y + (sy + 0.5) / sub;
            if (insideRounded(px_, py_, x0, y0, w, h, radius)) hits++;
          }
        }
        if (hits) set(x, y, r, g, b, (hits / (sub * sub)) * alpha);
      }
    }
  };

  return { px, set, rect, roundedRect, size };
}

function insideRounded(px, py, x0, y0, w, h, r) {
  if (px < x0 || py < y0 || px > x0 + w || py > y0 + h) return false;
  const rx = Math.min(r, w / 2);
  const ry = Math.min(r, h / 2);
  // corner regions
  const cx = px < x0 + rx ? x0 + rx : px > x0 + w - rx ? x0 + w - rx : px;
  const cy = py < y0 + ry ? y0 + ry : py > y0 + h - ry ? y0 + h - ry : py;
  if (cx === px || cy === py) return true;
  const dx = px - cx;
  const dy = py - cy;
  return (dx * dx) / (rx * rx) + (dy * dy) / (ry * ry) <= 1;
}

/* ------------------------------------------------------------------- png */

function crc32(buf) {
  let c;
  const table = crc32.table || (crc32.table = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })());

  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(canvas) {
  const { px, size } = canvas;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // Raw scanlines with filter byte 0
  const raw = Buffer.alloc(size * (size * 4 + 1));
  let o = 0;
  for (let y = 0; y < size; y++) {
    raw[o++] = 0;
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      raw[o++] = Math.round(Math.min(255, Math.max(0, px[i])));
      raw[o++] = Math.round(Math.min(255, Math.max(0, px[i + 1])));
      raw[o++] = Math.round(Math.min(255, Math.max(0, px[i + 2])));
      raw[o++] = Math.round(Math.min(255, Math.max(0, px[i + 3])));
    }
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/* ------------------------------------------------------------------ icon */

function drawIcon(size) {
  const c = makeCanvas(size);
  const s = size;
  const u = s / 128; // design unit

  // Background: rounded square, deep slate
  c.roundedRect(4 * u, 4 * u, 120 * u, 120 * u, 26 * u, [22, 25, 31]);

  // Tab strip: three bars along the top
  const barY = 26 * u;
  const barH = 14 * u;
  const barW = 26 * u;
  const gap = 6 * u;
  const startX = 22 * u;

  c.roundedRect(startX, barY, barW, barH, 4 * u, [91, 157, 255]); // blue (active)
  c.roundedRect(startX + barW + gap, barY, barW, barH, 4 * u, [58, 66, 82]);
  c.roundedRect(startX + 2 * (barW + gap), barY, barW, barH, 4 * u, [58, 66, 82]);

  // Content lines
  const lineX = 22 * u;
  const lineW = 84 * u;
  c.roundedRect(lineX, 54 * u, lineW, 8 * u, 4 * u, [44, 49, 58]);
  c.roundedRect(lineX, 70 * u, lineW * 0.72, 8 * u, 4 * u, [44, 49, 58]);
  c.roundedRect(lineX, 86 * u, lineW * 0.5, 8 * u, 4 * u, [44, 49, 58]);

  // Cursor block: the AI "pointer", magenta accent
  const cx = 78 * u;
  const cy = 80 * u;
  const cw = 26 * u;
  const chh = 30 * u;
  c.roundedRect(cx, cy, cw, chh, 5 * u, [255, 72, 176]);

  // Arrow inside the cursor
  const arrow = [
    [0, 0],
    [0, 1],
    [0.32, 0.72],
    [0.55, 1.0],
    [0.75, 0.88],
    [0.52, 0.62],
    [1, 0.58],
  ];
  const ax = cx + 6 * u;
  const ay = cy + 5 * u;
  const aw = 14 * u;
  const ah = 20 * u;

  for (let y = 0; y < Math.round(ah); y++) {
    for (let x = 0; x < Math.round(aw); x++) {
      // crude polygon test using scanline coverage of the arrow outline
      const nx = x / aw;
      const ny = y / ah;
      if (pointInPoly(nx, ny, arrow)) {
        c.set(Math.round(ax + x), Math.round(ay + y), 255, 255, 255, 1);
      }
    }
  }

  return c;
}

function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/* ------------------------------------------------------------------ main */

if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });

for (const size of [16, 32, 48, 128]) {
  const canvas = drawIcon(size);
  const png = encodePng(canvas);
  const file = join(OUT, `icon${size}.png`);
  writeFileSync(file, png);
  console.log(`wrote ${file} (${png.length} bytes)`);
}
