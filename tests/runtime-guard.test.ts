// The storage layer's only hard runtime dependency is `node:sqlite`. When it is
// absent the program cannot start at all, so the check has to (a) be correct and
// (b) say something a person can act on instead of leaking a linker trace.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectSqlite, assertSqlite, SQLITE_MIN_NODE, type RuntimeReport } from '../src/host/runtime-guard.ts';

const noSqlite = () => false;
const withSqlite = () => true;

test('runtime: a runtime that has node:sqlite reports ok and names the runtime', () => {
  const report = inspectSqlite({ node: '24.18.0' }, withSqlite);
  assert.equal(report.ok, true);
  assert.equal(report.node, '24.18.0');
  assert.equal(report.electron, null);
  assert.match(report.message, /node:sqlite available/);
  assert.match(report.message, /Node 24\.18\.0/);
});

test('runtime: inside Electron, the message names both versions', () => {
  const report = inspectSqlite({ node: '24.22.3', electron: '45.4.1' }, withSqlite);
  assert.equal(report.ok, true);
  assert.equal(report.electron, '45.4.1');
  assert.match(report.message, /Electron 45\.4\.1 \(Node 24\.22\.3\)/);
});

test('runtime: a probe that throws counts as missing, not as a crash', () => {
  const report = inspectSqlite({ node: '22.4.0' }, () => {
    throw new Error('ERR_UNKNOWN_BUILTIN_MODULE');
  });
  assert.equal(report.ok, false);
  assert.match(report.message, /missing/);
});

test('runtime: the failure says which Node is enough, and points at the packaged build', () => {
  const report = inspectSqlite({ node: '20.11.0' }, noSqlite);
  assert.equal(report.ok, false);
  assert.match(report.message, new RegExp(SQLITE_MIN_NODE.replace(/\./g, '\\.')));
  assert.match(report.message, /no native addon/);
  assert.match(report.message, /packaged desktop build/);
});

test('runtime: an unknown runtime version does not produce "Node undefined"', () => {
  const report = inspectSqlite({}, noSqlite);
  assert.equal(report.ok, false);
  assert.match(report.message, /Node unknown/);
});

test('runtime: assert is silent when the capability is present', () => {
  const written: string[] = [];
  let exited = false;
  assertSqlite(inspectSqlite({ node: '24.0.0' }, withSqlite), () => { exited = true; }, (l) => written.push(l));
  assert.equal(exited, false);
  assert.deepEqual(written, []);
});

test('runtime: assert prints once and exits 78 (EX_CONFIG) when it is missing', () => {
  const written: string[] = [];
  const codes: number[] = [];
  const report: RuntimeReport = inspectSqlite({ node: '20.11.0' }, noSqlite);
  assertSqlite(report, (code) => codes.push(code), (line) => written.push(line));
  assert.deepEqual(codes, [78]);
  assert.equal(written.length, 1);
  assert.equal(written[0], report.message);
});
