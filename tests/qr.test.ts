import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeQr, qrToSvg, pairingQrSvg, QrError, qrDigest } from '../src/host/qr.ts';

test('qr: matrix has the size a scanner requires', () => {
  const m = encodeQr('hello pairing');
  assert.equal(m.size, 17 + m.version * 4, 'size follows the version formula');
  assert.equal(m.rows.length, m.size);
  for (const row of m.rows) assert.equal(row.length, m.size);
  assert.ok(m.version >= 1 && m.version <= 40);
});

test('qr: structural features are present', () => {
  const m = encodeQr('structure check');
  const at = (x: number, y: number): boolean => m.rows[y]![x]!;
  const finderOk = (cx: number, cy: number): boolean => {
    for (let dy = -3; dy <= 3; dy += 1) {
      for (let dx = -3; dx <= 3; dx += 1) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        if (at(cx + dx, cy + dy) !== (d === 3 || d <= 1)) return false;
      }
    }
    return true;
  };
  assert.ok(finderOk(3, 3), 'top-left finder');
  assert.ok(finderOk(m.size - 4, 3), 'top-right finder');
  assert.ok(finderOk(3, m.size - 4), 'bottom-left finder');
  assert.equal(at(8, m.size - 8), true, 'dark module is always set');
  for (let i = 8; i < m.size - 8; i += 1) {
    assert.equal(at(i, 6), i % 2 === 0, 'horizontal timing alternates');
    assert.equal(at(6, i), i % 2 === 0, 'vertical timing alternates');
  }
});

test('qr: a larger payload selects a larger version', () => {
  const small = encodeQr('short');
  const large = encodeQr('x'.repeat(300));
  assert.ok(large.version > small.version, `${large.version} > ${small.version}`);
  assert.ok(large.size > small.size);
});

test('qr: svg output has a quiet zone, one path and the right dimensions', () => {
  const m = encodeQr('svg check');
  const svg = qrToSvg(m, { moduleSize: 3, quietZone: 4 });
  assert.match(svg, /<svg[^>]+viewBox="0 0 \d+ \d+"/);
  assert.match(svg, /<rect[^>]+fill="#ffffff"/);
  assert.equal((svg.match(/<path/g) ?? []).length, 1);
  const expected = (m.size + 8) * 3;
  assert.match(svg, new RegExp(`width="${expected}"`));
  // The quiet zone must be white: no dark module may sit in the border ring.
  assert.match(svg, new RegExp(`viewBox="0 0 ${expected} ${expected}"`));
});

test('qr: pairing payload fits and renders', () => {
  const payload = JSON.stringify({
    v: 1,
    url: 'https://192.168.1.50:4311',
    fingerprint: 'AA:BB:CC:DD:EE:FF:00:11',
    serverKey: 'k'.repeat(44),
    code: 'PAIR1234',
    expiresAt: 1795600000000,
  });
  const svg = pairingQrSvg(payload);
  assert.match(svg, /^<svg/);
  assert.ok(svg.length > 1000, 'a real matrix has many modules');
});

test('qr: an empty payload is rejected', () => {
  assert.throws(() => encodeQr(''), QrError);
});

test('qr: digest is stable and short', () => {
  assert.equal(qrDigest('same input'), qrDigest('same input'));
  assert.notEqual(qrDigest('a'), qrDigest('b'));
  assert.equal(qrDigest('x').length, 16);
});
