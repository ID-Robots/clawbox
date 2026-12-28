import { NextResponse } from "next/server";
import os from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs";
import fsP from "fs/promises";
import { getCpuCoreUsage, getCpuUsage } from "@/lib/cpu-usage";
import { figure } from "@/lib/cluster-shared";

const execFileAsync = promisify(execFile);

export const dynamic = "force-dynamic";

/**
 * Remember one async answer for a few seconds, and let concurrent callers share
 * the read that is already in flight.
 *
 * Two surfaces poll this route every 3 s while their panel is open — Settings >
 * System (`SettingsApp.tsx`) and the System app (since removed) — and each
 * request spawned its own `df` and `ps aux --sort=-%cpu`. Measured on an Orin
 * Nano: 2.8 ms and 28.5 ms per run, four processes every three seconds for two
 * answers that barely move.
 *
 * ONE window for both, and a short one. A longer window for the disk buys
 * almost nothing — `ps` is 91% of the cost — and it would make the payload's
 * own `timestamp` a lie: the System app draws it as "last updated", and a disk
 * figure half a minute old under a stamp that says "now" is how a `disk_cleanup`
 * that worked reads as one that did nothing. Five seconds is inside the jitter
 * of the 3 s poll that reads it.
 *
 * A FAILURE is remembered too, but for less. Caching only successes means the
 * harder the box is struggling — a `fork` refused with EAGAIN under memory
 * pressure is exactly when this matters — the more often it is asked to spawn,
 * which is the wrong way round. Same success/failure split, and the same
 * reasoning, as the memos in `hermes-telegram.ts` and `openclaw-channels.ts`.
 *
 * Callers share the value rather than a copy; nothing here mutates it, the
 * route only serialises it.
 */
const STATS_TTL_MS = 5_000;
const STATS_FAILURE_TTL_MS = 3_000;

function memoAsync<T>(read: () => Promise<T>, failureTtlMs = STATS_FAILURE_TTL_MS): () => Promise<T> {
  let cached: { at: number; ok: true; value: T } | { at: number; ok: false; err: unknown } | null = null;
  let inFlight: Promise<T> | null = null;

  return () => {
    // `age >= 0` because Date.now() is wall-clock: an RTC corrected BACKWARDS
    // by NTP would otherwise pin the entry until the clock caught up.
    const age = cached ? Date.now() - cached.at : Infinity;
    if (cached && age >= 0 && age < (cached.ok ? STATS_TTL_MS : failureTtlMs)) {
      return cached.ok ? Promise.resolve(cached.value) : Promise.reject(cached.err);
    }
    if (inFlight) return inFlight;

    const promise = read().then(
      (value) => {
        cached = { at: Date.now(), ok: true, value };
        inFlight = null;
        return value;
      },
      (err) => {
        cached = { at: Date.now(), ok: false, err };
        inFlight = null;
        throw err;
      },
    );
    inFlight = promise;
    return promise;
  };
}

interface DiskMount {
  filesystem: string;
  size: string;
  used: string;
  avail: string;
  usePercent: number;
  mountpoint: string;
}

interface NetworkInterface {
  name: string;
  ip: string;
  rx: number;
  tx: number;
}

interface ProcessEntry {
  pid: string;
  user: string;
  cpu: number;
  mem: number;
  command: string;
}

async function readDiskUsage(): Promise<DiskMount[]> {
  let output: string;
  let failure: unknown = null;
  try {
    ({ stdout: output } = await execFileAsync(
      "df",
      ["-h", "-x", "tmpfs", "-x", "devtmpfs", "-x", "squashfs"],
      { encoding: "utf-8", timeout: 5000 },
    ));
  } catch (err) {
    // One dead mount (a FUSE mount whose process is gone) makes df exit 1 after
    // it printed every disk it could read, and those rows are good. A numeric
    // code is df's own exit; a timeout (`killed`) or a missing df is a failure.
    const { code, killed, stdout } = err as { code?: unknown; killed?: boolean; stdout?: string };
    if (typeof code !== "number" || killed || !stdout) throw err;
    output = stdout;
    failure = err;
  }
  const lines = output.trim().split("\n").slice(1); // skip header
  const result: DiskMount[] = [];
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    const [filesystem, size, used, avail, usePercentStr, mountpoint] = parts;
    const usePercent = parseInt(usePercentStr.replace("%", ""), 10) || 0;
    // Filter out uninteresting mounts
    if (mountpoint.startsWith("/sys") || mountpoint.startsWith("/proc") || mountpoint.startsWith("/dev/")) continue;
    result.push({ filesystem, size, used, avail, usePercent, mountpoint });
  }
  if (failure && result.length === 0) throw failure;
  return result.slice(0, 8); // max 8 mounts
}

const diskUsage = memoAsync(readDiskUsage);

async function getDiskUsage(): Promise<DiskMount[]> {
  try {
    return await diskUsage();
  } catch {
    return [];
  }
}

function getNetworkInterfaces(): NetworkInterface[] {
  const result: NetworkInterface[] = [];
  const osIfaces = os.networkInterfaces();

  try {
    const netDev = fs.readFileSync("/proc/net/dev", "utf-8");
    const lines = netDev.trim().split("\n").slice(2); // skip 2 header lines

    for (const line of lines) {
      const [nameRaw, ...fields] = line.trim().split(/\s+/);
      const name = nameRaw.replace(":", "");
      if (name === "lo") continue;

      const rx = parseInt(fields[0], 10) || 0;  // rx bytes
      const tx = parseInt(fields[8], 10) || 0;  // tx bytes

      // Find IP from os.networkInterfaces()
      let ip = "";
      const addrs = osIfaces[name];
      if (addrs) {
        const v4 = addrs.find((a) => a.family === "IPv4");
        if (v4) ip = v4.address;
        else {
          const v6 = addrs.find((a) => a.family === "IPv6" && !a.internal);
          if (v6) ip = v6.address;
        }
      }

      result.push({ name, ip, rx, tx });
    }
  } catch {
    // Fallback to os module only
    for (const [name, addrs] of Object.entries(osIfaces)) {
      if (!addrs || name === "lo") continue;
      const v4 = addrs.find((a) => a.family === "IPv4");
      if (v4) result.push({ name, ip: v4.address, rx: 0, tx: 0 });
    }
  }

  return result;
}

/** How many rows each of the two lists carries. */
const TOP_PROCESS_ROWS = 10;

function parsePsLine(line: string): ProcessEntry | null {
  const parts = line.trim().split(/\s+/);
  const [user, pid, cpu, mem, , , , , , , ...cmdParts] = parts;
  if (!pid) return null;
  return {
    pid,
    user: user || "",
    cpu: parseFloat(cpu) || 0,
    mem: parseFloat(mem) || 0,
    command: cmdParts.join(" ").slice(0, 60) || parts[10] || "?",
  };
}

/**
 * The busiest processes, by CPU and by memory, from ONE `ps`.
 *
 * `ps aux` is 91% of this route's cost (28.5 ms on an Orin Nano against 2.8 ms
 * for `df`), and the second ordering is a sort of a list already in hand — so
 * the memory list is free, and spawning a second `ps --sort=-%mem` for it would
 * roughly double what the two panels that poll this every three seconds cost.
 *
 * Both orderings matter on this box and for different reasons: CPU is what a
 * slow desktop looks like, and MEMORY is what an OOM-killed update looks like
 * on 7.4 GB shared with a language model.
 */
async function readTopProcesses(): Promise<{ byCpu: ProcessEntry[]; byMemory: ProcessEntry[] }> {
  const { stdout: output } = await execFileAsync("ps", ["aux", "--sort=-%cpu"], {
    encoding: "utf-8",
    timeout: 5000,
  });
  const all = output.trim().split("\n").slice(1)
    .map(parsePsLine)
    .filter((p): p is ProcessEntry => p !== null);
  return {
    byCpu: all.slice(0, TOP_PROCESS_ROWS),
    byMemory: [...all].sort((a, b) => b.mem - a.mem).slice(0, TOP_PROCESS_ROWS),
  };
}

const topProcesses = memoAsync(readTopProcesses);

async function getTopProcesses(): Promise<{ byCpu: ProcessEntry[]; byMemory: ProcessEntry[] }> {
  try {
    return await topProcesses();
  } catch {
    return { byCpu: [], byMemory: [] };
  }
}

function getUptime(): string {
  try {
    const raw = fs.readFileSync("/proc/uptime", "utf-8");
    const seconds = parseFloat(raw.split(" ")[0]);
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const parts = [];
    if (d > 0) parts.push(`${d}d`);
    if (h > 0) parts.push(`${h}h`);
    parts.push(`${m}m`);
    return parts.join(" ");
  } catch {
    const s = os.uptime();
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const parts = [];
    if (d > 0) parts.push(`${d}d`);
    if (h > 0) parts.push(`${h}h`);
    parts.push(`${m}m`);
    return parts.join(" ");
  }
}

/**
 * An x64 box with an NVIDIA GPU has neither Jetson node read below, and
 * `nvidia-smi` has both figures. ONE spawn answers the GPU load and the
 * temperature, inside the same window as `df` and `ps`; a box without the
 * binary is asked once — ENOENT is remembered for the life of the process, so
 * the 3 s poll never spawns for it again. Any other failure (no driver, no
 * device, a 2 s hang) is remembered for a minute rather than the usual 3 s,
 * which a 3 s poll would outlive on every tick.
 */
const NVIDIA_SMI_FAILURE_TTL_MS = 60_000;
let nvidiaSmiMissing = false;

async function readNvidiaSmi(): Promise<{ usage: number | null; temperature: number | null }> {
  const { stdout } = await execFileAsync(
    "nvidia-smi",
    ["--query-gpu=utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"],
    { encoding: "utf-8", timeout: 2000 },
  );
  // The first GPU's line. "[N/A]" and the like are no figure, never a 0.
  const [util, temp] = stdout.trim().split("\n")[0].split(",");
  const usage = figure(util);
  const celsius = figure(temp);
  return {
    usage: usage === null ? null : Math.min(100, Math.max(0, Math.round(usage))),
    temperature: celsius !== null && celsius > 0 && celsius < 150 ? celsius : null,
  };
}

const nvidiaSmi = memoAsync(readNvidiaSmi, NVIDIA_SMI_FAILURE_TTL_MS);

async function getNvidiaSmi(): Promise<{ usage: number | null; temperature: number | null } | null> {
  if (nvidiaSmiMissing) return null;
  try {
    return await nvidiaSmi();
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") nvidiaSmiMissing = true;
    return null;
  }
}

/** The hottest readable `thermal_zone*`, in °C, or null; 0–150 °C only. */
async function getHottestThermalZone(): Promise<number | null> {
  let hottest: number | null = null;
  try {
    for (const name of await fsP.readdir("/sys/class/thermal")) {
      if (!/^thermal_zone\d+$/.test(name)) continue;
      try {
        const celsius = parseInt((await fsP.readFile(`/sys/class/thermal/${name}/temp`, "utf-8")).trim(), 10) / 1000;
        if (celsius > 0 && celsius < 150 && (hottest === null || celsius > hottest)) hottest = celsius;
      } catch {
        // This zone has no reading; the others still count.
      }
    }
  } catch {
    // No thermal class at all.
  }
  return hottest;
}

async function getTemperature(): Promise<{ value: number | null; display: string }> {
  try {
    const raw = await fsP.readFile("/sys/devices/virtual/thermal/thermal_zone0/temp", "utf-8");
    const millideg = parseInt(raw.trim(), 10);
    if (!isFinite(millideg)) return { value: null, display: "unknown" };
    const celsius = millideg / 1000;
    return { value: celsius, display: celsius.toFixed(1) + "°C" };
  } catch {
    // No thermal_zone0: the GPU's own reading, else the hottest zone there is.
    const celsius = (await getNvidiaSmi())?.temperature ?? (await getHottestThermalZone());
    if (celsius === null) return { value: null, display: "unknown" };
    return { value: celsius, display: celsius.toFixed(1) + "°C" };
  }
}

/** The GPU load in %, or null when nothing on this box can say — never a made-up 0. */
async function getGpuUsage(): Promise<number | null> {
  try {
    const raw = await fsP.readFile("/sys/devices/platform/bus@0/17000000.gpu/load", "utf-8");
    return Math.round((parseInt(raw.trim(), 10) || 0) / 10);
  } catch {
    return (await getNvidiaSmi())?.usage ?? null;
  }
}

function getSwapUsage(): { used: number; total: number; percent: number } {
  try {
    const meminfo = fs.readFileSync("/proc/meminfo", "utf-8");
    const swapTotal = parseInt(meminfo.match(/SwapTotal:\s+(\d+)/)?.[1] || "0", 10) * 1024;
    const swapFree = parseInt(meminfo.match(/SwapFree:\s+(\d+)/)?.[1] || "0", 10) * 1024;
    const swapUsed = swapTotal - swapFree;
    const percent = swapTotal > 0 ? Math.round((swapUsed / swapTotal) * 100) : 0;
    return { used: swapUsed, total: swapTotal, percent };
  } catch {
    return { used: 0, total: 0, percent: 0 };
  }
}

/**
 * GET /setup-api/system/stats
 *
 * `?processes=0` and `?perCore=0` leave the busiest-processes lists and the
 * per-core row out of the answer.
 *
 * OPT-OUT, deliberately, not opt-in: every existing reader — the System app,
 * About, the MCP tools — asks for no parameters and must keep getting the whole
 * payload it always got. Only the caller that knows it is not going to draw
 * something says so.
 *
 * It exists because Settings → System now keeps both of those blocks behind
 * their own buttons, collapsed by default, and a collapsed block must not be
 * paid for every three seconds: `ps aux` is 91% of this route's cost (28.5 ms
 * on an Orin Nano against 2.8 ms for `df`), and it was being spawned twice a
 * second across the two panels that poll here for a table nobody had opened.
 *
 * The keys are OMITTED rather than sent empty. `processes: []` is a claim — "we
 * looked and the box is idle" — and this route already uses the empty list to
 * mean exactly that (a `ps` that failed). Absent means "not asked for", which
 * is a different fact, and readers already tolerate it: `processesByMemory` has
 * been optional since it was added.
 */
export async function GET(request?: Request) {
  try {
    // Optional, and read defensively, because this parameter is an
    // OPTIMISATION and never a requirement: a caller with no readable URL —
    // a direct `GET()` from a test, anything that invokes the handler without
    // a Request — must get the whole payload rather than a 500. "Could not
    // read the query string" can only ever mean "send everything".
    let wantProcesses = true;
    let wantPerCore = true;
    try {
      const params = new URL(request!.url).searchParams;
      wantProcesses = params.get("processes") !== "0";
      wantPerCore = params.get("perCore") !== "0";
    } catch {
      // Defaults above stand.
    }

    const cpus = os.cpus();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;

    // CPU usage is a cached-delta read now (src/lib/cpu-usage.ts) — no sleep, no
    // await. Everything below it still touches the event loop (temp/gpu reads,
    // promisified execFile shells) so it stays in one Promise.all.
    const cpuUsage = getCpuUsage();
    // Per core, from the same /proc/stat read discipline — no sleep, no spawn.
    // Skipped entirely when the caller is not drawing it: cheap is not free,
    // and its delta baseline is its own (`lastCoreSamples`), so not calling it
    // simply means the first request after the panel is opened has nothing to
    // diff and answers empty — which is the state this route already documents
    // and the reader already draws as "no row yet, real figures in 3 s".
    const cpuCores = wantPerCore ? getCpuCoreUsage() : null;
    const [temp, gpuUsage, storage, processes] = await Promise.all([
      getTemperature(),
      getGpuUsage(),
      getDiskUsage(),
      wantProcesses ? getTopProcesses() : Promise.resolve(null),
    ]);

    const stats = {
      overview: {
        hostname: os.hostname(),
        os: `${os.type()} ${os.release()}`,
        // `uname -r` and os.release() are the same string — both are the
        // `release` field of the utsname the kernel answers with (verified on
        // an Orin Nano: 5.15.185-tegra from each). Spawning a process for it,
        // two lines under a call that already has the answer, was pure cost.
        kernel: os.release(),
        uptime: getUptime(),
        arch: os.arch(),
        platform: os.platform(),
      },
      cpu: {
        usage: cpuUsage,
        model: cpus[0]?.model || "Unknown",
        cores: cpus.length,
        loadAvg: os.loadavg().map((v) => v.toFixed(2)),
        speed: cpus[0]?.speed || 0,
        // One entry per core, or empty where there is no reading to give:
        // /proc/stat unreadable, or nothing to diff it against yet — the first
        // request of a process, which every server restart (so every in-app
        // update) creates. Never a row of zeros, which would be a claim that
        // the box is idle, and never a partly-carried row. Readers draw no
        // per-core row on an empty list; a polling one has real figures on its
        // next 3 s request.
        //
        // `undefined` when the caller asked for no per-core reading, which
        // JSON.stringify drops — the key is absent rather than an empty row
        // claiming there was nothing to measure.
        ...(cpuCores ? { perCore: cpuCores } : {}),
      },
      memory: {
        total: totalMem,
        used: usedMem,
        free: freeMem,
        usedPercent: Math.round((usedMem / totalMem) * 100),
        swap: getSwapUsage(),
      },
      temperature: temp,
      // null, not `{ usage: 0 }`, where no source answered: readers hide the row.
      gpu: gpuUsage === null ? null : { usage: gpuUsage },
      storage,
      network: getNetworkInterfaces(),
      // `processes` stays the by-CPU list it has always been, so every existing
      // reader is untouched; the memory ordering arrives beside it. Both keys
      // are absent — not empty — for a caller that asked for neither.
      ...(processes
        ? { processes: processes.byCpu, processesByMemory: processes.byMemory }
        : {}),
      timestamp: Date.now(),
    };

    return NextResponse.json(stats);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to gather stats" },
      { status: 500 }
    );
  }
}
