"use client";

/**
 * A run's PROOF PACK on its page (src/lib/coding-proof-pack.ts): what the BOX
 * gathered once the run's chain was over — the finish steps' and acceptance
 * checks' results, the diff (files, lines, commits), the box's screenshots of
 * the pages a change touched, and the project's own proof command with its
 * output and files — each section present, missing or not applicable, and the
 * reason for every one that is not there. Missing proof is shown as missing,
 * never left out. The pull request is named when there is one, and the whole
 * pack is a link away as proof-pack.md in the run's evidence.
 *
 * The runs route carries the pack with a full read and never with the slim
 * poll, and the box completes a pack after the run settles (its review pass,
 * checks and pull request go first). So the card reads the run itself when the
 * page holds no pack, and again while the one it holds is not complete — a
 * bounded number of times. The reasons are the box's own English sentences,
 * shown as they are, like the finish steps' reasons.
 */

import { useEffect, useState } from "react";
import { useTr } from "@/lib/i18n-floor";
import {
  PROOF_PACK_MD_FILE,
  PROOF_SECTIONS,
  type ProofCheckResult,
  type ProofPack,
  type ProofPackMissing,
  type ProofSectionKey,
  type ProofSectionStatus,
} from "@/lib/coding-proof-pack";
import type { FinishStepOutcome } from "@/lib/coding-finish-steps";
import { artifactUrl } from "@/lib/use-coding-agent-activity";
import { finishStepLabel } from "./CodingRunFinishSteps";
import { Fold, Icon, Note, Pad, Section, Tag, type Tone } from "./kit";

/** What the runs route answers as a settled run's `proofPack`. */
export type ProofPackView = ProofPack | ProofPackMissing;

type Tr = ReturnType<typeof useTr>;

/** How often a pack that is not complete yet is read again, and for how long at most (the proof command's longest time box and the screenshots fit). */
export const PROOF_REFRESH_MS = 15_000;
const MAX_PROOF_REFRESHES = 80;

function isPack(view: ProofPackView): view is ProofPack {
  return "finishSteps" in view && !!view.finishSteps;
}

/** Only a web address goes in an href: a pack read off disk is data, not markup. */
function webUrl(url: string | null | undefined): string | null {
  return typeof url === "string" && /^https?:\/\//i.test(url) ? url : null;
}

const STATUS_LOOK: Readonly<Record<ProofSectionStatus, { icon: string; tone?: Tone }>> = {
  present: { icon: "check_circle", tone: "good" },
  missing: { icon: "error", tone: "warn" },
  not_applicable: { icon: "remove_circle" },
};

const RESULT_LOOK: Readonly<Record<string, { icon: string; tone?: Tone }>> = {
  pass: { icon: "check_circle", tone: "good" },
  fail: { icon: "cancel", tone: "bad" },
  unverified: { icon: "help", tone: "warn" },
  not_checked: { icon: "radio_button_unchecked" },
  not_judged: { icon: "help", tone: "warn" },
  skipped: { icon: "skip_next" },
};

function sectionTitle(key: ProofSectionKey, tr: Tr): string {
  switch (key) {
    case "finishSteps": return tr("codingAgent.proof.sectionFinishSteps", "Finish steps");
    case "acceptance": return tr("codingAgent.proof.sectionAcceptance", "Acceptance checks");
    case "diff": return tr("codingAgent.proof.sectionDiff", "Diff");
    case "screens": return tr("codingAgent.proof.sectionScreens", "Screens");
    case "custom": return tr("codingAgent.proof.sectionCustom", "Custom proof");
  }
}

function statusWord(status: ProofSectionStatus, tr: Tr): string {
  return status === "present" ? tr("codingAgent.proof.statusPresent", "Present")
    : status === "missing" ? tr("codingAgent.proof.statusMissing", "Missing")
      : tr("codingAgent.proof.statusNotApplicable", "Not applicable");
}

function resultWord(result: ProofCheckResult | FinishStepOutcome["result"], tr: Tr): string {
  switch (result) {
    case "pass": return tr("codingAgent.proof.checkPass", "Passed");
    case "fail": return tr("codingAgent.proof.checkFail", "Failed");
    case "unverified": return tr("codingAgent.proof.checkUnverified", "Unverified");
    case "not_checked": return tr("codingAgent.proof.checkNotChecked", "Not checked");
    case "not_judged": return tr("codingAgent.proof.stepNotJudged", "Not judged");
    default: return tr("codingAgent.proof.stepSkipped", "Skipped");
  }
}

function viewportWord(viewport: string, tr: Tr): string {
  if (viewport === "desktop") return tr("codingAgent.proof.viewportDesktop", "Desktop");
  if (viewport === "phone") return tr("codingAgent.proof.viewportPhone", "Phone");
  return viewport;
}

/** One thing that was checked, and how it came out. */
function Result({ name, result, says, output, tr }: { name: string; result: string; says?: string | null; output?: string; tr: Tr }) {
  const look = RESULT_LOOK[result] ?? RESULT_LOOK.not_checked;
  return (
    <li data-result={result} data-tone={look.tone}>
      <Icon name={look.icon} />
      <div>
        <span><strong>{name}</strong> <span className="co-result">{resultWord(result as ProofCheckResult, tr)}</span></span>
        {says && <span className="k-small">{says}</span>}
        {output && <Fold plain keep title={tr("codingAgent.finishStepOutput", "Output")}><pre className="co-out">{output}</pre></Fold>}
      </div>
    </li>
  );
}

/** What a present section holds, under its title. */
function SectionBody({ pack, section, tr }: { pack: ProofPack; section: ProofSectionKey; tr: Tr }) {
  if (section === "finishSteps") {
    const steps = pack.finishSteps.steps;
    if (steps.length === 0) return null;
    return <ul className="co-results co-proof" data-testid="coding-run-proof-finish-steps">{steps.map((step) => <Result key={step.id} name={finishStepLabel(step, tr)} result={step.result} says={step.reason} output={step.output} tr={tr} />)}</ul>;
  }
  if (section === "acceptance") {
    const checks = pack.acceptance.checks;
    if (checks.length === 0) return null;
    return <ul className="co-results co-proof" data-testid="coding-run-proof-checks">{checks.map((check) => <Result key={check.id} name={check.text} result={check.result} says={check.evidence} tr={tr} />)}</ul>;
  }
  if (section === "diff") {
    const { files, commits, totals, reason } = pack.diff;
    // proofDiff's reason when git could not count the commits and the list is full: the count is a floor.
    const floor = /could not count the run's commits: at least \d/.test(reason ?? "");
    const commitCount = floor ? tr("codingAgent.proof.atLeast", "at least {n}", { n: totals.commits }) : totals.commits;
    const more = (all: number, shown: number) => all > shown && <li className="co-dim">{tr("codingAgent.proof.more", "and {n} more", { n: all - shown })}</li>;
    return (
      <>
        <span className="k-small" data-testid="coding-run-proof-diff-totals">
          {tr("codingAgent.proof.diffTotals", "Files: {files} · Lines: +{added} −{removed} · Commits: {commits}", { ...totals, commits: commitCount })}
        </span>
        {files.length > 0 && (
          <Fold plain keep title={tr("codingAgent.proof.files", "Files")}>
            <ul className="k-log" data-testid="coding-run-proof-diff-files">
              {files.map((f) => <li key={f.path} className="k-split"><span>{f.path}</span><span className="co-lines"><i className="co-plus">+{f.added}</i> <i className="co-minus">−{f.removed}</i></span></li>)}
              {more(totals.files, files.length)}
            </ul>
          </Fold>
        )}
        {commits.length > 0 && (
          <Fold plain keep title={tr("codingAgent.proof.commits", "Commits")}>
            <ul className="k-log" data-testid="coding-run-proof-diff-commits">
              {commits.map((c) => <li key={c.sha}><code className="co-dim">{c.sha}</code> {c.subject}</li>)}
              {more(totals.commits, commits.length)}
            </ul>
          </Fold>
        )}
      </>
    );
  }
  if (section === "custom") {
    const custom = pack.custom;
    const outcome = custom.timedOut ? tr("codingAgent.proof.timedOut", "Timed out")
      : custom.exitCode === 0 ? tr("codingAgent.proof.checkPass", "Passed")
        : tr("codingAgent.proof.exitCode", "Exit code {code}", { code: custom.exitCode ?? "?" });
    return (
      <div className="co-fold" data-testid="coding-run-proof-custom">
        {custom.command && <code className="k-mono k-small">{custom.command}</code>}
        <p className="k-small">
          <span className={custom.exitCode === 0 && !custom.timedOut ? undefined : "co-warn"} data-testid="coding-run-proof-custom-outcome">{outcome}</span>
          {custom.durationMs >= 500 && <> · {tr("codingAgent.finishStepSeconds", "{seconds} s", { seconds: Math.round(custom.durationMs / 1000) })}</>}
        </p>
        {custom.output && <pre className="co-out" aria-label={tr("codingAgent.finishStepOutput", "Output")} data-testid="coding-run-proof-custom-output">{custom.output}</pre>}
        {custom.files.length > 0 && (
          <div>
            <p className="k-small">{tr("codingAgent.proof.attached", "Attached files")}</p>
            <ul className="co-names">{custom.files.map((name) => <li key={name}><a href={artifactUrl(pack.runId, name)} target="_blank" rel="noopener noreferrer" className="k-link k-mono">{name}</a></li>)}</ul>
          </div>
        )}
      </div>
    );
  }
  return null;
}

/** The box's screenshots as thumbnails, each opening the full picture: whatever the section's status, a shot taken is shown. */
function Shots({ pack, tr }: { pack: ProofPack; tr: Tr }) {
  const shots = pack.screens.shots;
  if (shots.length === 0) return null;
  return (
    <ul className="co-shots" data-testid="coding-run-proof-shots">
      {shots.map((shot) => {
        const caption = `${shot.page} · ${viewportWord(shot.viewport, tr)}`;
        return (
          <li key={shot.name}>
            <a href={artifactUrl(pack.runId, shot.name)} target="_blank" rel="noopener noreferrer">
              {/* eslint-disable-next-line @next/next/no-img-element -- a run's evidence file, served by the box's artifacts route */}
              <img src={artifactUrl(pack.runId, shot.name)} alt={caption} loading="lazy" data-testid={`coding-run-proof-shot-${shot.name}`} />
            </a>
            <span className="k-small">{caption}</span>
          </li>
        );
      })}
    </ul>
  );
}

export default function CodingRunProofPack({ runId, pack }: { runId: string; pack?: ProofPackView | null }) {
  const tr = useTr();
  // The last pack the page gave and what the card read itself, each kept with
  // the run it belongs to (a poll that carries no pack keeps the page's last);
  // the page's is shown unless it is not complete and the card read one since.
  const [given, setGiven] = useState<{ runId: string; view: ProofPackView } | null>(pack ? { runId, view: pack } : null);
  if (pack && (given?.view !== pack || given.runId !== runId)) setGiven({ runId, view: pack });
  const supplied = pack ?? (given?.runId === runId ? given.view : null);
  const [read, setRead] = useState<{ runId: string; view: ProofPackView } | null>(null);
  const fetched = read?.runId === runId ? read.view : null;
  const view = fetched && !(supplied && isPack(supplied) && supplied.complete) ? fetched : supplied;

  // Read the run when the page holds no complete pack — none yet, the route's
  // "no pack" answer, or one not complete — until it does, at most
  // MAX_PROOF_REFRESHES times (a run that never gets one ends the reads).
  const needsRead = !view || !isPack(view) || !view.complete;
  const holdsOne = view !== null;
  useEffect(() => {
    if (!needsRead) return;
    let stopped = false;
    let reads = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      reads += 1;
      // A read that failed, or answered no complete pack, is tried again.
      let pending = true;
      try {
        const res = await fetch(`/setup-api/coding-agent/runs?id=${encodeURIComponent(runId)}`, { cache: "no-store" });
        if (stopped) return;
        const data = res.ok ? await res.json().catch(() => null) as { run?: { proofPack?: unknown } } | null : null;
        if (stopped) return;
        const next = data?.run?.proofPack;
        if (next && typeof next === "object") {
          setRead({ runId, view: next as ProofPackView });
          pending = !isPack(next as ProofPackView) || !(next as ProofPack).complete;
        }
      } catch {
        // The page keeps what it holds.
      }
      if (!stopped && pending && reads < MAX_PROOF_REFRESHES) timer = setTimeout(() => void read(), PROOF_REFRESH_MS);
    };
    timer = setTimeout(() => void read(), holdsOne ? PROOF_REFRESH_MS : 0);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
    // `holdsOne` only decides the first wait; a pack arriving must not restart the loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, needsRead]);

  if (!view) return null;

  const title = tr("codingAgent.proof.title", "Proof pack");
  if (!isPack(view)) {
    return (
      <div data-testid="coding-run-proof-pack" data-state="none">
        <Section title={title}>
          <Pad>
            <p>{tr("codingAgent.proof.none", "No proof pack for this run")}</p>
            {view.reason && <p className="k-small" data-testid="coding-run-proof-pack-none-reason">{view.reason}</p>}
          </Pad>
        </Section>
      </div>
    );
  }

  const prUrl = webUrl(view.pr?.url);
  return (
    <div data-testid="coding-run-proof-pack" data-state={view.complete ? "complete" : "pending"}>
      <Section title={title} action={(
        <span className="co-refs">
          <a className="k-link" href={artifactUrl(runId, PROOF_PACK_MD_FILE)} target="_blank" rel="noopener noreferrer" data-testid="coding-run-proof-pack-md">{tr("codingAgent.proof.openMarkdown", "Open {file}", { file: PROOF_PACK_MD_FILE })}</a>
          {view.pr && prUrl && <a className="k-link" href={prUrl} target="_blank" rel="noopener noreferrer" data-testid="coding-run-proof-pack-pr">{tr("codingAgent.proof.pullRequest", "Pull request #{number}", { number: view.pr.number })}</a>}
        </span>
      )}>
        {!view.complete && <Pad><Note tone="warn" live={false} title={tr("codingAgent.proof.pending", "Not complete yet")} testId="coding-run-proof-pack-pending">{view.reason || undefined}</Note></Pad>}
        <ul className="co-results" data-testid="coding-run-proof-sections">
          {PROOF_SECTIONS.map((key) => {
            const section = view[key];
            const look = STATUS_LOOK[section.status] ?? STATUS_LOOK.missing;
            const reason = section.reason || (section.status === "present" ? null : tr("codingAgent.proof.noReason", "No reason was recorded."));
            return (
              <li key={key} data-testid={`coding-run-proof-section-${key}`} data-status={section.status} data-tone={look.tone}>
                <Icon name={look.icon} />
                <div>
                  <span><strong>{sectionTitle(key, tr)}</strong> {section.status === "present" ? <span className="k-sr">{statusWord(section.status, tr)}</span> : <Tag tone={section.status === "missing" ? "warn" : undefined}>{statusWord(section.status, tr)}</Tag>}</span>
                  {reason && <span className="k-small" data-testid={`coding-run-proof-reason-${key}`}>{reason}</span>}
                  {section.status === "present" && <SectionBody pack={view} section={key} tr={tr} />}
                  {key === "screens" && <Shots pack={view} tr={tr} />}
                </div>
              </li>
            );
          })}
        </ul>
      </Section>
    </div>
  );
}
