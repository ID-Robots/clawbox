"use client";

import { useT } from "@/lib/i18n";
import { Button, Loading, Note, Pad, Section, Status, type Tone } from "../kit";
import { formatWhen, type IngestJob } from "../prime-radiant-ui";
import { SkipLine } from "./Preview";
import type { Ingest } from "./use-ingest";

const TONE: Record<string, Tone | undefined> = { done: "good", failed: "bad", interrupted: "warn", running: "busy" };

/**
 * What a job read: its folders, as labels; a drop or a retry by what it is —
 * their `upload/<batch>` and `retry/<job>` are the box's own staging names.
 */
function JobSource({ job }: { job: IngestJob }) {
  const { t } = useT();
  if (job.kind === "upload" || job.kind === "retry") return <p className="k-small" data-testid="prime-radiant-ingest-job-source">{t(`primeRadiant.ingest.source.${job.kind}`)}</p>;
  if (job.folders.length === 0) return null;
  return <p className="k-small pr-path" data-testid="prime-radiant-ingest-job-source">{job.folders.join(", ")}</p>;
}

/** The imports before this one, what they wrote and what they left; what did not go in can be tried again. */
export default function Jobs({ ingest }: { ingest: Ingest }) {
  const { t, locale } = useT();
  const { jobs, busy, running, openJob, deadLetter, tokens } = ingest;
  return (
    <Section title={t("primeRadiant.ingest.recent")} testId="prime-radiant-ingest-jobs">
      {jobs.length === 0 && (ingest.read ? <Pad><p className="k-small">{t("primeRadiant.ingest.noJobs")}</p></Pad> : !ingest.error && <Loading label={t("primeRadiant.loading")} rows={2} />)}
      {jobs.map((job) => {
        const waits = job.queued ?? 0;
        const used = tokens(job.id);
        return (
          <div key={job.id} className="k-pad pr-job" data-testid="prime-radiant-ingest-job">
            <div className="k-split">
              <Status tone={TONE[job.status]}>{t(`primeRadiant.ingest.status.${job.status}`)}</Status>
              <span className="k-small">{formatWhen(job.createdAt, locale)}</span>
            </div>
            <p className="k-plain">{t("primeRadiant.ingest.jobSummary", { pages: job.pages, done: job.done, total: job.total })}{used && <span className="k-small"> · {used}</span>}</p>
            <JobSource job={job} />
            <SkipLine skips={job.skips} testId="prime-radiant-ingest-job-skips" />
            {/* A Stop is the owner's own doing, not a failure: said in their language, not in red. */}
            {job.status === "stopped"
              ? <p className="k-small" data-testid="prime-radiant-ingest-job-stopped">{waits > 0 ? t("primeRadiant.ingest.stoppedWaiting") : t("primeRadiant.ingest.stoppedNote")}</p>
              : job.error && <Note tone={job.status === "failed" ? "bad" : "warn"} live={false}>{job.error}</Note>}
            {/* What a spent allowance or a Stop left queued is retried with the files that failed, but never counted as one. */}
            {waits > 0 && <p className="k-small" data-testid="prime-radiant-ingest-job-waits">{t(job.status === "stopped" ? "primeRadiant.ingest.waiting" : "primeRadiant.ingest.queued", { n: waits })}</p>}
            {(job.deadLetter > 0 || waits > 0) && (
              <div className="k-btns">
                <Button small icon="replay" busy={busy === `retry-${job.id}`} disabled={busy !== null || !!running} onClick={() => void ingest.retry(job.id)} testId="prime-radiant-dead-letter-retry">
                  {busy === `retry-${job.id}` ? t("primeRadiant.ingest.starting") : t("primeRadiant.ingest.retry")}
                </Button>
                {job.deadLetter > 0 && (
                  <Button kind="quiet" small onClick={() => void ingest.showDeadLetter(job.id)} aria-expanded={openJob === job.id} testId="prime-radiant-dead-letter-toggle">{t("primeRadiant.ingest.deadLetter", { n: job.deadLetter })}</Button>
                )}
              </div>
            )}
            {openJob === job.id && (
              <div className="pr-dead" data-testid="prime-radiant-dead-letter">
                {deadLetter === null ? <Loading label={t("primeRadiant.loading")} rows={2} /> : <ul className="k-list k-small">{deadLetter.map((d) => <li key={d.seq}><span className="pr-path">{d.label}</span>{d.error ? ` — ${d.error}` : ""}</li>)}</ul>}
              </div>
            )}
          </div>
        );
      })}
    </Section>
  );
}
