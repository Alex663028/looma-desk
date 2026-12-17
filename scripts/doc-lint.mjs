// Documentation lint: keeps SECURITY.md claims tied to real code and tests.
//
// Checks:
//   - relative Markdown links under docs/ resolve to existing files;
//   - repository paths named in docs/SECURITY.md exist;
//   - every entry in docs/security-claims.json names an existing SECURITY.md
//     section, existing source/test files, and test titles that are still present.
//
// Usage: node scripts/doc-lint.mjs [--root <dir>]
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const CLAIMS_FILE = 'docs/security-claims.json';
export const SECURITY_DOC = 'docs/SECURITY.md';
const REPO_PATH_PREFIXES = ['src/', 'tests/', 'scripts/', 'docs/'];

function toPosix(path) {
  return path.split(sep).join('/');
}

function collectMarkdown(root) {
  const docsRoot = join(root, 'docs');
  if (!existsSync(docsRoot)) return [];
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === '.git') continue;
      const full = join(dir, name);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile() && name.endsWith('.md')) out.push(full);
    }
  };
  walk(docsRoot);
  return out.sort();
}

function headingTexts(markdown) {
  const headings = new Set();
  for (const line of markdown.split('\n')) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line.trim());
    if (match) headings.add(match[1]);
  }
  return headings;
}

function extractRepoPaths(markdown) {
  const found = [];
  const re = /(?:^|[^A-Za-z0-9_])((?:src|tests|scripts|docs)\/[A-Za-z0-9_.\-/]*[A-Za-z0-9_\-/])/g;
  let match;
  while ((match = re.exec(markdown)) !== null) {
    const value = match[1].replace(/[.,;:)]+$/, '');
    if (value.endsWith('/')) continue;
    if (!REPO_PATH_PREFIXES.some((prefix) => value.startsWith(prefix))) continue;
    if (!found.includes(value)) found.push(value);
  }
  return found;
}

function extractRelativeLinks(markdown) {
  const links = [];
  const re = /\[[^\]]*\]\(([^)]+)\)/g;
  let match;
  while ((match = re.exec(markdown)) !== null) {
    let target = match[1].trim();
    if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim();
    if (!target) continue;
    if (/^(?:https?:|mailto:|#)/i.test(target)) continue;
    const hash = target.indexOf('#');
    if (hash >= 0) target = target.slice(0, hash);
    if (!target) continue;
    links.push(target);
  }
  return links;
}

function isSafeRelative(file) {
  if (typeof file !== 'string' || file.length === 0) return false;
  if (file.startsWith('/') || file.startsWith('\\') || /^[A-Za-z]:/.test(file)) return false;
  return !file.split(/[\\/]/).includes('..');
}

function checkFileRef(root, file, label, findings) {
  if (!isSafeRelative(file)) {
    findings.push(`${label} is not a safe relative path: ${String(file)}`);
    return null;
  }
  const full = resolve(root, file);
  if (!existsSync(full)) {
    findings.push(`${label} references a missing file: ${file}`);
    return null;
  }
  return full;
}

export function lintDocs(root = process.cwd()) {
  const findings = [];
  const stats = { docs: 0, links: 0, paths: 0, claims: 0 };
  const markdownFiles = collectMarkdown(root);
  if (markdownFiles.length === 0) return { ok: true, findings, stats, skipped: true };

  for (const full of markdownFiles) {
    const rel = toPosix(relative(root, full));
    const text = readFileSync(full, 'utf8');
    stats.docs += 1;
    for (const target of extractRelativeLinks(text)) {
      stats.links += 1;
      if (/^[a-z]+:/i.test(target)) continue;
      const resolved = resolve(full, '..', target);
      const relToRoot = toPosix(relative(root, resolved));
      if (relToRoot.startsWith('..') || !existsSync(resolved)) {
        findings.push(`${rel}: broken relative link ${target}`);
      }
    }
  }

  const securityPath = join(root, SECURITY_DOC);
  if (!existsSync(securityPath)) return { ok: findings.length === 0, findings, stats, skipped: stats.docs === 0 };

  const securityText = readFileSync(securityPath, 'utf8');
  for (const repoPath of extractRepoPaths(securityText)) {
    stats.paths += 1;
    checkFileRef(root, repoPath, SECURITY_DOC, findings);
  }

  const claimsPath = join(root, CLAIMS_FILE);
  if (!existsSync(claimsPath)) {
    findings.push(`missing ${CLAIMS_FILE}: security claims must stay mapped to code and tests`);
    return { ok: false, findings, stats, skipped: false };
  }
  let claimsDocument;
  try {
    claimsDocument = JSON.parse(readFileSync(claimsPath, 'utf8'));
  } catch (error) {
    findings.push(`${CLAIMS_FILE} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, findings, stats, skipped: false };
  }
  if (claimsDocument.version !== 1 || !Array.isArray(claimsDocument.claims)) {
    findings.push(`${CLAIMS_FILE} must have version 1 and a claims array`);
    return { ok: false, findings, stats, skipped: false };
  }

  const headings = headingTexts(securityText);
  const seenIds = new Set();
  for (const [index, claim] of claimsDocument.claims.entries()) {
    const label = `${CLAIMS_FILE} claims[${index}]`;
    if (!claim || typeof claim !== 'object') {
      findings.push(`${label} is not an object`);
      continue;
    }
    const id = typeof claim.id === 'string' ? claim.id : '';
    if (!id) findings.push(`${label} has no id`);
    else if (seenIds.has(id)) findings.push(`${label} repeats id ${id}`);
    else seenIds.add(id);
    stats.claims += 1;

    if (typeof claim.section !== 'string' || !headings.has(claim.section)) {
      findings.push(`${label} (${id || '?'}): section not found in ${SECURITY_DOC}: ${String(claim.section)}`);
    }
    if (!Array.isArray(claim.sources) || claim.sources.length === 0) {
      findings.push(`${label} (${id || '?'}): needs at least one source file`);
    } else {
      for (const source of claim.sources) {
        checkFileRef(root, source, `${label} (${id || '?'}) source`, findings);
      }
    }
    if (!Array.isArray(claim.tests) || claim.tests.length === 0) {
      findings.push(`${label} (${id || '?'}): needs at least one verifying test`);
      continue;
    }
    for (const testRef of claim.tests) {
      if (!testRef || typeof testRef.file !== 'string' || typeof testRef.pattern !== 'string' || !testRef.pattern) {
        findings.push(`${label} (${id || '?'}): each test needs a file and a non-empty pattern`);
        continue;
      }
      const testPath = checkFileRef(root, testRef.file, `${label} (${id || '?'}) test`, findings);
      if (!testPath) continue;
      let pattern;
      try {
        pattern = new RegExp(testRef.pattern);
      } catch (error) {
        findings.push(`${label} (${id || '?'}): invalid test pattern: ${String(error)}`);
        continue;
      }
      if (!pattern.test(readFileSync(testPath, 'utf8'))) {
        findings.push(`${label} (${id || '?'}): verifying test missing in ${testRef.file}: ${testRef.pattern}`);
      }
    }
  }

  return { ok: findings.length === 0, findings, stats, skipped: false };
}

function parseArgs(argv) {
  const options = { root: process.cwd(), help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') options.root = argv[++i] ?? options.root;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

const USAGE = `Usage: node scripts/doc-lint.mjs [--root <dir>]

  --root <dir>  repository root (default cwd)`;

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log(USAGE);
    } else {
      const root = resolve(options.root);
      const result = lintDocs(root);
      if (result.skipped) {
        console.log('PASS  docs lint  (no docs to check)');
      } else {
        const { stats } = result;
        console.log(`Docs lint: ${stats.docs} markdown files, ${stats.links} links, ${stats.paths} code paths, ${stats.claims} security claims`);
        if (result.ok) {
          console.log('PASS  docs lint');
        } else {
          for (const finding of result.findings) console.log(`FAIL  docs lint  ${finding}`);
          console.log('DOCS LINT FAIL');
          process.exitCode = 1;
        }
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
