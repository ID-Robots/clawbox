"use client";

import { useT } from "@/lib/i18n";
import { Gauge, Pad, Section, Tag } from "../kit";
import { formatWhen, type GoldenStatus } from "../prime-radiant-ui";

/** The trend as a small line, oldest point on the left, 0–100 % bottom to top. */
function Sparkline({ points }: { points: number[] }) {
  if (points.length < 2) return null;
  const w = 160;
  const h = 36;
  const step = w / (points.length - 1);
  const d = points.map((p, i) => `${i === 0 ? "M" : "L"}${(i * step).toFixed(1)},${(h - (Math.max(0, Math.min(100, p)) / 100) * h).toFixed(1)}`).join(" ");
  return <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="pr-trend" aria-hidden="true" data-testid="prime-radiant-accuracy-trend"><path d={d} /></svg>;
}

/** How well the wiki answered the owner's own questions last night. */
export default function Accuracy({ score }: { score: GoldenStatus | null | undefined }) {
  const { t, locale } = useT();
  const last = score?.last ?? null;
  const change = score?.change ?? null;
  const unjudged = last && last.failed > 0 && <span data-testid="prime-radiant-accuracy-not-judged">{t("primeRadiant.questions.notJudged", { n: last.failed })}</span>;
  if (!last || last.percent === null) {
    return (
      <Section title={t("primeRadiant.questions.accuracy")} testId="prime-radiant-accuracy">
        <Pad><p>{t("primeRadiant.questions.accuracyNone")}</p>{/* An early score could be stored with nothing judged: its unjudged questions are still said. */}{unjudged && <p className="k-small">{unjudged}</p>}</Pad>
      </Section>
    );
  }
  return (
    <Section title={t("primeRadiant.questions.accuracy")} about={t("primeRadiant.questions.lastChecked", { when: formatWhen(last.at, locale) })} testId="prime-radiant-accuracy">
      <div className="k-pad pr-score">
        <span data-testid="prime-radiant-accuracy-percent">
          <Gauge name={t("primeRadiant.questions.percentCorrect", { percent: last.percent.toLocaleString(locale) })} percent={last.percent} shown={last.percent.toLocaleString(locale)} unit="%" tone={last.percent < 50 ? "bad" : last.percent < 80 ? "warn" : undefined} />
        </span>
        <div>
          <p className="k-plain">{t("primeRadiant.questions.tally", { correct: last.correct, wrong: last.wrong, missing: last.missing, stale: last.stale })}</p>
          {/* The % is of the questions judged: the ones the judge left unjudged are said beside it. */}
          {unjudged && <p className="k-small">{unjudged}</p>}
          {change !== null && <p data-testid="prime-radiant-accuracy-change"><Tag tone={change > 0 ? "good" : change < 0 ? "bad" : undefined}>{change === 0 ? t("primeRadiant.questions.same") : t("primeRadiant.questions.change", { change: `${change > 0 ? "+" : ""}${change.toLocaleString(locale)}` })}</Tag></p>}
          <Sparkline points={(score?.trend ?? []).map((p) => p.percent)} />
        </div>
      </div>
    </Section>
  );
}
