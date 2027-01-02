// Built-in agent tools: every bound agent can actually work out of the box —
// search and fetch the web, read/write files in its workspace, and run shell
// commands there — without first installing and granting an MCP server.
//
// Default grant is deliberately split: read-only tools (web_search, web_fetch,
// file_list, file_read) are advertised to every agent unless its denied list
// names them (`builtin/<name>`, the bare name, or `builtin/*`). Mutating tools
// (file_write, shell_exec) are also advertised, but every call waits for the
// person's approval through the same queue destructive MCP calls use; no
// approval channel means refusal. MCP tools keep their stricter default-deny.
//
// Files are confined to the agent workspace (its latest worktree, or a
// per-agent folder under the app data directory): paths escaping the root —
// including through symlinks and hard links — are refused. Shell is NOT
// confined: an approved command runs with the person's full user privileges
// (cwd is the workspace, nothing more), which the tool description and the
// approval prompt state plainly. web_fetch refuses non-http(s) URLs and
// private/loopback hosts and pins the connection to a DNS answer it checked,
// so a prompt injection cannot turn it into an SSRF probe of the LAN or the
// host's own local API.
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { lstat, mkdir, open, readdir, realpath, stat } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isIP } from 'node:net';
import type { ChatToolCall, ChatToolDefinition } from '../core/models/types.ts';
import { childEnvironment } from '../core/child-env.ts';
import { killProcessTree, processGroupSpawnOptions } from '../core/process-tree.ts';
import { HostError } from './host-error.ts';

export const BUILTIN_SERVER_ID = 'builtin';

export interface BuiltinToolContext {
  fetchImpl: typeof fetch;
  /** Absolute workspace root for this agent; created on first use. */
  workspaceFor: (agentId: string) => string;
  denied: readonly string[];
  /** DNS resolver for SSRF checks; injectable for tests. Defaults to dns.lookup(all). */
  resolveHost?: (hostname: string) => Promise<string[]>;
  auditToolCall?: (input: {
    actor: string; serverId: string; tool: string;
    outcome: 'ok' | 'error' | 'denied' | 'cancelled' | 'approval-denied';
    durationMs: number; args: unknown;
  }) => void;
  approveToolCall?: (input: {
    agentId: string; serverId: string; tool: string; args: unknown;
    destructive: boolean; openWorld: boolean;
  }, signal?: AbortSignal) => Promise<boolean>;
}

interface BuiltinTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  mutating: boolean;
}

export const BUILTIN_TOOLS: BuiltinTool[] = [
  {
    name: 'web_search',
    description: 'Search the web. Returns result titles, URLs and snippets. Use before answering questions that need current information.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    mutating: false,
  },
  {
    name: 'web_fetch',
    description: 'Fetch a public http(s) URL and return its readable text (HTML stripped).',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    mutating: false,
  },
  {
    name: 'file_list',
    description: 'List files in your workspace (relative path, default ".").',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
    mutating: false,
  },
  {
    name: 'file_read',
    description: 'Read a text file from your workspace by relative path.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    mutating: false,
  },
  {
    name: 'file_write',
    description: 'Write a text file in your workspace by relative path, creating folders. Requires the person\'s approval.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
    mutating: true,
  },
  {
    name: 'shell_exec',
    description: 'Run a shell command with the user\'s full privileges (NOT sandboxed; cwd is your workspace '
      + 'but the command can read/write anywhere the user can and use the network). '
      + 'Returns stdout/stderr and the exit code. Requires the person\'s approval for every command. Timeout 60s.',
    inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    mutating: true,
  },
];

const BY_NAME = new Map(BUILTIN_TOOLS.map((t) => [t.name, t]));

export function isBuiltinTool(name: string): boolean {
  return BY_NAME.has(name);
}

function deniedBuiltin(denied: readonly string[], name: string): boolean {
  return denied.some((s) => s === 'builtin/*' || s === `builtin/${name}` || s === name);
}

/** Built-in tools advertised to this agent (denied selectors still win). */
export function builtinToolsForAgent(denied: readonly string[]): ChatToolDefinition[] {
  return BUILTIN_TOOLS
    .filter((t) => !deniedBuiltin(denied, t.name))
    .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
}

const MAX_TEXT = 20_000;
const FETCH_TIMEOUT_MS = 20_000;
const SHELL_TIMEOUT_MS = 60_000;

function clip(text: string, max = MAX_TEXT): string {
  return text.length > max ? `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]` : text;
}

function isPrivateIPv4(a: number, b: number, c: number): boolean {
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 192 && b === 88 && c === 99)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
    || a >= 224; // multicast, reserved, broadcast
}

/** Expand an IPv6 literal to eight 16-bit groups, or null if unparseable. */
function ipv6Groups(host: string): number[] | null {
  let h = host;
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (v4) {
    const o = v4.slice(1).map(Number);
    if (o.some((n) => n > 255)) return null;
    h = `${h.slice(0, v4.index)}${(((o[0] ?? 0) << 8) | (o[1] ?? 0)).toString(16)}:${(((o[2] ?? 0) << 8) | (o[3] ?? 0)).toString(16)}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
    return groups.some(Number.isNaN) ? null : groups;
  };
  const head = parse(halves[0] ?? '');
  const tail = halves.length === 2 ? parse(halves[1] ?? '') : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  if (head.length + tail.length > 7) return null;
  return [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail];
}

function embeddedIPv4Private(g: number[]): boolean {
  return isPrivateIPv4((g[6] ?? 0) >> 8, (g[6] ?? 0) & 0xff, (g[7] ?? 0) >> 8);
}

/** True for loopback/private/link-local/reserved literal IPs and obvious local names. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')
    || host.endsWith('.local') || host.endsWith('.internal')) return true;
  const kind = isIP(host);
  if (kind === 4) {
    const [a = 0, b = 0, c = 0] = host.split('.').map(Number);
    return isPrivateIPv4(a, b, c);
  }
  if (kind === 6) {
    const g = ipv6Groups(host);
    if (!g) return true; // unparseable literal: fail closed
    const [g0 = 0, g1 = 0] = g;
    if (g.every((n) => n === 0)) return true; // ::
    if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true; // ::1
    if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g0 & 0xff00) === 0xff00) return true; // multicast
    if (g0 === 0x0100 && g1 === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard
    if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
    if (g0 === 0x2001 && g1 === 0x0002) return true; // benchmarking
    // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
    if (g.slice(0, 5).every((n) => n === 0) && (g[5] === 0xffff || g[5] === 0)) {
      return embeddedIPv4Private(g);
    }
    // NAT64 64:ff9b::/96 and 64:ff9b:1::/48 embed an IPv4 in the last 32 bits.
    if (g0 === 0x0064 && g1 === 0xff9b) return embeddedIPv4Private(g);
    // 6to4 2002::/16 embeds IPv4 in groups 1-2.
    if (g0 === 0x2002) return isPrivateIPv4(g1 >> 8, g1 & 0xff, (g[2] ?? 0) >> 8);
    return false;
  }
  return false;
}

function publicHttpUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new HostError(`Not a valid URL: ${raw}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HostError('Only http(s) URLs can be fetched');
  }
  if (url.username || url.password) throw new HostError('URLs with embedded credentials are refused');
  if (isPrivateHost(url.hostname)) throw new HostError('Private or loopback addresses are refused');
  return url;
}

/**
 * Resolve the hostname and refuse if any answer is private/reserved — a
 * public name pointing at the LAN (rebinding / attacker DNS) is still SSRF.
 * Returns the checked addresses so the connection can be pinned to one of
 * them: checking DNS and then letting fetch re-resolve leaves a TTL-0
 * rebinding window between the two answers. Null means a literal IP, which
 * was already checked and needs no pinning.
 */
async function assertPublicResolution(
  url: URL,
  resolveHost?: (hostname: string) => Promise<string[]>,
): Promise<string[] | null> {
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (isIP(host)) return null; // literal already checked
  const resolve = resolveHost ?? (async (h: string) =>
    (await lookup(h, { all: true, verbatim: true })).map((r) => r.address));
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    throw new HostError(`Cannot resolve ${host}`);
  }
  if (addresses.length === 0 || addresses.some((a) => isPrivateHost(a))) {
    throw new HostError('Private or loopback addresses are refused');
  }
  return addresses;
}

const MAX_FETCH_BYTES = 2_000_000;

interface RawResponse {
  status: number;
  header: (name: string) => string | null;
  text: string;
}

/**
 * One HTTP(S) GET to a pinned, already-checked IP, preserving the original
 * Host header and TLS SNI/certificate name. This is what closes the DNS
 * rebinding window: the socket goes to the address that passed the private
 * check, not to whatever a second resolution would return. The body is
 * decompressed and counted as it streams; over the cap the socket is
 * destroyed instead of buffering first and measuring later.
 */
export function pinnedHttpGet(
  url: URL,
  address: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<RawResponse> {
  return new Promise((resolvePromise, reject) => {
    const secure = url.protocol === 'https:';
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const req = (secure ? httpsRequest : httpRequest)({
      host: address,
      family: isIP(address) === 6 ? 6 : 4,
      port: url.port ? Number(url.port) : (secure ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: { ...headers, host: url.host, 'accept-encoding': 'gzip, deflate, br' },
      ...(secure && !isIP(hostname) ? { servername: hostname } : {}),
      signal,
    }, (res) => {
      const encoding = (res.headers['content-encoding'] ?? '').toLowerCase();
      const decoder = encoding.includes('br') ? createBrotliDecompress()
        : encoding.includes('gzip') ? createGunzip()
          : encoding.includes('deflate') ? createInflate() : null;
      const stream = decoder ? res.pipe(decoder) : res;
      const chunks: Buffer[] = [];
      let total = 0;
      stream.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_FETCH_BYTES) {
          req.destroy();
          reject(new HostError('Response too large (>2MB)'));
          return;
        }
        chunks.push(chunk);
      });
      stream.on('end', () => resolvePromise({
        status: res.statusCode ?? 0,
        header: (name) => {
          const v = res.headers[name.toLowerCase()];
          return Array.isArray(v) ? v.join(', ') : (v ?? null);
        },
        text: Buffer.concat(chunks).toString('utf8'),
      }));
      stream.on('error', reject);
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

/** Read a fetch Response body with the cap enforced while streaming. */
async function readBodyCapped(res: Response): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? 'NaN');
  if (Number.isFinite(declared) && declared > MAX_FETCH_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw new HostError('Response too large (>2MB)');
  }
  if (!res.body) {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_FETCH_BYTES) throw new HostError('Response too large (>2MB)');
    return new TextDecoder('utf-8', { fatal: false }).decode(buf);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_FETCH_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new HostError('Response too large (>2MB)');
    }
    chunks.push(value);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks));
}

async function fetchText(
  fetchImpl: typeof fetch, url: URL, signal?: AbortSignal,
  opts: { headers?: Record<string, string>; timeoutMs?: number; resolveHost?: BuiltinToolContext['resolveHost'] } = {},
): Promise<{ text: string; contentType: string; finalUrl: string; status: number }> {
  let current = url;
  for (let hop = 0; hop <= 5; hop += 1) {
    const addresses = await assertPublicResolution(current, opts.resolveHost);
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? FETCH_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const headers = {
      'user-agent': 'LoomaDesk/0.8.11 (+agent web_fetch)',
      accept: 'text/html,text/plain,application/json,*/*',
      ...opts.headers,
    };
    let raw: RawResponse;
    if (addresses && fetchImpl === fetch) {
      // Production path: pin to a checked address. An injected fetchImpl
      // (tests, alternate transports) keeps the plain fetch path below,
      // still behind the same DNS check and streaming cap.
      let lastError: unknown = null;
      raw = null as unknown as RawResponse;
      for (const address of addresses) {
        try {
          raw = await pinnedHttpGet(current, address, headers, combined);
          lastError = null;
          break;
        } catch (e) {
          if (e instanceof HostError || combined.aborted) throw e;
          lastError = e;
        }
      }
      if (lastError) throw lastError;
    } else {
      const res = await fetchImpl(current, { redirect: 'manual', signal: combined, headers });
      const isRedirect = res.status >= 300 && res.status < 400;
      raw = {
        status: res.status,
        header: (name) => res.headers.get(name),
        text: isRedirect || !res.ok ? '' : await readBodyCapped(res),
      };
      if (isRedirect || !res.ok) await res.body?.cancel().catch(() => undefined);
    }
    if (raw.status >= 300 && raw.status < 400) {
      const location = raw.header('location');
      if (!location) throw new HostError(`Redirect without location (HTTP ${raw.status})`);
      current = publicHttpUrl(new URL(location, current).toString());
      continue;
    }
    if (raw.status < 200 || raw.status >= 300) {
      throw new HostError(`Fetch failed: HTTP ${raw.status} for ${current}`);
    }
    return {
      text: raw.text,
      contentType: raw.header('content-type') ?? '',
      finalUrl: current.toString(),
      status: raw.status,
    };
  }
  throw new HostError('Too many redirects');
}

export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

function decodeEntities(s: string): string {
  return s.replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").trim();
}

export interface SearchResult { title: string; url: string; snippet: string }

function unwrapDdg(url: string): string {
  const uddg = /[?&]uddg=([^&]+)/.exec(url);
  if (uddg) { try { url = decodeURIComponent(uddg[1] ?? ''); } catch { /* keep raw */ } }
  return url.startsWith('//') ? `https:${url}` : url;
}

/** Parse DuckDuckGo html result pages into title/url/snippet rows. */
export function parseSearchResults(html: string): SearchResult[] {
  const rows: SearchResult[] = [];
  const snippetRe = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\//gi;
  const snippets = [...html.matchAll(snippetRe)].map((m) => decodeEntities(m[1] ?? ''));
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    if (!/class="[^"]*result__a/.test(m[1] ?? '')) continue;
    const href = /href="([^"]+)"/.exec(m[1] ?? '')?.[1] ?? '';
    rows.push({
      title: decodeEntities(m[2] ?? ''),
      url: unwrapDdg(decodeEntities(href)),
      snippet: snippets[rows.length] ?? '',
    });
    if (rows.length >= 8) break;
  }
  return rows;
}

/** Parse DuckDuckGo lite result pages (a.result-link + td.result-snippet). */
export function parseDdgLiteResults(html: string): SearchResult[] {
  const rows: SearchResult[] = [];
  const snippets = [...html.matchAll(/class="[^"]*result-snippet[^"]*"[^>]*>([\s\S]*?)<\/td>/gi)]
    .map((m) => decodeEntities(m[1] ?? ''));
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    if (!/class="[^"]*result-link/.test(m[1] ?? '')) continue;
    const href = /href="([^"]+)"/.exec(m[1] ?? '')?.[1] ?? '';
    rows.push({
      title: decodeEntities(m[2] ?? ''),
      url: unwrapDdg(decodeEntities(href)),
      snippet: snippets[rows.length] ?? '',
    });
    if (rows.length >= 8) break;
  }
  return rows;
}

/** Parse Bing HTML results; ck/a redirect hrefs carry the target as u=a1<base64url>. */
export function parseBingResults(html: string): SearchResult[] {
  const rows: SearchResult[] = [];
  const snippets = [...html.matchAll(/<p[^>]+class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((m) => decodeEntities(m[1] ?? ''));
  for (const m of html.matchAll(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    let url = decodeEntities(m[1] ?? '');
    const u = /[?&]u=a1([A-Za-z0-9_-]+)/.exec(url);
    if (u) {
      try { url = Buffer.from(u[1] ?? '', 'base64url').toString('utf8'); } catch { /* keep redirect */ }
    }
    const title = decodeEntities(m[2] ?? '');
    if (!title || !/^https?:\/\//.test(url)) continue;
    rows.push({ title, url, snippet: snippets[rows.length] ?? '' });
    if (rows.length >= 8) break;
  }
  return rows;
}

/** Parse Baidu HTML results (h3.t > a); hrefs are baidu.com/link redirects web_fetch can follow. */
export function parseBaiduResults(html: string): SearchResult[] {
  const rows: SearchResult[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/<h3[^>]+class="[^"]*\bt\b[^"]*"[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = decodeEntities(m[1] ?? '');
    const title = decodeEntities(m[2] ?? '').replace(/\s+/g, ' ');
    if (!title || !/^https?:\/\//.test(url) || seen.has(title)) continue;
    seen.add(title);
    rows.push({ title, url, snippet: '' });
    if (rows.length >= 8) break;
  }
  return rows;
}

// Search engines block or challenge datacenter/proxy IPs unevenly (DuckDuckGo
// answers 202 + a bot-check page from many networks, and is unreachable from
// mainland China without a proxy), so try several and use the first that
// returns parseable results. A browser-like UA avoids the cheapest blocks.
const SEARCH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SEARCH_ENGINES: { name: string; url: (q: string) => string; parse: (html: string) => SearchResult[] }[] = [
  {
    name: 'Bing',
    url: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=zh-CN`,
    parse: parseBingResults,
  },
  {
    name: 'Baidu',
    url: (q) => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}`,
    parse: parseBaiduResults,
  },
  {
    name: 'DuckDuckGo Lite',
    url: (q) => `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`,
    parse: parseDdgLiteResults,
  },
  {
    name: 'DuckDuckGo',
    url: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
    parse: parseSearchResults,
  },
];

async function webSearch(ctx: BuiltinToolContext, query: string, signal?: AbortSignal): Promise<string> {
  const failures: string[] = [];
  for (const engine of SEARCH_ENGINES) {
    if (signal?.aborted) throw new HostError('The turn was cancelled');
    try {
      const { text, status } = await fetchText(ctx.fetchImpl, new URL(engine.url(query)), signal, {
        headers: { 'user-agent': SEARCH_UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
        timeoutMs: 12_000,
        resolveHost: ctx.resolveHost,
      });
      const rows = engine.parse(text);
      if (rows.length > 0) {
        return `Results via ${engine.name}:\n`
          + rows.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ''}`).join('\n');
      }
      failures.push(`${engine.name}: no results parsed (HTTP ${status}, likely blocked/challenged)`);
    } catch (e) {
      if (signal?.aborted) throw e;
      failures.push(`${engine.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // Never report a silent empty result: the agent (and person) must see that
  // search itself failed, and why, instead of concluding nothing exists.
  throw new HostError(
    `Web search failed for "${query}" — every engine failed: ${failures.join('; ')}. `
    + 'This is a search/network failure, not evidence that nothing matches; check the network or proxy and retry.',
  );
}

/** Resolve a workspace-relative path, refusing escapes and any symlink component. */
export async function confinedPath(root: string, rel: string): Promise<string> {
  if (!rel || rel.includes('\0')) throw new HostError('A relative path is required');
  if (isAbsolute(rel)) throw new HostError('Only workspace-relative paths are allowed');
  await mkdir(root, { recursive: true });
  const realRoot = await realpath(root);
  const target = resolve(realRoot, rel);
  const relToRoot = relative(realRoot, target);
  if (relToRoot.startsWith(`..${sep}`) || relToRoot === '..' || isAbsolute(relToRoot)) {
    throw new HostError('Path escapes the workspace');
  }
  // Walk every existing component below the root with lstat: any symlink —
  // including a dangling one whose target does not exist yet, which realpath
  // cannot see — is refused, so a write can never follow a link out of the
  // workspace while the approval preview shows an in-workspace path.
  if (relToRoot && relToRoot !== '.') {
    let probe = realRoot;
    for (const part of relToRoot.split(sep)) {
      probe = join(probe, part);
      let st;
      try {
        st = await lstat(probe);
      } catch {
        break; // does not exist yet; deeper components cannot exist either
      }
      if (st.isSymbolicLink()) {
        throw new HostError('Path escapes the workspace through a symlink');
      }
    }
  }
  return target;
}

async function fileList(root: string, rel: string): Promise<string> {
  const dir = await confinedPath(root, rel || '.');
  const entries = await readdir(dir, { withFileTypes: true });
  if (entries.length === 0) return '(empty)';
  const lines: string[] = [];
  for (const e of entries.slice(0, 200)) {
    let size = '';
    if (e.isFile()) {
      try { size = ` ${(await stat(join(dir, e.name))).size}B`; } catch { /* race */ }
    }
    lines.push(`${e.isDirectory() ? 'dir ' : 'file'} ${e.name}${size}`);
  }
  return lines.join('\n');
}

/**
 * Open an existing workspace file and prove the handle is the file lstat saw.
 *
 * Windows Node has no O_NOFOLLOW, so path checks alone leave a swap window
 * between lstat and open. Comparing dev/ino (and birthtime where ino is
 * unavailable) between the lstat and the opened handle's fstat closes it:
 * a junction/symlink swapped in after the check opens a different file and
 * is refused before any byte moves. Hard links are refused outright — a
 * hard-linked name inside the workspace can be the same inode as a file
 * outside it, which no path check can see.
 */
async function openVerifiedExisting(path: string, flags: number) {
  const before = await lstat(path);
  if (before.isSymbolicLink()) throw new HostError('Path escapes the workspace through a symlink');
  if (!before.isFile()) throw new HostError('Not a regular file');
  if (before.nlink > 1) throw new HostError('Refusing a hard-linked file: it may also live outside the workspace');
  const nofollow = fsConstants.O_NOFOLLOW ?? 0;
  const handle = await open(path, flags | nofollow);
  try {
    const after = await handle.stat();
    const sameInode = before.ino !== 0 && after.ino !== 0
      ? before.dev === after.dev && before.ino === after.ino
      : before.dev === after.dev && before.birthtimeMs === after.birthtimeMs && before.size === after.size;
    if (!after.isFile() || after.nlink > 1 || !sameInode) {
      throw new HostError('File changed while opening; refusing');
    }
    return handle;
  } catch (e) {
    await handle.close().catch(() => undefined);
    throw e;
  }
}

async function readConfinedFile(path: string): Promise<string> {
  const handle = await openVerifiedExisting(path, fsConstants.O_RDONLY);
  try { return await handle.readFile('utf8'); } finally { await handle.close(); }
}

async function writeConfinedFile(path: string, content: string): Promise<void> {
  let exists = true;
  try { await lstat(path); } catch { exists = false; }
  if (!exists) {
    // Atomic create: O_EXCL means a link planted after the path check makes
    // this fail instead of being followed out of the workspace.
    const nofollow = fsConstants.O_NOFOLLOW ?? 0;
    const handle = await open(
      path,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | nofollow,
      0o644,
    );
    try { await handle.writeFile(content, 'utf8'); } finally { await handle.close(); }
    return;
  }
  const handle = await openVerifiedExisting(path, fsConstants.O_WRONLY);
  try {
    await handle.truncate(0);
    await handle.writeFile(content, 'utf8');
  } finally { await handle.close(); }
}

/**
 * Runs a shell command and guarantees its process tree stops when the turn is
 * aborted or the timeout expires.
 *
 * Passing `signal`/`timeout` straight to `spawn` only kills the direct shell
 * (`cmd.exe` or `/bin/sh`): anything that shell started keeps running, holding
 * ports and file handles after the person pressed stop. POSIX children are
 * spawned detached so they lead their own process group; stop always goes
 * through `killProcessTree` (group SIGKILL on POSIX, `taskkill /T /F` on Windows).
 */
export function shellExec(
  root: string,
  command: string,
  signal?: AbortSignal,
  options: { timeoutMs?: number } = {},
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const abortError = () => Object.assign(new HostError('The command was cancelled'), { name: 'AbortError' });
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timeoutMs = options.timeoutMs ?? SHELL_TIMEOUT_MS;
    const child = spawn(command, {
      cwd: root,
      shell: true,
      env: childEnvironment(process.env),
      ...processGroupSpawnOptions(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let settled = false;
    let stopping = false;
    const append = (chunk: Buffer): void => { if (out.length < MAX_TEXT * 2) out += chunk.toString('utf8'); };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    const cleanup = (): void => {
      clearTimeout(timer);
      if (exitTimer) clearTimeout(exitTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    const stopTree = (isTimeout: boolean): void => {
      if (settled || stopping) return;
      stopping = true;
      killProcessTree(child);
      // Release our pipe handles right away: even a survivor that ignored the
      // signal cannot keep this Promise pending on an open stdout/stderr pipe.
      child.stdout?.destroy();
      child.stderr?.destroy();
      settled = true;
      cleanup();
      if (isTimeout) {
        const seconds = Math.round((timeoutMs / 1000) * 10) / 10;
        resolvePromise(clip(`exit timed out after ${seconds}s (process tree stopped)\n${out}`.trim()));
      } else {
        reject(abortError());
      }
    };
    const onAbort = (): void => stopTree(false);
    const timer = setTimeout(() => stopTree(true), timeoutMs);
    let exitTimer: ReturnType<typeof setTimeout> | undefined;

    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.on('exit', (code, sig) => {
      if (settled || stopping) return;
      // 'exit' fires while stdio may still hold a few buffered chunks; give them a
      // brief moment to arrive, then settle without waiting on 'close' — a command
      // that backgrounded a helper leaves its stdout pipe open until that helper
      // exits, which would otherwise stall the turn until the 60s timeout.
      exitTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolvePromise(clip(`exit ${code ?? `signal ${sig}`}\n${out}`.trim()));
      }, 120);
    });
  });
}

function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) throw new HostError(`Argument "${key}" must be a non-empty string`);
  return value;
}

/** Execute one built-in tool call with audit + approval for mutating tools. */
export async function callBuiltinTool(
  ctx: BuiltinToolContext,
  agentId: string,
  call: ChatToolCall,
  signal?: AbortSignal,
): Promise<{ text: string; isError: boolean }> {
  const started = Date.now();
  const tool = BY_NAME.get(call.name);
  const audit = (outcome: 'ok' | 'error' | 'denied' | 'cancelled' | 'approval-denied', args: unknown): void => {
    ctx.auditToolCall?.({
      actor: agentId, serverId: BUILTIN_SERVER_ID, tool: call.name,
      outcome, durationMs: Date.now() - started, args,
    });
  };
  if (!tool) { audit('denied', call.arguments); throw new HostError(`Unknown tool: ${call.name}`); }
  if (deniedBuiltin(ctx.denied, tool.name)) {
    audit('denied', call.arguments);
    throw new HostError('This agent is not allowed to call that tool');
  }
  let args: Record<string, unknown> = {};
  if (call.arguments.trim()) {
    const parsed: unknown = JSON.parse(call.arguments);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      audit('error', call.arguments);
      throw new HostError('Tool arguments must be a JSON object');
    }
    args = parsed as Record<string, unknown>;
  }
  if (tool.mutating) {
    const approved = ctx.approveToolCall
      ? await ctx.approveToolCall({
        agentId, serverId: BUILTIN_SERVER_ID, tool: tool.name, args,
        destructive: true, openWorld: tool.name === 'shell_exec',
      }, signal)
      : false;
    if (!approved) {
      audit(signal?.aborted ? 'cancelled' : 'approval-denied', args);
      throw new HostError(signal?.aborted ? 'The turn was cancelled' : 'The person did not approve this tool call');
    }
  }
  try {
    const root = ctx.workspaceFor(agentId);
    let text: string;
    switch (tool.name) {
      case 'web_search': text = await webSearch(ctx, stringArg(args, 'query'), signal); break;
      case 'web_fetch': {
        const fetched = await fetchText(ctx.fetchImpl, publicHttpUrl(stringArg(args, 'url')), signal, { resolveHost: ctx.resolveHost });
        const body = fetched.contentType.includes('html') || /<html[\s>]/i.test(fetched.text)
          ? htmlToText(fetched.text) : fetched.text;
        text = clip(`${fetched.finalUrl}\n\n${body}`);
        break;
      }
      case 'file_list': text = await fileList(root, typeof args.path === 'string' ? args.path : '.'); break;
      case 'file_read': {
        const path = await confinedPath(root, stringArg(args, 'path'));
        text = clip(await readConfinedFile(path));
        break;
      }
      case 'file_write': {
        let path = await confinedPath(root, stringArg(args, 'path'));
        const content = typeof args.content === 'string' ? args.content : '';
        await mkdir(dirname(path), { recursive: true });
        path = await confinedPath(root, stringArg(args, 'path'));
        await writeConfinedFile(path, content);
        text = `Wrote ${Buffer.byteLength(content)} bytes to ${args.path}`;
        break;
      }
      case 'shell_exec': {
        await mkdir(root, { recursive: true });
        text = await shellExec(root, stringArg(args, 'command'), signal);
        break;
      }
      default: throw new HostError(`Unknown tool: ${call.name}`);
    }
    audit('ok', args);
    return { text, isError: false };
  } catch (e) {
    audit(signal?.aborted ? 'cancelled' : 'error', args);
    throw e;
  }
}
