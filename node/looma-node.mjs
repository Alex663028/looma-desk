#!/usr/bin/env node
// looma-node: turn an always-on machine into a governable remote MCP node.
//
// Usage:
//   node looma-node.mjs --init [--config <path>]   create a config, print the token once
//   node looma-node.mjs [--config <path>]          run the daemon
//
// Zero dependencies; Node 18 or newer. See README.md for the security model.
import { resolve } from 'node:path';
import { NodeConfigError, initConfig, loadConfig } from './lib/config.mjs';
import { NODE_VERSION, createNodeServer } from './lib/server.mjs';

function parseArgs(argv) {
  const options = { init: false, config: 'looma-node.json' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--init') options.init = true;
    else if (arg === '--config' && argv[index + 1]) {
      options.config = argv[index + 1];
      index += 1;
    } else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new NodeConfigError(`unknown argument: ${arg}`);
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('usage: looma-node [--init] [--config <path>]');
    return;
  }
  const configPath = resolve(options.config);
  if (options.init) {
    const config = initConfig(configPath);
    console.log(`config written to ${configPath}`);
    console.log('');
    console.log('Bearer token (shown once, store it like a password):');
    console.log(`  ${config.token}`);
    console.log('');
    console.log(`Listening will default to ${config.listen.host}:${config.listen.port} with only the system tool group on.`);
    console.log('Edit the config to enable files/schedule/ha, then run without --init.');
    console.log('In looma, add an HTTP MCP server with this URL and an Authorization: Bearer <token> header.');
    return;
  }

  const config = loadConfig(configPath);
  if (config.listen.host === '0.0.0.0' || config.listen.host === '::') {
    console.error('warning: listening on all interfaces. Keep this node on a trusted network (LAN or VPN such as Tailscale);');
    console.error('never expose it directly to the public internet. The bearer token is the only credential.');
  }
  const node = createNodeServer(config);
  const address = await node.listen();
  const groups = Object.entries(config.tools).filter(([, on]) => on).map(([group]) => group).join(', ');
  console.log(`looma-node ${NODE_VERSION} listening on http://${address.address}:${address.port}/mcp (tool groups: ${groups})`);

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(`received ${signal}, shutting down`);
    await node.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error(`looma-node: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
