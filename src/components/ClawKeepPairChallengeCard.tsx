"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button, ButtonLink, Buttons, Pad, Section, Status, Steps } from "@/components/kit";
import { copyToClipboard } from "@/lib/clipboard";
import { useT } from "@/lib/i18n";
import "./clawkeep/clawkeep.css";

/** What POST /setup-api/clawkeep/pair/start answers: the device code to type. */
export interface PairStartResponse {
  user_code: string;
  verification_url: string;
  interval: number;
  code_length: number;
}

/**
 * The device-code card: the way to the portal, the code (copied as it arrives),
 * and what the box is waiting for. One for the app and its wizard, so the two
 * cannot drift.
 */
export function PairChallengeCard({ challenge, phase, onCancel, onGetNewCode, busy }: {
  challenge: PairStartResponse;
  phase: "" | "pending" | "configuring";
  onCancel: () => void;
  onGetNewCode: () => void;
  busy: boolean;
}) {
  const { t } = useT();
  const code = challenge.user_code;
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  const flash = useCallback(() => {
    setCopied(true);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  }, []);

  // A fresh code is copied as it lands, so it can be pasted straight into the
  // portal. Only when the code itself changes, so a redraw does not keep
  // stamping over the clipboard.
  useEffect(() => {
    if (!code) return;
    let cancelled = false;
    void copyToClipboard(code).then((ok) => { if (!cancelled && ok) flash(); });
    return () => {
      cancelled = true;
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, [code, flash]);
  const onCopy = async () => { if (await copyToClipboard(code)) flash(); };

  return (
    <Section title={t("clawkeep.setup.pairTitle")} about={t("clawkeep.pair.intro")} testId="clawkeep-pair-code">
      <Pad>
        <Steps>
          <li>
            <div className="k-form">
              <p>{t("ck.pair.open")}</p>
              <ButtonLink kind="main" icon="open_in_new" href={challenge.verification_url}>{t("ai.openAuthPage")}</ButtonLink>
            </div>
          </li>
          <li>
            <div className="k-form">
              <p>{t("clawkeep.pair.thenEnterCode")}</p>
              <div className="ck-code">
                <span aria-label={`${t("clawkeep.pair.codeAriaLabel")}: ${code}`}>{code}</span>
                <Button small icon={copied ? "check" : "content_copy"} aria-label={copied ? t("clawkeep.pair.codeCopied") : t("clawkeep.pair.copyCode")} onClick={() => void onCopy()}>{copied ? t("clawkeep.pair.copied") : t("clawkeep.pair.copy")}</Button>
              </div>
              <p className="k-small">{t("clawkeep.pair.codeExpires")}</p>
            </div>
          </li>
        </Steps>
      </Pad>
      <Pad>
        <div className="k-split">
          {phase ? <Status tone="busy" live>{phase === "configuring" ? t("clawkeep.pair.savingToken") : t("clawkeep.pair.waitingAuthorization")}</Status> : <span />}
          <Buttons>
            <Button kind="quiet" small busy={busy} onClick={onGetNewCode}>{t("clawkeep.pair.getNewCode")}</Button>
            <Button kind="quiet" small onClick={onCancel}>{t("clawkeep.cancel")}</Button>
          </Buttons>
        </div>
      </Pad>
    </Section>
  );
}
