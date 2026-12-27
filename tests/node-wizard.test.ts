// Add-node wizard: address normalisation, manifest building, probe classification.
// The probe test talks to a live looma-node server, so the wizard's test button
// is verified against the real daemon, including the wrong-token path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildNodeManifest, deriveNodeId, deriveNodeName, normalizeNodeAddress, toolGroups,
} from '../src/renderer/view-model/node-wizard.ts';
import { classifyProbeError, probeMcpEndpoint } from '../src/core/mcp/probe.ts';
import { McpError, type McpFetch } from '../src/core/mcp/client.ts';
import { parseMcpManifest } from '../src/core/mcp/manifest.ts';
import { validateConfig } from '../node/lib/config.mjs';
import { createNodeServer } from '../node/lib/server.mjs';

const TOKEN = 'wizard-test-token-long-enough-0123456789';

test('normalizeNodeAddress fills scheme, port and path for a bare host', () => {
  assert.deepEqual(normalizeNodeAddress('192.168.3.200'), {
    url: 'http://192.168.3.200:8765/mcp', host: '192.168.3.200',
  });
  assert.equal(normalizeNodeAddress('nas.local')?.url, 'http://nas.local:8765/mcp');
  assert.equal(normalizeNodeAddress('nas.local:9000')?.url, 'http://nas.local:9000/mcp');
  assert.equal(normalizeNodeAddress('http://nas.local/custom')?.url, 'http://nas.local:8765/custom');
  assert.equal(normalizeNodeAddress('https://node.example.com')?.url, 'https://node.example.com/mcp');
  assert.equal(normalizeNodeAddress('https://node.example.com:8443/mcp')?.url,
    'https://node.example.com:8443/mcp');
});

test('normalizeNodeAddress refuses credentials, other schemes and junk', () => {
  assert.equal(normalizeNodeAddress('http://user:pass@nas.local/mcp'), null);
  assert.equal(normalizeNodeAddress('ftp://nas.local'), null);
  assert.equal(normalizeNodeAddress('not a host'), null);
  assert.equal(normalizeNodeAddress(''), null);
  assert.equal(normalizeNodeAddress('   '), null);
});

test('deriveNodeId and name come from the host', () => {
  assert.equal(deriveNodeId('192.168.3.200'), 'node.192-168-3-200');
  assert.equal(deriveNodeId('NAS.local'), 'node.nas-local');
  assert.equal(deriveNodeName('nas.local'), 'looma-node@nas.local');
});

test('buildNodeManifest produces a manifest the host accepts, token in headers only', () => {
  const document = buildNodeManifest({ address: '192.168.3.200', token: ` ${TOKEN} ` });
  assert.ok(document);
  const manifest = parseMcpManifest(JSON.parse(document));
  assert.equal(manifest.transport, 'http');
  assert.equal(manifest.serverId, 'node.192-168-3-200');
  assert.equal(manifest.name, 'looma-node@192.168.3.200');
  assert.equal(manifest.url, 'http://192.168.3.200:8765/mcp');
  assert.equal(manifest.headers['authorization'], `Bearer ${TOKEN}`);
  assert.equal(manifest.timeoutMs, 8000);
  const custom = buildNodeManifest({ address: 'nas.local', token: TOKEN, id: 'home.node', name: '家里的节点' });
  assert.equal(parseMcpManifest(JSON.parse(custom!)).serverId, 'home.node');
  assert.equal(buildNodeManifest({ address: 'bad host', token: TOKEN }), null);
  assert.equal(buildNodeManifest({ address: 'nas.local', token: '  ' }), null);
});

test('toolGroups collapses tool names to their group prefix', () => {
  assert.deepEqual(toolGroups(['system.status', 'files.read', 'files.write', 'ping']),
    ['files', 'ping', 'system']);
});

test('classifyProbeError maps kinds and scrubs the token from detail', () => {
  assert.equal(classifyProbeError(new McpError('timeout', 'slow')).kind, 'timeout');
  assert.equal(classifyProbeError(new McpError('unreachable', 'refused')).kind, 'unreachable');
  assert.equal(classifyProbeError(new McpError('server', 'answered HTTP 401')).kind, 'unauthorized');
  assert.equal(classifyProbeError(new McpError('server', 'answered HTTP 500')).kind, 'server');
  assert.equal(classifyProbeError(new Error('bad manifest')).kind, 'configuration');
  const scrubbed = classifyProbeError(
    new McpError('server', `answered HTTP 401: Bearer ${TOKEN}`), [`Bearer ${TOKEN}`]);
  assert.ok(!JSON.stringify(scrubbed).includes(TOKEN));
});

test('probeMcpEndpoint classifies an unreachable endpoint via injected fetch', async () => {
  const fetchImpl: McpFetch = async () => { throw new Error('connect ECONNREFUSED'); };
  const document = buildNodeManifest({ address: '192.168.3.200', token: TOKEN })!;
  const result = await probeMcpEndpoint(JSON.parse(document), { fetch: fetchImpl });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.kind, 'unreachable');
});

test('probeMcpEndpoint against a live looma-node: ok, then wrong token is unauthorized', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-wizard-'));
  const config = validateConfig({
    listen: { host: '127.0.0.1', port: 0 },
    token: TOKEN,
    dataDir: join(dir, 'data'),
    tools: { system: true },
  }, dir);
  const node = createNodeServer(config);
  const address = await node.listen();
  try {
    const good = buildNodeManifest({ address: `127.0.0.1:${address.port}`, token: TOKEN })!;
    const ok = await probeMcpEndpoint(JSON.parse(good));
    assert.deepEqual(ok, { ok: true, toolCount: 1, groups: ['system'] });

    const bad = buildNodeManifest({
      address: `127.0.0.1:${address.port}`, token: 'wrong-token-that-is-long-enough-0000',
    })!;
    const denied = await probeMcpEndpoint(JSON.parse(bad));
    assert.equal(denied.ok, false);
    if (!denied.ok) {
      assert.equal(denied.kind, 'unauthorized');
      assert.ok(!denied.detail.includes('wrong-token'));
    }
  } finally {
    await node.close();
  }
});
