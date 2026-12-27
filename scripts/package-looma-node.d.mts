export const PACKAGE_FILES: string[];
export function nodeVersion(): string;
export function buildTarball(nodeDir: string, version: string): Buffer;
export function packageLoomaNode(outDir: string): { name: string; sha: string; bytes: number; version: string };
