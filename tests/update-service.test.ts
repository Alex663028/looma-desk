// In-client update service: state machine, redirect trust, checksum gate.
//
// The fetch mock speaks the real shapes: the Releases feed as JSON, the asset
// download as a 302 onto GitHub's asset hosts, and `SHA256SUMS.txt` listing the
// installer under its spaced local name while GitHub serves the dotted one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyUpdateError,
  describeUpdateError,
  UpdateService,
} from '../src/host/update-service.ts';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS, type UpdateStatusView } from '../src/contracts/ipc.ts';
import { LOCAL_API_CHANNELS } from '../src/host/web-server.ts';
import { CHANNEL_CAPABILITY } from '../src/host/secure-gateway.ts';

const FEED = 'https://api.github.com/repos/Alex663028/looma-desk/releases/latest';
const BASE = 'https://github.com/Alex663028/looma-desk/releases/download/v0.8.0';
const INSTALLER_URL = `${BASE}/Looma.Desk-0.8.0-x64.exe`;
const CHECKSUMS_URL = `${BASE}/SHA256SUMS.txt`;
const ASSET_HOST = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/x.exe';
const INSTALLER_BYTES = new TextEncoder().encode('fake-installer-bytes');
const INSTALLER_SHA = createHash('sha256').update(INSTALLER_BYTES).digest('hex');

interface MockOptions {
  tag?: string;
  feedError?: boolean;
  redirectTo?: string;
  sums?: string;
  withInstaller?: boolean;
}

function mockFetch(options: MockOptions = {}): typeof fetch {
  const sums = options.sums ?? `${INSTALLER_SHA}  Looma Desk-0.8.0-x64.exe\n`;
  const impl = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    if (url === FEED) {
      if (options.feedError) throw new Error('offline');
      return Response.json({
        tag_name: options.tag ?? 'v0.8.0',
        html_url: 'https://github.com/Alex663028/looma-desk/releases/tag/v0.8.0',
        draft: false,
        prerelease: false,
        body: 'In-client updates.',
        published_at: '2026-12-27T00:00:00Z',
        assets: [
          ...(options.withInstaller === false ? [] : [{
            name: 'Looma.Desk-0.8.0-x64.exe',
            browser_download_url: INSTALLER_URL,
            size: INSTALLER_BYTES.length,
          }]),
          { name: 'SHA256SUMS.txt', browser_download_url: CHECKSUMS_URL, size: sums.length },
        ],
      });
    }
    if (url === INSTALLER_URL) {
      return new Response(null, {
        status: 302,
        headers: { location: options.redirectTo ?? ASSET_HOST },
      });
    }
    if (url === ASSET_HOST) return new Response(INSTALLER_BYTES);
    if (url === CHECKSUMS_URL) return new Response(sums);
    throw new Error(`unexpected fetch: ${url}`);
  };
  return impl as typeof fetch;
}

function service(options: MockOptions & { platform?: string } = {}): {
  svc: UpdateService;
  dir: string;
  spawned: string[];
} {
  const dir = mkdtempSync(join(tmpdir(), 'looma-update-'));
  const spawned: string[] = [];
  const svc = new UpdateService({
    currentVersion: '0.7.1',
    arch: 'x64',
    settingsDir: dir,
    platform: options.platform ?? 'win32',
    retryDelayMs: 0,
    fetchImpl: mockFetch(options),
    spawnImpl: (command) => {
      spawned.push(command);
      return { unref: () => undefined };
    },
  });
  return { svc, dir, spawned };
}

test('update service: a newer release becomes available with its summary', async () => {
  const { svc } = service();
  const status = await svc.check(true);
  assert.equal(status.phase, 'available');
  assert.equal(status.currentVersion, '0.7.1');
  assert.equal(status.latest?.version, '0.8.0');
  assert.equal(status.latest?.notes, 'In-client updates.');
  assert.equal(status.latest?.assetSize, INSTALLER_BYTES.length);
  assert.equal(status.autoCheck, true);
  assert.ok(status.checkedAt !== null);
  assert.equal(status.error, null);
});

test('update service: no newer release is up-to-date, not an error', async () => {
  const { svc } = service({ tag: 'v0.7.1' });
  const status = await svc.check(true);
  assert.equal(status.phase, 'up-to-date');
  assert.equal(status.latest, null);
  assert.equal(status.error, null);
});

test('update service: automatic check failure is silent, manual reports it', async () => {
  const auto = service({ feedError: true }).svc;
  const quiet = await auto.check(false);
  assert.equal(quiet.phase, 'idle');
  assert.equal(quiet.error, null);

  const manual = service({ feedError: true }).svc;
  const loud = await manual.check(true);
  assert.equal(loud.phase, 'error');
  assert.match(loud.error ?? '', /offline/);
  assert.ok(loud.checkedAt !== null);
  assert.equal(loud.releasePageUrl, 'https://github.com/Alex663028/looma-desk/releases/latest');
});

test('update service: a rate-limited feed is a visible manual error, not up-to-date', async () => {
  let feedCalls = 0;
  const dir = mkdtempSync(join(tmpdir(), 'looma-update-'));
  const svc = new UpdateService({
    currentVersion: '0.7.1',
    settingsDir: dir,
    platform: 'win32',
    retryDelayMs: 0,
    fetchImpl: (async () => {
      feedCalls += 1;
      return new Response('rate limited', { status: 403 });
    }) as typeof fetch,
  });
  const status = await svc.check(true);
  assert.equal(status.phase, 'error');
  assert.match(status.error ?? '', /rate limit \(HTTP 403\)/);
  assert.ok(status.checkedAt !== null);
  assert.equal(feedCalls, 2, 'redirect path + API fallback, but no retry of an HTTP answer');
});

test('update service: a failed check retries once before reporting', async () => {
  let feedCalls = 0;
  const flaky = (async (input: string | URL | Request) => {
    if (String(input) === FEED) {
      feedCalls += 1;
      if (feedCalls === 1) {
        const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
        throw Object.assign(new Error('fetch failed'), { cause });
      }
    }
    return mockFetch()(input as never);
  }) as typeof fetch;
  const dir = mkdtempSync(join(tmpdir(), 'looma-update-'));
  const svc = new UpdateService({
    currentVersion: '0.7.1', arch: 'x64', settingsDir: dir,
    platform: 'win32', retryDelayMs: 0, fetchImpl: flaky,
  });
  const status = await svc.check(true);
  assert.equal(feedCalls, 2, 'first failure is retried');
  assert.equal(status.phase, 'available');
  assert.equal(status.error, null);
  assert.equal(status.errorKind, null);
});

test('update service: manual check failure is classified with its cause', async () => {
  const dns = Object.assign(
    new Error('getaddrinfo ENOTFOUND api.github.com'),
    { code: 'ENOTFOUND' },
  );
  const failing = (async () => {
    throw Object.assign(new Error('fetch failed'), { cause: dns });
  }) as typeof fetch;
  const dir = mkdtempSync(join(tmpdir(), 'looma-update-'));
  const svc = new UpdateService({
    currentVersion: '0.7.1', arch: 'x64', settingsDir: dir,
    platform: 'win32', retryDelayMs: 0, fetchImpl: failing,
  });
  const status = await svc.check(true);
  assert.equal(status.phase, 'error');
  assert.equal(status.errorKind, 'dns');
  assert.match(status.error ?? '', /fetch failed \(getaddrinfo ENOTFOUND api\.github\.com\)/);
});

test('update errors: Node and Chromium spellings classify alike', () => {
  const withCause = (code: string) => Object.assign(new Error('fetch failed'), {
    cause: Object.assign(new Error(code), { code }),
  });
  assert.equal(classifyUpdateError(withCause('ENOTFOUND')), 'dns');
  assert.equal(classifyUpdateError(new Error('net::ERR_NAME_NOT_RESOLVED')), 'dns');
  assert.equal(classifyUpdateError(withCause('ECONNREFUSED')), 'refused');
  assert.equal(classifyUpdateError(new Error('net::ERR_PROXY_CONNECTION_FAILED')), 'refused');
  assert.equal(classifyUpdateError(withCause('ETIMEDOUT')), 'timeout');
  assert.equal(classifyUpdateError(new Error('net::ERR_TIMED_OUT')), 'timeout');
  assert.equal(classifyUpdateError(withCause('UNABLE_TO_VERIFY_LEAF_SIGNATURE')), 'tls');
  assert.equal(classifyUpdateError(new Error('net::ERR_CERT_AUTHORITY_INVALID')), 'tls');
  assert.equal(classifyUpdateError(withCause('ECONNRESET')), 'reset');
  assert.equal(classifyUpdateError(new Error('net::ERR_CONNECTION_RESET')), 'reset');
  assert.equal(classifyUpdateError(new Error('fetch failed')), 'network');
  assert.equal(classifyUpdateError(new Error('checksum mismatch')), 'other');
  assert.match(describeUpdateError(withCause('ECONNRESET')), /fetch failed \(ECONNRESET\)/);
});

test('update service: download verifies the checksum and becomes ready', async () => {
  const { svc, dir, spawned } = service();
  await svc.check(true);
  const status = await svc.download();
  assert.equal(status.phase, 'ready');
  assert.equal(status.progress?.downloaded, INSTALLER_BYTES.length);
  assert.equal(status.progress?.total, INSTALLER_BYTES.length);
  const files = readdirSync(join(dir, 'updates', 'looma-update-0.8.0'));
  assert.deepEqual(files, ['Looma.Desk-0.8.0-x64.exe'],
    'the verified installer waits in the app data directory, not the shared temp area');
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(dir, 'updates')).mode & 0o777, 0o700, 'owner-only update directory');
  }

  const installed = await svc.install();
  assert.equal(installed.ok, true);
  assert.equal(installed.phase, 'installing');
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0]?.endsWith('Looma.Desk-0.8.0-x64.exe'));
});

test('update service: a redirect to a non-GitHub host is refused', async () => {
  const { svc, dir } = service({ redirectTo: 'https://evil.example/x.exe' });
  await svc.check(true);
  const status = await svc.download();
  assert.equal(status.phase, 'error');
  assert.match(status.error ?? '', /untrusted host evil\.example/);
  assert.equal(existsSync(join(dir, 'updates', 'looma-update-0.8.0', 'Looma.Desk-0.8.0-x64.exe')), false);
});

test('update service: a checksum mismatch deletes the file and errors', async () => {
  const wrong = '0'.repeat(64);
  const { svc, dir } = service({ sums: `${wrong}  Looma Desk-0.8.0-x64.exe\n` });
  await svc.check(true);
  const status = await svc.download();
  assert.equal(status.phase, 'error');
  assert.match(status.error ?? '', /does not match/);
  assert.equal(existsSync(join(dir, 'updates', 'looma-update-0.8.0', 'Looma.Desk-0.8.0-x64.exe')), false);
});

test('update service: a missing checksum entry deletes the file and errors', async () => {
  const { svc, dir } = service({ sums: `${INSTALLER_SHA}  Looma Desk-0.8.0-x64.zip\n` });
  await svc.check(true);
  const status = await svc.download();
  assert.equal(status.phase, 'error');
  assert.match(status.error ?? '', /no entry/);
  assert.equal(existsSync(join(dir, 'updates', 'looma-update-0.8.0', 'Looma.Desk-0.8.0-x64.exe')), false);
});

test('update service: download without an installer asset is refused', async () => {
  const { svc } = service({ withInstaller: false });
  const checked = await svc.check(true);
  assert.equal(checked.phase, 'available');
  assert.equal(checked.latest?.assetName, null);
  const status = await svc.download();
  assert.equal(status.phase, 'error');
  assert.match(status.error ?? '', /no installer asset/);
});

test('update service: install is refused off Windows', async () => {
  const { svc, spawned } = service({ platform: 'linux' });
  await svc.check(true);
  await svc.download();
  const status = await svc.install();
  assert.equal(status.ok, false);
  assert.match(status.error ?? '', /only supported on Windows/);
  assert.deepEqual(spawned, []);
});

test('update service: auto-check persists beside the database', async () => {
  const { svc, dir } = service();
  assert.equal(svc.status().autoCheck, true, 'default is on');
  svc.setAutoCheck(false);
  const reopened = new UpdateService({
    currentVersion: '0.7.1',
    settingsDir: dir,
    fetchImpl: mockFetch(),
  });
  assert.equal(reopened.status().autoCheck, false);
  const memory = new UpdateService({ currentVersion: '0.7.1', settingsDir: null });
  memory.setAutoCheck(false);
  assert.equal(memory.status().autoCheck, false, ':memory: keeps it in memory only');
});

test('update channels: confirm is required and status round-trips', async () => {
  const { svc } = service();
  const host = new AppHost({ dbPath: ':memory:', updateService: svc });
  try {
    await assert.rejects(
      () => host.dispatch(IPC_CHANNELS.updateDownload, {} as never),
      /requires explicit confirmation/,
    );
    await assert.rejects(
      () => host.dispatch(IPC_CHANNELS.updateInstall, { confirm: false } as never),
      /requires explicit confirmation/,
    );
    const status = await host.dispatch(IPC_CHANNELS.updateStatus, undefined) as UpdateStatusView;
    assert.equal(status.phase, 'idle');
    const checked = await host.dispatch(
      IPC_CHANNELS.updateCheck,
      { manual: true },
    ) as UpdateStatusView;
    assert.equal(checked.phase, 'available');
    const toggled = await host.dispatch(
      IPC_CHANNELS.updateSetAutoCheck,
      { enabled: false },
    ) as UpdateStatusView;
    assert.equal(toggled.autoCheck, false);
  } finally {
    host.close();
  }
});

test('update channels: local API only, never the remote gateway', () => {
  for (const channel of [
    IPC_CHANNELS.updateStatus,
    IPC_CHANNELS.updateCheck,
    IPC_CHANNELS.updateDownload,
    IPC_CHANNELS.updateInstall,
    IPC_CHANNELS.updateSetAutoCheck,
  ]) {
    assert.equal(LOCAL_API_CHANNELS.has(channel), true, `${channel} must reach the renderer`);
    assert.equal(
      Object.prototype.hasOwnProperty.call(CHANNEL_CAPABILITY, channel),
      false,
      `${channel} must stay off the remote surface`,
    );
  }
});


test('update service: an installer tampered with after verification is refused and deleted', async () => {
  const { svc, dir, spawned } = service();
  await svc.check(true);
  await svc.download();
  const installer = join(dir, 'updates', 'looma-update-0.8.0', 'Looma.Desk-0.8.0-x64.exe');
  assert.equal(existsSync(installer), true);
  // Anything that could write between download and the install click — the
  // old sandbox grant over %TEMP% being the motivating case — must not get
  // its bytes executed as the update.
  writeFileSync(installer, 'tampered-installer-bytes');
  const status = await svc.install();
  assert.equal(status.ok, false);
  assert.equal(status.phase, 'error');
  assert.match(status.error ?? '', /changed after it was verified/);
  assert.deepEqual(spawned, [], 'the tampered installer is never spawned');
  assert.equal(existsSync(installer), false, 'the tampered file is deleted');
  const retry = await svc.install();
  assert.equal(retry.ok, false);
  assert.match(retry.error ?? '', /no verified update/);
  assert.deepEqual(spawned, []);
});

test('update service: install re-verifies and a missing installer is refused', async () => {
  const { svc, dir, spawned } = service();
  await svc.check(true);
  await svc.download();
  const first = await svc.install();
  assert.equal(first.ok, true, 'the untouched verified installer still installs');
  // Cancelling the unsigned installer's prompt leaves the service in
  // `installing`; the retry re-verifies rather than trusting the first pass.
  const second = await svc.install();
  assert.equal(second.ok, true);
  assert.equal(spawned.length, 2);
  rmSync(join(dir, 'updates', 'looma-update-0.8.0', 'Looma.Desk-0.8.0-x64.exe'));
  const missing = await svc.install();
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? '', /changed after it was verified/);
  assert.equal(spawned.length, 2, 'nothing spawns for a missing installer');
});

test('update service: an explicit download directory is honoured', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-update-'));
  const downloadDir = join(dir, 'app-data', 'updates');
  const svc = new UpdateService({
    currentVersion: '0.7.1', arch: 'x64', settingsDir: dir, downloadDir,
    platform: 'win32', retryDelayMs: 0, fetchImpl: mockFetch(),
    spawnImpl: () => ({ unref: () => undefined }),
  });
  await svc.check(true);
  const status = await svc.download();
  assert.equal(status.phase, 'ready');
  assert.equal(
    existsSync(join(downloadDir, 'looma-update-0.8.0', 'Looma.Desk-0.8.0-x64.exe')),
    true,
  );
});

test('update service: without an app data directory the download is refused, not temp', async () => {
  const svc = new UpdateService({
    currentVersion: '0.7.1', arch: 'x64', settingsDir: null,
    platform: 'win32', retryDelayMs: 0, fetchImpl: mockFetch(),
  });
  await svc.check(true);
  const status = await svc.download();
  assert.equal(status.phase, 'error');
  assert.match(status.error ?? '', /refusing to download it into the shared temp directory/);
});

test('update service: check + download work while the GitHub API is rate-limited', async () => {
  // The reported failure: manual check on 0.7.9 answered HTTP 403 rate limit
  // because discovery went through api.github.com (60/hour unauthenticated,
  // shared proxy egress). Discovery must not need the API at all.
  const dir = mkdtempSync(join(tmpdir(), 'looma-update-'));
  let apiCalls = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('api.github.com')) { apiCalls += 1; return new Response('rate limited', { status: 403 }); }
    if (url.endsWith('/releases/latest')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://github.com/Alex663028/looma-desk/releases/tag/v0.8.0' },
      });
    }
    if (url.endsWith('/releases.atom')) return new Response('<feed></feed>');
    if (init?.method === 'HEAD') {
      if (url.endsWith('.sig')) return new Response(null, { status: 404 });
      return new Response(null, { status: 302, headers: { location: ASSET_HOST } });
    }
    if (url === INSTALLER_URL) {
      return new Response(null, { status: 302, headers: { location: ASSET_HOST } });
    }
    if (url === ASSET_HOST) return new Response(INSTALLER_BYTES);
    if (url === CHECKSUMS_URL) return new Response(`${INSTALLER_SHA}  Looma Desk-0.8.0-x64.exe\n`);
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  const svc = new UpdateService({
    currentVersion: '0.7.1', arch: 'x64', settingsDir: dir,
    platform: 'win32', retryDelayMs: 0, fetchImpl,
    spawnImpl: () => ({ unref: () => undefined }),
  });
  const checked = await svc.check(true);
  assert.equal(checked.phase, 'available');
  assert.equal(checked.latest?.version, '0.8.0');
  assert.equal(checked.checksumTrust, 'unsigned');
  const status = await svc.download();
  assert.equal(status.phase, 'ready');
  assert.equal(apiCalls, 0, 'the rate-limited API was never consulted');
});
