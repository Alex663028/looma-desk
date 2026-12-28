export function verifyLoomaNode(nodeDir?: string): {
  version: string;
  name: string;
  bytes: number;
  sha: string;
  modules: number;
  shellChecked: number;
  hooks: number;
};
