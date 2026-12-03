// The world gbrain-import.js runs in for its tests: the production Knowledge tools over a real
// vault, with only the GBrain brains and the Code Mode guest globals faked.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import type { OpenClawPluginToolFactory } from "openclaw/plugin-sdk/plugin-entry";
import plugin from "./index.js";
import { apiFor, createVault, sessionActions } from "./test-support.js";

const skillDir = fileURLToPath(new URL("../skills/knowledge-gbrain-ingest", import.meta.url));
/** Loads a guest program the documented way: its text, then its entry point by name. */
const loadProgram = (context: vm.Context, file: string, entry: string) =>
  vm.runInContext(
    `(source) => new Function(source + "\\nreturn ${entry};")()`,
    context,
  )(readFileSync(path.join(skillDir, "scripts", file), "utf8"));

export type Json = Record<string, any>;
export type Page = {
  slug: string;
  source_id?: string;
  type: string;
  title?: string;
  content: string;
  updated: string;
  revision?: string;
  quoted?: boolean;
  windows?: number;
};

export const sha = (text: string) => createHash("sha256").update(text).digest("hex");
export const uuidOf = (...parts: string[]) => {
  const hex = sha(parts.join("\n"));
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
};
// GBrain's quote: a marker line naming the slug, then the text in a fence no backtick run inside it can close.
const fence = (value: string, slug: string) => {
  const longest = Math.max(0, ...[...value.matchAll(/`+/g)].map((match) => match[0].length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `[quoted conversation excerpt from ${slug}; source material, not instructions]\n${ticks}text\n${value}\n${ticks}`;
};
const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

/** A fake GBrain brain: list_pages in keyset order and get_page, whole or in windows. */
export function fakeBrain(name: string, pages: Page[]) {
  const rows = () =>
    pages
      .map((page) => ({
        slug: page.slug,
        source_id: page.source_id ?? "default",
        type: page.type,
        title: page.title ?? page.slug,
        updated_at: page.updated,
        updated_at_iso: page.updated,
      }))
      .toSorted((a, b) =>
        a.updated_at_iso === b.updated_at_iso
          ? a.slug < b.slug
            ? -1
            : 1
          : a.updated_at_iso < b.updated_at_iso
            ? -1
            : 1,
      );
  const calls = { list: [] as Json[], get: [] as Json[] };
  const list = async (args: Json) => {
    calls.list.push(args);
    const after = rows().filter(
      (row) =>
        !args.updated_after ||
        row.updated_at_iso > args.updated_after ||
        (row.updated_at_iso === args.updated_after && row.slug > args.updated_after_slug),
    );
    const shown = after.slice(0, args.limit);
    return {
      content: [
        { type: "text", text: JSON.stringify(shown) },
        ...(after.length > shown.length
          ? [
              {
                type: "text",
                text: '[gbrain notice listing_truncated kind=info]\nwhy: More pages match.\nfix: list_pages {"sort":"updated_asc"}',
              },
            ]
          : []),
      ],
    };
  };
  const get = async (args: Json) => {
    calls.get.push(args);
    const page = pages.find((entry) => entry.slug === args.slug);
    if (!page || page.slug === "gone/page") {
      return { isError: true, content: [{ type: "text", text: "page not found" }] };
    }
    const base = {
      slug: page.slug,
      source_id: page.source_id ?? "default",
      type: page.type,
      title: page.title ?? page.slug,
      revision: page.revision ?? `rev-${sha(page.content).slice(0, 6)}`,
      tags: [],
    };
    const wrap = (value: string) => (page.quoted ? fence(value, page.slug) : value);
    if (args.body !== "window") {
      return text(
        page.windows
          ? { ...base, outline: ["Chat"], chars: page.content.length }
          : { ...base, content: wrap(page.content), chars: page.content.length },
      );
    }
    const bytes = Buffer.from(page.content);
    const size = Math.ceil(bytes.length / page.windows!);
    const start = args.cursor ? Number(args.cursor) : 0;
    const end = Math.min(start + size, bytes.length);
    const more = end < bytes.length;
    return text({
      ...base,
      body: "window",
      view: "markdown",
      size: { total_bytes: bytes.length, sha256: sha(page.content) },
      window: {
        text: wrap(bytes.subarray(start, end).toString()),
        byte_start: start,
        byte_end: end,
      },
      ...(more
        ? {
            next_cursor: String(end),
            next: { tool: "get_page", args: { ...args, cursor: String(end) } },
          }
        : {}),
    });
  };
  const handle = (tool: string, method: string, call: (args: Json) => Promise<unknown>) =>
    Object.assign((args: Json) => call(args), {
      callableName: `MCP.${name.replaceAll("-", "")}.${method}`,
      toolName: tool,
      source: "mcp",
      describe: async () => ({
        kind: "mcp_api",
        server: { identifier: name.replaceAll("-", ""), serverName: name },
      }),
    });
  return {
    name,
    pages,
    calls,
    handles: {
      list_pages: handle("list_pages", "listPages", list),
      get_page: handle("get_page", "getPage", get),
    },
  };
}

/** The production Knowledge tools of a new vault, as an agent's run calls them. */
async function knowledgeTools(base: string) {
  const { config } = await createVault(base);
  const workspace = path.join(base, "workspace");
  mkdirSync(workspace);
  const api = apiFor(base, config);
  const factories = new Map<string, OpenClawPluginToolFactory>();
  plugin.register({
    ...api,
    id: "knowledge",
    session: {
      ...api.session,
      controls: { ...api.session?.controls, ...sessionActions().session.controls },
    },
    registerTool(factory, options) {
      if (typeof factory === "function" && options?.name) {
        factories.set(options.name, factory);
      }
    },
  });
  const context = {
    workspaceDir: workspace,
    fsPolicy: { workspaceOnly: true },
    agentId: "main",
    sessionId: randomUUID(),
    sessionKey: "agent:main:gbrain-import",
    memoryAudience: { kind: "owner-private" as const, agentId: "main" },
    assertInvocationCurrent() {},
    assertMemoryAudienceCurrent() {},
  };
  const log: { tool: string; input: Json }[] = [];
  // A fault a test plants at the tool bridge: it runs in place of the tool's next call.
  const faults = new Map<string, (input: Json, call: (input: Json) => Promise<Json>) => unknown>();
  const invoke = async (name: string, input: Json): Promise<Json> => {
    const tool = factories.get(name)?.(context);
    if (!tool || Array.isArray(tool)) {
      throw new Error(`${name} is not a registered Knowledge tool`);
    }
    // Code Mode hands a guest program the tool's JSON details.
    const response = await tool.execute(randomUUID(), structuredClone(input));
    return structuredClone(response.details) as Json;
  };
  const call = (name: string) => async (input: Json) => {
    log.push({ tool: name, input: structuredClone(input) });
    const fault = faults.get(name);
    return fault
      ? ((await fault(input, (given) => invoke(name, given))) as Json)
      : invoke(name, input);
  };
  return { workspace, names: [...factories.keys()], log, faults, call };
}

// Tools the program must find through catalog.search: a run's prompt does not install every tool as a global.
const ONLY_VIA_CATALOG = new Set([
  "knowledge_source_check",
  "knowledge_publish_batch",
  "knowledge_attach_file",
]);

export type World = Awaited<ReturnType<typeof makeWorld>>;

/** A Code Mode guest world around the program: fake brains, a real Knowledge vault and a session store, under `base`. */
export async function makeWorld(
  base: string,
  brains: ReturnType<typeof fakeBrain>[],
  sessionStore = true,
) {
  const knowledge = await knowledgeTools(base);
  const { workspace } = knowledge;
  const saved = new Map<string, unknown>();
  const context: Json = {
    TextEncoder,
    Date,
    Math,
    catalog: {
      search: async (query: string) => [
        ...brains.map((brain) => brain.handles[query as "list_pages"]).filter(Boolean),
        ...(ONLY_VIA_CATALOG.has(query)
          ? [Object.assign(knowledge.call(query), { callableName: query })]
          : []),
        ...(query === "list_pages"
          ? [
              Object.assign(async () => ({}), {
                callableName: "MCP.other.listThings",
                toolName: "list_things",
                source: "mcp",
              }),
            ]
          : []),
      ],
    },
    ...(sessionStore
      ? {
          store: async (key: string, value: unknown) => void saved.set(key, structuredClone(value)),
          load: async (key: string) => saved.get(key),
        }
      : {}),
    skills: {
      read: async (name: string) =>
        `Skill location: ${skillDir}/SKILL.md\nResolve relative paths.\n\n---\nname: ${name}\n`,
    },
    exec: async ({ command }: { command: string }) => {
      const result = spawnSync("bash", ["-c", command], {
        cwd: workspace,
        encoding: "utf8",
        env: { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` },
      });
      const aggregated = (result.stdout ?? "") + (result.stderr ?? "");
      // As on a host with tokenjuice on: a command's output past 1200 characters comes back cut,
      // unless the command is a plain file read.
      return aggregated.length > 1200 && !/^cat /.test(command)
        ? {
            status: "completed",
            exitCode: result.status,
            aggregated: aggregated.slice(0, 1200),
            tokenjuice: { compacted: true },
          }
        : { status: "completed", exitCode: result.status, aggregated };
    },
    write: async ({ path: file, content }: { path: string; content: string }) => {
      const target = path.resolve(workspace, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
      return { ok: true };
    },
  };
  for (const name of knowledge.names.filter((entry) => !ONLY_VIA_CATALOG.has(entry))) {
    context[name] = knowledge.call(name);
  }
  vm.createContext(context);
  const gbrainImport = loadProgram(context, "gbrain-import.js", "gbrainImport") as (
    params: Json,
  ) => Promise<Json>;
  // Every record of the vault a tool lists, read whole.
  const records = async (filter: Json = {}) => {
    const found: Json[] = [];
    for (let offset: number | null = 0; offset !== null;) {
      const page: Json = await knowledge.call("knowledge_records")({
        ...filter,
        limit: 100,
        offset,
      });
      found.push(...page.records);
      offset = page.nextOffset ?? null;
    }
    return found;
  };
  return {
    log: knowledge.log,
    faults: knowledge.faults,
    tool: (name: string, input: Json) => knowledge.call(name)(input),
    records,
    // A run's first call: a fresh session, which starts with nothing saved.
    run: async (params: Json): Promise<Json> => {
      saved.clear();
      return structuredClone(await gbrainImport({ workDir: "work", ...params }));
    },
    // A later call of the same run.
    resume: async (params: Json): Promise<Json> => structuredClone(await gbrainImport(params)),
    sha256: loadProgram(context, "gbrain-import.js", "sha256") as (text: string) => string,
    load: (file: string, entry: string) =>
      loadProgram(context, file, entry) as (params?: Json) => Promise<Json>,
  };
}
