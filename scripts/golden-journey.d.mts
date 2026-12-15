export interface GoldenCheck {
  id: string;
  name: string;
  ok: boolean;
  detail: string;
}

export interface GoldenSummary {
  agents: number;
  groups: number;
  agentReplies: number;
  messages: number;
  tokensIn: number;
  tokensOut: number;
  backupSchema: string | null;
  backupPath: string | null;
}

export interface GoldenResult {
  ok: boolean;
  durationMs: number;
  checks: GoldenCheck[];
  failures: string[];
  summary: GoldenSummary;
}

export interface GoldenCliOptions {
  report?: string;
  keep: boolean;
  help: boolean;
}

export const ROOT: string;

export function parseArgs(argv?: string[]): GoldenCliOptions;
export function runGoldenJourney(options?: {
  keep?: boolean;
  log?: (line: string) => void;
}): Promise<GoldenResult>;
export function main(argv?: string[]): Promise<number>;
