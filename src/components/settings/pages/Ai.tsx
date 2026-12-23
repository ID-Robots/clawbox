"use client";

import { useId } from "react";
import AgentSpendCard from "@/components/AgentSpendCard";
import AIProviderIcon from "@/components/AIProviderIcon";
import AIModelsStep from "@/components/AIModelsStep";
import AiProviderList from "@/components/AiProviderList";
import ClawboxAiPitchCard from "@/components/ClawboxAiPitchCard";
import { CloudProvidersSettings } from "@/components/CloudProvidersPanel";
import LocalAiPanel from "@/components/LocalAiPanel";
import { Fold, PageHeader, Row, Section, Status, Tabs, tabPanel } from "@/components/kit";
import { I18nProvider } from "@/lib/i18n";
import { CHAT_MODEL_STATE_EVENT, notifyProvidersChanged } from "@/lib/ui-events";
import type { PageProps } from "../SettingsPage";

/** Which AI answers, the accounts it may use, what it costs; and on the second tab the parts that run in the box. */
export default function Ai({ page, titleId, state, go, links, sessionUser, block }: PageProps) {
  const { t, tr, ai: { aiProvider, setAiProvider } } = state;
  const base = useId();
  const onBox = page === "localAi";
  const asked = links.offerRequest + links.providerRequest;
  const refused = aiProvider?.provider === "clawai" && aiProvider.clawaiTokenRejected === true;
  // Nothing is connected, or somebody asked for one: the way to connect is open.
  const connect = block === "set-ai-connect" || asked > 0 || aiProvider?.connected === false;
  return (
    <>
      <PageHeader id={titleId} title={t("set.ai")} about={t(onBox ? "set.localAi.about" : "set.ai.about")} />
      <Tabs base={base} label={t("set.ai.tabs")} value={onBox ? "localAi" : "ai"} onPick={(id) => go(id)} testId="settings-ai-tabs"
        tabs={[{ id: "ai", label: t("set.ai.online"), testId: "settings-ai-tab-online" }, { id: "localAi", label: t("set.ai.onBox"), testId: "settings-ai-tab-box" }]} />
      {onBox ? (
        <div className="k-host" {...tabPanel(base, "localAi")}><LocalAiPanel active edition={links.edition} /></div>
      ) : (
        <div className="k-host set-stack" {...tabPanel(base, "ai")}>
          {/* The offer only on a box that holds NO ClawBox AI credential (the
              owner's decision of 2026-09-15): an EXPLICIT false, since the status
              is null until the first read answers. Never on an organisation box.
              On a box whose AI is the owner's own (an external engine, local-only
              mode) the local choice leads and the cloud cards fold away or, with
              "Hide cloud AI providers" on, are not drawn (TASK-2497). */}
          {aiProvider?.connected && (
            <Section testId="settings-ai-now">
              <Row wrap label={<span style={{ fontSize: 16 }}>{aiProvider.providerLabel ?? aiProvider.provider}</span>} help={aiProvider.model ? <span className="k-mono">{aiProvider.model.split("/").pop()}</span> : undefined} mark={<AIProviderIcon provider={aiProvider.provider ?? "clawai"} size={34} />}>
                <Status tone={refused ? "bad" : "good"}>{t(refused ? "settings.providers.needsReauth" : "set.ai.answers")}</Status>
              </Row>
            </Section>
          )}
          <CloudProvidersSettings
            onOpenLocalAi={() => go("localAi")} openRequest={asked} openRequestSeen={links.requestSeen} onOpenRequestSeen={links.setRequestSeen}
            pitch={aiProvider?.clawaiConfigured === false && !sessionUser?.orgMode && <ClawboxAiPitchCard onConnect={links.offerClawai} onLocalAi={() => go("localAi")} />}
          >
            <AiProviderList showAnthropicAccounts={links.showAccounts} onAnthropicAccountsShown={links.accountsShown} />
            <div id="set-ai-connect">
              <Fold key={connect ? "asked" : "shut"} open={connect} icon="add_link" title={t("set.ai.connect")} about={t("set.ai.connectAbout")} buttonTestId="settings-ai-connect">
                <div data-testid="settings-ai-connect-panel"><I18nProvider>
                  <AIModelsStep
                    embedded
                    startExpanded={asked === 0 && aiProvider?.connected !== false}
                    providerIds={["clawai", "openai", "anthropic", "google", "openrouter", "xai"]}
                    defaultProviderId="clawai"
                    currentProviderId={aiProvider?.provider ?? null}
                    currentModel={aiProvider?.model ?? null}
                    openClawAIOfferRequest={links.offerRequest}
                    requestedProviderId={links.requestedProvider}
                    providerSelectionRequest={links.providerRequest}
                    title={tr("settings.aiConnectTitle", "Connect AI Provider")}
                    description={tr("settings.aiConnectDesc", "Choose the primary AI service your assistant should use day to day")}
                    onConfigured={() => {
                      fetch("/setup-api/ai-models/status", { cache: "no-store" }).then((r) => r.json()).then(setAiProvider).catch(() => {});
                      window.dispatchEvent(new Event(CHAT_MODEL_STATE_EVENT));
                      // And in the edition-neutral vocabulary, so that "every path that changes
                      // the providers emits `clawbox:providers-changed`" is literally true and a
                      // listener written against that one name alone is never left deaf.
                      notifyProvidersChanged();
                      window.dispatchEvent(new Event("clawbox:primary-ai-configured"));
                    }}
                  />
                </I18nProvider></div>
              </Fold>
            </div>
          </CloudProvidersSettings>
          {/* What each agent spent (TASK-3707): the owner's alone, and outside the
              cloud wrapper: local models and caps are not cloud settings. */}
          {sessionUser?.isOwner === true && (
            <div id="set-ai-spend">
              <Fold key={block === "set-ai-spend" ? "asked" : "shut"} open={block === "set-ai-spend"} icon="payments" title={t("set.ai.spend")} about={t("set.ai.spendAbout")} buttonTestId="settings-ai-spend"><AgentSpendCard /></Fold>
            </div>
          )}
        </div>
      )}
    </>
  );
}
