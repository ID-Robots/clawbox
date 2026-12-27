"use client";

import { useContext, type ReactNode } from "react";
import ProviderRadioRow from "./ProviderRadioRow";
import { Tag, useInKit } from "./kit";
import { CloudRecommendContext } from "./cloud-recommend-context";
import { useT } from "@/lib/i18n";
import { CLAWBOX_AI_DESCRIPTION, CLAWBOX_AI_DESCRIPTION_KEY } from "@/lib/clawbox-ai-tiers";

// The ClawBox AI radio row, shared by the OpenClaw wizard (AIModelsStep) and the
// Hermes provider panel (HermesProviderConfig).
//
// It is now the generic row (ProviderRadioRow) with ClawBox AI's own name,
// description and "Recommended" pill poured into it, rather than a second copy
// of the row markup. It used to be the OpenClaw row moved verbatim — which was
// right at the time and went stale the moment the OpenClaw row was moved onto
// the design tokens without it, leaving the one row shared by both editions as
// the only one still painted in hand-typed greys.

interface ClawboxAiProviderRowProps {
  /** Radio group name — "ai-provider" (OpenClaw) or "hermes-ai-provider". */
  radioName: string;
  selected: boolean;
  onSelect: () => void;
  /** Extra badge rendered after "Recommended". Hermes passes an "Active" pill;
   *  OpenClaw passes nothing, so React emits nothing and the DOM matches. */
  trailingBadge?: ReactNode;
  /** Connection state, rendered hard right. Both editions' AI Providers
   *  sections pass one; the wizard does not. */
  statusSlot?: ReactNode;
  /** True when this is the box's DEFAULT provider — see ProviderRadioRow for
   *  why that outranks the selection wash. */
  isDefault?: boolean;
}

export default function ClawboxAiProviderRow({
  radioName,
  selected,
  onSelect,
  trailingBadge,
  statusSlot,
  isDefault = false,
}: ClawboxAiProviderRowProps) {
  const { t } = useT();
  // Not on a box whose AI is the owner's own (src/components/cloud-recommend-context.ts).
  const recommend = useContext(CloudRecommendContext);
  const kit = useInKit();
  // The catalogue's line, with the English constant as the floor for the
  // moment before the pack has loaded (the same floor the desktop's other
  // pre-load strings keep): `t` answers the key itself until then.
  const descriptionHit = t(CLAWBOX_AI_DESCRIPTION_KEY);
  const description = descriptionHit === CLAWBOX_AI_DESCRIPTION_KEY ? CLAWBOX_AI_DESCRIPTION : descriptionHit;
  return (
    <ProviderRadioRow
      radioName={radioName}
      value="clawai"
      selected={selected}
      onSelect={onSelect}
      isDefault={isDefault}
      name="ClawBox AI"
      // The catalogue, not the English constant: every locale carries this
      // line, and the German desktop showed the English one for months
      // (locale sweep DE-1, 2026-09-07).
      description={description}
      statusSlot={statusSlot}
      badges={
        <>
          {recommend && kit && <Tag>{t("recommended")}</Tag>}
          {recommend && !kit && (
            <span className="px-1.5 py-0.5 text-[length:var(--t-1)] font-bold uppercase tracking-[0.06em] rounded-[var(--r-1)] bg-[var(--coral-tint)] text-[var(--coral-bright)] leading-none">
              {t("recommended")}
            </span>
          )}
          {!kit && trailingBadge}
        </>
      }
    />
  );
}
