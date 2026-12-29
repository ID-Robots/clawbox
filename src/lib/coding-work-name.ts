/**
 * The title and subtitle of a coding run or team (TASK-4089), on the box's
 * side: how a run nobody named is asked to name itself, and how its answer —
 * or the one a caller sent — is read. The words' own rules are task-title.ts's,
 * which the browser and the MCP server read too.
 *
 * WHO NAMES IT. The assistant, through `coding_agent_run` and
 * `coding_team_run`. Else the run itself: one sentence after its task asks it
 * to open its first message with two lines, which are read off the stream it
 * writes anyway. Else the team's planner, in the plan it answers anyway. No
 * model call, no file and no step is added for it, nothing waits for it, and a
 * run that never does it is named from its brief (`readableTitle`).
 */
import { getKnownSync } from "@/lib/config-store";
import { redactCredentialShapes, redactQuotedCredentialValues } from "@/lib/incident-sanitize";
import { redactForRun } from "@/lib/secret-redact";
import { readOwnName, readWorkName, type WorkName } from "@/lib/task-title";

/** "in Bulgarian", from the language the box is set to; the brief's own where none is. */
function inTheirLanguage(): string {
  try {
    const { value } = getKnownSync("pref:ui_language");
    const name = typeof value === "string" && value ? new Intl.DisplayNames(["en"], { type: "language" }).of(value) : null;
    if (name) return `in ${name}`;
  } catch {
    // The brief's language, as below.
  }
  return "in the language the task is written in";
}

const HOW = "plain words a person who never saw this project understands, with no card numbers, repository, branch or commit names, and no file paths";

/** What a run nobody named is told after its task. */
export function askOwnName(): string {
  return `This task has no name yet in the owner's list. Open your first message with two lines, the labels as written here, and go straight on with the work in that same message: "Title: …" (up to 60 characters: what changes for a person) and "Subtitle: …" (up to 120: why, or what it is about), ${inTheirLanguage()}, in ${HOW}.`;
}

/** The same ask as part of the plan a team's planner answers with. */
export function askPlanName(): string {
  return ` This work has no name yet in the owner's list: the JSON object of your answer opens with two more fields, {"title": "…", "subtitle": "…", then "shape" and the rest as above}, and is not complete without them. "title" (up to 60 characters: what this goal changes for a person) and "subtitle" (up to 120: why, or what it is about), ${inTheirLanguage()}, in ${HOW}.`;
}

/** A name reaches notices outside the box: no key in it, nor a quoted value under a password's name. */
const redactName = (line: string): string => redactQuotedCredentialValues(redactCredentialShapes(line));

/** A name a caller or a plan sent, as it is kept. */
export function givenWorkName(raw: { title?: unknown; subtitle?: unknown } | null | undefined): WorkName {
  return readWorkName(raw, redactName);
}

/** A continuation keeps the name of the run it continues, unless it was given one of its own. */
export function continuedWorkName(given: { title?: unknown; subtitle?: unknown }, previous: WorkName | null | undefined): WorkName {
  const own = givenWorkName(given);
  return own.title ? own : readWorkName({ ...readWorkName(previous), ...own });
}

/** What a run said, read for the name it gives itself; null when there is none in it. */
export function ownWorkName(runId: string, text: string): { name: WorkName; rest: string } | null {
  return readOwnName(text, (line) => redactName(redactForRun(runId, line)));
}
