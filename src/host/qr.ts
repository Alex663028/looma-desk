// QR rendering for the pairing offer.
//
// The matrix encoding is delegated to `qrcode` (MIT, widely used and scanner-
// verified) rather than hand-rolled: a subtly wrong QR cannot be caught without a
// physical scanner, and shipping an unscannable pairing code would silently break
// the only way to add a phone. This module only adapts its output and re-renders
// a compact SVG with our own styling.
import QRCode from 'qrcode';
import { createHash } from 'node:crypto';

export class QrError extends Error {}

export interface QrMatrix {
  version: number;
  size: number;
  /** rows of booleans; true means a dark module */
  rows: boolean[][];
}

/** Encodes text as a QR matrix (error correction level M). */
export function encodeQr(text: string): QrMatrix {
  if (!text) throw new QrError('cannot encode an empty payload');
  let qr: { modules: { size: number; data: Uint8Array }; version: number };
  try {
    qr = QRCode.create(text, { errorCorrectionLevel: 'M' }) as unknown as typeof qr;
  } catch (e) {
    throw new QrError(`payload could not be encoded: ${e instanceof Error ? e.message : String(e)}`);
  }
  const size = qr.modules.size;
  const data = qr.modules.data;
  const rows: boolean[][] = [];
  for (let y = 0; y < size; y += 1) {
    const row: boolean[] = [];
    for (let x = 0; x < size; x += 1) row.push(data[y * size + x] === 1);
    rows.push(row);
  }
  return { version: qr.version, size, rows };
}

/** Renders a matrix as a compact SVG string with a white quiet zone. */
export function qrToSvg(matrix: QrMatrix, options: { moduleSize?: number; quietZone?: number } = {}): string {
  const moduleSize = options.moduleSize ?? 4;
  const quiet = options.quietZone ?? 4;
  const dimension = (matrix.size + quiet * 2) * moduleSize;
  const parts: string[] = [];
  for (let y = 0; y < matrix.size; y += 1) {
    for (let x = 0; x < matrix.size; x += 1) {
      if (!matrix.rows[y]![x]) continue;
      parts.push(`M${(x + quiet) * moduleSize} ${(y + quiet) * moduleSize}h${moduleSize}v${moduleSize}h-${moduleSize}z`);
    }
  }
  const svgOpen = `<svg xmlns="http://www.w3.org/2000/svg" width="${dimension}" height="${dimension}"`
    + ` viewBox="0 0 ${dimension} ${dimension}" shape-rendering="crispEdges" role="img" aria-label="Pairing code">`;
  return [
    svgOpen,
    `<rect width="${dimension}" height="${dimension}" fill="#ffffff"/>`,
    `<path fill="#000000" d="${parts.join('')}"/>`,
    '</svg>',
  ].join('');
}

/** Convenience: encode then render in one call. */
export function pairingQrSvg(text: string, options?: { moduleSize?: number; quietZone?: number }): string {
  return qrToSvg(encodeQr(text), options);
}

/** Stable short digest of the payload, useful for logs and tests. */
export function qrDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}
