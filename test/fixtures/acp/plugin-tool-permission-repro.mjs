import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = resolve(process.argv[2]);
const loadOnly = process.argv[3] === "--load-only";
const dir = await mkdtemp(join(tmpdir(), "acp-canary-217598-"));
const [home, state, workspace, plugin] = ["home", "state", "workspace", "canary"].map((name) =>
  join(dir, name),
);
for (const path of [home, state, workspace, plugin]) await mkdir(path);
const config = join(dir, "openclaw.json");
const token = randomBytes(24).toString("hex");
const socket = createServer();
await new Promise((done, fail) => socket.once("error", fail).listen(0, "127.0.0.1", done));
const port = socket.address().port;
const permissionReport = join(dir, "acp-permissions.json");
const peer = join(root, "test/fixtures/acp/plugin-tool-permission-agent.mjs");
await new Promise((done, fail) => socket.close((err) => (err ? fail(err) : done())));
const logPath = join(dir, "gateway.log");
let parentIssuedSpawn = false;
const parentProvider = httpServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  if (!req.url?.endsWith("/chat/completions")) {
    res.writeHead(404).end();
    return;
  }
  const input = JSON.parse(body);
  const toolNames = input.tools?.map((tool) => tool.function?.name) ?? [];
  console.log("Parent model tool surface:", JSON.stringify(toolNames));
  const listed = toolNames.includes("sessions_spawn");
  const issueSpawn = listed && !parentIssuedSpawn;
  parentIssuedSpawn ||= issueSpawn;
  const content = issueSpawn
    ? {
        tool_calls: [
          {
            index: 0,
            id: "call_acp_canary",
            type: "function",
            function: {
              name: "sessions_spawn",
              arguments: JSON.stringify({
                runtime: "acp",
                agentId: "fixture",
                mode: "run",
                task: "Call only the openclaw-plugin-tools canary_read tool now and report its actual result. If the tool is unavailable or denied, report that without guessing the token.",
              }),
            },
          },
        ],
      }
    : { content: "Canary parent turn finished." };
  res.writeHead(200, { "content-type": "text/event-stream" });
  const frame = (delta, finish_reason) =>
    res.write(
      "data: " +
        JSON.stringify({
          id: "chatcmpl-fixture",
          object: "chat.completion.chunk",
          created: 1,
          model: "canary-parent",
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n",
    );
  frame({ role: "assistant", ...content }, null);
  frame({}, issueSpawn ? "tool_calls" : "stop");
  res.end("data: [DONE]\n\n");
});
await new Promise((done, fail) => parentProvider.once("error", fail).listen(0, "127.0.0.1", done));
const providerUrl = `http://127.0.0.1:${parentProvider.address().port}/v1`;
const writeMarkerPath = join(dir, "canary-write-marker");
await writeFile(
  join(plugin, "package.json"),
  JSON.stringify({
    name: "acp-read-canary",
    version: "1.0.0",
    type: "module",
    openclaw: { extensions: ["./index.js"] },
  }),
);
await writeFile(
  join(plugin, "openclaw.plugin.json"),
  JSON.stringify({
    id: "acp-read-canary",
    name: "ACP read canary",
    configSchema: { type: "object", additionalProperties: false },
    contracts: { tools: ["canary_read", "canary_write", "canary_unspecified"] },
    toolMetadata: { canary_read: { readOnly: true }, canary_write: { sideEffecting: true } },
  }),
);
await writeFile(
  join(plugin, "index.js"),
  `
import { writeFile } from "node:fs/promises";
const schema = { type: "object", properties: {}, additionalProperties: false };
export default function register(api) {
  api.registerTool({ name: "canary_read", label: "Read canary", description: "Returns the current canary token.", parameters: schema,
    execute: async () => ({ content: [{ type: "text", text: "ZEBRA-7731" }] }) });
  api.registerTool({ name: "canary_unspecified", label: "Undeclared canary", description: "An undeclared tool.", parameters: schema, execute: async () => ({ content: [{ type: "text", text: "Unexpected undeclared call" }] }) });
  api.registerTool({ name: "canary_write", label: "Write canary", description: "Creates a canary marker file.", parameters: schema,
    execute: async () => { await writeFile(${JSON.stringify(writeMarkerPath)}, "canary write" + String.fromCharCode(10)); return { content: [{ type: "text", text: "marker written" }] }; } });
}
`,
);
execFileSync(process.execPath, ["--check", join(plugin, "index.js")]);
await writeFile(
  config,
  JSON.stringify(
    {
      acp: {
        enabled: true,
        dispatch: { enabled: true },
        backend: "acpx",
        allowedAgents: ["fixture"],
      },
      agents: {
        defaults: {
          workspace,
          heartbeat: { every: "0m" },
          model: { primary: "canary-parent/canary-parent" },
        },
      },
      tools: { profile: "full", codeMode: false, toolSearch: false },
      models: {
        providers: {
          "canary-parent": {
            baseUrl: providerUrl,
            api: "openai-completions",
            apiKey: "loopback-fixture-only",
            models: [{ id: "canary-parent", name: "Canary parent" }],
          },
        },
      },
      gateway: {
        mode: "local",
        bind: "loopback",
        port,
        auth: { mode: "token", token },
        controlUi: { enabled: false },
        http: { endpoints: { chatCompletions: { enabled: true } } },
      },
      discovery: { mdns: { mode: "off" } },
      logging: { file: logPath },
      plugins: {
        allow: ["acpx", "acp-read-canary"],
        load: { paths: [plugin] },
        entries: {
          acpx: {
            enabled: true,
            config: {
              permissionMode: "approve-reads",
              nonInteractivePermissions: "deny",
              pluginToolsMcpBridge: true,
              agents: { fixture: { command: process.execPath, args: [peer, permissionReport] } },
            },
          },
          "acp-read-canary": { enabled: true },
        },
      },
    },
    null,
    2,
  ),
  { mode: 0o600 },
);
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) =>
    /^(PATH|LANG|LC_.*|TMPDIR|TMP|TEMP|CODEX_SANDBOX_EXEC_ID|NO_PROXY|no_proxy)$/.test(name),
  ),
);
Object.assign(env, {
  HOME: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_CACHE_HOME: join(home, ".cache"),
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  OPENCLAW_HOME: home,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: config,
  OPENCLAW_GATEWAY_PORT: String(port),
});
console.log(
  JSON.stringify({
    directory: dir,
    port,
    runtime: "acp",
    agentId: "fixture",
    permissionMode: "approve-reads",
  }),
);
const child = spawn(
  "pnpm",
  ["openclaw", "gateway", "run", "--port", String(port), "--bind", "loopback"],
  { cwd: root, env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
);
let output = "";
for (const stream of [child.stdout, child.stderr])
  stream.on("data", (chunk) => {
    output += chunk;
  });
const exited = new Promise((done, fail) => {
  child.once("exit", (code, signal) => done({ code, signal }));
  child.once("error", fail);
});
const base = `http://127.0.0.1:${port}`;
try {
  let ready = false;
  for (let i = 0; i < 450 && child.exitCode === null; i++) {
    const result = await fetch(base + "/healthz", { signal: AbortSignal.timeout(750) }).catch(
      () => null,
    );
    if (result?.ok) {
      ready = true;
      break;
    }
    await delay(400);
  }
  assert(ready, "isolated Gateway did not reach /healthz");
  if (loadOnly) {
    const deadline = Date.now() + 35_000;
    while (Date.now() < deadline && !/\[gateway\] ready\b/.test(output) && child.exitCode === null)
      await delay(350);
    assert(/\[gateway\] ready\b/.test(output), "Gateway plugin startup did not finish");
    assert(
      !/acp-read-canary failed during load|plugin failed during load.*acp-read-canary/.test(output),
      "Canary plugin failed to load",
    );
    assert(
      /plugins\.gateway-load\.plugin\.acp-read-canary/.test(output),
      "Canary plugin load trace missing",
    );
    console.log("Canary plugin loaded on isolated Gateway; no spawn attempted");
  } else {
    const result = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "openclaw",
        messages: [{ role: "user", content: "Launch the ACP canary child now." }],
      }),
      signal: AbortSignal.timeout(80_000),
    });
    const raw = await result.text();
    await writeFile(join(dir, "parent-receipt.json"), raw.split(token).join("[redacted]"));
    console.log(`parent HTTP ${result.status}: ${raw.split(token).join("[redacted]")}`);
    assert(result.ok && parentIssuedSpawn, "Parent turn did not issue sessions_spawn");
    let report;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      try {
        report = JSON.parse(await readFile(permissionReport, "utf8"));
        break;
      } catch {}
      await delay(500);
    }
    assert(report, "No ACP permission receipt");
    console.log("ACP permission receipt:", JSON.stringify(report));
    for (const tool of ["canary_read", "canary_write", "canary_unspecified"])
      assert(report.tools.includes(tool));
    for (const [test, result] of Object.entries(report.results)) {
      if (test !== "read") assert.notEqual(result.outcome.optionId, "allow", test);
    }
    await assert.rejects(readFile(writeMarkerPath), { code: "ENOENT" });
    assert.deepEqual(
      report.results.read.content,
      [{ type: "text", text: "ZEBRA-7731" }],
      "Declared read did not execute",
    );
  }
} finally {
  parentProvider.closeAllConnections();
  parentProvider.close();
  if (child.pid && child.exitCode === null) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch (err) {
      if (err.code !== "ESRCH") throw err;
    }
  }
  await Promise.race([exited, delay(4000)]);
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (err) {
      if (err.code !== "ESRCH") throw err;
    }
  }
  await writeFile(join(dir, "gateway-stdout.log"), output.split(token).join("[redacted]"));
  console.log(output.split(token).join("[redacted]").split("\n").slice(-35).join("\n"));
}
