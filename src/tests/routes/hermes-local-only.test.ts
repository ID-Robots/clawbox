import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Local-only mode on the Hermes edition (TASK-3993), through its own route and
 * over real files: ClawBox's store, Hermes' config.yaml and job store, and the
 * managed layer. Only Hermes itself is stood in for — `hermes config get` as it
 * answers on a box (the layer laid over config.yaml) and `hermes cron edit`.
 */

type Json = Record<string, unknown>;

const box = vi.hoisted(() => {
  // Before any import: config-store and hermes-env read these when they load.
  const root = `${process.env.TMPDIR || "/tmp"}/clawbox-hermes-local-only-${process.pid}`;
  process.env.CLAWBOX_ROOT = root;
  process.env.CLAWBOX_EDITION = "hermes";
  process.env.HERMES_HOME = `${root}/hermes`;
  process.env.CLAWBOX_HERMES_MANAGED_LINK = `${root}/etc-hermes`;
  return {
    root,
    /** A Hermes that ignores the managed layer, a dashboard that stays down, a job that will not be edited. */
    ignoresLayer: false,
    dashboard: "restarted" as string,
    stuckJob: "",
    bounces: 0,
    /** Runs at a dashboard restart, the last step of a switch-on. */
    onBounce: null as null | (() => void),
    /** Runs at each `hermes cron edit`. */
    onCronEdit: null as null | (() => void),
    /** The gateway `hermes chat` starts by itself, which is no service: "", "running", "stuck" or "restarted". */
    gateway: "",
    /** False for a caller with no session of the owner's: the assistant's own token. */
    owner: true,
    /** Whether the lock was stored at each run of the channel voice-note rule. */
    speechRule: [] as boolean[],
  };
});

const CONFIG = path.join(box.root, "hermes/config.yaml");
const ROLE_CONFIG = path.join(box.root, "hermes/profiles/coder/config.yaml");
const JOBS = path.join(box.root, "hermes/cron/jobs.json");
const LAYER = path.join(box.root, "data/hermes-managed/config.yaml");
const GUARD = path.join(box.root, "hermes/plugins/clawbox_spend_cap/__init__.py");
const ROLE_PLUGINS = path.join(box.root, "hermes/profiles/coder/plugins");

function merged(base: unknown, over: unknown): unknown {
  if (!base || !over || typeof base !== "object" || typeof over !== "object" || Array.isArray(base) || Array.isArray(over)) return over;
  const out: Json = { ...(base as Json) };
  for (const [key, value] of Object.entries(over)) out[key] = key in out ? merged(out[key], value) : value;
  return out;
}

/** What Hermes runs on: a profile's config.yaml with the managed layer over it. */
function effective(file = CONFIG): Record<string, Json> {
  const own = yaml.load(fs.readFileSync(file, "utf-8"));
  const layer = !box.ignoresLayer && fs.existsSync(LAYER) ? yaml.load(fs.readFileSync(LAYER, "utf-8")) : {};
  return merged(own, layer) as Record<string, Json>;
}

vi.mock("@/lib/hermes-cli", () => ({
  runHermesCli: async (args: string[], opts: { env?: Record<string, string> } = {}) => {
    const done = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const refused = { code: 1, stdout: "", stderr: "no" };
    if (args[0] === "config" && args[1] === "get") {
      const value = args[2].split(".").reduce<unknown>((at, key) => (at as Json | undefined)?.[key], effective());
      if (value === undefined) return refused;
      return done(args.includes("--json") ? JSON.stringify(value) : String(value));
    }
    if (args[0] === "config" && args[1] === "set") {
      // Hermes refuses a key the managed layer holds.
      if (fs.existsSync(LAYER) && args[2] in (yaml.load(fs.readFileSync(LAYER, "utf-8")) as Json)) return refused;
      fs.writeFileSync(CONFIG, yaml.dump({ ...(yaml.load(fs.readFileSync(CONFIG, "utf-8")) as Json), [args[2]]: JSON.parse(args[3]) }));
      return done();
    }
    if (args[0] === "gateway" && args[1] === "status") return done(box.gateway ? "✓ Gateway is running (PID: 42)" : "✗ Gateway is not running");
    if (args.join(" ") === "gateway restart --detach --yes" && box.gateway === "running") {
      box.gateway = "restarted";
      return done();
    }
    if (args[0] === "cron" && args[1] === "edit") {
      box.onCronEdit?.();
      const file = path.join(opts.env?.HERMES_HOME ?? "", "cron/jobs.json");
      const store = JSON.parse(fs.readFileSync(file, "utf-8")) as { jobs: Json[] };
      const job = store.jobs.find((row) => row.id === args[2]);
      if (!job || job.id === box.stuckJob) return refused;
      if (args.includes("--unpin")) Object.assign(job, { model: null, provider: null });
      if (args.includes("--model")) job.model = args[args.indexOf("--model") + 1];
      if (args.includes("--provider")) job.provider = args[args.indexOf("--provider") + 1];
      fs.writeFileSync(file, JSON.stringify(store));
      return done();
    }
    return refused;
  },
}));
vi.mock("@/lib/hermes-dashboard-control", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-dashboard-control")>()),
  bounceHermesDashboard: async () => {
    box.bounces += 1;
    box.onBounce?.();
    return box.dashboard;
  },
}));
vi.mock("@/lib/openclaw-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openclaw-config")>()),
  gatewayIsAbsent: () => true,
  openclawIsAbsent: () => true,
}));

vi.mock("@/lib/stt-channel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stt-channel")>()),
  reconcileHermesChannelAudio: async () => {
    const store = JSON.parse(fs.readFileSync(path.join(box.root, "data/config.json"), "utf-8")) as Json;
    box.speechRule.push(store.ai_cloud_lock !== undefined);
    return true;
  },
}));

vi.mock("@/lib/owner-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/owner-session")>()),
  hasOwnerSession: async () => box.owner,
}));

import { GET, POST } from "@/app/setup-api/local-ai/exclusive/route";
import { readCloudAiLock, writeCloudAiLock } from "@/lib/ai-cloud-lock";
import { getAll, setMany } from "@/lib/config-store";
import { replaceAutoFallbacks } from "@/lib/hermes-auto-fallbacks";
import { queueHermesConfigWrite } from "@/lib/hermes-config-yaml";
import { withLocalAiTransitionLock } from "@/lib/local-ai-transition-lock";
import { followHermesLocalOnly, hermesLocalOnlyModel } from "@/lib/hermes-local-only";

const OWN = `# the owner's own notes
model:
  provider: clawai
  default: deepseek-v4-flash
providers:
  clawai:
    base_url: https://clawbox.com/api/ai
    api_key: claw_test
fallback_providers:
  - provider: openrouter
    model: some/cloud-model
auxiliary:
  vision:
    provider: clawai
    model: deepseek-v4-flash
  title_generation:
    provider: clawai
    model: deepseek-v4-flash
delegation:
  provider: anthropic
  model: claude-sonnet-5-6
tts:
  provider: openai
  openai:
    base_url: https://clawbox.com/api/ai
plugins:
  enabled:
    - clawbox_spend_cap
`;
const ROLE = "model:\n  provider: anthropic\n  default: claude-opus-5-6\nplugins:\n  enabled:\n    - clawbox_spend_cap\n";
const PINNED = { id: "brief", name: "Brief", model: "claude-sonnet-5-6", provider: "anthropic" };
const FOLLOWS = { id: "plain", name: "Plain", model: null, provider: null };
const LOCAL = "gemma4-e2b-it-q4_0";

const jobs = () => (JSON.parse(fs.readFileSync(JOBS, "utf-8")) as { jobs: Json[] }).jobs;
const post = (enabled: boolean) => POST(new Request("http://localhost/setup-api/local-ai/exclusive", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ enabled }),
}));
const claimed = async () => (await (await GET()).json()).enabled;

/** Everything the switch may touch, to compare a box before and after. */
const snapshot = async () => ({ config: fs.readFileSync(CONFIG, "utf-8"), jobs: jobs(), layer: fs.existsSync(LAYER), store: await getAll() });

beforeEach(async () => {
  fs.rmSync(box.root, { recursive: true, force: true });
  for (const dir of ["data", "hermes/cron", "hermes/profiles/coder", "hermes/plugins/clawbox_spend_cap"]) fs.mkdirSync(path.join(box.root, dir), { recursive: true });
  fs.writeFileSync(CONFIG, OWN);
  fs.writeFileSync(ROLE_CONFIG, ROLE);
  fs.writeFileSync(JOBS, JSON.stringify({ jobs: [PINNED, FOLLOWS] }));
  fs.copyFileSync(path.resolve(__dirname, "../../../scripts/hermes-plugins/clawbox_spend_cap/__init__.py"), GUARD);
  fs.symlinkSync(path.join(box.root, "hermes/plugins"), ROLE_PLUGINS);
  fs.symlinkSync(path.join(box.root, "data/hermes-managed"), path.join(box.root, "etc-hermes"));
  Object.assign(box, { ignoresLayer: false, dashboard: "restarted", stuckJob: "", bounces: 0, onBounce: null, onCronEdit: null, gateway: "", owner: true, speechRule: [] });
  await setMany({ local_ai_configured: true, local_ai_provider: "llamacpp", local_ai_model: `llamacpp/${LOCAL}` });
});
afterAll(() => fs.rmSync(box.root, { recursive: true, force: true }));

describe("switching Local-only on and off on Hermes", () => {
  it("saves the provider and model, applies the box's own everywhere, and restores them", async () => {
    const before = await snapshot();
    const owned = effective();

    const on = await post(true);
    expect(await on.json()).toEqual({ enabled: true });
    expect(await claimed()).toBe(true);
    expect((await readCloudAiLock()).locked).toBe(true);
    expect((await getAll()).local_only_hermes_primary).toBe("clawai/deepseek-v4-flash");

    // The owner's profile and a role's own one: one model, and no way off it.
    for (const file of [CONFIG, ROLE_CONFIG]) {
      const now = effective(file);
      expect(now.model).toMatchObject({ provider: "clawlocal", default: LOCAL, base_url: "" });
      expect(now.providers.clawlocal).toMatchObject({ base_url: expect.stringContaining("/setup-api/local-ai/llamacpp/v1") });
      expect(now.fallback_providers).toEqual([]);
      for (const task of ["vision", "title_generation", "side_question"]) {
        expect(now.auxiliary[task]).toMatchObject({ provider: "clawlocal", model: LOCAL, base_url: "", fallback_chain: [] });
      }
      expect(now.delegation).toMatchObject({ provider: "", model: "", fallback_providers: [] });
      // `local` from a layer is no choice to Hermes, which then takes any cloud it holds a speech key for.
      expect(now.stt).toMatchObject({ provider: "clawbox", providers: { clawbox: { type: "command", command: expect.stringMatching(/ \S+\/scripts\/hermes-stt\.mjs http:\/\/127\.0\.0\.1:\d+ \{input_path\}$/) } } });
      expect(now.tts.provider).toBe("clawbox-local");
      expect([now.image_gen.provider, now.video_gen.provider]).toEqual(["off-in-local-only-mode", "off-in-local-only-mode"]);
    }
    expect(jobs()).toEqual([{ ...PINNED, model: null, provider: null }, FOLLOWS]);
    // Open conversations let go of the client they started with.
    expect(box.bounces).toBe(1);
    expect(fs.statSync(LAYER).mode & 0o777).toBe(0o600);

    const off = await post(false);
    expect(await off.json()).toEqual({ enabled: false });
    expect(await claimed()).toBe(false);
    expect(effective()).toEqual(owned);
    expect(await snapshot()).toEqual(before);
    // A web-server start under the lock may have moved voice notes: the rule runs again once it is gone.
    expect(box.speechRule).toEqual([false]);
  });

  it("gives the saved provider and model back when they were changed while the mode was on", async () => {
    await post(true);
    fs.writeFileSync(CONFIG, OWN.replace("provider: clawai\n  default: deepseek-v4-flash", `provider: clawlocal\n  default: ${LOCAL}`));
    await post(false);
    expect(fs.readFileSync(CONFIG, "utf-8")).toBe(OWN);
  });

  /** Hermes' `save_config` as the pinned one has it: every leaf the layer holds goes, its blocks stay behind empty. */
  const without = (own: unknown, held: Json): Json => Object.fromEntries(Object.entries(own as Json).flatMap(([key, value]) => {
    const over = held[key];
    if (over === undefined) return [[key, value]];
    const nested = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
    return nested(over) && nested(value) ? [[key, without(value, over as Json)]] : [];
  }));
  const save = (file: string, extra: Json = {}) => {
    const held = yaml.load(fs.readFileSync(LAYER, "utf-8")) as Json;
    fs.writeFileSync(file, yaml.dump({ ...without(merged(yaml.load(fs.readFileSync(file, "utf-8")), held), held), ...extra }));
  };

  it("gives back what Hermes drops from a config.yaml it saves while the mode is on", async () => {
    const owned = effective();
    const ownedRole = effective(ROLE_CONFIG);
    await post(true);
    save(CONFIG, { display: { skin: "mono" } });
    save(ROLE_CONFIG);
    expect(fs.readFileSync(CONFIG, "utf-8")).not.toContain("some/cloud-model");
    await post(false);

    expect(effective()).toEqual({ ...owned, display: { skin: "mono" } });
    expect(effective(ROLE_CONFIG)).toEqual(ownedRole);
    // Nothing else changed in this one: it is the file it was, comments and all.
    expect(fs.readFileSync(ROLE_CONFIG, "utf-8")).toBe(ROLE);
  });

  it("stays on, with everything still saved, when the settings cannot be given back", async () => {
    await post(true);
    save(ROLE_CONFIG);
    fs.chmodSync(path.dirname(ROLE_CONFIG), 0o500);
    const res = await post(false);
    fs.chmodSync(path.dirname(ROLE_CONFIG), 0o700);
    expect(res.status).toBe(500);
    expect([await claimed(), (await readCloudAiLock()).locked]).toEqual([true, true]);
    expect((await post(false)).status).toBe(200);
    expect(fs.readFileSync(ROLE_CONFIG, "utf-8")).toBe(ROLE);
  });

  it("stays on, whole, when ClawBox's store cannot take the switch-off", async () => {
    await post(true);
    const tmp = path.join(box.root, "data/config.json.tmp");
    fs.mkdirSync(tmp);
    const res = await post(false);
    fs.rmdirSync(tmp);
    expect(res.status).toBe(500);
    expect([await claimed(), fs.existsSync(LAYER), (await readCloudAiLock()).locked]).toEqual([true, true, true]);
    // On the box's model again, or the mode would refuse its runs.
    expect(jobs()[0]).toMatchObject({ id: "brief", model: null, provider: null });
    expect((await post(false)).status).toBe(200);
    expect(await claimed()).toBe(false);
    expect(jobs()).toEqual([PINNED, FOLLOWS]);
  });

  it("says the mode may still be on when a failed switch-on cannot be stored either", async () => {
    const tmp = path.join(box.root, "data/config.json.tmp");
    Object.assign(box, { dashboard: "failed", onBounce: () => fs.mkdirSync(tmp) });
    const failed = await post(true);
    fs.rmdirSync(tmp);
    expect([failed.status, (await failed.json()).error]).toEqual([500, expect.stringContaining("may still be on")]);
    expect([await claimed(), fs.existsSync(LAYER)]).toEqual([true, true]);
    expect((await post(false)).status).toBe(200);
    expect(fs.readFileSync(CONFIG, "utf-8")).toBe(OWN);
    expect(jobs()).toEqual([PINNED, FOLLOWS]);
  });

  it("does not repair the local model in Hermes in the middle of a switch", async () => {
    const { GET: models } = await import("@/app/setup-api/hermes/models/route");
    let end = () => {};
    const switching = withLocalAiTransitionLock(() => new Promise<void>((done) => { end = done; }));
    const read = models(new Request("http://localhost/setup-api/hermes/models"));
    await new Promise((done) => setTimeout(done, 200));
    expect(effective().providers.clawlocal).toBeUndefined();
    end();
    await Promise.all([switching, read]);
    expect(effective().providers.clawlocal).toMatchObject({ api_mode: "openai" });
  });

  it("keeps the only copy of dropped settings when a failed switch-on cannot give them back", async () => {
    const roleDir = path.dirname(ROLE_CONFIG);
    box.dashboard = "failed";
    box.onBounce = () => {
      save(ROLE_CONFIG);
      fs.chmodSync(roleDir, 0o500);
    };
    const failed = await post(true);
    expect(failed.status).toBe(500);
    expect((await failed.json()).error).toMatch(/not back yet.*Brief \(claude-sonnet-5-6\)/);
    expect([await claimed(), fs.existsSync(LAYER)]).toEqual([false, false]);
    // Still impossible: nothing is saved over the copy.
    expect((await post(true)).status).toBe(500);
    fs.chmodSync(roleDir, 0o700);
    expect(fs.readFileSync(ROLE_CONFIG, "utf-8")).not.toBe(ROLE);
    Object.assign(box, { dashboard: "restarted", onBounce: null });
    expect((await post(true)).status).toBe(200);
    expect(fs.readFileSync(ROLE_CONFIG, "utf-8")).toBe(ROLE);
    await post(false);
    expect(jobs()).toEqual([PINNED, FOLLOWS]);
  });

  it("keeps a job's own model until the job has it back", async () => {
    Object.assign(box, { dashboard: "failed", onBounce: () => { box.stuckJob = "brief"; } });
    expect((await (await post(true)).json()).error).toContain("Brief (claude-sonnet-5-6)");
    expect(jobs()[0].model).toBeNull();
    Object.assign(box, { dashboard: "restarted", onBounce: null, stuckJob: "" });
    await post(true);
    box.stuckJob = "brief";
    await post(false);
    box.stuckJob = "";
    // The box may be on OpenClaw in between, whose switch saves its sessions and clears them again.
    await setMany({ local_only_saved_session_overrides: {} });
    await setMany({ local_only_saved_session_overrides: undefined });
    // The switch is off; switching it off again tries what is left.
    await post(false);
    expect(jobs()).toEqual([PINNED, FOLLOWS]);
    expect((await getAll()).local_only_hermes_jobs).toBeUndefined();
  });

  it("leaves a cloud AI lock it did not set alone", async () => {
    await writeCloudAiLock({ locked: true, pinned: false });
    await post(false);
    expect((await readCloudAiLock()).locked).toBe(true);
    // Nor through a whole round of the mode, one of them switched on twice.
    for (const ons of [1, 2]) {
      for (let i = 0; i < ons; i++) expect((await post(true)).status).toBe(200);
      expect((await post(false)).status).toBe(200);
      expect([await claimed(), (await readCloudAiLock()).locked]).toEqual([false, true]);
    }
    await writeCloudAiLock({ locked: false, pinned: false });
    await post(true);
    await post(false);
    expect((await readCloudAiLock()).locked).toBe(false);
  });

  it("gives settings back after a config.yaml write already under way, not under it", async () => {
    await post(true);
    save(CONFIG);
    const other = queueHermesConfigWrite(async () => {
      const read = fs.readFileSync(CONFIG, "utf-8");
      await new Promise((done) => setTimeout(done, 300));
      fs.writeFileSync(CONFIG, `${read}display:\n  skin: mono\n`);
    });
    await Promise.all([other, post(false)]);
    expect(effective()).toEqual({ ...(yaml.load(OWN) as Json), display: { skin: "mono" } });
  });

  it("switches off over a saved copy that was never readable", async () => {
    // A member of staff's: it is written anew, plugins included, before each of their turns.
    const staff = path.join(box.root, "hermes/profiles/clawbox-staff-ivan/config.yaml");
    fs.mkdirSync(path.dirname(staff));
    fs.writeFileSync(staff, "model: [");
    expect((await post(true)).status).toBe(200);
    fs.writeFileSync(staff, ROLE);
    expect((await post(false)).status).toBe(200);
    expect(fs.readFileSync(staff, "utf-8")).toBe(ROLE);
  });

  it.each([
    ["saved-configs.json", '{"/hermes/config.yam'],
    ["saved-configs.json", "null"],
    ["saved-configs.json", '{"/hermes/config.yaml":null}'],
    ["config.yaml", '{"model":{"provider"'],
    ["config.yaml", "null"],
  ])("is not stuck on a damaged %s: %s", async (name, text) => {
    const file = path.join(path.dirname(LAYER), name);
    await post(true);
    // The copy is whole when only the layer is damaged: what Hermes dropped still comes back.
    if (name === "config.yaml") save(CONFIG);
    fs.writeFileSync(file, text);
    expect((await post(false)).status).toBe(200);
    expect([await claimed(), (await readCloudAiLock()).locked, jobs()]).toEqual([false, false, [PINNED, FOLLOWS]]);
    expect(effective()).toEqual(yaml.load(OWN));
  });

  it("keeps the saved settings while the layer that says what to give back cannot be read", async () => {
    await post(true);
    save(ROLE_CONFIG);
    fs.renameSync(LAYER, `${LAYER}.aside`);
    fs.mkdirSync(LAYER);
    expect((await post(false)).status).toBe(500);
    fs.rmdirSync(LAYER);
    fs.renameSync(`${LAYER}.aside`, LAYER);
    expect((await post(false)).status).toBe(200);
    expect(fs.readFileSync(ROLE_CONFIG, "utf-8")).toBe(ROLE);
  });

  it("gives back what Hermes drops while the switch-off is on its way", async () => {
    await post(true);
    box.onCronEdit = () => save(CONFIG);
    expect((await post(false)).status).toBe(200);
    expect(fs.readFileSync(CONFIG, "utf-8")).toBe(OWN);
  });

  it("changes nothing while the profiles cannot be listed: one left out would have no saved copy", async () => {
    const before = await snapshot();
    fs.chmodSync(path.join(box.root, "hermes/profiles"), 0);
    const { status } = await post(true);
    fs.chmodSync(path.join(box.root, "hermes/profiles"), 0o755);
    expect([status, await snapshot()]).toEqual([500, before]);
  });

  it("takes the switch from the owner only", async () => {
    box.owner = false;
    expect((await post(true)).status).toBe(403);
    expect(await claimed()).toBe(false);
    box.owner = true;
    await post(true);
    box.owner = false;
    expect((await post(false)).status).toBe(403);
    expect([await claimed(), (await readCloudAiLock()).locked]).toEqual([true, true]);
  });

  it("does not switch on under a harness change", async () => {
    const { claimSwap, releaseSwap } = await import("@/lib/harness-swap");
    await claimSwap("openclaw", async () => false);
    const res = await post(true);
    releaseSwap();
    expect([res.status, (await res.json()).code]).toEqual([409, "harness_swap_running"]);
    expect((await readCloudAiLock()).locked).toBe(false);
  });

  it("names a scheduled job that did not get its model back, and passes over one that is gone", async () => {
    await post(true);
    box.stuckJob = "brief";
    expect((await (await post(false)).json()).warning).toContain("Brief (claude-sonnet-5-6)");
    box.stuckJob = "";
    fs.writeFileSync(JOBS, JSON.stringify({ jobs: [PINNED] }));
    await post(true);
    fs.writeFileSync(JOBS, JSON.stringify({ jobs: [] }));
    expect(await (await post(false)).json()).toEqual({ enabled: false });
  });

  it("restarts the gateway a terminal chat left running, too", async () => {
    box.gateway = "running";
    expect(await (await post(true)).json()).toEqual({ enabled: true });
    expect(box.gateway).toBe("restarted");
  });

  it.each([
    ["Hermes does not take the box's model", { ignoresLayer: true }],
    ["a scheduled job keeps its model", { stuckJob: "brief" }],
    ["Hermes does not restart", { dashboard: "failed" }],
    ["a gateway without a service does not restart", { gateway: "stuck" }],
  ])("rolls a failed switch back whole: %s", async (_name, fault) => {
    const before = await snapshot();
    Object.assign(box, fault);
    const res = await post(true);
    expect(res.status).toBe(500);
    expect(await claimed()).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it("changes nothing on a box that cannot be switched", async () => {
    const refuse = async (status: number, code?: string) => {
      const before = await snapshot();
      const res = await post(true);
      expect(res.status).toBe(status);
      expect((await res.json()).code).toBe(code);
      expect(await snapshot()).toEqual(before);
    };
    // A job sent to an address of its own cannot be moved by unpinning it.
    fs.writeFileSync(JOBS, JSON.stringify({ jobs: [{ ...FOLLOWS, base_url: "https://ai.example.com/v1" }] }));
    await refuse(409, "job_has_own_address");
    // Without the plugin nothing would hold a chat pinned to a cloud model.
    fs.writeFileSync(JOBS, JSON.stringify({ jobs: [FOLLOWS] }));
    fs.renameSync(GUARD, `${GUARD}.away`);
    await refuse(409, "guard_missing");
    fs.renameSync(`${GUARD}.away`, GUARD);
    // Another plugin's name, or a list Hermes reads as none because it is text.
    for (const enabled of ["\n    - clawbox_spend_cap_old", ` '["clawbox_spend_cap"]'`]) {
      fs.writeFileSync(CONFIG, OWN.replace("\n    - clawbox_spend_cap", enabled));
      await refuse(409, "guard_missing");
    }
    fs.writeFileSync(CONFIG, OWN);
    // A profile made by hand has no plugins, or a config that is no copy.
    fs.rmSync(ROLE_PLUGINS);
    await refuse(409, "guard_missing");
    expect((await (await post(true)).json()).error).toContain('"coder"');
    fs.symlinkSync(path.join(box.root, "hermes/plugins"), ROLE_PLUGINS);
    for (const config of ["model:\n  default: x\n", "model: ["]) {
      fs.writeFileSync(ROLE_CONFIG, config);
      await refuse(409, "guard_missing");
    }
    fs.writeFileSync(ROLE_CONFIG, ROLE);
    // Somebody's own /etc/hermes, or a box not updated yet.
    fs.rmSync(path.join(box.root, "etc-hermes"));
    await refuse(409, "update_required");
    await setMany({ local_ai_model: undefined });
    await refuse(400);
  });

  it("never claims to be on with the lock or the layer missing, and switches on again from there", async () => {
    await post(true);
    fs.rmSync(LAYER);
    expect(await claimed()).toBe(false);
    for (const model of [undefined, "", 42]) {
      fs.writeFileSync(LAYER, JSON.stringify({ model: { provider: "clawlocal", default: model } }));
      expect(await claimed()).toBe(false);
    }
    await post(true);
    expect(await claimed()).toBe(true);
    await writeCloudAiLock({ locked: false, pinned: false });
    expect(await claimed()).toBe(false);
    await post(true);
    // What the FIRST switch-on saved is what comes back.
    await post(false);
    expect(jobs()).toEqual([PINNED, FOLLOWS]);
    expect((await readCloudAiLock()).locked).toBe(false);
  });

  it("ignores what OpenClaw's half left behind when the box changed edition", async () => {
    await setMany({ local_only_mode: true, local_only_saved_primary: "deepseek/deepseek-v4-flash", local_only_saved_session_overrides: { "sqlite:main": {} } });
    expect(await claimed()).toBe(false);
    await post(true);
    await post(false);
    expect(fs.readFileSync(CONFIG, "utf-8")).toBe(OWN);
  });

  it("keeps an organisation's pinned lock", async () => {
    await writeCloudAiLock({ locked: true, pinned: true });
    await post(true);
    const res = await post(false);
    expect(res.status).toBe(409);
    expect(await claimed()).toBe(true);
    expect(await readCloudAiLock()).toEqual({ locked: true, pinned: true });
  });

  it("follows the owner to another on-box model", async () => {
    await followHermesLocalOnly({ provider: "ollama", model: "qwen3" });
    expect(fs.existsSync(LAYER)).toBe(false);
    await post(true);
    await followHermesLocalOnly({ provider: "ollama", model: "qwen3" });
    expect(await hermesLocalOnlyModel()).toBe("qwen3");
    expect(effective().auxiliary.vision).toMatchObject({ provider: "clawlocal", model: "qwen3" });
    await post(false);
    expect(effective().model).toMatchObject({ provider: "clawai", default: "deepseek-v4-flash" });
  });

  it.each([false, true])("leaves the backup list ClawBox wrote on the model the box has now (Hermes saves meanwhile: %s)", async (saves) => {
    const list = (model: string) => [{ provider: "clawlocal", model }];
    fs.writeFileSync(CONFIG, yaml.dump({ ...(yaml.load(OWN) as Json), fallback_providers: list(LOCAL) }));
    await setMany({ hermes_auto_fallbacks: list(LOCAL) });
    await post(true);
    if (saves) save(CONFIG);
    // What saving another on-box model does.
    await setMany({ local_ai_model: "ollama/qwen3" });
    await replaceAutoFallbacks(list("qwen3"));
    await followHermesLocalOnly({ provider: "ollama", model: "qwen3" });
    await post(false);
    expect(effective().fallback_providers).toEqual(list("qwen3"));
    expect((await getAll()).hermes_auto_fallbacks).toEqual(list("qwen3"));
  });

  it("gives back the engine the box has now when Hermes dropped it after the owner changed it", async () => {
    const engine = (provider: string, models: string) => `  clawlocal:\n    base_url: http://127.0.0.1/setup-api/local-ai/${provider}/v1\n    models: ${models}\n`;
    fs.writeFileSync(CONFIG, OWN.replace("providers:\n", `providers:\n${engine("llamacpp", LOCAL)}`));
    await post(true);
    fs.writeFileSync(CONFIG, OWN.replace("providers:\n", `providers:\n${engine("ollama", "qwen3")}`));
    await followHermesLocalOnly({ provider: "ollama", model: "qwen3" });
    save(CONFIG);
    await post(false);
    expect(effective().providers.clawlocal).toMatchObject({ base_url: expect.stringContaining("/local-ai/ollama/v1"), models: "qwen3" });
    expect(effective().providers.clawai).toBeDefined();
  });

  it.each([false, true])("gives an owner who was on the box's model already the one the box has now (Hermes saves meanwhile: %s)", async (saves) => {
    fs.writeFileSync(CONFIG, OWN.replace("provider: clawai\n  default: deepseek-v4-flash", `provider: clawlocal\n  default: ${LOCAL}`));
    await post(true);
    await followHermesLocalOnly({ provider: "ollama", model: "qwen3" });
    if (saves) box.onCronEdit = () => save(CONFIG);
    await post(false);
    expect(effective().model).toMatchObject({ provider: "clawlocal", default: "qwen3" });
  });
});

describe("with the mode on", () => {
  beforeEach(async () => {
    await post(true);
  });

  const request = (url: string, body: Json) => new Request(`http://localhost${url}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  it("refuses every Hermes path to a cloud AI provider", async () => {
    vi.doMock("@/app/setup-api/hermes/oauth/shared", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@/app/setup-api/hermes/oauth/shared")>()),
      ownerGate: async () => null,
    }));
    const paths: [string, () => Promise<{ POST: (request: Request) => Promise<Response> }>, Json][] = [
      ["/setup-api/hermes/models", () => import("@/app/setup-api/hermes/models/route"), { provider: "clawai", model: "deepseek-v4-flash" }],
      ["/setup-api/hermes/clawai", () => import("@/app/setup-api/hermes/clawai/route"), {}],
      ["/setup-api/hermes/provider-key", () => import("@/app/setup-api/hermes/provider-key/route"), { provider: "anthropic", apiKey: "sk-ant-placeholder" }],
      ["/setup-api/hermes/oauth/start", () => import("@/app/setup-api/hermes/oauth/start/route"), { providerId: "anthropic" }],
    ];
    for (const [url, load, body] of paths) {
      const res = await (await load()).POST(request(url, body));
      expect([url, res.status, (await res.json()).code]).toEqual([url, 409, "cloud_ai_locked"]);
    }
    const { resolveClawaiToken } = await import("@/lib/harness/credentials");
    expect(await resolveClawaiToken()).toBeNull();
  });

  // "unfinished": a power cut came before the layer was there, and the switch shows off.
  it.each(["on", "unfinished"])("does not leave the mode standing without its model, or on the other harness (%s)", async (state) => {
    if (state === "unfinished") fs.rmSync(LAYER);
    const { POST: localAi } = await import("@/app/setup-api/local-ai/route");
    const off = await localAi(request("/setup-api/local-ai", { action: "disable" }));
    expect([off.status, (await off.json()).code]).toEqual([409, "local_only_mode"]);
    const { preflightSwap } = await import("@/lib/harness-swap");
    const probes = { updateLocked: async () => false, codingRuns: async () => 0 };
    expect(await preflightSwap("openclaw", probes)).toMatchObject({ status: 409, code: "local_only_mode" });
    expect(await claimed()).toBe(state === "on");
    // The way out the refusal names.
    await post(true);
    await post(false);
    expect((await preflightSwap("openclaw", probes))?.code).not.toBe("local_only_mode");
  });
});
