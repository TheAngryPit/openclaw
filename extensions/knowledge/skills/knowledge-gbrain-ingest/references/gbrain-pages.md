# GBrain pages

Read this only when the program reports something you don't understand. It says
what the program does, so you know what you can rely on.

## Brains and cursors

- A brain is an MCP server that lists both `list_pages` and `get_page`: the GBrain
  plugin names its server `gbrain`, and a brain the owner connected over stdio or
  HTTP keeps the owner's name (for example `gbrain-team`). A brain's name is that
  server name, and cursors and source keys use it the same way in every run.
  When the settings name brains, only those servers are brains for this run.
- A server that lists only GBrain's memory tools (`recall`, `remember`,
  `request_tools`) cannot be read: a run calls only the tools a server lists
  when it starts, and `request_tools` does not add the page tools to this run.
  The owner makes it list them
  ([connect GBrain](https://docs.openclaw.ai/plugins/knowledge/scribes#connect-gbrain)).
  A stdio server whose brain is open in another `gbrain serve` cannot be read
  either; connect over HTTP.
- The program works through the brains in name order and one brain per call.
  It lists a brain's pages across every source with `source_id: "__all__"`,
  oldest change first, and starts after that brain's cursor.
- The checkpoint page holds all of the run's state:
  - `Start: all` or `Start: YYYY-MM-DD`.
  - `Cursor <brain>: <updated_at_iso> <slug>`: the last page of that brain
    finished in listing order. A line for a brain this run does not read stays as
    it is.
  - `Sources <brain>: <source> <source>`: the sources that brain's imported
    pages are in, which is where a link to one of its pages is looked up.
  - `Pending <brain>/<source>/<slug>: <why> (try N)`: a page left over. `enrich
    <page ID>` means the source is imported and waits for your answer, and
    `from <line>` is the line its next part starts at; `try N` counts how often
    that part was handed out. Any other reason means the page failed (a read,
    the retention of its original, a publication or its verification) and is
    read again with the next batch, three times in all.
- A cursor moves past a batch only after `knowledge_verify` has run on it. A
  page that fails a step becomes `Pending` and the cursor passes it, so one bad
  page never stops the rest.

## Reading

- Pages are read with `include_content` and `content_only`. A result with
  `content` and no window or outline is the whole page. Never judge a read by its
  length: `chars` also counts `compiled_truth` and `timeline`.
- GBrain wraps the text of a conversation page, or of a page whose origin it
  cannot verify, in a quote marker and a fence. The program removes both, so
  a quoted and an unquoted read of a page hash the same.
- A page too large to return whole is read in windows (`body: "window"`,
  `view: "markdown"`) and joined only when the windows share one revision, leave
  no gap and match the size's `sha256`. Otherwise the page is `incomplete read`
  and stays pending (`scripts/gbrain-pages.mjs`).
- A page that is not found or deleted is skipped: nothing in Knowledge is removed
  for it. A page GBrain reports `quarantined`, and the private sections GBrain
  strips for a remote reader, are withheld by GBrain and cannot be read: they stay
  out and count as skipped. `file_held` still returns the last good revision.

## What each page becomes

Every page, whatever its type, gets a source page titled
`<title> · <first 10 hex of its hash>`, with its markdown retained byte for byte
as the original and cited as `gbrain:<brain>/<source>/<slug>` with its revision.
Knowledge keys the page by that citation and the hash of its bytes, which is how
a later run knows it as unchanged, changed or new. GBrain's own links, `[[slug]]` and `[[slug|label]]`, name GBrain pages, and
Knowledge reads the same syntax as a link to one of its records. So a claim's
text links the source page of a page already imported from that brain
(`[[<source page ID>|label]]`) and cites any other
(`label (gbrain:<brain>/<source>/<slug>)`); a title keeps only the words. The
retained original keeps the links as written. A claim an earlier import wrote
with a GBrain link in it fails verification as `missing-link`: the program
replaces it with `knowledge_correct` when it reads the page again.
What else follows from the page's type (`scripts/gbrain-pages.mjs`):

| Class         | Pages                                         | Besides the source page                       |
| ------------- | --------------------------------------------- | --------------------------------------------- |
| `atom`        | atoms GBrain already extracted                | one claim, written by the program             |
| `event`       | events GBrain already extracted               | one claim, written by the program             |
| `source-only` | `extract_receipt` and `source_manifest` pages | nothing                                       |
| `enrich`      | every other type                              | the claims you answer with (handed in `page`) |

- An atom or event claim has the page's title, body, kind (decision, preference,
  commitment, event, belief or fact), `assertion_origin: agent_inference`, its
  `occurred_at` when the page states a date, the retained original as evidence
  with the page's `source_slug` citation and its `source_quote` when the page's
  own text holds it. It names no entities: the Knowledge Consolidation scribe
  files claims that name no page.
- A page whose bytes another brain of this run already holds (conversations are
  often synced into several brains) is a duplicate: it gets no second source
  page and counts as `duplicates`.
- A page whose bytes changed since it was imported gets a new source page that
  names the earlier publication, and is handed to you like a new page. Claims
  read from its earlier text stay: the Knowledge Consolidation scribe retires
  what was replaced.
- A page missing from a listing is never treated as deleted.

## Pages that wait for you

- Pages of class `enrich` wait in the checkpoint, and the program hands them out
  one part at a time: about 16,000 characters of whole lines, numbered from the
  page's first line. A line longer than a part is handed out cut, on its own.
- Nothing new is imported while a page waits, so a run never leaves more than
  one batch behind. A run's `share` counts pages answered or given up, never
  pages handed out.
- Each claim you answer with is published under the page's source page as a
  `source` claim that cites `gbrain:<brain>/<source>/<slug>` and the lines you
  gave (the whole part when you give none inside it). `about` links the claim to
  a page only when Knowledge resolves that exact name to one person, company,
  project or concept page; otherwise it is kept as the claim's subject hint and
  the Knowledge Consolidation scribe files it. The program verifies the claims
  before the page counts as `enriched`.
- A part handed out three times without an answer, or whose claims Knowledge
  refuses, is given up: the page keeps its source page and counts as
  `unenriched`, with the reason in `errors`.
