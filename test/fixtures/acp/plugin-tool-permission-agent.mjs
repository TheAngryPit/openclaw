// Synthetic ACP peer: model-free, but uses the real managed MCP subprocess and ACPX decision.
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const [reportFile] = process.argv.slice(2);
const sessions = new Map();
const bridge = "openclaw-plugin-tools";
const key = "openclaw/pluginToolPermission";

agent()
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { mcpCapabilities: {} },
    authMethods: [],
  }))
  .onRequest(methods.agent.session.new, ({ params: { mcpServers } }) => {
    const sessionId = randomUUID();
    sessions.set(
      sessionId,
      mcpServers.find((server) => server.name === bridge),
    );
    return { sessionId };
  })
  .onRequest(methods.agent.session.prompt, async ({ client, params: { sessionId } }) => {
    const server = sessions.get(sessionId);
    const transport = new StdioClientTransport({
      command: server.command,
      args: server.args,
      env: {
        ...process.env,
        ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
      },
      stderr: "ignore",
    });
    const mcp = new Client({ name: "permission-canary", version: "1" });
    await mcp.connect(transport);
    try {
      const listed = await mcp.listTools();
      const lookup = (name) => listed.tools.find((tool) => tool.name === name)?._meta?.[key];
      const read = lookup("canary_read");
      const results = {};
      for (const [test, toolName, source, proof, promptRequired] of [
        ["read", "canary_read", bridge, read, false],
        ["write", "canary_write", bridge, lookup("canary_write"), false],
        ["undeclared", "canary_unspecified", bridge, lookup("canary_unspecified"), false],
        ["otherServer", "canary_read", "other-server", read, false],
        ["wrongTool", "canary_write", bridge, read, false],
        ["forcedPrompt", "canary_read", bridge, read, true],
        ["invalidProof", "canary_read", bridge, "A".repeat(43), false],
      ]) {
        const { outcome } = await client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: {
            toolCallId: test,
            kind: "other",
            title: "Opaque canary tool",
            _meta: { [key]: { server: source, toolName, proof, promptRequired } },
          },
          options: [
            { optionId: "allow", kind: "allow_once", name: "Allow once" },
            { optionId: "deny", kind: "reject_once", name: "Deny" },
          ],
        });
        const allowed = outcome.outcome === "selected" && outcome.optionId === "allow";
        const called = allowed ? await mcp.callTool({ name: toolName, arguments: {} }) : undefined;
        results[test] = {
          outcome,
          ...(called ? { content: called.content, isError: called.isError ?? false } : {}),
        };
      }
      await writeFile(
        reportFile,
        JSON.stringify({ tools: listed.tools.map(({ name }) => name), results }, null, 2),
      );
    } finally {
      await mcp.close();
    }
    return { stopReason: "end_turn" };
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
