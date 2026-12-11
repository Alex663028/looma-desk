// Verifies the generated icon by decoding it back and sampling pixels, so the
// artwork can be checked without eyes on a screen.
import { readFileSync, existsSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

/** Minimal PNG reader for the 8-bit RGBA, filter-0 images this project writes. */
function decodePng(buffer) {
  if (buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('bad PNG signature');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  if (bitDepth !== 8 || colorType !== 6) throw new Error(`unexpected format depth=${bitDepth} colour=${colorType}`);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4 + 1;
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * stride];
    if (filter !== 0) throw new Error(`unsupported PNG filter ${filter} on row ${y}`);
    raw.copy(pixels, y * width * 4, y * stride + 1, y * stride + 1 + width * 4);
  }
  return { width, height, pixels };
}

const pngPath = join(root, 'build', 'icon.png');
const icoPath = join(root, 'build', 'icon.ico');

check('icon.png exists', existsSync(pngPath));
check('icon.ico exists', existsSync(icoPath));

if (existsSync(pngPath)) {
  const { width, height, pixels } = decodePng(readFileSync(pngPath));
  check('icon is 512x512', width === 512 && height === 512, `${width}x${height}`);

  const at = (x, y) => {
    const o = (y * width + x) * 4;
    return { r: pixels[o], g: pixels[o + 1], b: pixels[o + 2], a: pixels[o + 3] };
  };
  const near = (c, target, tolerance = 26) =>
    Math.abs(c.r - target[0]) <= tolerance &&
    Math.abs(c.g - target[1]) <= tolerance &&
    Math.abs(c.b - target[2]) <= tolerance;

  // Corners sit outside the rounded tile, so they must be fully transparent.
  const corners = [at(2, 2), at(width - 3, 2), at(2, height - 3), at(width - 3, height - 3)];
  check('corners are transparent', corners.every((c) => c.a === 0),
    corners.map((c) => c.a).join(','));

  // The tile interior must be opaque.
  const inside = at(Math.round(width * 0.5), Math.round(height * 0.8));
  check('tile interior is opaque', inside.a === 255, `alpha ${inside.a}`);

  // The accent dot above the middle bar.
  const dot = at(Math.round(width * 0.5), Math.round(height * 0.285));
  check('accent dot is drawn', near(dot, [70, 201, 139], 40), `rgb(${dot.r},${dot.g},${dot.b})`);

  // The tallest bar's tip must be accent blue.
  const barTop = at(Math.round(width * 0.325), Math.round(height * 0.68));
  check('left bar is drawn', barTop.a === 255 && barTop.b > 100, `rgb(${barTop.r},${barTop.g},${barTop.b})`);

  // Distinct colours present: the mark must not be monochrome.
  const colours = new Set();
  for (let i = 0; i < pixels.length; i += 4 * 97) {
    colours.add(`${pixels[i]},${pixels[i + 1]},${pixels[i + 2]},${pixels[i + 3]}`);
  }
  check('icon is not monochrome', colours.size > 20, `${colours.size} sampled colours`);
}

if (existsSync(icoPath)) {
  const ico = readFileSync(icoPath);
  const count = ico.readUInt16LE(4);
  check('ico declares multiple sizes', count === 7, `${count} entries`);

  // Each entry must point at a real PNG blob.
  let ok = true;
  const details = [];
  for (let i = 0; i < count; i += 1) {
    const base = 6 + i * 16;
    const entrySize = ico[base] === 0 ? 256 : ico[base];
    const length = ico.readUInt32LE(base + 8);
    const offset = ico.readUInt32LE(base + 12);
    const blob = ico.subarray(offset, offset + length);
    const validPng = blob.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    if (!validPng) ok = false;
    details.push(`${entrySize}${validPng ? '' : '!'}`);
  }
  check('every ico entry is a real PNG', ok, details.join(' '));
}

console.log(`\n${failures === 0 ? 'RESULT: PASS' : `RESULT: FAIL (${failures})`}`);
process.exit(failures === 0 ? 0 : 1);
