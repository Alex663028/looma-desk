// Unified error classification and HTTP envelope.
//
// The catalog is the single contract both HTTP surfaces and clients can rely on;
// the classifier decides what may cross the network and what stays in the log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ERROR_CATALOG,
  ERROR_CODES,
  classifyError,
  errorBody,
  errorCodeForStatus,
  isKnownRequestError,
} from '../src/host/error-format.ts';
import { PersistenceError } from '../src/host/persistence-error.ts';
import { HostError } from '../src/host/host-error.ts';
import { BodyTooLargeError } from '../src/host/http-util.ts';
import { TriggerError } from '../src/core/triggers/trigger-store.ts';

class DisplayableError extends Error {
  readonly safeToDisplay = true;
}

test('error catalog: every code has a complete, consistent spec', () => {
  const codes = Object.values(ERROR_CODES);
  assert.equal(new Set(codes).size, codes.length, 'codes must be unique');
  for (const code of codes) {
    const spec = ERROR_CATALOG[code];
    assert.ok(spec, `missing catalog entry for ${code}`);
    assert.ok(Number.isInteger(spec.status) && spec.status >= 400, `${code} has an error status`);
    assert.equal(
      spec.security,
      spec.category === 'authentication' || spec.category === 'authorization' || spec.category === 'rate-limit',
      `${code}: security tracks the auth/rate-limit categories`,
    );
  }
  assert.equal(ERROR_CATALOG[ERROR_CODES.CAPABILITY_NOT_GRANTED].status, 403);
  assert.equal(ERROR_CATALOG[ERROR_CODES.PAIRING_REJECTED].status, 403);
  assert.equal(ERROR_CATALOG[ERROR_CODES.RATE_LIMITED].retryable, true);
  assert.equal(ERROR_CATALOG[ERROR_CODES.RATE_LIMITED].security, true);
  assert.equal(ERROR_CATALOG[ERROR_CODES.BAD_REQUEST].userActionable, true);
  assert.equal(ERROR_CATALOG[ERROR_CODES.BAD_REQUEST].security, false);
  assert.equal(ERROR_CATALOG[ERROR_CODES.UPSTREAM_FAILED].category, 'upstream');
  assert.equal(ERROR_CATALOG[ERROR_CODES.UPSTREAM_FAILED].retryable, true);
  assert.equal(ERROR_CATALOG[ERROR_CODES.INTERNAL_ERROR].category, 'internal');
  assert.equal(ERROR_CATALOG[ERROR_CODES.INTERNAL_ERROR].userActionable, false);
});

test('error body: code and message win over caller-supplied extra fields', () => {
  const body = errorBody(ERROR_CODES.NOT_FOUND, 'missing', {
    detail: 'no such row',
    retryAfterMs: 10,
    error: 'spoofed',
    code: 'spoofed',
  });
  assert.deepEqual(body, {
    detail: 'no such row',
    retryAfterMs: 10,
    error: 'missing',
    code: 'not-found',
  });
});

test('error status: known statuses map to a code and unknown ones fall back to internal', () => {
  assert.equal(errorCodeForStatus(400), ERROR_CODES.BAD_REQUEST);
  assert.equal(errorCodeForStatus(401), ERROR_CODES.UNAUTHORIZED);
  assert.equal(errorCodeForStatus(403), ERROR_CODES.FORBIDDEN);
  assert.equal(errorCodeForStatus(404), ERROR_CODES.NOT_FOUND);
  assert.equal(errorCodeForStatus(405), ERROR_CODES.METHOD_NOT_ALLOWED);
  assert.equal(errorCodeForStatus(413), ERROR_CODES.PAYLOAD_TOO_LARGE);
  assert.equal(errorCodeForStatus(429), ERROR_CODES.RATE_LIMITED);
  assert.equal(errorCodeForStatus(502), ERROR_CODES.UPSTREAM_FAILED);
  assert.equal(errorCodeForStatus(503), ERROR_CODES.SERVICE_UNAVAILABLE);
  assert.equal(errorCodeForStatus(507), ERROR_CODES.PERSISTENCE_FAILED);
  assert.equal(errorCodeForStatus(418), ERROR_CODES.INTERNAL_ERROR);
});

test('classification: oversized bodies keep their 413 and fixed text', () => {
  const classified = classifyError(new BodyTooLargeError(1024));
  assert.equal(classified.code, ERROR_CODES.PAYLOAD_TOO_LARGE);
  assert.equal(classified.status, 413);
  assert.equal(classified.message, 'request body too large');
  assert.equal(classified.withheld, false);
  assert.match(classified.logDetail, /1024/);
});

test('classification: persistence failures keep the safe message and log the SQL detail', () => {
  const error = new PersistenceError('agent.create', 'SQLITE_FULL: database or disk is full at C:\\secret\\state.sqlite');
  const classified = classifyError(error);
  assert.equal(classified.code, ERROR_CODES.PERSISTENCE_FAILED);
  assert.equal(classified.status, 507);
  assert.match(classified.message, /could not be saved to disk/);
  assert.doesNotMatch(classified.message, /SQLITE|secret|state\.sqlite/);
  assert.equal(classified.withheld, false);
  assert.equal(classified.logDetail, `agent.create: ${error.detail}`);
});

test('classification: displayable errors are bounded and shown with 400 bad-request', () => {
  const exact = classifyError(new DisplayableError('Invalid skill document: bad frontmatter'));
  assert.equal(exact.code, ERROR_CODES.BAD_REQUEST);
  assert.equal(exact.status, 400);
  assert.equal(exact.message, 'Invalid skill document: bad frontmatter');
  assert.equal(exact.withheld, false);

  const long = classifyError(new DisplayableError('x'.repeat(500)));
  assert.equal(long.message.length, 400);
  assert.ok(long.message.endsWith('…'), 'long messages are truncated with an ellipsis');
  assert.equal(long.withheld, false);
});

test('classification: surface caller errors are bounded; empty messages use the generic text', () => {
  const long = classifyError(new Error('y'.repeat(500)), {
    isCallerError: (error) => error instanceof Error && error.message !== 'blank',
  });
  assert.equal(long.code, ERROR_CODES.BAD_REQUEST);
  assert.equal(long.status, 400);
  assert.equal(long.message.length, 400);
  assert.equal(long.withheld, false);
  assert.equal(long.logDetail, 'y'.repeat(500));

  const blank = classifyError(new Error('   '), {
    isCallerError: (error) => error instanceof Error,
    genericMessage: 'custom generic',
  });
  assert.equal(blank.message, 'custom generic');
});

test('classification: expected request rejections stay generic, never their own message', () => {
  const secret = 'SELECT secret FROM tokens WHERE path=.ts:12';
  const domain = classifyError(new TriggerError(secret));
  assert.equal(domain.code, ERROR_CODES.BAD_REQUEST);
  assert.equal(domain.status, 400);
  assert.equal(domain.message, 'request failed');
  assert.equal(domain.withheld, true);
  assert.equal(domain.logDetail, secret);

  const surface = classifyError(new Error('unknown task with internal id'), {
    isRequestError: (error) => error instanceof Error,
  });
  assert.equal(surface.code, ERROR_CODES.BAD_REQUEST);
  assert.equal(surface.status, 400);
  assert.equal(surface.message, 'request failed');
  assert.equal(surface.withheld, true);
  assert.match(surface.logDetail, /internal id/);
});

test('classification: HostError is a known request error without per-surface options', () => {
  const secret = 'Unknown agent id=agent-internal-7';
  assert.equal(isKnownRequestError(new HostError(secret)), true);
  const classified = classifyError(new HostError(secret));
  assert.equal(classified.code, ERROR_CODES.BAD_REQUEST);
  assert.equal(classified.status, 400);
  assert.equal(classified.message, 'request failed');
  assert.equal(classified.withheld, true);
  assert.equal(classified.logDetail, secret);
  assert.doesNotMatch(classified.message, /agent-internal-7/);
});

test('classification: unrecognized failures are internal 500 and their detail only goes to logs', () => {
  const secret = 'SQLITE_CORRUPT at C:\\secret\\state.sqlite';
  const classified = classifyError(new TypeError(secret));
  assert.equal(classified.code, ERROR_CODES.INTERNAL_ERROR);
  assert.equal(classified.status, 500);
  assert.equal(classified.message, 'request failed');
  assert.equal(classified.withheld, true);
  assert.equal(classified.logDetail, secret);
  assert.doesNotMatch(classified.message, /SQLITE|secret|state\.sqlite/);
});
