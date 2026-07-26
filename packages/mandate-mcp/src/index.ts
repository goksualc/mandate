#!/usr/bin/env node
// MANDATE MCP server entrypoint.
//
// Runs exclusively over stdio: stdout is reserved for MCP protocol frames,
// so ALL diagnostics go to stderr via console.error. Never console.log.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { MandateClient } from "@0xgks/mandate-sdk";
import { loadConfig } from "./config.js";
import { registerTools } from "./tools.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const mandate = new MandateClient(config.client);

  const server = new McpServer({ name: "mandate-mcp", version: "0.1.0" }, { capabilities: { tools: {} } });
  registerTools(server, mandate, config);

  const transport = new StdioServerTransport();
  await server.connect(transport);

  console.error(`[mandate-mcp] ready on stdio — agentId=${config.client.agentId} auction=${config.client.auctionAddress}`);
}

main().catch((e) => {
  console.error("[mandate-mcp] fatal startup error:", e instanceof Error ? e.message : e);
  process.exit(1);
});
