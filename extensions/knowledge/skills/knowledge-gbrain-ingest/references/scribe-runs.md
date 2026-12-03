# Scribe runs

The scribe's prompt checks access, sets up any automation and lists its
settings; this is only the work. Do not ask questions. GBrain is read only,
through the program: it calls `list_pages` and `get_page` and nothing else.
Never call a GBrain tool yourself, not even a read such as `sources_list`,
`whoami` or `get_brain_identity`, and never one that writes (`put_page`,
`edit_page`, `capture`, `remember`, `forget`, `add_timeline_entry`,
`submit_agent` or any other).

## Learn from GBrain

The program runs in Code Mode. With no `exec` tool that runs JavaScript, stop with
`Scribe status: failed — the GBrain import needs Code Mode (the exec tool)`.

The same loop serves keep learning and a once run. The program starts from the
checkpoint page, `Knowledge scribe checkpoint · Learn from GBrain`, never from
an earlier run's status line, so a run that failed or stopped mid-page never
blocks this one. It owns that page: never edit it.

1. **Settings.** Read the first call's values from the prompt's settings:
   - `GBrain pages:` gives `start`. "Every page" and "whenever it last
     changed" are `all`; "changed in the last 30 days" is the date 30 days ago,
     and "from today on" is today's date, both in the owner's time zone and as
     `YYYY-MM-DD`.
   - `GBrain brains:` gives `brains`. Without that line, read every brain.
   - `Each run: read N pages with the model` gives `share: N`: it counts only
     the pages you answer. A run without that line gives `share: 1000000`.
2. **Loop.** Follow [the loop](../SKILL.md#the-loop): call the program, answer
   the page it hands you, call again, until a result has `stop`. The program
   decides when the run is over: it hands out no new page once the share is
   spent, and it keeps handing out the same page until you answer it.
3. **Time.** Start no new call once this run has worked 40 minutes: the
   scheduler cancels a run at 60 minutes. The checkpoint already marks where the
   next run resumes.
4. **Next check.** When the settings have a `When no page is left:` line and the
   last result has `stop: "done"`, make the call that line names, once. If it is
   refused, go on: the next run only comes sooner. Make it after no other result.
5. **Report.** End with the status line your prompt asks for. Its sentence is
   the last result's `report`, as it is: counts and brain names, never a page
   title, slug or text.
