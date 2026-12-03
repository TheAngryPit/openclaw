Please land a new Knowledge scribe in openclaw/openclaw: **Learn from GBrain**, which imports the pages of every GBrain brain the agent reaches into Knowledge, the same way the other scribes work.

**Why:** agents reach GBrain brains as MCP servers, but Knowledge has no scribe that reads them. Scribes are a fixed list in the Knowledge plugin (`SCRIBES` in `extensions/knowledge/src/scribes-catalog.ts`), so a GBrain scribe can only come from upstream. I've run this scribe on my own Gateway since late November: it imported about 3,400 pages from three brains, kept every page verbatim and wrote GBrain's atoms and events as claims.

**Patch:** the commit before this one on branch `knowledge-gbrain-scribe` of https://github.com/TheAngryPit/openclaw. It's one squashed change on `b8992c00546` (Nov 26), touching 25 files. This handoff file is the branch's last commit: drop it, never put it in the PR.
- Scribe: a `gbrain` entry in `SCRIBES`, its options (which brains, since when, pages read with the model per run), the dialog fields (`scribe-gbrain-fields.ts`), the setup and run prompts, and reading the status line in `scribes-state.ts`.
- Skill: `extensions/knowledge/skills/knowledge-gbrain-ingest/`, with `SKILL.md`, two references and three scripts. `gbrain-import.js` does the import in code and hands the model one page at a time for claims. `gbrain-pages.mjs` lists and classifies pages. `gbrain-retire-bookkeeping.js` cleans up an older import's bookkeeping pages.
- Tests: `gbrain-import`, `gbrain-pages`, `gbrain-retire-bookkeeping`, plus new cases in `scribes-state`, `scribes-view` and `skill-packaging`.
- Docs: `docs/plugins/knowledge.md`, `knowledge/ingestion.md` and `knowledge/scribes.md`.

**`main` has moved a lot since Nov 26.** On `39d3e7d` the patch conflicts in 6 files (21 hunks). Main added a **Learn from Mail** scribe (through Composio), `EDITABLE_SETTINGS` and `settingsSummary`, and changed `settingsChoices` and where the setup prompts' automation steps are built. Don't force the old shape back in. Fit GBrain into main's current shape, next to Mail:
- Main removed the bundled `gbrain` plugin (#207924, Nov 29); GBrain is now reached over generic MCP. Keep our readiness check, `mcpTools: ["list_pages", "get_page"]` (ready once any MCP server the agent sees lists both), and drop the parts that point at the removed plugin: its `id: "gbrain"` and `catalogPath: "openclaw/gbrain"` link and any setup text that sends people to it. Point setup at connecting GBrain as an MCP server instead.
- If its settings belong in `EDITABLE_SETTINGS` and `settingsSummary` (which brains it reads), add them the way Mail and Slack do.
- Keep the GBrain idle pacing: a run that finds no new page asks for its next check in 1 hour.

**What I need:**
1. Search issues and PRs for GBrain plus Knowledge or scribe work first. I found none on Dec 3.
2. Fetch the branch, cherry-pick its scribe commit onto current `main` and resolve the conflicts as above. Keep me as the author.
3. Run the six Knowledge test files the patch touches, the whole Knowledge suite, the formatter and linter on the changed files, and knip. On my branch the six files pass 91 of 91. That run was on the old base, so it isn't evidence for `main`.
4. The Scribes page gains a card, so per AGENTS.md it needs before and after screenshots through the Control UI e2e skill. Show the card, the start dialog with brain choices, and a started scribe.
5. Open a PR with the repo template: problem, solution, impact, evidence. Put in the evidence only what you ran.

**Out of scope:**
- The "Start again" fix (#208243, PR #208253) is already its own PR. Leave `ENDED_WITHOUT_RESULT` alone here.
- My branch also forced a scribe's first run from the page (`isFirstRunDue` in `scribes-state.ts`). That's general scribe behavior, not GBrain. Leave it out, and mention it in the PR as a possible follow-up.
- Bringing back a GBrain plugin, changes to the Knowledge claims schema, or to how other scribes run.

The fixtures use synthetic brain names (`gbrain-team`, `gbrain-user`, `gbrain-docs`) and made-up pages. Keep them synthetic.
