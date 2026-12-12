// Similarity report against an upstream checkout — a post-hoc legal-review aid.
//
//   node scripts/similarity-check.mjs --against <path-to-upstream-tree> [--json]
//
// Who runs this: counsel or a reviewer checking the clean-room claim *after* the fact.
// It is not used while writing code — the implementation is written from the frozen
// spec in docs/spec/FUNCTIONAL-SPEC.md, never from upstream source.
//
// What it measures, and why this shape:
//   * verbatim file reuse — a hash match means bytes were copied; that is a finding.
//   * shared identifier n-grams — the metric that survives renaming variables but not
//     rewriting a function. Copyright protects expression, so the useful question is
//     "did a run of the same tokens survive", not "do the same words appear".
//   * shared string literals — copies usually keep error messages and channel names.
//
// It is deliberately conservative: a high number is a prompt to read the two files
// side by side, not proof of copying, and a low number does not clear anything.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.css', '.html', '.vue', '.svelte']);
const IGNORED_DIR = new Set(['node_modules', '.git', 'dist', 'build', 'release', 'out', 'coverage', '.pnpm-store', '.cache']);
const NGRAM = 7;          // tokens per shingle
const REPORT_AT = 0.20;   // shared-shingle ratio worth a human look
const SKIP_SHORT_FILE = 40; // tokens: below this, n-gram overlap is noise

const args = process.argv.slice(2);
const at = args.indexOf('--against');
if (at < 0 || !args[at + 1]) {
  console.error('usage: node scripts/similarity-check.mjs --against <upstream-tree> [--json]');
  process.exit(2);
}
const upstreamRoot = resolve(args[at + 1]);
if (!existsSync(upstreamRoot)) {
  console.error(`upstream tree not found: ${upstreamRoot}`);
  process.exit(2);
}
const asJson = args.includes('--json');
const localRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function walk(root) {
  const out = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (IGNORED_DIR.has(entry) || entry.startsWith('.')) continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) visit(full);
      else if (SOURCE_EXT.has(extname(entry))) out.push(full);
    }
  };
  visit(root);
  return out;
}

// Tokens: identifiers, numbers and quoted strings. Punctuation and comments are
// dropped, because formatting choices are not the expression being compared.
function tokensOf(text) {
  const cleaned = text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
  return cleaned.match(/[A-Za-z_$][\w$]*|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|\d+/g) ?? [];
}

const shingles = (tokens) => {
  const set = new Set();
  for (let i = 0; i + NGRAM <= tokens.length; i += 1) set.add(tokens.slice(i, i + NGRAM).join(' '));
  return set;
};

const stringsOf = (text) => new Set([...text.matchAll(/'([^'\\\n]{6,})'|"([^"\\\n]{6,})"/g)].map((m) => m[1] ?? m[2]));

const hashOf = (text) => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');

const localFiles = walk(localRoot);
const upstreamFiles = walk(upstreamRoot);

const upstreamByHash = new Map();
const upstreamByShingle = [];
for (const file of upstreamFiles) {
  const text = readFileSync(file, 'utf8');
  upstreamByHash.set(hashOf(text), relative(upstreamRoot, file));
  const tokens = tokensOf(text);
  if (tokens.length >= SKIP_SHORT_FILE) {
    upstreamByShingle.push({ file: relative(upstreamRoot, file), set: shingles(tokens), strings: stringsOf(text) });
  }
}

const findings = [];
for (const file of localFiles) {
  const text = readFileSync(file, 'utf8');
  const hash = hashOf(text);
  const relLocal = relative(localRoot, file);
  if (upstreamByHash.has(hash)) {
    findings.push({ file: relLocal, kind: 'verbatim', match: upstreamByHash.get(hash), ratio: 1 });
    continue;
  }
  const tokens = tokensOf(text);
  if (tokens.length < SKIP_SHORT_FILE) continue;
  const set = shingles(tokens);
  const strings = stringsOf(text);

  let best = { file: null, ratio: 0, strings: 0 };
  for (const other of upstreamByShingle) {
    let shared = 0;
    for (const shingle of set) if (other.set.has(shingle)) shared += 1;
    const ratio = shared / set.size;
    if (ratio > best.ratio) {
      let sharedStrings = 0;
      for (const s of strings) if (other.strings.has(s)) sharedStrings += 1;
      best = { file: other.file, ratio, strings: sharedStrings };
    }
  }
  if (best.ratio >= REPORT_AT) findings.push({ file: relLocal, kind: 'near', match: best.file, ratio: best.ratio, sharedStrings: best.strings });
}

findings.sort((a, b) => b.ratio - a.ratio);

if (asJson) {
  console.log(JSON.stringify({
    local: { root: localRoot, files: localFiles.length },
    upstream: { root: upstreamRoot, files: upstreamFiles.length },
    ngram: NGRAM,
    reportAt: REPORT_AT,
    findings,
  }, null, 2));
} else {
  console.log(`Similarity report`);
  console.log(`  local     ${localFiles.length} source files under ${localRoot}`);
  console.log(`  upstream  ${upstreamFiles.length} source files under ${upstreamRoot}`);
  console.log(`  metric    shared ${NGRAM}-token shingles, comments and punctuation removed`);
  console.log(`  flags at  ${Math.round(REPORT_AT * 100)}% or any byte-identical file\n`);
  if (findings.length === 0) {
    console.log('No file reached the threshold. This is a signal, not a clearance:');
    console.log('an independent reading of the spec boundary is still required.');
  } else {
    for (const f of findings) {
      const pct = Math.round(f.ratio * 100);
      const kind = f.kind === 'verbatim' ? 'VERBATIM' : `${pct}% shared`;
      const extra = f.sharedStrings ? `, ${f.sharedStrings} shared strings` : '';
      console.log(`${kind.padEnd(12)} ${f.file}`);
      console.log(`${' '.repeat(12)} ~ ${f.match}${extra}`);
    }
    console.log('\nRead each pair side by side before concluding anything either way.');
  }
}

// Non-zero when something needs review, so the gate can be wired to it.
process.exit(findings.length === 0 ? 0 : 1);
