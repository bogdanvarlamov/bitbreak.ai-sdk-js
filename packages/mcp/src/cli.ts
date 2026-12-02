#!/usr/bin/env node
// bitbreak-mcp (also `bitbreak mcp`): a stdio MCP server for a running bitbreak daemon.
import path from 'node:path';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DaemonClient, isMainModule } from '@bitbreak/daemon';
import { createMcpServer } from './server.js';

const HELP = `bitbreak-mcp [--data-dir <dir>] [--types a,b] [--files-dir <dir>]

Runs an MCP server on stdio for the bitbreak daemon that uses <dir> (default: BITBREAK_DATA_DIR or
./bitbreak-data). The daemon must already be running. --types sets the worker types used when a
worker tool is called without them. Binary results are written to --files-dir
(default: <data dir>/mcp-files).`;

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'data-dir': { type: 'string' },
      types: { type: 'string' },
      'files-dir': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.error(HELP);
    return;
  }
  const dataDir = path.resolve(values['data-dir'] || process.env.BITBREAK_DATA_DIR || './bitbreak-data');
  let client: DaemonClient;
  try {
    client = new DaemonClient({ dataDir });
    await client.request('GET', 'health');
  } catch (e: any) {
    // stdout is the MCP channel, so diagnostics go to stderr.
    console.error(`bitbreak-mcp: ${e.message}`);
    process.exit(1);
  }
  const mcp = createMcpServer({
    client,
    filesDir: path.resolve(values['files-dir'] || path.join(dataDir, 'mcp-files')),
    defaultTypes: (values.types || process.env.BITBREAK_MCP_TYPES || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  });
  const transport = new StdioServerTransport();
  const shutdown = () => {
    mcp.close().finally(() => process.exit(0));
  };
  process.stdin.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await mcp.server.connect(transport);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`bitbreak-mcp: ${e.message}`);
    process.exit(1);
  });
}
