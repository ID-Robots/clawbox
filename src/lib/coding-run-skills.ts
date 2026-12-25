/**
 * What a coding run with skills switched on is started with (TASK-3465).
 *
 * The run must see the box's bundled skills the owner switched on and no
 * other. Under `--setting-sources user` Claude Code also loads the box user's
 * own skills and commands, their plugins' and the ones synced from claude.ai,
 * and offers them to the run AND its helper agents (the SDK's skill allow-list
 * holds in the main session only). So such a run loads NO setting source, and
 * gets a folder of its own instead:
 *
 *   plugin/         a `--plugin-dir` plugin holding a copy of each enabled skill
 *   settings.json   the user's settings the source would have given (their
 *                   hooks, their permission rules), without their plugins, plus
 *                   the run's hooks and the switches that hide Claude Code's
 *                   own skills
 *
 * and a copy of the user's CLAUDE.md and rules as an `--add-dir`, in the run's
 * evidence folder: Claude Code reads no memory file its deny rules cover, and
 * those cover the folder above.
 *
 * The user's own agents and plugins are the part such a run goes without.
 */
import fs from "fs";
import path from "@/lib/runtime-path";
import { CONFIG_ROOT } from "@/lib/config-store";

/** The per-run plugin's name: the run sees `clawbox:<skill>`. */
const PLUGIN = "clawbox";

export interface RunSkills {
  pluginDir: string;
  /** Null when the user has no CLAUDE.md and no rules. */
  memoryDir: string | null;
  settingsFile: string;
  /** The enabled skills as the run calls them. */
  names: readonly string[];
  /** The `--allowedTools` rules, one per enabled skill. */
  allowedTools: readonly string[];
}

type Json = Record<string, unknown>;
const objectOf = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {});

/** The user's settings for a run that does not load them itself — see the header. */
function runSettings(user: Json, hookSettings: string | null): Json {
  const rest = { ...user };
  delete rest.enabledPlugins;
  delete rest.extraKnownMarketplaces;
  const run = objectOf(hookSettings ? JSON.parse(hookSettings) : null);
  const hooks: Json = { ...objectOf(rest.hooks) };
  // In one file with the run's own, a malformed hook of theirs could take those down with it.
  if ((rest.hooks !== undefined && rest.hooks !== null && objectOf(rest.hooks) !== rest.hooks) || Object.values(hooks).some((list) => !Array.isArray(list))) throw new Error("the user's hooks are not lists by event");
  for (const [event, list] of Object.entries(objectOf(run.hooks))) hooks[event] = [...(hooks[event] as unknown[] ?? []), ...(list as unknown[])];
  return {
    ...rest,
    ...run,
    hooks,
    // Read when Claude Code collects its memory files: without it an --add-dir's CLAUDE.md is not one.
    env: { ...objectOf(rest.env), CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" },
    disableBundledSkills: true,
    // The two of its own that switch leaves on.
    skillOverrides: { "plugin-authoring": "off", doctor: "off" },
  };
}

/** Where the memory copy goes: a dot-folder, which the evidence listings never show. */
export const runMemoryDir = (evidenceDir: string): string => path.join(evidenceDir, ".clawbox-memory");

/**
 * Make one spawn's folder at `dir` (which must not exist), and its memory copy
 * under `evidenceDir`. `stateDir` is the harness state folder the run's
 * provider uses. Throws when a skill is missing or the user's settings or
 * hooks cannot be read — their deny rules are never dropped silently; the caller then
 * starts the run without skills.
 */
export function writeRunSkills(dir: string, evidenceDir: string, skills: readonly string[], stateDir: string, hookSettings: string | null, bundled = path.join(CONFIG_ROOT, "config", "coding-skills")): RunSkills {
  const settingsSource = path.join(stateDir, "settings.json");
  const user = fs.existsSync(settingsSource) ? JSON.parse(fs.readFileSync(settingsSource, "utf-8")) : {};
  const pluginDir = path.join(dir, "plugin");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(pluginDir, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: PLUGIN, version: "1.0.0", description: "The ClawBox skills switched on for coding runs" }));
  for (const id of skills) fs.cpSync(path.join(bundled, id), path.join(pluginDir, "skills", id), { recursive: true });
  const memoryDir = runMemoryDir(evidenceDir);
  fs.rmSync(memoryDir, { recursive: true, force: true });
  let memory = false;
  for (const [from, to] of [["CLAUDE.md", "CLAUDE.md"], ["rules", path.join(".claude", "rules")]]) {
    const source = path.join(stateDir, from);
    if (!fs.existsSync(source)) continue;
    // Copies, never links: --add-dir is a folder the run may write.
    fs.cpSync(source, path.join(memoryDir, to), { recursive: true, dereference: true });
    memory = true;
  }
  const names = skills.map((id) => `${PLUGIN}:${id}`);
  const settingsFile = path.join(dir, "settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify(runSettings(objectOf(user), hookSettings)), { mode: 0o600 });
  return { pluginDir, memoryDir: memory ? memoryDir : null, settingsFile, names, allowedTools: names.map((name) => `Skill(${name})`) };
}
