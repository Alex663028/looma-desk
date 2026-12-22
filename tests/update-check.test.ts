import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkForUpdate, isNewerVersion, parseVersion, selectUpdateAsset, shouldOfferUpdate, UPDATE_FEED_URL,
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
    assets: [
      { name: 'Looma Desk-0.5.4-x64.zip', browser_download_url: `${DOWNLOAD_BASE}/Looma%20Desk-0.5.4-x64.zip` },
      { name: 'Looma Desk-0.5.4-portable.exe', browser_download_url: `${DOWNLOAD_BASE}/Looma%20Desk-0.5.4-portable.exe` },
      { name: 'Looma Desk-0.5.4-x64.exe', browser_download_url: INSTALLER_URL },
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
  assert.deepEqual(info, {
    version: '0.5.4',
    downloadUrl: `${DOWNLOAD_BASE}/Looma.Desk-0.5.4-x64.exe`,
    assetName: 'Looma.Desk-0.5.4-x64.exe',
  });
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
  });
});

test('update: same version, drafts, prereleases and 404 answer no update', async () => {
  const same = await checkForUpdate({ currentVersion: '0.5.4', fetchImpl: async () => response(200, release()) });
  assert.equal(same, null);
  const draft = await checkForUpdate({ currentVersion: '0.5.3', fetchImpl: async () => response(200, release({ draft: true })) });
  assert.equal(draft, null);
  const pre = await checkForUpdate({ currentVersion: '0.5.3', fetchImpl: async () => response(200, release({ prerelease: true })) });
  assert.equal(pre, null);
  const missing = await checkForUpdate({ currentVersion: '0.5.3', fetchImpl: async () => response(404, { message: 'Not Found' }) });
  assert.equal(missing, null);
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
