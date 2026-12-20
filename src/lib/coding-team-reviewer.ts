/**
 * The team's REVIEWER (v1): one run per finished task that answers a
 * verdict — accepted, or rejected with what is wrong — on the worker's
 * merged work. On a team with a branch it is a run WITH a shell, in a
 * throwaway worktree of the merged work, where it can run git and the
 * task's checks (`SHELL_REVIEWER_BRIEF`); a team working in place (no
 * branch: a code project) gets a read-only run in the project instead
 * (`REVIEWER_BRIEF`), since two writers of one team in one folder are
 * refused (`folderHolder`). v0's reviewer was a rule (no refusals, no
 * straying); the rule is still applied first and a worker that broke it is
 * rejected without a model, and the model's verdict on a clean run is what
 * the rule could not see: whether the task was actually done.
 *
 * The parser is strict the way the planner's is: a verdict that is not what
 * the reviewer said is never repaired into one, and a garbled answer falls
 * back to the rule with an alert on the board — a review that was not done
 * is not an acceptance. An answer with no JSON object at all is first asked
 * for once more, in the reviewer's own session (`REVIEWER_NUDGE`, TASK-1323).
 */

import { MAX_TASK_CHARS, TEAM_TASK_CHARS } from "@/lib/coding-agent";
import { boundEvidence, parseCheckerAnswer, type AcceptanceCheck, type CheckerAnswer } from "@/lib/coding-acceptance";

export interface Verdict {
  verdict: "accepted" | "rejected";
  notes: string;
}

/**
 * The closing rule of both briefs. A headless run's answer is the text of its
 * LAST turn only, so a verdict written before a tool call, or followed by a
 * summary, is lost or buried — the "holds no JSON object" alerts of TASK-1323.
 */
const VERDICT_LAST =
  "The verdict object is the LAST thing you write, after your last tool call and any team_message: no summary, sign-off or other prose follows it.";

/** The read-only reviewer: a team working in place, where the project is the only checkout. */
export const REVIEWER_BRIEF = [
  "You are the REVIEWER of a small coding team working unattended in this folder. One worker has just finished the task quoted below and its work is already merged into this checkout.",
  "Read the changed files (listed) against the task: was it done as asked, does it build or run as the task's own verification says, did it break anything beside it? Change NOTHING: you may not edit, create, delete or run anything that writes.",
  'Answer with ONLY a JSON object, no prose before or after: {"verdict": "accepted" | "rejected", "notes": string}. Reject only for something concrete — a missing piece of the task, a broken build, a wrong file — and say in notes exactly what the next worker must fix; accept with notes empty or a one-line remark.',
  "Send NO team_message when your verdict is clear: the verdict itself is what the lead reads. Only when it turns on something you cannot settle — the work needs a sibling's output that is not there, or a decision only the owner can take — may you say so in one short team_message to the owner's assistant, never for progress or acknowledgements, and still answer with the JSON object.",
  VERDICT_LAST,
].join(" ");

/**
 * The one reviewer of a team the planner shaped with review `final`: every
 * task already passed the rule, and this run judges the merged result once,
 * as a whole, instead of a reviewer per task.
 */
export const FINAL_REVIEWER_BRIEF = [
  "You are the REVIEWER of a small coding team working unattended in this folder. Every task of the team is finished and merged into this checkout, and you review the merged result ONCE, as a whole.",
  "Read the files the tasks touched against the goal: is the goal met, does it build or run as the tasks' own verification says, did one task break another? Change NOTHING: you may not edit, create, delete or run anything that writes.",
  'Answer with ONLY a JSON object, no prose before or after: {"verdict": "accepted" | "rejected", "notes": string}. Reject only for something concrete — a part of the goal missing, a broken build, a task that undid another — and say in notes exactly what is wrong; accept with notes empty or a one-line remark.',
  "Send NO team_message when your verdict is clear: the verdict itself is what the team reads. Only when it turns on something you cannot settle — a task's output the goal needs that is not there, or a decision only the owner can take — may you say so in one short team_message to the owner's assistant, never for progress or acknowledgements, and still answer with the JSON object.",
  VERDICT_LAST,
].join(" ");

/**
 * What a reviewer whose answer carried no verdict object is asked, once, in
 * its own session: short and strict, so the second answer is the object.
 */
export const REVIEWER_NUDGE = 'Answer with the JSON verdict object only, nothing else: {"verdict": "accepted" | "rejected", "notes": string}.';

/** The re-ask of a reviewer whose task holds acceptance checks: the same, with the checks' results in the object. */
export function reviewerNudge(withChecks: boolean): string {
  return withChecks
    ? 'Answer with the JSON verdict object only, nothing else: {"verdict": "accepted" | "rejected", "notes": string, "checks": [{"id": "c1", "result": "pass" | "fail" | "unverified", "evidence": string}]}.'
    : REVIEWER_NUDGE;
}

/**
 * A reviewer brief with the ask for the task's acceptance checks after it —
 * only for a task that holds a list, so the brief constants are the briefs,
 * byte for byte, otherwise (and whenever the owner's switch is off). The
 * reviewer IS the task's checker: one run, its verdict and a result per check.
 * With a shell it runs what each check needs; in place it may run nothing that
 * writes, so a check that needs a run is answered unverified — never a failure.
 */
export function withReviewChecks(brief: string, shell: boolean): string {
  const how = shell
    ? "gather the evidence each one names — run its test or its command, capture its screenshot with your browser tools, read its file — and judge it"
    : "you may run nothing that writes here, so judge a file check by reading the file, and answer unverified for a check that needs a run (a test, a command, a screenshot), saying what you read instead";
  // In place a check that needs a run is unverified whatever was answered, so
  // a rejection says whether it found anything apart from them (restsOnChecksOnly).
  const findings = shell ? "" : ' If you reject, add "findings": ["…"] to the object too: each problem you found yourself, apart from the checks, each also said in notes — or [] when your rejection rests only on checks.';
  return `${brief} This task holds acceptance checks, listed in your task: ${how}. Add them to your verdict object as "checks": [{"id": "c1", "result": "pass" | "fail" | "unverified", "evidence": "what you ran or looked at, and what it showed"}], one entry for every check, by its id. fail when the evidence shows the check does not hold; unverified only when the evidence could not be gathered, saying why. A failed check rejects the task.${findings}`;
}

/**
 * Did the reviewer say its rejection rests on its checks alone — an empty
 * `findings` list in its verdict object? Only then may a rejection over checks
 * it could not run be set aside (`judgeChecks`). A finding named there, or an
 * answer with no such list (the shape before it was asked for), keeps the
 * rejection: a finding of the reviewer's own is never discarded.
 */
export function restsOnChecksOnly(text: string): boolean {
  const candidate = extractObject(text);
  if (candidate === null) return false;
  try {
    const findings = (JSON.parse(candidate) as Record<string, unknown>).findings;
    return Array.isArray(findings) && findings.every((f) => typeof f === "string" && !f.trim());
  } catch {
    return false;
  }
}

/**
 * The reviewer of a team with a branch: not read-only, in a throwaway
 * worktree of the merged work, where it can run git and the task's checks
 * and nothing it writes is kept. A read-only reviewer could only read the
 * diff, and 9 of 38 live verdicts admitted running nothing ("Static review
 * only: no git, Biome or Jest could be run" — an acceptance, 2026-10-29).
 */
export const SHELL_REVIEWER_BRIEF = [
  "You are the REVIEWER of a small coding team working unattended. One worker has just finished the task quoted below and its work is already merged on the team's branch. This folder is a throwaway checkout of that branch, with a shell.",
  "Look at what changed with git (log, diff against the base) and run the checks the task's own verification names — its tests, linter, build — before you judge. If they need the project's dependencies, link the project's own node_modules into this checkout (the project's path is in your task: ln -s <project>/node_modules node_modules) or install them here. Do not edit the project's files: nothing written in this folder is kept.",
  'Answer with ONLY a JSON object, no prose before or after: {"verdict": "accepted" | "rejected", "notes": string}. Say in notes what you ran and what it showed. Reject only for something concrete — a missing piece of the task, a failing check, a wrong file — and say in notes exactly what the next worker must fix; accept with a one-line remark. If a check could not be run, say so in notes and judge on what you could.',
  "Send NO team_message when your verdict is clear: the verdict itself is what the lead reads. Only when it turns on something you cannot settle — the work needs a sibling's output that is not there, or a decision only the owner can take — may you say so in one short team_message to the owner's assistant, never for progress or acknowledgements, and still answer with the JSON object.",
  VERDICT_LAST,
].join(" ");

export const MAX_NOTES_CHARS = 2_000;
/** How many changed files the reviewer is told about by name; the rest are counted. */
export const MAX_REVIEW_FILES = 40;
/**
 * How much of the goal the final reviewer is quoted: ALL of it — a goal is at
 * most MAX_TASK_CHARS as the route takes it, and the review of the merged
 * result is the one judgement of "is the goal met" a team in review mode
 * `final` gets. It was 1,200 characters: the reviewer of a 3,000-character
 * goal wrote "the goal text was cut off at item 5, so I reviewed against the
 * visible part" and accepted work it could not check against the other half
 * (team-0pwzmnjs, 2026-11-09). The head and the board's digest
 * (MAX_DIGEST_CHARS) still fit inside TEAM_TASK_CHARS with room to spare.
 */
export const FINAL_GOAL_CHARS = MAX_TASK_CHARS;

/** Where a shell reviewer stands: its throwaway checkout, the branch it holds, and the project it was cut from. */
export interface ReviewCheckout {
  folder: string;
  project: string;
  branch: string;
  base: string | null;
}

/**
 * The reviewer's task text: the task, where it stands when it has a shell
 * (`checkout`: the throwaway folder, the branch, the project whose
 * node_modules it may link), what changed, which of it lies outside the
 * task's hint (`strayed` — the reviewer's to judge, not a rejection by rule:
 * a test or a helper beside the task's files is usually the task's own),
 * what the worker said — inside TEAM_TASK_CHARS.
 */
/** What the labels, separators and the start of the report take in a reviewer's task text, beside its parts. */
const REVIEW_TASK_ROOM_RESERVE = 600;

export function reviewerTask(input: { taskId: string; description: string; files: string[]; strayed?: string[]; report: string; goal: string; checkout?: ReviewCheckout | null; checks?: readonly AcceptanceCheck[] | null }): string {
  const named = input.files.slice(0, MAX_REVIEW_FILES);
  const more = input.files.length - named.length;
  const strayed = (input.strayed ?? []).slice(0, MAX_REVIEW_FILES);
  const checkout = input.checkout;
  const folderLine = checkout ? `Your folder: ${checkout.folder} — a throwaway checkout of the team's branch ${checkout.branch}${checkout.base ? `, forked from ${checkout.base}` : ""}. The project itself is at ${checkout.project}; if the checks need its dependencies, link them (ln -s ${checkout.project}/node_modules node_modules) or install them here.` : "";
  const filesLine = input.files.length ? `Files the worker changed:\n${named.map((f) => `- ${f}`).join("\n")}${more > 0 ? `\n- … and ${more} more` : ""}` : "The worker's branch changed no files.";
  const strayedLine = strayed.length ? `Files outside the task's hint (judge whether they belong to the task — a test or a helper beside its files usually does; a change to another task's files does not):\n${strayed.map((f) => `- ${f}`).join("\n")}` : "";
  // Before the file lists and the report, which the cut below takes first: the checks are what the verdict is read against.
  const checksBlock = input.checks?.length ? `Acceptance checks — this task is done when they hold; answer a result for each beside your verdict:\n${input.checks.map((c) => `- ${c.id} (${c.evidence}): ${c.text}`).join("\n")}` : "";
  // With checks, the description and the goal make room for them and for the
  // folder line; the file lists then take what is left, cut at whole paths
  // with the count of those left out: the cut below takes the report, never a
  // check, and never the task for a list of paths.
  let description = input.description;
  let goal = input.goal;
  let filesText = filesLine;
  let strayedText = strayedLine;
  if (checksBlock) {
    const room = TEAM_TASK_CHARS - REVIEW_TASK_ROOM_RESERVE - folderLine.length - checksBlock.length;
    const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, Math.max(0, n - 1))}…` : t);
    // The goal takes what the description leaves, and never less than three tenths of the room.
    goal = clip(goal, Math.max(100, room - Math.min(description.length, Math.floor(room * 0.7))));
    description = clip(description, Math.max(100, room - goal.length));
    let left = room - description.length - goal.length;
    const within = (head: string, paths: readonly string[], total: number): string => {
      const lines: string[] = [];
      let used = head.length;
      for (const p of paths) {
        const omittedAfter = total - lines.length - 1;
        const tail = omittedAfter > 0 ? `\n- … and ${omittedAfter} more`.length : 0;
        if (used + 3 + p.length + tail > left) break;
        lines.push(`- ${p}`);
        used += 3 + p.length;
      }
      const omitted = total - lines.length;
      const text = `${head}${lines.length ? `\n${lines.join("\n")}` : ""}${omitted > 0 ? `\n- … and ${omitted} more` : ""}`;
      left -= text.length;
      return text;
    };
    if (input.files.length) filesText = within("Files the worker changed:", named, input.files.length);
    // Counted from every path outside the hint, not the MAX_REVIEW_FILES named above.
    if (strayed.length) strayedText = within("Files outside the task's hint (judge whether they belong to the task — a test or a helper beside its files usually does; a change to another task's files does not):", strayed, input.strayed?.length ?? 0);
  }
  const text = [
    `Review task ${input.taskId}: ${description}`,
    `Team goal, for context: ${goal}`,
    folderLine,
    // Before the file lists, which hold paths of any length: the final cut
    // takes file lines or the report, never a check.
    checksBlock,
    filesText,
    strayedText,
    `The worker's report:\n${input.report.trim() || "(none)"}`,
  ].filter(Boolean).join("\n\n");
  return text.length > TEAM_TASK_CHARS ? `${text.slice(0, TEAM_TASK_CHARS - 1)}…` : text;
}

/**
 * The final reviewer's task text: the goal, where the work is, the files the
 * tasks were given, the project's own tests when the harness ran them green,
 * and the board — each task and what its worker reported — inside
 * TEAM_TASK_CHARS. `digest` is built for the room this leaves
 * (`finalReviewRoom`).
 */
export function finalReviewerTask(input: { goal: string; branch: string | null; base: string | null; files: string[]; tests?: string | null; digest: string }): string {
  const text = [...finalReviewHead(input), `The board — every task, what its worker reported, the latest alerts:\n${input.digest.trim() || "(empty)"}`].join("\n\n");
  return text.length > TEAM_TASK_CHARS ? `${text.slice(0, TEAM_TASK_CHARS - 1)}…` : text;
}

/** How many characters the final reviewer's task text leaves for the board's digest. */
export function finalReviewRoom(input: { goal: string; branch: string | null; base: string | null; files: string[]; tests?: string | null }): number {
  const head = finalReviewHead(input).join("\n\n");
  return Math.max(0, TEAM_TASK_CHARS - head.length - "\n\nThe board — every task, what its worker reported, the latest alerts:\n".length);
}

function finalReviewHead(input: { goal: string; branch: string | null; base: string | null; files: string[]; tests?: string | null }): string[] {
  const named = input.files.slice(0, MAX_REVIEW_FILES);
  const more = input.files.length - named.length;
  const goal = input.goal.length > FINAL_GOAL_CHARS ? `${input.goal.slice(0, FINAL_GOAL_CHARS - 1)}…` : input.goal;
  return [
    `Review the team's whole result for its goal: ${goal}`,
    input.branch ? `The merged work is on the team's branch ${input.branch}${input.base ? `, forked from ${input.base}` : ""}, checked out here.` : "The merged work is in this folder.",
    named.length ? `Files the tasks were given:\n${named.map((f) => `- ${f}`).join("\n")}${more > 0 ? `\n- … and ${more} more` : ""}` : "The tasks named no files.",
    // The reviewer may not run anything; the harness ran the project's own suite on this tree first (TASK-1321).
    ...(input.tests ? [`The harness ran the project's own tests on the merged result and they pass: ${input.tests}.`] : []),
  ];
}

/**
 * A reviewer's answer read as a verdict. `missing` marks the one failure a
 * re-ask can mend (TASK-1323): the answer carries no JSON object at all —
 * nothing, or prose only. An object that is there but wrong (an unknown
 * verdict, a rejection without a reason) is what the reviewer said, and is
 * not asked for again.
 */
export function parseVerdict(text: string | null | undefined): { ok: true; verdict: Verdict } | { ok: false; reason: string; missing?: true } {
  if (!text || !text.trim()) return { ok: false, reason: "The reviewer answered nothing.", missing: true };
  const candidate = extractObject(text);
  if (candidate === null) return { ok: false, reason: "The reviewer's answer holds no JSON object.", missing: true };
  let raw: unknown;
  try {
    raw = JSON.parse(candidate);
  } catch {
    return { ok: false, reason: "The reviewer's answer is not valid JSON." };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "The reviewer's answer is not a JSON object." };
  const obj = raw as Record<string, unknown>;
  if (obj.verdict !== "accepted" && obj.verdict !== "rejected") return { ok: false, reason: `The reviewer's verdict is not accepted or rejected (${JSON.stringify(obj.verdict)}).` };
  const notes = typeof obj.notes === "string" ? obj.notes.trim().slice(0, MAX_NOTES_CHARS) : "";
  if (obj.verdict === "rejected" && !notes) return { ok: false, reason: "The reviewer rejected the task without saying why." };
  return { ok: true, verdict: { verdict: obj.verdict, notes } };
}

/**
 * The results a reviewer (or a team's checker) gave for the task's acceptance
 * checks, read with the checker's own parser — strict: an answer missing a
 * check, or with none at all, is no answer, and the verdict is then the
 * reviewer's alone. `inPlace`: the reviewer was read-only, so a check that
 * needs a run (anything but a file) could not be run — it is `unverified`
 * whatever was answered, never a failure, with what the reviewer said kept.
 */
export function reviewChecks(text: string | null | undefined, checks: readonly AcceptanceCheck[], inPlace: boolean, redact?: (text: string) => string): CheckerAnswer {
  const answer = parseCheckerAnswer(text, checks, redact);
  if (!answer.ok || !inPlace) return answer;
  return {
    ...answer,
    results: answer.results.map((r) => {
      const check = checks.find((c) => c.id === r.id);
      if (!check || check.evidence === "file" || r.result === "unverified") return r;
      return { ...r, result: "unverified" as const, evidence: boundEvidence(`Not run: the reviewer may run nothing that writes here. It said ${r.result}: ${r.evidence}`) };
    }),
  };
}

/** How much of a verdict-less answer the board quotes: enough to see why, inside an alert's one line. */
export const ANSWER_HEAD_CHARS = 200;

/** The start of an answer on one line, quoted — what a reviewer said instead of a verdict, for the board. */
export function answerHead(text: string | null | undefined): string {
  const flat = Array.from((text ?? "").replace(/\s+/g, " ").trim());
  return `"${flat.length > ANSWER_HEAD_CHARS ? `${flat.slice(0, ANSWER_HEAD_CHARS - 1).join("")}…` : flat.join("")}"`;
}

/**
 * The first `{…}` that parses as an object: in a fenced block first — those
 * tagged json before the rest — then anywhere in the answer.
 *
 * Every `{` is a candidate of its own, closed by a string-aware scan that
 * STARTS at it. One pass from the top of the answer read the prose too, and
 * a single stray quote there (a `5"`, a quote cut short) put the verdict
 * itself "inside a string", unseen. A scan gives up as soon as the text
 * cannot be JSON (`closingBrace`), and all the scans of one answer read at
 * most `MAX_SCAN_CHARS` between them — `resultText` is not capped the way
 * the summary is, and an answer past that is one with no object: re-asked.
 */
function extractObject(text: string): string | null {
  let budget = MAX_SCAN_CHARS;
  for (const body of [...fencedBodies(text), text]) {
    for (let start = body.indexOf("{"); start !== -1 && budget > 0; start = body.indexOf("{", start + 1)) {
      const [end, read] = closingBrace(body, start, Math.min(MAX_OBJECT_CHARS, budget));
      budget -= read;
      if (end === -1) continue;
      const candidate = body.slice(start, end + 1);
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return candidate;
      } catch {
        // Not this one.
      }
    }
  }
  return null;
}

/** The inside of every ``` fence, the json-tagged ones (any case) first. An unclosed fence is left to the whole-answer pass. */
function fencedBodies(text: string): string[] {
  const tagged: string[] = [];
  const other: string[] = [];
  for (const [, tag, body] of text.matchAll(/```([\w+-]*)([\s\S]*?)```/g)) {
    (/^json/i.test(tag) ? tagged : other).push(body);
  }
  return [...tagged, ...other];
}

/** The longest `{…}` taken for a verdict: many times one with notes at `MAX_NOTES_CHARS`. */
const MAX_OBJECT_CHARS = 16_000;
/** How many characters the scans of one answer read together: linear in practice, bounded when the answer is not. */
const MAX_SCAN_CHARS = 1_000_000;
/** What JSON allows outside a string: structure, numbers, and the letters of true, false and null. */
const BARE_JSON = new Set(" \t\r\n{}[]:,+-.0123456789eEtrufalsn");

/**
 * Where the `{` at `start` closes — or -1 at brackets that do not pair, a
 * line break inside a string, a character JSON cannot hold outside one (so a
 * `{` in prose or code is dropped within a few characters), or `max`
 * characters read first — and how many characters it read.
 */
function closingBrace(text: string, start: number, max: number): [end: number, read: number] {
  const open: string[] = [];
  let inString = false;
  const stop = Math.min(text.length, start + max);
  let i = start;
  for (; i < stop; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      else if (ch === "\n") return [-1, i - start + 1];
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") open.push(ch);
    else if (ch === "}" || ch === "]") {
      if (open.pop() !== (ch === "}" ? "{" : "[")) return [-1, i - start + 1];
      if (open.length === 0) return [i, i - start + 1];
    } else if (!BARE_JSON.has(ch)) return [-1, i - start + 1];
  }
  return [-1, Math.max(1, i - start)];
}
