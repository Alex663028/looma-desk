import type { Server } from 'node:http';
import type { NodeConfig } from './config.mjs';

export const NODE_VERSION: string;
export const PROTOCOL_VERSION: string;
export interface NodeServerHandle {
  server: Server;
  listen(): Promise<{ address: string; port: number }>;
  close(): Promise<void>;
}
export function createNodeServer(config: NodeConfig): NodeServerHandle;
