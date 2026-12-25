/**
 * Local-only mode on the Hermes edition (TASK-3993). SERVER ONLY.
 *
 * ON is the local-only AI lock (src/lib/ai-cloud-lock.ts), which every cloud
 * path of ClawBox asks, plus ONE file for Hermes itself: its managed config
 * layer (hermes_cli/managed_scope.py). Hermes reads that layer live, over every
 * profile's config.yaml, and refuses `hermes config set` on what it names. So
 * the box's model becomes the main model, every background task's, every
 * sub-agent's and every unpinned scheduled job's, with no fallback behind it —
 * and nobody's config.yaml is rewritten: OFF deletes the file and every setting
 * is what it was.
 *
 * What a layer cannot reach has its own answer: a scheduled job pinned to a
 * model is unpinned and pinned again by OFF, and a conversation pinned to a
 * cloud model is refused by the clawbox_spend_cap plugin before a model is
 * asked (the ClawBox chat moves it to the box's model instead). And Hermes drops
 * what the layer holds from a config.yaml it saves itself, so ON keeps a copy of
 * each one beside the layer and OFF gives back what is missing.
 *
 * `/etc/hermes`, where Hermes looks, is a link into data/ made by
 * scripts/setup-hermes-edition.sh. With the mode off it points at nothing,
 * which is Hermes' "no layer"; a factory reset clears it with data/.
 */

import fs from "fs/promises";
import { isDeepStrictEqual } from "util";
import yaml from "js-yaml";
import path from "@/lib/runtime-path";
import { AI_CLOUD_LOCK_KEY, isCloudAiLocked, readCloudAiLock, storedCloudAiLock, type StoredCloudAiLock } from "@/lib/ai-cloud-lock";
import { CONFIG_ROOT, DATA_DIR, get, setMany } from "@/lib/config-store";
import { runHermesCli } from "@/lib/hermes-cli";
import { invalidateHermesConfigCache } from "@/lib/hermes-config-cache";
import { hermesConfigPath, patchHermesConfig, resolveHermesConfigValue } from "@/lib/hermes-config-yaml";
import { bounceHermesDashboard } from "@/lib/hermes-dashboard-control";
import { HERMES_LOCAL_PROVIDER, type LocalAiProviderId } from "@/lib/hermes-local-ai";
import { invalidateModelOptions } from "@/lib/hermes-model-options";
import { SPEND_CAP_HERMES_PLUGIN } from "@/lib/hermes-staff-profile";
import { ensureHermesGateway, readHermesGatewayStatus } from "@/lib/hermes-telegram";
import { HERMES_LOCAL_TTS_PROVIDER } from "@/lib/hermes-tts";
import { hermesJobFiles } from "@/lib/job-alerts-sources";
import { getLocalAiOpenAiBaseUrl } from "@/lib/local-ai-runtime";
import { getLocalAiToken } from "@/lib/local-ai-token";
import { reconcileHermesChannelAudio } from "@/lib/stt-channel";

/** The keys OpenClaw's half of the switch keeps its state in (the exclusive route). */
const MODE_KEY = "local_only_mode";
const SAVED_PRIMARY_KEY = "local_only_saved_primary";
const SAVED_JOBS_KEY = "local_only_saved_session_overrides";

const LINK = process.env.CLAWBOX_HERMES_MANAGED_LINK || "/etc/hermes";
const LAYER_DIR = path.join(DATA_DIR, "hermes-managed");
const LAYER_FILE = path.join(LAYER_DIR, "config.yaml");
const SAVED_CONFIGS_FILE = path.join(LAYER_DIR, "saved-configs.json");

/** Background tasks Hermes runs without declaring them in its defaults. */
const UNDECLARED_TASKS = ["side_question", "plugin_side_question", "plugin_fork", "cache_warm", "kanban_estimator"];

/** A refusal the owner reads as it is; anything else thrown here is a fault. */
export class HermesLocalOnlyError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

interface LocalModel {
  provider: LocalAiProviderId;
  model: string;
}

interface PinnedJob {
  home: string;
  id: string;
  name: string;
  model: string;
  provider: string;
}

function localModelFrom(ref: unknown): LocalModel | null {
  const [, provider, model] = typeof ref === "string" ? /^(llamacpp|ollama)\/(.+)$/.exec(ref) ?? [] : [];
  return model ? { provider: provider as LocalAiProviderId, model } : null;
}

function layerFor({ provider, model }: LocalModel, tasks: Iterable<string>) {
  const noAddress = { base_url: "", api_key: "", api_mode: "" };
  // `[]`, not null: Hermes' merge ignores a null laid over a section.
  const task = { ...noAddress, provider: HERMES_LOCAL_PROVIDER, model, key_env: "", api_key_env: "", fallback_chain: [] };
  return {
    model: { ...noAddress, provider: HERMES_LOCAL_PROVIDER, default: model },
    providers: {
      [HERMES_LOCAL_PROVIDER]: { base_url: getLocalAiOpenAiBaseUrl(provider), api_key: getLocalAiToken(), api_mode: "openai", models: model },
    },
    fallback_providers: [],
    fallback_model: [],
    auxiliary: Object.fromEntries([...new Set([...tasks, ...UNDECLARED_TASKS])].map((name) => [name, task])),
    delegation: { ...noAddress, provider: "", model: "", backend: "default", fallback_providers: [] },
    cron: { model: "", model_provider: "" },
    memory: { provider: "" },
    // Not `local`: Hermes takes that name only from config.yaml itself, and from
    // here goes on to any cloud it holds a speech key for. The box's own route
    // (scripts/hermes-stt.mjs) reads the lock and says so when no engine is here.
    stt: {
      provider: "clawbox",
      providers: {
        clawbox: {
          type: "command",
          command: `${process.execPath} ${path.join(CONFIG_ROOT, "scripts/hermes-stt.mjs")} http://127.0.0.1:${process.env.PORT || "80"} {input_path}`,
        },
      },
    },
    // No provider has this name, and Hermes then takes neither tool to another one.
    image_gen: { provider: "off-in-local-only-mode" },
    video_gen: { provider: "off-in-local-only-mode" },
    // Defined here too: a voice name Hermes cannot resolve is Microsoft's cloud.
    tts: {
      provider: HERMES_LOCAL_TTS_PROVIDER,
      providers: {
        [HERMES_LOCAL_TTS_PROVIDER]: {
          type: "command",
          command: `${path.join(CONFIG_ROOT, "scripts/openclaw/clawbox-tts.sh")} --text-file={input_path} -- {output_path}`,
          output_format: "wav",
        },
      },
    },
  };
}

/** 0600: all of these carry tokens. */
async function writePrivate(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.local-only-tmp`;
  await fs.writeFile(tmp, text, { mode: 0o600 });
  await fs.rename(tmp, file);
}

/** JSON is YAML. */
const writeLayer = (layer: ReturnType<typeof layerFor>) => writePrivate(LAYER_FILE, JSON.stringify(layer, null, 2));

/** Every profile's config.yaml, by path. */
async function readConfigs(): Promise<Record<string, string>> {
  const configs: Record<string, string> = {};
  for (const jobs of await hermesJobFiles()) {
    const file = hermesConfigPath(path.dirname(path.dirname(jobs)));
    try {
      configs[file] = await fs.readFile(file, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return configs;
}

async function savedConfigs(): Promise<Record<string, string>> {
  try {
    return JSON.parse(await fs.readFile(SAVED_CONFIGS_FILE, "utf-8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

type Tree = Record<string, unknown>;
const isTree = (value: unknown): value is Tree => !!value && typeof value === "object" && !Array.isArray(value);

/** `into` with every value the layer holds that it lacks and `from` has. */
function filled(into: Tree, from: Tree, layer: Tree): Tree {
  const out = { ...into };
  for (const [key, held] of Object.entries(layer)) {
    if (from[key] === undefined) continue;
    if (out[key] === undefined) out[key] = from[key];
    else if (isTree(held) && isTree(out[key]) && isTree(from[key])) out[key] = filled(out[key], from[key], held);
  }
  return out;
}

/**
 * Give each config.yaml back the settings Hermes dropped from it while the mode
 * was on. One nothing else changed in comes back as the very file it was; a
 * profile made in the meantime is a copy of the owner's, and is filled from it.
 */
async function giveBackSettings(): Promise<void> {
  const saved = await savedConfigs();
  const layer = await fs.readFile(LAYER_FILE, "utf-8").then(JSON.parse, () => null);
  if (!layer) return;
  for (const [file, text] of Object.entries(await readConfigs())) {
    const before = saved[file] ?? saved[hermesConfigPath()];
    if (!before || before === text) continue;
    let now: Tree;
    try {
      now = yaml.load(text) as Tree;
    } catch (err) {
      // Hermes cannot run on this file either: the owner has it to mend, and the copy beside it.
      console.error(`[local-only] ${file} cannot be read; its settings from before are in ${file}.before-local-only:`, err);
      await writePrivate(`${file}.before-local-only`, before);
      continue;
    }
    const was = yaml.load(before) as Tree;
    const whole = filled(now, was, layer);
    if (isDeepStrictEqual(whole, now)) continue;
    await writePrivate(file, isDeepStrictEqual(whole, was) ? before : yaml.dump(whole, { noRefs: true, lineWidth: -1 }));
  }
}

/** A switch-on still on its way: the box is not claimed to be on before the last step is through. */
let switchingOn = false;

async function readLayer(): Promise<ReturnType<typeof layerFor> | null> {
  try {
    const target = await fs.readlink(LINK);
    if (path.resolve(target) !== path.resolve(LAYER_DIR)) return null;
    return JSON.parse(await fs.readFile(LAYER_FILE, "utf-8"));
  } catch {
    return null;
  }
}

/**
 * The model Local-only mode holds this Hermes box to, or null while it holds it
 * to none: the owner's switch, the lock and the layer all have to say so.
 */
export async function hermesLocalOnlyModel(): Promise<string | null> {
  if (!(await get(MODE_KEY)) || !(await isCloudAiLocked())) return null;
  const layer = await readLayer();
  return layer?.model?.provider === HERMES_LOCAL_PROVIDER ? layer.model.default : null;
}

/** What the switch shows. */
export async function hermesLocalOnlyOn(): Promise<boolean> {
  return !switchingOn && (await hermesLocalOnlyModel()) !== null;
}

/** The owner put another on-box model in while the mode is on: the layer follows it, and OFF gives back this one. */
export async function followHermesLocalOnly(next: LocalModel): Promise<void> {
  if (!(await hermesLocalOnlyModel())) return;
  await writeLayer(layerFor(next, Object.keys((await readLayer())?.auxiliary ?? {})));
  const saved = await savedState();
  if (saved?.primary.startsWith(`${HERMES_LOCAL_PROVIDER}/`)) {
    await setMany({ [SAVED_PRIMARY_KEY]: `${HERMES_LOCAL_PROVIDER}/${next.model}` });
  }
}

async function hermesJson(key: string): Promise<Record<string, unknown>> {
  const r = await runHermesCli(["config", "get", key, "--json"], { timeoutMs: 20_000 });
  const value: unknown = r.code === 0 ? JSON.parse(r.stdout) : null;
  if (!value || typeof value !== "object") throw new Error(`hermes config get ${key} exited ${r.code}`);
  return value as Record<string, unknown>;
}

/** The scheduled jobs of every profile that are still to run. A store that cannot be read throws. */
async function scheduledJobs(): Promise<(PinnedJob & { address: unknown })[]> {
  const jobs: (PinnedJob & { address: unknown })[] = [];
  for (const file of await hermesJobFiles()) {
    let raw: string;
    try {
      raw = await fs.readFile(file, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    const parsed = JSON.parse(raw);
    for (const job of (Array.isArray(parsed) ? parsed : parsed?.jobs) ?? []) {
      if (job.state === "completed") continue;
      const [id, home] = [String(job.id), path.dirname(path.dirname(file))];
      jobs.push({ home, id, name: job.name || id, model: job.model ?? "", provider: job.provider ?? "", address: job.base_url });
    }
  }
  return jobs;
}

/** The ones that name a model of their own. */
async function pinnedJobs(): Promise<PinnedJob[]> {
  const pinned: PinnedJob[] = [];
  for (const { address, ...job } of await scheduledJobs()) {
    if (address) {
      throw new HermesLocalOnlyError(
        409,
        `The scheduled job "${job.name}" has an AI address of its own, which Local-only mode cannot switch. Remove the job, then try again.`,
        "job_has_own_address",
      );
    }
    if (job.model || job.provider) pinned.push(job);
  }
  return pinned;
}

const sameJob = (a: PinnedJob, b: PinnedJob) => a.id === b.id && a.home === b.home;

async function editJob(job: PinnedJob, args: string[]): Promise<boolean> {
  const r = await runHermesCli(["cron", "edit", job.id, ...args], { timeoutMs: 20_000, env: { HERMES_HOME: job.home } }).catch(() => null);
  if (r?.code !== 0) console.error(`[local-only] scheduled job ${job.id} was not changed:`, r?.stderr ?? "no answer");
  return r?.code === 0;
}

/**
 * What a switch-on saved, or null. OpenClaw's half of the switch keeps an
 * object under the same key, left there when the box changed edition: only a
 * list is this one's.
 */
async function savedState(): Promise<{ primary: string; jobs: PinnedJob[] } | null> {
  const [primary, jobs] = await Promise.all([get(SAVED_PRIMARY_KEY), get(SAVED_JOBS_KEY)]);
  return Array.isArray(jobs) ? { primary: typeof primary === "string" ? primary : "", jobs } : null;
}

/** The main pair as the owner's own config.yaml has it, `provider/model`; "" when it names none. */
async function ownPrimary(): Promise<string> {
  const [provider, model] = await Promise.all([resolveHermesConfigValue("model.provider"), resolveHermesConfigValue("model.default")]);
  if (provider.state === "unreadable" || model.state === "unreadable") throw new Error("the Hermes config could not be read");
  return provider.state === "value" && model.state === "value" ? `${provider.value}/${model.value}` : "";
}

/**
 * Put back what the layer could not cover, then take the layer away — so a step
 * that fails leaves the box on its own model with everything saved — and then
 * the lock and the rest of the state, in one write. Answers the jobs that did
 * not get their model back.
 */
async function putBack(lock: StoredCloudAiLock): Promise<PinnedJob[]> {
  await giveBackSettings();
  const saved = await savedState();
  if (saved?.primary && saved.primary !== (await ownPrimary())) {
    const slash = saved.primary.indexOf("/");
    await patchHermesConfig({ set: { "model.provider": saved.primary.slice(0, slash), "model.default": saved.primary.slice(slash + 1) } });
  }
  const lost: PinnedJob[] = [];
  const existing = saved?.jobs.length ? await scheduledJobs() : [];
  for (const job of saved?.jobs ?? []) {
    if (!existing.some((other) => sameJob(job, other))) continue;
    const args = [...(job.model ? ["--model", job.model] : []), ...(job.provider ? ["--provider", job.provider] : [])];
    if (!(await editJob(job, args))) lost.push(job);
  }
  await fs.rm(LAYER_DIR, { recursive: true, force: true });
  await setMany({ [AI_CLOUD_LOCK_KEY]: lock, [MODE_KEY]: undefined, [SAVED_PRIMARY_KEY]: undefined, [SAVED_JOBS_KEY]: undefined });
  invalidateHermesConfigCache();
  invalidateModelOptions();
  // A web-server start under the lock may have moved channel voice notes in
  // config.yaml itself, and this lock is not stored through writeCloudAiLock.
  await reconcileHermesChannelAudio();
  return lost;
}

/** False when a gateway that runs did not restart. */
async function restartGateway(): Promise<boolean> {
  const { value, answered } = await readHermesGatewayStatus();
  if (!answered || !value.running) return answered;
  if (value.installed) return (await ensureHermesGateway()).applied;
  // No service: the one `hermes chat` starts in the background by itself.
  return (await runHermesCli(["gateway", "restart", "--detach", "--yes"], { timeoutMs: 120_000 })).code === 0;
}

export async function turnHermesLocalOnlyOn(): Promise<{ warning?: string }> {
  const local = localModelFrom(await get("local_ai_model"));
  if (!local) throw new HermesLocalOnlyError(400, "Local AI is not configured");
  const target = await fs.readlink(LINK).catch(() => "");
  if (!target || path.resolve(target) !== path.resolve(LAYER_DIR)) {
    throw new HermesLocalOnlyError(409, "This ClawBox needs its latest update before Local-only mode can be switched on.", "update_required");
  }

  // Everything that can refuse comes first, while nothing has changed. The plugin
  // is what holds a conversation pinned to a cloud model.
  const configs = await readConfigs();
  const guard = await fs.readFile(path.join(path.dirname(hermesConfigPath()), "plugins", SPEND_CAP_HERMES_PLUGIN, "__init__.py"), "utf-8").catch(() => "");
  const plugins = (yaml.load(configs[hermesConfigPath()] ?? "") as Tree | undefined)?.plugins as Tree | undefined;
  // `hermes config set` can leave either list as a string.
  const names = (list: unknown) => String(list).includes(SPEND_CAP_HERMES_PLUGIN);
  if (!guard.includes("local_only_model") || !names(plugins?.enabled) || names(plugins?.disabled)) {
    throw new HermesLocalOnlyError(409, "A part of Hermes that Local-only mode needs is not loaded. Restart this ClawBox, then try again.", "guard_missing");
  }
  const tasks = Object.entries(await hermesJson("auxiliary"))
    .filter(([, value]) => value !== null && typeof value === "object" && !Array.isArray(value))
    .map(([name]) => name);
  const jobs = await pinnedJobs();
  const saved = await savedState();
  const lock = await readCloudAiLock();
  // Over the layer of a switch-on that never finished, what that one saved is
  // the only copy. Without a layer the box's own settings are the ones in force.
  const unfinished = await fs.access(LAYER_FILE).then(() => true, () => false);
  const primary = unfinished && saved ? saved.primary : await ownPrimary();
  const savedText = JSON.stringify({ ...configs, ...(unfinished ? await savedConfigs() : {}) });

  switchingOn = true;
  try {
    await writePrivate(SAVED_CONFIGS_FILE, savedText);
    // One write: a box that loses power after it is on once the layer is there too.
    await setMany({
      [AI_CLOUD_LOCK_KEY]: storedCloudAiLock({ locked: true, pinned: lock.pinned }),
      [MODE_KEY]: true,
      [SAVED_PRIMARY_KEY]: primary,
      [SAVED_JOBS_KEY]: [...(saved?.jobs ?? []).filter((job) => !jobs.some((other) => sameJob(job, other))), ...jobs],
    });
    await writeLayer(layerFor(local, tasks));
    invalidateHermesConfigCache();
    invalidateModelOptions();
    // Asked of Hermes, not assumed: a build that does not read the layer would
    // keep answering from the cloud behind a switch that says it does not.
    const main = await hermesJson("model");
    if (main.provider !== HERMES_LOCAL_PROVIDER || main.default !== local.model) throw new Error("Hermes did not take the box's model");
    for (const job of jobs) {
      if (!(await editJob(job, ["--unpin"]))) throw new Error(`scheduled job ${job.id} kept its model`);
    }
    // Conversations already open hold a client for the model they started on,
    // and a turn that is running stays on it to its end.
    const [dashboard, gateway] = await Promise.all([bounceHermesDashboard(), restartGateway()]);
    if (dashboard === "failed" || !gateway) throw new Error("Hermes did not restart");
    return dashboard === "pending"
      ? { warning: "Saved. The assistant is restarting to apply it and will be back in about a minute." }
      : {};
  } catch (err) {
    console.error("[local-only] the switch did not finish; putting the box back:", err);
    // A lock an earlier switch-on left goes with it; anyone else's stays.
    const before = storedCloudAiLock({ locked: lock.pinned || (lock.locked && !saved), pinned: lock.pinned });
    await putBack(before).catch(async (fault) => {
      console.error("[local-only] and could not be put back whole:", fault);
      await fs.rm(LAYER_FILE, { force: true });
      await setMany({ [AI_CLOUD_LOCK_KEY]: before, [MODE_KEY]: undefined });
    });
    throw new HermesLocalOnlyError(500, "Local-only mode could not be switched on, so the box keeps the AI it had. Try again in a moment.");
  } finally {
    switchingOn = false;
  }
}

export async function turnHermesLocalOnlyOff(): Promise<{ warning?: string }> {
  if ((await readCloudAiLock()).pinned) {
    throw new HermesLocalOnlyError(409, "Your organisation keeps this ClawBox in Local-only mode.", "cloud_ai_lock_pinned");
  }
  const lost = await putBack(undefined).catch((err) => {
    console.error("[local-only] the switch-off did not finish:", err);
    throw new HermesLocalOnlyError(500, "The settings from before could not be put back, so Local-only mode is still on and they are still saved. Try again in a moment.");
  });
  return lost.length > 0
    ? { warning: `These scheduled jobs did not get their own model back and use the restored one: ${lost.map((job) => `${job.name} (${job.model || job.provider})`).join(", ")}.` }
    : {};
}
