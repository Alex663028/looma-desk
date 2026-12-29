export const FUSE_SENTINEL: string;
export const FUSE_V1_NAMES: string[];
export const REQUIRED_DISABLED: string[];
export function readFuseWire(buffer: Buffer): { version: number; length: number; wire: Record<string, string> } | null;
export function checkFuses(exePath: string): { ok: boolean; detail: string; wire?: Record<string, string> };
