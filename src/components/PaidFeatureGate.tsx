"use client";

import { useState } from "react";

import DeviceCodeCard from "./DeviceCodeCard";
import { Button, ButtonLink, InKit, Note, Pad, Section, Status } from "./kit";
import { useClawaiDeviceLogin } from "@/hooks/useClawaiDeviceLogin";
import { useT } from "@/lib/i18n";
import { useInClawBoxApp } from "@/lib/use-in-clawbox-app";
import { ACCOUNT_NOT_ACTIVE_KEY, FREE_PLAN_NOT_ACTIVATED_KEY, FREE_PLAN_NOT_ACTIVATED_TEXT, PORTAL_DASHBOARD_URL } from "@/lib/max-subscription";
import { isPaidPlan, type PaidFeature, type PlanGate } from "@/lib/paid-plan-gate";
import type { ClawboxLoginState } from "@/lib/use-clawbox-login";

/**
 * The paid-plan gate, as the owner meets it: on the FIRST step of the Coding
 * Agent and Memory Shard wizards, and as one line on each feature's settings
 * page. Owner's decision, 2026-09-14.
 *
 * ONE component for both features because there is one answer to give. What
 * differs between them is two catalogue keys — the name and the description —
 * which is why {@link FEATURE_KEYS} is a table and not a branch.
 *
 * Four states, and the two refusals are not the same refusal:
 *
 * - STILL READING — the login poll's own first tick. A spinner and nothing
 *   else; see {@link paidGateFace} for why this may never be read as Free.
 * - NOT CONNECTED — this box has no ClawBox account at all. Nothing to
 *   upgrade yet, so the answer is the device-code handoff the setup wizard and
 *   the Providers page already run (`useClawaiDeviceLogin`), not a link to a
 *   portal page that cannot reach this device — in its `entitlement` scope,
 *   which links the subscription and leaves the chat model alone (TASK-2501).
 * - FREE — there is an account and it does not pay for this. That IS the
 *   upgrade card, the same one Remote Control shows.
 * - PAID — nothing at all; the wizard is unchanged.
 *
 * The server refuses both of those states in `coding-agent/enable` and
 * `clawkeep/memory/enable`; this is the half that stops the owner pressing a
 * button that was always going to bounce.
 */

/** The face to draw, derived from the login poll and nothing else. */
export type PaidGateFace = "loading" | "connect" | "upgrade" | "satisfied";

/**
 * How often a wizard sitting behind the gate re-asks what plan the box is on.
 *
 * Faster than `useClawboxLogin`'s 30 s default, and for the same reason the
 * ClawKeep overlay polls at 5 s: the two things that clear this gate — pairing
 * the box through the card below, and subscribing in another tab — both
 * finish somewhere else, and half a minute of a screen that has not noticed is
 * how an owner concludes it did not work. The route the poll hits caches the
 * portal's answer server-side, so the cost is a local request.
 */
export const PAID_GATE_POLL_MS = 5_000;

/**
 * `loading` is the poll's own first tick, and is deliberately NOT treated as
 * "no plan": the hook starts every mount at `loggedIn: false` and a gate that
 * read that as Free would flash an upgrade card at a Max subscriber on every
 * open. `tier !== null` is the paid test the hook's own docblock names.
 */
export function paidGateFace(login: ClawboxLoginState): PaidGateFace {
  if (login.loading) return "loading";
  if (!login.loggedIn) return "connect";
  return isPaidPlan(login.tier) ? "satisfied" : "upgrade";
}

const FEATURE_KEYS: Record<PaidFeature, { name: string; description: string }> = {
  coding_agent: {
    name: "paidGate.featureCodingAgent",
    description: "paidGate.codingAgentDescription",
  },
  memory_shard: {
    name: "paidGate.featureMemoryShard",
    description: "paidGate.memoryShardDescription",
  },
};

export default function PaidFeatureGate({
  feature,
  login,
}: {
  feature: PaidFeature;
  /** The caller's own `useClawboxLogin()` state — it needs the same answer to
   *  disable its button, and two polls for one question would be two. */
  login: ClawboxLoginState;
}) {
  const { t } = useT();
  const inApp = useInClawBoxApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * The handoff finished and the poll has not caught up yet.
   *
   * Without this the card drops straight back to its "Connect" button for a
   * few seconds after a pairing that WORKED — which reads as a failure. It
   * clears itself: the next poll either satisfies the gate (this whole card
   * goes) or reveals that the account just connected is on the Free plan (the
   * upgrade face), and both are answers.
   */
  const [connected, setConnected] = useState(false);
  const face = paidGateFace(login);

  const clawaiLogin = useClawaiDeviceLogin({
    // The subscription is linked for its PLAN alone (TASK-2501). This card
    // stands in front of a feature, not a chat model: pairing here used to
    // make ClawBox AI the box's primary model as a side effect, switching an
    // owner who runs the local engine — or their own key — onto the cloud.
    // The link unlocks the feature and leaves the chat model where it was;
    // ClawBox AI as a model is still one sign-in away on the Providers page.
    scope: "entitlement",
    // No model tier is chosen by a link; the start route asks the portal for
    // none whatever is sent, so a Free account links and meets the upgrade
    // card rather than a 402.
    getTier: () => "free",
    onStart: () => setError(null),
    onBusyChange: setBusy,
    onComplete: () => {
      clawaiLogin.reset();
      setConnected(true);
    },
    onError: setError,
  });

  const name = t(FEATURE_KEYS[feature].name);

  if (face === "satisfied") return null;

  if (face === "loading") {
    return (
      <div role="status" aria-live="polite" aria-label={t("paidGate.loading")} data-testid="paid-gate" data-face="loading">
        <Status tone="busy">{t("paidGate.loading")}</Status>
      </div>
    );
  }

  if (face === "upgrade") {
    return (
      <div data-testid="paid-gate" data-face="upgrade" className="k-gate">
        <Section>
          <Pad>
            <div className="k-form">
              <p className="k-say">{t("upgradeCard.needsPaidPlan", { feature: name })}</p>
              <p>{t(FEATURE_KEYS[feature].description)}</p>
              {!inApp && <ButtonLink kind="main" icon="open_in_new" href={PORTAL_DASHBOARD_URL}>{t("upgradeCard.subscribeButton")}</ButtonLink>}
              {!inApp && <p className="k-small">{t("upgradeCard.trialBannerHeadline")}. {t("upgradeCard.trialBannerSubtitle")}. <a href={PORTAL_DASHBOARD_URL} target="_blank" rel="noreferrer">{t("upgradeCard.startFreeTrial")}</a></p>}
            </div>
          </Pad>
        </Section>
      </div>
    );
  }

  return (
    <div data-testid="paid-gate" data-face="connect" className="k-gate">
      <Section>
        <Pad>
          <div className="k-form">
            <p className="k-say">{t("paidGate.signInTitle")}</p>
            {/* The one line the brief asks for: WHICH plan, and for WHAT. */}
            <p>{t("paidGate.signInBody", { feature: name })}</p>
            {/* What the link does NOT do, said before the owner commits to it. */}
            <p className="k-small" data-testid="paid-gate-keeps-model">{t("paidGate.signInKeepsModel")}</p>

            {connected ? (
              <p role="status" aria-live="polite" data-testid="paid-gate-connected"><Status tone="busy">{t("paidGate.loading")}</Status></p>
            ) : clawaiLogin.deviceCode && clawaiLogin.verificationUrl ? (
              <InKit value={true}>
                <DeviceCodeCard
                  code={clawaiLogin.deviceCode}
                  verificationUrl={clawaiLogin.verificationUrl}
                  polling={clawaiLogin.polling}
                  onNewCode={() => void clawaiLogin.start()}
                  testId="paid-gate-device"
                  actions={
                    // stop() BEFORE reset(): reset only clears the code on
                    // screen, so cancel alone left the poll timer running and a
                    // handoff the owner had walked away from could still land.
                    <Button kind="quiet" onClick={() => { clawaiLogin.stop(); clawaiLogin.reset(); }} testId="paid-gate-connect-cancel">{t("paidGate.signInCancel")}</Button>
                  }
                />
              </InKit>
            ) : (
              <Button kind="main" icon="key" busy={busy} disabled={busy} onClick={() => void clawaiLogin.start()} testId="paid-gate-connect-start">{busy ? t("paidGate.signInStarting") : t("paidGate.signInButton")}</Button>
            )}

            {error && (
              <Note tone="bad" testId="paid-gate-connect-error"><p>{error === FREE_PLAN_NOT_ACTIVATED_TEXT ? inApp ? t(ACCOUNT_NOT_ACTIVE_KEY) : <>{t(FREE_PLAN_NOT_ACTIVATED_KEY)} <a href={PORTAL_DASHBOARD_URL} target="_blank" rel="noopener noreferrer">{PORTAL_DASHBOARD_URL}</a></> : error}</p></Note>
            )}
          </div>
        </Pad>
      </Section>
    </div>
  );
}

/**
 * The settings-page half: one line saying the plan does not cover this
 * feature, with the way out beside it.
 *
 * Drawn from the STATUS payload's `planGate` rather than from the login poll,
 * because a settings page already has the box's own answer in hand and the
 * server's reading is the one the button will be judged by. Nothing at all is
 * drawn when the gate is satisfied, or when the server is older than it.
 */
export function PaidPlanNotice({ gate, pad }: { gate?: PlanGate | null; /** It stands on a plate, between rows. */ pad?: boolean }) {
  const { t } = useT();
  const inApp = useInClawBoxApp();
  if (!gate || !gate.required || gate.satisfied) return null;
  return (
    <div data-testid="paid-plan-notice" className={pad ? "k-pad k-small" : "k-small"}>
      {t("paidGate.requiresPlan")}.{!inApp && <> <a href={PORTAL_DASHBOARD_URL} target="_blank" rel="noreferrer">{t("paidGate.upgradeLink")}</a></>}
    </div>
  );
}
