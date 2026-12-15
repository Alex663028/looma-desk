export interface RuleCounts {
  [rule: string]: number;
}

export interface RatchetEntry {
  file: string;
  rule: string;
  current: number;
  baseline: number;
  stale?: boolean;
}

export interface BaselineDocument {
  version: number;
  debt: Record<string, RuleCounts>;
}

export const BASELINE_FILE: string;
export const RULES_FILE: string;
export const MAX_LINE_LENGTH: number;
export const RULES: string[];
export const TYPECHECK_PROJECTS: string[];

export function analyzeContent(rel: string, text: string): {
  counts: RuleCounts;
  errors: string[];
};

export function collectAllFiles(root: string): string[];
export function collectChangedFiles(root: string, base?: string): string[] | null;
export function affectedTypecheckProjects(changedFiles: string[]): string[];
export function buildDebtMap(root: string, files: string[]): {
  debt: Record<string, RuleCounts>;
  errors: string[];
};
export function diffBaseline(
  debt: Record<string, RuleCounts>,
  baselineDebt?: Record<string, RuleCounts>,
  options?: { includeStale?: boolean; files?: string[] },
): { violations: RatchetEntry[]; ratchet: RatchetEntry[] };
export function scanForbidden(
  root: string,
  files: string[],
  rulesFile?: string,
): { enforced: boolean; findings: string[]; scanned: number };
export function readBaseline(path: string): BaselineDocument;
export function updateBaselineFile(
  root: string,
  baselinePath: string,
  debt: Record<string, RuleCounts>,
  options?: { allFiles?: boolean; files?: string[] },
): { ok: boolean; increases: RatchetEntry[]; path: string; files?: number };
export function runQualityGate(argv?: string[], io?: { log: (line: string) => void }): number;
