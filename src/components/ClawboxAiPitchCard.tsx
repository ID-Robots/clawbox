"use client";

import { useT } from "@/lib/i18n";
import { PORTAL_DASHBOARD_URL } from "@/lib/max-subscription";
import { useInClawBoxApp } from "@/lib/use-in-clawbox-app";
import { Button, ButtonLink, Buttons, Pad, Row, Section } from "./kit";

interface ClawboxAiPitchCardProps {
  /** Put the ClawBox AI sign-in in front of the owner (the device-code handoff
   *  the connect panel below this card already performs). */
  onConnect: () => void;
  /** Open Settings → Local AI, where the on-device engines are installed. */
  onLocalAi: () => void;
}

/**
 * Settings → Providers, on a box that holds NO ClawBox AI credential.
 *
 * The owner's decision of 2026-09-15: a subscriber's box runs the cloud models
 * by default and only goes local when the owner says so, and a box WITHOUT a
 * subscription is pitched the subscription — "use ClawBox AI for the best
 * experience" — with the way to stay local offered beside it.
 *
 * Both halves, and in that order. The sentence this replaces lived on the
 * cloud-defaults card inside Settings → Local AI and said only "not
 * connected"; the per-model inventory rewrite deleted that card, so an
 * unlinked box said nothing at all — no pitch, no subscribe path, and nothing
 * pointing an owner who WANTS to stay local at the tab that sets it up. The
 * pitch belongs here rather than back in Local AI because this is the page the
 * provider decision is made on, and Local AI is the plain inventory the owner
 * asked for.
 *
 * NOT AMBER, and no warning icon anywhere on it. A box with no subscription is
 * not broken: it runs every one of these engines on its own disk, which is
 * what it was sold able to do. This card is an offer, and the local half says
 * so in as many words.
 */
export default function ClawboxAiPitchCard({ onConnect, onLocalAi }: ClawboxAiPitchCardProps) {
  const { t } = useT();
  const inApp = useInClawBoxApp();
  return (
    <Section testId="clawai-pitch-card" title={null}>
      <Pad>
        <h3 className="k-say">{t("settings.clawaiPitch.title")}</h3>
        {/* The Android app gets the sign-in only: neither the subscription's pitch nor its prices. */}
        {!inApp && <p>{t("settings.clawaiPitch.body")}</p>}
        <Buttons>
          <Button kind="main" onClick={onConnect} testId="clawai-pitch-connect">{t("settings.clawaiPitch.connect")}</Button>
          {/* The portal, in a tab of its own: the plans and the payment are the account's, not the box's. */}
          {!inApp && <ButtonLink kind="quiet" icon="open_in_new" href={PORTAL_DASHBOARD_URL} testId="clawai-pitch-plans">{t("settings.clawaiPitch.plans")}</ButtonLink>}
        </Buttons>
      </Pad>
      {/* The other route, stated plainly rather than hidden behind the offer. */}
      <Row onPress={onLocalAi} testId="clawai-pitch-local" icon="memory" label={t("settings.clawaiPitch.localTitle")} help={t("settings.clawaiPitch.localBody")} />
    </Section>
  );
}
