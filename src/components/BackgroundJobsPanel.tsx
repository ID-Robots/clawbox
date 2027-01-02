"use client";

import { useEffect, useId, useState } from "react";

import { useT } from "@/lib/i18n";
import { Note, Pad, Row, Section, Switch } from "./kit";

// The route's shape, DECLARED HERE rather than imported from
// `@/lib/background-jobs`. That module reads the config and therefore drags
// `fs` and `net` in behind it, and this is a client component: even an
// `import type` puts this file one edge away from a server-only graph in the
// bundler's eyes, and the sibling panel in the same tab learned that the
// expensive way. What crosses this boundary is JSON over a fetch, so the shape
// belongs to the wire, not to the server module.
type BackgroundJobId = "checkIns" | "memoryReview" | "skillLearning";

interface BackgroundJobsStatus {
  harness: string;
  degraded: boolean;
  /** Absent from an older server, which never kept these off: read as false. */
  singleEngine?: boolean;
  jobs: { id: BackgroundJobId; enabled: boolean; supported: boolean; key: string | null }[];
}

// TASK-2387: on a single-engine box (every chat shares one AI engine) the boot
// script keeps these two off by default, and the row says why — an owner who
// finds them off should not have to guess whether something is broken.
const SINGLE_ENGINE_ROWS: ReadonlySet<BackgroundJobId> = new Set(["memoryReview", "skillLearning"]);

// The three things the box does on its own initiative — ON by default (owner
// ruling 2026-09-15; TASK-609's opt-outs of 2026-09-03 are taken back once at
// boot by `gateway-pre-start.sh` / `register-mcp.sh`).
//
// OpenClaw 2 arrives with all three on: unprompted check-ins DM'd to the owner,
// memory consolidation on the default model, and self-learning's weekly
// collection review — measured on a box as three enabled cron rows and two
// "[heartbeat] started" lines in one evening. This is where the owner switches
// any of them off, or back on, and the only place on the device that says the
// jobs exist at all.
//
// EVERY ROW IS A HARNESS KEY, and the panel says which one. The switches write
// `agents.defaults.heartbeat.every` (from OpenClaw 2026.11.5, where that key is
// retired, the row names and switches the heartbeat's automation job instead,
// or says there is none), `plugins.entries.memory-core.config.
// dreaming.enabled` and `skills.workshop.autonomous.mode` on OpenClaw, and
// `auxiliary.background_review.enabled` / `curator.enabled` on Hermes. Naming
// the key is not decoration on an appliance whose owner may also have a
// terminal open: it is how he can tell that this switch and `hermes config get`
// are talking about the same thing.
//
// A ROW HERMES DOES NOT HAVE IS NOT AN OFF SWITCH. Nothing in Hermes wakes
// itself to message the owner — its only `heartbeat` keys are transport-level —
// so that row says so in words and draws no control. An off switch for
// something that cannot happen is a lie in the shape of a control.

const ROWS: { id: BackgroundJobId; labelKey: string; hintKey: string }[] = [
  { id: "checkIns", labelKey: "settings.bgCheckIns", hintKey: "settings.bgCheckInsHint" },
  { id: "memoryReview", labelKey: "settings.bgMemory", hintKey: "settings.bgMemoryHint" },
  { id: "skillLearning", labelKey: "settings.bgLearning", hintKey: "settings.bgLearningHint" },
];

// SHAPE-CHECKED DOWN TO THE ELEMENT. `Array.isArray` says yes to `[null]`, and
// the row lookup below then reads `.id` off it — a throw inside Settings, which
// is the whole window down again rather than one missing card. The array-ness
// used to be checked and the element shape was not.
function isStatus(body: unknown): body is BackgroundJobsStatus {
  const jobs = (body as { jobs?: unknown } | null | undefined)?.jobs;
  return Array.isArray(jobs) && jobs.every(isJob);
}

// EVERY FIELD THE ROW IS DRAWN FROM, not just the id. A half-row with `id` and
// nothing else passes an id-only check, and `supported` then reads `undefined`
// — so the panel draws "This edition has no such job" on a box that has it,
// which is the same lie as a dead switch, pointing the other way.
function isJob(job: unknown): boolean {
  if (!job || typeof job !== "object") return false;
  const row = job as Record<string, unknown>;
  return (
    typeof row.id === "string"
    && typeof row.enabled === "boolean"
    && typeof row.supported === "boolean"
    && (typeof row.key === "string" || row.key === null)
  );
}

/** Somebody other than the owner reads this and cannot press it: the route refuses them. */
export default function BackgroundJobsPanel({ locked = false }: { locked?: boolean }) {
  const { t } = useT();
  const lockedId = useId();
  const [status, setStatus] = useState<BackgroundJobsStatus | null>(null);
  const [busy, setBusy] = useState<BackgroundJobId | null>(null);
  const [failed, setFailed] = useState<BackgroundJobId | null>(null);
  // The config is right and the running process has not been told: the two are
  // different facts, and collapsing them into one green tick is the false
  // success this panel exists to avoid.
  const [pending, setPending] = useState<BackgroundJobId | null>(null);

  // Read once, on mount. `alive` because the answer comes back after an await
  // and a Settings tab is closed by clicking another one; the switches also
  // stay where they are on a box that cannot answer, rather than flipping to a
  // guess about what it is doing in the background.
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch("/setup-api/background-jobs", { cache: "no-store" });
        if (!r.ok || !alive) return;
        const body: unknown = await r.json();
        // SHAPE-CHECKED, not cast. This panel is mounted inside Settings, so a
        // body without usable `jobs` — an older server, a proxy's error page, a
        // mock that answers `{}` — turned `status.jobs.find(...)` into a throw
        // that took the whole Settings WINDOW down, not just this card. Three
        // e2e specs caught exactly that.
        if (alive && isStatus(body)) setStatus(body);
      } catch {
        // Nothing to say and nothing to draw: the panel stays hidden.
      }
    })();
    return () => { alive = false; };
  }, []);

  async function toggle(id: BackgroundJobId, enabled: boolean) {
    setBusy(id);
    setFailed(null);
    try {
      const r = await fetch("/setup-api/background-jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, enabled }),
      });
      const body: unknown = await r.json().catch(() => null);
      // Only a device-verified change moves the switch. The route reads its own
      // write back off the config before it answers, so an `ok` here is the box
      // saying it changed — not this component assuming it did.
      if (r.ok && (body as { ok?: unknown } | null)?.ok === true && isStatus(body)) {
        setStatus(body);
        // `false` means the restart was tried and did not happen. `null` means
        // none was applicable — see `applyBackgroundJobRestart` for which of
        // the Hermes rows that was actually traced and which was not; the point
        // here is only that `null` must not draw the "wait for a restart" line
        // that `false` draws.
        setPending((body as { restarted?: boolean | null }).restarted === false ? id : null);
      } else setFailed(id);
    } catch {
      setFailed(id);
    } finally {
      setBusy(null);
    }
  }

  if (!status) return null;

  return (
    <div data-testid="settings-background-jobs">
      <Section title={t("settings.bgTitle")} about={t("settings.bgHelper")}>
        {locked && <Pad><p id={lockedId} className="k-small">{t("set.harness.ownerOnly")}</p></Pad>}
        {status.degraded && <Pad><Note tone="warn" live={false} testId="bg-jobs-degraded">{t("settings.bgDegraded")}</Note></Pad>}
        {ROWS.map((row) => {
          const job = status.jobs.find((j) => j.id === row.id);
          if (!job) return null;
          return (
            <div key={row.id} data-testid={`bg-job-${row.id}`} title={job.key ?? undefined}>
              <Row label={t(row.labelKey)} help={t(row.hintKey)}>
                {/* EVERY switch waits, not only the pressed one: the POST writes the key, reads it back and restarts
                    the gateway — seconds on an Orin — and each answer replaces the whole status, so a second write
                    started meanwhile can land its older answer last and leave a switch showing a state the box is not in. */}
                {job.supported
                  ? <Switch on={job.enabled} label={t(row.labelKey)} busy={busy === row.id} disabled={locked || busy !== null} describedBy={locked ? lockedId : undefined} testId={`bg-job-switch-${row.id}`} onChange={() => void toggle(row.id, !job.enabled)} />
                  : <span className="k-small" data-testid={`bg-job-unsupported-${row.id}`}>{t("settings.bgUnsupported")}</span>}
              </Row>
              {job.supported && status.singleEngine === true && SINGLE_ENGINE_ROWS.has(row.id) && <Pad><p className="k-small" data-testid={`bg-job-single-engine-${row.id}`}>{t("settings.bgSingleEngine")}</p></Pad>}
              {pending === row.id && <Pad><Note tone="warn" testId={`bg-job-pending-${row.id}`}>{t("settings.bgPending")}</Note></Pad>}
              {failed === row.id && <Pad><Note tone="bad" testId={`bg-job-failed-${row.id}`}>{t("settings.bgFailed")}</Note></Pad>}
            </div>
          );
        })}
      </Section>
    </div>
  );
}
