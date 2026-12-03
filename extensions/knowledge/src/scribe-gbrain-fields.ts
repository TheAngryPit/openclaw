/** The GBrain scribe's start dialog choices: how often, which brains, and which pages by when they last changed. */
import { choice, el } from "./page-dom.js";
import { GBRAIN_SCHEDULE, type GbrainSince, type ScribeMode } from "./scribes-catalog.js";
import type { ScribeDetection } from "./scribes-state.js";

const GBRAIN_SINCE: readonly GbrainSince[] = ["30d", "all", "today"];

/**
 * "How often", "Brains" and "Starting from" for the GBrain scribe. Brains are offered only when
 * two or more are connected; with all of them ticked the scribe reads whichever are connected.
 */
export function gbrainFields(detection: ScribeDetection, changed: () => void) {
  const state: { mode: ScribeMode; since: GbrainSince } = { mode: "ongoing", since: "30d" };
  const connected = detection.gbrainBrains ?? [];
  const picked = new Set(connected);
  const toggle = (brain: string) => (checked: boolean) => {
    if (checked) {
      picked.add(brain);
    } else {
      picked.delete(brain);
    }
    changed();
  };
  const brains = el("fieldset", undefined, "knowledge-choices");
  brains.append(
    el("legend", "Brains"),
    el(
      "p",
      "While every brain is ticked, brains you connect later are included too.",
      "knowledge-muted",
    ),
    ...connected.map((brain) =>
      choice("checkbox", `scribe-gbrain-brain-${brain}`, brain, "", false, toggle(brain), true),
    ),
  );
  const setMode = (mode: ScribeMode) => () => {
    state.mode = mode;
    changed();
  };
  const often = el("fieldset", undefined, "knowledge-choices");
  often.append(
    el("legend", "How often"),
    choice(
      "radio",
      "scribe-gbrain-ongoing",
      "Keep learning",
      "Runs one after another until every page below is in, then checks for new and changed pages every hour.",
      false,
      setMode("ongoing"),
      true,
      "scribe-gbrain-often",
    ),
    choice(
      "radio",
      "scribe-gbrain-once",
      "Once",
      "Works through the pages below, then stops.",
      false,
      setMode("once"),
      false,
      "scribe-gbrain-often",
    ),
  );
  const since = el("label", undefined, "knowledge-field");
  const labels: Record<GbrainSince, string> = {
    "30d": "Pages changed in the last 30 days",
    all: "Every page in the brain",
    today: "Today (new and changed pages only)",
  };
  const select = el("select", undefined, "scribe-select");
  for (const value of GBRAIN_SINCE) {
    const option = el("option", labels[value]);
    option.value = value;
    select.append(option);
  }
  select.addEventListener("change", () => {
    state.since = GBRAIN_SINCE.find((value) => value === select.value) ?? "30d";
    changed();
  });
  since.append(
    el("span", "Starting from"),
    select,
    el(
      "small",
      "Pages already in Knowledge are skipped unless they changed. A large brain takes several runs.",
    ),
  );
  const choosing = connected.length > 1;
  return {
    nodes: choosing ? [often, brains, since] : [often, since],
    mode: () => state.mode,
    valid: () => !choosing || picked.size > 0,
    options: () => ({
      since: state.since,
      ...(choosing && picked.size < connected.length && { brains: [...picked].toSorted() }),
      schedule: GBRAIN_SCHEDULE,
    }),
  };
}
