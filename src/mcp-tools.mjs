// Author: John Plummer | Student ID: 28425700
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { agents } from './orchestrator.mjs';

/**
 * Connect to the agent MCP server over stdio, discover its tools, and close the session.
 * Tool discovery is a protocol request only: it makes no LLM calls and uses no tokens.
 */
export async function listAgentTools(config) {
  const client = new Client({ name: 'ai-coder-tool-browser', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))],
    stderr: 'ignore',
    env: { OLLAMA_BASE_URL: config.ollamaBaseUrl, OLLAMA_MODEL: config.model },
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const server = client.getServerVersion();
    return {
      server: { name: server?.name, version: server?.version, transport: 'stdio' },
      pattern: 'Sequential pipeline coordinated by the host, which is the MCP client',
      agents: agents.map((agent, index) => {
        const tool = tools.find(item => item.name === agent.tool);
        return {
          order: index + 1,
          role: agent.name,
          tool: agent.tool,
          available: Boolean(tool),
          description: tool?.description ?? '',
          inputs: Object.keys(tool?.inputSchema?.properties ?? {}),
        };
      }),
    };
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}
