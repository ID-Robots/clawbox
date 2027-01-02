"use client";

/**
 * Settings → Monitors (monitor mode, src/lib/monitors.ts).
 *
 * The row of monitors the desktop is spread over, drawn to scale and in order:
 * drag one left or right (or select it and use the arrows) to say where it
 * stands, pick the main monitor (the shelf, the chat and the icons live there),
 * and set each one's resolution, refresh rate, scale, rotation and variable
 * refresh — or turn it off, or show the same picture on every monitor. Apply
 * puts the layout on screen ON TRIAL: unless Keep is pressed it reverts on its
 * own, so a resolution a monitor cannot show never strands the owner. Identify
 * shows each monitor's number on the monitor itself.
 *
 * Brightness is the one setting outside the layout: where a monitor answers
 * DDC/CI it gets a slider that acts at once (src/lib/monitor-brightness.ts),
 * and where it does not there is simply no slider.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useOffScreen } from "@/lib/mobile-back";
import { Button, Buttons, Icon, Loading, Note, Row, Section, Select, Slider, State, Switch, Tag } from "./kit";
import { useT } from "@/lib/i18n";
import { MONITORS_CHANGED_EVENT, identifyMonitors, type MonitorStatusLike } from "@/lib/desktop-screens";
import { useDeskScreens } from "@/lib/use-desk-screens";
import { MONITOR_SCALES, logicalSize, type MonitorMode, type MonitorSetting, type MonitorTransform } from "@/lib/monitors-layout";
import type { MonitorStatus, MonitorView } from "@/lib/monitors";

type Draft = { order: string[]; main: string | null; monitors: Record<string, MonitorSetting>; mirror: boolean };
type Brightness = Record<string, { value: number; max: number }>;

/** How often an idle panel looks again, so a monitor plugged in shows up. */
const STATUS_POLL_MS = 5_000;
/** The slowest a dragged brightness slider writes. */
const BRIGHTNESS_THROTTLE_MS = 200;
/** Past a trial's deadline, how often the panel asks whether the box has put the old layout back yet. */
const TRIAL_RECHECK_MS = 1_000;
/**
 * How far this browser's clock may be from the box's before the countdown
 * corrects for it. The box's clock arrives in a response's `Date` header,
 * which is cut to the second, so anything closer than this is noise.
 */
const CLOCK_SKEW_TOLERANCE_MS = 2_000;

/** The four the panel offers. */
const ROTATIONS: MonitorTransform[] = ["normal", "90", "180", "270"];
/**
 * Every transform's name — the mirrored four too, which the panel never offers
 * but the compositor can report (a hand-edited saved layout, a wlr-randr run
 * from a terminal), and which must then be named, not printed as a token.
 */
const ROTATION_KEYS: Record<MonitorTransform, string> = {
  normal: "settings.monitors.rotationNormal",
  "90": "settings.monitors.rotation90",
  "180": "settings.monitors.rotation180",
  "270": "settings.monitors.rotation270",
  flipped: "settings.monitors.rotationMirrored",
  "flipped-90": "settings.monitors.rotation90Mirrored",
  "flipped-180": "settings.monitors.rotation180Mirrored",
  "flipped-270": "settings.monitors.rotation270Mirrored",
};

/**
 * The route's refusal codes, each to the sentence that words it. A fixed table
 * rather than `error.${code}`: the codes are snake_case and the catalogue's
 * keys are camelCase, and a code nobody worded here falls back to the generic
 * sentence instead of to a raw key.
 */
const ERROR_KEYS = new Map<string, string>([
  ["none_enabled", "settings.monitors.error.noneEnabled"],
  ["main_disabled", "settings.monitors.error.mainDisabled"],
  ["unknown_mode", "settings.monitors.error.unknownMode"],
  ["unknown_monitor", "settings.monitors.error.unknownMonitor"],
  ["unavailable", "settings.monitors.error.unavailable"],
  ["apply_failed", "settings.monitors.error.applyFailed"],
  ["apply_uncertain", "settings.monitors.error.applyUncertain"],
  ["save_failed", "settings.monitors.error.saveFailed"],
  ["revert_failed", "settings.monitors.error.revertFailed"],
  ["nothing_pending", "settings.monitors.error.nothingPending"],
  // The brightness route's.
  ["write_failed", "settings.monitors.error.writeFailed"],
  ["unsupported", "settings.monitors.error.unsupported"],
  ["invalid_value", "settings.monitors.error.invalidValue"],
]);

function settingOf(m: MonitorView): MonitorSetting {
  const mode = m.current ?? m.modes.find((x) => x.preferred) ?? m.modes[0];
  const s: MonitorSetting = {
    enabled: m.enabled,
    width: mode?.width ?? 0,
    height: mode?.height ?? 0,
    refresh: mode?.refresh ?? 0,
    scale: m.scale,
    transform: m.transform,
  };
  if (m.adaptiveSync !== null && m.adaptiveSync !== undefined) s.adaptiveSync = m.adaptiveSync;
  return s;
}

function draftOf(status: MonitorStatus): Draft {
  const monitors: Record<string, MonitorSetting> = {};
  for (const m of status.monitors) monitors[m.id] = settingOf(m);
  return { order: [...status.order], main: status.main, monitors, mirror: status.mirror === true };
}

const sameDraft = (a: Draft | null, b: Draft | null) => JSON.stringify(a) === JSON.stringify(b);
const sizeKey = (m: { width: number; height: number }) => `${m.width}x${m.height}`;

/** One entry per resolution, the preferred mode standing for its size. */
function sizesOf(m: MonitorView): MonitorMode[] {
  const seen = new Map<string, MonitorMode>();
  for (const mode of m.modes) {
    const k = sizeKey(mode);
    const had = seen.get(k);
    if (!had || mode.preferred) seen.set(k, mode);
  }
  return [...seen.values()];
}

/** The mode of `m` at `size` whose refresh is closest to `refresh` (its preferred one first). */
function modeAt(m: MonitorView, size: { width: number; height: number }, refresh: number): MonitorMode | null {
  const rates = m.modes.filter((x) => x.width === size.width && x.height === size.height);
  if (rates.length === 0) return null;
  const near = rates
    .filter((x) => Math.abs(x.refresh - refresh) < 0.5)
    .sort((a, b) => Math.abs(a.refresh - refresh) - Math.abs(b.refresh - refresh));
  return near[0] ?? rates.find((x) => x.preferred) ?? rates[0];
}

/**
 * The scale that makes a monitor's text about the size it is on a 24" 1080p
 * screen, from its physical size; null when the monitor does not say.
 */
export function recommendedScale(m: Pick<MonitorView, "physicalSize">, width: number): number | null {
  const mm = m.physicalSize?.width ?? 0;
  if (mm < 100 || width <= 0) return null;
  const dpi = width / (mm / 25.4);
  const want = dpi / 110;
  return MONITOR_SCALES.reduce((best, s) => (Math.abs(s - want) < Math.abs(best - want) ? s : best), MONITOR_SCALES[0]);
}

/** A refusal code from the route, as the owner's words. */
function errorText(t: (k: string) => string, code: string | undefined): string {
  return t((code && ERROR_KEYS.get(code)) || "settings.monitors.error.generic");
}

/**
 * The box's clock minus this browser's, read off a response's `Date` header;
 * 0 when the header is missing or the two agree within the header's own grain.
 * A trial's deadline is the box's time, and a laptop on the LAN whose clock
 * runs half a minute ahead would otherwise count it down to zero at once.
 */
function clockSkew(res: Response): number {
  const header = res.headers?.get?.("date");
  const box = header ? Date.parse(header) : NaN;
  if (!Number.isFinite(box)) return 0;
  // Cut to the second: the box's clock was somewhere in the 1000 ms after it.
  const skew = box + 500 - Date.now();
  return Math.abs(skew) > CLOCK_SKEW_TOLERANCE_MS ? skew : 0;
}

/** A GET answer the panel can draw; anything else (a refusal's `{ error }`, an HTML page) is a failed read. */
function isStatus(body: unknown): body is MonitorStatus {
  const b = body as Partial<MonitorStatus> | null;
  return !!b && typeof b === "object" && typeof b.available === "boolean" && Array.isArray(b.monitors) && Array.isArray(b.order);
}

export default function MonitorsPanel() {
  const { t, locale } = useT();
  const [status, setStatus] = useState<MonitorStatus | null>(null);
  const [loading, setLoading] = useState(true);
  /** The last read failed (network, a refusal, a page that is not JSON) — said only while there is nothing to draw. */
  const [loadFailed, setLoadFailed] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [baseline, setBaseline] = useState<Draft | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** The trial's deadline on THIS browser's clock; null while no layout is on trial. */
  const [trialEnd, setTrialEnd] = useState<number | null>(null);
  const [brightness, setBrightness] = useState<Brightness>({});
  /** See `clockSkew`. */
  const skew = useRef(0);
  /** The layout on trial as the box shows it — what the end of the trial is compared with. */
  const trial = useRef<Draft | null>(null);
  /** Set by an Apply that put a layout on trial: Keep takes the focus once the panel is not busy. */
  const focusKeep = useRef(false);
  // Identify can only reach the monitors from the window spread over them.
  const deskScreens = useDeskScreens();

  const label = useCallback((m: MonitorView | undefined) => (m ? (m.builtIn ? t("settings.monitors.builtIn") : m.label) : ""), [t]);
  const fmt = useMemo(() => ({
    rate: new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }),
    percent: new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }),
  }), [locale]);

  /**
   * The box's answer becomes what the panel shows: the status, and a draft and
   * baseline made from it (an unsaved draft is replaced — the callers that
   * adopt over one mean to). Every piece is kept as the SAME object when its
   * contents are what the panel already holds, so the idle panel's look every
   * 5 s, which almost always brings back the same monitors, changes no state
   * and draws nothing: the whole panel (and the canvas's measuring effect, keyed
   * on the status) used to re-render for an identical answer. Equal contents
   * are the only thing skipped — a draft that differs from the answer is still
   * replaced, and an answer that differs in anything at all still lands.
   */
  const adopt = useCallback((next: MonitorStatus) => {
    setStatus((cur) => (cur && JSON.stringify(cur) === JSON.stringify(next) ? cur : next));
    const d = draftOf(next);
    setDraft((cur) => (sameDraft(cur, d) ? cur : d));
    setBaseline((cur) => (sameDraft(cur, d) ? cur : d));
    setSelected((cur) => (cur && next.monitors.some((m) => m.id === cur) ? cur : next.main ?? next.order[0] ?? null));
    if (next.pending) {
      // Fresh with the status, so the first frame of a countdown counts from
      // now. Only a countdown reads `now`, so only a trial's answer sets it.
      setNow(Date.now());
      trial.current = d;
      setTrialEnd(next.pending.deadline - skew.current);
      return;
    }
    if (trial.current) {
      // The trial ended — Keep or Revert here, the box's own timer, or another
      // window. What is on screen now says which, so the notice never claims a
      // revert that did not happen.
      setNotice(t(sameDraft(d, trial.current) ? "settings.monitors.kept" : "settings.monitors.reverted"));
      trial.current = null;
    }
    setTrialEnd(null);
  }, [t]);

  const load = useCallback(async (): Promise<MonitorStatus | null> => {
    try {
      const res = await fetch("/setup-api/monitors", { cache: "no-store" });
      if (!res.ok) throw new Error(`monitors: ${res.status}`);
      const body: unknown = await res.json();
      if (!isStatus(body)) throw new Error("monitors: not a status");
      skew.current = clockSkew(res);
      adopt(body);
      setLoadFailed(false);
      return body;
    } catch {
      // A panel already drawing the monitors keeps them: one missed look is
      // not worth a sentence, and the next one tries again.
      setLoadFailed(true);
      return null;
    } finally {
      setLoading(false);
    }
  }, [adopt]);

  useEffect(() => { void load(); }, [load]);

  const retry = () => {
    setLoading(true);
    void load();
  };

  // An idle panel follows the monitors: one plugged in, unplugged, or changed
  // from another screen shows up without reopening Settings. Never while the
  // owner has unsaved changes, a write is under way, or a layout is on trial.
  const dirty = !sameDraft(draft, baseline);
  const offScreen = useOffScreen();
  const idle = !offScreen && !dirty && !busy && !status?.pending && status?.available === true;
  useEffect(() => {
    if (!idle) return;
    const look = () => {
      if (document.visibilityState === "visible") void load();
    };
    const timer = setInterval(look, STATUS_POLL_MS);
    window.addEventListener(MONITORS_CHANGED_EVENT, look);
    return () => {
      clearInterval(timer);
      window.removeEventListener(MONITORS_CHANGED_EVENT, look);
    };
  }, [idle, load]);

  // Brightness, read once per set of monitors that are on (a DDC read is slow).
  const onKey = useMemo(() => (status?.monitors ?? []).filter((m) => m.enabled).map((m) => m.id).sort().join(","), [status]);
  useEffect(() => {
    if (!onKey) return;
    let alive = true;
    fetch("/setup-api/monitors/brightness", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { monitors?: Brightness } | null) => {
        if (alive && body?.monitors) setBrightness(body.monitors);
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [onKey]);

  // The countdown of a layout on trial. At zero the box puts the old one back,
  // so read it again — and keep reading until the box says the trial is over,
  // since a clock even a little ahead of the box's gets there first.
  useEffect(() => {
    if (trialEnd === null) return;
    const tick = setInterval(() => setNow(Date.now()), 250);
    const look = () => {
      void load();
      window.dispatchEvent(new Event(MONITORS_CHANGED_EVENT));
    };
    let recheck: ReturnType<typeof setInterval> | null = null;
    const done = setTimeout(() => {
      look();
      recheck = setInterval(look, TRIAL_RECHECK_MS);
    }, Math.max(0, trialEnd - Date.now()) + 600);
    return () => {
      clearInterval(tick);
      clearTimeout(done);
      if (recheck) clearInterval(recheck);
    };
  }, [trialEnd, load]);

  // Keep, where the owner is: Apply sits at the foot of a panel taller than
  // Settings' window, and the question it raises is at the top.
  const pendingRef = useRef<HTMLDivElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (busy || !focusKeep.current) return;
    focusKeep.current = false;
    // Guarded: jsdom ships an Element without it.
    pendingRef.current?.scrollIntoView?.({ block: "nearest" });
    keepRef.current?.focus({ preventScroll: true });
  }, [busy, trialEnd]);

  const post = useCallback(async (body: { action: "apply" | "keep" | "revert"; layout?: Draft }, okNotice: string | null) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/setup-api/monitors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const answer = await res.json().catch(() => ({}));
      if (!res.ok) {
        const code = (answer as { code?: string }).code;
        if (code === "nothing_pending") {
          // The trial had already ended: its time ran out, or another window
          // decided. Show what is on screen now (`adopt` words what became of
          // the trial); only a Keep that came too late is a failure.
          const before = trial.current;
          const after = await load();
          if (!after) setError(errorText(t, undefined));
          else if (body.action === "keep" && before && !after.pending && !sameDraft(draftOf(after), before)) setError(errorText(t, code));
          return;
        }
        setError(errorText(t, code));
        // A Keep or Revert the box refused leaves the trial where the box
        // says it is (a revert it will try again has a new deadline): read
        // it. Not after a refused Apply, whose answer would replace the draft
        // the owner is still holding — but after one that ran out of time the
        // layout may be on screen ON TRIAL, and only a read shows its Keep.
        if (body.action !== "apply" || code === "apply_uncertain") await load();
        return;
      }
      skew.current = clockSkew(res);
      adopt(answer as MonitorStatus);
      if (body.action === "apply" && (answer as MonitorStatus).pending) focusKeep.current = true;
      if (okNotice) setNotice(okNotice);
      // The layout landed, but a monitor said no to variable refresh.
      if ((answer as MonitorStatus).refusedAdaptiveSync?.length) setError(t("settings.monitors.error.adaptiveSyncRefused"));
      window.dispatchEvent(new Event(MONITORS_CHANGED_EVENT));
    } catch {
      setError(t("settings.monitors.error.generic"));
    } finally {
      setBusy(false);
    }
  }, [adopt, load, t]);

  // ── Brightness: immediate, throttled while the slider moves ──
  const pendingBrightness = useRef<{ id: string; value: number } | null>(null);
  const brightnessTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushBrightness = useCallback(() => {
    brightnessTimer.current = null;
    const p = pendingBrightness.current;
    if (!p) return;
    pendingBrightness.current = null;
    void fetch("/setup-api/monitors/brightness", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ monitor: p.id, value: p.value }),
    })
      .then(async (res) => {
        if (!res.ok) {
          const answer = (await res.json().catch(() => ({}))) as { code?: string };
          setError(errorText(t, answer.code));
        }
      })
      .catch(() => setError(t("settings.monitors.error.writeFailed")));
  }, [t]);
  const changeBrightness = (id: string, value: number, final: boolean) => {
    setBrightness((b) => (b[id] ? { ...b, [id]: { ...b[id], value } } : b));
    pendingBrightness.current = { id, value };
    if (final) {
      if (brightnessTimer.current) clearTimeout(brightnessTimer.current);
      flushBrightness();
    } else if (!brightnessTimer.current) {
      brightnessTimer.current = setTimeout(flushBrightness, BRIGHTNESS_THROTTLE_MS);
    }
  };
  // A move still waiting on the throttle when the panel goes (Settings closed,
  // another section opened) is the owner's last word on the slider, and the
  // monitor must still get it: dropped with the timer, the slider said 70%
  // and the screen stayed where it was. Read through a ref so the cleanup,
  // installed once, calls the newest flush rather than the one from mount.
  const flushBrightnessRef = useRef(flushBrightness);
  useEffect(() => { flushBrightnessRef.current = flushBrightness; }, [flushBrightness]);
  useEffect(() => () => {
    if (!brightnessTimer.current) return;
    clearTimeout(brightnessTimer.current);
    flushBrightnessRef.current();
  }, []);

  const byId = useMemo(() => new Map((status?.monitors ?? []).map((m) => [m.id, m])), [status]);
  const onIds = useMemo(() => (draft ? draft.order.filter((id) => draft.monitors[id]?.enabled && byId.has(id)) : []), [draft, byId]);
  const offIds = useMemo(() => (draft ? draft.order.filter((id) => !draft.monitors[id]?.enabled && byId.has(id)) : []), [draft, byId]);
  const mirror = draft?.mirror === true && onIds.length > 1;
  const sel = selected ? byId.get(selected) ?? null : null;
  const selSetting = selected && draft ? draft.monitors[selected] : null;

  /** Resolutions every monitor that is on can show, biggest first (mirror mode). */
  const commonSizes = useMemo(() => {
    const ons = onIds.map((id) => byId.get(id)).filter((m): m is MonitorView => !!m);
    if (ons.length === 0) return [];
    return sizesOf(ons[0])
      .filter((size) => ons.every((m) => m.modes.some((x) => x.width === size.width && x.height === size.height)))
      .sort((a, b) => b.width * b.height - a.width * a.height);
  }, [onIds, byId]);

  /**
   * An edit begins. Refused while a write is under way: its answer replaces
   * the draft, so an edit made meanwhile would vanish without a word (the
   * controls are disabled then too; this is the keyboard's and the drag's
   * half).
   */
  const touch = () => {
    if (busy) return false;
    setNotice(null);
    setError(null);
    return true;
  };

  const update = (id: string, patch: Partial<MonitorSetting>) => {
    if (!touch()) return;
    setDraft((d) => {
      if (!d) return d;
      const next = { ...d, monitors: { ...d.monitors, [id]: { ...d.monitors[id], ...patch } } };
      // Turned off: it leaves the row (and stops being the main one).
      if (patch.enabled === false && next.main === id) {
        next.main = next.order.find((o) => o !== id && next.monitors[o]?.enabled) ?? null;
      }
      return next;
    });
  };

  /** Mirror mode: one resolution for every monitor that is on. */
  const setMirrorSize = (size: { width: number; height: number }) => {
    if (!touch()) return;
    setDraft((d) => {
      if (!d) return d;
      const monitors = { ...d.monitors };
      for (const id of onIds) {
        const m = byId.get(id);
        const mode = m ? modeAt(m, size, monitors[id].refresh) : null;
        if (mode) monitors[id] = { ...monitors[id], width: mode.width, height: mode.height, refresh: mode.refresh };
      }
      return { ...d, monitors };
    });
  };

  const setMirror = (on: boolean) => {
    if (!touch()) return;
    setDraft((d) => (d ? { ...d, mirror: on } : d));
    // Mirrored monitors show one picture best at one resolution: the biggest
    // they all have.
    if (on && commonSizes[0]) setMirrorSize(commonSizes[0]);
  };

  const move = (id: string, dir: -1 | 1) => {
    if (!touch()) return;
    setDraft((d) => {
      if (!d) return d;
      const on = d.order.filter((o) => d.monitors[o]?.enabled);
      const i = on.indexOf(id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= on.length) return d;
      [on[i], on[j]] = [on[j], on[i]];
      return { ...d, order: [...on, ...d.order.filter((o) => !d.monitors[o]?.enabled)] };
    });
  };

  // ── The row, drawn to scale ──
  const canvasRef = useRef<HTMLDivElement>(null);
  const [canvasW, setCanvasW] = useState(600);
  useEffect(() => {
    const el = canvasRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // A canvas with no width (a hidden pane) keeps the last one it had.
    const measure = () => { if (el.clientWidth > 0) setCanvasW(el.clientWidth); };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [status]);
  const CANVAS_H = 190;
  const sizes = onIds.map((id) => {
    const s = draft!.monitors[id];
    return { id, ...logicalSize(s.width, s.height, s.scale, s.transform) };
  });
  const totalW = mirror ? Math.max(1, ...sizes.map((s) => s.width)) : sizes.reduce((a, s) => a + s.width, 0) || 1;
  const maxH = Math.max(1, ...sizes.map((s) => s.height));
  const factor = Math.min((canvasW - 32) / totalW, (CANVAS_H - 32) / maxH);
  const rowW = totalW * factor;
  let cursor = (canvasW - rowW) / 2;
  const blocks = sizes.map((s, i) => {
    // Mirrored: the monitors are drawn stacked, each a little offset.
    const left = mirror ? (canvasW - s.width * factor) / 2 + i * 10 : cursor;
    const b = { ...s, left, w: s.width * factor - 6, h: s.height * factor, offsetY: mirror ? i * 10 - ((sizes.length - 1) * 10) / 2 : 0 };
    if (!mirror) cursor += s.width * factor;
    return b;
  });
  // Drawn in the order the box last showed, not the draft's: the place is in
  // `left` alone. Re-ordered in the DOM, the block being dragged past its
  // neighbour would be moved out from under the pointer and lose its capture,
  // and a release off the blocks would then never end the drag.
  const shownOrder = status?.order ?? [];
  const drawRank = (id: string, n: number) => {
    const i = shownOrder.indexOf(id);
    return i < 0 ? shownOrder.length + n : i;
  };
  const drawn = blocks
    .map((b, i) => ({ ...b, n: i + 1 }))
    .sort((a, b) => drawRank(a.id, a.n) - drawRank(b.id, b.n));

  // Drag a monitor along the row: it follows the pointer, and the order
  // changes as its centre crosses a neighbour's.
  const drag = useRef<{ id: string; startX: number; pointer: number } | null>(null);
  const [dragDx, setDragDx] = useState<{ id: string; dx: number } | null>(null);
  const onPointerUp = () => {
    drag.current = null;
    setDragDx(null);
  };
  const onPointerDown = (e: ReactPointerEvent<HTMLButtonElement>, id: string) => {
    if (busy) return;
    setSelected(id);
    if (mirror) return;
    drag.current = { id, startX: e.clientX, pointer: e.pointerId };
    // Guarded: jsdom ships an Element without it.
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d || !draft) return;
    // No button held: the release landed somewhere this block never heard
    // of. The drag is over, not a hover that goes on moving the monitor.
    if (e.buttons === 0) {
      onPointerUp();
      return;
    }
    const dx = e.clientX - d.startX;
    if (Math.abs(dx) < 4 && !dragDx) return;
    const me = blocks.find((b) => b.id === d.id);
    if (!me) return;
    const centre = me.left + me.w / 2 + dx;
    const others = blocks.filter((b) => b.id !== d.id);
    const index = others.filter((b) => b.left + b.w / 2 < centre).length;
    const current = onIds.indexOf(d.id);
    if (index !== current) {
      if (!touch()) return;
      const on = onIds.filter((o) => o !== d.id);
      on.splice(index, 0, d.id);
      setDraft({ ...draft, order: [...on, ...offIds] });
      // Re-anchor: the block jumped to its new slot.
      const newLeft = (() => {
        let x = (canvasW - rowW) / 2;
        for (const id of on) {
          if (id === d.id) return x;
          x += (sizes.find((s) => s.id === id)?.width ?? 0) * factor;
        }
        return x;
      })();
      d.startX = e.clientX - (me.left + dx - newLeft);
      setDragDx({ id: d.id, dx: e.clientX - d.startX });
      return;
    }
    setDragDx({ id: d.id, dx });
  };

  if (loading) return <div data-testid="monitors-loading"><Loading label={t("settings.monitors.loading")} /></div>;
  if (!status && loadFailed) {
    return <State alert icon="desktop_access_disabled" testId="monitors-load-error" title={t("settings.monitors.error.unavailable")} action={<Button onClick={retry} testId="monitors-retry">{t("settings.monitors.retry")}</Button>} />;
  }
  if (!status?.available || !draft) return <State icon="desktop_access_disabled" testId="monitors-unavailable" title={t("settings.monitors.unavailable")} />;

  const preferredSize = (m: MonitorView) => m.modes.find((x) => x.preferred);
  const remaining = trialEnd !== null ? Math.max(0, Math.ceil((trialEnd - now) / 1000)) : 0;
  const recScale = sel && selSetting ? recommendedScale(sel, selSetting.width) : null;
  const selBrightness = sel ? brightness[sel.id] : undefined;

  const pick = (testId: string, name: string, value: string, onPick: (value: string) => void, options: ReactNode, help?: ReactNode) => (
    <Row stack label={<label htmlFor={testId}>{t(name)}</label>} help={help}><Select id={testId} value={value} testId={testId} onChange={(e) => onPick(e.target.value)}>{options}</Select></Row>
  );
  const sizeOption = (m: { width: number; height: number }) => <option key={sizeKey(m)} value={sizeKey(m)}>{`${m.width} × ${m.height}`}</option>;
  const readSize = (value: string) => { const [width, height] = value.split("x").map(Number); return { width, height }; };

  return (
    <div className="set-stack" data-testid="monitors-panel">
      {trialEnd !== null && (
        <div ref={pendingRef} className="k-note" data-tone="warn" data-testid="monitors-pending" role="alertdialog" aria-labelledby="monitors-keep-title" aria-describedby="monitors-keep-body">
          <Icon name="timer" />
          <div>
            <p id="monitors-keep-title"><strong>{t("settings.monitors.keepTitle")}</strong></p>
            <p id="monitors-keep-body">{t("settings.monitors.keepBody").replace("{seconds}", String(remaining))}</p>
            <Buttons>
              <Button kind="main" ref={keepRef} disabled={busy} onClick={() => void post({ action: "keep" }, t("settings.monitors.kept"))} testId="monitors-keep">{t("settings.monitors.keep")}</Button>
              <Button disabled={busy} onClick={() => void post({ action: "revert" }, t("settings.monitors.reverted"))} testId="monitors-revert">{t("settings.monitors.revert")}</Button>
            </Buttons>
          </div>
        </div>
      )}

      {/* Disabled while a write is under way: its answer replaces the draft. */}
      <fieldset disabled={busy} className="set-stack set-bare" data-testid="monitors-editor">
        {/* "Identify" only where the numbers can appear — the window spread over two or more monitors. They are
            numbered as the blocks are (this draft's order, applied or not), so the number on a screen is the number on its block. */}
        <Section
          title={t("settings.monitors.arrangement")} about={t(mirror ? "settings.monitors.mirrorHint" : "settings.monitors.arrangementHint")}
          action={deskScreens && <Button small icon="tag" onClick={() => identifyMonitors(onIds)} testId="monitors-identify">{t("settings.monitors.identify")}</Button>}
        >
          <div className="k-pad">
            <div ref={canvasRef} className="set-screens" style={{ height: CANVAS_H }} data-testid="monitors-canvas" data-mirror={mirror ? "true" : undefined}>
              {drawn.map((b) => {
                const m = byId.get(b.id)!;
                const isSel = selected === b.id;
                const isMain = draft.main === b.id;
                const s = draft.monitors[b.id];
                const dx = dragDx?.id === b.id ? dragDx.dx : 0;
                return (
                  <button
                    key={b.id}
                    type="button"
                    data-testid={`monitors-block-${b.n}`}
                    data-monitor-id={b.id}
                    aria-pressed={isSel}
                    aria-label={`${b.n} · ${label(m)} · ${m.name}${isMain ? ` · ${t("settings.monitors.main")}` : ""}`}
                    onPointerDown={(e) => onPointerDown(e, b.id)}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                    onPointerCancel={onPointerUp}
                    onLostPointerCapture={onPointerUp}
                    onClick={() => setSelected(b.id)}
                    onKeyDown={(e) => {
                      if (mirror) return;
                      if (e.key === "ArrowLeft") { e.preventDefault(); move(b.id, -1); }
                      if (e.key === "ArrowRight") { e.preventDefault(); move(b.id, 1); }
                    }}
                    style={{
                      left: b.left + 3 + dx,
                      top: (CANVAS_H - b.h) / 2 + b.offsetY,
                      width: Math.max(40, b.w),
                      height: b.h,
                      zIndex: dx ? 3 : isSel ? 2 : 1,
                      transition: dx ? "none" : "left 0.15s ease-out, top 0.15s ease-out",
                      cursor: mirror ? "pointer" : dx ? "grabbing" : "grab",
                    }}
                  >
                    <b>{b.n}</b>
                    <span>{label(m)}</span>
                    <small>{s.width}×{s.height}</small>
                    {isMain && <em>{t("settings.monitors.main")}</em>}
                  </button>
                );
              })}
            </div>
            {offIds.length > 0 && (
              <div className="k-btns" data-testid="monitors-off">
                <span className="k-small">{t("settings.monitors.offList")}</span>
                {offIds.map((id) => (
                  <button key={id} type="button" className="k-btn" data-small="" onClick={() => setSelected(id)} aria-pressed={selected === id}>{label(byId.get(id))} · {byId.get(id)?.name} · {t("settings.monitors.off")}</button>
                ))}
              </div>
            )}
          </div>
          {onIds.length > 1 && <Row label={t("settings.monitors.mirror")} help={t("settings.monitors.mirrorDetail")}><Switch on={mirror} label={t("settings.monitors.mirror")} testId="monitors-mirror" onChange={setMirror} /></Row>}
        </Section>

        {sel && selSetting ? (
          <Section
            testId="monitors-detail" title={label(sel)} about={t("settings.monitors.port").replace("{port}", sel.name)}
            action={selSetting.enabled && onIds.length > 1 && !mirror && (
              <span className="k-btns">
                <Button small only kind="quiet" icon="arrow_back" aria-label={t("settings.monitors.moveLeft")} title={t("settings.monitors.moveLeft")} disabled={onIds.indexOf(sel.id) <= 0} onClick={() => move(sel.id, -1)} testId="monitors-move-left" />
                <Button small only kind="quiet" icon="arrow_forward" aria-label={t("settings.monitors.moveRight")} title={t("settings.monitors.moveRight")} disabled={onIds.indexOf(sel.id) >= onIds.length - 1} onClick={() => move(sel.id, 1)} testId="monitors-move-right" />
              </span>
            )}
          >
            <Row label={t("settings.monitors.use")}><Switch on={selSetting.enabled} label={t("settings.monitors.use")} testId="monitors-enabled" onChange={(enabled) => update(sel.id, { enabled })} /></Row>
            {selSetting.enabled && selBrightness && (
              <Row stack testId="monitors-brightness-row" label={t("settings.monitors.brightness")}>
                <span className="set-slide">
                  <Slider min={0} max={selBrightness.max} step={1} value={selBrightness.value} testId="monitors-brightness" aria-label={t("settings.monitors.brightness")}
                    onChange={(e) => changeBrightness(sel.id, Number(e.target.value), false)}
                    onPointerUp={(e) => changeBrightness(sel.id, Number((e.target as HTMLInputElement).value), true)}
                    onKeyUp={(e) => changeBrightness(sel.id, Number((e.target as HTMLInputElement).value), true)} />
                  <span>{fmt.percent.format(selBrightness.max > 0 ? selBrightness.value / selBrightness.max : 0)}</span>
                </span>
              </Row>
            )}
            {selSetting.enabled && (
              <Row label={t(draft.main === sel.id ? "settings.monitors.isMain" : "settings.monitors.makeMain")} help={t("settings.monitors.mainHint")}>
                {draft.main === sel.id
                  ? <Icon name="check" />
                  : <Button small onClick={() => { if (touch()) setDraft({ ...draft, main: sel.id }); }} testId="monitors-make-main">{t("settings.monitors.makeMain")}</Button>}
              </Row>
            )}
            {selSetting.enabled && pick("monitors-scale", "settings.monitors.scale", String(selSetting.scale), (v) => update(sel.id, { scale: Number(v) }),
              [...new Set<number>([...MONITOR_SCALES, selSetting.scale])].sort((a, b) => a - b).map((s) => {
                const pct = fmt.percent.format(s);
                return <option key={s} value={String(s)}>{s === recScale ? t("settings.monitors.recommended").replace("{size}", pct) : pct}</option>;
              }))}
            {selSetting.enabled && pick("monitors-resolution", "settings.monitors.resolution", sizeKey(selSetting),
              (v) => {
                const size = readSize(v);
                if (mirror) { setMirrorSize(size); return; }
                const mode = modeAt(sel, size, selSetting.refresh);
                if (mode) update(sel.id, { width: mode.width, height: mode.height, refresh: mode.refresh });
              },
              mirror
                ? <>{!commonSizes.some((m) => sizeKey(m) === sizeKey(selSetting)) && sizeOption(selSetting)}{commonSizes.map(sizeOption)}</>
                : sizesOf(sel).map((m) => {
                  const pref = preferredSize(sel);
                  return pref && sizeKey(pref) === sizeKey(m) ? <option key={sizeKey(m)} value={sizeKey(m)}>{t("settings.monitors.recommended").replace("{size}", `${m.width} × ${m.height}`)}</option> : sizeOption(m);
                }),
              mirror && commonSizes.length === 0 ? t("settings.monitors.mirrorNoCommon") : undefined)}
            {selSetting.enabled && pick("monitors-rotation", "settings.monitors.rotation", selSetting.transform, (v) => update(sel.id, { transform: v as MonitorTransform }),
              <>
                {ROTATIONS.map((r) => <option key={r} value={r}>{t(ROTATION_KEYS[r])}</option>)}
                {!ROTATIONS.includes(selSetting.transform) && <option value={selSetting.transform}>{ROTATION_KEYS[selSetting.transform] ? t(ROTATION_KEYS[selSetting.transform]) : selSetting.transform}</option>}
              </>)}
            {selSetting.enabled && pick("monitors-refresh", "settings.monitors.refresh", String(selSetting.refresh), (v) => update(sel.id, { refresh: Number(v) }),
              sel.modes.filter((m) => m.width === selSetting.width && m.height === selSetting.height).map((m) => <option key={m.refresh} value={String(m.refresh)}>{t("settings.monitors.hz").replace("{rate}", fmt.rate.format(m.refresh))}</option>))}
            {selSetting.enabled && selSetting.adaptiveSync !== undefined && (
              <Row label={t("settings.monitors.adaptiveSync")} help={t("settings.monitors.adaptiveSyncHint")}><Switch on={selSetting.adaptiveSync} label={t("settings.monitors.adaptiveSync")} testId="monitors-adaptive-sync" onChange={(adaptiveSync) => update(sel.id, { adaptiveSync })} /></Row>
            )}
          </Section>
        ) : <p className="k-small">{t("settings.monitors.selectHint")}</p>}
      </fieldset>

      {error && <Note tone="bad" testId="monitors-error">{error}</Note>}
      {notice && !error && <Note tone="good" testId="monitors-notice">{notice}</Note>}

      <Buttons>
        <Button kind={trialEnd === null ? "main" : "key"} busy={busy} disabled={!dirty} onClick={() => void post({ action: "apply", layout: draft }, null)} testId="monitors-apply">{t(busy ? "settings.monitors.applying" : "settings.monitors.apply")}</Button>
        {dirty && <Button kind="quiet" disabled={busy} onClick={() => { setDraft(baseline); setError(null); }} testId="monitors-undo">{t("settings.monitors.undo")}</Button>}
      </Buttons>
    </div>
  );
}

/**
 * Settings → Monitors on a box SHOWN in another box's kiosk whose Linked
 * ClawBoxes monitors switch is on (TASK-2771). The monitors this screen is laid
 * out by are the kiosk's, arranged on the box that runs it — this box's own
 * outputs are not this screen's, so none of them is read or drawn here and
 * nothing here can change one: the kiosk's monitors (`useViewerMonitors`), read
 * only, under one line that says where they are arranged.
 */
export function ViewedMonitors({ status }: { status: MonitorStatusLike | null }) {
  const { t } = useT();
  const on = (status?.monitors ?? []).filter((m) => m.enabled && m.rect);
  return (
    <div className="set-stack" data-testid="monitors-viewed">
      <p>{t("settings.monitors.viewedElsewhere")}</p>
      {on.length > 0 && (
        <Section testId="monitors-viewed-list">
          {on.map((m) => (
            <Row key={m.id} icon="desktop_windows" label={m.builtIn ? t("settings.monitors.builtIn") : m.id} value={`${Math.round(m.rect!.width)}×${Math.round(m.rect!.height)}`}>
              {status?.main === m.id && <Tag>{t("settings.monitors.main")}</Tag>}
            </Row>
          ))}
        </Section>
      )}
    </div>
  );
}
