/**
 * THE PROOF PACK: one fixed account of what a finished coding run proved,
 * written by the BOX — never the agent — into the run's evidence folder
 * (`proof-pack.json` whole, `proof-pack.md` for the owner to read).
 *
 * A run's evidence folder used to hold whatever the agent chose to save, so
 * the proof differed from run to run. The pack is the same five sections for
 * every run, single or a team's, each one PRESENT, MISSING or NOT APPLICABLE —
 * and a section that is not present always says why:
 *
 *   - finishSteps — the project's own checks the box ran (./coding-finish-steps):
 *                   each step, its command, result, reason and output tail;
 *   - acceptance  — the run's acceptance checks and what its checker found;
 *   - diff        — the files the run changed with their +/- lines, and its commits;
 *   - screens     — screenshots of the pages a change to the interface touched;
 *   - custom      — the project's own proof command: its exit, output tail and files.
 *
 * Nothing is stored anywhere else: the pack is built from the run record, the
 * finish-step record and the evidence folder, and read back from its file.
 *
 * PURE, like ./coding-finish-steps: the run's page and the project's settings
 * import the types, the parsers and the wording from here, and the MCP server
 * reads the same shape. The side-effecting half (git, the proof command, the
 * store, the writer) is ./coding-proof-pack-run.ts.
 *
 * PUBLISHING: a pull request carries only `publicProofSection` — counts,
 * results and the box's reasons with paths, host names and credentials taken
 * out — never an output, a command or a log. The project chooses how much
 * (PROOF_PUBLISH_MODES); the default is the safe summary.
 */

import type { RunAcceptance } from "./coding-acceptance";
import { isAcceptableFinishStepCommand, parseFinishStepsRecord, type FinishStepOutcome, type FinishStepsRecord } from "./coding-finish-steps";
import { redactForPublishing } from "./publish-redaction";

export const PROOF_PACK_VERSION = 1;
/** The whole pack, as the runs route reads it. */
export const PROOF_PACK_FILE = "proof-pack.json";
/** The same pack, for the owner to read; listed with the run's other evidence. */
export const PROOF_PACK_MD_FILE = "proof-pack.md";
/** A file the project's proof command left, as it is kept in the evidence folder. */
export const PROOF_FILE_PREFIX = "proof-file-";

/** How many changed files the pack names; the totals count them all. */
export const MAX_PROOF_DIFF_FILES = 200;
/** How many commits the pack names; the totals count them all. */
export const MAX_PROOF_COMMITS = 50;
/** How much of the proof command's output the pack keeps: its tail. */
export const PROOF_OUTPUT_CHARS = 4_000;
/** How many files of the proof command's are kept, and how large each may be. */
export const MAX_PROOF_FILES = 5;
export const MAX_PROOF_FILE_BYTES = 5 * 1024 * 1024;
/** How many screenshots the pack names. */
export const MAX_PROOF_SHOTS = 20;
/** The proof command's time box, in seconds: the default and its range. */
export const DEFAULT_PROOF_TIMEOUT_SEC = 300;
export const MIN_PROOF_TIMEOUT_SEC = 10;
export const MAX_PROOF_TIMEOUT_SEC = 900;

/**
 * What a project publishes of a pack on its pull request: the safe summary
 * (one line per section), the detailed public part (each step's and check's
 * result, the changed files and commits), or nothing.
 */
export const PROOF_PUBLISH_MODES = ["summary", "detailed", "none"] as const;
export type ProofPublishMode = (typeof PROOF_PUBLISH_MODES)[number];
export const DEFAULT_PROOF_PUBLISH_MODE: ProofPublishMode = "summary";

export function isProofPublishMode(value: unknown): value is ProofPublishMode {
  return typeof value === "string" && (PROOF_PUBLISH_MODES as readonly string[]).includes(value);
}

export const PROOF_SECTION_STATUSES = ["present", "missing", "not_applicable"] as const;
export type ProofSectionStatus = (typeof PROOF_SECTION_STATUSES)[number];

/** Every section: where it stands, and why — a reason is never empty unless the section is present. */
export interface ProofSection {
  status: ProofSectionStatus;
  reason: string | null;
}

export interface ProofFinishSteps extends ProofSection {
  verdict: "passed" | "failed" | null;
  steps: FinishStepOutcome[];
}

export type ProofCheckResult = "pass" | "fail" | "unverified" | "not_checked";

export interface ProofCheck {
  id: string;
  text: string;
  result: ProofCheckResult;
  /** What the checker ran or looked at; null when it was not checked. */
  evidence: string | null;
}

export interface ProofAcceptance extends ProofSection {
  /** Where the list stands (./coding-acceptance AcceptanceState); null when there is none. */
  state: string | null;
  checks: ProofCheck[];
}

export interface ProofDiffFile {
  path: string;
  added: number;
  removed: number;
}

export interface ProofCommit {
  sha: string;
  subject: string;
}

export interface ProofDiff extends ProofSection {
  /** At most MAX_PROOF_DIFF_FILES; `totals.files` counts them all. */
  files: ProofDiffFile[];
  totals: { files: number; added: number; removed: number; commits: number };
  /** Newest first, at most MAX_PROOF_COMMITS; `totals.commits` counts them all. */
  commits: ProofCommit[];
}

export interface ProofShot {
  /** The screenshot's file in the run's evidence folder. */
  name: string;
  /** The page it shows. */
  page: string;
  /** The window it was taken in, e.g. `1280x800`. */
  viewport: string;
}

export interface ProofScreens extends ProofSection {
  shots: ProofShot[];
}

export interface ProofCustom extends ProofSection {
  command: string | null;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** The tail of what it printed, at most PROOF_OUTPUT_CHARS, scrubbed of the run's secrets. */
  output: string;
  /** The files it left, as kept in the evidence folder (PROOF_FILE_PREFIX…). */
  files: string[];
}

export interface ProofPack {
  version: typeof PROOF_PACK_VERSION;
  runId: string;
  writtenAt: number;
  /**
   * The box is done with it. A single run's pack is written at its settle and
   * again, complete, once its chain (review pass, checks, pull request) is
   * over; until then `reason` says so.
   */
  complete: boolean;
  /** Why it is not complete yet; null once it is. */
  reason: string | null;
  finishSteps: ProofFinishSteps;
  acceptance: ProofAcceptance;
  diff: ProofDiff;
  screens: ProofScreens;
  custom: ProofCustom;
  pr: { number: number; url: string } | null;
}

/** What the runs route answers for a settled run with no pack on disk. */
export interface ProofPackMissing {
  complete: false;
  reason: string;
}

/** The five sections, in the order they are shown. */
export const PROOF_SECTIONS = ["finishSteps", "acceptance", "diff", "screens", "custom"] as const;
export type ProofSectionKey = (typeof PROOF_SECTIONS)[number];

/** Each section's name, as the markdown, the status and the public part say it. */
export const PROOF_SECTION_TITLES: Readonly<Record<ProofSectionKey, string>> = {
  finishSteps: "Finish steps",
  acceptance: "Acceptance checks",
  diff: "Diff",
  screens: "Screens",
  custom: "Custom proof",
};

// ─── Building one ────────────────────────────────────────────────────────────

/** A section that is not there, and why. */
export interface ProofAbsent {
  status: "missing" | "not_applicable";
  reason: string;
}

/** What the box gathered for a pack; anything it could not is a ProofAbsent. */
export interface ProofPackFacts {
  runId: string;
  writtenAt: number;
  complete: boolean;
  reason?: string | null;
  finishSteps: FinishStepsRecord | ProofAbsent;
  acceptance: { state: string; checks: ProofCheck[]; note?: string | null } | ProofAbsent;
  /** Every changed file and the commits; capped here. `commitCount` counts past the commits listed; `reason` says what git could not give. */
  diff: { files: ProofDiffFile[]; commits: ProofCommit[]; commitCount?: number; reason?: string | null } | ProofAbsent;
  /** The shots taken; none is a missing section with `reason`. */
  screens: { shots: ProofShot[]; reason?: string | null } | ProofAbsent;
  custom: { command: string; exitCode: number | null; timedOut: boolean; durationMs: number; output: string; files: string[]; reason?: string | null } | ProofAbsent;
  pr?: { number: number | null; url: string | null } | null;
}

/** The reason a section carries when whoever made it gave none. */
const NO_REASON = "no reason was recorded";

function isAbsent(value: unknown): value is ProofAbsent {
  return isPlainObject(value) && (value.status === "missing" || value.status === "not_applicable");
}

function absentReason(value: ProofAbsent): string {
  return oneLine(value.reason, 400) || NO_REASON;
}

function count(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

/** The tail of an output, at most PROOF_OUTPUT_CHARS. */
function outputTail(text: unknown): string {
  return typeof text === "string" ? text.trim().slice(-PROOF_OUTPUT_CHARS) : "";
}

/**
 * The pack out of what the box gathered: every section present, missing or
 * not applicable — never left out — the lists capped, the totals counting
 * what the caps leave out.
 */
export function buildProofPack(facts: ProofPackFacts): ProofPack {
  const finishSteps: ProofFinishSteps = isAbsent(facts.finishSteps)
    ? { status: facts.finishSteps.status, reason: absentReason(facts.finishSteps), verdict: null, steps: [] }
    : { status: "present", reason: null, verdict: facts.finishSteps.verdict, steps: facts.finishSteps.steps.map((s) => ({ ...s })) };

  const acceptance: ProofAcceptance = isAbsent(facts.acceptance)
    ? { status: facts.acceptance.status, reason: absentReason(facts.acceptance), state: null, checks: [] }
    : { status: "present", reason: oneLine(facts.acceptance.note, 400) || null, state: facts.acceptance.state, checks: facts.acceptance.checks.map((c) => ({ ...c })) };

  let diff: ProofDiff;
  if (isAbsent(facts.diff)) {
    diff = { status: facts.diff.status, reason: absentReason(facts.diff), files: [], totals: { files: 0, added: 0, removed: 0, commits: 0 }, commits: [] };
  } else {
    const all = facts.diff.files;
    diff = {
      status: "present",
      reason: [
        oneLine(facts.diff.reason, 400) || null,
        all.length > MAX_PROOF_DIFF_FILES ? `${all.length - MAX_PROOF_DIFF_FILES} more changed files are counted in the totals, not named` : null,
      ].filter(Boolean).join("; ") || null,
      files: all.slice(0, MAX_PROOF_DIFF_FILES).map((f) => ({ path: f.path, added: count(f.added), removed: count(f.removed) })),
      totals: {
        files: all.length,
        added: all.reduce((n, f) => n + count(f.added), 0),
        removed: all.reduce((n, f) => n + count(f.removed), 0),
        commits: Math.max(count(facts.diff.commitCount), facts.diff.commits.length),
      },
      commits: facts.diff.commits.slice(0, MAX_PROOF_COMMITS).map((c) => ({ sha: c.sha, subject: c.subject })),
    };
  }

  let screens: ProofScreens;
  if (isAbsent(facts.screens)) screens = { status: facts.screens.status, reason: absentReason(facts.screens), shots: [] };
  else if (facts.screens.shots.length === 0) screens = { status: "missing", reason: oneLine(facts.screens.reason, 400) || "no screenshot could be taken", shots: [] };
  else screens = { status: "present", reason: oneLine(facts.screens.reason, 400) || null, shots: facts.screens.shots.slice(0, MAX_PROOF_SHOTS).map((s) => ({ name: s.name, page: s.page, viewport: s.viewport })) };

  const custom: ProofCustom = isAbsent(facts.custom)
    ? { status: facts.custom.status, reason: absentReason(facts.custom), command: null, exitCode: null, timedOut: false, durationMs: 0, output: "", files: [] }
    : {
      status: "present",
      reason: oneLine(facts.custom.reason, 400) || null,
      command: facts.custom.command,
      exitCode: facts.custom.exitCode,
      timedOut: facts.custom.timedOut,
      durationMs: count(facts.custom.durationMs),
      output: outputTail(facts.custom.output),
      files: facts.custom.files.slice(0, MAX_PROOF_FILES),
    };

  const pr = facts.pr && typeof facts.pr.number === "number" && typeof facts.pr.url === "string" && facts.pr.url ? { number: facts.pr.number, url: facts.pr.url } : null;
  return {
    version: PROOF_PACK_VERSION,
    runId: facts.runId,
    writtenAt: facts.writtenAt,
    complete: facts.complete,
    reason: facts.complete ? null : oneLine(facts.reason, 400) || "the box has not finished this pack yet",
    finishSteps,
    acceptance,
    diff,
    screens,
    custom,
    pr,
  };
}

/** The acceptance section's facts out of a run's acceptance record. */
export function acceptanceProofFacts(a: RunAcceptance | null | undefined): ProofPackFacts["acceptance"] {
  if (!a) return { status: "not_applicable", reason: "the run was not held to acceptance checks" };
  if (a.checks.length === 0) {
    return { status: "not_applicable", reason: a.note ? `the run had no acceptance checks: ${a.note}` : "the run had no acceptance checks" };
  }
  const result = (id: string) => a.results.find((r) => r.id === id) ?? null;
  const checks: ProofCheck[] = a.checks.map((c) => {
    const r = result(c.id);
    return { id: c.id, text: c.text, result: r ? r.result : "not_checked", evidence: r ? r.evidence : null };
  });
  const d = result("deliverable");
  if (d) checks.push({ id: d.id, text: "the run's deliverable", result: d.result, evidence: d.evidence });
  return { state: a.state, checks, note: a.state === "unchecked" || a.state === "failed" ? a.note : null };
}

// ─── Reading one back ────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function oneLine(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A section's status and reason; anything unreadable is missing, said so. */
function sectionHead(raw: Record<string, unknown>): ProofSection {
  const status = (PROOF_SECTION_STATUSES as readonly unknown[]).includes(raw.status) ? raw.status as ProofSectionStatus : "missing";
  const reason = oneLine(raw.reason, 400) || null;
  if (status === "present") return { status, reason };
  return { status, reason: reason ?? (raw.status === status ? NO_REASON : "this section could not be read") };
}

const UNREADABLE = { status: "missing" as const, reason: "this section could not be read" };

/**
 * A pack off disk, read leniently: a section that does not parse reads as
 * missing with that reason, an entry that does not parse is dropped. Null for
 * anything that is not a version-1 pack of a run.
 */
export function parseProofPack(raw: unknown): ProofPack | null {
  if (!isPlainObject(raw) || raw.version !== PROOF_PACK_VERSION) return null;
  if (typeof raw.runId !== "string" || !/^run-[a-z0-9]{8}$/.test(raw.runId)) return null;
  const sec = (key: ProofSectionKey): Record<string, unknown> | null => (isPlainObject(raw[key]) ? raw[key] as Record<string, unknown> : null);

  const fs = sec("finishSteps");
  let finishSteps: ProofFinishSteps = { ...UNREADABLE, verdict: null, steps: [] };
  if (fs) {
    const record = parseFinishStepsRecord({ verdict: fs.verdict === "failed" ? "failed" : "passed", steps: fs.steps, checkedAt: 0 });
    finishSteps = { ...sectionHead(fs), verdict: fs.verdict === "passed" || fs.verdict === "failed" ? fs.verdict : null, steps: record?.steps ?? [] };
  }

  const ac = sec("acceptance");
  let acceptance: ProofAcceptance = { ...UNREADABLE, state: null, checks: [] };
  if (ac) {
    const checks: ProofCheck[] = [];
    for (const c of Array.isArray(ac.checks) ? ac.checks.slice(0, 12) : []) {
      if (!isPlainObject(c) || typeof c.id !== "string" || typeof c.text !== "string") continue;
      const result: ProofCheckResult = c.result === "pass" || c.result === "fail" || c.result === "unverified" ? c.result : "not_checked";
      checks.push({ id: c.id.slice(0, 40), text: c.text.slice(0, 400), result, evidence: typeof c.evidence === "string" ? c.evidence.slice(0, 800) : null });
    }
    acceptance = { ...sectionHead(ac), state: typeof ac.state === "string" ? ac.state.slice(0, 20) : null, checks };
  }

  const df = sec("diff");
  let diff: ProofDiff = { ...UNREADABLE, files: [], totals: { files: 0, added: 0, removed: 0, commits: 0 }, commits: [] };
  if (df) {
    const files: ProofDiffFile[] = [];
    for (const f of Array.isArray(df.files) ? df.files.slice(0, MAX_PROOF_DIFF_FILES) : []) {
      if (isPlainObject(f) && typeof f.path === "string" && f.path) files.push({ path: f.path.slice(0, 1000), added: count(f.added), removed: count(f.removed) });
    }
    const commits: ProofCommit[] = [];
    for (const c of Array.isArray(df.commits) ? df.commits.slice(0, MAX_PROOF_COMMITS) : []) {
      if (isPlainObject(c) && typeof c.sha === "string" && /^[0-9a-f]{4,64}$/.test(c.sha)) commits.push({ sha: c.sha, subject: str(c.subject, 300) });
    }
    const t = isPlainObject(df.totals) ? df.totals : {};
    diff = {
      ...sectionHead(df),
      files,
      totals: { files: Math.max(count(t.files), files.length), added: count(t.added), removed: count(t.removed), commits: Math.max(count(t.commits), commits.length) },
      commits,
    };
  }

  const sc = sec("screens");
  let screens: ProofScreens = { ...UNREADABLE, shots: [] };
  if (sc) {
    const shots: ProofShot[] = [];
    for (const s of Array.isArray(sc.shots) ? sc.shots.slice(0, MAX_PROOF_SHOTS) : []) {
      if (isPlainObject(s) && typeof s.name === "string" && s.name) shots.push({ name: s.name.slice(0, 100), page: str(s.page, 500), viewport: str(s.viewport, 40) });
    }
    screens = { ...sectionHead(sc), shots };
  }

  const cu = sec("custom");
  let custom: ProofCustom = { ...UNREADABLE, command: null, exitCode: null, timedOut: false, durationMs: 0, output: "", files: [] };
  if (cu) {
    custom = {
      ...sectionHead(cu),
      command: typeof cu.command === "string" ? cu.command.slice(0, 300) : null,
      exitCode: typeof cu.exitCode === "number" && Number.isInteger(cu.exitCode) ? cu.exitCode : null,
      timedOut: cu.timedOut === true,
      durationMs: count(cu.durationMs),
      output: outputTail(cu.output),
      files: (Array.isArray(cu.files) ? cu.files : []).filter((f): f is string => typeof f === "string" && f.startsWith(PROOF_FILE_PREFIX)).slice(0, MAX_PROOF_FILES).map((f) => f.slice(0, 100)),
    };
  }

  const pr = isPlainObject(raw.pr) && typeof raw.pr.number === "number" && typeof raw.pr.url === "string" ? { number: raw.pr.number, url: raw.pr.url.slice(0, 500) } : null;
  const complete = raw.complete === true;
  return {
    version: PROOF_PACK_VERSION,
    runId: raw.runId,
    writtenAt: count(raw.writtenAt),
    complete,
    reason: complete ? null : oneLine(raw.reason, 400) || "the box has not finished this pack yet",
    finishSteps,
    acceptance,
    diff,
    screens,
    custom,
    pr,
  };
}

// ─── The owner's copy ────────────────────────────────────────────────────────

/** A fence longer than any run of backticks in `text`, so an output cannot close it. */
function fenced(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

function seconds(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${Math.round(ms / 100) / 10} s`;
}

function statusWords(section: ProofSection): string {
  const word = section.status === "present" ? "present" : section.status === "missing" ? "MISSING" : "not applicable";
  return section.reason ? `${word} — ${section.reason}` : word;
}

/** A cell of a markdown table: one line, no pipe that would split it. */
function cell(text: string | null | undefined, max = 200): string {
  return oneLine(text ?? "", max).replace(/\\/g, "\\\\").replace(/\|/g, "\\|") || "—";
}

/** The pack for the owner to read: every section, what it holds and why one is not there. */
export function renderProofPackMarkdown(pack: ProofPack): string {
  const lines: string[] = [`# Proof pack — ${pack.runId}`, ""];
  lines.push(`Written by the box on ${new Date(pack.writtenAt).toISOString()}. ${pack.complete ? "Complete." : `Not complete yet: ${pack.reason}.`}`);
  if (pack.pr) lines.push("", `Pull request: [#${pack.pr.number}](${pack.pr.url})`);

  const fs = pack.finishSteps;
  lines.push("", `## ${PROOF_SECTION_TITLES.finishSteps} — ${statusWords(fs)}`);
  if (fs.status === "present") {
    lines.push("", `Verdict: ${fs.verdict ?? "unknown"} (advisory).`, "", "| Step | Command | Result | Time | Reason |", "| --- | --- | --- | --- | --- |");
    for (const s of fs.steps) lines.push(`| ${cell(s.name)} | \`${cell(s.command, 300).replace(/`/g, "'")}\` | ${s.result} | ${seconds(s.durationMs)} | ${cell(s.reason)} |`);
    for (const s of fs.steps.filter((x) => x.output)) lines.push("", `Output of ${cell(s.name)} (tail):`, "", fenced(s.output));
  }

  const ac = pack.acceptance;
  lines.push("", `## ${PROOF_SECTION_TITLES.acceptance} — ${statusWords(ac)}`);
  if (ac.status === "present") {
    lines.push("", `State: ${ac.state ?? "unknown"}.`, "");
    for (const c of ac.checks) lines.push(`- **${c.id}** ${c.result}: ${oneLine(c.text, 400)}${c.evidence ? ` — ${oneLine(c.evidence, 600)}` : ""}`);
  }

  const df = pack.diff;
  lines.push("", `## ${PROOF_SECTION_TITLES.diff} — ${statusWords(df)}`);
  if (df.status === "present") {
    lines.push("", `${df.totals.files} file${df.totals.files === 1 ? "" : "s"} changed, +${df.totals.added} −${df.totals.removed}, ${df.totals.commits} commit${df.totals.commits === 1 ? "" : "s"}.`);
    if (df.files.length) {
      lines.push("", "| File | Added | Removed |", "| --- | --- | --- |");
      for (const f of df.files) lines.push(`| \`${cell(f.path, 300).replace(/`/g, "'")}\` | +${f.added} | −${f.removed} |`);
    }
    if (df.commits.length) {
      lines.push("", "Commits:", "");
      for (const c of df.commits) lines.push(`- \`${c.sha}\` ${oneLine(c.subject, 200)}`);
    }
  }

  const sc = pack.screens;
  lines.push("", `## ${PROOF_SECTION_TITLES.screens} — ${statusWords(sc)}`);
  if (sc.shots.length) {
    lines.push("");
    for (const s of sc.shots) lines.push(`- \`${s.name}\` — ${oneLine(s.page, 300) || "a page"}${s.viewport ? ` at ${s.viewport}` : ""}`);
  }

  const cu = pack.custom;
  lines.push("", `## ${PROOF_SECTION_TITLES.custom} — ${statusWords(cu)}`);
  if (cu.status === "present") {
    lines.push("", `Command: \`${(cu.command ?? "").replace(/`/g, "'")}\``, `Exit: ${cu.timedOut ? "timed out" : cu.exitCode ?? "none"}, after ${seconds(cu.durationMs)}.`);
    if (cu.files.length) lines.push(`Files: ${cu.files.map((f) => `\`${f}\``).join(", ")}`);
    if (cu.output) lines.push("", "Output (tail):", "", fenced(cu.output));
  }
  return `${lines.join("\n")}\n`;
}

// ─── The public part, for a pull request ─────────────────────────────────────

/** The block a pull request carries the pack's public part in: replaced whole on refresh. */
export const PROOF_BEGIN = "<!-- clawbox:proof-pack -->";
export const PROOF_END = "<!-- /clawbox:proof-pack -->";

/** A path from the root or a home: `/srv/…`, `~/…`. A relative path (`src/app.ts`) is the repository's and stays. */
const ABSOLUTE_PATH_RE = /(^|[^\w.~-])(~?\/[^\s"'`<>()[\]{},;|]+)/g;
export const PATH_PLACEHOLDER = "<path>";

/**
 * One piece of the box's own text as a public page may carry it: one line,
 * bounded, with absolute paths, credentials, e-mail addresses, private
 * addresses and host names (the box's own, passed in, and any LAN name) taken
 * out, and no marker that could split the block.
 */
export function publicProofText(text: string | null | undefined, opts: { hostNames?: readonly string[]; max?: number } = {}): string {
  let out = oneLine(text ?? "", 2_000);
  if (!out) return "";
  // Credentials first, while their shapes are whole; then paths; then the rest of the rules again.
  out = redactForPublishing(out, { hostNames: opts.hostNames });
  out = out.replace(ABSOLUTE_PATH_RE, (_m, lead: string) => `${lead}${PATH_PLACEHOLDER}`);
  out = redactForPublishing(out, { hostNames: opts.hostNames, quotedValues: true });
  let previous = "";
  while (previous !== out) {
    previous = out;
    out = out.replace(/<!--|--!?>/g, "");
  }
  return oneLine(out, opts.max ?? 200);
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function resultCounts(results: readonly string[], words: Readonly<Record<string, string>>): string {
  const counted = new Map<string, number>();
  for (const r of results) counted.set(r, (counted.get(r) ?? 0) + 1);
  return [...counted.entries()].map(([r, n]) => `${n} ${words[r] ?? r.replace(/_/g, " ")}`).join(", ");
}

const STEP_WORDS: Readonly<Record<string, string>> = { pass: "passed", fail: "failed", not_judged: "not judged", skipped: "skipped" };
const CHECK_WORDS: Readonly<Record<string, string>> = { pass: "passed", fail: "failed", unverified: "unverified", not_checked: "not checked" };

/** One section's line of the public part: what it holds in counts, or why it is not there. */
function publicSectionLine(key: ProofSectionKey, pack: ProofPack, text: (s: string | null, max?: number) => string): string {
  const section = pack[key];
  const title = PROOF_SECTION_TITLES[key];
  if (section.status !== "present") {
    const why = text(section.reason);
    return `- ${title}: ${section.status === "missing" ? "missing" : "not applicable"}${why ? ` — ${why}` : ""}`;
  }
  switch (key) {
    case "finishSteps": {
      const s = pack.finishSteps;
      return `- ${title}: ${s.verdict ?? "recorded"} — ${resultCounts(s.steps.map((x) => x.result), STEP_WORDS) || "no steps"} (advisory)`;
    }
    case "acceptance": {
      const a = pack.acceptance;
      return `- ${title}: ${text(a.state, 20) || "recorded"} — ${resultCounts(a.checks.map((x) => x.result), CHECK_WORDS) || "no checks"}`;
    }
    case "diff": {
      const t = pack.diff.totals;
      const why = text(pack.diff.reason);
      return `- ${title}: ${plural(t.files, "file")} changed, +${t.added} −${t.removed}, ${plural(t.commits, "commit")}${why ? ` — ${why}` : ""}`;
    }
    case "screens":
      return `- ${title}: ${plural(pack.screens.shots.length, "screenshot")}`;
    case "custom": {
      const c = pack.custom;
      const how = c.timedOut ? "timed out" : c.exitCode === 0 ? "passed (exit 0)" : c.exitCode === null ? "ended without an exit code" : `failed (exit ${c.exitCode})`;
      return `- ${title}: ${how} after ${seconds(c.durationMs)}${c.files.length ? `, ${plural(c.files.length, "file")} attached` : ""}`;
    }
  }
}

/**
 * The part of a pack a pull request may carry, between PROOF_BEGIN and
 * PROOF_END — null for `none`. `summary`: one line per section, counts and
 * the box's reasons. `detailed` adds each step's and check's result, the
 * changed files and the commits. Never an output, a command, a check's text
 * or evidence, an absolute path, a host name or a credential; the full pack is
 * named as being on the run's page. Every piece of text goes through
 * `publicProofText`; the caller still puts the whole through its own
 * redaction on the way to GitHub.
 */
export function publicProofSection(pack: ProofPack, mode: ProofPublishMode, opts: { hostNames?: readonly string[] } = {}): string | null {
  if (mode === "none" || !isProofPublishMode(mode)) return null;
  const text = (s: string | null, max = 200) => publicProofText(s, { hostNames: opts.hostNames, max });
  const runId = /^run-[a-z0-9]{8}$/.test(pack.runId) ? pack.runId : "this run";
  const lines = [PROOF_BEGIN, `**Proof pack** of coding run \`${runId}\`${pack.complete ? "" : " (still being completed)"}, written by the box:`, ""];
  for (const key of PROOF_SECTIONS) {
    lines.push(publicSectionLine(key, pack, text));
    if (mode !== "detailed" || pack[key].status !== "present") continue;
    if (key === "finishSteps") for (const s of pack.finishSteps.steps.slice(0, 20)) lines.push(`  - ${text(s.name, 60) || s.id}: ${STEP_WORDS[s.result] ?? s.result}`);
    if (key === "acceptance") for (const c of pack.acceptance.checks.slice(0, 12)) lines.push(`  - ${text(c.id, 40)}: ${CHECK_WORDS[c.result] ?? c.result}`);
    if (key === "diff") {
      for (const f of pack.diff.files.slice(0, 30)) lines.push(`  - \`${text(f.path, 160).replace(/`/g, "'")}\` +${f.added} −${f.removed}`);
      if (pack.diff.totals.files > 30) lines.push(`  - and ${pack.diff.totals.files - 30} more files`);
      for (const c of pack.diff.commits.slice(0, 10)) lines.push(`  - commit ${c.sha.slice(0, 12)} ${text(c.subject, 120)}`);
    }
    if (key === "screens") for (const s of pack.screens.shots.slice(0, 12)) lines.push(`  - \`${text(s.name, 100).replace(/`/g, "'")}\`${s.viewport ? ` at ${text(s.viewport, 20)}` : ""}`);
    if (key === "custom") for (const f of pack.custom.files) lines.push(`  - \`${text(f, 100).replace(/`/g, "'")}\``);
  }
  lines.push("", `The full pack (outputs and commands included) is on the run's page in the Coding Agent app, under run \`${runId}\`.`, PROOF_END);
  return lines.join("\n");
}

/** The begin marker as publicProofSection writes it: a line of its own. One quoted in a sentence is text. */
const PROOF_BEGIN_LINE = new RegExp(`^${PROOF_BEGIN}\\r?$`, "gm");

/** A body with its proof block replaced by `section` — added at the end when it has none, taken out for null. */
export function withProofSection(body: string, section: string | null): string {
  let start = -1;
  let end = -1;
  const openers = [...body.matchAll(PROOF_BEGIN_LINE)].map((m) => m.index);
  for (let i = 0; i < openers.length; i += 1) {
    // The end AFTER the begin: an end marker quoted earlier in the body is text.
    const close = body.indexOf(PROOF_END, openers[i] + PROOF_BEGIN.length);
    if (close === -1) break;
    // Never across another begin: the one nearest its end opens the block.
    if (i + 1 < openers.length && openers[i + 1] < close) continue;
    start = openers[i];
    end = close;
    break;
  }
  if (start !== -1 && end !== -1) {
    const before = body.slice(0, start).replace(/\s+$/, "");
    const after = body.slice(end + PROOF_END.length).replace(/^\s+/, "");
    return [before, section, after].filter(Boolean).join("\n\n");
  }
  if (!section) return body;
  return [body.replace(/\s+$/, ""), section].filter(Boolean).join("\n\n");
}

// ─── A project's settings ────────────────────────────────────────────────────

/** What a project sets for its packs; a project nobody touched has the defaults. */
export interface ProjectProofPack {
  /** What its pull requests carry of a pack. */
  publish: ProofPublishMode;
  /** Screenshots of the pages a change to the interface touched. */
  screens: boolean;
  /** Its own proof command, run once in the run's folder; null: none. */
  command: string | null;
  /** The proof command's time box, MIN_PROOF_TIMEOUT_SEC…MAX_PROOF_TIMEOUT_SEC. */
  timeoutSec: number;
}

export const DEFAULT_PROJECT_PROOF_PACK: Readonly<ProjectProofPack> = Object.freeze({
  publish: DEFAULT_PROOF_PUBLISH_MODE,
  screens: true,
  command: null,
  timeoutSec: DEFAULT_PROOF_TIMEOUT_SEC,
});

function isTimeoutSec(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_PROOF_TIMEOUT_SEC && value <= MAX_PROOF_TIMEOUT_SEC;
}

/**
 * A project's stored settings, read leniently: a field that does not parse is
 * the default, and a command this box would not accept
 * (isAcceptableFinishStepCommand) is never handed to a shell, however it got
 * into the file.
 */
export function parseProjectProofPack(raw: unknown): ProjectProofPack {
  const out: ProjectProofPack = { ...DEFAULT_PROJECT_PROOF_PACK };
  if (!isPlainObject(raw)) return out;
  if (isProofPublishMode(raw.publish)) out.publish = raw.publish;
  if (typeof raw.screens === "boolean") out.screens = raw.screens;
  if (isAcceptableFinishStepCommand(raw.command)) out.command = raw.command.trim();
  if (isTimeoutSec(raw.timeoutSec)) out.timeoutSec = raw.timeoutSec;
  return out;
}

/** A change to one project's pack settings, as the settings door takes it. `command: null` clears it. */
export interface ProjectProofPackPatch {
  publish?: ProofPublishMode;
  screens?: boolean;
  command?: string | null;
  timeoutSec?: number;
}

export type ProjectProofPackPatchCheck =
  | { ok: true; patch: ProjectProofPackPatch }
  | { ok: false; error: string; ownerOnly?: true };

/**
 * Is this a change this caller may make? Checked WHOLE before anything is
 * written, the finish steps' rule (readProjectFinishStepsPatch):
 *
 *   - a COMMAND is the owner's alone — the box runs it outside Claude Code's
 *     permission layer; so is the time box it runs in;
 *   - publishing more than the project stores is the owner's alone — `detailed`
 *     puts more of the pack on a public page, and `none` back to `summary` is
 *     a raise too — checked against the stored mode by the settings door
 *     (raisesProofPublish), not here: keeping `detailed` is not a raise;
 *   - switching screenshots and clearing the command are anyone's: they only
 *     ever make the box do less.
 */
export function readProjectProofPackPatch(raw: unknown, owner: boolean): ProjectProofPackPatchCheck {
  if (!isPlainObject(raw)) return { ok: false, error: "The proof pack takes { publish?, screens?, command?, timeoutSec? }." };
  const unknown = Object.keys(raw).filter((k) => k !== "publish" && k !== "screens" && k !== "command" && k !== "timeoutSec" && k !== "project" && k !== "kind");
  if (unknown.length) return { ok: false, error: `Unknown proof pack field "${unknown[0].slice(0, 40)}". Use publish, screens, command or timeoutSec.` };
  const ownerOnly = (what: string): ProjectProofPackPatchCheck => ({ ok: false, ownerOnly: true, error: `Only the owner can ${what}; the assistant may switch screenshots, publish less or clear the command.` });
  const patch: ProjectProofPackPatch = {};
  if ("publish" in raw) {
    if (!isProofPublishMode(raw.publish)) return { ok: false, error: `publish must be one of ${PROOF_PUBLISH_MODES.join(", ")}.` };
    patch.publish = raw.publish;
  }
  if ("screens" in raw) {
    if (typeof raw.screens !== "boolean") return { ok: false, error: "screens must be true or false." };
    patch.screens = raw.screens;
  }
  if ("command" in raw) {
    if (raw.command === null || raw.command === "") patch.command = null;
    else if (!owner) return ownerOnly("set the proof command");
    else if (!isAcceptableFinishStepCommand(raw.command)) return { ok: false, error: "The proof command is one line of at most 300 characters, and may not kill processes by name." };
    else patch.command = raw.command.trim();
  }
  if ("timeoutSec" in raw) {
    if (!isTimeoutSec(raw.timeoutSec)) return { ok: false, error: `timeoutSec is a whole number of seconds from ${MIN_PROOF_TIMEOUT_SEC} to ${MAX_PROOF_TIMEOUT_SEC}.` };
    if (!owner) return ownerOnly("change the proof command's time limit");
    patch.timeoutSec = raw.timeoutSec;
  }
  if (Object.keys(patch).length === 0) return { ok: false, error: "Nothing to change: give publish, screens, command or timeoutSec." };
  return { ok: true, patch };
}

/** How much of a pack each mode puts on a public page. */
const PUBLISH_RANK: Readonly<Record<ProofPublishMode, number>> = { none: 0, summary: 1, detailed: 2 };

/** The owner-only refusal for an assistant that would publish more than the project does now. */
export const PROOF_PUBLISH_RAISE_REFUSAL = "Only the owner can publish more of the proof pack than the project does now; the assistant may switch screenshots, publish less or clear the command.";

/** Would this patch publish more than `stored` does? The assistant may only keep or lower it. */
export function raisesProofPublish(stored: ProjectProofPack, patch: ProjectProofPackPatch): boolean {
  return patch.publish !== undefined && PUBLISH_RANK[patch.publish] > PUBLISH_RANK[stored.publish];
}

/** The stored settings with a checked patch applied. Pure: the caller writes the answer. */
export function applyProjectProofPackPatch(stored: ProjectProofPack, patch: ProjectProofPackPatch): ProjectProofPack {
  return {
    publish: patch.publish ?? stored.publish,
    screens: patch.screens ?? stored.screens,
    command: patch.command === undefined ? stored.command : patch.command,
    timeoutSec: patch.timeoutSec ?? stored.timeoutSec,
  };
}

/** Only what differs from the defaults: what a project's row holds (none at all when nothing does). */
export function projectProofPackRow(settings: ProjectProofPack): Partial<ProjectProofPack> | null {
  const row: Partial<ProjectProofPack> = {};
  if (settings.publish !== DEFAULT_PROJECT_PROOF_PACK.publish) row.publish = settings.publish;
  if (settings.screens !== DEFAULT_PROJECT_PROOF_PACK.screens) row.screens = settings.screens;
  if (settings.command !== null) row.command = settings.command;
  if (settings.timeoutSec !== DEFAULT_PROJECT_PROOF_PACK.timeoutSec) row.timeoutSec = settings.timeoutSec;
  return Object.keys(row).length ? row : null;
}
