/**
 * "My skills" in the Store app (TASK-4110): the skills made on this box, and
 * the way of one of them into the ClawBox Store.
 *
 * WHICH ONES. OpenClaw: `<workspace>/skills` and what the owner's agent learned
 * (`<agentDir>/workshop-skills`). Hermes: `~/.hermes/skills`. Never one that
 * came with the assistant or with ClawBox, nor one installed from a store:
 * each harness's own records say which those are ({@link openclawSkills},
 * {@link hermesSkills}). A record that is there and cannot be read lists
 * nothing rather than everything.
 *
 * WHAT GOES PUBLIC. A skill is read ONCE into memory ({@link readSkill}): the
 * owner's screen, the check (skill-upload-check.ts) and the package are all
 * made from those bytes, so the screen names every file that is sent and no
 * other. `digest` stands for all of it. The upload reads the skill again and
 * goes on only when the digest is still the one the owner saw, nothing in it is
 * a password, key or token, and every file with something to look at has its
 * yes; otherwise the answer carries the new screen.
 *
 * Links are never followed, neither a link to a file nor one to a folder, and
 * no hidden file is sent.
 *
 * WHETHER THE STORE TAKES IT is the Store's to say: `takesSkills` in
 * store-publish.ts. Until it does, the list and the check work and the upload
 * is off.
 *
 * SERVER ONLY. The owner's alone: see the route, apps/my-skills.
 */
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "./runtime-path";
import { CONFIG_ROOT, DATA_DIR, get, set } from "./config-store";
import { MANIFEST_SLUG_RE, slugFromName } from "./clawbox-manifest";
import { listUsers } from "./clawbox-users";
import { boxSecrets } from "./diagnostics-bundle";
import { getActiveHarness } from "./harness";
import { parseSkillFrontmatter } from "./hermes-skill-frontmatter";
import { HERMES_HOME, SKILLS_DIR, readBundledManifestNames, readHubLockState } from "./hermes-skills-server";
import { personaOwnerName } from "./language-persona";
import { OPENCLAW_HOME, openclawSkillRoot, readConfigStrict, resolveWorkspaceValue } from "./openclaw-config";
import { resolveDefaultAgentId, rosterWorkspace } from "./openclaw-default-agent";
import { ownerUsername } from "./owner-username";
import { PREFERENCE_KEY_PREFIX } from "./preference-schema";
import { createSerialLock } from "./serial-lock";
import { checkSkillFile, checkSkillText, skillFileText, type KnownHere, type SkillFinding } from "./skill-upload-check";
import { bumpVersion, isExcludedFromPackage, mapPublishResponse, portalToken, publishFailure, sendPackage, storePublishStatus, type PublishCode, type PublishStatus } from "./store-publish";
import { packTarGz } from "./tar-gz";

/** As the Store takes them. */
const NAME_MAX = 80;
const DESCRIPTION_MAX = 2000;
const SLUG_MIN = 3;
/** One skill: documentation and a handful of scripts. The screen shows all of it. */
export const SKILL_MAX_FILES = 256;
export const SKILL_MAX_FILE_BYTES = 1024 * 1024;
export const SKILL_MAX_BYTES = 4 * 1024 * 1024;
const MAX_DEPTH = 6;
/** Where what was uploaded is kept: skill id → {@link Receipt}. */
const RECEIPTS_KEY = "skill_uploads";

/** `by`: the account it went to, by its id in the Store, or by the box's link while the Store has not said the id. */
interface Receipt { slug: string; version: string; digest: string; by?: string }
/** `unanswered`: sent, and the Store's answer was lost. Its own list tells whether it has it. */
type Kept = Partial<Receipt> & { unanswered?: Receipt };

/** One skill made here. `id` is what the browser names it by; it is only ever looked up in the list. `dir` is a folder under `root`. */
interface Found { id: string; dir: string; root: string }

export interface MySkill {
  id: string;
  name: string;
  description: string;
  /** Null: not in the Store. Absent: the Store could not be asked. `newer`: what is here changed after the upload. */
  store?: { slug: string; version: string; newer: boolean } | null;
}

/** Why uploading is off, for the page's one sentence. `skills_not_taken`: this Store has no place for a skill yet. */
export type UploadOff = PublishCode | "skills_not_taken";

export interface MySkills {
  skills: MySkill[];
  off: UploadOff | null;
  /** For `coming_soon`. */
  upgradeUrl?: string;
}

export interface SkillFile {
  path: string;
  size: number;
  /** Null: not text. */
  text: string | null;
  findings: SkillFinding[];
}

/** Exactly what an upload would make public. */
export interface SkillScreen {
  id: string;
  name: string;
  description: string;
  /** The address in the Store; null when the name gives none and the owner has to say one. */
  slug: string | null;
  version: string;
  /** True for the first upload of it. */
  isNew: boolean;
  /** Of what goes public and of what was found in it: a yes is for both. */
  digest: string;
  files: SkillFile[];
  /** What is in the folder and is not sent. */
  left: { path: string; why: "link" | "hidden" | "never" }[];
  off: UploadOff | null;
}

export type SkillRefusal =
  | { code: "not_found" | "too_large" | "unreadable" | "no_description" | "name_too_long" | "slug" | "slug_taken" }
  /** A password, key or token is in it. */
  | { code: "secret"; screen: SkillScreen }
  /** It is not what the owner saw. */
  | { code: "changed"; screen: SkillScreen }
  /** These files need a yes. */
  | { code: "confirm"; files: string[]; screen: SkillScreen }
  /** Sent, and the Store's answer was lost: it may be there. The same upload again finds out. */
  | { code: "unanswered" }
  | { code: UploadOff; message?: string };

export class SkillError extends Error {
  constructor(readonly refusal: SkillRefusal) {
    super(refusal.code);
    this.name = "SkillError";
  }
}

// ── Which skills are the box's own ──────────────────────────────────────────

/** Every folder with a SKILL.md under `root`, never through a link. A skill is a leaf; one with a store's mark in it was installed. */
async function skillFolders(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(rel: string, depth: number): Promise<void> {
    const entries = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true }).catch(() => []);
    if (rel && entries.some((entry) => entry.isFile() && entry.name === "SKILL.md")) {
      if (!entries.some((entry) => entry.name === ".clawhub" || entry.name === ".clawdhub")) out.push(rel);
      return;
    }
    if (depth >= MAX_DEPTH) return;
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules") await walk(rel ? `${rel}/${entry.name}` : entry.name, depth + 1);
    }
  }
  await walk("", 0);
  return out;
}

const isThere = (file: string): Promise<boolean> => fs.promises.lstat(file).then(() => true, () => false);
const readMaybe = (file: string): Promise<string | null> => fs.promises.readFile(file, "utf-8").catch(() => null);

/** A JSON file's object; null when there is no file. Throws `unreadable` for one that is there and says nothing. */
async function jsonRecord(file: string): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(file, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new SkillError({ code: "unreadable" });
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* below */ }
  throw new SkillError({ code: "unreadable" });
}
const recordIn = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/**
 * What ClawBox ships or once shipped, by name: config/default-skills and
 * config/hermes-skills, and every row of data/default-skills.json. The name and
 * not the text, and a row's `owner` counts for nothing: a skill an older
 * ClawBox left there differs from today's and stands in the record as `owner`.
 */
async function clawboxSkillNames(): Promise<Set<string>> {
  const [seeded, ...folders] = await Promise.all([
    jsonRecord(path.join(DATA_DIR, "default-skills.json")),
    ...["default-skills", "hermes-skills"].map((from) => fs.promises.readdir(path.join(CONFIG_ROOT, "config", from)).catch(() => [])),
  ]);
  return new Set([...Object.keys(recordIn(seeded?.skills)), ...folders.flat()]);
}

/**
 * OpenClaw's. Installed ones carry `.clawhub/origin.json` and stand in the
 * workspace's `.clawhub/lock.json`; ClawBox's own go by {@link clawboxSkillNames}.
 * A skill installed straight from Git leaves no
 * mark in OpenClaw, so it reads as one of the owner's.
 */
async function openclawSkills(): Promise<Found[]> {
  const config = await readConfigStrict().catch(() => { throw new SkillError({ code: "unreadable" }); });
  const agent = resolveDefaultAgentId(config);
  const named = rosterWorkspace(config, agent);
  const root = named ? path.join(resolveWorkspaceValue(named), "skills") : openclawSkillRoot();
  if (!root) return [];
  const [lock, shipped] = await Promise.all([jsonRecord(path.join(path.dirname(root), ".clawhub", "lock.json")), clawboxSkillNames()]);
  if (lock?.skills !== undefined && (!lock.skills || typeof lock.skills !== "object" || Array.isArray(lock.skills))) throw new SkillError({ code: "unreadable" });
  const installed = new Set(Object.keys(recordIn(lock?.skills)).map((key) => key.split("/").pop()));
  const out: Found[] = [];
  for (const rel of await skillFolders(root)) {
    const dir = path.join(root, rel);
    if (installed.has(path.basename(rel)) || shipped.has(path.basename(rel))) continue;
    out.push({ id: `workspace/${rel}`, dir, root });
  }
  const entry = recordIn(recordIn(recordIn(config.agents).entries)[agent]);
  const agentDir = typeof entry.agentDir === "string" && entry.agentDir.trim() ? resolveWorkspaceValue(entry.agentDir.trim()) : path.join(OPENCLAW_HOME, "agents", agent, "agent");
  const learned = path.join(agentDir, "workshop-skills");
  for (const rel of await skillFolders(learned)) {
    if (!shipped.has(path.basename(rel))) out.push({ id: `learned/${rel}`, dir: path.join(learned, rel), root: learned });
  }
  return out;
}

/**
 * Hermes'. Shipped ones stand in `.bundled_manifest` and in the agent's own
 * `skills/`; installed ones in the hub's lock, in `.usage.json` as
 * `created_by: "installed"`, or carry a catalogue provider's marker.
 */
async function hermesSkills(): Promise<Found[]> {
  // The reader below takes a manifest it cannot read for none at all.
  await fs.promises.readFile(path.join(SKILLS_DIR, ".bundled_manifest")).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw new SkillError({ code: "unreadable" });
  });
  const [lock, bundled, usage, shipped] = await Promise.all([readHubLockState(), readBundledManifestNames(), jsonRecord(path.join(SKILLS_DIR, ".usage.json")), clawboxSkillNames()]);
  if (!lock.ok) throw new SkillError({ code: "unreadable" });
  const installed = new Set<string>();
  for (const [key, row] of Object.entries(lock.installed)) {
    installed.add(key);
    if (row?.name) installed.add(row.name);
    if (row?.install_path) installed.add(path.basename(row.install_path));
  }
  const out: Found[] = [];
  for (const rel of await skillFolders(SKILLS_DIR)) {
    const dir = path.join(SKILLS_DIR, rel);
    if (shipped.has(path.basename(rel))) continue;
    const names = [path.basename(rel), parseSkillFrontmatter(await readMaybe(path.join(dir, "SKILL.md")) ?? "").name ?? ""];
    if (names.some((name) => installed.has(name) || bundled.has(name) || recordIn(usage?.[name]).created_by === "installed")) continue;
    if (await isThere(path.join(HERMES_HOME, "hermes-agent", "skills", rel, "SKILL.md")) || await isThere(path.join(dir, ".hermes-catalog.json"))) continue;
    out.push({ id: `hermes/${rel}`, dir, root: SKILLS_DIR });
  }
  return out;
}

const foundSkills = async (): Promise<Found[]> => ((await getActiveHarness()) === "hermes" ? hermesSkills() : openclawSkills());

// ── One skill, read once ────────────────────────────────────────────────────

interface ReadSkill {
  name: string;
  description: string;
  digest: string;
  files: { path: string; bytes: Buffer; executable: boolean }[];
  left: SkillScreen["left"];
  /** When anything in it was last written. */
  changedAt: number;
}

/**
 * One file's bytes, or null for what is not a file inside the skill any more.
 * The kernel says which file was opened: a link put in place of the skill's
 * folder, or of one inside it, after the walk opens another one.
 */
async function readInside(realRoot: string, rel: string): Promise<{ bytes: Buffer; executable: boolean; changedAt: number } | null> {
  const abs = path.join(realRoot, ...rel.split("/"));
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const handle = await fs.promises.open(abs, O_RDONLY | O_NOFOLLOW | O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || (await fs.promises.readlink(`/proc/self/fd/${handle.fd}`).catch(() => null)) !== abs) return null;
    if (stat.size > SKILL_MAX_FILE_BYTES) throw new SkillError({ code: "too_large" });
    const bytes = await handle.readFile();
    if (bytes.length > SKILL_MAX_FILE_BYTES) throw new SkillError({ code: "too_large" });
    return { bytes, executable: (stat.mode & 0o111) !== 0, changedAt: stat.mtimeMs };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readSkill({ dir, root }: Pick<Found, "dir" | "root">): Promise<ReadSkill> {
  // The folder all skills stand in may be behind a link of the owner's; the skill itself may not.
  const realSkills = await fs.promises.realpath(root).catch(() => null);
  if (!realSkills) throw new SkillError({ code: "not_found" });
  const realRoot = path.join(realSkills, path.relative(root, dir));
  const files: ReadSkill["files"] = [];
  const left: ReadSkill["left"] = [];
  let total = 0;
  let changedAt = 0;
  async function walk(relDir: string, depth: number): Promise<void> {
    const entries = await fs.promises.readdir(path.join(realRoot, relDir), { withFileTypes: true }).catch(() => { throw new SkillError({ code: "unreadable" }); });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (files.length + left.length >= SKILL_MAX_FILES * 4) throw new SkillError({ code: "too_large" });
      if (entry.isSymbolicLink()) left.push({ path: rel, why: "link" });
      else if (entry.name.startsWith(".")) left.push({ path: rel, why: "hidden" });
      else if (isExcludedFromPackage(rel)) left.push({ path: rel, why: "never" });
      else if (entry.isDirectory()) {
        if (depth >= MAX_DEPTH * 2) throw new SkillError({ code: "too_large" });
        await walk(rel, depth + 1);
      } else if (entry.isFile()) {
        const read = await readInside(realRoot, rel);
        if (!read) throw new SkillError({ code: "unreadable" });
        total += read.bytes.length;
        if (total > SKILL_MAX_BYTES || files.length >= SKILL_MAX_FILES) throw new SkillError({ code: "too_large" });
        files.push({ path: rel, bytes: read.bytes, executable: read.executable });
        changedAt = Math.max(changedAt, read.changedAt);
      } else left.push({ path: rel, why: "never" });
    }
  }
  await walk("", 0);
  const doc = files.find((file) => file.path === "SKILL.md");
  if (!doc) throw new SkillError({ code: "not_found" });
  const { name, description } = labels(doc.bytes.toString("utf-8"), dir);
  const hash = crypto.createHash("sha256").update(JSON.stringify([name, description]));
  for (const file of files) hash.update(JSON.stringify([file.path, file.executable, crypto.createHash("sha256").update(file.bytes).digest("hex")]));
  return { name, description, digest: hash.digest("hex"), files, left, changedAt };
}

/** What the Store calls it: its own name and description, on one line each. */
function labels(markdown: string, dir: string): { name: string; description: string } {
  const front = parseSkillFrontmatter(markdown);
  const oneLine = (value: string | undefined) => (value ?? "").replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
  return { name: oneLine(front.name) || path.basename(dir), description: oneLine(front.description) };
}

/** What this box knows and a skill should not tell: its people, its names, its own secrets. */
async function knownHere(): Promise<KnownHere> {
  const [owner, users, secrets] = await Promise.all([
    get(`${PREFERENCE_KEY_PREFIX}ui_user_name`).then(personaOwnerName, () => null),
    listUsers().catch(() => []),
    boxSecrets(),
  ]);
  const people = [owner, ...(owner?.split(" ") ?? []), ownerUsername(), ...users.map((user) => user.username)];
  const host = os.hostname();
  return {
    // The account every box ships with names nobody.
    names: people.filter((name): name is string => !!name && !/^(?:clawbox|root|admin|user|ubuntu|owner)$/i.test(name)),
    hosts: [host, host.split(".")[0]].filter((name) => name.length >= 4 && !/^(?:clawbox|ubuntu|debian|jetson|localhost|desktop|server)$/i.test(name)),
    secrets,
  };
}

// ── In the Store or not ─────────────────────────────────────────────────────

/** Why an upload cannot go now, or null when it can. */
function offBecause(status: PublishStatus): UploadOff | null {
  if (!status.linked || status.canPublish === null) return status.code ?? "unreachable";
  if (!status.takesSkills) return "skills_not_taken";
  return status.canPublish ? null : "coming_soon";
}

async function receipts(): Promise<Record<string, Kept>> {
  return recordIn(await get(RECEIPTS_KEY)) as Record<string, Kept>;
}

const accountOf = (apps: PublishStatus["apps"]) => apps.map((app) => app.ownerUserId).find((id): id is string => typeof id === "string" && id !== "");
const linkOf = (token: string) => crypto.scryptSync(token, RECEIPTS_KEY, 8).toString("hex");

/**
 * What was sent without an answer counts once the Store lists it, unless
 * another skill of this box has that address. What went to another account
 * than the linked one says nothing about this one's list.
 */
async function settled(all: Record<string, Kept>, apps: PublishStatus["apps"]): Promise<Record<string, Kept>> {
  const [account, token] = [accountOf(apps), await portalToken()];
  let link: string | undefined;
  const ours = (one?: Partial<Receipt>) => !account || !one?.by || one.by === account || (token !== null && one.by === (link ??= linkOf(token)));
  const kept = Object.fromEntries(Object.entries(all).map(([id, { unanswered, ...one }]): [string, Kept] => [id, { ...(ours(one) ? one : {}), ...(unanswered && ours(unanswered) ? { unanswered } : {}) }]));
  return Object.fromEntries(Object.entries(kept).map(([id, one]) => {
    const sent = one.unanswered;
    const there = sent && apps.some((app) => app.kind === "skill" && app.slug === sent.slug && app.version === sent.version)
      && !Object.entries(kept).some(([other, { slug }]) => other !== id && slug === sent.slug);
    return [id, there ? sent : one];
  }));
}

interface InStore { slug: string | null; app: Record<string, unknown> | null; taken: boolean }

/**
 * The skill's address and what the Store has there. An address another skill
 * of this box uploaded to, with or without an answer, an app of the owner's
 * that is no skill, or whatever stands at one the owner typed is taken:
 * publishing there would replace it.
 */
function inStore(skill: { id: string; name: string }, all: readonly { id: string }[], kept: Record<string, Kept>, status: PublishStatus, asked?: string): InStore {
  const own = kept[skill.id]?.slug ?? slugFromName(skill.name) ?? slugFromName(skill.id.split("/").pop() ?? "");
  const slug = asked ?? own;
  if (!slug) return { slug: null, app: null, taken: false };
  const others = all.some(({ id }) => id !== skill.id && (kept[id]?.slug === slug || (kept[id]?.unanswered?.slug === slug && kept[skill.id]?.slug !== slug)));
  const app = status.apps.find((one) => one.slug === slug) ?? null;
  return others || (app && (app.kind !== "skill" || slug !== own)) ? { slug, app: null, taken: true } : { slug, app, taken: false };
}

const versionOf = (app: Record<string, unknown> | null): string | null => (typeof app?.version === "string" ? app.version : null);

/** The skills made on this box, and which of them are in the Store. */
export async function listMySkills(): Promise<MySkills> {
  const [found, status, all] = await Promise.all([foundSkills(), storePublishStatus(), receipts()]);
  const kept = await settled(all, status.apps);
  const asked = status.linked && status.canPublish !== null;
  const named = await Promise.all(found.map(async (one) => ({ ...one, ...labels(await readMaybe(path.join(one.dir, "SKILL.md")) ?? "", one.dir) })));
  const skills = await Promise.all(named.map(async ({ id, dir, root, name, description }): Promise<MySkill> => {
    if (!asked) return { id, name, description };
    const { slug, app } = inStore({ id, name }, found, kept, status);
    const version = versionOf(app);
    if (!slug || !version) return { id, name, description, store: null };
    return { id, name, description, store: { slug, version, newer: await isNewer({ dir, root }, app!, kept[id]) } };
  }));
  return { skills: skills.sort((a, b) => a.name.localeCompare(b.name)), off: offBecause(status), upgradeUrl: status.upgradeUrl };
}

/** Whether what is here changed after what the Store has. Uploaded from here: by its content. From elsewhere: by the clock. */
async function isNewer(at: Pick<Found, "dir" | "root">, app: Record<string, unknown>, receipt: Kept | undefined): Promise<boolean> {
  const skill = await readSkill(at).catch(() => null);
  if (!skill) return false;
  if (receipt && receipt.version === app.version) return receipt.digest !== skill.digest;
  const published = Date.parse(String(app.updatedAt ?? ""));
  return Number.isFinite(published) && skill.changedAt > published;
}

// ── The screen and the upload ───────────────────────────────────────────────

const stopsUpload = (one: SkillFinding) => one.kind === "secret";

/**
 * One at a time: of two uploads that end together, each would write the
 * other's receipt away. An address goes with the last skill sent there: another
 * that still claims it is not on the box now (see {@link inStore}), and may come back.
 */
let remembering: Promise<unknown> = Promise.resolve();
function remember(id: string, receipt: Kept): Promise<unknown> {
  remembering = remembering.then(async () => {
    const sentTo = (receipt.unanswered ?? receipt).slug;
    const others = Object.entries(await receipts()).map(([other, { unanswered, ...one }]): [string, Kept] => [other, {
      ...(one.slug === receipt.slug || one.slug === sentTo ? {} : one), ...(unanswered && unanswered.slug !== sentTo ? { unanswered } : {}),
    }]);
    await set(RECEIPTS_KEY, { ...Object.fromEntries(others), [id]: receipt });
  })
    .catch((err) => console.warn("[my-skills] uploaded, but not remembered:", err instanceof Error ? err.message : err));
  return remembering;
}

async function screenOf(id: string, found: readonly Found[], asked?: string): Promise<{ screen: SkillScreen; skill: ReadSkill; at: InStore; status: PublishStatus; receipt?: Kept }> {
  const one = found.find((candidate) => candidate.id === id);
  if (!one) throw new SkillError({ code: "not_found" });
  const [skill, known, status, all] = await Promise.all([readSkill(one), knownHere(), storePublishStatus(), receipts()]);
  const kept = await settled(all, status.apps);
  const files: SkillFile[] = [];
  for (const { path: rel, bytes } of skill.files) {
    const text = skillFileText(bytes);
    const findings = checkSkillFile({ path: rel, bytes, text }, known);
    if (rel === "SKILL.md") {
      // The name and the description go public by themselves too, read out of their YAML.
      for (const extra of checkSkillText(`${skill.name}\n${skill.description}`, known)) {
        if (!findings.some((other) => other.kind === extra.kind && (extra.text === null || other.text === extra.text))) findings.push({ ...extra, line: null });
      }
    }
    files.push({ path: rel, size: bytes.length, text, findings });
    // The check is work for the processor; other requests get their turn between two files.
    await new Promise((resolve) => setImmediate(resolve));
  }
  // The owner's own word on the screen, so only a key pasted there is refused.
  if (asked && checkSkillText(asked, known).some(stopsUpload)) throw new SkillError({ code: "slug" });
  const at = inStore({ id, name: skill.name }, found, kept, status, asked);
  const version = versionOf(at.app);
  // At a typed address with nothing there yet, the version stays the one the screen said before.
  const last = version ?? versionOf(inStore({ id, name: skill.name }, found, kept, status).app);
  return {
    skill, at, status, receipt: kept[id],
    screen: {
      id, name: skill.name, description: skill.description, slug: at.slug, version: last ? bumpVersion(last) : "1.0.0", isNew: version === null,
      digest: crypto.createHash("sha256").update(JSON.stringify([skill.digest, files.map((file) => file.findings)])).digest("hex"), files, left: skill.left, off: offBecause(status),
    },
  };
}

/** What would go public, with everything the check found. */
export async function previewSkill(id: string): Promise<SkillScreen> {
  return (await screenOf(id, await foundSkills())).screen;
}

export interface SkillUpload {
  id: string;
  /** What the owner's screen said. */
  digest: string;
  version: string;
  slug: string;
  /** The files the owner said yes to. */
  confirmed: readonly string[];
}

/** One at a time: the receipt of the one before says which addresses are taken. */
const oneUpload = createSerialLock();
/** Upload one skill, as the owner saw it. Throws {@link SkillError} with the reason for anything else. */
export const uploadSkill = (asked: SkillUpload) => oneUpload(() => sendSkill(asked));

async function sendSkill(asked: SkillUpload): Promise<{ created: boolean; version: string; storeUrl: string }> {
  const { screen, skill, at, status, receipt: last } = await screenOf(asked.id, await foundSkills(), asked.slug);
  if (screen.files.some((file) => file.findings.some(stopsUpload))) throw new SkillError({ code: "secret", screen });
  if (screen.digest !== asked.digest) throw new SkillError({ code: "changed", screen });
  // This very upload is in the Store: its answer was lost, or the button was pressed twice.
  if (last?.digest === skill.digest && last.slug === at.slug && last.version === asked.version && versionOf(at.app) === asked.version) {
    const there = mapPublishResponse(200, { app: at.app });
    await remember(asked.id, { slug: last.slug, version: last.version, digest: last.digest, by: last.by });
    if (there.ok) return { created: false, version: asked.version, storeUrl: there.storeUrl };
  }
  const yes = new Set(asked.confirmed);
  const waiting = screen.files.filter((file) => file.findings.length > 0 && !yes.has(file.path)).map((file) => file.path);
  if (waiting.length) throw new SkillError({ code: "confirm", files: waiting, screen });
  if (screen.off) throw new SkillError({ code: screen.off, message: status.message });
  if (!skill.description || skill.description.length > DESCRIPTION_MAX) throw new SkillError({ code: "no_description" });
  if (skill.name.length > NAME_MAX) throw new SkillError({ code: "name_too_long" });
  if (!at.slug || at.slug.length < SLUG_MIN || !MANIFEST_SLUG_RE.test(at.slug) || at.slug.includes("--")) throw new SkillError({ code: "slug" });
  if (at.taken) throw new SkillError({ code: "slug_taken" });
  const { version } = screen;
  if (version !== asked.version) throw new SkillError({ code: "changed", screen });

  const token = await portalToken();
  if (!token) throw new SkillError({ code: "not_linked" });
  // No time of a file: it is nobody's business when the owner worked on it.
  const buffer = await packTarGz(skill.files.map((file) => ({ path: file.path, type: "file" as const, mode: file.executable ? 0o755 : 0o644, mtime: 0, data: file.bytes })), { maxBytes: SKILL_MAX_BYTES * 2 });
  const outcome = await sendPackage({ slug: at.slug, name: skill.name, description: skill.description, kind: "skill", version, iconUrl: "" }, { buffer, size: buffer.length }, token);
  const receipt: Receipt = { slug: at.slug, version, digest: skill.digest, by: accountOf(outcome.ok ? [outcome.app] : status.apps) ?? linkOf(token) };
  if (!outcome.ok) {
    console.warn(`[my-skills] upload refused: ${outcome.code}`);
    if (outcome.retryable) await remember(asked.id, { ...last, unanswered: receipt });
    if (outcome.retryable && outcome.code !== "store_unavailable") throw new SkillError({ code: "unanswered" });
    throw new SkillError({ code: outcome.code, message: publishFailure(outcome.code, outcome.message).message });
  }
  await remember(asked.id, receipt);
  return { created: outcome.created, version, storeUrl: outcome.storeUrl };
}
