"use client";

import { useState } from "react";
import { Bar, Button, Fold, Gauge, Loading, Note, Pad, PageHeader, Row, Section, Segments, State } from "@/components/kit";
import { durationWords } from "@/lib/duration";
import { useT } from "@/lib/i18n";
import type { PageProps } from "../SettingsPage";
import { diskFigure, formatBytes, formatLoad, localeFixed } from "../figures";

type Level = "warn" | "bad" | undefined;
const level = (percent: number, warn = 75, bad = 90): Level => (percent >= bad ? "bad" : percent >= warn ? "warn" : undefined);

/** How the box is doing, first as a sentence, then as four dials, then as far down as anyone wants to look. */
export default function Health({ titleId, state, go, canGo }: PageProps) {
  const { t, figures, reads } = state;
  const { locale } = useT();
  const { stats, statsFailed } = figures;
  const [details, setDetails] = useState(false);
  const top = <PageHeader id={titleId} title={t("set.health")} about={t("set.health.about")} />;
  // Half a reading (an older box) is not one: every dial needs its figure.
  if (!stats?.cpu || !stats.memory || !Array.isArray(stats.storage)) return <>{top}{statsFailed ? <State icon="cloud_off" alert title={t("set.noAnswer")}>{t("set.noAnswerHint")}</State> : <Loading label={t(reads ? "settings.loadingStats" : "set.loading")} rows={5} />}</>;

  const disks = stats.storage.filter((one) => one.mountpoint !== "/boot/efi");
  const disk = disks.find((one) => one.mountpoint === "/") ?? disks[0];
  const heat = stats.temperature?.value ?? null;
  const { memory, cpu } = stats;
  // The one reason worth saying, the most pressing first.
  const why = memory.usedPercent >= 90 ? "memory" : (disk?.usePercent ?? 0) >= 90 ? "disk" : heat !== null && heat > 80 ? "heat" : cpu.usage >= 85 ? "cpu" : "calm";
  return (
    <>
      {top}
      {statsFailed && <Note tone="warn">{t("set.noAnswerHint")}</Note>}
      <Note tone={why === "calm" ? "good" : "warn"} live={false} title={t(`set.health.${why}`)} testId="settings-health-verdict" action={why === "calm" || why === "disk" || why === "heat" || !canGo("power") ? undefined : <Button small icon="restart_alt" onClick={() => go("power")}>{t("set.power.restart")}</Button>}>{t(`set.health.${why}About`)}</Note>

      <Section testId="settings-resources" title={t("settings.resources")}>
        <div className="set-gauges">
          <Gauge name={t("set.health.processor")} percent={cpu.usage} shown={String(cpu.usage)} unit="%" tone={level(cpu.usage, 70)} />
          <Gauge name={t("set.health.memoryName")} percent={memory.usedPercent} shown={String(memory.usedPercent)} unit="%" tone={level(memory.usedPercent, 80)} note={t("settings.freeAmount", { amount: formatBytes(memory.free, locale) })} />
          {disk && <Gauge name={t("set.health.disk1")} percent={disk.usePercent} shown={String(disk.usePercent)} unit="%" tone={level(disk.usePercent, 80)} note={t("settings.freeAmount", { amount: diskFigure(disk.avail, locale) })} />}
          {heat !== null && <Gauge name={t("set.health.heatName")} percent={heat} shown={localeFixed(heat, 0, locale)} unit="°C" tone={heat > 80 ? "bad" : heat > 60 ? "warn" : undefined} note={t(heat > 80 ? "settings.critical" : heat > 60 ? "settings.warm" : "settings.normal")} testId="settings-resource-temperature" />}
        </div>
        <Row label={t("set.health.memoryName")} value={`${formatBytes(memory.used, locale)} / ${formatBytes(memory.total, locale)}`} />
        {memory.swap.total > 0 && <Row label={t("set.health.swap")} help={t("settings.percentUsed", { percent: memory.swap.percent })} value={`${formatBytes(memory.swap.used, locale)} / ${formatBytes(memory.swap.total, locale)}`} />}
        {stats.gpu != null && <Row label={t("set.health.graphics")} value={`${stats.gpu.usage}%`} />}
        {disks.map((one) => <Row key={one.mountpoint} testId="settings-resource-storage" label={<>{t("set.health.disk1")} <span className="k-mono">{one.mountpoint}</span></>} help={`${one.usePercent}% · ${t("settings.freeAmount", { amount: diskFigure(one.avail, locale) })}`} value={`${diskFigure(one.used, locale)} / ${diskFigure(one.size, locale)}`} />)}
        <Row label={t("set.health.running")} value={durationWords(stats.overview.uptime, locale)} />
      </Section>

      {/* Each of these costs the box something to answer (a `ps`, a second look at /proc/stat), so it is asked for only while it is open. */}
      <Fold icon="list_alt" title={t("set.health.what")} open={figures.processesOpen} onToggle={figures.setProcessesOpen} testId="settings-processes" buttonTestId="settings-processes-toggle" panelId="settings-processes-panel">
        {/* The order matters as much as the list: the processor is what a slow desktop looks like, memory what a stopped update looks like. Offered only when the box sent both. */}
        {stats.processesByMemory && <Pad><Segments label={t("set.health.what")} value={figures.processOrder} onPick={figures.setProcessOrder} options={[{ id: "cpu", label: t("settings.byCpu") }, { id: "mem", label: t("settings.byMemory") }]} /></Pad>}
        {figures.processRows.length === 0 ? <Pad><p role="status" className="k-small">{t("settings.checking")}</p></Pad> : (
          <Pad>
            <table className="set-table" aria-label={t("settings.busiestProcesses")}>
              <thead><tr><th scope="col">{t("settings.busiestProcesses")}</th><th scope="col">{t("settings.cpu")} %</th><th scope="col">{t("settings.memory")} %</th><th scope="col">{t("settings.pid")}</th></tr></thead>
              <tbody>{figures.processRows.map((one) => <tr key={`${one.pid}-${one.command}`}><td className="k-mono" title={one.command}>{one.command}</td><td data-tone={level(one.cpu, 70)}>{localeFixed(one.cpu, 1, locale)}</td><td data-tone={level(one.mem, 70)}>{localeFixed(one.mem, 1, locale)}</td><td>{one.pid}</td></tr>)}</tbody>
            </table>
          </Pad>
        )}
      </Fold>
      <Fold icon="view_module" title={t("set.health.cores")} open={figures.perCoreOpen} onToggle={figures.setPerCoreOpen} testId="settings-per-core" buttonTestId="settings-per-core-toggle" panelId="settings-per-core-panel">
        <Pad>
          {/* The first answer after it is opened has nothing to compare with and comes back empty: that is said, never a row of zeros. */}
          {cpu.perCore && cpu.perCore.length > 0
            ? <div className="set-cores">{cpu.perCore.map((busy, n) => <div key={n}><span className="k-small">{n}</span><Bar percent={busy} tone={level(busy, 70)} /><span className="k-small">{busy}%</span></div>)}</div>
            : <p role="status" className="k-small">{t("settings.checking")}</p>}
          <p className="k-small">{t("settings.load")} {cpu.loadAvg.map((one) => formatLoad(one, locale)).join(" · ")}</p>
        </Pad>
      </Fold>
      <Fold icon="memory_alt" title={t("set.health.about1")} open={details} onToggle={setDetails} buttonTestId="settings-device-toggle">
        <Row label={t("settings.hostname")} value={stats.overview.hostname} />
        <Row label={t("settings.os")} value={stats.overview.os} />
        <Row label={t("settings.kernel")} value={<span className="k-mono">{stats.overview.kernel}</span>} />
        <Row label={t("settings.arch")} value={stats.overview.arch} />
        <Row label={t("settings.cpu")} value={cpu.model} help={`${cpu.cores} ${t("settings.cores")} · ${t("settings.load")} ${formatLoad(cpu.loadAvg[0], locale)}`} />
      </Fold>
    </>
  );
}
