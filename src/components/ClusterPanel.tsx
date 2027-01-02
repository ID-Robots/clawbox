"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useOffScreen } from "@/lib/mobile-back";
import { Bar, Button, Loading, Note, Pad, Row, Section, Status, Tag } from "@/components/kit";
import { useT } from "@/lib/i18n";
import { useTr } from "@/lib/i18n-floor";
import { formatBytes } from "@/lib/format-bytes";
import {
  unreachableSparks,
  type ClusterAnswer,
  type ClusterSnapshot,
  type EngineView,
  type SparkCard,
  type SparkFailure,
} from "@/lib/cluster-shared";

/**
 * Settings → System → Cluster (TASK-2670): one card per Spark of a ClawBox
 * Workstation, the engine's load, and a banner when a Spark cannot be reached.
 * The owner's only: the tab that opens this is drawn for the owner of a box that
 * has a cluster, and the route behind it answers anyone else 403.
 *
 * The System page's own figures are THIS Spark's, which misleads on a cluster:
 * its memory is the local shard of the model, and its GPU idles because the
 * engine spans every Spark. Here a figure that cannot be had is "n/a" and never
 * a zero, and a GB10's N/A GPU memory is its unified system memory, said so.
 */

const POLL_MS = 5_000;

/** A request that is still unanswered after this long is given up, so a read that never settles cannot stop the polling for good. */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * GET a JSON answer under ONE deadline of our own (an AbortController, not
 * `AbortSignal.timeout`, which not every runtime has) that covers the body as
 * well as the headers: a response whose headers came promptly and whose body
 * then stalls must not hold the caller for good. A non-OK answer is returned by
 * its status; its body is not read.
 */
async function getJson(url: string): Promise<{ ok: boolean; status: number; data: unknown }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Settles (rejects) only at the deadline, whatever the runtime does with the
  // aborted body; never left unhandled.
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new DOMException("The request took too long.", "AbortError"));
    }, REQUEST_TIMEOUT_MS);
  });
  expired.catch(() => {});
  try {
    const res = await Promise.race([fetch(url, { cache: "no-store", signal: controller.signal }), expired]);
    if (!res.ok) return { ok: false, status: res.status, data: null };
    const data: unknown = await Promise.race([res.json(), expired]);
    return { ok: true, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

/** The availability question is asked again after a failure that is not an answer, this long after, doubling. */
const AVAILABILITY_RETRY_MS = 2_000;
const AVAILABILITY_RETRY_MAX_MS = 30_000;
/** …at most this many times while System stays open. */
const AVAILABILITY_RETRIES = 8;

/**
 * Is there a cluster to show? Asked when the owner opens System; never by
 * anyone else. Only a DEFINITE answer changes it — the box says there is a
 * cluster, or says there is none or that this person may not ask — so a request
 * that merely failed does not take the tab away from an owner who is on it.
 * A failure is asked again (2 s, 4 s, … at most 30 s apart, at most
 * `AVAILABILITY_RETRIES` times) while System stays open and no definite answer
 * has come, so a route that was briefly down does not hide the tab until the
 * owner reopens System. A definite answer is asked once.
 *
 * The second value is for the panel: the snapshot route itself answered that
 * there is no cluster (`{ enabled: false }`), which is as definite as the
 * availability answer, so the tab goes until System is opened again.
 *
 * The third is whether any definite answer has come: until then `false` only
 * means that nobody has said yet.
 */
export function useClusterAvailable(active: boolean): [boolean, () => void, boolean] {
  const [available, setAvailable] = useState<boolean | null>(null);
  // Which round of asking is current: an answer, or a retry, from an older one
  // (System closed since, or the panel's own answer came first) changes nothing.
  const round = useRef(0);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (!active) return;
    round.current += 1;
    const mine = round.current;
    const current = () => round.current === mine;
    let attempt = 0;
    const ask = () => {
      getJson("/setup-api/system/cluster?availability=1")
        .then((res) => {
          if (!current()) return;
          if (res.ok) {
            const enabled = (res.data as { enabled?: unknown } | null)?.enabled;
            if (typeof enabled === "boolean") {
              setAvailable(enabled);
              return;
            }
          } else if (res.status === 401 || res.status === 403 || res.status === 404) {
            setAvailable(false);
            return;
          }
          again();
        })
        .catch(() => {
          // Not an answer: what was known stays, and the question is asked again.
          if (current()) again();
        });
    };
    const again = () => {
      if (attempt >= AVAILABILITY_RETRIES) return;
      const delay = Math.min(AVAILABILITY_RETRY_MS * 2 ** attempt, AVAILABILITY_RETRY_MAX_MS);
      attempt += 1;
      retry.current = setTimeout(ask, delay);
    };
    ask();
    return () => {
      round.current += 1;
      clearTimeout(retry.current);
    };
  }, [active]);
  // The panel's own definite answer: no question still out may bring the tab
  // back; opening System again asks afresh.
  const gone = useCallback(() => {
    round.current += 1;
    clearTimeout(retry.current);
    setAvailable(false);
  }, []);
  return [active && available === true, gone, available !== null];
}

function fixed(n: number, digits: number, locale: string): string {
  return n.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false });
}

/** A labelled figure with a bar under it; `percent` null draws the "n/a" and an empty bar. */
function Meter({ label, value, percent, warm = 90, hint, testId }: { label: string; value: string; percent: number | null; /** From here on it is worth a look. */ warm?: number; hint?: string; testId?: string }) {
  return (
    <div className="set-meter" data-testid={testId}>
      <p><span>{label}</span><span>{value}</span></p>
      <Bar percent={percent} label={label} said={value} tone={percent !== null && percent >= warm ? "warn" : undefined} />
      {hint && <p className="k-small">{hint}</p>}
    </div>
  );
}

function StatusBadge({ online, label, testId }: { online: boolean; label: string; testId?: string }) {
  return <span data-testid={testId} data-online={online ? "true" : "false"}><Status tone={online ? "good" : "bad"}>{label}</Status></span>;
}

function SparkCardView({ spark, locale }: { spark: SparkCard; locale: string }) {
  const tr = useTr();
  const na = tr("cluster.na", "n/a");
  const f = spark.figures;

  const failureText: Record<SparkFailure, string> = {
    unreachable: tr("cluster.failure.unreachable", "Cannot be reached on the cluster network."),
    timeout: tr("cluster.failure.timeout", "Did not answer in time."),
    auth: tr("cluster.failure.auth", "Refused this box's SSH key."),
    host_key: tr("cluster.failure.hostKey", "Its SSH host key is not trusted by this box."),
    failed: tr("cluster.failure.failed", "Answered, but its figures could not be read."),
  };

  const memoryLabel = f?.unifiedMemory
    ? tr("cluster.memoryUnified", "Memory (unified)")
    : tr("cluster.memory", "Memory");

  return (
    <section className="k-plate" data-testid={`cluster-spark-${spark.id}`} aria-label={spark.hostname}>
      <Pad>
      <div className="set-ends">
        <h3 className="k-row-label k-mono">{spark.hostname}</h3>
        {spark.local && <span data-testid={`cluster-spark-${spark.id}-local`}><Tag>{tr("cluster.thisBox", "This Spark")}</Tag></span>}
        <StatusBadge
          online={spark.online}
          label={spark.online ? tr("cluster.online", "Online") : tr("cluster.offline", "Offline")}
          testId={`cluster-spark-${spark.id}-status`}
        />
      </div>

      {!spark.online || !f ? (
        <p className="k-small" data-testid={`cluster-spark-${spark.id}-failure`}>
          {failureText[spark.failure ?? "failed"] ?? failureText.failed}
        </p>
      ) : (
        <div className="set-meters">
          <Meter
            label={tr("cluster.cpu", "CPU")}
            value={f.cpuPercent === null ? na : `${f.cpuPercent}%`}
            percent={f.cpuPercent}
            testId={`cluster-spark-${spark.id}-cpu`}
          />
          <Meter
            label={memoryLabel}
            value={f.memory ? `${formatBytes(f.memory.usedBytes, locale) ?? "0 B"} / ${formatBytes(f.memory.totalBytes, locale) ?? na}` : na}
            percent={f.memory ? f.memory.percent : null}
            hint={f.unifiedMemory ? tr("cluster.memoryUnifiedHint", "CPU and GPU share this Spark's memory, so this is the GPU's memory too.") : undefined}
            testId={`cluster-spark-${spark.id}-memory`}
          />
          <Meter
            label={tr("cluster.gpu", "GPU")}
            value={f.gpu.utilPercent === null ? na : `${f.gpu.utilPercent}%`}
            percent={f.gpu.utilPercent}
            testId={`cluster-spark-${spark.id}-gpu`}
          />
          {f.gpu.memoryTotalBytes !== null && f.gpu.memoryUsedBytes !== null && (
            <Meter
              label={tr("cluster.gpuMemory", "GPU memory")}
              value={`${formatBytes(f.gpu.memoryUsedBytes, locale) ?? "0 B"} / ${formatBytes(f.gpu.memoryTotalBytes, locale) ?? na}`}
              percent={(f.gpu.memoryUsedBytes / f.gpu.memoryTotalBytes) * 100}
              testId={`cluster-spark-${spark.id}-gpu-memory`}
            />
          )}
          <Meter
            label={tr("cluster.temperature", "Temperature")}
            value={f.temperatureC === null ? na : `${fixed(f.temperatureC, 1, locale)} °C`}
            percent={f.temperatureC}
            warm={80}
            testId={`cluster-spark-${spark.id}-temperature`}
          />
          <Meter
            label={tr("cluster.disk", "Disk")}
            value={f.disk ? `${formatBytes(f.disk.usedBytes, locale) ?? "0 B"} / ${formatBytes(f.disk.totalBytes, locale) ?? na}` : na}
            percent={f.disk ? f.disk.percent : null}
            testId={`cluster-spark-${spark.id}-disk`}
          />
        </div>
      )}
      </Pad>
    </section>
  );
}

function EngineRow({ label, value, testId }: { label: string; value: ReactNode; testId: string }) {
  return <Row label={label} value={value} testId={testId} />;
}

function EngineCardView({ engine, locale }: { engine: EngineView; locale: string }) {
  const tr = useTr();
  const na = tr("cluster.na", "n/a");

  const reasonText: Record<string, string> = {
    unreachable: tr("cluster.engineReason.unreachable", "The gate did not answer."),
    not_lan: tr("cluster.engineReason.notLan", "The gate is outside the local network, so it was not contacted."),
    unauthorized: tr("cluster.engineReason.unauthorized", "The gate refused the API key."),
    bad_response: tr("cluster.engineReason.badResponse", "The gate answered with something that is not an engine's reply."),
    address_refused: tr("cluster.engineReason.addressRefused", "The gate's address is not allowed."),
  };

  const count = (n: number | null | undefined) => (n === null || n === undefined ? na : String(Math.round(n)));
  const m = engine.metrics;

  return (
    <Section testId="cluster-engine" title={tr("cluster.engine", "Engine")} action={engine.configured && !engine.unread && engine.gate && (
      <StatusBadge
        online={engine.gate.online}
        label={engine.gate.online ? tr("cluster.online", "Online") : tr("cluster.offline", "Offline")}
        testId="cluster-engine-gate"
      />
    )}>
      {engine.unread === "unreadable" ? (
        <Pad><p className="k-small" data-testid="cluster-engine-unreadable">
          {tr("cluster.engineUnreadable", "This box could not read its AI engine settings, so the engine is not shown.")}
        </p></Pad>
      ) : engine.unread === "changing" ? (
        <Pad><p className="k-small" data-testid="cluster-engine-changing">
          {tr("cluster.engineChanging", "The AI settings are being changed right now, so the engine was not read. Its load shows again once that is done.")}
        </p></Pad>
      ) : engine.unread === "unbound" ? (
        <Pad><p className="k-small" data-testid="cluster-engine-unbound">
          {tr("cluster.engineUnbound", "The saved API key does not belong to the saved engine, so it was not sent. Save the engine again under Settings → AI → AI on this box → AI on another computer of yours.")}
        </p></Pad>
      ) : !engine.configured ? (
        <Pad><p className="k-small" data-testid="cluster-engine-none">
          {tr("cluster.engineNone", "No AI engine is set up. Add one under Settings → AI → AI on this box → AI on another computer of yours.")}
        </p></Pad>
      ) : (
        <>
          {engine.model && <EngineRow label={tr("cluster.engineModel", "Model")} value={engine.model} testId="cluster-engine-model" />}
          <EngineRow
            label={tr("cluster.engineGate", "Inference gate")}
            value={engine.gate?.online
              ? tr("cluster.online", "Online")
              : tr("cluster.offline", "Offline")}
            testId="cluster-engine-gate-row"
          />
          {engine.gate && !engine.gate.online && engine.gate.reason && (
            <Pad><p className="k-small" data-testid="cluster-engine-reason">
              {reasonText[engine.gate.reason] ?? reasonText.bad_response}
            </p></Pad>
          )}
          <EngineRow label={tr("cluster.engineActive", "Active requests")} value={count(m?.active)} testId="cluster-engine-active" />
          <EngineRow label={tr("cluster.engineQueued", "Queued requests")} value={count(m?.queued)} testId="cluster-engine-queued" />
          <EngineRow
            label={tr("cluster.engineTokens", "Tokens per second")}
            value={m?.tokensPerSecond === null || m?.tokensPerSecond === undefined
              ? na
              : tr("cluster.engineTokensValue", "{value} tok/s", { value: fixed(m.tokensPerSecond, 1, locale) })}
            testId="cluster-engine-tokens"
          />
          {m && !m.available && engine.gate?.online && (
            <Pad><p className="k-small" data-testid="cluster-engine-no-metrics">
              {tr("cluster.engineNoMetrics", "The engine publishes no metrics this page can read, so its load shows n/a.")}
            </p></Pad>
          )}
        </>
      )}
    </Section>
  );
}

/** The banner over the cards when a Spark did not answer. */
function UnreachableBanner({ sparks }: { sparks: SparkCard[] }) {
  const tr = useTr();
  if (sparks.length === 0) return null;
  const names = sparks.map((s) => s.hostname).join(", ");
  const text = sparks.length === 1
    ? tr("cluster.warnOne", "1 Spark is unreachable: {names}. Its figures are not shown.", { names })
    : tr("cluster.warnMany", "{count} Sparks are unreachable: {names}. Their figures are not shown.", { count: sparks.length, names });
  return (
    <Note tone="bad" testId="cluster-unreachable-banner"><p data-testid="cluster-unreachable-text">{text}</p></Note>
  );
}

export default function ClusterPanel({ onUnavailable }: {
  /**
   * The route answered that this box has no cluster after all (`{ enabled:
   * false }` — the peers were taken out, or the view turned off). Settings then
   * takes the tab away and goes back to Device, which unmounts the panel and
   * its polling. A failure is not that answer: the tab stays.
   */
  onUnavailable?: () => void;
} = {}) {
  const tr = useTr();
  const { locale } = useT();
  const [snapshot, setSnapshot] = useState<ClusterSnapshot | null>(null);
  const [failed, setFailed] = useState(false);
  const [gone, setGone] = useState(false);
  const busy = useRef(false);
  const goneRef = useRef(false);
  // A read that ends after the panel was closed (the owner went to Users) speaks
  // to nobody: it must not draw, and must not move Settings to Device.
  const mounted = useRef(false);
  const onUnavailableRef = useRef(onUnavailable);
  useEffect(() => {
    onUnavailableRef.current = onUnavailable;
  }, [onUnavailable]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const read = useCallback(async () => {
    // One read at a time: a slow cluster must not stack requests behind itself.
    // And none at all once the box has said it has no cluster.
    if (busy.current || goneRef.current) return;
    busy.current = true;
    try {
      const res = await getJson("/setup-api/system/cluster");
      if (!mounted.current) return;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = res.data as ClusterAnswer | null;
      if (data?.enabled === true) {
        setSnapshot(data);
      } else if (data?.enabled === false) {
        goneRef.current = true;
        setGone(true);
        onUnavailableRef.current?.();
      } else {
        throw new Error("not a cluster answer");
      }
      setFailed(false);
    } catch {
      if (mounted.current) setFailed(true);
    } finally {
      busy.current = false;
    }
  }, []);

  const offScreen = useOffScreen();
  useEffect(() => {
    if (offScreen) return;
    void read();
    const iv = setInterval(() => void read(), POLL_MS);
    return () => clearInterval(iv);
  }, [read, offScreen]);

  if (gone) return null;

  const down = snapshot ? unreachableSparks(snapshot.sparks) : [];

  return (
    <div className="set-stack" data-testid="cluster-panel">
      {failed && <Note tone="bad" testId="cluster-load-failed">{tr("cluster.loadFailed", "The cluster status could not be read.")}</Note>}
      {!snapshot && !failed && <div data-testid="cluster-loading"><Loading label={tr("cluster.loading", "Reading the cluster…")} /></div>}
      {snapshot && (
        <>
          <UnreachableBanner sparks={down} />
          <div>
            <div className="set-ends set-gap">
              <span className="k-small">{tr("cluster.updated", "Updated {time}", { time: new Date(snapshot.generatedAt).toLocaleTimeString(locale) })}</span>
              <Button only small kind="quiet" icon="refresh" onClick={() => void read()}>{tr("cluster.refresh", "Refresh now")}</Button>
            </div>
            <div className="set-sparks" data-testid="cluster-sparks">
              {snapshot.sparks.map((spark) => <SparkCardView key={spark.id} spark={spark} locale={locale} />)}
            </div>
          </div>
          <EngineCardView engine={snapshot.engine} locale={locale} />
        </>
      )}
    </div>
  );
}
