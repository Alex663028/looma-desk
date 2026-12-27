export interface NodeConfig {
  listen: { host: string; port: number };
  token: string;
  dataDir: string;
  ipAllowlist: string[];
  tools: Record<string, boolean>;
  files: { root: string; maxReadBytes: number; maxWriteBytes: number };
  schedule: {
    commands: Record<string, { command: string; fixedArgs: string[]; allowExtraArgs: boolean }>;
    maxJobs: number;
  };
  ha: { baseUrl: string; token: string };
  audit: { maxBytes: number };
}
export class NodeConfigError extends Error {}
export function defaultConfig(): NodeConfig;
export function initConfig(path: string): NodeConfig;
export function validateConfig(raw: unknown, configDir: string): NodeConfig;
export function loadConfig(path: string): NodeConfig;
