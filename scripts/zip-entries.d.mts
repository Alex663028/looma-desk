export interface ZipEntry {
  name: string;
  kind: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  method: number;
  compressedSize: number;
  localOffset: number;
}

export function readZipEntries(filePath: string): ZipEntry[];
export function readZipEntryNames(filePath: string): string[];
export function readZipEntryBytes(filePath: string, entryName: string, options?: { maxBytes?: number }): Buffer;
