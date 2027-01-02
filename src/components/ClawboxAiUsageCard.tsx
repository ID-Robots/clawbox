"use client";

import { useEffect, useState } from "react";
import { useOffScreen } from "@/lib/mobile-back";
import { durationWords } from "@/lib/duration";
import { useT } from "@/lib/i18n";
import { formatFreesUpAt } from "@/lib/clawai-allowance";
import {
  CLAWAI_USAGE_METERS,
  PORTAL_CREDITS_URL,
  PORTAL_PLANS_URL,
  YEARLY_SAVINGS_PCT,
  formatCredits,
  formatUsageCount,
  formatUsageMinutes,
  offersYearlyBilling,
  type ClawaiUsage,
  type ClawaiUsageMeter,
  type ClawaiUsageWindow,
} from "@/lib/clawai-usage";
import { PORTAL_DASHBOARD_URL } from "@/lib/max-subscription";
import { useInClawBoxApp } from "@/lib/use-in-clawbox-app";
import { Bar, ButtonLink, Buttons, Note, Tag } from "./kit";

/**
 * Settings → Providers: how much of this box's ClawBox AI allowance is spent,
 * and when it comes back.
 *
 * Fed by `/setup-api/ai-models/usage`. Three things it can show:
 *  - a portal with rolling allowances: the weekly chat pool, the 5-hour burst
 *    ceiling, the four weekly meters, credits (or Upgrade on Free) and the
 *    yearly-billing offer for a monthly subscriber;
 *  - an older portal: its daily fields, as it sends them;
 *  - neither: a sentence saying why, never a zeroed bar — an empty bar over an
 *    allowance that could not be read tells the owner the opposite of the truth.
 */

/** Once a minute: the bars move with chat turns, and the route caches for half of that. */
const POLL_MS = 60_000;

type UsageResponse =
  | { available: true; timeZone?: string | null; usage: ClawaiUsage }
  | { available: false; reason: string };

/**
 * The label for each meter. A table rather than a key assembled from the meter
 * name, so the catalogue parity test can see every key.
 */
const METER_KEY: Record<ClawaiUsageMeter, string> = {
  images: "clawaiUsage.meterImages",
  speechSeconds: "clawaiUsage.meterSpeech",
  audioSeconds: "clawaiUsage.meterTranscription",
  embeddingsTokens: "clawaiUsage.meterEmbeddings",
};

/** One allowance: its name, how much of it is gone, the bar, and when it comes back. */
function Meter({ name, percent, over, value, back, testId, big }: { name: string; /** Null: there is no limit to draw. */ percent: number | null; over: boolean; value: string; back?: string | null; testId?: string; big?: string }) {
  return (
    <div className="set-meter" data-testid={testId}>
      <p><span className="k-row-label">{name}</span><span>{big ?? value}</span></p>
      {percent !== null && <Bar percent={percent} tone={over ? "bad" : percent >= 80 ? "warn" : undefined} label={name} />}
      {(big || back) && <p className="k-small"><span>{big ? value : ""}</span>{back && <span>{back}</span>}</p>}
    </div>
  );
}

export default function ClawboxAiUsageCard() {
  const { t, locale } = useT();
  // The Android app shows what is used and what is left, never where to get more (src/lib/clawbox-app.ts).
  const inApp = useInClawBoxApp();
  const [response, setResponse] = useState<UsageResponse | null>(null);

  const offScreen = useOffScreen();
  useEffect(() => {
    if (offScreen) return;
    let cancelled = false;
    const load = () => {
      fetch("/setup-api/ai-models/usage", { cache: "no-store" })
        .then((res) => res.json() as Promise<UsageResponse>)
        .then((body) => {
          if (!cancelled && body && typeof body === "object") setResponse(body);
        })
        .catch(() => {
          if (!cancelled) setResponse({ available: false, reason: "unreachable" });
        });
    };
    load();
    const timer = setInterval(load, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [offScreen]);

  if (!response) return <div data-testid="clawai-usage-card" aria-busy="true"><p className="k-small">{t("clawaiUsage.loading")}</p></div>;

  if (!response.available) {
    // No ClawBox AI credential on the box: there is no allowance to describe.
    if (response.reason === "not_connected") return null;
    const refused = response.reason === "refused";
    return (
      <div className="set-stack" data-testid="clawai-usage-card">
        <CardHeader title={t("clawaiUsage.title")} plan={null} planLabel={null} />
        <p data-testid="clawai-usage-unavailable">{refused ? t("clawaiUsage.refused") : t("clawaiUsage.unreachable")}</p>
        {refused && !inApp && <Buttons><ButtonLink small icon="open_in_new" href={PORTAL_DASHBOARD_URL}>{t("clawaiUsage.openPortal")}</ButtonLink></Buttons>}
      </div>
    );
  }

  const { usage } = response;
  const clock = (resetAt: string | null) => formatFreesUpAt(resetAt, { locale, timeZone: response.timeZone ?? null });
  const planLabel = usage.tierDisplayName ? t("clawaiUsage.planName", { plan: usage.tierDisplayName }) : null;

  if (usage.shape === "legacy") {
    const { legacy } = usage;
    return (
      <div className="set-stack" data-testid="clawai-usage-card" data-shape="legacy">
        <CardHeader title={t("clawaiUsage.title")} plan={usage.plan} planLabel={planLabel} />
        <Meter name={t("clawaiUsage.legacyTitle")} percent={legacy.percentUsed} over={legacy.isOverLimit} value={t("clawaiUsage.percentUsed", { percent: legacy.percentUsed })} back={legacy.resetIn ? t("clawaiUsage.legacyResetsIn", { time: durationWords(legacy.resetIn, locale) }) : null} />
        {legacy.isOverLimit && <Note tone="bad" live={false}>{t("clawaiUsage.legacyOverLimit")}</Note>}
      </div>
    );
  }

  const isFree = usage.plan === "free";
  const isPaid = !isFree && (usage.plan === "pro" || usage.plan === "max" || usage.credits?.canBuy === true);

  const valueFor = (meter: ClawaiUsageMeter | "tokens", window: ClawaiUsageWindow): string => {
    if (window.unavailable) return t("clawaiUsage.notReadable");
    if (window.limit <= 0) return t("clawaiUsage.notInPlan");
    if (meter === "speechSeconds" || meter === "audioSeconds") {
      return t("clawaiUsage.minutesOf", {
        used: formatUsageMinutes(window.used, locale, "up"),
        limit: formatUsageMinutes(window.limit, locale, "down"),
      });
    }
    const params = { used: formatUsageCount(window.used, locale), limit: formatUsageCount(window.limit, locale) };
    return meter === "images" ? t("clawaiUsage.countOf", params) : t("clawaiUsage.tokensOf", params);
  };

  // Only a window holding usage has anything to free up; a readable one with
  // nothing in it gets no clock rather than an instant that means nothing.
  const freesUp = (window: ClawaiUsageWindow): string | null => {
    if (window.unavailable || window.used <= 0) return null;
    const time = clock(window.resetAt);
    return time ? t("clawaiUsage.freesUpAt", { time }) : null;
  };

  // A window with no limit is "Not in your plan": no percentage, bar or clock beside it.
  const weeklyFreesUp = usage.weekly.limit > 0 ? freesUp(usage.weekly) : null;
  const burstFreesUp = usage.burst && usage.burst.limit > 0 ? freesUp(usage.burst) : null;
  const meters = CLAWAI_USAGE_METERS.filter((meter) => usage.meters[meter]);

  const drawn = (window: ClawaiUsageWindow) => (!window.unavailable && window.limit > 0 ? window.percentUsed : null);
  return (
    <div className="set-stack" data-testid="clawai-usage-card" data-shape="weekly">
      <CardHeader title={t("clawaiUsage.title")} plan={usage.plan} planLabel={planLabel} />
      {/* The weekly chat pool: the number that is actually enforced. The short-term limit is a cap on how fast it can be spent, not a reserve on top. */}
      <Meter testId="clawai-usage-weekly" name={t("clawaiUsage.weeklyTitle")} percent={drawn(usage.weekly)} over={usage.weekly.isOverLimit} value={valueFor("tokens", usage.weekly)} big={drawn(usage.weekly) === null ? undefined : t("clawaiUsage.percentUsed", { percent: usage.weekly.percentUsed })} back={weeklyFreesUp} />
      {usage.burst && <Meter testId="clawai-usage-burst" name={t("clawaiUsage.burstTitle")} percent={drawn(usage.burst)} over={usage.burst.isOverLimit} value={valueFor("tokens", usage.burst)} back={burstFreesUp} />}
      {meters.length > 0 && (
        <section data-testid="clawai-usage-meters">
          <h4 className="k-sec-title">{t("clawaiUsage.metersTitle")}</h4>
          <div className="set-meters">
            {meters.map((meter) => {
              const window = usage.meters[meter] as ClawaiUsageWindow;
              return <Meter key={meter} testId={`clawai-usage-meter-${meter}`} name={t(METER_KEY[meter])} percent={drawn(window)} over={window.isOverLimit} value={valueFor(meter, window)} back={window.limit > 0 ? freesUp(window) : null} />;
            })}
          </div>
        </section>
      )}
      {isPaid && (
        <section className="set-stack" data-testid="clawai-usage-credits">
          <h4 className="k-sec-title">{t("clawaiUsage.creditsTitle")}</h4>
          {usage.credits && (
            <dl className="set-pairs">
              <div><dt>{t("clawaiUsage.creditsBalance")}</dt><dd data-testid="clawai-usage-credits-balance">{usage.credits.unavailable ? t("clawaiUsage.notReadable") : formatCredits(usage.credits.balanceCents, usage.credits.currency, locale)}</dd></div>
              <div><dt>{t("clawaiUsage.creditsUsedThisWeek")}</dt><dd data-testid="clawai-usage-credits-used">{usage.credits.unavailable ? t("clawaiUsage.notReadable") : formatCredits(usage.credits.usedThisWeekCents, usage.credits.currency, locale)}</dd></div>
            </dl>
          )}
          <p className="k-small">{t("clawaiUsage.creditsHint")}</p>
          {!inApp && <Buttons><ButtonLink small icon="open_in_new" href={PORTAL_CREDITS_URL} testId="clawai-usage-top-up">{t("clawaiUsage.topUp")}</ButtonLink></Buttons>}
        </section>
      )}
      {isFree && !inApp && (
        <section className="set-stack" data-testid="clawai-usage-upgrade">
          <p>{t("clawaiUsage.upgradeHint")}</p>
          <Buttons><ButtonLink small icon="open_in_new" href={PORTAL_PLANS_URL}>{t("clawaiUsage.upgrade")}</ButtonLink></Buttons>
        </section>
      )}
      {offersYearlyBilling(usage) && !inApp && <Buttons><ButtonLink small kind="quiet" icon="savings" href={PORTAL_PLANS_URL} testId="clawai-usage-yearly-offer">{t("clawaiUsage.yearlyOffer", { percent: YEARLY_SAVINGS_PCT })}</ButtonLink></Buttons>}
    </div>
  );
}

function CardHeader({ title, plan, planLabel }: { title: string; plan: string | null; planLabel: string | null }) {
  return <p className="set-account-name"><b className="k-sec-title" role="heading" aria-level={3}>{title}</b>{planLabel && <span data-plan={plan ?? undefined}><Tag>{planLabel}</Tag></span>}</p>;
}
