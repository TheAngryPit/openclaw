// Code Mode guest program for the Learn from GBrain scribe. One call imports one bounded batch of
// pages end to end, or hands the model one part of one imported page to read; the model answers
// with the claims it read and the program writes them. The run loads it with
//   new Function((await skills.read("knowledge-gbrain-ingest", "scripts/gbrain-import.js")) + "\nreturn gbrainImport;")()
// inside one exec, and SKILL.md documents the call and its result. It uses only guest globals
// (catalog, skills, exec, write, load, store and the knowledge_* tools), so any executor runs it
// unchanged.

/* oxlint-disable max-lines -- A Code Mode guest program cannot import modules, so its helpers share its one file. */
const CHECKPOINT_TITLE = "Knowledge scribe checkpoint · Learn from GBrain";
const STATE_KEY = "gbrain-import";
const PROVIDER = "gbrain";
const MAX_TRIES = 3;
const MAX_WINDOWS = 400;
const LIST_LIMIT = 100;
// One part of a page: small enough to read and answer in one step.
const PART_CHARS = 16000;
const MAX_CLAIMS = 12;
// What knowledge_verify says of a record whose text links a record that does not exist.
const MISSING_LINK = "missing-link";
const CLAIM_KINDS = new Set(["fact", "decision", "commitment", "preference", "belief"]);
const ANSWER =
  "Read page.text, then call gbrainImport({ claims: [...] }) with what it says that is worth keeping, each { text: one full sentence, lines: [first, last], kind, about }. Pass claims: [] when it holds nothing worth keeping.";

function sha256(text) {
  const bytes = new TextEncoder().encode(text);
  const k = [];
  const h = [];
  for (let n = 2; k.length < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) {
      prime = prime && n % d !== 0;
    }
    if (prime) {
      if (h.length < 8) {
        h.push(Math.floor((Math.sqrt(n) % 1) * 2 ** 32));
      }
      k.push(Math.floor((Math.cbrt(n) % 1) * 2 ** 32));
    }
  }
  const words = new Uint32Array((((bytes.length + 8) >> 6) + 1) * 16);
  bytes.forEach((byte, i) => {
    words[i >> 2] |= byte << (24 - (i % 4) * 8);
  });
  words[bytes.length >> 2] |= 0x80 << (24 - (bytes.length % 4) * 8);
  words[words.length - 2] = Math.floor(bytes.length / 2 ** 29);
  words[words.length - 1] = (bytes.length * 8) >>> 0;
  const rotate = (x, n) => (x >>> n) | (x << (32 - n));
  const state = Uint32Array.from(h);
  const w = new Uint32Array(64);
  for (let block = 0; block < words.length; block += 16) {
    w.set(words.subarray(block, block + 16));
    for (let i = 16; i < 64; i++) {
      const s0 = rotate(w[i - 15], 7) ^ rotate(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotate(w[i - 2], 17) ^ rotate(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    let [a, b, c, d, e, f, g, hh] = state;
    for (let i = 0; i < 64; i++) {
      const t1 =
        hh + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i];
      const t2 = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, hh].forEach((value, i) => {
      state[i] += value;
    });
  }
  return [...state].map((word) => word.toString(16).padStart(8, "0")).join("");
}

// A UUID derived from its parts, so a retried step replays the same request.
function uuid(...parts) {
  const hex = sha256(parts.join("\n"));
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

const shellQuote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";
const clip = (text, max) => (text.length > max ? text.slice(0, max - 1) + "…" : text);
const byKey = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
// GBrain's [[slug]] and [[slug|label]] name GBrain pages. In Knowledge the same syntax links a
// record, and none has a slug for a name, so no GBrain link is ever written as it stands.
const GBRAIN_LINK = /\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g;
// A title takes the link's words only.
const plainLinks = (text) => text.replace(GBRAIN_LINK, (_, slug, label) => (label ?? slug).trim());

function jsonLines(text) {
  return text.split("\n").flatMap((line) => {
    try {
      const value = JSON.parse(line);
      return value && typeof value === "object" ? [value] : [];
    } catch {
      return [];
    }
  });
}

const mcpText = (result) =>
  (result.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");

function mcpJson(result) {
  return result.structuredContent !== undefined
    ? result.structuredContent
    : JSON.parse(result.content.find((block) => block.type === "text").text);
}

function parseCheckpoint(body) {
  const cp = {
    start: "all",
    cursors: new Map(),
    sources: new Map(),
    pending: new Map(),
    other: [],
  };
  const seen = (brain, source) =>
    cp.sources.set(brain, (cp.sources.get(brain) ?? new Set()).add(source));
  for (const line of body.split("\n")) {
    let match;
    if ((match = /^Start: (\S+)$/.exec(line))) {
      cp.start = match[1];
    } else if ((match = /^Cursor (\S+): (\S+) (\S+)$/.exec(line))) {
      cp.cursors.set(match[1], { at: match[2], slug: match[3] });
    } else if ((match = /^Sources (\S+): (.+)$/.exec(line))) {
      match[2].split(" ").forEach((source) => seen(match[1], source));
    } else if ((match = /^Canonical ([^/\s]+)\/(\S+): \S+$/.exec(line))) {
      // An earlier version kept a page per source: only the source's name is still read.
      seen(match[1], match[2]);
    } else if ((match = /^Pending ([^/\s]+\/[^/\s]+\/\S+): (.+)$/.exec(line))) {
      const tries = /^(.*) \(try (\d+)\)$/.exec(match[2]);
      const why = tries ? tries[1] : match[2];
      const enrich = /^enrich (\S+)(?: from (\d+))?$/.exec(why);
      const count = Number(tries?.[2] ?? 0);
      cp.pending.set(
        match[1],
        enrich
          ? { kind: "enrich", page: enrich[1], from: Number(enrich[2] ?? 1), tries: count }
          : { kind: "retry", reason: why, tries: count },
      );
    } else if (line.trim()) {
      cp.other.push(line);
    }
  }
  return cp;
}

function renderCheckpoint(cp) {
  const why = (p) =>
    `${p.kind === "enrich" ? `enrich ${p.page}${p.from > 1 ? ` from ${p.from}` : ""}` : p.reason} (try ${p.tries})`;
  return (
    [
      `Start: ${cp.start}`,
      ...[...cp.cursors].toSorted(byKey).map(([brain, c]) => `Cursor ${brain}: ${c.at} ${c.slug}`),
      ...[...cp.sources]
        .toSorted(byKey)
        .map(
          ([brain, sources]) =>
            `Sources ${brain}: ${[...sources].toSorted((a, b) => byKey([a], [b])).join(" ")}`,
        ),
      ...[...cp.pending].toSorted(byKey).map(([key, p]) => `Pending ${key}: ${why(p)}`),
      ...cp.other,
    ].join("\n") + "\n"
  );
}

// The arguments of the next window read: GBrain names them in `next`, or gives only a cursor.
function nextWindowArgs(window, previous) {
  const { next } = window;
  if (typeof next === "string") {
    const json = /\{[\s\S]*\}/.exec(next)?.[0];
    if (json) {
      return JSON.parse(json);
    }
  } else if (next && typeof next === "object") {
    const { tool: _tool, ...args } = next.args ?? next.arguments ?? next;
    return args;
  }
  return { ...previous, cursor: window.next_cursor };
}

async function discoverBrains(named) {
  const found = new Map();
  for (const tool of ["list_pages", "get_page"]) {
    for (const handle of await catalog.search(tool, { limit: 50 })) {
      const ns = /^MCP\.([^.]+)\./.exec(handle.callableName)?.[1];
      if (handle.source === "mcp" && handle.toolName === tool && ns) {
        found.set(ns, { ...found.get(ns), [tool]: handle });
      }
    }
  }
  const brains = [];
  for (const { list_pages: list, get_page: get } of found.values()) {
    const name = list && get ? (await list.describe())?.server?.serverName : undefined;
    if (name) {
      brains.push({ name, list, get });
    }
  }
  brains.sort((a, b) => byKey([a.name], [b.name]));
  return {
    brains: named?.length ? brains.filter((brain) => named.includes(brain.name)) : brains,
    missing: (named ?? []).filter((name) => !brains.some((brain) => brain.name === name)),
  };
}

async function listBrain(brain, cp, startIso) {
  const cursor = cp.cursors.get(brain.name);
  const result = await brain.list({
    source_id: "__all__",
    sort: "updated_asc",
    limit: LIST_LIMIT,
    ...(cursor
      ? { updated_after: cursor.at, updated_after_slug: cursor.slug }
      : startIso
        ? { updated_after: startIso }
        : {}),
  });
  if (result.isError) {
    throw new Error(`listing failed: ${clip(mcpText(result), 160)}`);
  }
  const rows = result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text.trim())
    .filter((text) => text.startsWith("[") && !text.startsWith("[gbrain notice"))
    .flatMap((text) => JSON.parse(text))
    .filter((row) => row.slug && row.source_id && row.updated_at_iso);
  return { rows, truncated: mcpText(result).includes("listing_truncated") };
}

// Reads one page whole, or in windows, and saves the results for gbrain-pages.mjs.
async function readPage(brain, target, file) {
  const base = { slug: target.slug, source_id: target.source_id };
  const first = await brain.get({ ...base, include_content: true, content_only: true });
  if (first.isError) {
    const why = clip(mcpText(first), 160);
    return /not.?found|deleted|no such page/i.test(why)
      ? { skipped: true }
      : { retry: `read failed: ${why}` };
  }
  const page = mcpJson(first);
  let results = [first];
  if (typeof page.content !== "string" && !page.quarantined && !page.deleted_at) {
    results = [];
    let args = { ...base, body: "window", view: "markdown" };
    for (let n = 0; n < MAX_WINDOWS; n++) {
      const result = await brain.get(args);
      if (result.isError) {
        return { retry: `window read failed: ${clip(mcpText(result), 160)}` };
      }
      results.push(result);
      const window = mcpJson(result);
      if (!window.next_cursor) {
        break;
      }
      args = nextWindowArgs(window, args);
    }
  }
  await write({
    path: file,
    content: JSON.stringify({ source: target.source_id, slug: target.slug, results }),
  });
  return { revision: String(page.revision ?? "") };
}

// The source page of a GBrain page this import already holds, whichever source of the brain it is in.
async function importedPage(ctx, brain, source, slug) {
  const name = `${brain}/${slug}`;
  if (!ctx.imported.has(name)) {
    let id;
    for (const candidate of new Set([source, ...(ctx.cp.sources.get(brain) ?? [])])) {
      // A source Knowledge holds answers with its receipt, whatever hash is asked about.
      const check = await ctx.call("knowledge_source_check", {
        provider: PROVIDER,
        key: `${PROVIDER}:${brain}/${candidate}/${slug}`,
        sha256: "0".repeat(64),
      });
      id = check.receipt?.items?.[0]?.id;
      if (id) {
        break;
      }
    }
    ctx.imported.set(name, id);
  }
  return ctx.imported.get(name);
}

// A body keeps the connection: a link to a page already imported becomes a link to its source
// page, and any other becomes its words and its GBrain citation.
async function renderLinks(ctx, brain, source, text) {
  let out = "";
  let at = 0;
  for (const match of text.matchAll(GBRAIN_LINK)) {
    const slug = match[1].trim();
    const label = (match[2] ?? slug).trim();
    const id = await importedPage(ctx, brain, source, slug);
    const citation = `${PROVIDER}:${brain}/${source}/${slug}`;
    out +=
      text.slice(at, match.index) +
      (id ? `[[${id}|${label}]]` : label === slug ? citation : `${label} (${citation})`);
    at = match.index + match[0].length;
  }
  return out + text.slice(at);
}

// The claim GBrain already extracted from an atom or event page, as a claim under its source page.
async function extractedClaim(ctx, brain, source, row, page, evidence) {
  const { quote, ...claim } = row.claim;
  return {
    ...claim,
    title: plainLinks(claim.title),
    body: await renderLinks(ctx, brain, source, claim.body),
    source_page: page,
    dependencies: [page],
    evidence: [{ ...evidence, attribution: row.citation, ...(quote ? { quote } : {}) }],
  };
}

const receiptProblem = (receipt) =>
  receipt.state && receipt.state !== "published"
    ? `${receipt.state}: ${receipt.message ?? ""}`
    : "";

// Retains one page's original and publishes its source page, with the claim GBrain already extracted.
async function importPage(ctx, brain, row, revision) {
  const { original, source } = row;
  if (!original.bytes) {
    return { outcome: "skipped" };
  }
  for (const other of ctx.readBrains.filter((name) => name !== brain)) {
    const seen = await ctx.call("knowledge_source_check", {
      provider: PROVIDER,
      key: `${PROVIDER}:${other}/${source}/${row.id}`,
      sha256: original.sha256,
    });
    if (seen.state === "unchanged") {
      return { outcome: "duplicate" };
    }
  }
  const key = `${PROVIDER}:${brain}/${source}/${row.id}`;
  const identity = { provider: PROVIDER, key, sha256: original.sha256 };
  const check = await ctx.call("knowledge_source_check", identity);
  if (check.state === "unchanged") {
    return { outcome: "unchanged", receipt: check.receipt };
  }
  const attached = await ctx.call("knowledge_attach_file", {
    requestId: uuid("attach", key, original.sha256),
    expectedVaultId: ctx.fence.expectedVaultId,
    filename: `gbrain-${brain}-${original.sha256.slice(0, 12)}.md`,
    mediaType: "text/markdown",
    attribution: `${key}; revision ${revision}`,
    filePath: original.file,
    sha256: original.sha256,
  });
  if (attached.state !== "complete" || !attached.evidence) {
    throw new Error("the original was not retained");
  }
  const { evidence } = attached;
  const title = plainLinks(row.title ?? row.id);
  const items = [
    {
      key: "page",
      kind: "page",
      input: {
        title: `${clip(title, 180)} · ${original.sha256.slice(0, 10)}`,
        type: "source",
        body: `GBrain ${row.type ?? "page"}: ${title}.\n\nOrigin: ${key}; revision ${revision}. The attachment keeps the page's markdown word for word.`,
        fields: {
          provider: PROVIDER,
          source_key: key,
          ...(revision ? { source_revision: revision } : {}),
        },
        attachments: [evidence],
      },
    },
  ];
  if (row.claim) {
    items.push({
      key: "claim",
      kind: "claim",
      input: await extractedClaim(ctx, brain, source, row, "@page", evidence),
    });
  }
  // The batch goes under the identity of the original it retains; changed bytes name the earlier one.
  const receipt = await ctx.call("knowledge_publish_batch", {
    requestId: uuid("publish", key, original.sha256),
    ...ctx.fence,
    source: identity,
    ...(check.state === "changed" ? { expectedPreviousRequestId: check.receipt.requestId } : {}),
    items,
  });
  const problem = receiptProblem(receipt);
  if (problem) {
    throw new Error(problem);
  }
  return { outcome: check.state === "changed" ? "changed" : "imported", receipt };
}

// Replaces a claim an earlier import wrote with a GBrain link in it, which Knowledge reads as a
// link to a record that does not exist, by the same claim as it is rendered now.
async function correctClaim(ctx, brain, source, row, [page, claim]) {
  const record = await ctx.call("knowledge_record", { id: page.id, includeEvidence: true });
  const evidence = record.evidence?.[0];
  if (!evidence) {
    throw new Error("its source page has no retained original");
  }
  const fixed = await ctx.call("knowledge_correct", {
    requestId: uuid("correct", claim.id, claim.hash),
    id: claim.id,
    expectedRevision: claim.revision,
    expectedHash: claim.hash,
    ...ctx.fence,
    reason:
      "The claim carried a GBrain page link, which names no Knowledge record. This is the same claim with the link resolved.",
    replacement: {
      kind: "claim",
      ...(await extractedClaim(ctx, brain, source, row, page.id, {
        path: evidence.path,
        sha256: evidence.sha256,
      })),
    },
  });
  const problem =
    receiptProblem(fixed) ||
    (
      await verifyAll(ctx, [
        {
          id: fixed.id,
          expectedRevision: fixed.revision,
          expectedHash: fixed.hash,
          source_page: page.id,
          expectedDependencies: [page.id],
        },
      ])
    ).get(fixed.id);
  if (problem) {
    throw new Error(problem);
  }
}

// The IDs `knowledge_verify` fails, with the problem code.
async function verifyAll(ctx, records) {
  const failed = new Map();
  for (let from = 0; from < records.length; from += 100) {
    const chunk = records.slice(from, from + 100);
    let page = { nextOffset: 0 };
    for (let pass = 0; pass < 20 && typeof page.nextOffset === "number"; pass++) {
      page = await ctx.call("knowledge_verify", {
        records: chunk,
        limit: 50,
        offset: page.nextOffset,
        ...(page.snapshot ? { snapshot: page.snapshot } : {}),
      });
      for (const problem of page.problems ?? []) {
        failed.set(problem.id, problem.code);
      }
      if (page.failed && !page.problems?.length) {
        chunk.forEach((record) => failed.set(record.id, "failed"));
      }
    }
  }
  return failed;
}

// Reads, imports and verifies one brain's targets. A page that fails stays in `failures`.
async function importBatch(ctx, brain, targets) {
  const dir = `${ctx.workDir}/${brain.name}/${uuid(...targets.map((target) => target.key)).slice(0, 12)}`;
  const counts = { imported: 0, claims: 0, unchanged: 0, duplicates: 0, skipped: 0 };
  const failures = new Map();
  const enrich = [];
  const fail = (target, why) =>
    failures.set(target.key, {
      kind: "retry",
      reason: clip(why, 200),
      tries: (ctx.cp.pending.get(target.key)?.tries ?? 0) + 1,
    });

  const reads = [];
  let processed = 0;
  for (const [index, target] of targets.entries()) {
    if (index > 0 && Date.now() - ctx.started > ctx.budgetMs) {
      break;
    }
    processed = index + 1;
    const file = `${dir}/read-${index}.json`;
    try {
      const read = await readPage(brain, target, file);
      if (read.skipped) {
        counts.skipped++;
      } else if (read.retry) {
        fail(target, read.retry);
      } else {
        reads.push({ target, revision: read.revision, file });
      }
    } catch (error) {
      fail(target, `read failed: ${error.message}`);
    }
  }

  const published = [];
  if (reads.length) {
    // The reader writes its lines to a file, read back with a plain `cat`: an output-compacting
    // plugin such as tokenjuice cuts a command's printed lines, but leaves a file read whole.
    const rowsFile = `${dir}/rows.jsonl`;
    await ctx.sh(
      `node ${shellQuote(ctx.pagesScript)} --brain ${shellQuote(brain.name)} --originals ${shellQuote(`${dir}/originals`)} ${reads.map(({ file }) => `--input ${shellQuote(file)}`).join(" ")} > ${shellQuote(rowsFile)}`,
    );
    const printed = await ctx.sh(`cat ${shellQuote(rowsFile)}`);
    const output = jsonLines(printed);
    const summary = output.find((line) => Array.isArray(line.incomplete));
    const rows = output.filter(
      (line) => typeof line.id === "string" && typeof line.class === "string",
    );
    if (!summary || rows.length !== summary.pages) {
      // Sizes only: the printed lines hold page text.
      const lines = printed.split("\n").filter((line) => line.trim());
      throw new Error(
        `The page reader's output is incomplete (${reads.length} pages read, ${lines.length} lines printed, ${output.length} parsed, ${rows.length} rows, summary ${summary ? `of ${summary.pages}` : "missing"}, ${printed.length} characters)`,
      );
    }
    for (const { target, revision } of reads) {
      const at = (page) =>
        page.source === target.source_id && (page.id ?? page.slug) === target.slug;
      const row = rows.find(at);
      if (summary.incomplete.some(at)) {
        fail(target, "incomplete read");
      } else if (!row) {
        counts.skipped++;
      } else {
        try {
          const result = await importPage(ctx, brain.name, row, revision);
          if (result.outcome === "skipped") {
            counts.skipped++;
          } else if (result.outcome === "duplicate") {
            counts.duplicates++;
          } else {
            published.push({ target, row, ...result });
            // A later link to this page is looked up under its source, whichever page names it.
            const sources = ctx.cp.sources.get(brain.name) ?? new Set();
            ctx.cp.sources.set(brain.name, sources.add(row.source));
          }
        } catch (error) {
          fail(target, error.message);
        }
      }
    }
  }

  // A page published now is checked against its receipt; one published earlier only has to be current.
  const problems = await verifyAll(
    ctx,
    published.flatMap(({ outcome, receipt }) =>
      receipt.items.map((item, index) =>
        outcome === "unchanged"
          ? { id: item.id }
          : {
              id: item.id,
              expectedRevision: item.revision,
              expectedHash: item.hash,
              ...(index
                ? { source_page: receipt.items[0].id, expectedDependencies: [receipt.items[0].id] }
                : {}),
            },
      ),
    ),
  );
  for (const page of published) {
    const { items } = page.receipt;
    const bad = items.find((item) => problems.has(item.id));
    // Only a claim written before links were rendered can hold one Knowledge cannot resolve.
    const badLink =
      page.outcome === "unchanged" && bad === items[1] && problems.get(bad?.id) === MISSING_LINK;
    if (badLink) {
      try {
        await correctClaim(ctx, brain.name, page.target.source_id, page.row, items);
        counts.imported++;
        counts.claims++;
      } catch (error) {
        fail(page.target, `link repair failed: ${error.message}`);
      }
    } else if (bad) {
      fail(page.target, `verification failed: ${problems.get(bad.id)}`);
    } else if (page.outcome === "unchanged") {
      counts.unchanged++;
    } else {
      counts.imported++;
      counts.claims += items.length > 1 ? 1 : 0;
      if (page.row.class === "enrich") {
        enrich.push({ key: page.target.key, page: items[0].id });
      }
    }
  }
  await ctx.sh(`rm -rf ${shellQuote(dir)}`).catch((error) => ctx.errors.push(error.message));
  return { done: targets.slice(0, processed), counts, failures, enrich };
}

// The next lines of a page's retained original, numbered, from the line its pending entry names.
async function readPart(ctx, pending) {
  const record = await ctx.call("knowledge_record", { id: pending.page, includeEvidence: true });
  const evidence = record.evidence?.[0];
  if (!evidence) {
    throw new Error("its source page has no retained original");
  }
  const locator = { id: pending.page, path: evidence.path, sha256: evidence.sha256 };
  let text = "";
  let cursor;
  let total;
  do {
    const read = await ctx.call("knowledge_evidence_read", {
      ...locator,
      maxChars: 3000,
      ...(cursor ? { cursor } : { startLine: pending.from }),
    });
    text += read.text;
    total = read.range.endLine;
    cursor = read.nextCursor;
  } while (cursor && text.length < PART_CHARS);
  const lines = text.split("\n");
  // More text follows: the part ends at its last whole line. One line longer than a part is cut.
  if (cursor && lines.length > 1) {
    lines.pop();
  }
  const to = pending.from + lines.length - 1;
  // A file that ends in a newline has an empty last line: it is counted, not shown.
  if (to === total && lines.length > 1 && lines.at(-1) === "") {
    lines.pop();
  }
  return {
    title: String(record.record?.title ?? "").replace(/ · [a-f0-9]{10}$/, ""),
    path: evidence.path,
    sha256: evidence.sha256,
    from: pending.from,
    to,
    total,
    text: lines.map((line, index) => `${pending.from + index}: ${line}`).join("\n"),
  };
}

// Publishes the claims a model read in one part under the page's source page, each citing its lines.
async function publishClaims(ctx, asked, claims) {
  const citation = `${PROVIDER}:${asked.key}`;
  const [brain, source] = asked.key.split("/");
  const subjects = new Map();
  const items = [];
  // An answer is read generously: one claim instead of a list, or a bare sentence, still counts.
  for (const given of [claims].flat().slice(0, MAX_CLAIMS)) {
    const claim = typeof given === "string" ? { text: given } : (given ?? {});
    const body = typeof claim.text === "string" ? claim.text.trim() : "";
    if (!body) {
      continue;
    }
    // Lines outside the part cite the whole part: the claim was read there.
    const cited = [claim.lines]
      .flat()
      .filter((line) => Number.isInteger(line) && line >= asked.from && line <= asked.to);
    const lines = cited.length ? cited : [asked.from, asked.to];
    const about = typeof claim.about === "string" ? clip(claim.about.trim(), 200) : "";
    if (about && !subjects.has(about)) {
      // Knowledge resolves an exact title or alias and never picks between two pages.
      const found = await ctx.call("knowledge_lookup", { query: about });
      const [hit] = found.hits ?? [];
      const entity =
        found.outcome === "found" &&
        found.hits.length === 1 &&
        !hit.kind &&
        !["source", "note"].includes(hit.type);
      subjects.set(about, entity ? hit.id : undefined);
    }
    items.push({
      key: `c${items.length}`,
      kind: "claim",
      input: {
        title: clip(plainLinks(body), 200),
        // A model can copy a GBrain link out of the page: it is rendered like the page's own.
        body: await renderLinks(ctx, brain, source, clip(body, 2000)),
        claim_kind: CLAIM_KINDS.has(claim.kind) ? claim.kind : "fact",
        assertion_origin: "source",
        attribution: citation,
        source_page: asked.page,
        dependencies: [asked.page],
        // A subject Knowledge has no page for stays a hint: the Consolidation scribe files it.
        ...(subjects.get(about) ? { entities: [subjects.get(about)] } : {}),
        ...(about && !subjects.get(about) ? { subject_hint: about } : {}),
        evidence: [
          {
            path: asked.path,
            sha256: asked.sha256,
            start_line: Math.min(...lines),
            end_line: Math.max(...lines),
            attribution: citation,
          },
        ],
      },
    });
  }
  if (!items.length) {
    return 0;
  }
  const receipt = await ctx.call("knowledge_publish_batch", {
    // The same answer replays the same request; a different answer to the same part is a new one.
    requestId: uuid("claims", asked.key, asked.page, asked.from, sha256(JSON.stringify(items))),
    ...ctx.fence,
    items,
  });
  const problem = receiptProblem(receipt);
  if (problem) {
    throw new Error(problem);
  }
  const failed = await verifyAll(
    ctx,
    receipt.items.map((item) => ({
      id: item.id,
      expectedRevision: item.revision,
      expectedHash: item.hash,
      source_page: asked.page,
      expectedDependencies: [asked.page],
    })),
  );
  if (failed.size) {
    throw new Error(`verification failed: ${[...failed.values()][0]}`);
  }
  return items.length;
}

// One call. `saved` is what the run's earlier calls left in the session store: its settings,
// totals and the part handed out last. Returns the result and the state to save.
async function run(given, saved) {
  // The first call's settings hold for the whole run: a later call only answers.
  const settings = saved?.settings ?? given;
  const limit = Math.min(25, Math.max(1, Math.floor(given.limit ?? settings.limit ?? 10)));
  const share = Number.isFinite(settings.share) ? settings.share : 10;
  const totals = {
    read: 0,
    imported: 0,
    claims: 0,
    enriched: 0,
    nothing: 0,
    unenriched: 0,
    extracted: 0,
    unchanged: 0,
    duplicates: 0,
    skipped: 0,
    ...saved?.totals,
  };
  const tools = new Map();
  const ctx = {
    started: Date.now(),
    budgetMs: settings.budgetMs ?? 45000,
    workDir: String(settings.workDir ?? ".openclaw/tmp/gbrain-import").replace(/\/+$/, ""),
    errors: [],
    imported: new Map(),
    call: async (name, input) => {
      if (!tools.has(name)) {
        const global = globalThis[name];
        tools.set(
          name,
          typeof global === "function"
            ? global
            : (await catalog.search(name, { limit: 5 })).find(
                (handle) => handle.callableName === name,
              ),
        );
      }
      if (!tools.get(name)) {
        throw new Error(`The ${name} tool is not available to this run`);
      }
      return tools.get(name)(input);
    },
    sh: async (command) => {
      const result = await exec({ command });
      if (result.status !== "completed" || result.exitCode !== 0) {
        throw new Error(
          `Command failed: ${clip(String(result.aggregated ?? result.message ?? ""), 400)}`,
        );
      }
      if (result.tokenjuice?.compacted) {
        throw new Error("The command's output came back compacted (tokenjuice), not whole");
      }
      return result.aggregated ?? "";
    },
  };

  const status = await ctx.call("knowledge_status", {});
  if (!status.writesEnabled) {
    return { result: { ok: false, failed: "Knowledge writes are off for this run" } };
  }
  ctx.fence = {
    expectedVaultId: status.vault,
    expectedOntologyFingerprint: status.ontologyFingerprint,
  };

  const location = /^Skill location: (.+)\/SKILL\.md$/m.exec(
    await skills.read("knowledge-gbrain-ingest"),
  )?.[1];
  if (!location) {
    throw new Error("The skill's location is not in its instructions");
  }
  ctx.pagesScript = `${location}/scripts/gbrain-pages.mjs`;
  await ctx.sh(`test -f ${shellQuote(ctx.pagesScript)}`);

  const { brains, missing } = await discoverBrains(settings.brains);
  if (!brains.length) {
    return {
      result: {
        ok: false,
        failed: settings.brains?.length
          ? `none of the named GBrain brains (${settings.brains.join(", ")}) is connected and lists list_pages and get_page`
          : "no connected GBrain MCP server lists list_pages and get_page to OpenClaw (GBrain lists only its memory tools by default: https://docs.openclaw.ai/plugins/knowledge/scribes#connect-gbrain)",
      },
    };
  }
  ctx.readBrains = brains.map((brain) => brain.name);
  const skipped = missing.map((name) => ({
    name,
    state: "skipped",
    why: "not connected, or it does not list list_pages and get_page",
  }));

  // The checkpoint page holds the import's whole state.
  let page = (await ctx.call("knowledge_lookup", { query: CHECKPOINT_TITLE })).hits?.find(
    (hit) => hit.title === CHECKPOINT_TITLE,
  );
  if (!page) {
    if (!settings.start) {
      throw new Error("There is no checkpoint page yet: pass start, all or YYYY-MM-DD");
    }
    page = await ctx.call("knowledge_save_page", {
      requestId: uuid("checkpoint", CHECKPOINT_TITLE),
      ...ctx.fence,
      title: CHECKPOINT_TITLE,
      type: "note",
      body: `Start: ${settings.start}\n`,
    });
  }
  const checkpoint = await ctx.call("knowledge_record", { id: page.id, maxChars: 48000 });
  if (checkpoint.nextOffset) {
    throw new Error("The checkpoint page is too long to read whole");
  }
  const cp = parseCheckpoint(checkpoint.record.body);
  ctx.cp = cp;
  const minutes = -new Date().getTimezoneOffset();
  const part = (n) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  const offset =
    settings.utcOffset ?? `${minutes < 0 ? "-" : "+"}${part(minutes / 60)}:${part(minutes % 60)}`;
  ctx.startIso = /^\d{4}-\d{2}-\d{2}$/.test(cp.start) ? `${cp.start}T00:00:00${offset}` : undefined;

  // The answer to the part the last call handed out. An answer to anything else changes nothing.
  const answered = saved?.asked;
  const waiting = answered ? cp.pending.get(answered.key) : undefined;
  let found = answered?.found ?? 0;
  if (given.claims !== undefined) {
    if (
      waiting?.kind !== "enrich" ||
      waiting.page !== answered.page ||
      waiting.from !== answered.from
    ) {
      ctx.errors.push("These claims answer no page this run handed out, so they were not saved");
    } else {
      try {
        const count = await publishClaims(ctx, answered, given.claims);
        found += count;
        totals.extracted += count;
        if (answered.to < answered.total) {
          cp.pending.set(answered.key, { ...waiting, from: answered.to + 1, tries: 0 });
        } else {
          cp.pending.delete(answered.key);
          totals[found ? "enriched" : "nothing"]++;
        }
      } catch (error) {
        // The page stays imported; only its claims are lost, and the run goes on.
        ctx.errors.push(`The claims of ${answered.key} were not saved: ${error.message}`);
        cp.pending.delete(answered.key);
        totals.unenriched++;
      }
    }
  }

  // A run's share is the pages its model answered or gave up on. Pages wait in the checkpoint,
  // and nothing new is imported while one waits, so a run never leaves more than a batch behind.
  const spent = () => totals.enriched + totals.nothing + totals.unenriched;
  const queue = () =>
    [...cp.pending]
      .filter(
        ([key, pending]) => pending.kind === "enrich" && ctx.readBrains.includes(key.split("/")[0]),
      )
      .toSorted(byKey);
  const importing = spent() < share && !queue().length;
  // Pages an earlier call could not import are read again with the next batch.
  const due = importing
    ? [...cp.pending]
        .filter(
          ([, pending]) =>
            pending.kind === "retry" &&
            // Pages an earlier version parked for its own link bug get one more try: its repair.
            (pending.tries < MAX_TRIES ||
              (pending.tries === MAX_TRIES &&
                pending.reason === `verification failed: ${MISSING_LINK}`)),
        )
        .toSorted(byKey)
        .map(([key]) => {
          const [name, source, ...slug] = key.split("/");
          return { key, brain: name, source_id: source, slug: slug.join("/") };
        })
    : [];
  let brain;
  let retries = [];
  let listed = [];
  const remaining = { atLeast: 0, exact: true };
  for (const [index, candidate] of brains.entries()) {
    try {
      const listing = await listBrain(candidate, cp, ctx.startIso);
      const mine = due.filter((entry) => entry.brain === candidate.name).slice(0, limit);
      if (mine.length || listing.rows.length) {
        brain = candidate;
        retries = mine;
        listed = importing ? listing.rows.slice(0, limit - mine.length) : [];
        remaining.atLeast = listing.rows.length - listed.length;
        remaining.exact = !listing.truncated && index === brains.length - 1;
        break;
      }
    } catch (error) {
      ctx.errors.push(`${candidate.name}: ${error.message}`);
      skipped.push({ name: candidate.name, state: "skipped", why: error.message });
    }
  }
  if (!brain && skipped.length === missing.length + brains.length) {
    throw new Error(ctx.errors.join("; "));
  }

  const newTargets = listed.map((row) => ({
    brain: brain.name,
    source_id: row.source_id,
    slug: row.slug,
    key: `${brain.name}/${row.source_id}/${row.slug}`,
    row,
  }));
  const targets = [...retries, ...newTargets];
  let batch = { imported: 0, claims: 0, unchanged: 0, duplicates: 0, skipped: 0, pending: 0 };
  if (targets.length) {
    const result = await importBatch(ctx, brain, targets);
    totals.read += result.done.length;
    batch = { ...result.counts, pending: result.failures.size };
    for (const retry of retries.filter((entry) => result.done.includes(entry))) {
      cp.pending.delete(retry.key);
    }
    for (const entry of result.enrich) {
      cp.pending.set(entry.key, { kind: "enrich", page: entry.page, from: 1, tries: 0 });
    }
    for (const [key, pending] of result.failures) {
      cp.pending.set(key, pending);
    }
    const last = result.done.findLast((entry) => entry.row);
    if (last) {
      cp.cursors.set(brain.name, { at: last.row.updated_at_iso, slug: last.slug });
    }
  }

  // The one part this call hands out. A part nobody answered in three hand-outs is given up.
  let handed;
  let asked;
  while (!handed && spent() < share) {
    const [next] = queue();
    if (!next) {
      break;
    }
    const [key, pending] = next;
    try {
      if (pending.tries >= MAX_TRIES) {
        throw new Error("it was handed out three times and never answered");
      }
      const read = await readPart(ctx, pending);
      cp.pending.set(key, { ...pending, tries: pending.tries + 1 });
      const { text, title, ...where } = read;
      asked = { key, page: pending.page, ...where, found: key === answered?.key ? found : 0 };
      handed = {
        key,
        title,
        lines: [read.from, read.to],
        of: read.total,
        ...(read.to < read.total ? { more: true } : {}),
        text,
      };
    } catch (error) {
      ctx.errors.push(`${key} was left without claims: ${error.message}`);
      cp.pending.delete(key);
      totals.unenriched++;
    }
  }

  const body = renderCheckpoint(cp);
  if (body !== checkpoint.record.body) {
    await ctx.call("knowledge_edit_body", {
      requestId: uuid("checkpoint", checkpoint.record.id, checkpoint.record.hash, body),
      id: checkpoint.record.id,
      ...ctx.fence,
      expectedRevision: checkpoint.record.revision,
      expectedHash: checkpoint.record.hash,
      start: 0,
      end: checkpoint.record.body.length,
      replacement: body,
      reason: "GBrain pages imported and verified; cursors and pending pages updated.",
    });
  }

  for (const key of ["imported", "claims", "unchanged", "duplicates", "skipped"]) {
    totals[key] += batch[key];
  }
  const retryLines = [...cp.pending].filter(([, pending]) => pending.kind === "retry");
  // Done only when this call looked for pages to import and found none.
  const stop = handed
    ? undefined
    : spent() >= share
      ? "share"
      : importing && !targets.length
        ? "done"
        : undefined;
  return {
    result: {
      ok: true,
      ...(stop ? { stop } : {}),
      next: handed
        ? ANSWER
        : stop
          ? "Stop calling. End with the status line your prompt asks for; `report` is its sentence."
          : "Call gbrainImport({}) again.",
      report: [
        `GBrain pages read ${totals.read}, imported ${totals.imported}, unchanged ${totals.unchanged}, duplicates ${totals.duplicates}, skipped ${totals.skipped}, left pending ${retryLines.length}`,
        `claims written ${totals.claims + totals.extracted}, ${totals.claims} of them from atoms and events`,
        `pages enriched ${totals.enriched}, ${totals.nothing} had nothing to add, ${totals.unenriched} left without claims`,
        `${remaining.exact ? "" : "at least "}${remaining.atLeast + queue().length} pages remaining`,
        ...(skipped.length
          ? [`brains skipped: ${skipped.map((entry) => `${entry.name} (${entry.why})`).join(", ")}`]
          : []),
      ].join("; "),
      ...(handed ? { page: handed } : {}),
      batch: { listed: newTargets.length, ...batch },
      totals: {
        ...totals,
        queued: queue().length,
        pending: retryLines.length,
        remaining: remaining.atLeast,
      },
      remaining,
      pending: retryLines.map(([key, pending]) => ({
        key,
        why: pending.reason,
        tries: pending.tries,
      })),
      brains: [...ctx.readBrains.map((name) => ({ name, state: "read" })), ...skipped],
      errors: ctx.errors,
    },
    state: { settings, totals, asked },
  };
}

// A run's settings, totals and the part it handed out last live in the session store, so a later
// call passes only its answer.
// oxlint-disable-next-line eslint/no-unused-vars -- The loader's new Function wrapper returns it.
async function gbrainImport(params) {
  try {
    if (typeof load !== "function" || typeof store !== "function") {
      return {
        ok: false,
        failed: "the GBrain import needs Code Mode's session store (load and store)",
      };
    }
    // Nothing saved yet means this is the run's first call, however the store says so.
    const saved = (await load(STATE_KEY).catch(() => undefined)) ?? undefined;
    const { result, state } = await run(params ?? {}, saved);
    if (state) {
      await store(STATE_KEY, state);
    }
    return result;
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}
