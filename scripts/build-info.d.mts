export interface BuildInfo {
  schema: number;
  product: string;
  version: string;
  commit: string | null;
  tree: string | null;
  dirty: boolean | null;
  statusHash: string | null;
  builtAt: string;
}

export const BUILD_INFO_SCHEMA: number;

export function collectBuildInfo(options?: {
  root?: string;
  requireClean?: boolean;
}): BuildInfo;

export function writeBuildInfo(options?: {
  root?: string;
  out?: string;
  requireClean?: boolean;
}): { path: string; info: BuildInfo };
