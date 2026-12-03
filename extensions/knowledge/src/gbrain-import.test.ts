import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  fakeBrain,
  makeWorld as makeWorldIn,
  sha,
  uuidOf,
  type Json,
  type Page,
  type World,
} from "./gbrain-import.test-support.js";
import { defaultOrder, useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();
const makeWorld = (brains: ReturnType<typeof fakeBrain>[], sessionStore?: boolean) =>
  makeWorldIn(tempDirs.make("gbrain-import-"), brains, sessionStore);

const CHECKPOINT = "Knowledge scribe checkpoint · Learn from GBrain";
const checkpointPage = async (world: World) => {
  const { hits } = await world.tool("knowledge_lookup", { query: CHECKPOINT });
  return (await world.tool("knowledge_record", { id: hits[0].id })).record as Json;
};
const checkpointOf = async (world: World) => (await checkpointPage(world)).body as string;
const pendingLines = async (world: World) =>
  (await checkpointOf(world)).split("\n").filter((line) => line.startsWith("Pending "));
const sourcePages = (world: World) => world.records({ kind: "page", type: "source" });
const claims = (world: World) => world.records({ kind: "claim" });
/** The source page Knowledge holds for one GBrain page, with its retained original. */
async function sourceOf(world: World, key: string) {
  const check = await world.tool("knowledge_source_check", {
    provider: "gbrain",
    key: `gbrain:${key}`,
    sha256: "0".repeat(64),
  });
  const id = check.receipt?.items[0].id as string | undefined;
  return id ? await world.tool("knowledge_record", { id, includeEvidence: true }) : undefined;
}
const published = (world: World, key: "page" | "c0") =>
  world.log
    .filter((entry) => entry.tool === "knowledge_publish_batch" && entry.input.items[0].key === key)
    .map((entry) => entry.input);
const tools = (world: World, from = 0) => world.log.slice(from).map((entry) => entry.tool);
/** An edit of a record's body by someone other than the program. */
async function editBody(world: World, record: Json, start: number, end: number, text: string) {
  const status = await world.tool("knowledge_status", {});
  await world.tool("knowledge_edit_body", {
    requestId: randomUUID(),
    id: record.id,
    expectedVaultId: status.vault,
    expectedOntologyFingerprint: status.ontologyFingerprint,
    expectedRevision: record.revision,
    expectedHash: record.hash,
    start,
    end,
    replacement: text,
    reason: "Edited outside the import.",
  });
}

const chat = "**User**: ship it\n```js\nlaunch();\n```\n**Assistant**: shipped é\n";
const atomText = [
  "---",
  "atom_type: decision",
  "date: 2026-03-01",
  "concepts: [storage]",
  'source_quote: "We will store state in SQLite."',
  "source_slug: notes/sync",
  "---",
  "# Use SQLite\n\nWe will store state in SQLite.\n",
].join("\n");

const teamPages = (): Page[] => [
  {
    slug: "conversations/c1",
    source_id: "conversations",
    type: "conversation",
    title: "Chat with Ann",
    content: chat,
    updated: "2026-11-01T10:00:00.100000Z",
    quoted: true,
  },
  {
    slug: "atoms/sqlite",
    type: "atom",
    title: "Use SQLite",
    content: atomText,
    updated: "2026-11-01T10:00:01.000000Z",
  },
  {
    slug: "events/launch",
    type: "event",
    // GBrain ends an event with a link to the page it came from, in its own wiki syntax.
    content:
      "---\ndate: 2026-05-02\n---\nLaunch day with [[people/ann|Ann]] — see [[conversations/c1]]",
    updated: "2026-11-01T10:00:02.000000Z",
  },
  {
    slug: "receipts/r1",
    type: "extract_receipt",
    content: "receipt",
    updated: "2026-11-01T10:00:03.000000Z",
  },
  {
    slug: "people/ann",
    type: "person",
    title: "Ann",
    content: "Ann leads launch.",
    updated: "2026-11-01T10:00:04.000000Z",
  },
  { slug: "gone/page", type: "note", content: "x", updated: "2026-11-01T10:00:05.000000Z" },
];
const userPages = (): Page[] => [
  {
    slug: "conversations/c1",
    source_id: "conversations",
    type: "conversation",
    title: "Chat with Ann",
    content: chat,
    updated: "2026-11-02T10:00:00.000000Z",
    quoted: true,
  },
  {
    slug: "notes/user-only",
    type: "note",
    title: "User only",
    content: "Only in the user brain.",
    updated: "2026-11-02T10:00:01.000000Z",
  },
];

const notes = (count: number): Page[] =>
  Array.from({ length: count }, (_, i) => ({
    slug: `notes/n${i}`,
    type: "note",
    content: `Note ${i}`,
    updated: `2026-11-01T10:00:0${i}.000000Z`,
  }));

/** A model that answers every part it is handed with one claim, until the program stops. */
async function work(
  world: World,
  first: Json,
  claimsFor = (page: Json): Json[] => [{ text: `It says ${page.key}.`, lines: [page.lines[0]] }],
) {
  const seen: Json[] = [];
  let result = await world.run(first);
  for (let call = 0; call < 60 && !result.stop; call++) {
    expect(result.ok).toBe(true);
    if (result.page) {
      seen.push(result.page);
    }
    result = await world.resume(result.page ? { claims: claimsFor(result.page) } : {});
  }
  return { result, seen };
}

describe("gbrain-import.js", () => {
  it("hashes like SHA-256", async () => {
    const world = await makeWorld([fakeBrain("gbrain", [])]);
    for (const input of [
      "",
      "abc",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(63),
      "a".repeat(64),
      "a".repeat(65),
      "é".repeat(500),
      "x\n".repeat(4000),
    ]) {
      expect(world.sha256(input)).toBe(sha(input));
    }
  });

  it("imports a batch as source pages and claims, and moves the cursor after verification", async () => {
    const team = fakeBrain("gbrain-team", teamPages());
    const world = await makeWorld([team, fakeBrain("gbrain-user", userPages())]);
    const result = await world.run({ share: 10, start: "all", brains: ["gbrain-team"] });

    expect(result).toMatchObject({
      ok: true,
      batch: {
        listed: 6,
        imported: 5,
        claims: 2,
        unchanged: 0,
        duplicates: 0,
        skipped: 1,
        pending: 0,
      },
      totals: { read: 6, imported: 5, claims: 2, skipped: 1, queued: 2 },
      remaining: { atLeast: 0, exact: true },
      errors: [],
    });
    expect(result.stop).toBeUndefined();
    expect(result.brains).toEqual([{ name: "gbrain-team", state: "read" }]);
    // One page waits for the model at a time, with its text and what to call next.
    expect(result.page).toEqual({
      key: "gbrain-team/conversations/conversations/c1",
      title: "Chat with Ann",
      lines: [1, 6],
      of: 6,
      text: "1: **User**: ship it\n2: ```js\n3: launch();\n4: ```\n5: **Assistant**: shipped é",
    });
    expect(result.next).toContain("gbrainImport({ claims:");
    // Only the pages with nothing GBrain extracted wait for the model.
    expect(await pendingLines(world)).toEqual([
      expect.stringMatching(
        /^Pending gbrain-team\/conversations\/conversations\/c1: enrich \S+ \(try 1\)$/,
      ),
      expect.stringMatching(/^Pending gbrain-team\/default\/people\/ann: enrich \S+ \(try 0\)$/),
    ]);

    // Every page is one source page that keeps the page's own bytes: nothing else is written.
    const pages = published(world, "page");
    expect(pages).toHaveLength(5);
    expect(world.log.filter((entry) => entry.tool === "knowledge_publish_batch")).toHaveLength(5);
    expect(await sourcePages(world)).toHaveLength(5);
    const atom = pages.find(
      (input) => input.source.key === "gbrain:gbrain-team/default/atoms/sqlite",
    )!;
    expect(atom.requestId).toBe(uuidOf("publish", atom.source.key, atom.source.sha256));
    expect(atom.source.sha256).toBe(sha(atomText));
    const [page, claim] = atom.items;
    expect(page.input).toMatchObject({
      type: "source",
      fields: { provider: "gbrain", source_key: atom.source.key },
    });
    expect(page.input).not.toHaveProperty("dependencies");
    expect(page.input.attachments[0]).toMatchObject({ sha256: sha(atomText) });
    expect(claim).toMatchObject({
      key: "claim",
      kind: "claim",
      input: {
        title: "Use SQLite",
        claim_kind: "decision",
        assertion_origin: "agent_inference",
        occurred_at: "2026-03-01",
        subject_hint: "storage",
        source_page: "@page",
        dependencies: ["@page"],
        evidence: [
          {
            sha256: sha(atomText),
            attribution: "gbrain:gbrain-team/default/notes/sync",
            quote: "We will store state in SQLite.",
          },
        ],
      },
    });
    expect(claim.input).not.toHaveProperty("entities");
    // Knowledge holds the claim under its source page, with GBrain's own date and origin.
    const atomPage = (await sourceOf(world, "gbrain-team/default/atoms/sqlite"))!;
    expect(atomPage.evidence[0].sha256).toBe(sha(atomText));
    expect(await claims(world)).toContainEqual(
      expect.objectContaining({
        claimKind: "decision",
        date: "2026-03-01",
        assertionOrigin: "agent_inference",
        source: expect.objectContaining({ id: atomPage.record.id }),
      }),
    );
    // GBrain's own [[links]] name GBrain pages: a page already imported is linked by its source
    // page, whichever source of the brain holds it, and one that is not is cited.
    const event = pages.find((input) => input.source.key.endsWith("/events/launch"))!;
    const chatPage = (await sourceOf(world, "gbrain-team/conversations/conversations/c1"))!;
    expect(event.items[1].input.body).toBe(
      `Launch day with Ann (gbrain:gbrain-team/default/people/ann) — see [[${chatPage.record.id}|conversations/c1]]`,
    );
    // The retained original is the page's own bytes, with GBrain's quote fence removed.
    expect(chatPage.evidence[0].sha256).toBe(sha(chat));
    expect(chatPage.evidence[0].excerpt).toBe(chat);

    // The cursor and the waiting pages are written once, after the verification.
    const order = tools(world);
    expect(order.lastIndexOf("knowledge_verify")).toBeLessThan(
      order.indexOf("knowledge_edit_body"),
    );
    expect(order.filter((tool) => tool === "knowledge_edit_body")).toHaveLength(1);
    const body = await checkpointOf(world);
    expect(body).toContain(
      "Start: all\nCursor gbrain-team: 2026-11-01T10:00:05.000000Z gone/page\nSources gbrain-team: conversations default\nPending ",
    );
    expect(body).not.toContain("atoms/sqlite");
    expect(team.calls.get[0]).toEqual({
      slug: "conversations/c1",
      source_id: "conversations",
      include_content: true,
      content_only: true,
    });
  });

  it("writes the claims a model answers with, cited to the lines it read, and hands out the next page", async () => {
    const world = await makeWorld([fakeBrain("gbrain-team", teamPages())]);
    const ann = await world.tool("knowledge_save_page", {
      requestId: randomUUID(),
      title: "Ann",
      type: "person",
      body: "Ann leads the launch.",
    });
    const first = await world.run({ share: 10, start: "all" });
    const key = "gbrain-team/conversations/conversations/c1";
    const sourcePage = (await sourceOf(world, key))!;
    const pageId = sourcePage.record.id;

    const second = await world.resume({
      claims: [
        { text: " Ann approved the launch. ", lines: [1, 5], kind: "decision", about: "Ann" },
        {
          text: "The launch runs from a script, see [[conversations/c1|the chat]].",
          lines: [3, 99],
          about: "Launch tooling",
        },
        { text: "  " },
        { text: "Something with no lines and an unknown kind.", kind: "rumour" },
      ],
    });
    expect(second.errors).toEqual([]);
    const batch = published(world, "c0")[0]!;
    expect(batch.items).toHaveLength(3);
    expect(batch.requestId).toBe(
      uuidOf("claims", key, pageId, "1", sha(JSON.stringify(batch.items))),
    );
    const evidence = { path: sourcePage.evidence[0].path, sha256: sha(chat) };
    expect(batch.items.map((item: Json) => item.input)).toEqual([
      {
        title: "Ann approved the launch.",
        body: "Ann approved the launch.",
        claim_kind: "decision",
        assertion_origin: "source",
        attribution: `gbrain:${key}`,
        source_page: pageId,
        dependencies: [pageId],
        entities: [ann.id],
        evidence: [{ ...evidence, start_line: 1, end_line: 5, attribution: `gbrain:${key}` }],
      },
      // A subject without a page stays a hint, and a line outside the part is not cited.
      expect.objectContaining({
        title: "The launch runs from a script, see the chat.",
        body: `The launch runs from a script, see [[${pageId}|the chat]].`,
        claim_kind: "fact",
        subject_hint: "Launch tooling",
        evidence: [{ ...evidence, start_line: 3, end_line: 3, attribution: `gbrain:${key}` }],
      }),
      expect.objectContaining({
        claim_kind: "fact",
        evidence: [{ ...evidence, start_line: 1, end_line: 6, attribution: `gbrain:${key}` }],
      }),
    ]);
    expect(batch.items[1].input).not.toHaveProperty("entities");
    // Knowledge holds the three claims under the page's source page.
    const written = (await claims(world)).filter((claim) => claim.source?.id === pageId);
    expect(written.map((claim) => claim.text).toSorted(defaultOrder)).toEqual([
      "Ann approved the launch.",
      "Something with no lines and an unknown kind.",
      `The launch runs from a script, see [[${pageId}|the chat]].`,
    ]);
    // The claims are verified under their source page before the page counts as enriched.
    const verified = world.log.findLast((entry) => entry.tool === "knowledge_verify")!.input;
    expect(verified.records).toHaveLength(3);
    expect(verified.records[0]).toMatchObject({
      source_page: pageId,
      expectedDependencies: [pageId],
    });
    expect(second.totals).toMatchObject({ enriched: 1, extracted: 3, nothing: 0, queued: 1 });
    expect(second.page.key).toBe("gbrain-team/default/people/ann");
    expect(await pendingLines(world)).toEqual([
      expect.stringMatching(/people\/ann: enrich \S+ \(try 1\)$/),
    ]);
    expect(first.page.key).toBe(key);

    // A page with nothing worth keeping is answered with no claims; then nothing is left, and
    // the result carries the sentence the run reports.
    const last = await world.resume({ claims: [] });
    expect(last).toMatchObject({
      stop: "done",
      totals: { enriched: 1, nothing: 1, unenriched: 0, queued: 0, remaining: 0 },
      report:
        "GBrain pages read 6, imported 5, unchanged 0, duplicates 0, skipped 1, left pending 0; claims written 5, 2 of them from atoms and events; pages enriched 1, 1 had nothing to add, 0 left without claims; 0 pages remaining",
    });
    expect(last.page).toBeUndefined();
    expect(published(world, "c0")).toHaveLength(1);
    expect(await pendingLines(world)).toEqual([]);
  });

  it("spends the share on answered pages only, and imports nothing new while a page waits", async () => {
    const brain = fakeBrain("gbrain", notes(8));
    const world = await makeWorld([brain]);
    const first = await world.run({ share: 2, limit: 3, start: "all" });
    expect(first.batch).toMatchObject({ listed: 3, imported: 3 });
    expect(first.page.key).toBe("gbrain/default/notes/n0");

    // Calling without an answer, or with other settings, neither stops the run nor moves on.
    const again = await world.resume({ share: 0 });
    expect(again.stop).toBeUndefined();
    expect(again.page.key).toBe("gbrain/default/notes/n0");
    expect(again.batch.listed).toBe(0);
    expect(brain.calls.get).toHaveLength(3);

    const second = await world.resume({ claims: [{ text: "Note 0 exists.", lines: [1] }] });
    expect(second.page.key).toBe("gbrain/default/notes/n1");
    expect(second.batch.listed).toBe(0);
    const spent = await world.resume({ claims: [] });
    // The stop says what is left: one imported page waiting, five more listed.
    expect(spent).toMatchObject({
      stop: "share",
      totals: { read: 3, imported: 3, enriched: 1, nothing: 1, queued: 1, remaining: 5 },
      remaining: { atLeast: 5, exact: true },
    });
    expect(spent.report).toContain("; 6 pages remaining");
    expect(spent.page).toBeUndefined();
    expect(await world.resume({ share: 50, claims: [] })).toMatchObject({
      stop: "share",
      errors: ["These claims answer no page this run handed out, so they were not saved"],
    });
    expect(brain.calls.get).toHaveLength(3);

    // The next run starts with the page that waited, before it imports anything.
    const next = await world.run({ share: 2, limit: 3 });
    expect(next.page.key).toBe("gbrain/default/notes/n2");
    expect(next.batch.listed).toBe(0);
  });

  it("works through every page across calls, then stops by itself", async () => {
    const pages = notes(5);
    const world = await makeWorld([fakeBrain("gbrain", pages)]);
    const { result, seen } = await work(world, { share: 20, limit: 2, start: "all" });
    expect(result).toMatchObject({
      stop: "done",
      totals: { read: 5, imported: 5, enriched: 5, extracted: 5, queued: 0, pending: 0 },
    });
    expect(seen.map((page) => page.key)).toEqual(
      pages.map((page) => `gbrain/default/${page.slug}`),
    );
    // The checkpoint keeps the cursor and the sources seen, and nothing else.
    expect(await checkpointOf(world)).toBe(
      "Start: all\nCursor gbrain: 2026-11-01T10:00:04.000000Z notes/n4\nSources gbrain: default\n",
    );
    expect(await sourcePages(world)).toHaveLength(5);
    expect(await claims(world)).toHaveLength(5);
  });

  it("reads the checkpoint an earlier version wrote, keeping only its source names", async () => {
    const world = await makeWorld([fakeBrain("gbrain", notes(1))]);
    await world.tool("knowledge_save_page", {
      requestId: randomUUID(),
      title: CHECKPOINT,
      type: "note",
      body: `Start: all\nCanonical gbrain/archive: ${randomUUID()}\nCanonical gbrain/default: ${randomUUID()}\nA line someone added.\n`,
    });
    const result = await world.run({ share: 5 });
    expect(result).toMatchObject({ ok: true, batch: { imported: 1 }, errors: [] });
    expect(await checkpointOf(world)).toBe(
      [
        "Start: all",
        "Cursor gbrain: 2026-11-01T10:00:00.000000Z notes/n0",
        "Sources gbrain: archive default",
        `Pending gbrain/default/notes/n0: enrich ${(await sourceOf(world, "gbrain/default/notes/n0"))!.record.id} (try 1)`,
        "A line someone added.",
        "",
      ].join("\n"),
    );
  });

  it("hands a long page out in parts and resumes it where the last run stopped", async () => {
    const long = "x".repeat(40_000);
    const lines = [
      ...Array.from({ length: 700 }, (_, i) => `Line ${i + 1} of the chat about the launch plan.`),
      long,
      ...Array.from({ length: 300 }, (_, i) => `Later line ${i + 1}.`),
    ];
    const world = await makeWorld([
      fakeBrain("gbrain", [
        {
          slug: "conversations/long",
          source_id: "conversations",
          type: "conversation",
          title: "Long chat",
          content: lines.join("\n"),
          updated: "2026-11-01T10:00:00.000000Z",
        },
      ]),
    ]);
    const first = await world.run({ share: 5, start: "all" });
    expect(first.page).toMatchObject({ lines: [1, expect.any(Number)], of: 1001, more: true });
    expect(first.page.text.startsWith("1: Line 1 of the chat")).toBe(true);
    expect(first.page.text.length).toBeLessThan(24_000);
    const [, to] = first.page.lines;
    await world.resume({ claims: [{ text: "The chat plans the launch.", lines: [2, 3] }] });
    expect(await pendingLines(world)).toEqual([
      expect.stringMatching(
        new RegExp(`conversations/long: enrich \\S+ from ${to + 1} \\(try 1\\)$`),
      ),
    ]);

    // A new run goes on from the checkpoint, part by part, to the page's last line.
    const { result, seen } = await work(world, { share: 5 });
    expect(seen[0]!.lines[0]).toBe(to + 1);
    const parts = [first.page, ...seen];
    for (const [index, part] of parts.entries()) {
      expect(part.lines[0]).toBe(index ? parts[index - 1].lines[1] + 1 : 1);
      expect(Boolean(part.more)).toBe(index < parts.length - 1);
    }
    expect(parts.at(-1).lines[1]).toBe(1001);
    // A line longer than a part is handed out cut, on its own.
    const cut = parts.find((part) => part.lines[0] === 701)!;
    expect(cut.lines).toEqual([701, 701]);
    expect(cut.text.length).toBeLessThan(24_000);
    expect(result).toMatchObject({ stop: "done", totals: { enriched: 1, nothing: 0 } });
    // Every claim cites lines of the part it was read in.
    for (const batch of published(world, "c0").slice(1)) {
      const [{ start_line: start }] = batch.items[0].input.evidence;
      expect(parts.some((part) => part.lines[0] === start)).toBe(true);
    }
  });

  it("gives a page up after three hand-outs nobody answered, and counts it toward the share", async () => {
    const world = await makeWorld([fakeBrain("gbrain", notes(2))]);
    const run = () => world.run({ share: 1, start: "all" });
    for (const tries of [1, 2, 3]) {
      expect((await run()).page.key).toBe("gbrain/default/notes/n0");
      expect((await pendingLines(world))[0]).toMatch(
        new RegExp(`notes/n0: enrich \\S+ \\(try ${tries}\\)$`),
      );
    }
    const fourth = await run();
    expect(fourth).toMatchObject({
      stop: "share",
      totals: { unenriched: 1, enriched: 0, queued: 1 },
      errors: [
        "gbrain/default/notes/n0 was left without claims: it was handed out three times and never answered",
      ],
    });
    expect(await pendingLines(world)).toEqual([
      expect.stringMatching(/notes\/n1: enrich \S+ \(try 0\)$/),
    ]);
    // Its source page stays: only the claims are missing.
    expect(await sourcePages(world)).toHaveLength(2);
  });

  it("replays an answer whose call died, and leaves a page whose claims Knowledge refuses", async () => {
    const world = await makeWorld([fakeBrain("gbrain", notes(2))]);
    await world.run({ share: 5, start: "all" });
    const answer = { claims: [{ text: "Note 0 exists.", lines: [1] }] };
    world.faults.set("knowledge_edit_body", () => {
      world.faults.delete("knowledge_edit_body");
      throw new Error("the host went away");
    });
    expect(await world.resume(answer)).toMatchObject({ ok: false, error: "the host went away" });
    const second = await world.resume(answer);
    expect(second).toMatchObject({ ok: true, totals: { enriched: 1, extracted: 1 } });
    expect(second.page.key).toBe("gbrain/default/notes/n1");
    // The same answer replayed the same request: Knowledge holds the claim once.
    expect(await claims(world)).toHaveLength(1);

    world.faults.set("knowledge_publish_batch", () => {
      throw new Error("the claim was refused");
    });
    const refused = await world.resume(answer);
    expect(refused).toMatchObject({
      ok: true,
      stop: "done",
      totals: { enriched: 1, unenriched: 1, queued: 0 },
      errors: ["The claims of gbrain/default/notes/n1 were not saved: the claim was refused"],
    });
  });

  it("repairs a claim an earlier version wrote with a GBrain link in it, even after three tries", async () => {
    const world = await makeWorld([fakeBrain("gbrain-team", teamPages())]);
    // The earlier version: it wrote the event's claim with GBrain's links as they stood.
    world.faults.set("knowledge_publish_batch", (input, call) => {
      const claim = input.items[1]?.input;
      if (claim?.attribution.includes("event extraction")) {
        claim.body = "Launch day with [[people/ann|Ann]] — see [[conversations/c1]]";
      }
      return call(input);
    });
    const parked = await world.run({ share: 10, start: "all" });
    expect(parked.pending).toEqual([
      {
        key: "gbrain-team/default/events/launch",
        why: "verification failed: missing-link",
        tries: 1,
      },
    ]);
    world.faults.delete("knowledge_publish_batch");
    const checkpoint = await checkpointPage(world);
    const at = checkpoint.body.indexOf("(try 1)", checkpoint.body.indexOf("events/launch"));
    await editBody(world, checkpoint, at, at + 7, "(try 3)");
    await world.resume({ claims: [] });

    // Once the pages that wait are answered, the next batch reads the parked page again.
    const repaired = await world.resume({ claims: [] });
    expect(repaired).toMatchObject({ batch: { imported: 1, claims: 1, pending: 0 }, pending: [] });
    const page = async (slug: string) => (await sourceOf(world, `gbrain-team/${slug}`))!;
    const eventPage = await page("default/events/launch");
    const body = `Launch day with [[${(await page("default/people/ann")).record.id}|Ann]] — see [[${(await page("conversations/conversations/c1")).record.id}|conversations/c1]]`;
    const corrected = world.log.find((entry) => entry.tool === "knowledge_correct")!.input;
    expect(corrected.replacement).toMatchObject({
      kind: "claim",
      claim_kind: "event",
      body,
      source_page: eventPage.record.id,
      evidence: [{ sha256: eventPage.evidence[0].sha256 }],
    });
    // Knowledge now holds the event's claim once, with its links resolved.
    const eventClaims = (await claims(world)).filter(
      (claim) => claim.source?.id === eventPage.record.id,
    );
    expect(eventClaims.map((claim) => claim.text)).toEqual([body]);
    expect(await checkpointOf(world)).not.toContain("events/launch");
  });

  it("replays a call that died before the cursor moved without publishing anything twice", async () => {
    const world = await makeWorld([fakeBrain("gbrain-team", teamPages())]);
    world.faults.set("knowledge_edit_body", () => {
      world.faults.delete("knowledge_edit_body");
      throw new Error("the host went away");
    });
    const failed = await world.run({ share: 10, start: "all" });
    expect(failed).toMatchObject({ ok: false, error: "the host went away" });
    expect(await checkpointOf(world)).toBe("Start: all\n");
    const before = world.log.length;

    const again = await world.run({ share: 10 });
    expect(again).toMatchObject({ ok: true, batch: { imported: 0, unchanged: 5, skipped: 1 } });
    const rerun = tools(world, before);
    expect(rerun).not.toContain("knowledge_attach_file");
    expect(rerun).not.toContain("knowledge_publish_batch");
    expect(await sourcePages(world)).toHaveLength(5);
    expect(await checkpointOf(world)).toContain(
      "Cursor gbrain-team: 2026-11-01T10:00:05.000000Z gone/page",
    );
  });

  it("parks a page whose original cannot be retained and imports the rest", async () => {
    const world = await makeWorld([fakeBrain("gbrain-team", teamPages())]);
    world.faults.set("knowledge_attach_file", (input, call) => {
      if (input.attribution.includes("atoms/sqlite")) {
        throw new Error("the vault refused the file");
      }
      return call(input);
    });
    const result = await world.run({ share: 10, start: "all" });
    expect(result.batch).toMatchObject({ imported: 4, pending: 1 });
    expect(await checkpointOf(world)).toContain(
      "Pending gbrain-team/default/atoms/sqlite: the vault refused the file (try 1)",
    );
    expect(await checkpointOf(world)).toContain(
      "Cursor gbrain-team: 2026-11-01T10:00:05.000000Z gone/page",
    );

    // The next run reads it again, once the pages that wait for the model are answered.
    world.faults.delete("knowledge_attach_file");
    const waiting = await world.run({ share: 10 });
    expect(waiting.batch).toMatchObject({ listed: 0, imported: 0 });
    await world.resume({ claims: [] });
    const retried = await world.resume({ claims: [] });
    expect(retried.batch).toMatchObject({ listed: 0, imported: 1, claims: 1, pending: 0 });
    expect(await checkpointOf(world)).not.toContain("atoms/sqlite");
  });

  it("stops reading when the call's time is spent and moves the cursor only past the pages it read", async () => {
    const world = await makeWorld([fakeBrain("gbrain", notes(3))]);
    const result = await world.run({ share: 10, start: "all", budgetMs: -1 });
    expect(result.batch).toMatchObject({ listed: 3, imported: 1 });
    expect(await checkpointOf(world)).toContain(
      "Cursor gbrain: 2026-11-01T10:00:00.000000Z notes/n0",
    );
    const next = await world.resume({ claims: [] });
    expect(next.batch).toMatchObject({ listed: 2, imported: 1 });
    expect(await checkpointOf(world)).toContain(
      "Cursor gbrain: 2026-11-01T10:00:01.000000Z notes/n1",
    );
  });

  it("leaves the cursor alone when verification itself cannot run, and parks a page that fails it", async () => {
    const world = await makeWorld([fakeBrain("gbrain-team", teamPages())]);
    world.faults.set("knowledge_verify", () => {
      throw new Error("verify unavailable");
    });
    expect(await world.run({ share: 10, start: "all" })).toMatchObject({
      ok: false,
      error: "verify unavailable",
    });
    expect(await checkpointOf(world)).toBe("Start: all\n");
    world.faults.delete("knowledge_verify");

    // The owner withdrew one of the source pages since: Knowledge no longer counts it as current.
    const { record: person } = (await sourceOf(world, "gbrain-team/default/people/ann"))!;
    await world.tool("knowledge_withdraw", {
      requestId: randomUUID(),
      id: person.id,
      expectedRevision: person.revision,
      expectedHash: person.hash,
      reason: "Withdrawn by the owner.",
    });
    const result = await world.run({ share: 10 });
    expect(result.batch).toMatchObject({ imported: 0, unchanged: 4, pending: 1 });
    expect(result.page).toBeUndefined();
    expect(result.pending).toEqual([
      { key: "gbrain-team/default/people/ann", why: "verification failed: not-current", tries: 1 },
    ]);
    // One bad page never stops the rest: the cursor passes it and it stays named.
    expect(await checkpointOf(world)).toContain(
      "Cursor gbrain-team: 2026-11-01T10:00:05.000000Z gone/page",
    );
    expect(await checkpointOf(world)).toContain(
      "Pending gbrain-team/default/people/ann: verification failed: not-current (try 1)",
    );
    expect(result.report).toContain("left pending 1;");
  });

  it("counts a page whose bytes did not change as unchanged, even after its source page was edited", async () => {
    const pages = notes(1);
    const world = await makeWorld([fakeBrain("gbrain", pages)]);
    await world.run({ share: 10, start: "all" });
    await world.resume({ claims: [] });
    const { record } = (await sourceOf(world, "gbrain/default/notes/n0"))!;
    await editBody(world, record, 0, 0, "Reviewed. ");
    // GBrain lists the page again with the same text.
    pages[0] = { ...pages[0]!, updated: "2026-11-03T10:00:00.000000Z" };
    const again = await world.run({ share: 10 });
    expect(again).toMatchObject({
      batch: { listed: 1, imported: 0, unchanged: 1, pending: 0 },
      pending: [],
    });
    expect(await sourcePages(world)).toHaveLength(1);
    expect(await world.resume({})).toMatchObject({ stop: "done", pending: [] });
  });

  it("keeps a duplicate page of another brain out", async () => {
    const world = await makeWorld([
      fakeBrain("gbrain-team", teamPages()),
      fakeBrain("gbrain-user", userPages()),
    ]);
    const { result, seen } = await work(world, { share: 10, start: "all", limit: 6 });
    expect(result.brains.map((entry: Json) => entry.name)).toEqual(["gbrain-team", "gbrain-user"]);
    expect(seen.map((page) => page.key)).toEqual([
      "gbrain-team/conversations/conversations/c1",
      "gbrain-team/default/people/ann",
      "gbrain-user/default/notes/user-only",
    ]);
    expect(result).toMatchObject({
      stop: "done",
      totals: { read: 8, imported: 6, duplicates: 1, enriched: 3 },
    });
    // The duplicate left no source page of the user brain.
    expect(await sourceOf(world, "gbrain-user/conversations/conversations/c1")).toBeUndefined();
    expect(await sourcePages(world)).toHaveLength(6);
  });

  it("publishes a changed page as a new source page that names the one it replaces", async () => {
    const pages = [
      {
        slug: "people/ann",
        type: "person",
        title: "Ann",
        content: "Ann leads launch.",
        updated: "2026-11-01T10:00:00.000000Z",
      },
    ];
    const brain = fakeBrain("gbrain", pages);
    const world = await makeWorld([brain]);
    await world.run({ share: 10, start: "all" });
    pages[0] = {
      ...pages[0]!,
      content: "Ann leads launch and the rollout.",
      updated: "2026-11-02T10:00:00.000000Z",
    };
    const second = await world.resume({ claims: [] });
    expect(second.batch).toMatchObject({ imported: 1 });
    // The new text waits for the model like any other page.
    expect(second.page).toMatchObject({ text: "1: Ann leads launch and the rollout." });
    const publish = published(world, "page").at(-1)!;
    expect(publish.expectedPreviousRequestId).toBe(
      uuidOf("publish", publish.source.key, sha("Ann leads launch.")),
    );
    // Knowledge now answers for the page with its new bytes.
    expect((await sourceOf(world, "gbrain/default/people/ann"))!.evidence[0].sha256).toBe(
      sha("Ann leads launch and the rollout."),
    );
  });

  it("joins a page read in windows, quoted, to its original bytes", async () => {
    const content = "A line of the chat.\n".repeat(40) + "```\nblock\n```\nend é\n";
    const brain = fakeBrain("gbrain", [
      {
        slug: "conversations/big",
        source_id: "conversations",
        type: "conversation",
        title: "Big chat",
        content,
        updated: "2026-11-01T10:00:00.000000Z",
        quoted: true,
        windows: 4,
      },
    ]);
    const world = await makeWorld([brain]);
    const result = await world.run({ share: 10, start: "all" });
    expect(result.pending).toEqual([]);
    expect(result.batch).toMatchObject({ imported: 1, pending: 0 });
    expect(
      (await sourceOf(world, "gbrain/conversations/conversations/big"))!.evidence[0].sha256,
    ).toBe(sha(content));
    // The model reads the same bytes back, line by line.
    expect(result.page.text.replace(/^\d+: /gm, "") + "\n").toBe(content);
    const size = Math.ceil(Buffer.byteLength(content) / 4);
    expect(brain.calls.get.map((args) => args.cursor ?? "first")).toEqual([
      "first",
      "first",
      String(size),
      String(2 * size),
      String(3 * size),
    ]);
  });

  it("names the brains it could not read and fails with the reason when none is left", async () => {
    const world = await makeWorld([fakeBrain("gbrain-team", teamPages())]);
    const some = await world.run({
      share: 10,
      start: "all",
      brains: ["gbrain-team", "gbrain-away"],
      limit: 1,
    });
    expect(some.brains).toEqual([
      { name: "gbrain-team", state: "read" },
      {
        name: "gbrain-away",
        state: "skipped",
        why: "not connected, or it does not list list_pages and get_page",
      },
    ]);
    expect(some.report).toMatch(
      /; brains skipped: gbrain-away \(not connected, or it does not list list_pages and get_page\)$/,
    );
    expect(await world.run({ share: 10, brains: ["gbrain-away"] })).toEqual({
      ok: false,
      failed:
        "none of the named GBrain brains (gbrain-away) is connected and lists list_pages and get_page",
    });
    expect(await (await makeWorld([])).run({ share: 10, start: "all" })).toMatchObject({
      ok: false,
      failed: expect.stringContaining("no connected GBrain MCP server lists list_pages"),
    });
    expect(await (await makeWorld([fakeBrain("gbrain", [])])).run({ share: 10 })).toMatchObject({
      ok: false,
      error: expect.stringContaining("no checkpoint page yet"),
    });
    expect(
      await (await makeWorld([fakeBrain("gbrain", [])], false)).run({ share: 10, start: "all" }),
    ).toEqual({
      ok: false,
      failed: "the GBrain import needs Code Mode's session store (load and store)",
    });
  });
});
