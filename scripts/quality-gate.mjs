// Changed-file quality gate and debt ratchet.
//
// Focused checks for the files a change touches: formatting-style rules
// (line endings, trailing whitespace, final newline, long lines, type
// suppressions, explicit any, issue markers), the compliance identifier
// scan, and the TypeScript projects affected by the change.
//
// Existing debt is recorded in docs/quality/ratchet-baseline.json. A changed
// file may not exceed its recorded count, and a file absent from the baseline
// may not introduce any debt. `--update-baseline` only tightens: it refuses a
// baseline that would grow.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { lintDocs } from './doc-lint.mjs';

export const BASELINE_FILE = 'docs/quality/ratchet-baseline.json';
export const RULES_FILE = 'docs/compliance/FORBIDDEN-PATTERNS.json';
export const MAX_LINE_LENGTH = 160;

export const RULES = [
  'trailing-whitespace',
  'missing-final-newline',
  'long-line',
  'type-suppression',
  'explicit-any',
  'todo-marker',
];

export const TYPECHECK_PROJECTS = [
  'tsconfig.base.json',
  'tsconfig.renderer.json',
  'tsconfig.desktop.json',
  'tsconfig.electron.json',
  'tsconfig.node.json',
];

const TEXT_EXT = new Set([
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.md', '.txt', '.yaml', '.yml',
  '.html', '.css', '.sql', '.gitignore', '',
]);
const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.css']);
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', 'release', '.smoke', 'data', '.cache',
]);

export function extOf(rel) {
  return extname(rel);
}

export function isTextFile(rel) {
  return TEXT_EXT.has(extOf(rel));
}

export function isCodeFile(rel) {
  return CODE_EXT.has(extOf(rel));
}

// Analyses one file's text. Returns per-rule counts (positive entries only) and
// hard errors (CRLF line endings are never accepted, not even as debt).
// Assembled from parts so this file does not trip its own rules.
const ANY_TYPE_RE = new RegExp('\\b(?:as|:)\\s*any\\b|<' + 'any>|\\bany\\s*\\[\\]');
const MARKER_RE = new RegExp('\\b(?:TO' + 'DO|FIX' + 'ME)\\b');

// Removes comments before a rule looks for types: prose such as
// "loopback is not a boundary: any process" matches the `: any` shape without
// being a type. A `//` inside a URL or string has no leading whitespace, so the
// comment marker must be at the start of the line or after a space.
function stripComments(line) {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) return '';
  const marker = /(^|\s)\/\//.exec(line);
  return marker ? line.slice(0, marker.index) : line;
}

export function analyzeContent(rel, text) {
  const counts = {};
  const errors = [];
  const lines = text.split('\n');
  const code = isCodeFile(rel);
  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (/[ \t]+$/.test(line)) {
      counts['trailing-whitespace'] = (counts['trailing-whitespace'] ?? 0) + 1;
    }
    if (line.length > MAX_LINE_LENGTH) {
      if (code) counts['long-line'] = (counts['long-line'] ?? 0) + 1;
    }
    if (!code) continue;
    if (/@ts-(?:ignore|expect-error)\b/.test(line)) {
      counts['type-suppression'] = (counts['type-suppression'] ?? 0) + 1;
    }
    if (ANY_TYPE_RE.test(stripComments(line))) {
      counts['explicit-any'] = (counts['explicit-any'] ?? 0) + 1;
    }
    if (MARKER_RE.test(line)) {
      counts['todo-marker'] = (counts['todo-marker'] ?? 0) + 1;
    }
  }
  if (text.length > 0 && !text.endsWith('\n')) {
    counts['missing-final-newline'] = 1;
  }
  if (text.includes('\r')) errors.push(`CRLF line ending in ${rel}`);
  return { counts, errors };
}

export function collectAllFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push(relative(root, full).split(sep).join('/'));
    }
  };
  walk(root);
  return out.filter(isTextFile).sort();
}

function gitNames(root, args) {
  const res = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (res.status !== 0) return null;
  return (res.stdout ?? '').split('\0').filter(Boolean);
}

// Files changed against `base` in the working tree plus untracked files.
// Returns null when `root` is not a git work tree.
export function collectChangedFiles(root, base = 'HEAD') {
  const probe = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, encoding: 'utf8' });
  if (probe.status !== 0 || String(probe.stdout).trim() !== 'true') return null;
  const tracked = gitNames(root, ['diff', '--name-only', '--diff-filter=ACMR', '-z', base]);
  if (tracked === null) return null;
  const untracked = gitNames(root, ['ls-files', '--others', '--exclude-standard', '-z']) ?? [];
  const all = new Set([...tracked, ...untracked]);
  return [...all]
    .map((f) => f.split(sep).join('/'))
    .filter((f) => existsSync(join(root, f)))
    .filter(isTextFile)
    .sort();
}

export function affectedTypecheckProjects(changedFiles) {
  const wanted = new Set();
  for (const file of changedFiles) {
    if (!/\.(?:ts|tsx)$/.test(file)) continue;
    if (file.startsWith('tests/')) wanted.add('tsconfig.base.json');
    if (file.startsWith('src/contracts/')) {
      wanted.add('tsconfig.base.json');
      wanted.add('tsconfig.renderer.json');
      wanted.add('tsconfig.desktop.json');
      wanted.add('tsconfig.electron.json');
    }
    if (file.startsWith('src/core/')) {
      wanted.add('tsconfig.base.json');
      wanted.add('tsconfig.desktop.json');
      wanted.add('tsconfig.electron.json');
    }
    if (file.startsWith('src/renderer/') || file === 'vite.config.ts') {
      wanted.add('tsconfig.renderer.json');
      wanted.add('tsconfig.desktop.json');
    }
    if (file.startsWith('src/shell/')) {
      wanted.add('tsconfig.desktop.json');
      wanted.add('tsconfig.electron.json');
      if (/^src\/shell\/(?:lifecycle|navigation|runtime-bundle|preload)\.ts$/.test(file)) {
        wanted.add('tsconfig.base.json');
      }
    }
    if (file.startsWith('src/host/')) {
      wanted.add('tsconfig.electron.json');
      wanted.add('tsconfig.node.json');
    }
  }
  return TYPECHECK_PROJECTS.filter((project) => wanted.has(project));
}

export function buildDebtMap(root, files) {
  const debt = {};
  const errors = [];
  for (const file of [...files].sort()) {
    if (!existsSync(join(root, file))) continue;
    let text;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      continue;
    }
    const result = analyzeContent(file, text);
    if (Object.keys(result.counts).length > 0) debt[file] = result.counts;
    errors.push(...result.errors);
  }
  return { debt, errors };
}

export function diffBaseline(debt, baselineDebt = {}, options = {}) {
  const violations = [];
  const ratchet = [];
  const files = new Set([...Object.keys(debt), ...Object.keys(baselineDebt)]);
  const scope = options.files ? new Set(options.files) : null;
  for (const file of [...files].sort()) {
    if (scope && !scope.has(file)) continue;
    const current = debt[file] ?? {};
    const baseline = baselineDebt[file] ?? {};
    if (options.includeStale && !(file in debt)) {
      for (const rule of Object.keys(baseline).sort()) {
        if ((baseline[rule] ?? 0) > 0) {
          ratchet.push({ file, rule, current: 0, baseline: baseline[rule], stale: true });
        }
      }
      continue;
    }
    const rules = new Set([...RULES, ...Object.keys(current), ...Object.keys(baseline)]);
    for (const rule of [...rules].sort()) {
      const cur = current[rule] ?? 0;
      const was = baseline[rule] ?? 0;
      if (cur > was) violations.push({ file, rule, current: cur, baseline: was });
      else if (cur < was) ratchet.push({ file, rule, current: cur, baseline: was });
    }
  }
  return { violations, ratchet };
}

export function scanForbidden(root, files, rulesFile = RULES_FILE) {
  const path = resolve(root, rulesFile);
  if (!existsSync(path)) return { enforced: false, findings: [], scanned: 0 };
  const rules = JSON.parse(readFileSync(path, 'utf8'));
  const excluded = new Set(rules.excludedFromScan ?? []);
  const forbidden = (rules.forbiddenPatterns ?? []).map((p) => new RegExp(p, 'i'));
  const findings = [];
  let scanned = 0;
  for (const file of files) {
    if (excluded.has(file)) continue;
    const full = join(root, file);
    if (!existsSync(full)) continue;
    let text;
    try {
      text = readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    scanned += 1;
    for (const re of forbidden) {
      const match = re.exec(text);
      if (match) {
        const line = text.slice(0, match.index).split('\n').length;
        findings.push(`forbidden identifier in ${file}:${line} (pattern ${re.source})`);
        break;
      }
    }
  }
  return { enforced: true, findings, scanned };
}

export function readBaseline(path) {
  if (!existsSync(path)) return { version: 1, debt: {} };
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  return { version: parsed.version ?? 1, debt: parsed.debt ?? {} };
}

// Writes the baseline for the selected files. Refuses to grow any existing
// per-file count, so the ratchet can only tighten.
export function updateBaselineFile(root, baselinePath, debt, options = {}) {
  const existed = existsSync(baselinePath);
  const existing = existed ? readBaseline(baselinePath) : { version: 1, debt: {} };
  const increases = [];
  if (existed) {
    for (const [file, counts] of Object.entries(debt)) {
      const prior = existing.debt[file] ?? {};
      for (const [rule, count] of Object.entries(counts)) {
        const was = prior[rule] ?? 0;
        if (count > was) increases.push({ file, rule, current: count, baseline: was });
      }
    }
  }
  if (increases.length > 0) return { ok: false, increases, path: baselinePath };

  let nextDebt;
  if (options.allFiles) {
    nextDebt = {};
    for (const [file, counts] of Object.entries(debt)) {
      if (Object.keys(counts).length > 0) nextDebt[file] = counts;
    }
  } else {
    nextDebt = { ...existing.debt };
    const selected = options.files ?? Object.keys(debt);
    for (const file of selected) {
      if (debt[file] && Object.keys(debt[file]).length > 0) nextDebt[file] = debt[file];
      else delete nextDebt[file];
    }
    for (const file of Object.keys(nextDebt)) {
      if (!existsSync(join(root, file))) delete nextDebt[file];
    }
  }
  const sorted = {};
  for (const file of Object.keys(nextDebt).sort()) {
    const counts = {};
    for (const rule of Object.keys(nextDebt[file]).sort()) counts[rule] = nextDebt[file][rule];
    sorted[file] = counts;
  }
  const document = {
    version: 1,
    description: 'Existing debt tolerated by scripts/quality-gate.mjs; counts may only decrease.',
    debt: sorted,
  };
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  return { ok: true, increases: [], path: baselinePath, files: Object.keys(sorted).length };
}

function parseArgs(argv) {
  const opts = {
    all: false, update: false, noTypecheck: false, base: 'HEAD', root: null,
    baseline: null, rules: RULES_FILE, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--all') opts.all = true;
    else if (arg === '--update-baseline') opts.update = true;
    else if (arg === '--no-typecheck') opts.noTypecheck = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--base') { opts.base = argv[++i] ?? 'HEAD'; }
    else if (arg === '--root') { opts.root = argv[++i] ?? null; }
    else if (arg === '--baseline') { opts.baseline = argv[++i] ?? null; }
    else if (arg === '--rules') { opts.rules = argv[++i] ?? RULES_FILE; }
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

const USAGE = `Usage: node scripts/quality-gate.mjs [options]

  (default)          check files changed against --base (default HEAD) plus untracked files
  --all              check every tracked text file
  --base <ref>       git ref to diff against in changed mode
  --update-baseline  record current debt (refuses to increase any count)
  --no-typecheck     skip focused TypeScript project checks
  --baseline <path>  baseline file (default ${BASELINE_FILE})
  --root <dir>       repository root (default cwd)`;

function runTypecheck(root, projects) {
  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  if (projects.length === 0) return { ok: true, failed: [] };
  if (!existsSync(tsc)) {
    console.log(`FAIL  typecheck  typescript is not installed at ${tsc} (install dependencies or pass --no-typecheck)`);
    return { ok: false, failed: projects };
  }
  const failed = [];
  for (const project of projects) {
    const res = spawnSync(process.execPath, [tsc, '--noEmit', '-p', project], {
      cwd: root,
      stdio: 'inherit',
    });
    if (res.status === 0) {
      console.log(`PASS  typecheck  ${project}`);
    } else {
      console.log(`FAIL  typecheck  ${project}`);
      failed.push(project);
    }
  }
  return { ok: failed.length === 0, failed };
}

export function runQualityGate(argv = process.argv.slice(2), io = console) {
  const opts = parseArgs(argv);
  if (opts.help) {
    io.log(USAGE);
    return 0;
  }
  const root = resolve(opts.root ?? process.cwd());
  const baselineRel = opts.baseline ?? BASELINE_FILE;
  const baselinePath = resolve(root, baselineRel);

  let files;
  let scope;
  if (opts.all) {
    files = collectAllFiles(root);
    scope = 'all files';
  } else {
    const changed = collectChangedFiles(root, opts.base);
    if (changed === null) {
      io.log('FAIL  changed-file mode needs a git work tree and a resolvable --base ref');
      io.log('      use --all to check the whole tree instead');
      return 1;
    }
    files = changed;
    scope = `changed vs ${opts.base}`;
  }

  const { debt, errors } = buildDebtMap(root, files);
  const forbidden = scanForbidden(root, files, opts.rules);
  io.log(`Quality gate (${scope}): scanned ${files.length} files, `
    + `${Object.keys(debt).length} with recorded debt`);

  let failed = false;
  for (const error of errors) {
    io.log(`FAIL  ${error}`);
    failed = true;
  }
  for (const finding of forbidden.findings) {
    io.log(`FAIL  compliance  ${finding}`);
    failed = true;
  }
  if (forbidden.enforced) {
    io.log(`PASS  compliance scan  ${forbidden.scanned} files`);
  }

  if (opts.update) {
    if (failed) {
      io.log('FAIL  baseline not updated: fix the hard errors above first');
      return 1;
    }
    const result = updateBaselineFile(root, baselinePath, debt, { allFiles: opts.all, files });
    if (!result.ok) {
      io.log(`FAIL  baseline refused: ${result.increases.length} count(s) would increase`);
      for (const inc of result.increases) {
        io.log(`  - ${inc.file}  ${inc.rule}: ${inc.baseline} -> ${inc.current}`);
      }
      return 1;
    }
    io.log(`PASS  baseline updated  ${baselineRel} (${result.files} file(s) with debt)`);
    return 0;
  }

  const baseline = readBaseline(baselinePath);
  const diff = diffBaseline(debt, baseline.debt, { includeStale: opts.all, files });
  if (diff.violations.length > 0) {
    for (const v of diff.violations) {
      io.log(`FAIL  ${v.file}  ${v.rule}: ${v.baseline} -> ${v.current} (baseline may not grow)`);
    }
    failed = true;
  } else {
    io.log('PASS  ratchet  no changed file exceeds its recorded debt');
  }
  for (const r of diff.ratchet) {
    io.log(`NOTE  ${r.file}  ${r.rule}: ${r.baseline} -> ${r.current} (tighten with --update-baseline)`);
  }

  if (!opts.noTypecheck) {
    const projects = opts.all ? TYPECHECK_PROJECTS : affectedTypecheckProjects(files);
    const result = runTypecheck(root, projects);
    if (!result.ok) failed = true;
    else if (projects.length > 0) io.log(`PASS  focused typecheck  ${projects.length} project(s)`);
  }

  const docsResult = lintDocs(root);
  if (!docsResult.skipped) {
    if (docsResult.ok) {
      io.log(`PASS  docs lint  ${docsResult.stats.docs} docs, ${docsResult.stats.claims} security claims`);
    } else {
      for (const finding of docsResult.findings) io.log(`FAIL  docs lint  ${finding}`);
      failed = true;
    }
  }

  if (!failed) {
    io.log('QUALITY PASS');
    return 0;
  }
  io.log('QUALITY FAIL');
  return 1;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    process.exitCode = runQualityGate();
  } catch (e) {
    console.error(`FAIL  quality gate crashed: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
