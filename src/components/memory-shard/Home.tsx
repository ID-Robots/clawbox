"use client";

import { useCallback, useState, type ReactNode } from "react";
import type { ClawKeepMemoryStatus } from "@/lib/clawkeep-memory";
import { useT } from "@/lib/i18n";
import { enableBlockedBy } from "@/lib/paid-plan-gate";
import MemoryShardFolders from "../MemoryShardFolders";
import { PaidPlanNotice } from "../PaidFeatureGate";
import PrimeRadiantShardSource from "../PrimeRadiantShardSource";
import { formatNextRun, timeAgo } from "../clawkeep-ui";
import { Button, Facts, Hero, Loading, Note, PageHeader, Row, State, Working, type Fact, type HeroTone } from "../kit";
import Details, { FullQuestion } from "./Details";
import Timetable from "./Timetable";
import Try from "./Try";
import { errorKeySuffix, type MemoryShardSettingsState } from "./model";
import { useIndex } from "./use-index";
import type { useSwitch } from "./use-switch";

/** What the index says of itself that only reading everything again puts right. */
const NEEDS_ALL = new Set(["index_identity_mismatched", "index_identity_missing", "index_keyword_only", "index_rebuild_required"]);

export interface Said { text: string; tone: "bad" | "info" }

/** How much it knows, a question to try it with, the folders it reads and when it reads them. */
export default function Home({ initial, askedAt, shard, turn, told, setSaid, onSettings }: {
  /** The status the window already read on the way in, when it recognised one.
   *  The page used to throw that payload away and probe again, which cost the
   *  owner a second CLI-backed read — up to 90s on a cold box — to be shown the
   *  figures the window was holding. Its own poll carries on as before. */
  initial: ClawKeepMemoryStatus | null;
  /** When it was asked for. */
  askedAt: number;
  shard: MemoryShardSettingsState | null;
  turn: ReturnType<typeof useSwitch>;
  /** What the last press came to. The window's: a save can fail while its settings are open. */
  told: ReactNode;
  setSaid: (said: Said | null) => void;
  onSettings: () => void;
}) {
  const { t, locale } = useT();
  const say = useCallback((text: string | null, tone: Said["tone"] = "bad") => setSaid(text ? { text, tone } : null), [setSaid]);
  const index = useIndex(initial, askedAt, say);
  const { status, running, busy } = index;
  const [sure, setSure] = useState(false);
  /** A folder was added or taken away: it is read, or left, at the next look. */
  const [changed, setChanged] = useState(false);
  /** The pages of the Prime Radiant wiki, which are searched too and are not among the index's files. */
  const [vault, setVault] = useState(0);
  // Whoever starts the look, this button or the clock, it reads the folders as they are now.
  const [wasRunning, setWasRunning] = useState(running);
  if (running !== wasRunning) {
    setWasRunning(running);
    if (running) setChanged(false);
  }

  const top = <PageHeader title={t("clawkeep.memory.title")} about={t("mem.about")} action={<Button kind="quiet" icon="settings" onClick={onSettings} testId="memory-shard-open-settings">{t("clawkeep.memory.settings.open")}</Button>} />;
  if (!status) {
    return (
      <>
        {top}
        {index.silent
          ? <State icon="cloud_off" alert title={t("mem.silent")} action={<Button kind="main" icon="refresh" onClick={() => void index.load()}>{t("mem.tryAgain")}</Button>} testId="memory-shard-silent">{t("mem.silentHelp")}</State>
          : <Loading label={t("clawkeep.memory.loadingIndex")} rows={4} />}
      </>
    );
  }

  // The route's sentences are English, always. Its contract — like every other
  // ClawBox route's — is a stable `code` beside them, so a screen can word the
  // fact in the owner's language; the server's English is the floor until the
  // locale pack carries the key, which is what kept German desktops reading
  // "The index does not match the configured embedding model."
  const worded = (group: string, code: string | undefined, english: string) => {
    if (!code) return english;
    const key = `clawkeep.memory.${group}.${errorKeySuffix(code)}`;
    const value = t(key);
    return value === key ? english : value;
  };
  const n = (value: number) => value.toLocaleString(locale);
  const { run, health } = status;
  // The owner's switch, as the server reports it. Only an EXPLICIT false pauses
  // the controls: a status from a server that predates the switch carries no
  // `enabled` at all, and that box is indexing — greying its buttons out over a
  // field it never sent would be the app inventing a state.
  const paused = status.enabled === false;
  // A stock box: the scan found no memory file and the index holds nothing.
  // The CLI says so in an issue that carries a path, which is why the bridge
  // drops it; this is the same fact from the counts alone.
  const nothing = status.available && health !== "unavailable" && status.files === 0 && status.pendingFiles === 0 && status.chunks === 0 && !running;
  // Only a full pass can clear a mismatched or missing identity — an
  // incremental one re-embeds what changed and leaves the rest of the index
  // built for another model. So the page has one main button, and it is the one
  // the sentence above it asks for.
  const advised = status.errorCode !== "embedder_unavailable" && (status.indexIdentity === "mismatched" || status.indexIdentity === "missing" || NEEDS_ALL.has(status.errorCode) || run.errorCode === "full_reindex_required");
  const failed = run.status === "failed";
  const waits = busy !== null || running;
  const runFailed = () => (run.errorCode && run.error ? worded("runError", run.errorCode, run.error) : run.error || t("mem.failedHelp"));

  const look = (label = t("clawkeep.memory.indexNow"), kind: "main" | "key" = "main") => <Button kind={kind} icon="refresh" busy={waits} disabled={waits || paused} onClick={() => void index.startIndex("incremental")} testId="memory-shard-index-now">{waits ? t("clawkeep.memory.indexing") : label}</Button>;
  const all = <Button kind="main" icon="restart_alt" busy={waits} disabled={waits || paused} onClick={() => setSure(true)} testId="memory-shard-full-reindex">{waits ? t("clawkeep.memory.indexing") : t("clawkeep.memory.fullReindex")}</Button>;
  const knows = status.files === 1 ? t("mem.knowsOne") : t("mem.knows", { n: n(status.files) });

  let hero: { tone: HeroTone; title: string; says?: ReactNode; actions?: ReactNode };
  if (running) {
    // Two faces, and which one is drawn is decided by the box and never guessed
    // at: when the pass can count — ClawBox's own indexer, and `openclaw memory
    // index` run on a pseudo-terminal — the bar is a real fraction; when it
    // cannot, it sends no numbers and the bar only says that work goes on.
    // Inventing one from a clock is a bar that reaches 100% and then keeps the
    // owner waiting. Files are the fraction: how many chunks a pass will write
    // is not knowable until it has read every file.
    const total = run.progress?.filesTotal ?? 0;
    const done = run.progress?.filesDone ?? 0;
    const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : null;
    hero = {
      tone: "busy", title: t("mem.running"),
      says: (
        <div className="ms-work" data-testid="memory-shard-progress">
          <Working percent={percent} label={t("clawkeep.memory.progressLabel")} />
          <p className="k-split">
            <span>{percent === null ? t("clawkeep.memory.progressWorking") : t("clawkeep.memory.progressFiles", { done: n(done), total: n(total), chunks: n(run.progress?.chunks ?? 0) })}</span>
            {/* Through Intl: the ten locales here disagree about the space before the sign. */}
            {percent !== null && <span className="ms-num" data-testid="memory-shard-progress-percent">{new Intl.NumberFormat(locale, { style: "percent" }).format(percent / 100)}</span>}
          </p>
        </div>
      ),
    };
  } else if (paused) {
    const blocked = enableBlockedBy(shard?.planGate, false);
    hero = {
      tone: "warn", title: t("mem.off"),
      says: <><p data-testid="memory-shard-paused">{t("clawkeep.memory.pausedHint")}</p><PaidPlanNotice gate={shard?.planGate} /></>,
      actions: shard && <Button kind="main" busy={turn.busy === "switch"} disabled={blocked} onClick={() => void turn.save(true)} testId="memory-shard-turn-on">{t("mem.turnOn")}</Button>,
    };
  } else if (status.error) {
    hero = {
      tone: health === "unavailable" ? "bad" : "warn", title: t("mem.needsLook"),
      says: <p data-testid="memory-shard-status-error">{worded("error", status.errorCode, status.error)}</p>,
      actions: advised ? all
        // The model that reads the words does not answer: no pass can do anything before it does.
        : status.errorCode === "embedder_unavailable" ? <Button kind="main" icon="settings" onClick={onSettings}>{t("clawkeep.memory.settings.open")}</Button>
        : status.errorCode === "status_unavailable" ? <Button kind="main" icon="refresh" onClick={() => void index.load()}>{t("mem.tryAgain")}</Button>
          : <>{look(t("mem.lookAgain"))}{status.errorCode === "provider_mismatch" && <Button onClick={onSettings}>{t("clawkeep.memory.settings.open")}</Button>}</>,
    };
  } else if (failed) {
    hero = { tone: "warn", title: t("mem.failed"), says: <p data-testid="memory-shard-run-error">{runFailed()}</p>, actions: advised ? all : look(t("mem.lookAgain")) };
  } else if (nothing) {
    hero = { tone: "none", title: t("mem.nothing"), says: <p>{t("clawkeep.memory.noFilesYet")}</p>, actions: look() };
  } else {
    hero = {
      tone: health === "healthy" ? "good" : "warn", title: knows,
      says: <p>{status.pendingFiles > 0 ? t("mem.pending", { n: n(status.pendingFiles) }) : t("mem.knowsHelp")}</p>,
      actions: look(),
    };
  }

  // The big sentence is about the switch, or about the pass that runs. What was wrong before it is still so, and stays said:
  // but not what this very pass is there to mend.
  const untold = [
    (paused || (running && !advised)) && status.error ? worded("error", status.errorCode, status.error) : null,
    (paused || status.error) && !running && failed ? runFailed() : null,
  ].filter((line) => line !== null);

  const next = index.schedule?.enabled && !paused ? formatNextRun(status.nextRunAtMs, t) : t("mem.fact.nextNone");
  const facts: Fact[] = [
    // Beside a trouble or a pass the count is not the title, so it is said here.
    ...(hero.title === knows || nothing ? [] : [{ id: "files", name: t("clawkeep.memory.files"), says: n(status.files) }]),
    { id: "last", name: t("mem.fact.last"), says: run.status === "running" ? t("clawkeep.memory.runRunning") : failed ? t("clawkeep.memory.runFailed") : run.status === "succeeded" ? <span title={new Date(run.finishedAtMs).toLocaleString(locale)}>{timeAgo(run.finishedAtMs, t)}</span> : t("clawkeep.memory.runNever"), tone: failed ? "warn" : undefined },
    { id: "next", name: t("mem.fact.next"), says: next },
    // The whole point of the local embedder: say out loud whether the
    // text being embedded left the box.
    { id: "where", name: t("mem.fact.where"), says: status.location === "local" ? t("clawkeep.memory.onDevice") : status.location === "cloud" ? t("clawkeep.memory.cloud") : status.location === "disabled" ? t("clawkeep.memory.disabled") : t("clawkeep.memory.unknown"), onPress: onSettings },
  ];

  return (
    <>
      {top}
      <Hero tone={hero.tone} title={hero.title} actions={hero.actions} testId="memory-shard-hero">{hero.says}</Hero>
      {turn.error && <Note tone="bad">{turn.error}</Note>}
      {untold.map((line) => <Note key={line} tone="warn" live={false} testId="memory-shard-untold">{line}</Note>)}
      {told}
      <Facts facts={facts} testId="memory-shard-facts" />
      {(!nothing || vault > 0) && <Try on={!paused && (status.files > 0 || vault > 0)} />}
      <MemoryShardFolders onChanged={() => { setChanged(true); void index.load(); }}
        under={<><Row icon="forum" label={t("mem.folders.own")} help={t("mem.folders.ownHelp")} /><PrimeRadiantShardSource onPages={setVault} /></>}
        note={changed && !paused && !waits && <Note icon="schedule" testId="memory-shard-folders-changed" action={<Button small onClick={() => { setChanged(false); void index.startIndex("incremental"); }}>{t("mem.folders.lookNow")}</Button>}>{t("mem.folders.changed")}</Note>} />
      <Timetable index={index} paused={paused} />
      <Details status={status} index={index} paused={paused} advised={advised && !running && !paused} />
      <FullQuestion open={sure} onClose={() => setSure(false)} onGo={() => void index.startIndex("full")} />
    </>
  );
}
