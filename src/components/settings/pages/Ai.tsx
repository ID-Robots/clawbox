"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import AgentSpendCard from "@/components/AgentSpendCard";
import AIProviderIcon from "@/components/AIProviderIcon";
import AIModelsStep from "@/components/AIModelsStep";
import AiProviderList from "@/components/AiProviderList";
import ClawboxAiPitchCard from "@/components/ClawboxAiPitchCard";
import { CloudProvidersSettings } from "@/components/CloudProvidersPanel";
import LocalAiPanel from "@/components/LocalAiPanel";
import { Button, Buttons, Fold, Icon, PageHeader, Row, Section, Status, Tabs, Verdict, tabPanel } from "@/components/kit";
import { CHAT_MODEL_STATE_EVENT, notifyProvidersChanged } from "@/lib/ui-events";
import { needsInternet } from "../state/use-online";
import type { PageProps } from "../SettingsPage";

const ONLINE_AI = ["clawai", "openai", "anthropic", "google", "openrouter", "xai"];

/**
 * Which AI answers, the accounts it may use, what it costs; and on the second
 * tab the parts that run in the box. Connecting one is a page of its own in the
 * same place: the list of AIs, then the one that was chosen, and nothing else.
 */
export default function Ai({ page, titleId, state, go, links, sessionUser, block, turn }: PageProps) {
  const { t, online, ai: { aiProvider } } = state;
  const base = useId();
  const onBox = page === "localAi";
  const asked = links.offerRequest + links.providerRequest;
  const refused = aiProvider?.provider === "clawai" && aiProvider.clawaiTokenRejected === true;
  const none = aiProvider?.connected === false;
  // Somebody pressed the button here, or a link from elsewhere asked for it: then connecting has the page to itself.
  const [wanted, setWanted] = useState(block === "set-ai-connect");
  const [seen, setSeen] = useState(links.requestSeen);
  // What the link asked for is done once; a later press of the button here starts from the list.
  const [fresh, setFresh] = useState(false);
  const [said, setSaid] = useState<Parameters<typeof Verdict>[0]["said"]>(null);
  // The two tabs are one page here: the other one starts as if it was opened.
  const [tab, setTab] = useState(page);
  if (tab !== page) { setTab(page); setWanted(false); setFresh(false); setSaid(null); }
  // The search asks also while the page is up.
  const [turnSeen, setTurnSeen] = useState(turn);
  if (turn !== turnSeen) { setTurnSeen(turn); if (block === "set-ai-connect") setWanted(true); }
  if (asked > seen) { setSeen(asked); setWanted(true); setFresh(true); }
  const connecting = !onBox && wanted;
  const open = useRef<HTMLButtonElement>(null);
  const [back, setBack] = useState(0);
  useEffect(() => { if (back) open.current?.focus(); }, [back]);
  const leave = useCallback(() => { setWanted(false); setFresh(false); setBack((n) => n + 1); }, []);
  const start = () => { setSaid(null); setWanted(true); };
  const choosing = useCallback((chosen: boolean) => { if (chosen) setWanted(true); }, []);
  const provider = aiProvider?.provider ?? null;
  const cutOff = online === false && needsInternet(provider);
  return (
    <>
      {connecting && <button type="button" className="k-back set-back" onClick={leave} data-testid="settings-ai-back"><Icon name="chevron_left" />{t("set.connect.back")}</button>}
      <PageHeader id={titleId} title={t(connecting ? "set.connect.title" : "set.ai")} about={t(connecting ? "set.connect.about" : onBox ? "set.localAi.about" : "set.ai.about")} />
      {!connecting && (
        <Tabs base={base} label={t("set.ai.tabs")} value={onBox ? "localAi" : "ai"} onPick={(id) => go(id)} testId="settings-ai-tabs"
          tabs={[{ id: "ai", label: t("set.ai.online"), testId: "settings-ai-tab-online" }, { id: "localAi", label: t("set.ai.onBox"), testId: "settings-ai-tab-box" }]} />
      )}
      {onBox ? (
        <div className="k-host" {...tabPanel(base, "localAi")}><LocalAiPanel active edition={links.edition} /></div>
      ) : (
        <div className="k-host set-stack" {...(connecting ? {} : tabPanel(base, "ai"))}>
          {!connecting && <Verdict said={said} />}
          {!connecting && aiProvider?.connected && (
            <Section testId="settings-ai-now">
              <Row wrap label={<span style={{ fontSize: 16 }}>{aiProvider.providerLabel ?? aiProvider.provider}</span>} help={aiProvider.model ? <span className="k-mono">{aiProvider.model.split("/").pop()}</span> : undefined} mark={<AIProviderIcon provider={provider ?? "clawai"} size={34} />}>
                <Status tone={refused || cutOff ? "bad" : "good"}>{t(refused ? "settings.providers.needsReauth" : cutOff ? "set.ai.cutOff" : "set.ai.answers")}</Status>
                {refused && <Button small kind="main" onClick={links.offerClawai}>{t("set.connect.signIn")}</Button>}
                {!refused && provider && provider !== "clawai" && ONLINE_AI.includes(provider) && <Button small kind="quiet" onClick={() => links.selectProvider(provider)}>{t("settings.providers.changeModel")}</Button>}
              </Row>
            </Section>
          )}
          {/* The offer only on a box that holds NO ClawBox AI credential (the
              owner's decision of 2026-09-15): an EXPLICIT false, since the status
              is null until the first read answers. Never on an organisation box.
              On a box whose AI is the owner's own (an external engine, local-only
              mode) the local choice leads and the cloud cards fold away or, with
              "Hide cloud AI providers" on, are not drawn (TASK-2497). */}
          <CloudProvidersSettings
            only={connecting} onOpenLocalAi={() => go("localAi")} openRequest={asked} openRequestSeen={links.requestSeen} onOpenRequestSeen={links.setRequestSeen}
            pitch={aiProvider?.clawaiConfigured === false && !sessionUser?.orgMode && <ClawboxAiPitchCard onConnect={links.offerClawai} onLocalAi={() => go("localAi")} />}
          >
            {!connecting && <AiProviderList showAnthropicAccounts={links.showAccounts} onAnthropicAccountsShown={links.accountsShown} onPlan={() => links.selectProvider("clawai")} />}
            <div id="set-ai-connect">
              {!connecting && !none && <Buttons><Button kind={refused ? "key" : "main"} icon="add" ref={open} onClick={start} testId="settings-ai-connect">{t("set.ai.connect")}</Button></Buttons>}
              {(connecting || none) && (
                <div key={back} data-testid="settings-ai-connect-panel">
                  <AIModelsStep
                    embedded
                    startExpanded
                    onChoosing={choosing}
                    providerIds={ONLINE_AI}
                    defaultProviderId="clawai"
                    currentProviderId={provider}
                    currentModel={aiProvider?.model ?? null}
                    openClawAIOfferRequest={fresh && links.lastRequest === "offer" ? links.offerRequest : 0}
                    requestedProviderId={links.requestedProvider}
                    providerSelectionRequest={fresh && links.lastRequest === "provider" ? links.providerRequest : 0}
                    onConfigured={(outcome) => {
                      setSaid(outcome);
                      leave();
                      window.dispatchEvent(new Event(CHAT_MODEL_STATE_EVENT));
                      // And in the edition-neutral vocabulary, so that "every path that changes
                      // the providers emits `clawbox:providers-changed`" is literally true and a
                      // listener written against that one name alone is never left deaf.
                      // The provider named at the top of this page is read again by it too (use-ai-status).
                      notifyProvidersChanged();
                      window.dispatchEvent(new Event("clawbox:primary-ai-configured"));
                    }}
                  />
                </div>
              )}
            </div>
          </CloudProvidersSettings>
          {/* What each agent spent (TASK-3707): the owner's alone, and outside the
              cloud wrapper: local models and caps are not cloud settings. */}
          {!connecting && sessionUser?.isOwner === true && (
            <div id="set-ai-spend">
              <Fold key={block === "set-ai-spend" ? turn : "shut"} open={block === "set-ai-spend"} icon="payments" title={t("set.ai.spend")} about={t("set.ai.spendAbout")} buttonTestId="settings-ai-spend"><AgentSpendCard /></Fold>
            </div>
          )}
        </div>
      )}
    </>
  );
}
