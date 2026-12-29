import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkForUpdate, comparableAssetName, isNewerVersion, isTrustedAssetUrl, parseVersion,
  selectUpdateAsset, shouldOfferUpdate, UPDATE_FEED_URL,
  type UpdateAsset, type UpdateFetch,
} from '../src/shell/update-check.ts';

const RELEASE_URL = 'https://github.com/Alex663028/looma-desk/releases/tag/v0.5.4';
const DOWNLOAD_BASE = 'https://github.com/Alex663028/looma-desk/releases/download/v0.5.4';
const INSTALLER_URL = `${DOWNLOAD_BASE}/Looma%20Desk-0.5.4-x64.exe`;

function response(status: number, payload: unknown): { ok: boolean; status: number; json(): Promise<unknown> } {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

function release(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag_name: 'v0.5.4',
    html_url: RELEASE_URL,
    draft: false,
    prerelease: false,
    body: 'Faster rounds and a quieter tray.',
    published_at: '2026-12-20T00:00:00Z',
    assets: [
      { name: 'Looma Desk-0.5.4-x64.zip', browser_download_url: `${DOWNLOAD_BASE}/Looma%20Desk-0.5.4-x64.zip`, size: 10 },
      { name: 'Looma Desk-0.5.4-portable.exe', browser_download_url: `${DOWNLOAD_BASE}/Looma%20Desk-0.5.4-portable.exe`, size: 20 },
      { name: 'Looma Desk-0.5.4-x64.exe', browser_download_url: INSTALLER_URL, size: 123_456 },
      { name: 'SHA256SUMS.txt', browser_download_url: `${DOWNLOAD_BASE}/SHA256SUMS.txt`, size: 300 },
    ],
    ...overrides,
  };
}

test('update: version parsing accepts tags and rejects junk', () => {
  assert.deepEqual(parseVersion('v1.2.3'), { core: [1, 2, 3], prerelease: false });
  assert.deepEqual(parseVersion('0.5.4-rc.1'), { core: [0, 5, 4], prerelease: true });
  assert.equal(parseVersion('nightly'), null);
  assert.equal(parseVersion('1.2'), null);
});

test('update: comparison follows numeric semver and prerelease ordering', () => {
  assert.equal(isNewerVersion('0.5.4', '0.5.3'), true);
  assert.equal(isNewerVersion('v0.6.0', '0.5.3'), true);
  assert.equal(isNewerVersion('1.0.0', '0.99.99'), true);
  assert.equal(isNewerVersion('0.5.3', '0.5.3'), false);
  assert.equal(isNewerVersion('0.5.2', '0.5.3'), false);
  assert.equal(isNewerVersion('0.10.0', '0.9.9'), true);
  assert.equal(isNewerVersion('0.5.3-rc.1', '0.5.3'), false);
  assert.equal(isNewerVersion('0.5.3', '0.5.3-rc.1'), true);
  assert.equal(isNewerVersion('not-a-version', '0.5.3'), false);
});

test('update: installer is preferred over portable and unrelated names are ignored', () => {
  const assets: UpdateAsset[] = [
    { name: 'Looma Desk-0.5.4-x64.zip', browser_download_url: `${DOWNLOAD_BASE}/z.zip` },
    { name: 'Looma Desk-0.5.4-portable.exe', browser_download_url: `${DOWNLOAD_BASE}/p.exe` },
    { name: 'Looma Desk-0.5.4-x64.exe', browser_download_url: INSTALLER_URL },
  ];
  assert.equal(selectUpdateAsset(assets, '0.5.4')?.name, 'Looma Desk-0.5.4-x64.exe');
  assert.equal(selectUpdateAsset(assets.slice(0, 2), '0.5.4')?.name, 'Looma Desk-0.5.4-portable.exe');
  assert.equal(selectUpdateAsset(assets.slice(0, 1), '0.5.4'), null);
  assert.equal(selectUpdateAsset(assets, '0.5.4', 'arm64'), null);
});

test('update: GitHub-normalised dotted asset names still select the installer', async () => {
  const dotted = release({
    assets: [
      { name: 'Looma.Desk-0.5.4-x64.zip', browser_download_url: `${DOWNLOAD_BASE}/Looma.Desk-0.5.4-x64.zip` },
      { name: 'Looma.Desk-0.5.4-portable.exe', browser_download_url: `${DOWNLOAD_BASE}/Looma.Desk-0.5.4-portable.exe` },
      { name: 'Looma.Desk-0.5.4-x64.exe', browser_download_url: `${DOWNLOAD_BASE}/Looma.Desk-0.5.4-x64.exe` },
    ],
  });
  const info = await checkForUpdate({ currentVersion: '0.5.3', fetchImpl: async () => response(200, dotted) });
  assert.equal(info?.version, '0.5.4');
  assert.equal(info?.downloadUrl, `${DOWNLOAD_BASE}/Looma.Desk-0.5.4-x64.exe`);
  assert.equal(info?.assetName, 'Looma.Desk-0.5.4-x64.exe');
  const portableOnly = [
    { name: 'Looma.Desk-0.5.4-portable.exe', browser_download_url: `${DOWNLOAD_BASE}/Looma.Desk-0.5.4-portable.exe` },
  ];
  assert.equal(selectUpdateAsset(portableOnly, '0.5.4')?.name, 'Looma.Desk-0.5.4-portable.exe');
});

test('update: a newer release returns the installer url', async () => {
  let seenUrl = '';
  const fetchImpl: UpdateFetch = async (url) => {
    seenUrl = url;
    return response(200, release());
  };
  const info = await checkForUpdate({ currentVersion: '0.5.3', fetchImpl });
  assert.equal(seenUrl, UPDATE_FEED_URL);
  assert.deepEqual(info, {
    version: '0.5.4',
    downloadUrl: INSTALLER_URL,
    assetName: 'Looma Desk-0.5.4-x64.exe',
    notes: 'Faster rounds and a quieter tray.',
    assetSize: 123_456,
    checksumsUrl: `${DOWNLOAD_BASE}/SHA256SUMS.txt`,
    checksumsSignatureUrl: null,
    publishedAt: '2026-12-20T00:00:00Z',
  });
});

test('update: same version, drafts and prereleases answer no update', async () => {
  const same = await checkForUpdate({ currentVersion: '0.5.4', fetchImpl: async () => response(200, release()) });
  assert.equal(same, null);
  const draft = await checkForUpdate({ currentVersion: '0.5.3', fetchImpl: async () => response(200, release({ draft: true })) });
  assert.equal(draft, null);
  const pre = await checkForUpdate({ currentVersion: '0.5.3', fetchImpl: async () => response(200, release({ prerelease: true })) });
  assert.equal(pre, null);
});

test('update: HTTP failures throw instead of masquerading as up-to-date', async () => {
  // Regression: a rate-limited (403) manual check used to return null,
  // which the card rendered as "already latest" / no visible change.
  await assert.rejects(
    () => checkForUpdate({ currentVersion: '0.5.3', fetchImpl: async () => response(403, { message: 'rate limit' }) }),
    /rate limit \(HTTP 403\)/,
  );
  await assert.rejects(
    () => checkForUpdate({ currentVersion: '0.5.3', fetchImpl: async () => response(404, { message: 'Not Found' }) }),
    /HTTP 404/,
  );
});

test('update: untrusted asset links are dropped and the release page is used instead', async () => {
  const poisoned = release({
    assets: [{ name: 'Looma Desk-0.5.4-x64.exe', browser_download_url: 'https://evil.example/Looma%20Desk-0.5.4-x64.exe' }],
  });
  const info = await checkForUpdate({ currentVersion: '0.5.3', fetchImpl: async () => response(200, poisoned) });
  assert.equal(info?.downloadUrl, RELEASE_URL);
  assert.equal(info?.assetName, null);
});

test('update: a poisoned release page also falls back to the canonical releases url', async () => {
  const poisoned = release({ html_url: 'https://github.com/Alex663028/looma-desk/releases/../../../other/repo', assets: [] });
  const info = await checkForUpdate({ currentVersion: '0.5.3', fetchImpl: async () => response(200, poisoned) });
  assert.equal(info?.downloadUrl, 'https://github.com/Alex663028/looma-desk/releases/latest');
});

test('update: non-object payloads and thrown network errors never claim an update', async () => {
  const garbage = await checkForUpdate({ currentVersion: '0.5.3', fetchImpl: async () => response(200, ['x']) });
  assert.equal(garbage, null);
  await assert.rejects(
    () => checkForUpdate({
      currentVersion: '0.5.3',
      fetchImpl: async () => { throw new Error('offline'); },
    }),
    /offline/,
  );
});

test('update: a skipped version stays quiet while newer releases are offered again', () => {
  assert.equal(shouldOfferUpdate('0.5.4', null), true);
  assert.equal(shouldOfferUpdate('0.5.4', undefined), true);
  assert.equal(shouldOfferUpdate('0.5.4', '0.5.4'), false);
  assert.equal(shouldOfferUpdate('0.5.5', '0.5.4'), true);
  assert.equal(shouldOfferUpdate('0.5.3', '0.5.4'), false);
  assert.equal(shouldOfferUpdate('0.5.4', 'not-a-version'), true);
});

test('update: notes are truncated, and missing metadata stays null', async () => {
  const long = await checkForUpdate({
    currentVersion: '0.5.3',
    fetchImpl: async () => response(200, release({ body: `  ${'x'.repeat(5_000)}  ` })),
  });
  assert.ok(long && long.notes.length <= 2_001 && long.notes.endsWith('…'));
  const bare = await checkForUpdate({
    currentVersion: '0.5.3',
    fetchImpl: async () => response(200, release({
      body: undefined,
      published_at: undefined,
      assets: [{ name: 'Looma Desk-0.5.4-x64.exe', browser_download_url: INSTALLER_URL }],
    })),
  });
  assert.equal(bare?.notes, '');
  assert.equal(bare?.assetSize, null);
  assert.equal(bare?.checksumsUrl, null);
  assert.equal(bare?.publishedAt, null);
});

test('update: a checksums asset on an untrusted host is dropped', async () => {
  const poisoned = release({
    assets: [
      { name: 'Looma Desk-0.5.4-x64.exe', browser_download_url: INSTALLER_URL, size: 1 },
      { name: 'SHA256SUMS.txt', browser_download_url: 'https://evil.example/SHA256SUMS.txt' },
    ],
  });
  const info = await checkForUpdate({ currentVersion: '0.5.3', fetchImpl: async () => response(200, poisoned) });
  assert.equal(info?.checksumsUrl, null);
});

test('update: trusted-url and comparable-name helpers are exact', () => {
  assert.equal(isTrustedAssetUrl(INSTALLER_URL), true);
  assert.equal(isTrustedAssetUrl(RELEASE_URL), false, 'a tag page is not a download');
  assert.equal(isTrustedAssetUrl('https://github.com/other/looma-desk/releases/download/v1/x.exe'), false);
  assert.equal(isTrustedAssetUrl('http://github.com/Alex663028/looma-desk/releases/download/v1/x.exe'), false);
  assert.equal(
    comparableAssetName('Looma Desk-0.5.4-x64.exe'),
    comparableAssetName('Looma.Desk_0.5.4-x64.exe'),
  );
});
