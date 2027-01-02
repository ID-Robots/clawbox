"use client";

import { useState, type ReactNode } from "react";
import { Bar, Button, Buttons, Fold, Loading, Note, Pad, PageHeader, Row, Section, Segments, State } from "@/components/kit";
import { durationWords } from "@/lib/duration";
import { useT } from "@/lib/i18n";
import FixButton from "../FixButton";
import { SessionTime } from "../LoginScreen";
import type { PageProps } from "../SettingsPage";
import { barColor, diskFigure, formatBytes, formatLoad, localeFixed, temperatureColor } from "../figures";

type Level = "warn" | "bad" | undefined;
const level = (percent: number, warn = 75, bad = 90): Level => (percent >= bad ? "bad" : percent >= warn ? "warn" : undefined);

/** One figure and its bar: the name, the figure at the right, and what it says in small underneath. */
function Meter({ name, percent, shown, color, note, aside, testId }: { name: ReactNode; percent: number; shown: string; color: string; note?: ReactNode; aside?: string; testId?: string }) {
  return (
    <div className="set-figure" data-testid={testId}>
      <div><span>{name}</span><span>{shown}</span></div>
      <Bar percent={percent} color={color} />
      {(note || aside) && <div className="k-small"><span>{aside}</span><span>{note}</span></div>}
    </div>
  );
}

/** How the box is doing, first as a sentence, then as bars, then as far down as anyone wants to look. */
export default function Health({ titleId, state, go, canGo, sessionUser }: PageProps) {
  const { t, figures, reads } = state;
  const { locale } = useT();
  const { stats, statsFailed } = figures;
  const [details, setDetails] = useState(false);
  const top = <PageHeader id={titleId} title={t("set.health")} about={t("set.health.about")} />;
  // Half a reading (an older box) is not one: every bar needs its figure.
  if (!stats?.cpu || !stats.memory || !Array.isArray(stats.storage)) return <>{top}{statsFailed ? <State icon="cloud_off" alert title={t("set.noAnswer")}>{t("set.noAnswerHint")}</State> : <Loading label={t(reads ? "settings.loadingStats" : "set.loading")} rows={5} />}<SessionTime who={sessionUser} /></>;

  const disks = stats.storage.filter((one) => one.mountpoint !== "/boot/efi");
  const disk = disks.find((one) => one.mountpoint === "/") ?? disks[0];
  const heat = stats.temperature?.value ?? null;
  const { memory, cpu } = stats;
  const free = (percent: number, amount: string) => `${percent}% · ${t("settings.freeAmount", { amount })}`;
  // The one reason worth saying, the most pressing first.
  const why = memory.usedPercent >= 90 ? "memory" : (disk?.usePercent ?? 0) >= 90 ? "disk" : heat !== null && heat > 80 ? "heat" : cpu.usage >= 85 ? "cpu" : disk ? "calm" : "noDisk";
  return (
    <>
      {top}
      {statsFailed && <Note tone="warn">{t("set.noAnswerHint")}</Note>}
      {why !== "noDisk" && <Note tone={why === "calm" ? "good" : "warn"} live={false} title={t(`set.health.${why}`)} testId="settings-health-verdict" action={why === "calm" ? undefined : <Buttons><FixButton warning={why} state={state} small />{why !== "disk" && why !== "heat" && canGo("power") && <Button small icon="restart_alt" onClick={() => go("power")}>{t("set.power.restart")}</Button>}</Buttons>}>{t(`set.health.${why}About`)}</Note>}

      <Section testId="settings-resources" title={t("settings.resources")}>
        <Meter name={t("set.health.processor")} percent={cpu.usage} shown={`${cpu.usage}%`} color={barColor(cpu.usage)} note={<>{cpu.cores} {t("settings.cores")} · {t("settings.load")} {cpu.loadAvg.map((one) => formatLoad(one, locale)).join(" · ")}</>} aside={cpu.model} />
        <Meter name={t("set.health.memoryName")} percent={memory.usedPercent} shown={`${formatBytes(memory.used, locale)} / ${formatBytes(memory.total, locale)}`} color={barColor(memory.usedPercent)} note={free(memory.usedPercent, formatBytes(memory.free, locale))} />
        {memory.swap.total > 0 && <Meter name={t("set.health.swap")} percent={memory.swap.percent} shown={`${formatBytes(memory.swap.used, locale)} / ${formatBytes(memory.swap.total, locale)}`} color="#a855f7" note={t("settings.percentUsed", { percent: memory.swap.percent })} />}
        {stats.gpu != null && <Meter name={t("set.health.graphics")} percent={stats.gpu.usage} shown={`${stats.gpu.usage}%`} color={barColor(stats.gpu.usage)} />}
        {heat !== null && <Meter testId="settings-resource-temperature" name={t("set.health.heatName")} percent={heat} shown={`${localeFixed(heat, 1, locale)}°C`} color={temperatureColor(heat)} note={t(heat > 80 ? "settings.critical" : heat > 60 ? "settings.warm" : "settings.normal")} />}
        {disks.map((one) => <Meter key={one.mountpoint} testId="settings-resource-storage" name={<>{t("set.health.disk1")} <span className="k-mono">{one.mountpoint}</span></>} percent={one.usePercent} shown={`${diskFigure(one.used, locale)} / ${diskFigure(one.size, locale)}`} color={barColor(one.usePercent)} note={free(one.usePercent, diskFigure(one.avail, locale))} />)}
        {!disk && <Row testId="settings-resource-no-disk" label={t("set.health.noDisk")} />}
        <Row label={t("set.health.running")} value={durationWords(stats.overview.uptime, locale)} />
      </Section>

      <SessionTime who={sessionUser} />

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
            ? <div className="set-cores">{cpu.perCore.map((busy, n) => <div key={n}><span className="k-small">{n}</span><Bar percent={busy} color={barColor(busy)} /><span className="k-small">{busy}%</span></div>)}</div>
            : <p role="status" className="k-small">{t("settings.checking")}</p>}
        </Pad>
      </Fold>
      <Fold icon="memory_alt" title={t("set.health.about1")} open={details} onToggle={setDetails} buttonTestId="settings-device-toggle">
        <Row label={t("settings.hostname")} value={stats.overview.hostname} />
        <Row label={t("settings.os")} value={stats.overview.os} />
        <Row label={t("settings.kernel")} value={<span className="k-mono">{stats.overview.kernel}</span>} />
        <Row label={t("settings.arch")} value={stats.overview.arch} />
      </Fold>
    </>
  );
}
