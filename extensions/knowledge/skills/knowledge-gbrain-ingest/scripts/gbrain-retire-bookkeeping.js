// Code Mode guest program, run by hand and not part of any scribe run. An earlier version of the
// GBrain import wrote two kinds of bookkeeping page the import no longer uses: a `snapshot` page
// per batch and a `canonical` page per GBrain source, which every imported source page depended
// on. This retires them with Knowledge's own tools and deletes no file. Load it in one exec with
//   new Function((await skills.read("knowledge-gbrain-ingest", "scripts/gbrain-retire-bookkeeping.js")) + "\nreturn retireGbrainBookkeeping;")()
// Call it with {} first: a dry run that counts and writes nothing. Then call it with
// { apply: true } until `remaining` is 0; every call does a bounded amount and a repeated call
// goes on where the last one stopped.
//
// Knowledge hides a record whose dependency is withdrawn, so a canonical page is withdrawn only
// after every source page that depends on it has that dependency removed. Withdrawing it first
// would take every imported page and claim out of what Knowledge answers with.

const PAGE_EDITS = 25;
const REASON =
  "Bookkeeping page of an earlier GBrain import. The import now keys each page by its own source identity and no longer uses it.";

const requestId = () =>
  "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () =>
    Math.floor(Math.random() * 16).toString(16),
  );

// oxlint-disable-next-line eslint/no-unused-vars -- The loader's new Function wrapper returns it.
async function retireGbrainBookkeeping({ apply = false, limit = 200, budgetMs = 40000 } = {}) {
  const started = Date.now();
  const spent = () => Date.now() - started > budgetMs;
  const tools = new Map();
  const call = async (name, input) => {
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
  };
  const status = await call("knowledge_status", {});
  if (apply && !status.writesEnabled) {
    return { ok: false, failed: "Knowledge writes are off for this run" };
  }
  const fence = {
    expectedVaultId: status.vault,
    expectedOntologyFingerprint: status.ontologyFingerprint,
  };
  const errors = [];
  const found = { snapshots: 0, canonical: 0, attached: 0 };
  const done = { snapshotsWithdrawn: 0, pagesDetached: 0, canonicalWithdrawn: 0 };
  let writes = 0;
  let partial = false;
  const stop = () => {
    partial ||= spent() || writes >= limit;
    return partial;
  };

  // The pages by their titles, then by the fields the import gave them.
  const pages = { snapshot: [], canonical: [] };
  for (let offset = 0; offset !== null && !spent();) {
    // Every source page, not a text query: a query goes through the keyword index, which can
    // miss records it has not indexed yet. The fields decide; the title only skips reads.
    const listed = await call("knowledge_records", {
      kind: "page",
      type: "source",
      limit: 100,
      offset,
    });
    for (const row of listed.records ?? []) {
      if (/^GBrain\b/.test(row.title ?? "")) {
        const { record } = await call("knowledge_record", { id: row.id, maxChars: 2000 });
        const role = record?.fields?.source_role;
        if (record?.fields?.provider === "gbrain" && pages[role]) {
          pages[role].push(record);
        }
      }
    }
    offset = listed.nextOffset ?? null;
  }
  found.snapshots = pages.snapshot.length;
  found.canonical = pages.canonical.length;
  const withdraw = async (record) => {
    writes++;
    await call("knowledge_withdraw", {
      requestId: requestId(),
      id: record.id,
      expectedRevision: record.revision,
      expectedHash: record.hash,
      expectedVaultId: fence.expectedVaultId,
      reason: REASON,
    });
  };

  // A snapshot page has nothing under it.
  for (const snapshot of pages.snapshot) {
    if (!apply || stop()) {
      break;
    }
    try {
      await withdraw(snapshot);
      done.snapshotsWithdrawn++;
    } catch (error) {
      errors.push(`snapshot ${snapshot.id}: ${error.message}`);
    }
  }

  for (const canonical of pages.canonical) {
    const dependents = (offset) =>
      call("knowledge_connections", {
        id: canonical.id,
        direction: "dependents",
        limit: 100,
        offset,
      });
    // What still depends on it, without the snapshot pages a dry run left in place.
    const waiting = pages.snapshot.filter((page) => page.dependencies?.includes(canonical.id));
    const attached = (await dependents(0)).total - (apply ? 0 : waiting.length);
    found.attached += Math.max(0, attached);
    if (!apply) {
      continue;
    }
    // Detached pages leave the list, so each pass reads its start again.
    let left = attached;
    for (let skipped = 0; left > skipped && !stop();) {
      const rows = (await dependents(skipped)).connections.slice(
        0,
        Math.min(PAGE_EDITS, limit - writes),
      );
      if (!rows.length) {
        break;
      }
      const items = [];
      for (const row of rows) {
        const { record, nextOffset } = await call("knowledge_record", { id: row.id });
        // Only a page read whole, that still names this dependency, is edited.
        if (record?.title && !nextOffset && record.dependencies?.includes(canonical.id)) {
          items.push({
            key: `p${items.length}`,
            kind: "page",
            input: {
              id: record.id,
              expectedRevision: record.revision,
              expectedHash: record.hash,
              title: record.title,
              body: record.body ?? "",
              dependencies: record.dependencies.filter((id) => id !== canonical.id),
            },
          });
        }
      }
      skipped += rows.length - items.length;
      if (!items.length) {
        continue;
      }
      try {
        writes += items.length;
        const receipt = await call("knowledge_publish_batch", {
          requestId: requestId(),
          ...fence,
          items,
        });
        if (receipt.state && receipt.state !== "published") {
          throw new Error(`${receipt.state}: ${receipt.message ?? ""}`);
        }
        done.pagesDetached += items.length;
        left -= items.length;
      } catch (error) {
        errors.push(`pages of ${canonical.title}: ${error.message}`);
        skipped += items.length;
      }
    }
    if (partial || (await dependents(0)).total > 0) {
      continue;
    }
    try {
      const { record } = await call("knowledge_record", { id: canonical.id, maxChars: 2000 });
      await withdraw(record);
      done.canonicalWithdrawn++;
    } catch (error) {
      errors.push(`canonical ${canonical.id}: ${error.message}`);
    }
  }

  const remaining =
    found.snapshots - done.snapshotsWithdrawn + found.canonical - done.canonicalWithdrawn;
  return {
    ok: true,
    apply,
    found,
    ...(apply ? { done } : {}),
    remaining,
    ...(partial || spent() ? { partial: true } : {}),
    errors,
    next: !apply
      ? remaining
        ? "Nothing was written. Call again with { apply: true } to retire these pages."
        : "Nothing to retire."
      : remaining
        ? "Call again with { apply: true }."
        : "Done.",
  };
}
