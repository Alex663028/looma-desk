export const COVERAGE_ARGS: string[];
export function parseTestSummary(output: string): {
  tests?: number;
  pass?: number;
  fail: number;
  skipped?: number;
  cancelled?: number;
} | null;
export function isEmptyCoverageComplaint(output: string): boolean;
export function shouldRetryCoverage(exitCode: number, output: string): boolean;
export function runCoverage(root?: string): Promise<number>;
