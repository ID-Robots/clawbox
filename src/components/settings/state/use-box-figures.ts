"use client";

import { useEffect, useState } from "react";
import { useOffScreen } from "@/lib/mobile-back";
import type { SettingsContext } from "./context";

interface SwapStats { used: number; total: number; percent: number }

interface DiskMount { filesystem: string; size: string; used: string; avail: string; usePercent: number; mountpoint: string }

interface NetworkIface { name: string; ip: string; rx: number; tx: number }

interface ProcessEntry { pid: string; user: string; cpu: number; mem: number; command: string }

interface SystemStats {
  overview: { hostname: string; os: string; kernel: string; uptime: string; arch: string; platform: string };
  cpu: { usage: number; model: string; cores: number; loadAvg: string[]; speed: number; perCore?: number[] };
  memory: { total: number; used: number; free: number; usedPercent: number; swap: SwapStats };
  temperature?: { value: number | null };
  gpu?: { usage: number } | null;
  storage: DiskMount[];
  network: NetworkIface[];
  /**
   * Absent when this page asked for no process lists — the busiest-processes
   * block is collapsed, so the route is told not to spawn `ps` for it. Also
   * absent on a server that predates the parameter? No: such a server ignores
   * the query string and sends the list, which is exactly the fallback we want.
   */
  processes?: ProcessEntry[];
  /** The same processes ordered by memory. Absent on a server that predates it. */
  processesByMemory?: ProcessEntry[];
  timestamp: number;
}

/** The box's own figures: processor, memory, disk, heat. Asked for only while a page shows them. Moved as it was from SettingsApp (TASK-3907). */
export function useBoxFigures({ reads, page, list }: SettingsContext) {
  const [stats, setStats] = useState<SystemStats | null>(null);
  const [statsFailed, setStatsFailed] = useState(false);
  /**
   * Which ordering the busiest-processes table is showing.
   *
   * Not persisted: it is a way of LOOKING at a live table, and an owner who
   * opened the page to see what is eating the memory does not want that choice
   * following them around a week later.
   */
  const [processOrder, setProcessOrder] = useState<"cpu" | "mem">("cpu");
  /**
   * The two blocks on this page that are drawn only when asked for, COLLAPSED
   * BY DEFAULT. Not persisted, for the same reason the ordering above is not:
   * they are ways of looking at a live box, and an owner who opened the process
   * table once to find what was eating the memory should not be spawning `ps`
   * every three seconds a week later.
   *
   * These are not merely display flags — they are what the poll below asks the
   * server for, so a collapsed block is not computed on the box either.
   */
  const [perCoreOpen, setPerCoreOpen] = useState(false);
  const [processesOpen, setProcessesOpen] = useState(false);
  // `processes` has always been the by-CPU list, so a server that predates the
  // second ordering simply has no memory view to switch to.
  const processRows = (processOrder === "mem" ? stats?.processesByMemory : stats?.processes) ?? stats?.processes ?? [];
  const figures = page === "system";
  const offScreen = useOffScreen();
  useEffect(() => {
    if (!reads || offScreen || list || (!figures && page !== "about" && page !== "home")) return;
    // Ask only for what is on screen. About draws neither block, and on System
    // each one is behind its own button — so a collapsed panel costs no `ps`
    // and no /proc/stat diff on the box, not merely a hidden <div> here.
    // Re-running on each toggle is deliberate: expanding fetches at once rather
    // than showing an empty card until the next 3 s tick.
    const query = new URLSearchParams({
      processes: figures && processesOpen ? "1" : "0",
      perCore: figures && perCoreOpen ? "1" : "0",
    });
    const url = `/setup-api/system/stats?${query}`;
    // An older question, this page's or the last one's, says nothing over a newer one's answer.
    let asked = 0;
    let answered = 0;
    // An error's body is not a reading: the page says there is no answer and keeps the last one.
    const poll = () => {
      const mine = ++asked;
      const say = (d: SystemStats | null) => {
        if (mine < answered) return;
        answered = mine;
        if (d?.overview) setStats(d);
        setStatsFailed(!d?.overview);
      };
      fetch(url, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then(say).catch(() => say(null));
    };
    poll();
    // Home shows three of the figures and is often left open: it looks less often.
    const iv = page === "about" ? undefined : setInterval(poll, figures ? 3000 : 15_000);
    return () => { answered = Infinity; clearInterval(iv); };
  }, [reads, offScreen, page, list, figures, processesOpen, perCoreOpen]);

  return {
    stats,
    statsFailed,
    processOrder,
    setProcessOrder,
    perCoreOpen,
    setPerCoreOpen,
    processesOpen,
    setProcessesOpen,
    processRows,
    figures,
  };
}
