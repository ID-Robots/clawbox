/**
 * ClawKeep at a trial ClawBox's claim (TASK-3381, src/lib/trial-defaults.ts
 * `connectTrialClawkeep`): the claim's own ClawKeep token stored, the daemon
 * pointed at the claim's portal, ClawKeep set up and auto-backup on at the
 * default slot and retention, armed — against the real ClawKeep files in a
 * temporary data directory and the real scheduler. A claim without the field
 * and a box without trial.env leave ClawKeep exactly as it is.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const trial = vi.hoisted(() => ({ isTrialBox: vi.fn() }));
const store = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@/lib/trial", () => trial);
vi.mock("@/lib/config-store", () => ({
  get: vi.fn(async (key: string) => store.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    store.set(key, value);
  }),
  getKnown: vi.fn(async (key: string) => ({ value: store.get(key), known: true })),
}));
// The other cards' modules: nothing here reaches them.
vi.mock("@/lib/clawai-cloud-defaults", () => ({}));
vi.mock("@/lib/clawai-cloud-embeddings", () => ({}));
vi.mock("@/lib/clawkeep-memory", () => ({ DEFAULT_MEMORY_SCHEDULE: { enabled: false, frequency: "daily", timeOfDay: "03:00", weekday: 0 } }));
vi.mock("@/lib/clawkeep-memory-scheduler", () => ({}));
vi.mock("@/lib/harness", () => ({}));
vi.mock("@/lib/harness/credentials", () => ({}));
vi.mock("@/lib/memory-embedder", () => ({}));
vi.mock("@/lib/memory-shard", () => ({}));
vi.mock("@/lib/memory-shard-state", () => ({}));
vi.mock("@/lib/openclaw-auth-ops", () => ({}));
vi.mock("@/lib/openclaw-config", () => ({}));
vi.mock("@/lib/voice-output", () => ({}));
vi.mock("@/lib/voice-reply", () => ({}));
// The owner's unpair route, as a signed-in browser on the box's own page.
vi.mock("@/lib/owner-session", () => ({ hasPersonSession: vi.fn(async () => true) }));
vi.mock("@/lib/same-origin", () => ({ isSameOriginRequest: () => true }));

const ROOT = path.join(os.tmpdir(), `clawbox-trial-clawkeep-${process.pid}-${Date.now()}`);
const DATA_DIR = path.join(ROOT, "clawkeep");
const CONFIG = path.join(DATA_DIR, "config.toml");
const TOKEN_FILE = path.join(DATA_DIR, "token");
const SCHEDULE_FILE = path.join(DATA_DIR, "schedule.json");
const CLAWKEEP_TOKEN = "claw_trialclawkeepplaceholder01";
const CLAIM = { clawkeepToken: CLAWKEEP_TOKEN, portalUrl: "https://portal.example/trial" };

let defaults: typeof import("@/lib/trial-defaults");
let clawkeep: typeof import("@/lib/clawkeep");
let scheduler: typeof import("@/lib/clawkeep-scheduler");

async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  let names: string[] = [];
  try {
    names = (await fs.readdir(DATA_DIR)).sort();
  } catch {
    return out;
  }
  for (const name of names) out[name] = await fs.readFile(path.join(DATA_DIR, name), "utf8").catch(() => "<dir>");
  return out;
}

beforeAll(async () => {
  process.env.CLAWKEEP_DATA_DIR = DATA_DIR;
  process.env.CLAWKEEP_CONFIG_PATH = CONFIG;
  defaults = await import("@/lib/trial-defaults");
  clawkeep = await import("@/lib/clawkeep");
  scheduler = await import("@/lib/clawkeep-scheduler");
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await fs.rm(DATA_DIR, { recursive: true, force: true });
  store.clear();
  trial.isTrialBox.mockResolvedValue(true);
});

afterEach(async () => {
  // Disarm whatever a case armed.
  await scheduler.refresh({ ...clawkeep.DEFAULT_SCHEDULE });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(async () => {
  delete process.env.CLAWKEEP_DATA_DIR;
  delete process.env.CLAWKEEP_CONFIG_PATH;
  await fs.rm(ROOT, { recursive: true, force: true });
});

describe("connectTrialClawkeep", () => {
  it("connects ClawKeep to the claim's portal on its own token, set up, with auto-backup on and armed", async () => {
    await expect(defaults.connectTrialClawkeep(CLAIM)).resolves.toBe("connected");

    // The daemon's portal is the claim's origin — never production.
    expect(await fs.readFile(CONFIG, "utf8")).toMatch(/^server = "https:\/\/portal\.example"$/m);
    expect(await fs.readFile(CONFIG, "utf8")).not.toContain("https://clawbox.com");
    // The token where a device-code pairing writes it, the owner's alone.
    expect(await fs.readFile(TOKEN_FILE, "utf8")).toBe(CLAWKEEP_TOKEN);
    expect((await fs.stat(TOKEN_FILE)).mode & 0o777).toBe(0o600);
    await expect(clawkeep.readToken()).resolves.toBe(CLAWKEEP_TOKEN);
    // Set up: the app opens on its dashboard, not the wizard.
    expect(store.get(clawkeep.CLAWKEEP_SETUP_CONFIG_KEY)).toBe(true);
    await expect(clawkeep.getClawKeepSetupComplete()).resolves.toBe(true);
    // Auto-backup on at ClawKeep's own default slot and retention, armed now.
    const saved = await clawkeep.readScheduleSnapshot();
    expect(saved.schedule).toEqual({ enabled: true, frequency: "daily", timeOfDay: "02:00", weekday: 0, retentionKeepLast: 10 });
    expect(saved.armedAtMs).toBeGreaterThan(0);
    expect(scheduler.nextRunAtMs()).toBe(clawkeep.computeNextRunMs(saved.schedule, new Date()));
    expect(scheduler.nextRunAtMs()).toBeGreaterThan(Date.now());
    // No passphrase is made up: the first run waits on the owner's.
    await expect(clawkeep.isEncryptionConfigured()).resolves.toBe(false);
  });

  it("changes nothing when the same claim is applied twice", async () => {
    await defaults.connectTrialClawkeep(CLAIM);
    const before = await snapshot();
    const stamps = await Promise.all([CONFIG, TOKEN_FILE, SCHEDULE_FILE].map(async (f) => (await fs.stat(f)).mtimeMs));
    const storeBefore = JSON.stringify([...store.entries()]);
    await new Promise((resolve) => setImmediate(resolve));

    await expect(defaults.connectTrialClawkeep(CLAIM)).resolves.toBe("connected");
    expect(await snapshot()).toEqual(before);
    expect(await Promise.all([CONFIG, TOKEN_FILE, SCHEDULE_FILE].map(async (f) => (await fs.stat(f)).mtimeMs))).toEqual(stamps);
    expect(JSON.stringify([...store.entries()])).toBe(storeBefore);
  });

  it("puts the token back when ClawBox AI's account-switch guard unpaired ClawKeep, and nothing else", async () => {
    await defaults.connectTrialClawkeep(CLAIM);
    const schedule = await fs.readFile(SCHEDULE_FILE, "utf8");
    // What the configure route does when a PREVIOUS ClawBox AI token differs.
    await clawkeep.unpairLocal({ clearStats: true });
    await expect(clawkeep.readToken()).resolves.toBeNull();

    await expect(defaults.connectTrialClawkeep(CLAIM)).resolves.toBe("connected");
    await expect(clawkeep.readToken()).resolves.toBe(CLAWKEEP_TOKEN);
    expect(await fs.readFile(SCHEDULE_FILE, "utf8")).toBe(schedule);
  });

  it("puts the token back after the sign-in task only when the save's account switch unpaired it, never after the owner's unpair or pairing", async () => {
    await defaults.connectTrialClawkeep(CLAIM);
    // The save's account-switch guard unpaired it: put back.
    let mark = defaults.clawkeepUnpairMark();
    await clawkeep.unpairLocal({ clearStats: true, accountSwitch: true });
    await expect(defaults.connectTrialClawkeep(CLAIM, { pairingOnly: true, afterAccountSwitchSince: mark })).resolves.toBe("connected");
    await expect(clawkeep.readToken()).resolves.toBe(CLAWKEEP_TOKEN);

    // Nothing unpaired since the task started: nothing to put back.
    mark = defaults.clawkeepUnpairMark();
    await expect(defaults.connectTrialClawkeep(CLAIM, { pairingOnly: true, afterAccountSwitchSince: mark })).resolves.toBe("none");

    // The owner unpaired while the task ran (the save's unpair too, or not): stays unpaired.
    mark = defaults.clawkeepUnpairMark();
    await clawkeep.unpairLocal({ clearStats: true, accountSwitch: true });
    await clawkeep.unpairLocal();
    await expect(defaults.connectTrialClawkeep(CLAIM, { pairingOnly: true, afterAccountSwitchSince: mark })).resolves.toBe("none");
    await expect(clawkeep.readToken()).resolves.toBeNull();

    // The save unpaired it and the owner paired another account since: theirs stays.
    await defaults.connectTrialClawkeep(CLAIM);
    mark = defaults.clawkeepUnpairMark();
    await clawkeep.unpairLocal({ clearStats: true, accountSwitch: true });
    await clawkeep.writeToken("claw_ownersotheraccount0001");
    await expect(defaults.connectTrialClawkeep(CLAIM, { pairingOnly: true, afterAccountSwitchSince: mark })).resolves.toBe("none");
    await expect(clawkeep.readToken()).resolves.toBe("claw_ownersotheraccount0001");
  });

  it("lets an owner's unpair that comes after the reconnect's guard land after its token write, never under it", async () => {
    await defaults.connectTrialClawkeep(CLAIM);
    const mark = defaults.clawkeepUnpairMark();
    await clawkeep.unpairLocal({ clearStats: true, accountSwitch: true });
    // The reconnect has a server to write: the owner unpairs while it does, the guard already passed.
    await fs.writeFile(CONFIG, `server = "https://other.example"\n`);
    const { POST: unpair } = await import("@/app/setup-api/clawkeep/unpair/route");
    const rename = fs.rename;
    let owner: Promise<Response> | null = null;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === CONFIG && !owner) {
        owner = unpair(new Request("http://localhost/setup-api/clawkeep/unpair", { method: "POST" }));
        let done = false;
        void owner.then(() => { done = true; });
        // Unserialized, the unpair ends here; serialized, it waits for the reconnect.
        for (let i = 0; i < 50 && !done; i += 1) await new Promise((resolve) => setImmediate(resolve));
      }
      return rename(from, to);
    });
    await expect(defaults.connectTrialClawkeep(CLAIM, { pairingOnly: true, afterAccountSwitchSince: mark })).resolves.toBe("connected");
    expect(owner).not.toBeNull();
    expect((await owner!).status).toBe(200);
    await expect(clawkeep.readToken()).resolves.toBeNull();
  });

  it("keeps an auto-backup the owner switched off when the sign-in task's reconnect puts the token back", async () => {
    await defaults.connectTrialClawkeep(CLAIM);
    const off = { ...(await clawkeep.readScheduleSnapshot()).schedule, enabled: false };
    await clawkeep.writeSchedule(off);
    await scheduler.refresh(off);
    await clawkeep.unpairLocal({ clearStats: true });

    await expect(defaults.connectTrialClawkeep(CLAIM, { pairingOnly: true })).resolves.toBe("connected");
    await expect(clawkeep.readToken()).resolves.toBe(CLAWKEEP_TOKEN);
    expect((await clawkeep.readScheduleSnapshot()).schedule.enabled).toBe(false);
    expect(scheduler.nextRunAtMs()).toBe(0);
  });

  it("never replaces a schedule it cannot read, and answers failed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await fs.mkdir(DATA_DIR, { recursive: true });
    const unreadable = `{"enabled": true, "frequency": "weekly"`;
    await fs.writeFile(SCHEDULE_FILE, unreadable);
    await expect(defaults.connectTrialClawkeep(CLAIM)).resolves.toBe("failed");
    expect(warn).toHaveBeenCalledWith("[trial-defaults] ClawKeep could not be connected:", "schedule_unreadable");
    expect(await fs.readFile(SCHEDULE_FILE, "utf8")).toBe(unreadable);
    expect(scheduler.nextRunAtMs()).toBe(0);
  });

  it("leaves an auto-backup that is already on as it is", async () => {
    await clawkeep.writeSchedule({ enabled: true, frequency: "weekly", timeOfDay: "04:30", weekday: 3, retentionKeepLast: 4 });
    await expect(defaults.connectTrialClawkeep(CLAIM)).resolves.toBe("connected");
    expect((await clawkeep.readScheduleSnapshot()).schedule).toEqual({ enabled: true, frequency: "weekly", timeOfDay: "04:30", weekday: 3, retentionKeepLast: 4 });
  });

  it("leaves ClawKeep exactly as it is for a claim without a ClawKeep token", async () => {
    await expect(defaults.connectTrialClawkeep({ portalUrl: CLAIM.portalUrl })).resolves.toBe("none");
    await expect(defaults.connectTrialClawkeep({ clawkeepToken: "", portalUrl: CLAIM.portalUrl })).resolves.toBe("none");
    expect(await snapshot()).toEqual({});
    expect(store.size).toBe(0);
    expect(scheduler.nextRunAtMs()).toBe(0);
  });

  it("physical twin: without trial.env ClawKeep is untouched, the token ignored", async () => {
    trial.isTrialBox.mockResolvedValue(false);
    await expect(defaults.connectTrialClawkeep(CLAIM)).resolves.toBe("none");
    expect(await snapshot()).toEqual({});
    expect(store.size).toBe(0);
    expect(scheduler.nextRunAtMs()).toBe(0);
  });

  it("answers a failure without throwing, and never logs the token", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    // A token path that cannot be read: the pairing file is a directory.
    await fs.mkdir(TOKEN_FILE, { recursive: true });
    await expect(defaults.connectTrialClawkeep(CLAIM)).resolves.toBe("failed");
    expect(warn).toHaveBeenCalledWith("[trial-defaults] ClawKeep could not be connected:", "token_unreadable");
    const logged = JSON.stringify([...warn.mock.calls, ...log.mock.calls], (_k, v) => (v instanceof Error ? v.message : v));
    expect(logged).not.toContain(CLAWKEEP_TOKEN);
    expect(scheduler.nextRunAtMs()).toBe(0);
  });
});

describe("writeConfigServer", () => {
  it("sets the top-level server in place, keeping every other line", async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(CONFIG, `# mine\nserver = "https://clawbox.com" # pinned\n\n[openclaw]\nserver = "keep"\n`);
    await expect(clawkeep.writeConfigServer("https://portal.example/x")).resolves.toBe(true);
    expect(await fs.readFile(CONFIG, "utf8")).toBe(`# mine\nserver = "https://portal.example" # pinned\n\n[openclaw]\nserver = "keep"\n`);
    await expect(clawkeep.writeConfigServer("https://portal.example")).resolves.toBe(false);
  });

  it("recognises the quoted spellings of the key, and never adds a second one", async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(CONFIG, `"server" = "https://clawbox.com"\n[openclaw]\n`);
    await expect(clawkeep.writeConfigServer("https://portal.example")).resolves.toBe(true);
    expect(await fs.readFile(CONFIG, "utf8")).toBe(`"server" = "https://portal.example"\n[openclaw]\n`);
    await expect(clawkeep.writeConfigServer("https://portal.example")).resolves.toBe(false);
    await fs.writeFile(CONFIG, `'server' = 'https://clawbox.com'\n[openclaw]\n`);
    await expect(clawkeep.writeConfigServer("https://portal.example")).resolves.toBe(true);
    expect(await fs.readFile(CONFIG, "utf8")).toBe(`server = "https://portal.example"\n[openclaw]\n`);
  });

  it("replaces a value it would not edit in place whole, leaving valid TOML", async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(CONFIG, `server = """https://old.example"""\n[openclaw]\n`);
    await expect(clawkeep.writeConfigServer("https://portal.example")).resolves.toBe(true);
    expect(await fs.readFile(CONFIG, "utf8")).toBe(`server = "https://portal.example"\n[openclaw]\n`);
    await fs.writeFile(CONFIG, `server = "https://old\\u002eexample"\n`);
    await expect(clawkeep.writeConfigServer("https://portal.example")).resolves.toBe(true);
    expect(await fs.readFile(CONFIG, "utf8")).toBe(`server = "https://portal.example"\n`);
  });

  it("replaces a multi-line string value whole, through the line that closes it", async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(CONFIG, `# mine\nserver = """\nhttps://old.example"""\nschedule = "daily"\n[openclaw]\n`);
    await expect(clawkeep.writeConfigServer("https://portal.example")).resolves.toBe(true);
    expect(await fs.readFile(CONFIG, "utf8")).toBe(`# mine\nserver = "https://portal.example"\nschedule = "daily"\n[openclaw]\n`);
    await fs.writeFile(CONFIG, `server = '''\nhttps://old\n.example\n'''\n`);
    await expect(clawkeep.writeConfigServer("https://portal.example")).resolves.toBe(true);
    expect(await fs.readFile(CONFIG, "utf8")).toBe(`server = "https://portal.example"\n`);
    // An escaped \""" is a quote inside a basic string, not its close; a literal ''' string has no escapes.
    await fs.writeFile(CONFIG, `server = """\nhttps://old.example/\\"""still in string\nlast"""\nschedule = "daily"\n`);
    await expect(clawkeep.writeConfigServer("https://portal.example")).resolves.toBe(true);
    expect(await fs.readFile(CONFIG, "utf8")).toBe(`server = "https://portal.example"\nschedule = "daily"\n`);
    await fs.writeFile(CONFIG, `server = '''\nhttps://old.example\\'''\nschedule = "daily"\n`);
    await expect(clawkeep.writeConfigServer("https://portal.example")).resolves.toBe(true);
    expect(await fs.readFile(CONFIG, "utf8")).toBe(`server = "https://portal.example"\nschedule = "daily"\n`);
    // One never closed: no other line goes with it.
    await fs.writeFile(CONFIG, `server = """\nhttps://old.example\n[openclaw]\n`);
    await expect(clawkeep.writeConfigServer("https://portal.example")).resolves.toBe(true);
    expect(await fs.readFile(CONFIG, "utf8")).toBe(`server = "https://portal.example"\nhttps://old.example\n[openclaw]\n`);
  });

  it("adds one above the first table when there is none, and refuses a server that is not https", async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(CONFIG, `schedule = "daily"\n[openclaw]\nbinary = "openclaw"`);
    await expect(clawkeep.writeConfigServer("https://portal.example")).resolves.toBe(true);
    expect(await fs.readFile(CONFIG, "utf8")).toBe(`schedule = "daily"\nserver = "https://portal.example"\n[openclaw]\nbinary = "openclaw"`);
    await fs.writeFile(CONFIG, `schedule = "daily"`);
    await clawkeep.writeConfigServer("https://portal.example");
    expect(await fs.readFile(CONFIG, "utf8")).toBe(`schedule = "daily"\nserver = "https://portal.example"\n`);
    await expect(clawkeep.writeConfigServer("http://portal.example")).rejects.toThrow(/https/);
  });
});
