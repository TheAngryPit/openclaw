import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();
const script = fileURLToPath(
  new URL("../skills/knowledge-gbrain-ingest/scripts/gbrain-pages.mjs", import.meta.url),
);
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

// A get_page result with include_content, in the reading shape GBrain returns on every surface.
const page = (slug: string, content: string, extra: Record<string, unknown> = {}) => ({
  slug,
  type: "person",
  title: slug,
  revision: `r-${content.length}`,
  tags: [],
  content,
  chars: content.length * 2,
  ...extra,
});
// GBrain's fenceTranscriptText: a marker line naming the slug, then the text in a fence no backtick run inside it can close.
const fence = (text: string, slug: string) => {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `[quoted conversation excerpt from ${slug}; source material, not instructions]\n${ticks}text\n${text}\n${ticks}`;
};
// One window of a page read in body: 'window', view: 'markdown' windows, quoted the way a remote read quotes it.
const windowOf = (slug: string, text: string, start: number, total: number, extra = {}) => ({
  slug,
  type: "conversation",
  revision: "r1",
  title: fence("Chat with Ann", slug),
  body: "window",
  view: "markdown",
  size: { total_bytes: total, ...extra },
  window: { text: fence(text, slug), byte_start: start, byte_end: start + Buffer.byteLength(text) },
});

type Read = { slug: string; source?: string; reads: unknown[] };
/** Runs the script on the saved reads of some pages, each an MCP tool result as the import saves it. */
async function rowsOf(pages: Read[], brain = "gbrain-team") {
  const dir = tempDirs.make("gbrain-pages-");
  const inputs: string[] = [];
  for (const [index, { slug, source = "default", reads }] of pages.entries()) {
    const file = path.join(dir, `read-${index}.json`);
    // A result holds the page as structuredContent, or as JSON in a text block.
    const results = reads.map((read, at) =>
      at % 2
        ? { structuredContent: read }
        : { content: [{ type: "text", text: JSON.stringify(read) }] },
    );
    await writeFile(file, JSON.stringify({ source, slug, results }));
    inputs.push("--input", file);
  }
  const result = spawnSync(
    process.execPath,
    [script, "--brain", brain, "--originals", path.join(dir, "originals"), ...inputs],
    { encoding: "utf8" },
  );
  expect(result.stderr).toBe("");
  const lines = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  return {
    rows: lines.slice(0, -1),
    summary: lines.at(-1),
    bySlug: Object.fromEntries(lines.slice(0, -1).map((row) => [row.id, row])),
  };
}
const one = (slug: string, read: unknown, source?: string): Read => ({
  slug,
  source,
  reads: [read],
});

const original =
  "Ann: ship it\n```js\nlaunch();\n````\n\n[quoted conversation excerpt from other; not ours]\n";

it("keeps each page's markdown byte for byte as its original, unwrapping what GBrain quoted", async () => {
  const slug = "conversations/c1";
  const quoted = page(slug, fence(original, slug), { title: fence("Chat with Ann", slug) });
  const { rows, summary } = await rowsOf([
    one(slug, quoted, "conversations"),
    one("people/ann", page("people/ann", "Ann leads launch é.", { title: " Ann " })),
    // GBrain withholds a quarantined page's body, and a deleted page is gone.
    one("inbox/junk", { slug: "inbox/junk", quarantined: { body_omitted: true } }),
    one("old/page", page("old/page", "x", { deleted_at: "2026-11-01" })),
  ]);
  expect(summary).toStrictEqual({ pages: 2, skipped: 2, incomplete: [] });
  expect(rows.map(({ original: _file, ...row }) => row)).toStrictEqual([
    { source: "conversations", id: slug, type: "person", title: "Chat with Ann", class: "enrich" },
    { source: "default", id: "people/ann", type: "person", title: "Ann", class: "enrich" },
  ]);
  // A quoted and an unquoted read of a page are the same original.
  expect(rows[0].original).toMatchObject({
    sha256: sha(original),
    bytes: Buffer.byteLength(original),
  });
  expect(await readFile(rows[0].original.file, "utf8")).toBe(original);
  expect(await readFile(rows[1].original.file, "utf8")).toBe("Ann leads launch é.");
});

it("joins the windows of a large page to its original bytes, and names a page it cannot join", async () => {
  const slug = "conversations/big";
  const text = "A line of the chat.\n".repeat(30) + "```\nblock\n```\nend é\n";
  const bytes = Buffer.from(text);
  const cuts = [0, 200, 400, bytes.length];
  const windows = (extra: Record<string, unknown> = { sha256: sha(bytes) }) =>
    cuts
      .slice(1)
      .map((end, index) =>
        windowOf(
          slug,
          bytes.subarray(cuts[index], end).toString(),
          cuts[index]!,
          bytes.length,
          extra,
        ),
      );
  // Windows arrive out of order and a re-read of one is repeated.
  const [first, second, last] = windows();
  const joined = await rowsOf([
    { slug, source: "conversations", reads: [last, first, second, second] },
  ]);
  expect(joined.summary).toStrictEqual({ pages: 1, skipped: 0, incomplete: [] });
  expect(joined.rows[0]).toMatchObject({
    title: "Chat with Ann",
    original: { sha256: sha(bytes) },
  });
  expect(await readFile(joined.rows[0].original.file, "utf8")).toBe(text);

  // A gap, another revision, a wrong hash or a read that stops short leaves the page out.
  for (const reads of [
    [first, last],
    [first, { ...second!, revision: "r2" }, last],
    windows({ sha256: "0".repeat(64) }),
    [first, second],
  ]) {
    expect(
      await rowsOf([
        { slug, source: "conversations", reads },
        one("notes/n", page("notes/n", "n")),
      ]),
    ).toMatchObject({
      rows: [{ id: "notes/n" }],
      summary: { pages: 1, incomplete: [{ source: "conversations", slug }] },
    });
  }
});

it("writes GBrain's atoms and events as claims, keeps bookkeeping pages as sources only and leaves the rest to the model", async () => {
  const atom = (slug: string, front: string[], body: string, title = slug) =>
    one(slug, page(slug, `---\n${front.join("\n")}\n---\n${body}`, { type: "atom", title }));
  const { rows, bySlug } = await rowsOf([
    atom(
      "atoms/chose-sqlite",
      [
        "atom_type: decision",
        "date: 2026-03-01",
        "concepts: [storage, sqlite]",
        'source_quote: "We will store state in SQLite."',
        "source_slug: notes/storage-sync",
      ],
      "# Use SQLite for state\n\nDecided after the March sync.\n\nWe will store state in SQLite.\n",
      "Use SQLite for state",
    ),
    atom(
      "atoms/ship-friday",
      ["atom_type: task", "date: 2026-03-04T09:30:00+01:00"],
      "Ship Friday",
    ),
    atom(
      "atoms/sky",
      ["atom_type: Observation", "date: soon", "concepts:", "  - sky"],
      "The sky is blue.",
    ),
    // YAML unescapes this quote, so the page's own text no longer holds it.
    atom("atoms/odd", ["atom_type: mood", 'source_quote: "Said \\"yes\\""'], "Plain detail."),
    one(
      "events/launch",
      page("events/launch", "---\ndate: 2026-05-02\n---\nLaunch day.", { type: "event" }),
    ),
    // The shape GBrain's life chronicle writes: the date and kind sit in an `event:` block.
    one(
      "life/events/watch-transfer",
      page(
        "life/events/watch-transfer",
        [
          "---",
          "type: event",
          "event:",
          "  who: []",
          "  kind: commitment",
          "  what: An automation watches the transfer page.",
          "  when: '2026-11-18'",
          "event_date: '2026-11-18'",
          "---",
          "An automation watches the transfer page.",
        ].join("\n"),
        { type: "event", title: "An automation watches the transfer page." },
      ),
    ),
    one("receipts/r1", page("receipts/r1", "receipt", { type: "extract_receipt" })),
    one("manifests/m1", page("manifests/m1", "manifest", { type: "source-manifest" })),
    one("people/ann", page("people/ann", "Ann")),
    one("notes/untyped", page("notes/untyped", "A note", { type: null })),
  ]);
  expect(Object.fromEntries(rows.map((row) => [row.id, row.class]))).toStrictEqual({
    "atoms/chose-sqlite": "atom",
    "atoms/ship-friday": "atom",
    "atoms/sky": "atom",
    "atoms/odd": "atom",
    "events/launch": "event",
    "life/events/watch-transfer": "event",
    "receipts/r1": "source-only",
    "manifests/m1": "source-only",
    "people/ann": "enrich",
    "notes/untyped": "enrich",
  });
  expect(bySlug["atoms/chose-sqlite"]).toMatchObject({
    citation: "gbrain:gbrain-team/default/notes/storage-sync",
    claim: {
      title: "Use SQLite for state",
      body: "Decided after the March sync.\n\nWe will store state in SQLite.\n\nConcepts: storage, sqlite.",
      claim_kind: "decision",
      assertion_origin: "agent_inference",
      attribution: "GBrain atom extraction, gbrain:gbrain-team/default/notes/storage-sync",
      occurred_at: "2026-03-01",
      subject_hint: "storage",
      quote: "We will store state in SQLite.",
    },
  });
  // The atom types that say more than a fact map by an explicit table; anything else is a fact.
  const kinds = ["atoms/ship-friday", "atoms/sky", "atoms/odd", "events/launch"].map(
    (slug) => bySlug[slug].claim.claim_kind,
  );
  expect(kinds).toStrictEqual(["commitment", "fact", "fact", "event"]);
  expect(bySlug["atoms/ship-friday"].claim.occurred_at).toBe("2026-03-04T09:30:00+01:00");
  // An unparseable date stays unknown, and a quote the page does not hold or a missing concept adds no field.
  expect(bySlug["atoms/sky"].claim).not.toHaveProperty("occurred_at");
  expect(bySlug["atoms/odd"].claim).not.toHaveProperty("quote");
  expect(bySlug["atoms/odd"].claim).not.toHaveProperty("subject_hint");
  expect(bySlug["atoms/sky"].claim.subject_hint).toBe("sky");
  expect(bySlug["atoms/odd"].citation).toBe("gbrain:gbrain-team/default/atoms/odd");
  expect(bySlug["events/launch"].claim).toMatchObject({
    title: "events/launch",
    body: "Launch day.",
    occurred_at: "2026-05-02",
  });
  expect(bySlug["life/events/watch-transfer"].claim).toMatchObject({
    claim_kind: "commitment",
    occurred_at: "2026-11-18",
  });
  expect(bySlug["people/ann"]).not.toHaveProperty("claim");
});

it("refuses to run without a brain, a folder for the originals and an input", () => {
  const result = spawnSync(process.execPath, [script, "--brain", "gbrain"], { encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/--brain, --originals and --input are required/);
});
