/**
 * Project-local stdio MCP server for the school help agent
 * (PM final-build task 2026-11-24; docs/decisions.md section 1).
 *
 * Exposes ONLY the school surface and calls the EXISTING module code by
 * import (never shells out, never duplicates tool logic). The tool registry
 * and dispatch live in ./tools.ts (shared with the hosted LLM brain in
 * src/brain/agent.ts); this file owns only the MCP transport. Nothing here
 * (and no imported tool function) may print to stdout except through the
 * returned tool results; secrets are never written to the transport/stderr.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { SCHOOL_TOOLS, callSchoolTool, textResult } from "./tools.js";

const SERVER_NAME = "school";
const SERVER_VERSION = "0.1.0";

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const server = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: SCHOOL_TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema as unknown as Record<string, unknown>,
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = (request.params.arguments ?? {}) as Record<string, unknown>;
  try {
    return await callSchoolTool(name, args);
  } catch (err) {
    // Tool-level failures (cancel, validation refusal, expired session) come
    // back as error results with plain-text messages; nothing secret is in
    // these messages by construction.
    return textResult(errText(err), true);
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
