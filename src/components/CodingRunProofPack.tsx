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
import { CARD_SURFACE, SECTION_LABEL } from "./coding-agent-ui";
import { finishStepLabel } from "./CodingRunFinishSteps";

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

const STATUS_LOOK: Readonly<Record<ProofSectionStatus, { icon: string; tone: string }>> = {
  present: { icon: "check_circle", tone: "text-emerald-400" },
  missing: { icon: "error", tone: "text-amber-300/90" },
  not_applicable: { icon: "remove_circle", tone: "text-[var(--text-muted)]" },
};

const RESULT_LOOK: Readonly<Record<string, { icon: string; tone: string }>> = {
  pass: { icon: "check_circle", tone: "text-emerald-400" },
  fail: { icon: "error", tone: "text-red-300" },
  unverified: { icon: "help", tone: "text-amber-300/90" },
  not_checked: { icon: "radio_button_unchecked", tone: "text-[var(--text-muted)]" },
  not_judged: { icon: "help", tone: "text-amber-300/90" },
  skipped: { icon: "skip_next", tone: "text-[var(--text-muted)]" },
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

const RESULT_ROW = "flex items-start gap-1.5";
const ICON_STYLE = { fontSize: 13 } as const;

function ResultIcon({ result }: { result: string }) {
  const look = RESULT_LOOK[result] ?? RESULT_LOOK.not_checked;
  return <span className={`material-symbols-rounded shrink-0 ${look.tone}`} style={ICON_STYLE} aria-hidden="true">{look.icon}</span>;
}

/** What a present section holds, under its title. */
function SectionBody({ pack, section, tr }: { pack: ProofPack; section: ProofSectionKey; tr: Tr }) {
  if (section === "finishSteps") {
    const steps = pack.finishSteps.steps;
    if (steps.length === 0) return null;
    return (
      <ul className="mt-1 space-y-1" data-testid="coding-run-proof-finish-steps">
        {steps.map((step) => (
          <li key={step.id} className={RESULT_ROW} data-result={step.result}>
            <ResultIcon result={step.result} />
            <div className="min-w-0 flex-1">
              <span className="text-[var(--text-primary)]">{finishStepLabel(step, tr)}</span>{" "}
              <span className={(RESULT_LOOK[step.result] ?? RESULT_LOOK.not_checked).tone}>{resultWord(step.result, tr)}</span>
              {step.reason && <p className="text-[var(--text-secondary)] break-words">{step.reason}</p>}
              {step.output && (
                <details className="mt-0.5">
                  <summary className="cursor-pointer select-none text-[var(--text-muted)]">{tr("codingAgent.finishStepOutput", "Output")}</summary>
                  <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px] leading-relaxed text-[var(--text-secondary)]">{step.output}</pre>
                </details>
              )}
            </div>
          </li>
        ))}
      </ul>
    );
  }
  if (section === "acceptance") {
    const checks = pack.acceptance.checks;
    if (checks.length === 0) return null;
    return (
      <ul className="mt-1 space-y-1" data-testid="coding-run-proof-checks">
        {checks.map((check) => (
          <li key={check.id} className={RESULT_ROW} data-result={check.result}>
            <ResultIcon result={check.result} />
            <div className="min-w-0 flex-1">
              <span className="text-[var(--text-primary)] break-words">{check.text}</span>{" "}
              <span className={(RESULT_LOOK[check.result] ?? RESULT_LOOK.not_checked).tone}>{resultWord(check.result, tr)}</span>
              {check.evidence && <p className="text-[var(--text-muted)] break-words">{check.evidence}</p>}
            </div>
          </li>
        ))}
      </ul>
    );
  }
  if (section === "diff") {
    const { files, commits, totals, reason } = pack.diff;
    // proofDiff's reason when git could not count the commits and the list is full: the count is a floor.
    const floor = /could not count the run's commits: at least \d/.test(reason ?? "");
    const commitCount = floor ? tr("codingAgent.proof.atLeast", "at least {n}", { n: totals.commits }) : totals.commits;
    return (
      <div className="mt-1 space-y-1">
        <p className="text-[var(--text-secondary)]" data-testid="coding-run-proof-diff-totals">
          {tr("codingAgent.proof.diffTotals", "Files: {files} · Lines: +{added} −{removed} · Commits: {commits}", { ...totals, commits: commitCount })}
        </p>
        {files.length > 0 && (
          <details>
            <summary className="cursor-pointer select-none text-[var(--text-muted)]">{tr("codingAgent.proof.files", "Files")}</summary>
            <ul className="mt-1 space-y-0.5 font-mono text-[10px]" data-testid="coding-run-proof-diff-files">
              {files.map((f) => (
                <li key={f.path} className="flex gap-2">
                  <span className="min-w-0 flex-1 break-all text-[var(--text-secondary)]">{f.path}</span>
                  <span className="shrink-0 text-emerald-400">+{f.added}</span>
                  <span className="shrink-0 text-red-300">−{f.removed}</span>
                </li>
              ))}
              {totals.files > files.length && <li className="text-[var(--text-muted)]">{tr("codingAgent.proof.more", "and {n} more", { n: totals.files - files.length })}</li>}
            </ul>
          </details>
        )}
        {commits.length > 0 && (
          <details>
            <summary className="cursor-pointer select-none text-[var(--text-muted)]">{tr("codingAgent.proof.commits", "Commits")}</summary>
            <ul className="mt-1 space-y-0.5 text-[10px]" data-testid="coding-run-proof-diff-commits">
              {commits.map((c) => (
                <li key={c.sha} className="break-words text-[var(--text-secondary)]">
                  <code className="font-mono text-[var(--text-muted)]">{c.sha}</code> {c.subject}
                </li>
              ))}
              {totals.commits > commits.length && <li className="text-[var(--text-muted)]">{tr("codingAgent.proof.more", "and {n} more", { n: totals.commits - commits.length })}</li>}
            </ul>
          </details>
        )}
      </div>
    );
  }
  if (section === "custom") {
    const custom = pack.custom;
    const outcome = custom.timedOut ? tr("codingAgent.proof.timedOut", "Timed out")
      : custom.exitCode === 0 ? tr("codingAgent.proof.checkPass", "Passed")
        : tr("codingAgent.proof.exitCode", "Exit code {code}", { code: custom.exitCode ?? "?" });
    return (
      <div className="mt-1 space-y-1" data-testid="coding-run-proof-custom">
        {custom.command && <code className="block font-mono text-[var(--text-muted)] break-all">{custom.command}</code>}
        <p className="text-[var(--text-secondary)]">
          <span className={custom.exitCode === 0 && !custom.timedOut ? "text-emerald-400" : "text-amber-300/90"} data-testid="coding-run-proof-custom-outcome">{outcome}</span>
          {custom.durationMs >= 500 && <span className="text-[var(--text-muted)]">{" · "}{tr("codingAgent.finishStepSeconds", "{seconds} s", { seconds: Math.round(custom.durationMs / 1000) })}</span>}
        </p>
        {custom.output && (
          <details open>
            <summary className="cursor-pointer select-none text-[var(--text-muted)]">{tr("codingAgent.finishStepOutput", "Output")}</summary>
            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px] leading-relaxed text-[var(--text-secondary)]" data-testid="coding-run-proof-custom-output">{custom.output}</pre>
          </details>
        )}
        {custom.files.length > 0 && (
          <div>
            <p className="text-[var(--text-muted)]">{tr("codingAgent.proof.attached", "Attached files")}</p>
            <ul className="flex flex-wrap gap-x-3 gap-y-0.5">
              {custom.files.map((name) => (
                <li key={name}>
                  <a href={artifactUrl(pack.runId, name)} target="_blank" rel="noopener noreferrer" className="font-mono text-[var(--coral-bright)] hover:underline break-all">{name}</a>
                </li>
              ))}
            </ul>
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
    <ul className="mt-1.5 grid grid-cols-2 gap-2 @md:grid-cols-3" data-testid="coding-run-proof-shots">
      {shots.map((shot) => {
        const caption = `${shot.page} · ${viewportWord(shot.viewport, tr)}`;
        return (
          <li key={shot.name} className="min-w-0">
            <a href={artifactUrl(pack.runId, shot.name)} target="_blank" rel="noopener noreferrer" className="block overflow-hidden rounded-md border border-white/[0.07] hover:border-[var(--coral-bright)]">
              {/* eslint-disable-next-line @next/next/no-img-element -- a run's evidence file, served by the box's artifacts route */}
              <img src={artifactUrl(pack.runId, shot.name)} alt={caption} loading="lazy" className="w-full h-24 object-cover object-top" data-testid={`coding-run-proof-shot-${shot.name}`} />
            </a>
            <span className="mt-0.5 block truncate text-[10px] text-[var(--text-muted)]">{caption}</span>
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

  if (!isPack(view)) {
    return (
      <div className={`mt-3 ${CARD_SURFACE} px-4 py-3`} data-testid="coding-run-proof-pack" data-state="none">
        <p className={SECTION_LABEL}>{tr("codingAgent.proof.title", "Proof pack")}</p>
        <p className="mt-1.5 text-xs text-amber-300/90">{tr("codingAgent.proof.none", "No proof pack for this run")}</p>
        {view.reason && <p className="mt-0.5 text-[11px] text-[var(--text-secondary)] break-words" data-testid="coding-run-proof-pack-none-reason">{view.reason}</p>}
      </div>
    );
  }

  const prUrl = webUrl(view.pr?.url);
  return (
    <div className={`mt-3 ${CARD_SURFACE} px-4 py-3`} data-testid="coding-run-proof-pack" data-state={view.complete ? "complete" : "pending"}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p className={SECTION_LABEL}>{tr("codingAgent.proof.title", "Proof pack")}</p>
        <a
          href={artifactUrl(runId, PROOF_PACK_MD_FILE)}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="coding-run-proof-pack-md"
          className="text-[11px] text-[var(--coral-bright)] hover:underline"
        >
          {tr("codingAgent.proof.openMarkdown", "Open {file}", { file: PROOF_PACK_MD_FILE })}
        </a>
        {view.pr && prUrl && (
          <a href={prUrl} target="_blank" rel="noopener noreferrer" data-testid="coding-run-proof-pack-pr" className="text-[11px] text-[var(--coral-bright)] hover:underline">
            {tr("codingAgent.proof.pullRequest", "Pull request #{number}", { number: view.pr.number })}
          </a>
        )}
      </div>
      {!view.complete && (
        <div className="mt-1.5 text-[11px]" data-testid="coding-run-proof-pack-pending">
          <p className="text-amber-300/90">{tr("codingAgent.proof.pending", "Not complete yet")}</p>
          {view.reason && <p className="text-[var(--text-secondary)] break-words">{view.reason}</p>}
        </div>
      )}
      <ul className="mt-2 space-y-2.5" data-testid="coding-run-proof-sections">
        {PROOF_SECTIONS.map((key) => {
          const section = view[key];
          const look = STATUS_LOOK[section.status] ?? STATUS_LOOK.missing;
          const reason = section.reason || (section.status === "present" ? null : tr("codingAgent.proof.noReason", "No reason was recorded."));
          return (
            <li key={key} className="text-[11px]" data-testid={`coding-run-proof-section-${key}`} data-status={section.status}>
              <div className="flex items-start gap-1.5">
                <span className={`material-symbols-rounded shrink-0 ${look.tone}`} style={{ fontSize: 14 }} aria-hidden="true">{look.icon}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-medium text-[var(--text-primary)]">{sectionTitle(key, tr)}</span>
                    <span className={look.tone}>{statusWord(section.status, tr)}</span>
                  </div>
                  {reason && <p className="text-[var(--text-secondary)] break-words" data-testid={`coding-run-proof-reason-${key}`}>{reason}</p>}
                  {section.status === "present" && <SectionBody pack={view} section={key} tr={tr} />}
                  {key === "screens" && <Shots pack={view} tr={tr} />}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
