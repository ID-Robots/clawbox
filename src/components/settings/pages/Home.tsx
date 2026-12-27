"use client";

import { Button, PageHeader, Row, Section, Status, type Tone } from "@/components/kit";
import { durationWords } from "@/lib/duration";
import { useT } from "@/lib/i18n";
import { needsInternet } from "../state/use-online";
import FixButton, { type Warning } from "../FixButton";
import type { PageProps } from "../SettingsPage";
import { CHANNEL_IDS, PAGE_NAME, type PageId } from "../map";

type Need = { id: string; tone: "warn" | "bad"; title: string; help: string } & ({ does: string; page: PageId; at?: string; fix?: undefined } | { fix: Warning });

/** How the box is, what waits for the owner, and the way to what people look for most. */
export default function Home({ titleId, state, go, canGo, versions }: PageProps) {
  const { t, reads, online, ai: { aiProvider, aiSilent, loadAi }, network, figures: { stats, statsFailed }, email: { emailStatus }, channelState } = state;
  const disk = stats?.storage?.find((one) => one.mountpoint === "/")?.usePercent ?? 0;
  const memory = stats?.memory?.usedPercent ?? 0;
  const heat = stats?.temperature?.value ?? 0;
  const connected = CHANNEL_IDS.filter((id) => ["connected", "silent"].includes(channelState(id)));
  const silent = connected.filter((id) => channelState(id) === "silent");
  const { locale } = useT();
  // An online AI is no answer without the internet; one in the box is.
  const cutOff = online === false && aiProvider?.connected === true && needsInternet(aiProvider.provider);
  const refused = aiProvider?.provider === "clawai" && aiProvider.clawaiTokenRejected === true;

  const needs: Need[] = [];
  if (online === false) needs.push({ id: "offline", tone: "bad", title: t("set.home.need.offline"), help: t("set.home.need.offlineHelp"), does: t("set.home.need.offlineDo"), page: "wifi", at: "set-wifi-join" });
  if (refused) needs.push({ id: "signIn", tone: "bad", title: t("set.home.need.signIn"), help: t("set.home.need.signInHelp"), does: t("set.home.need.signInDo"), page: "ai", at: "set-ai-connect" });
  if (aiProvider && !aiProvider.connected) needs.push({ id: "noAi", tone: "bad", title: t("set.home.need.noAi"), help: t("set.home.need.noAiHelp"), does: t("set.home.need.noAiDo"), page: "ai", at: "set-ai-connect" });
  if (emailStatus?.configured && emailStatus.pendingCount > 0) needs.push({ id: "mails", tone: "warn", title: t("set.home.need.mails", { n: emailStatus.pendingCount }), help: t("set.home.need.mailsHelp"), does: t("set.home.need.mailsDo"), page: "email" });
  for (const id of silent) needs.push({ id, tone: "warn", title: t("set.home.need.silent", { app: t(PAGE_NAME[id]) }), help: t("set.home.need.silentHelp"), does: t("set.home.need.silentDo"), page: id });
  if (disk >= 90) needs.push({ id: "disk", tone: "bad", title: t("set.home.need.disk", { n: disk }), help: t("set.home.need.diskHelp"), fix: "disk" });
  if (memory >= 90) needs.push({ id: "memory", tone: "warn", title: t("set.home.need.memory", { n: memory }), help: t("set.home.need.memoryHelp"), fix: "memory" });
  if (heat > 80) needs.push({ id: "heat", tone: "bad", title: t("set.home.need.heat", { n: Math.round(heat) }), help: t("set.home.need.heatHelp"), fix: "heat" });
  if (versions.ready) needs.push({ id: "update", tone: "warn", title: t("set.home.need.update", { v: versions.ready }), help: t("set.home.need.updateHelp"), does: t("set.home.need.updateDo"), page: "update" });

  // Nothing is called well before the box itself has said something.
  const looking = !reads || (!stats && !statsFailed) || (aiProvider === null && !aiSilent);
  const silence = statsFailed || aiSilent;
  const tone: Tone = online === false ? "bad" : needs.length ? "warn" : looking ? "busy" : silence ? "warn" : "good";
  const headline = online === false ? t("set.home.offline") : needs.length === 1 ? t("set.home.one") : needs.length ? t("set.home.many", { n: needs.length }) : looking ? t("set.home.busy") : silence ? t("set.noAnswer") : t("set.home.good");
  const about = online === false ? t("set.home.offlineAbout") : needs.length ? t("set.home.needsAbout") : looking ? undefined : silence ? t("set.noAnswerHint") : stats ? t("set.home.uptime", { time: durationWords(stats.overview.uptime, locale) }) : t("set.home.goodAbout");

  const network1 = network.connectedSSID ?? (network.ethernet.connected ? t("set.home.wired") : null);
  const strained = disk >= 90 || memory >= 90 || heat > 80;
  const facts: { id: string; name: string; says: string; tone?: Tone; page: PageId }[] = [
    { id: "ai", name: t("set.home.ai"), page: "ai", says: aiProvider === null ? t(aiSilent ? "set.home.noAnswer" : "set.home.checking") : cutOff ? t("set.home.aiCutOff", { name: aiProvider.providerLabel ?? aiProvider.model ?? "" }) : aiProvider.connected ? aiProvider.providerLabel ?? aiProvider.model ?? "" : t("set.home.noneYet"), tone: aiProvider === null ? undefined : aiProvider.connected && !refused && !cutOff ? "good" : "bad" },
    { id: "internet", name: t("set.home.internet"), page: "wifi", says: online === false ? t("set.home.offlineShort") : network1 ?? (network.networkKnown ? t("set.home.offlineShort") : t("set.home.checking")), tone: online === false ? "bad" : network1 ? "good" : undefined },
    { id: "chats", name: t("set.home.chats"), page: "channels", says: connected.length ? connected.map((id) => t(PAGE_NAME[id])).join(", ") : CHANNEL_IDS.some((id) => channelState(id) === "unknown") ? t("set.home.checking") : CHANNEL_IDS.some((id) => channelState(id) === "unreachable") ? t("set.home.noAnswer") : t("set.home.noneYet"), tone: silent.length ? "warn" : connected.length ? "good" : undefined },
    { id: "health", name: t("set.home.health"), page: "system", says: stats ? (disk >= 90 || memory >= 90 ? t("set.home.full") : strained || (stats.cpu?.usage ?? 0) >= 85 ? t("set.home.strained") : t("set.home.calm")) : statsFailed ? t("set.home.noAnswer") : t("set.home.checking"), tone: stats ? (strained ? "warn" : "good") : undefined },
    { id: "version", name: t("set.home.version"), page: canGo("update") ? "update" : "about", says: versions.ready ? t("set.home.newer", { v: versions.ready }) : versions.upToDate ? t("set.home.upToDate") : versions.current ?? t("set.home.checking"), tone: versions.ready ? "warn" : versions.upToDate ? "good" : undefined },
    { id: "address", name: t("set.home.address"), page: "wifi", says: network.localUrl || t("set.home.checking") },
  ];
  const often: { id: string; label: string; icon: string; page: PageId; at?: string }[] = [
    { id: "language", label: t("set.home.do.language"), icon: "translate", page: "appearance", at: "set-language" },
    { id: "person", label: t("set.home.do.person"), icon: "person_add", page: "people", at: "set-people-add" },
    { id: "password", label: t("set.home.do.password"), icon: "key", page: "password" },
    { id: "phone", label: t("set.home.do.phone"), icon: "smartphone", page: "remote" },
    { id: "restart", label: t("set.home.do.restart"), icon: "restart_alt", page: "power" },
  ];

  return (
    <>
      <div className="set-hero" role="status" data-testid="settings-home-verdict" data-tone={tone}>
        {/* The figures are asked for again by themselves; which AI answers is not. */}
        <PageHeader id={titleId} title={headline} tone={tone} about={about} action={aiSilent && <Button icon="refresh" onClick={loadAi}>{t("set.tryAgain")}</Button>} />
      </div>
      {needs.length > 0 && (
        <Section title={t("set.home.needs")} testId="settings-home-needs">
          {needs.map((need, i) => (
            <Row key={need.id} label={<Status tone={need.tone}><span style={{ color: "var(--k-ink)", fontSize: 14 }}>{need.title}</span></Status>} help={<span style={{ paddingInlineStart: 16, display: "block" }}>{need.help}</span>} wrap testId={`settings-need-${need.id}`}>
              {need.fix ? <FixButton warning={need.fix} state={state} kind={i === 0 ? "main" : "key"} /> : <Button kind={i === 0 ? "main" : "key"} onClick={() => go(need.page, need.at)}>{need.does}</Button>}
            </Row>
          ))}
        </Section>
      )}
      <Section title={t("set.home.glance")}>
        <ul className="set-facts">
          {facts.map((fact) => (
            <li key={fact.id}>
              <button type="button" onClick={() => go(fact.page)} data-testid={`settings-fact-${fact.id}`}>
                <span className="k-small">{fact.name}</span>
                {fact.tone ? <Status tone={fact.tone}><span className="set-fact-says">{fact.says}</span></Status> : <span className="set-fact-says" style={{ color: "var(--k-ink-2)" }}>{fact.says}</span>}
              </button>
            </li>
          ))}
        </ul>
      </Section>
      <Section title={t("set.home.often")} bare>
        <div className="k-btns">{often.filter((one) => canGo(one.page)).map((one) => <Button key={one.id} icon={one.icon} onClick={() => go(one.page, one.at)} testId={`settings-do-${one.id}`}>{one.label}</Button>)}</div>
      </Section>
    </>
  );
}
