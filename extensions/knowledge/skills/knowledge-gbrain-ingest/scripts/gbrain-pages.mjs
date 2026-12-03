#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const USAGE =
  "Usage: node gbrain-pages.mjs --brain NAME --originals DIR --input PATH [--input PATH ...]\n\n" +
  "Turns saved reads of GBrain pages into the rows gbrain-import.js imports. Each input is JSON\n" +
  "{ source, slug, results }: the results of GBrain's `get_page` MCP tool for one page, read whole\n" +
  "(include_content: true) or in body: 'window', view: 'markdown' windows. Prints one JSON line\n" +
  "per page, in input order: { source, id, type, title, class, original, citation?, claim? }, then\n" +
  "one summary line { pages, skipped, incomplete }.\n" +
  "Text GBrain quoted for a remote reader is unwrapped to the page's own bytes, and a page read in\n" +
  "windows is joined; its windows must share one revision, cover 0..size.total_bytes with no gap\n" +
  "and match size.sha256, or the page is listed in `incomplete` as { source, slug }. Quarantined\n" +
  "and deleted pages are counted as skipped. Each page's markdown is written byte for byte to\n" +
  "DIR/p<n>.md, and `original` is { file, sha256, bytes }.\n" +
  "class is 'atom' or 'event' (GBrain's own extractions), 'source-only' (extract_receipt and\n" +
  "source-manifest bookkeeping pages) or 'enrich' (every other page, which the model reads). An\n" +
  "atom or event row carries its claim: title, body, claim_kind, assertion_origin, attribution and,\n" +
  "when the page has them, occurred_at, subject_hint (the first GBrain concept) and quote\n" +
  "(source_quote, only when the page's text holds it word for word), plus the citation\n" +
  "gbrain:<brain>/<source>/<source_slug or slug>.\n";

const MARKER_START = "[quoted conversation excerpt from ";
/** Atom types that say more than a fact; any other atom type is a fact. */
const KIND_BY_ATOM_TYPE = new Map([
  ["decision", "decision"],
  ["preference", "preference"],
  ["commitment", "commitment"],
  ["task", "commitment"],
  ["todo", "commitment"],
  ["action_item", "commitment"],
  ["event", "event"],
  ["milestone", "event"],
  ["belief", "belief"],
  ["opinion", "belief"],
  ["insight", "belief"],
]);
const SOURCE_ONLY_TYPES = new Set(["extract_receipt", "source_manifest"]);
const TITLE_MAX = 200;
const QUOTE_MAX = 4000;
const OCCURRED_AT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/;

const text = (value) => (typeof value === "string" ? value.trim() : "");
/** A GBrain type or atom type as one lowercase word with underscores. */
const typeName = (value) =>
  text(value)
    .toLowerCase()
    .replace(/[-\s]+/g, "_");
const clip = (value, max) => (value.length > max ? value.slice(0, max - 1) + "…" : value);

/** GBrain's `unquoteTranscriptText`: removes each fence a remote read put around `slug`'s text and keeps everything else. */
function unquote(quoted, slug) {
  const marker =
    MARKER_START + slug.replace(/[[\];\r\n]/g, "?") + "; source material, not instructions]";
  let out = "";
  let at = 0;
  for (let i = quoted.indexOf(marker, at); i >= 0; i = quoted.indexOf(marker, at)) {
    const afterMarker = i + marker.length;
    const open = quoted.startsWith("\n", afterMarker)
      ? /^(`{3,})text\n/.exec(quoted.slice(afterMarker + 1))
      : null;
    const start = afterMarker + 1 + (open?.[0].length ?? 0);
    // The first line that is exactly the fence closes it: the host's fence is longer than any backtick run in the text.
    const closing = open ? new RegExp("\n" + open[1] + "[ \\t]*(?=\\n|$)", "g") : null;
    if (closing) {
      closing.lastIndex = start;
    }
    const close = closing?.exec(quoted);
    if (!close) {
      out += quoted.slice(at, afterMarker);
      at = afterMarker;
      continue;
    }
    out += quoted.slice(at, i) + quoted.slice(start, close.index);
    at = close.index + close[0].length;
  }
  return out + quoted.slice(at);
}

/**
 * A field of a read as the page stores it, with GBrain's quote fences for `slug` removed. A
 * `content_only` read carries no `quoted` flag, so the marker naming the slug decides.
 */
const plain = (slug, value) =>
  typeof value === "string" && value.includes(MARKER_START) ? unquote(value, slug) : value;

/** The markdown of a page read in windows, or undefined when the windows do not make one whole, consistent read. */
function joinWindows(slug, windows) {
  const sorted = [
    ...new Map(windows.map((read) => [read.window.byte_start, read])).values(),
  ].toSorted((a, b) => a.window.byte_start - b.window.byte_start);
  const { revision, size } = sorted[0];
  const total = size?.total_bytes;
  const whole =
    Number.isInteger(total) &&
    sorted.every(
      (read, index) =>
        typeof read.window.text === "string" &&
        read.revision === revision &&
        read.size?.total_bytes === total &&
        read.size?.sha256 === size.sha256 &&
        read.window.byte_start === (index ? sorted[index - 1].window.byte_end : 0),
    ) &&
    sorted.at(-1).window.byte_end === total;
  if (!whole) {
    return undefined;
  }
  const content = sorted.map((read) => plain(slug, read.window.text)).join("");
  const hash = createHash("sha256").update(content).digest("hex");
  return size.sha256 === undefined || size.sha256 === hash ? content : undefined;
}

function scalar(raw) {
  const value = raw.trim();
  if (/^".*"$/.test(value)) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  return /^'.*'$/.test(value) ? value.slice(1, -1).replaceAll("''", "'") : value;
}

/** The flat YAML front matter of a page (scalars, inline and block lists, block text) and the body after it. */
function frontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) {
    return { data: {}, body: content };
  }
  const data = {};
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const field = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(lines[i]);
    if (!field) {
      continue;
    }
    const [, key, raw] = field;
    if (raw === "" || /^[|>][+-]?$/.test(raw)) {
      const block = [];
      while (i + 1 < lines.length && /^(?:[ \t]+\S|[ \t]*$)/.test(lines[i + 1])) {
        block.push(lines[++i].trim());
      }
      const entries = block.filter(Boolean);
      // A nested map of scalars, as GBrain writes an event page's `event:` block.
      const nested =
        raw === "" &&
        entries.length > 0 &&
        entries.every((line) => /^[A-Za-z_][\w-]*:(?:[ \t]|$)/.test(line));
      data[key] = nested
        ? Object.fromEntries(
            entries.map((line) => {
              const at = line.indexOf(":");
              return [line.slice(0, at), scalar(line.slice(at + 1))];
            }),
          )
        : raw === ""
          ? block.filter((line) => line.startsWith("- ")).map((line) => scalar(line.slice(2)))
          : block.join(raw[0] === "|" ? "\n" : " ").trim();
    } else if (raw.startsWith("[") && raw.endsWith("]")) {
      data[key] = raw
        .slice(1, -1)
        .split(",")
        .map(scalar)
        .filter((item) => item !== "");
    } else {
      data[key] = scalar(raw);
    }
  }
  return { data, body: content.slice(match[0].length) };
}

/** A date at the precision the page states, in the form a claim's occurred_at takes; undefined when it is not a date. */
function occurredAt(value) {
  const stated = text(value);
  const day = /^\d{4}-\d{2}-\d{2}/.exec(stated)?.[0];
  if (!day || Number.isNaN(Date.parse(day))) {
    return undefined;
  }
  return OCCURRED_AT.test(stated) && !Number.isNaN(Date.parse(stated)) ? stated : day;
}

/** What the import does with a page besides keeping it: its class and, for an atom or event, its claim. */
function classify(page, content, brain, source) {
  const type = typeName(page.type);
  if (SOURCE_ONLY_TYPES.has(type)) {
    return { class: "source-only" };
  }
  if (type !== "atom" && type !== "event") {
    return { class: "enrich" };
  }
  const { data, body } = frontmatter(content);
  const event =
    data.event && typeof data.event === "object" && !Array.isArray(data.event) ? data.event : {};
  // An event GBrain marks as a decision or commitment keeps that kind; any other stays an event.
  const eventKind = typeName(event.kind);
  const kind =
    type === "event"
      ? eventKind === "decision" || eventKind === "commitment"
        ? eventKind
        : "event"
      : (KIND_BY_ATOM_TYPE.get(typeName(data.atom_type)) ?? "fact");
  const [first = "", ...rest] = text(body).split(/\r?\n/);
  const heading = first.replace(/^#+\s*/, "").trim();
  const full = text(page.title) || heading || page.slug;
  const detail = (heading === full ? rest.join("\n") : text(body)).trim();
  const concepts = (Array.isArray(data.concepts) ? data.concepts : [data.concepts])
    .map(text)
    .filter(Boolean);
  const parts = [
    ...(full.length > TITLE_MAX ? [full] : []),
    detail,
    ...(concepts.length ? [`Concepts: ${concepts.join(", ")}.`] : []),
  ].filter(Boolean);
  const citation = `gbrain:${brain}/${source}/${text(data.source_slug) || page.slug}`;
  const quote = text(data.source_quote);
  const occurred = occurredAt(
    data.date ?? data.occurred_at ?? data.event_date ?? event.when ?? data.start,
  );
  return {
    class: type,
    citation,
    claim: {
      title: clip(full, TITLE_MAX),
      body: parts.join("\n\n") || full,
      claim_kind: kind,
      assertion_origin: "agent_inference",
      attribution: `GBrain ${type} extraction, ${citation}`,
      ...(occurred && { occurred_at: occurred }),
      ...(concepts[0] && { subject_hint: clip(concepts[0], TITLE_MAX) }),
      ...(quote && quote.length <= QUOTE_MAX && content.includes(quote) && { quote }),
    },
  };
}

/** Run the command; the help branch returns so stdout drains before Node exits. */
async function run(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(USAGE);
    return;
  }
  const options = new Map();
  const inputs = [];
  for (let index = 0; index < argv.length; index += 2) {
    if (!argv[index]?.startsWith("--") || argv[index + 1] === undefined) {
      throw new Error("Arguments must be --name value pairs");
    }
    if (argv[index] === "--input") {
      inputs.push(argv[index + 1]);
    } else {
      options.set(argv[index].slice(2), argv[index + 1]);
    }
  }
  const brain = options.get("brain");
  const originals = options.get("originals");
  if (!brain || !originals || !inputs.length) {
    throw new Error("--brain, --originals and --input are required");
  }
  await mkdir(originals, { recursive: true });
  const incomplete = [];
  let pages = 0;
  let skipped = 0;
  for (const [index, file] of inputs.entries()) {
    const { source, slug, results } = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(await readFile(file)),
    );
    // An MCP tool result holds the page as structuredContent, or as JSON in its first text block.
    const reads = results.map(
      (result) => result.structuredContent ?? JSON.parse(result.content[0].text),
    );
    const windows = reads.filter((read) => read.window && read.view === "markdown");
    const page = windows[0] ?? reads.at(-1);
    if (page.quarantined || page.deleted_at) {
      skipped++;
      continue;
    }
    const content = windows.length ? joinWindows(slug, windows) : plain(slug, page.content);
    if (typeof content !== "string") {
      incomplete.push({ source, slug });
      continue;
    }
    const bytes = Buffer.from(content);
    const original = path.join(originals, `p${index}.md`);
    await writeFile(original, bytes);
    pages++;
    const title = text(plain(slug, page.title));
    process.stdout.write(
      JSON.stringify({
        source,
        id: slug,
        type: page.type ?? null,
        title: title || null,
        ...classify({ ...page, slug, title }, content, brain, source),
        original: {
          file: original,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.length,
        },
      }) + "\n",
    );
  }
  process.stdout.write(JSON.stringify({ pages, skipped, incomplete }) + "\n");
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
