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
 * and a copy of the user's CLAUDE.md and rules (each with the files it @-imports
 * written into it, see `withImports`) as an `--add-dir`, in the run's
 * evidence folder: Claude Code reads no memory file its deny rules cover, and
 * those cover the folder above.
 *
 * The user's own agents and plugins are the part such a run goes without.
 */
import fs from "fs";
import os from "os";
import path from "@/lib/runtime-path";
import yaml from "js-yaml";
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

/** A file rule whose path has a single leading slash: Claude Code reads it from the folder of the settings file it is in. */
const ANCHORED_RULE = /^((?:Read|Edit|Write|MultiEdit|NotebookRead|NotebookEdit|Glob|Grep|Cd)\()(?=\/(?!\/))/;

/** The user's permission rules, each still about the path it is about in `stateDir`'s settings.json. */
function runPermissions(permissions: Json, stateDir: string): Json {
  const anchored = (rule: unknown) => (typeof rule === "string" ? rule.replace(ANCHORED_RULE, (tool) => `${tool}/${path.resolve(stateDir)}`) : rule);
  return Object.fromEntries(Object.entries(permissions).map(([key, value]) => [key, ["allow", "ask", "deny"].includes(key) && Array.isArray(value) ? value.map(anchored) : value]));
}

/** The user's sandbox settings: Claude Code reads a relative path in these lists from the folder of the settings file it is in, so each is written out from `stateDir`. */
function runSandbox(sandbox: Json, stateDir: string): Json {
  const absolute = (value: unknown) => (typeof value === "string" && !/^[/~]/.test(value) ? path.join(path.resolve(stateDir), value) : value);
  const entry = (value: unknown) => (objectOf(value) === value ? { ...(value as Json), path: absolute((value as Json).path) } : absolute(value));
  const lists = (group: unknown, keys: readonly string[]) =>
    (objectOf(group) === group ? Object.fromEntries(Object.entries(group as Json).map(([key, value]) => [key, keys.includes(key) && Array.isArray(value) ? value.map(entry) : value])) : group);
  return { ...sandbox, filesystem: lists(sandbox.filesystem, ["allowRead", "allowWrite", "ask", "denyRead", "denyWrite"]), credentials: lists(sandbox.credentials, ["files"]) };
}

/** The user's settings, from `stateDir`, for a run that does not load them itself — see the header. */
function runSettings(user: Json, stateDir: string, evidenceDir: string, hookSettings: string | null): Json {
  const rest = { ...user };
  if (objectOf(rest.permissions) === rest.permissions) rest.permissions = runPermissions(rest.permissions as Json, stateDir);
  if (objectOf(rest.sandbox) === rest.sandbox) rest.sandbox = runSandbox(rest.sandbox as Json, stateDir);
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
    // It counts for every --add-dir, and the evidence folder is one: what an earlier attempt wrote there is no instruction.
    claudeMdExcludes: [path.join(evidenceDir, "CLAUDE.md"), path.join(evidenceDir, ".claude", "**")],
    disableBundledSkills: true,
    // The two of its own that switch leaves on.
    skillOverrides: { "plugin-authoring": "off", doctor: "off" },
  };
}

/** Where the memory copy goes: a dot-folder, which the evidence listings never show. */
export const runMemoryDir = (evidenceDir: string): string => path.join(evidenceDir, ".clawbox-memory");

/** Claude Code's own limits on a memory file: imports this deep, no file larger. */
const MAX_IMPORT_DEPTH = 4;
const MAX_MEMORY_FILE_BYTES = 4 * 1024 * 1024;
/** What it leaves out of an imported file. */
const FRONTMATTER = /^\uFEFF?---[ \t\r]*\n[\s\S]*?---\s*\n?/;

/** A rule's frontmatter up to its closing line, past a `---` inside a value (where FRONTMATTER, Claude Code's own, ends). */
const ruleHead = (text: string): string => (/^\uFEFF?---[ \t\r]*\n(?:[^\n]*\n)*?---[ \t\r]*(?:\n|$)/.exec(text) ?? FRONTMATTER.exec(text))?.[0] ?? "";

/** Whether a rule is for some paths only: Claude Code never loads one from an `--add-dir`, so a copy would be nothing but a second, readable place for what it imports. */
function isPathRule(file: string): boolean {
  const head = ruleHead(fs.readFileSync(file, "utf-8"));
  if (/^[ \t]*["']?paths["']?[ \t]*:/m.test(head)) return true;
  try {
    // YAML has other ways to write the key: `{ paths: … }`, `? paths`, an escape, a merge.
    return "paths" in objectOf(yaml.load(head.slice(0, head.lastIndexOf("---"))));
  } catch {
    return head.includes("paths");
  }
}

/**
 * The kinds of file Claude Code imports, by the extension the @-import is
 * written with (measured on 2.1.354; one with no extension is imported too):
 * a key or a picture is passed over, so it is here too.
 */
const IMPORTED_EXTENSIONS = new Set(
  ("adoc asciidoc astro bash bat c cc cfg cjs clj cljc cljs cmake cmd conf config cpp cs css csv cts cxx dart diff edn ejs elm env erb erl ex exs f f90 f95 fish for go gql gradle graphql "
    + "h hbs hpp hrl hs htm html hxx ini jade java js json jsx kt kts latex less lhs lock log lua make makefile md mjs ml mli mts org patch php pl pm properties proto ps1 pug py pyi pyw r rake rb rs rst "
    + "sass sbt scala scss sh sql svelte swift tex text toml ts tsx txt vue xml yaml yml zsh").split(" ").map((ext) => `.${ext}`),
);

/** Every file under `dir`, links followed as Claude Code follows them: one that leads nowhere, or back up to a folder it is in (`above`), is passed over. */
function filesUnder(dir: string, above: readonly string[] = []): string[] {
  const real = fs.realpathSync(dir);
  if (above.includes(real)) return [];
  return fs.readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return filesUnder(file, [...above, real]);
    return stat?.isFile() ? [file] : [];
  });
}

/** A new file in folders this user can delete again, whatever the modes of what it is a copy of. */
function writeCopy(file: string, content: string | Buffer, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, content, { flag: "wx", mode });
}

/**
 * A memory file's text, followed by the files it @-imports. Claude Code loads
 * no import from an `--add-dir` memory file that lies outside the working
 * folder, whether the path is relative or absolute, so the copy must hold the
 * text itself. Found as Claude Code finds them: relative to the importing file,
 * not in code or comments, and one that is not there, or no kind of file it
 * imports, is skipped. Deny rules play no part: Claude Code loads the user's
 * memory files, their imports and links from paths they cover too.
 */
function withImports(file: string, seen = new Set<string>(), depth = 0): string {
  const real = fs.realpathSync(file);
  seen.add(real);
  let text = fs.readFileSync(real, "utf-8");
  if (depth === MAX_IMPORT_DEPTH) return text;
  // Comments, fenced code and code spans in one pass: whichever opens first holds the others.
  const prose = text.replace(/<!--[\s\S]*?-->|^[ \t]*(`{3,}(?![^\n]*`)|~{3,})(?:[\s\S]*?\n[ \t]*\1|[\s\S]*)|(?<!`)(`+)(?!`)(?:(?!\n\s*\n)[\s\S])*?(?<!`)\2(?!`)/gm, " ");
  for (const [, ref] of prose.matchAll(/(?:^|\s)@((?:[^\s\\]|\\ )+)/g)) {
    const name = ref.split("#")[0].replaceAll("\\ ", " ");
    if (!/^(?:~\/|\/.|[\w.-])/.test(name)) continue;
    const ext = path.extname(name).toLowerCase();
    if (ext && !IMPORTED_EXTENSIONS.has(ext)) continue;
    try {
      const imported = fs.realpathSync(path.resolve(path.dirname(real), name.replace(/^~(?=\/)/, () => os.homedir())));
      const stat = fs.statSync(imported);
      if (seen.has(imported) || !stat.isFile() || stat.size > MAX_MEMORY_FILE_BYTES) continue;
      const content = withImports(imported, seen, depth + 1);
      // Not a text file.
      if (content.includes("\0")) continue;
      text += `\n\nContents of ${imported}, imported above:\n\n${content.replace(FRONTMATTER, "")}`;
    } catch {
      // Not there or not readable: an @name that is no import, or one Claude Code skips too.
    }
  }
  return text;
}

/**
 * Make one spawn's folder at `dir` (which must not exist), and its memory copy
 * under `evidenceDir`. `stateDir` is the harness state folder the run's
 * provider uses. Throws when a skill is missing or the user's settings or
 * hooks cannot be read — their deny rules are never dropped silently; the caller then
 * starts the run without skills.
 */
export function writeRunSkills(dir: string, evidenceDir: string, skills: readonly string[], stateDir: string, hookSettings: string | null, bundled = path.join(CONFIG_ROOT, "config", "coding-skills")): RunSkills {
  const settingsSource = path.join(stateDir, "settings.json");
  let user: unknown = {};
  try {
    if (fs.existsSync(settingsSource)) user = JSON.parse(fs.readFileSync(settingsSource, "utf-8"));
  } catch (err) {
    // The caller logs the message, and Node's quotes the text around the fault: the file can hold a key.
    throw err instanceof SyntaxError ? new Error("the user's settings.json is not valid JSON") : err;
  }
  // Its patterns name the originals: held against the copy, they would let through what the user keeps out.
  const { claudeMdExcludes } = objectOf(user);
  if (Array.isArray(claudeMdExcludes) && claudeMdExcludes.length > 0) throw new Error("the user's claudeMdExcludes cannot be kept for a copy of their memory files");
  const settings = JSON.stringify(runSettings(objectOf(user), stateDir, evidenceDir, hookSettings));
  const pluginDir = path.join(dir, "plugin");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(pluginDir, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: PLUGIN, version: "1.0.0", description: "The ClawBox skills switched on for coding runs" }));
  for (const id of skills) {
    const source = path.join(bundled, id);
    for (const file of filesUnder(source)) writeCopy(path.join(pluginDir, "skills", id, path.relative(source, file)), fs.readFileSync(file), fs.statSync(file).mode | 0o600);
  }
  const memoryDir = runMemoryDir(evidenceDir);
  fs.rmSync(memoryDir, { recursive: true, force: true });
  let memory = false;
  for (const [from, to] of [["CLAUDE.md", "CLAUDE.md"], ["rules", path.join(".claude", "rules")]]) {
    const source = path.join(stateDir, from);
    const stat = fs.statSync(source, { throwIfNoEntry: false });
    // Copies, never links: --add-dir is a folder the run may write. And only what Claude Code reads: the run may read all of it.
    for (const original of stat?.isDirectory() ? filesUnder(source).filter((file) => file.endsWith(".md")) : stat?.isFile() ? [source] : []) {
      if (fs.statSync(original).size > MAX_MEMORY_FILE_BYTES || (stat?.isDirectory() && isPathRule(original))) continue;
      writeCopy(path.join(memoryDir, to, path.relative(source, original)), withImports(original));
      memory = true;
    }
  }
  const names = skills.map((id) => `${PLUGIN}:${id}`);
  const settingsFile = path.join(dir, "settings.json");
  fs.writeFileSync(settingsFile, settings, { mode: 0o600 });
  return { pluginDir, memoryDir: memory ? memoryDir : null, settingsFile, names, allowedTools: names.map((name) => `Skill(${name})`) };
}
