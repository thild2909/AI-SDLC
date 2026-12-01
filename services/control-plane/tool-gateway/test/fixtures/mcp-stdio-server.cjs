// Minimal MCP server over stdio used by test/mcp.test.ts (spawned as a child process; no network).
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod/v4');

const server = new McpServer({ name: 'stdio-fixture', version: '1.2.3' });
server.registerTool('echo', {
  description: 'Echo text back',
  inputSchema: { text: z.string() },
  annotations: { readOnlyHint: true, openWorldHint: false },
}, async ({ text }) => ({ content: [{ type: 'text', text: `echo:${text}` }] }));

server.connect(new StdioServerTransport()).catch((e) => { process.stderr.write(String(e)); process.exit(1); });
