/**
 * TASK-2900: GPU load and temperature on a box that is not a Jetson.
 *
 * The route read only the Jetson sysfs nodes, so an x64 box with an NVIDIA GPU
 * drew "GPU 0%" forever and no temperature row, while `nvidia-smi` had the real
 * figures. The Jetson nodes still come first; `nvidia-smi` answers where they
 * are missing, and nothing at all is `gpu: null`, never a made-up 0.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { promisify } from "util";

const JETSON_GPU_LOAD = "/sys/devices/platform/bus@0/17000000.gpu/load";
const THERMAL_ZONE0 = "/sys/devices/virtual/thermal/thermal_zone0/temp";

const h = vi.hoisted(() => {
  const files: Record<string, string> = {};
  const dirs: Record<string, string[]> = {};
  const calls: { file: string; args: string[] }[] = [];
  let nvidiaSmi: string | Error = "";
  const enoent = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  const run = vi.fn(async (file: string, args: string[] = []) => {
    calls.push({ file, args });
    if (file !== "nvidia-smi") return { stdout: "", stderr: "" };
    if (nvidiaSmi instanceof Error) throw nvidiaSmi;
    return { stdout: nvidiaSmi, stderr: "" };
  });
  return {
    files,
    dirs,
    calls,
    enoent,
    run,
    answer(value: string | Error) { nvidiaSmi = value; },
  };
});

vi.mock("fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("fs/promises")>();
  const readFile = vi.fn(async (path: string) => {
    if (path in h.files) return h.files[path];
    throw h.enoent(path);
  });
  const readdir = vi.fn(async (path: string) => {
    if (path in h.dirs) return h.dirs[path];
    throw h.enoent(path);
  });
  return { ...real, readFile, readdir, default: { ...real, readFile, readdir } };
});

vi.mock("child_process", () => {
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: h.run });
  return { execFile, exec: vi.fn(), execSync: vi.fn(), execFileSync: vi.fn(), spawn: vi.fn(), spawnSync: vi.fn(), fork: vi.fn() };
});

const nvidiaSmiSpawns = () => h.calls.filter((c) => c.file === "nvidia-smi");

describe("GET /setup-api/system/stats: GPU and temperature off a Jetson", () => {
  let GET: () => Promise<Response>;
  let startedAt: number;

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    startedAt = new Date("2026-11-29T10:00:00Z").getTime();
    vi.setSystemTime(startedAt);
    for (const k of Object.keys(h.files)) delete h.files[k];
    for (const k of Object.keys(h.dirs)) delete h.dirs[k];
    h.calls.length = 0;
    h.answer("");
    GET = (await import("@/app/setup-api/system/stats/route")).GET;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const at = (msFromStart: number) => vi.setSystemTime(startedAt + msFromStart);
  const read = async () => (await GET()).json();

  it("reads a Jetson's own nodes exactly as before, and never asks nvidia-smi", async () => {
    h.files[JETSON_GPU_LOAD] = "537\n";
    h.files[THERMAL_ZONE0] = "48500\n";
    h.answer("99, 99");

    const body = await read();

    expect(body.gpu).toEqual({ usage: 54 });
    expect(body.temperature).toEqual({ value: 48.5, display: "48.5°C" });
    expect(nvidiaSmiSpawns()).toHaveLength(0);
  });

  it("takes the first GPU's load and temperature from ONE nvidia-smi call", async () => {
    h.answer("37, 61\n90, 80\n");

    const body = await read();

    expect(body.gpu).toEqual({ usage: 37 });
    expect(body.temperature).toEqual({ value: 61, display: "61.0°C" });
    // Both figures from one spawn, run without a shell.
    expect(nvidiaSmiSpawns()).toEqual([{
      file: "nvidia-smi",
      args: ["--query-gpu=utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"],
    }]);
  });

  it("does not spawn nvidia-smi for every 3 s poll", async () => {
    h.answer("5, 40");
    for (const ms of [0, 3_000, 6_000, 9_000]) {
      at(ms);
      await Promise.all([GET(), GET()]);
    }
    // The same 5 s window as df and ps: every other tick, shared by both pollers.
    expect(nvidiaSmiSpawns()).toHaveLength(2);
  });

  it("treats [N/A] as no figure: gpu null, temperature from the hottest thermal zone", async () => {
    h.answer("[N/A], [N/A]");
    h.dirs["/sys/class/thermal"] = ["cooling_device0", "thermal_zone1", "thermal_zone2", "thermal_zone3", "thermal_zone4"];
    h.files["/sys/class/thermal/thermal_zone1/temp"] = "42000\n";
    h.files["/sys/class/thermal/thermal_zone2/temp"] = "55000\n";
    h.files["/sys/class/thermal/thermal_zone3/temp"] = "200000\n"; // over 150 °C: not a reading
    // thermal_zone4 has no temp file

    const body = await read();

    expect(body.gpu).toBeNull();
    expect(body.temperature).toEqual({ value: 55, display: "55.0°C" });
  });

  it("answers gpu null and no temperature when nothing can be read", async () => {
    h.answer("[Not Supported], [N/A]");

    const body = await read();

    expect(body.gpu).toBeNull();
    expect(body.temperature).toEqual({ value: null, display: "unknown" });
  });

  it("asks a box without the nvidia-smi binary once, not on every poll", async () => {
    h.answer(h.enoent("nvidia-smi"));

    const first = await read();
    expect(first.gpu).toBeNull();
    expect(first.temperature.value).toBeNull();

    for (const ms of [3_000, 10_000, 60_000, 600_000]) {
      at(ms);
      expect((await read()).gpu).toBeNull();
    }
    expect(nvidiaSmiSpawns()).toHaveLength(1);
  });

  it("asks a failing nvidia-smi (binary there, no driver) once a minute, not on every poll", async () => {
    h.answer(Object.assign(new Error("NVIDIA-SMI has failed"), { code: 9 }));

    for (const ms of [0, 3_000, 6_000, 30_000, 59_000]) {
      at(ms);
      expect((await read()).gpu).toBeNull();
    }
    expect(nvidiaSmiSpawns()).toHaveLength(1);

    // Not latched for good: a driver that comes back is read again.
    h.answer("7, 45");
    at(60_001);
    expect((await read()).gpu).toEqual({ usage: 7 });
    expect(nvidiaSmiSpawns()).toHaveLength(2);
  });
});
