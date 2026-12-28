import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WINDOWS_STATUS_BREAKPOINT,
  SANDBOX_STARTUP_WINDOW_MS,
  SANDBOX_MARKER_TTL_MS,
  decideSandboxRelaunch,
  formatSandboxMarker,
  mergeStartupNotices,
  resolveSandboxPolicy as resolveSandboxPolicyForPlatform,
  resolveStartupSandbox as resolveStartupSandboxForPlatform,
  retrySandboxAfterFailedStamp,
  sandboxMarkerIsFresh,
  sandboxMarkerReason,
  sandboxMarkerRecordedAt,
  shouldRetryWithoutSandbox,
  writeSandboxMarkerFile,
  type SandboxFallbackInput,
  type SandboxPolicyInput,
  type StartupSandboxInput,
} from '../src/shell/sandbox-policy.ts';

// The host platform must not leak into these tests: the policy default differs
// on Windows (no-sandbox) from Linux/macOS (sandbox on), so a bare
// resolveSandboxPolicy({}) asserts opposite things on a Windows CI runner and
// a Linux dev machine. Default every call to Linux here; Windows behaviour is
// covered by the cases that pass platform: 'win32' explicitly.
function resolveSandboxPolicy(input: SandboxPolicyInput) {
  return resolveSandboxPolicyForPlatform({ platform: 'linux', ...input });
}

function resolveStartupSandbox(input: StartupSandboxInput) {
  return resolveStartupSandboxForPlatform({ platform: 'linux', ...input });
}

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-sandbox-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// A fixed instant. Marker tests must not depend on the wall clock: with a TTL in
// play, a hard-coded date silently starts failing once real time passes it.
const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const clock = () => NOW;

test('sandbox policy: enabled by default', () => {
  const policy = resolveSandboxPolicy({});
  assert.equal(policy.enabled, true);
  assert.equal(policy.source, 'default');
  assert.equal(policy.notice, null);
});

test('sandbox policy: Windows defaults to no-sandbox, force-on still wins', () => {
  const win = resolveSandboxPolicy({ platform: 'win32' });
  assert.equal(win.enabled, false);
  assert.equal(win.source, 'platform-default');
  assert.match(win.notice ?? '', /LOOMA_RENDERER_SANDBOX=1/);
  assert.equal(resolveSandboxPolicy({ platform: 'win32', rendererSandbox: '1' }).enabled, true);
  assert.equal(resolveSandboxPolicy({ platform: 'win32', legacySandbox: '1' }).enabled, true);
  assert.equal(resolveSandboxPolicy({ platform: 'linux' }).enabled, true);
  assert.equal(resolveSandboxPolicy({ platform: 'darwin' }).enabled, true);
});

test('sandbox policy: explicit opt-out is the only environment mechanism', () => {
  const policy = resolveSandboxPolicy({ rendererSandbox: '0', legacySandbox: '1' });
  assert.equal(policy.enabled, false);
  assert.equal(policy.source, 'forced-off');
  assert.match(policy.notice ?? '', /LOOMA_RENDERER_SANDBOX=0/);
});

test('sandbox policy: current and legacy force-on variables override the marker', () => {
  const marker = formatSandboxMarker('crashed (exit -2147483645) at startup', '2026-12-01T00:00:00.000Z');
  for (const input of [
    { rendererSandbox: '1', legacySandbox: '0', markerText: marker },
    { rendererSandbox: undefined, legacySandbox: '1', markerText: marker },
  ]) {
    const policy = resolveSandboxPolicy(input);
    assert.equal(policy.enabled, true);
    assert.equal(policy.notice, null);
  }
});

test('sandbox policy: unknown environment values do not disable the sandbox', () => {
  const policy = resolveSandboxPolicy({ rendererSandbox: 'false', legacySandbox: '0' });
  assert.equal(policy.enabled, true);
  assert.equal(policy.source, 'default');
});

test('sandbox policy: a recorded startup failure disables later launches with a notice', () => {
  const marker = formatSandboxMarker('crashed (exit -2147483645) at startup', '2026-12-01T00:00:00.000Z');
  const policy = resolveSandboxPolicy({ markerText: marker, clock });
  assert.equal(policy.enabled, false);
  assert.equal(policy.source, 'marker');
  assert.equal(policy.reason, 'crashed (exit -2147483645) at startup');
  assert.match(policy.notice ?? '', /sandbox was disabled/i);
  assert.match(policy.notice ?? '', /renderer-sandbox-unavailable/);
  assert.match(policy.notice ?? '', /LOOMA_RENDERER_SANDBOX=1/);
});

test('sandbox policy: a marker older than the TTL is retried, not inherited forever', () => {
  const recorded = new Date(NOW - SANDBOX_MARKER_TTL_MS - 1000).toISOString();
  const marker = formatSandboxMarker('crashed at startup', recorded);

  // The downgrade expires: the next launch tries the sandbox again.
  const retried = resolveSandboxPolicy({ markerText: marker, clock });
  assert.equal(retried.enabled, true, 'an expired marker must not disable the sandbox');
  assert.equal(retried.source, 'default');
  assert.match(retried.notice ?? '', /expired/i);

  // One millisecond inside the window it still applies.
  const fresh = new Date(NOW - SANDBOX_MARKER_TTL_MS + 1000).toISOString();
  const held = resolveSandboxPolicy({ markerText: formatSandboxMarker('crash', fresh), clock });
  assert.equal(held.enabled, false, 'a recent marker still applies');
  assert.equal(held.source, 'marker');
});

test('sandbox policy: a marker without a readable date is trusted once, then expires', () => {
  // An older build wrote no `Recorded:` line. It gets exactly one benefit of the
  // doubt — enough that upgrading does not immediately re-break a working machine.
  const undated = formatSandboxMarker('old failure', '').replace(/^Recorded:.*$/m, '');
  assert.equal(sandboxMarkerRecordedAt(undated), null);
  assert.equal(sandboxMarkerIsFresh(undated, NOW), true);
  const policy = resolveSandboxPolicy({ markerText: undated, clock });
  assert.equal(policy.enabled, false);
  // "Once" only holds if the caller dates the file: nothing else writes a marker while
  // the sandbox is already off, so without this flag the honouring would repeat on
  // every launch and the TTL would never apply to legacy markers.
  assert.equal(policy.stampMarker, true, 'an undated marker must be dated on adoption');
  assert.equal(resolveSandboxPolicy({ markerText: formatSandboxMarker('x', new Date(NOW).toISOString()), clock }).stampMarker, false);

  // A corrupt timestamp is not evidence strong enough to downgrade forever.
  const corrupt = 'Looma Desk renderer sandbox unavailable\nReason: x\nRecorded: not-a-date\n';
  assert.equal(sandboxMarkerRecordedAt(corrupt), null);

  // A timestamp far in the future must not be trusted indefinitely either.
  const future = new Date(NOW + SANDBOX_MARKER_TTL_MS * 2).toISOString();
  assert.equal(sandboxMarkerIsFresh(formatSandboxMarker('x', future), NOW), false);
});

test('sandbox policy: dating an undated marker makes the next launch subject to the TTL', () => {
  // The upgrade path: an undated marker is honoured once, the app rewrites it with a
  // date, and the launch after that is bounded. Without the rewrite this is a
  // permanent downgrade that merely looks like it has an expiry.
  const { dir, cleanup } = tempDir();
  const path = join(dir, 'renderer-sandbox-unavailable');
  writeFileSync(path, formatSandboxMarker('old failure', '').replace(/^Recorded:.*$/m, ''), 'utf8');

  const first = resolveSandboxPolicy({ markerText: readFileSync(path, 'utf8'), clock });
  assert.equal(first.enabled, false);
  assert.equal(first.stampMarker, true);

  writeSandboxMarkerFile(path, first.reason ?? 'x', new Date(NOW).toISOString());
  const stamped = readFileSync(path, 'utf8');
  assert.equal(sandboxMarkerRecordedAt(stamped), NOW, 'the marker now carries the launch time');
  assert.equal(resolveSandboxPolicy({ markerText: stamped, clock }).stampMarker, false, 'no second stamp');

  // And a week later it stops applying, which is the whole point.
  const later = NOW + SANDBOX_MARKER_TTL_MS + 1000;
  assert.equal(resolveSandboxPolicy({ markerText: stamped, clock: () => later }).enabled, true);
  cleanup();
});

test('sandbox policy: a marker write is all-or-nothing at the moment of replacement', () => {
  // The dangerous instant is the one just before the new contents take over: a
  // truncate-then-write implementation has already destroyed the old file there, while
  // a temp-file-plus-rename one has not touched it. The hook stands exactly at that
  // instant, so this assertion fails for a non-atomic implementation — checking only the
  // end state would pass for both, which is what this test used to do.
  const { dir, cleanup } = tempDir();
  const path = join(dir, 'renderer-sandbox-unavailable');
  const original = formatSandboxMarker('original', '2026-01-01T00:00:00.000Z');
  writeFileSync(path, original, 'utf8');

  let atReplacementInstant: string | null = null;
  writeSandboxMarkerFile(path, 'replacement', '2026-02-01T00:00:00.000Z', {
    beforeRename: () => { atReplacementInstant = readFileSync(path, 'utf8'); },
  });
  assert.equal(atReplacementInstant, original, 'the old marker is still whole just before the swap');
  assert.match(readFileSync(path, 'utf8'), /Reason: replacement/);
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], 'no temp file is left behind');
  cleanup();
});

test('sandbox policy: a failed marker write leaves the old marker and no residue', () => {
  const { dir, cleanup } = tempDir();
  const path = join(dir, 'renderer-sandbox-unavailable');
  writeFileSync(path, formatSandboxMarker('original', '2026-01-01T00:00:00.000Z'), 'utf8');

  // A failure after the temp file is complete but before it replaces the real one is
  // the failure that matters: a writer that renamed first and cleaned up second would
  // lose the original. The old file must survive intact and the temp file must go.
  assert.throws(() => writeSandboxMarkerFile(path, 'doomed', '2026-02-01T00:00:00.000Z', {
    beforeRename: () => { throw new Error('injected failure before rename'); },
  }));
  const text = readFileSync(path, 'utf8');
  assert.match(text, /Reason: original/, 'the existing marker is untouched');
  assert.equal(sandboxMarkerReason(text), 'original');
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], 'the temp file is removed on failure');

  // A directory in the target position is the real-world rename failure; the marker
  // elsewhere and the directory itself must both survive.
  const blocked = join(dir, 'blocked');
  mkdirSync(blocked);
  assert.throws(() => writeSandboxMarkerFile(blocked, 'x', '2026-02-01T00:00:00.000Z'));
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], 'no temp file after a failed rename');
  assert.match(readFileSync(path, 'utf8'), /Reason: original/, 'the unrelated marker is untouched');
  cleanup();
});

test('sandbox policy: a crash between writing and renaming cannot produce an undated marker', () => {
  // The original bug: a half-written file has the header but no `Recorded:` line, reads
  // as legacy-undated, and is honoured — so the TTL silently never applies. That state
  // is unreachable while the real file is only replaced by a finished temp file; this
  // test pins the property by inspecting what exists at the swap instant.
  const { dir, cleanup } = tempDir();
  const path = join(dir, 'renderer-sandbox-unavailable');
  const recorded = '2026-02-01T00:00:00.000Z';

  const atSwap: { real: string | null; tmp: string | null } = { real: null, tmp: null };
  writeSandboxMarkerFile(path, 'a failure', recorded, {
    beforeRename: () => {
      const tmpName = readdirSync(dir).find((n) => n.endsWith('.tmp')) ?? null;
      atSwap.real = existsSync(path) ? readFileSync(path, 'utf8') : null;
      atSwap.tmp = tmpName ? readFileSync(join(dir, tmpName), 'utf8') : null;
    },
  });

  assert.equal(atSwap.real, null, 'the real file does not exist half-written; it appears complete');
  assert.ok(atSwap.tmp, 'the pending contents live in the temp file');
  assert.equal(sandboxMarkerRecordedAt(atSwap.tmp), Date.parse(recorded), 'and they are complete and dated');
  assert.equal(sandboxMarkerRecordedAt(readFileSync(path, 'utf8')), Date.parse(recorded));
  cleanup();
});

test('sandbox policy: an undated marker that cannot be dated is not honoured again', () => {
  // The upgrade path has one failure mode left: the marker is undated and the write that
  // would date it fails (read-only data folder). Trusting the marker then repeats the
  // favour on every launch — an unbounded downgrade reached through the maintenance door
  // rather than the original one. The fallback must be "try the sandbox", and it must be
  // reachable from a pure function so a test can hold it.
  const fallback = retrySandboxAfterFailedStamp();
  assert.equal(fallback.enabled, true, 'an undateable marker must not keep the sandbox off');
  assert.equal(fallback.source, 'default');
  assert.equal(fallback.reason, null);
  assert.equal(fallback.stampMarker, false, 'there is no second attempt to make');
  assert.match(fallback.notice ?? '', /could not be dated/);
  assert.match(fallback.notice ?? '', /tried again/);

  // And it is a real fallback for the case above, not a hypothetical: the policy that
  // needs it is exactly the "honoured but undated" one.
  const undated = formatSandboxMarker('old failure', '').replace(/^Recorded:.*$/m, '');
  const honoured = resolveSandboxPolicy({ markerText: undated, clock });
  assert.equal(honoured.enabled, false);
  assert.equal(honoured.stampMarker, true, 'this is the state whose stamp can fail');
});

test('startup sandbox: the switch is appended only after the fallback is decided', () => {
  // The wiring this replaces lived in main.ts, where nothing could test it: an
  // implementation that applied the downgrade policy first and turned it back on after
  // the stamp failed passed the whole suite while leaving `--no-sandbox` on the command
  // line. The order is now a value a test can hold.
  const undated = formatSandboxMarker('old failure', '').replace(/^Recorded:.*$/m, '');
  const called: string[] = [];

  const undateable = resolveStartupSandbox({
    envPolicy: resolveSandboxPolicy({}),
    markerText: undated,
    stamp: (reason) => { called.push(reason); return false; },
    clock,
  });
  assert.deepEqual(called, ['old failure'], 'the stamp is attempted before anything is applied');
  assert.equal(undateable.policy.enabled, true, 'an undateable marker must not keep the sandbox off');
  assert.equal(undateable.policy.source, 'default');
  assert.equal(undateable.appendNoSandbox, false, 'the switch is never appended for a policy that ends up enabled');
  assert.equal(undateable.stampFailed, true);

  // The same marker, datable: honoured, dated, and the switch is appended.
  const datable = resolveStartupSandbox({
    envPolicy: resolveSandboxPolicy({}),
    markerText: undated,
    stamp: () => true,
    clock,
  });
  assert.equal(datable.policy.enabled, false);
  assert.equal(datable.policy.source, 'marker');
  assert.equal(datable.appendNoSandbox, true);
  assert.equal(datable.stampFailed, false);

  // A freshly dated marker needs no stamp at all.
  let stamped = 0;
  const dated = resolveStartupSandbox({
    envPolicy: resolveSandboxPolicy({}),
    markerText: formatSandboxMarker('recent failure', new Date(NOW).toISOString()),
    stamp: () => { stamped += 1; return true; },
    clock,
  });
  assert.equal(stamped, 0, 'a dated marker is never rewritten');
  assert.equal(dated.appendNoSandbox, true);
});

test('startup sandbox: an explicit environment choice is final and never reads the marker', () => {
  const undated = formatSandboxMarker('old failure', '').replace(/^Recorded:.*$/m, '');
  for (const [vars, enabled, appends] of [
    [{ rendererSandbox: '0' }, false, true],
    [{ rendererSandbox: '1' }, true, false],
    [{ legacySandbox: '1' }, true, false],
  ] as const) {
    let reads = 0;
    const decision = resolveStartupSandbox({
      envPolicy: resolveSandboxPolicy(vars),
      // A marker that would disable the sandbox must be irrelevant here.
      markerText: undated,
      stamp: () => { reads += 1; return true; },
      clock,
    });
    assert.equal(decision.policy.enabled, enabled, JSON.stringify(vars));
    assert.equal(decision.appendNoSandbox, appends, JSON.stringify(vars));
    assert.equal(reads, 0, 'an explicit choice is not second-guessed by the marker');
  }
});

test('startup sandbox: an ordinary launch appends nothing and needs no stamp', () => {
  const decision = resolveStartupSandbox({
    envPolicy: resolveSandboxPolicy({}),
    markerText: null,
    stamp: () => { throw new Error('must not stamp without a marker'); },
    clock,
  });
  assert.equal(decision.policy.enabled, true);
  assert.equal(decision.appendNoSandbox, false);
  assert.equal(decision.stampFailed, false);
});

test('sandbox relaunch: a failure that could not be recorded is never relaunched', () => {
  // Without the marker on disk the next launch re-enables the sandbox and reproduces the
  // same crash, so "relaunch anyway" is a silent infinite restart loop: no window ever
  // appears and nothing in the log explains it. Recording is the reward's precondition.
  assert.deepEqual(decideSandboxRelaunch({ eligible: true, recorded: true }), {
    relaunch: true, refusedBecause: null,
  });

  const refused = decideSandboxRelaunch({ eligible: true, recorded: false });
  assert.equal(refused.relaunch, false);
  assert.match(refused.refusedBecause ?? '', /could not be recorded/);
  assert.match(refused.refusedBecause ?? '', /loop/);

  // Not eligible is not a refusal: it just falls through to the diagnostic path.
  assert.deepEqual(decideSandboxRelaunch({ eligible: false, recorded: true }), {
    relaunch: false, refusedBecause: null,
  });
  assert.deepEqual(decideSandboxRelaunch({ eligible: false, recorded: false }), {
    relaunch: false, refusedBecause: null,
  });
});

test('sandbox policy: a read-only marker file is still replaceable', () => {
  // Windows refuses to rename over a read-only file with EPERM, and a marker copied from
  // read-only media carries that attribute. The directory stays writable, so the startup
  // writability probe passes and the failure appears only at the marker — which used to
  // make "record the failure" impossible and the relaunch loop unavoidable.
  const { dir, cleanup } = tempDir();
  const path = join(dir, 'renderer-sandbox-unavailable');
  writeFileSync(path, formatSandboxMarker('original', '2026-01-01T00:00:00.000Z'), 'utf8');
  chmodSync(path, 0o444);

  writeSandboxMarkerFile(path, 'replacement', '2026-02-01T00:00:00.000Z');
  assert.match(readFileSync(path, 'utf8'), /Reason: replacement/, 'the read-only marker was replaced');
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], 'no temp file is left behind');
  cleanup();
});

test('sandbox policy: legacy and malformed marker files are handled deliberately', () => {
  assert.equal(
    sandboxMarkerReason('The renderer sandbox could not start on this machine, so it has been disabled.\nReason: old failure\n'),
    'old failure',
  );
  assert.equal(sandboxMarkerReason('unrelated file'), null);
  assert.equal(sandboxMarkerReason(null), null);
  assert.equal(resolveSandboxPolicy({ markerText: 'unrelated file', clock }).enabled, true);
});

function fallback(overrides: Partial<SandboxFallbackInput> = {}): SandboxFallbackInput {
  return {
    policy: resolveSandboxPolicy({}),
    reason: 'crashed',
    exitCode: WINDOWS_STATUS_BREAKPOINT,
    elapsedMs: 1000,
    rendered: false,
    platform: 'win32',
    ...overrides,
  };
}

test('sandbox fallback: retries the observed Windows sandbox startup signature once', () => {
  assert.equal(shouldRetryWithoutSandbox(fallback()), true);
  assert.equal(shouldRetryWithoutSandbox(fallback({ attempted: true })), false);
});

test('sandbox fallback: ordinary crashes, launch failures and clean exits are not sandbox evidence', () => {
  for (const overrides of [
    { reason: 'crashed', exitCode: 1 },
    { reason: 'launch-failed', exitCode: 0 },
    { reason: 'clean-exit', exitCode: 0 },
    { reason: 'killed', exitCode: WINDOWS_STATUS_BREAKPOINT },
    { reason: 'oom', exitCode: WINDOWS_STATUS_BREAKPOINT },
    { reason: 'crashed', exitCode: WINDOWS_STATUS_BREAKPOINT, platform: 'linux' },
  ]) {
    assert.equal(shouldRetryWithoutSandbox(fallback(overrides)), false, JSON.stringify(overrides));
  }
});

test('sandbox fallback: only pre-paint failures inside the startup window are eligible', () => {
  assert.equal(shouldRetryWithoutSandbox(fallback({ rendered: true })), false);
  assert.equal(shouldRetryWithoutSandbox(fallback({ elapsedMs: SANDBOX_STARTUP_WINDOW_MS })), false);
  assert.equal(shouldRetryWithoutSandbox(fallback({ elapsedMs: -1 })), false);
});

test('sandbox fallback: explicit policies and recorded failures are never second-guessed', () => {
  assert.equal(shouldRetryWithoutSandbox(fallback({ policy: resolveSandboxPolicy({ rendererSandbox: '0' }) })), false);
  assert.equal(shouldRetryWithoutSandbox(fallback({ policy: resolveSandboxPolicy({ rendererSandbox: '1' }) })), false);
});

test('boot marker: stale startup diagnostics do not alter sandbox policy', () => {
  // main.ts uses the boot marker only for diagnostics. There is deliberately no
  // policy input or relaunch predicate for it, so a stale file cannot opt out.
  const policy = resolveSandboxPolicy({ markerText: '2026-12-01T00:00:00.000Z' });
  assert.equal(policy.enabled, true);
  assert.equal(policy.source, 'default');
});

test('startup notices: independent warnings are preserved without duplicates', () => {
  const sandbox = resolveSandboxPolicy({ rendererSandbox: '0' }).notice;
  const dataFolder = 'The normal data folder was not writable, so Looma Desk is using D:/data';
  assert.equal(mergeStartupNotices(null, null), null);
  assert.equal(mergeStartupNotices(null, ''), null);
  assert.equal(mergeStartupNotices(dataFolder, sandbox), `${dataFolder}\n\n${sandbox}`);
  assert.equal(mergeStartupNotices(dataFolder, ` ${dataFolder} `, sandbox), `${dataFolder}\n\n${sandbox}`);
});
