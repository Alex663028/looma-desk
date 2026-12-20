#!/usr/bin/env node
// Zero-dependency compliance gate. No upstream identifiers in this file except
// inside the data file it reads (which is excluded from scanning).
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const RULES_FILE = "docs/compliance/FORBIDDEN-PATTERNS.json";
const TEXT_EXT = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".md", ".txt", ".yaml", ".yml", ".html", ".css", ".sql", ".gitignore", ""]);
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', 'release',
  // Scratch space used by the verification scripts; contains extracted third-party
  // distributions that carry their own licences.
  '.smoke', 'data',
]);

function repoRoot() {
  // scripts/ -> repo root
  return fileURLToPath(new URL("..", import.meta.url));
}

function walk(dir, root, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, root, out);
    else if (st.isFile()) out.push(relative(root, full).split(sep).join("/"));
  }
  return out;
}

function globToRegex(pattern) {
  const parts = pattern.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp("^" + parts.join(".*") + "$", "i");
}

export function runComplianceCheck(root = repoRoot()) {
  const findings = [];
  const rules = JSON.parse(readFileSync(join(root, RULES_FILE), "utf8"));
  const excluded = new Set(rules.excludedFromScan || []);
  const forbidden = (rules.forbiddenPatterns || []).map((p) => new RegExp(p, "i"));

  // 1. required files
  for (const f of rules.requiredFiles || []) {
    if (!existsSync(join(root, f))) findings.push(`MISSING REQUIRED FILE: ${f}`);
  }

  // 2. scan all text files
  const files = walk(root, root).filter((f) => !excluded.has(f));
  let scanned = 0;
  for (const f of files) {
    const ext = f.includes(".") ? f.slice(f.lastIndexOf(".")) : "";
    if (!TEXT_EXT.has(ext)) continue;
    let text;
    try { text = readFileSync(join(root, f), "utf8"); } catch { continue; }
    scanned++;
    for (const re of forbidden) {
      const m = re.exec(text);
      if (m) {
        const line = text.slice(0, m.index).split("\n").length;
        findings.push(`FORBIDDEN IDENTIFIER in ${f}:${line} -> "${m[0]}" (pattern /${re.source}/i)`);
        break;
      }
    }
  }

  // 3. dependency policy
  let pkg = {};
  try { pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")); } catch (e) {
    findings.push(`CANNOT READ package.json: ${e.message}`);
  }
  const declared = new Set();
  for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const name of Object.keys(pkg[section] || {})) declared.add(name);
  }
  for (const name of declared) {
    for (const bad of rules.forbiddenDependencies || []) {
      if (globToRegex(bad).test(name)) findings.push(`FORBIDDEN DEPENDENCY: ${name}`);
    }
    const lic = (rules.dependencyLicenses || {})[name];
    if (!lic) findings.push(`UNATTESTED DEPENDENCY (add license to rules): ${name}`);
    else if (!(rules.allowedLicenses || []).includes(lic)) findings.push(`NON-PERMISSIVE LICENSE for ${name}: ${lic}`);
  }

  // 4. license file sanity
  const lic = existsSync(join(root, "LICENSE")) ? readFileSync(join(root, "LICENSE"), "utf8") : "";
  if (lic && !/Apache License|MIT License/i.test(lic)) findings.push("LICENSE file does not look like a permissive license");

  // 5. agent catalogue policy
  //
  // The store installs external CLIs on the user's machine. Installing is not
  // redistribution, but a catalogue entry is an endorsement, and pointing people at a
  // runtime whose licence forbids commercial redistribution would put the product in
  // the middle of someone else's contract. The shipped catalogue therefore may not
  // name a forbidden package; a person can still add their own local file.
  const catalogFile = join(root, "src", "core", "agents", "catalog.ts");
  let catalogEntries = 0;
  if (existsSync(catalogFile)) {
    const catalogSource = readFileSync(catalogFile, "utf8");
    for (const match of catalogSource.matchAll(/packageName:\s*'([^']+)'/g)) {
      catalogEntries += 1;
      for (const bad of rules.forbiddenDependencies || []) {
        if (globToRegex(bad).test(match[1])) findings.push(`FORBIDDEN AGENT CATALOG ENTRY: ${match[1]}`);
      }
    }
  }

  return {
    ok: findings.length === 0,
    scanned,
    declaredDependencies: [...declared].sort(),
    catalogEntries,
    findings,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const r = runComplianceCheck();
  const deps = r.declaredDependencies.length;
  console.log(
    `Compliance gate: scanned ${r.scanned} files, ${deps} declared dependencies, `
    + `${r.catalogEntries} built-in agent catalog entries`,
  );
  if (r.ok) console.log("PASS — no forbidden identifiers, no forbidden/unattested dependencies, all required files present");
  else {
    console.log(`FAIL — ${r.findings.length} finding(s):`);
    for (const f of r.findings) console.log("  - " + f);
  }
  process.exitCode = r.ok ? 0 : 1;
}
