export interface PageTarget {
  id?: string;
  type?: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

export interface CdpObservation {
  url: string;
  title: string;
  readyState: string;
  hasApp: boolean;
  hasMainBody: boolean;
  railCount: number;
  railLabels: string[];
  loading: boolean;
  initialTitle: string;
  initialActiveIndex: number;
  clicked: boolean;
  clickedLabel: string;
  clickedActive: boolean;
  clickedTitle: string;
  activeIndex: number;
  health: { ok: boolean; status?: number; error?: string };
  api: { ok: boolean; status?: number; hasToken?: boolean; version?: string | null; error?: string | null };
  errors: string[];
  errorCount: number;
}

export interface CdpResult {
  ok: boolean;
  durationMs: number;
  failures: string[];
  observation: CdpObservation | null;
  target: { id: string | null; title: string; url: string } | null;
  stdoutTail: string;
  stderrTail: string;
}

export interface CliOptions {
  exe?: string;
  port?: number;
  timeoutMs?: number;
  report?: string;
  keep: boolean;
  help: boolean;
}

export const EXPECTED_RAIL_COUNT: number;
export const EXPECTED_TITLE: string;

export function pickPageTarget(targets: unknown, port?: number): PageTarget | null;
export function evaluateObservation(obs: CdpObservation | Partial<CdpObservation> | null | undefined): {
  ok: boolean;
  failures: string[];
};
export function parseArgs(argv?: string[]): CliOptions;
export function runCdpCheck(options?: {
  exe?: string;
  port?: number;
  timeoutMs?: number;
  keep?: boolean;
  root?: string;
  log?: (line: string) => void;
}): Promise<CdpResult>;
export function main(argv?: string[]): Promise<number>;
