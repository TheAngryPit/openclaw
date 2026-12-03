import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { fakeBrain, makeWorld, sha, type Json, type World } from "./gbrain-import.test-support.js";
import { useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();
const notes = ["Note 0", "Note 1", "Note 2"];

/** A vault as the earlier import left it: a canonical page, source pages that depend on it, their claims and two snapshot pages. */
async function earlierVault() {
  const world = await makeWorld(tempDirs.make("gbrain-retire-"), [
    fakeBrain(
      "gbrain",
      notes.map((content, i) => ({
        slug: `notes/n${i}`,
        type: "note",
        content,
        updated: `2026-11-01T10:00:0${i}.000000Z`,
      })),
    ),
  ]);
  const status = await world.tool("knowledge_status", {});
  const fence = {
    expectedVaultId: status.vault,
    expectedOntologyFingerprint: status.ontologyFingerprint,
  };
  const attach = async (text: string) =>
    (
      await world.tool("knowledge_attach", {
        requestId: randomUUID(),
        filename: "original.md",
        attribution: "GBrain",
        offset: 0,
        data: Buffer.from(text).toString("base64"),
        final: true,
      })
    ).evidence as Json;
  const save = (title: string, fields?: Json) =>
    world.tool("knowledge_save_page", {
      requestId: randomUUID(),
      ...fence,
      title,
      type: "source",
      body: "A page.",
      ...(fields ? { fields } : {}),
    });
  const canonical = await save("GBrain source · gbrain/default", {
    source_role: "canonical",
    provider: "gbrain",
    source_key: "gbrain:gbrain/default",
  });
  // A page that only looks like one by its title is not the import's.
  const lookalike = await save("GBrain · my reading notes");
  const sources: Json[] = [];
  for (const [i, content] of notes.entries()) {
    const evidence = await attach(content);
    const key = `gbrain:gbrain/default/notes/n${i}`;
    const receipt = await world.tool("knowledge_publish_batch", {
      requestId: randomUUID(),
      ...fence,
      source: { provider: "gbrain", key, sha256: sha(content) },
      items: [
        {
          key: "page",
          kind: "page",
          input: {
            title: `notes/n${i} · ${sha(content).slice(0, 10)}`,
            type: "source",
            body: `GBrain note. Origin: ${key}.`,
            dependencies: [canonical.id],
            fields: { provider: "gbrain", source_key: key },
            attachments: [evidence],
          },
        },
        {
          key: "claim",
          kind: "claim",
          input: {
            title: `Claim of note ${i}`,
            body: `Note ${i} says something.`,
            claim_kind: "fact",
            assertion_origin: "source",
            attribution: key,
            source_page: "@page",
            dependencies: ["@page"],
            evidence: [{ ...evidence, start_line: 1, end_line: 1, attribution: key }],
          },
        },
      ],
    });
    sources.push(...receipt.items);
  }
  for (const end of ["2026-11-01T10:00:01Z", "2026-11-01T10:00:02Z"]) {
    const evidence = await attach(`manifest ${end}`);
    await world.tool("knowledge_publish_batch", {
      requestId: randomUUID(),
      ...fence,
      source: { provider: "gbrain", key: `gbrain:gbrain/default#${end}`, sha256: evidence.sha256 },
      items: [
        {
          key: "snapshot",
          kind: "page",
          input: {
            title: `GBrain snapshot · gbrain/default · ${evidence.sha256.slice(0, 12)}`,
            type: "source",
            body: "Pages observed.",
            dependencies: [canonical.id],
            attachments: [evidence],
            fields: {
              source_role: "snapshot",
              provider: "gbrain",
              source_key: "gbrain:gbrain/default",
            },
          },
        },
      ],
    });
  }
  await world.tool("knowledge_save_page", {
    requestId: randomUUID(),
    ...fence,
    title: "Knowledge scribe checkpoint · Learn from GBrain",
    type: "note",
    body: `Start: all\nCursor gbrain: 2026-11-01T10:00:01.000000Z notes/n1\nCanonical gbrain/default: ${canonical.id}\n`,
  });
  const retire = world.load("gbrain-retire-bookkeeping.js", "retireGbrainBookkeeping");
  return { world, canonical, lookalike, sources, retire };
}

const titles = async (world: World) =>
  (await world.records({ kind: "page", type: "source" })).map((row) => row.title as string);
const current = async (world: World, records: Json[]) =>
  world.tool("knowledge_verify", { records: records.map(({ id }) => ({ id })) });

it("counts the bookkeeping pages of an earlier GBrain import in a dry run and writes nothing", async () => {
  const { world, retire } = await earlierVault();
  const before = world.log.length;
  expect(await retire()).toEqual({
    ok: true,
    apply: false,
    found: { snapshots: 2, canonical: 1, attached: 3 },
    remaining: 3,
    errors: [],
    next: "Nothing was written. Call again with { apply: true } to retire these pages.",
  });
  const written = world.log.slice(before).map((entry) => entry.tool);
  expect(new Set(written)).toEqual(
    new Set(["knowledge_status", "knowledge_records", "knowledge_record", "knowledge_connections"]),
  );
  expect(await titles(world)).toHaveLength(7);
});

it("retires them in bounded calls and keeps every imported page and claim current", async () => {
  const { world, canonical, lookalike, sources, retire } = await earlierVault();
  // Withdrawing the canonical page while pages depend on it is what the order prevents: here
  // every page and claim is current before, and must still be after.
  expect(await current(world, sources)).toMatchObject({ passed: 6, failed: 0 });

  // Each call does a bounded amount; calling again goes on where the last one stopped.
  const calls: Json[] = [];
  for (let call = 0; call < 10 && calls.at(-1)?.remaining !== 0; call++) {
    calls.push(await retire({ apply: true, limit: 2 }));
  }
  expect(calls.length).toBeGreaterThan(1);
  expect(calls[0]).toMatchObject({ partial: true, next: "Call again with { apply: true }." });
  expect(calls.flatMap((result) => result.errors)).toEqual([]);
  const sum = (key: string) => calls.reduce((total, result) => total + result.done[key], 0);
  expect([sum("snapshotsWithdrawn"), sum("pagesDetached"), sum("canonicalWithdrawn")]).toEqual([
    2, 3, 1,
  ]);
  expect(calls.at(-1)).toMatchObject({ remaining: 0, next: "Done." });

  // The bookkeeping pages are withdrawn, through Knowledge's own lifecycle, and nothing else is.
  expect((await titles(world)).toSorted()).toEqual([
    "GBrain · my reading notes",
    ...notes.map((content, i) => `notes/n${i} · ${sha(content).slice(0, 10)}`),
  ]);
  expect(world.log.filter((entry) => entry.tool === "knowledge_withdraw")).toHaveLength(3);
  expect(await current(world, [canonical])).toMatchObject({ failed: 1 });
  expect(await current(world, [lookalike, ...sources])).toMatchObject({ passed: 7, failed: 0 });
  // A source page keeps its fields, its retained original and its claim.
  const page = await world.tool("knowledge_record", { id: sources[0]!.id, includeEvidence: true });
  expect(page.record).toMatchObject({
    revision: 2,
    fields: { provider: "gbrain", source_key: "gbrain:gbrain/default/notes/n0" },
  });
  expect(page.record).not.toHaveProperty("dependencies");
  expect(page.evidence[0].sha256).toBe(sha("Note 0"));
  expect(await world.records({ kind: "claim" })).toHaveLength(3);

  // A repeated call finds nothing and writes nothing.
  expect(await retire({ apply: true })).toMatchObject({
    found: { snapshots: 0, canonical: 0, attached: 0 },
    done: { snapshotsWithdrawn: 0, pagesDetached: 0, canonicalWithdrawn: 0 },
    remaining: 0,
  });

  // The import goes on from the earlier checkpoint: it knows the pages it holds as unchanged.
  const run = await world.run({ share: 5 });
  expect(run).toMatchObject({
    ok: true,
    batch: { listed: 1, imported: 0, unchanged: 1, pending: 0 },
    errors: [],
  });
  expect(
    (
      await world.tool("knowledge_lookup", {
        query: "Knowledge scribe checkpoint · Learn from GBrain",
      })
    ).hits,
  ).toHaveLength(1);
});
