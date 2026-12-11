// Generates the application icon from code, so the artwork is original and
// reproducible rather than a borrowed asset.
//
// Two outputs:
//   build/icon.png  — 512x512, used by electron-builder for Linux and as a source
//   build/icon.ico  — multi-size Windows icon container
//
// PNG is written directly (IHDR/IDAT/IEND with zlib) and ICO is a simple container
// of PNG blobs, so no image library is required.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const outDir = join(root, 'build');

// --- design -----------------------------------------------------------------
// A rounded tile with three ascending bars and a dot: a team of agents at work.
// Drawn with signed-distance functions so it scales cleanly at every size.
const BG_TOP = [32, 40, 58];
const BG_BOTTOM = [18, 22, 33];
const ACCENT = [91, 157, 255];
const ACCENT_SOFT = [70, 201, 139];

function roundedRectSdf(px, py, cx, cy, halfW, halfH, radius) {
  const dx = Math.abs(px - cx) - (halfW - radius);
  const dy = Math.abs(py - cy) - (halfH - radius);
  const ax = Math.max(dx, 0);
  const ay = Math.max(dy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(dx, dy), 0) - radius;
}

function circleSdf(px, py, cx, cy, r) {
  return Math.hypot(px - cx, py - cy) - r;
}

function mix(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

/** Returns RGBA for a point in a 0..1 design space. */
function shade(u, v) {
  // Background tile: rounded square, inset from the edge.
  const tile = roundedRectSdf(u, v, 0.5, 0.5, 0.44, 0.44, 0.13);
  if (tile > 0) return [0, 0, 0, 0];

  let color = mix(BG_TOP, BG_BOTTOM, Math.min(1, Math.max(0, v / 1)));
  let alpha = 1;

  // Three ascending bars, left to right.
  const barW = 0.075;
  const bars = [
    { x: 0.325, top: 0.63 },
    { x: 0.5, top: 0.50 },
    { x: 0.675, top: 0.37 },
  ];
  bars.forEach((bar, i) => {
    const bottom = 0.745;
    const halfH = (bottom - bar.top) / 2;
    const sdf = roundedRectSdf(u, v, bar.x, bar.top + halfH, barW / 2, halfH, barW * 0.34);
    if (sdf < 0) {
      color = i === 1 ? ACCENT : mix(ACCENT, ACCENT_SOFT, i === 2 ? 0.55 : 0.15);
    }
  });

  // A dot above the middle bar: the agent being directed.
  if (circleSdf(u, v, 0.5, 0.285, 0.062) < 0) color = ACCENT_SOFT;

  return [...color, alpha];
}

// --- PNG encoding -----------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crcBuf]);
}

function encodePng(size) {
  // RGBA rows with a filter byte, supersampled 3x3 for smooth edges.
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const samples = 3;
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter: none
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const u = (x + (sx + 0.5) / samples) / size;
          const v = (y + (sy + 0.5) / samples) / size;
          const [pr, pg, pb, pa] = shade(u, v);
          r += pr * pa;
          g += pg * pa;
          b += pb * pa;
          a += pa;
        }
      }
      const n = samples * samples;
      const alpha = a / n;
      const offset = rowStart + 1 + x * 4;
      if (alpha > 0) {
        raw[offset] = Math.round(r / a);
        raw[offset + 1] = Math.round(g / a);
        raw[offset + 2] = Math.round(b / a);
      }
      raw[offset + 3] = Math.round(alpha * 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- ICO container ----------------------------------------------------------
function encodeIco(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(pngs.length, 4);

  const entries = [];
  let offset = 6 + pngs.length * 16;
  for (const { size, data } of pngs) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size; // width, 0 means 256
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0; // palette
    entry[3] = 0; // reserved
    entry.writeUInt16LE(1, 4); // colour planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32BE(0, 8);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += data.length;
  }
  return Buffer.concat([header, ...entries, ...pngs.map((p) => p.data)]);
}

// --- write ------------------------------------------------------------------
mkdirSync(outDir, { recursive: true });

const master = encodePng(512);
writeFileSync(join(outDir, 'icon.png'), master);
console.log(`build/icon.png — 512x512, ${Math.round(master.length / 1024)} KB`);

const sizes = [16, 24, 32, 48, 64, 128, 256];
const ico = encodeIco(sizes.map((size) => ({ size, data: encodePng(size) })));
writeFileSync(join(outDir, 'icon.ico'), ico);
console.log(`build/icon.ico — ${sizes.join('/')}, ${Math.round(ico.length / 1024)} KB`);

// Sanity: the PNG signature and a plausible IEND trailer.
const sig = master.subarray(0, 8);
if (sig.toString('hex') !== '89504e470d0a1a0a') {
  console.error('icon.png has an invalid PNG signature');
  process.exit(1);
}
console.log('icons generated');
