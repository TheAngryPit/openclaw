import { Type } from "typebox";
import { expect, it } from "vitest";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { createPluginToolsMcpServer } from "./plugin-tools-serve.js";
import { createMcpConnection } from "./tools-mcp.test-support.js";

it("lists only explicitly read-only plugin tools with the MCP read-only hint", async () => {
  const createTool = (name: string): AnyAgentTool => ({
    name,
    label: name,
    description: name,
    parameters: Type.Object({}),
    execute: async () => ({ content: [], details: {} }),
  });
  const read = createTool("canary_read");
  const write = createTool("canary_write");
  const unspecified = createTool("canary_unspecified");
  const tools = [read, write, unspecified];
  const owner = { pluginId: "read-canary", optional: false };
  setPluginToolMeta(read, { ...owner, readOnly: true });
  setPluginToolMeta(write, { ...owner, sideEffecting: true });
  setPluginToolMeta(unspecified, owner);
  const mcp = createMcpConnection(createPluginToolsMcpServer({ tools }));
  try {
    await mcp.connect();
    const listed = await mcp.client.listTools();
    expect(listed.tools.map(({ name, annotations }) => [name, annotations?.readOnlyHint])).toEqual([
      ["canary_read", true],
      ["canary_write", undefined],
      ["canary_unspecified", undefined],
    ]);
  } finally {
    await mcp.close();
  }
});
