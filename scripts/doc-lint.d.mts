export interface DocLintStats {
  docs: number;
  links: number;
  paths: number;
  claims: number;
}

export interface DocLintResult {
  ok: boolean;
  findings: string[];
  stats: DocLintStats;
  skipped: boolean;
}

export const CLAIMS_FILE: string;
export const SECURITY_DOC: string;

export function lintDocs(root?: string): DocLintResult;
