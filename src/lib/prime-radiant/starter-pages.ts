/**
 * The starter pages: a few pages about ClawBox, OpenClaw, Hermes Agent,
 * ClawBox AI, Prime Radiant and where to get help, so a new wiki does not
 * open empty. Written ONCE per vault — into a vault `initialise` has just
 * made, or into an initialised one that holds no knowledge page — in one
 * {@link vaultOperation} commit by Prime Radiant (linted, listed in index.md).
 *
 * Once looked at, a vault is marked in the state database (`pass_state`
 * `starter_pages`) whatever was found: deleted starter pages are never added
 * again, and a vault that ever committed a page (an owner may have emptied
 * it since) is never touched. Only what is committed decides: a working tree
 * with any uncommitted change is left alone, undecided, and the files of a
 * seed interrupted before its commit are known by a note written beside the
 * vault first, and taken out on the next look.
 *
 * Every fact comes from the public ClawBox documentation (docs.clawbox.com)
 * or OpenClaw's (docs.openclaw.ai): no prices, versions or dates.
 *
 * SERVER ONLY.
 */

import fs from "fs/promises";
import { createHash } from "crypto";
import path from "@/lib/runtime-path";
import { serializePage } from "./frontmatter";
import { git, restorePaths, trackedAtHead } from "./git";
import { withPluginFields } from "./plugin-compat";
import { isKnowledgePage, pageAbsPath, vaultDir } from "./paths";
import type { Claim, PageFrontmatter, PageType } from "./schema";
import { stateDbExists, withStateDb } from "./state-db";
import { INDEX_FILE, vaultInitialised, vaultOperation } from "./vault";
import { addToIndex } from "./writer";

export const STARTER_STATE_KEY = "starter_pages";
export const STARTER_COMMIT_MESSAGE = "seed: starter pages about ClawBox and OpenClaw";
/** How long a starter page holds before the nightly's checks ask for a re-check (`stale_after`). */
export const STARTER_STALE_DAYS = 180;

const DOMAIN = "clawbox";
const DOCS = "https://docs.clawbox.com";
const OPENCLAW_DOCS = "https://docs.openclaw.ai";
const OPENCLAW_REPO = "https://github.com/openclaw/openclaw";

interface StarterSpec {
  path: string;
  type: PageType;
  title: string;
  /** The claim ids' entity part. */
  entity: string;
  summary: string;
  sources: string[];
  /** fact slug → fact, each from the first of `sources` that says it (`evidence`). */
  facts: Array<{ slug: string; text: string; source: string }>;
  /** The "More" section: other starter pages, then the docs. */
  more: string[];
}

const SPECS: readonly StarterSpec[] = [
  {
    path: "entities/clawbox.md",
    type: "entity",
    title: "ClawBox",
    entity: "clawbox",
    summary:
      "ClawBox is a small, pre-configured AI computer that runs your own AI assistant. Its edition decides the agent, OpenClaw or Hermes Agent, and its desktop opens in a browser at http://clawbox.local.",
    sources: [DOCS, `${DOCS}/quickstart`, `${DOCS}/editions/overview`, `${DOCS}/hardware/clawbox-connect`],
    facts: [
      { slug: "ai-computer", text: "ClawBox is a small, pre-configured AI computer you can reach from Telegram, the web and your other chat apps.", source: DOCS },
      { slug: "editions", text: "Every ClawBox ships as one edition: OpenClaw (the standard product), Hermes, or Dual. The edition decides which AI agent runs the box.", source: `${DOCS}/editions/overview` },
      { slug: "desktop-address", text: "The ClawBox desktop opens in a browser at http://clawbox.local.", source: `${DOCS}/quickstart` },
      { slug: "setup-hotspot", text: "On first boot ClawBox hosts an open Wi-Fi network named ClawBox-Setup, and its setup wizard opens at http://clawbox.local.", source: `${DOCS}/quickstart` },
      { slug: "chat-apps", text: "Telegram, Discord, WhatsApp and email can be linked under Settings → Channels, beside the web chat built into the desktop.", source: `${DOCS}/quickstart` },
    ],
    more: [
      "[[entities/openclaw|OpenClaw]] and [[entities/hermes-agent|Hermes Agent]], the two agents",
      "[[entities/clawbox-ai|ClawBox AI]], the AI that comes with the box",
      "[[entities/prime-radiant|Prime Radiant]], this wiki",
      "[[concepts/getting-help|Getting help]]",
      `[Quickstart](${DOCS}/quickstart)`,
      `[Editions](${DOCS}/editions/overview)`,
      `[ClawBox hardware](${DOCS}/hardware/clawbox-connect)`,
    ],
  },
  {
    path: "entities/openclaw.md",
    type: "entity",
    title: "OpenClaw",
    entity: "openclaw",
    summary:
      "OpenClaw is an open-source, self-hosted AI assistant gateway: one Gateway process connects the chat apps you already use to an AI agent, with any model. It is the agent of the OpenClaw edition of ClawBox.",
    sources: [OPENCLAW_DOCS, `${DOCS}/editions/overview`],
    facts: [
      { slug: "self-hosted-gateway", text: "OpenClaw is a self-hosted gateway that connects chat apps to AI agents, run as a single Gateway process on your own machine.", source: OPENCLAW_DOCS },
      { slug: "multi-channel", text: "One OpenClaw Gateway serves Discord, Signal, Slack, Telegram, WhatsApp and other chat apps at the same time.", source: OPENCLAW_DOCS },
      { slug: "any-model", text: "OpenClaw works with any model, from cloud providers to local model services.", source: OPENCLAW_DOCS },
      { slug: "open-source", text: "OpenClaw is open source, under the MIT licence.", source: OPENCLAW_DOCS },
      { slug: "single-source-of-truth", text: "The OpenClaw Gateway is the single source of truth for sessions, routing and channel connections.", source: OPENCLAW_DOCS },
      { slug: "clawbox-default-edition", text: "OpenClaw is the agent of the standard ClawBox edition, and a box installed with no edition specified is an OpenClaw box.", source: `${DOCS}/editions/overview` },
    ],
    more: [
      "[[entities/clawbox|ClawBox]], the box it runs on",
      "[[entities/hermes-agent|Hermes Agent]], the agent of the other edition",
      `[OpenClaw documentation](${OPENCLAW_DOCS})`,
      `[OpenClaw on GitHub](${OPENCLAW_REPO})`,
      `[ClawBox editions](${DOCS}/editions/overview)`,
    ],
  },
  {
    path: "entities/hermes-agent.md",
    type: "entity",
    title: "Hermes Agent",
    entity: "hermes-agent",
    summary:
      "Hermes Agent is an AI agent by Nous Research. ClawBox Hermes Edition runs it as the box's only agent, on the same hardware, setup wizard, desktop and update path as a standard ClawBox.",
    sources: [`${DOCS}/editions/hermes`, `${DOCS}/editions/overview`],
    facts: [
      { slug: "nous-research", text: "Hermes Agent is an AI agent made by Nous Research.", source: `${DOCS}/editions/hermes` },
      { slug: "only-agent", text: "ClawBox Hermes Edition runs Hermes Agent as the only agent on the box; the OpenClaw gateway is not installed there.", source: `${DOCS}/editions/overview` },
      { slug: "hermes-skills", text: "On the Hermes edition the capability store is Hermes Skills, in place of the App Store.", source: `${DOCS}/editions/overview` },
      { slug: "hermes-dashboard", text: "The Hermes desktop icon opens the Hermes dashboard, Hermes' own web interface, behind the normal ClawBox login.", source: `${DOCS}/editions/hermes` },
      { slug: "device-tools", text: "On the Hermes edition the agent operates the box through the ClawBox device tools, as on OpenClaw.", source: `${DOCS}/editions/hermes` },
    ],
    more: [
      "[[entities/clawbox|ClawBox]], the box it runs on",
      "[[entities/openclaw|OpenClaw]], the agent of the standard edition",
      `[Hermes Edition](${DOCS}/editions/hermes)`,
      `[Editions](${DOCS}/editions/overview)`,
    ],
  },
  {
    path: "entities/clawbox-ai.md",
    type: "entity",
    title: "ClawBox AI",
    entity: "clawbox-ai",
    summary:
      "ClawBox AI is the managed AI service ClawBox ships with, and the provider the setup wizard recommends: connect the box to your ClawBox account and the assistant works, with no API key to obtain.",
    sources: [`${DOCS}/guides/clawbox-ai`, `${DOCS}/quickstart`],
    facts: [
      { slug: "managed-service", text: "ClawBox AI is the managed AI service that ClawBox ships with; it needs no API key and no billing relationship with a model vendor.", source: `${DOCS}/guides/clawbox-ai` },
      { slug: "connect", text: "A box connects to ClawBox AI under Settings → Providers: the box shows a short code to enter on an authorization page.", source: `${DOCS}/guides/clawbox-ai` },
      { slug: "plans", text: "ClawBox AI comes in plans; a plan decides how much use you get and which device features are unlocked.", source: `${DOCS}/guides/clawbox-ai` },
      { slug: "plan-from-account", text: "The plan is read from your ClawBox account, so an upgrade there reaches the box without entering anything again.", source: `${DOCS}/guides/clawbox-ai` },
      { slug: "optional", text: "ClawBox AI is optional: a box can run on your own provider key or subscription, or on the models on the box.", source: `${DOCS}/guides/clawbox-ai` },
    ],
    more: [
      "[[entities/clawbox|ClawBox]], the box it powers",
      "[[entities/prime-radiant|Prime Radiant]], which can write its pages with it",
      `[ClawBox AI](${DOCS}/guides/clawbox-ai)`,
    ],
  },
  {
    path: "entities/prime-radiant.md",
    type: "entity",
    title: "Prime Radiant",
    entity: "prime-radiant",
    summary:
      "Prime Radiant is this wiki: a living wiki the box keeps for you. It writes pages and facts from your documents, checks them every night, and asks you to settle what it cannot settle alone.",
    sources: [`${DOCS}/guides/prime-radiant`],
    facts: [
      { slug: "pages-from-documents", text: "Prime Radiant writes a page for each document you add, with the facts it found, where each came from and how sure it is.", source: `${DOCS}/guides/prime-radiant` },
      { slug: "add-documents", text: "Documents are added on the Add tab, from folders on the box or by dropping files.", source: `${DOCS}/guides/prime-radiant` },
      { slug: "nightly", text: "Every night Prime Radiant tidies the wiki, looks for facts that contradict each other, and runs its checks.", source: `${DOCS}/guides/prime-radiant` },
      { slug: "review", text: "The Review tab holds the questions the wiki cannot answer alone; keeping or writing an answer marks the fact as verified by you.", source: `${DOCS}/guides/prime-radiant` },
      { slug: "verified-pages", text: "A page you have verified is never rewritten by the nightly pass without asking you first.", source: `${DOCS}/guides/prime-radiant` },
      { slug: "history", text: "Each change to the wiki is one commit in the page's History; most changes can be undone there, a verification cannot.", source: `${DOCS}/guides/prime-radiant` },
    ],
    more: [
      "[[entities/clawbox-ai|ClawBox AI]], one of the models that can write the pages",
      "[[entities/clawbox|ClawBox]], the box it lives on",
      "[[concepts/getting-help|Getting help]]",
      `[Prime Radiant](${DOCS}/guides/prime-radiant)`,
    ],
  },
  {
    path: "concepts/getting-help.md",
    type: "howto",
    title: "Getting help",
    entity: "getting-help",
    summary:
      "Where to look when your ClawBox needs help: the documentation at docs.clawbox.com, its symptom-first troubleshooting guide, the recovery options, and how to update the box.",
    sources: [DOCS, `${DOCS}/support/troubleshooting`, `${DOCS}/support/recovery`, `${DOCS}/support/updating`],
    facts: [
      { slug: "documentation", text: "The ClawBox documentation is at https://docs.clawbox.com.", source: DOCS },
      { slug: "troubleshooting", text: "The troubleshooting guide starts from the symptom: each one names the likely cause, then the steps on the ClawBox screen first and over SSH second.", source: `${DOCS}/support/troubleshooting` },
      { slug: "recovery-order", text: "The recovery options run from least to most drastic: reset the password, restart the services, a safe reinstall, and a factory reset.", source: `${DOCS}/support/recovery` },
      { slug: "factory-reset", text: "Only a factory reset erases settings, AI keys, chats and Telegram pairing; the other recovery options keep them.", source: `${DOCS}/support/recovery` },
      { slug: "update-keeps-data", text: "An update keeps your settings, AI keys, chats and channel tokens; start it from Settings → System Update, or from Telegram.", source: `${DOCS}/support/updating` },
      { slug: "owner-updates", text: "Only the owner account can update the box; members of staff cannot.", source: `${DOCS}/support/updating` },
    ],
    more: [
      "[[entities/clawbox|ClawBox]]",
      "[[entities/prime-radiant|Prime Radiant]], this wiki",
      `[Troubleshooting](${DOCS}/support/troubleshooting)`,
      `[Recovery](${DOCS}/support/recovery)`,
      `[Updating ClawBox](${DOCS}/support/updating)`,
      `[OpenClaw documentation](${OPENCLAW_DOCS})`,
    ],
  },
];

/** Where the starter pages go. */
export const STARTER_PAGE_PATHS: readonly string[] = SPECS.map((s) => s.path);

/** `now` plus `days`, as the ISO date `stale_after` takes. */
function isoDateAfter(now: Date, days: number): string {
  return new Date(now.getTime() + days * 86_400_000).toISOString().slice(0, 10);
}

/** The starter pages as they are written at `now`: path, frontmatter and body. */
export function starterPages(now: Date = new Date()): Array<{ path: string; frontmatter: PageFrontmatter; body: string }> {
  const at = now.toISOString();
  return SPECS.map((spec) => {
    const claims: Claim[] = spec.facts.map((f) => ({
      id: `${DOMAIN}/${spec.entity}/${f.slug}`,
      text: f.text,
      confidence: 0.9,
      status: "supported",
      updatedAt: at,
      evidence: [{ kind: "source", path: f.source }],
    }));
    const frontmatter: PageFrontmatter = {
      type: spec.type,
      title: spec.title,
      domain: DOMAIN,
      owner: "unassigned",
      status: "stable",
      generated: { at, by: "prime-radiant" },
      verified: null,
      stale_after: isoDateAfter(now, STARTER_STALE_DAYS),
      sources: spec.sources,
      privacy: "public",
      checked_by: "flash",
      claims,
      retiredClaimIds: [],
    };
    const body = [
      spec.summary,
      ["## Key facts", "", ...spec.facts.map((f) => `- ${f.text}`)].join("\n"),
      ["## More", "", ...spec.more.map((m) => `- ${m}`)].join("\n"),
    ].join("\n\n");
    return { path: spec.path, frontmatter, body: `${body}\n` };
  });
}

/** Whether `vault` was already looked at for starter pages. Never creates the database. */
export function starterPagesDone(vault: string = vaultDir()): boolean {
  if (!stateDbExists(vault)) return false;
  return withStateDb(vault, (db) => !!db.prepare("SELECT 1 AS one FROM pass_state WHERE key = ?").get(STARTER_STATE_KEY));
}

function recordStarterPagesDone(vault: string, value: "seeded" | "had-pages", at: string): void {
  withStateDb(vault, (db) => {
    // The first record stands: a second look (two inits at once) never rewrites it.
    db.prepare(`INSERT INTO pass_state (key, value, at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING`).run(STARTER_STATE_KEY, value, at);
  });
}

export interface StarterPagesResult {
  /** The pages this call wrote; empty when it wrote none. */
  seeded: string[];
  commit: string | null;
}

/**
 * Write the starter pages into `vault` when it is initialised, never
 * committed a knowledge page and was never looked at before; then mark it, so this never
 * happens twice. A vault that does not exist yet is left alone and not marked.
 * Throws when the commit fails (nothing is marked then, so it is tried again).
 */
export async function seedStarterPagesOnce(vault: string = vaultDir(), now: () => Date = () => new Date()): Promise<StarterPagesResult> {
  const nothing: StarterPagesResult = { seeded: [], commit: null };
  // A browser test that counts its own pages from an empty wiki switches them off (nothing is marked).
  if (process.env.PRIME_RADIANT_STARTER_PAGES === "0") return nothing;
  if (!(await vaultInitialised(vault)) || starterPagesDone(vault)) return nothing;
  const at = now();
  const op = await vaultOperation(
    STARTER_COMMIT_MESSAGE,
    async (tx) => {
      if (starterPagesDone(vault)) return { seeded: [] as string[], hadPages: false };
      await cleanInterruptedSeed(vault);
      // An owner's uncommitted change (an edited index.md) is never folded into our commit, nor undone by
      // its rollback: no seed and no decision, so it is tried again on a clean tree.
      if ((await git(vault, ["status", "--porcelain", "--untracked-files=all"])).stdout.trim() !== "") return { seeded: [] as string[], hadPages: false };
      // Decided from what is committed only (the tree is clean): a vault emptied by its owner had pages too.
      if (await pageEverCommitted(vault)) return { seeded: [] as string[], hadPages: true };
      const snapshot = await tx.snapshot();
      const pages = starterPages(at);
      // A page git does not see (one .gitignore hides), or anything at a starter path, is the owner's: never
      // written over (nor deleted by a rollback). No seed and no decision.
      const taken = await Promise.all(pages.map((p) => fs.lstat(pageAbsPath(vault, p.path)).then(() => true, (err) => (err as NodeJS.ErrnoException).code !== "ENOENT")));
      // So is an index.md HEAD does not have (an untracked, ignored one).
      const ownIndex = (await fs.lstat(path.join(vault, INDEX_FILE)).then(() => true, () => false)) && !(await trackedAtHead(vault, INDEX_FILE));
      if (snapshot.pages.length > 0 || taken.some(Boolean) || ownIndex) return { seeded: [] as string[], hadPages: false };
      const files = pages.map((p) => ({ path: p.path, text: serializePage(withPluginFields(p.path, p.frontmatter), p.body) }));
      files.push({ path: INDEX_FILE, text: addToIndex(snapshot.indexBody, pages.map((p) => ({ path: p.path, title: p.frontmatter.title }))) });
      // Written before the first file and removed after the commit: what an interrupted seed left is known as ours.
      await fs.writeFile(pendingFile(vault), JSON.stringify({ files: files.map((f) => ({ path: f.path, sha256: sha256(f.text), text: f.text })) }), { mode: 0o600 });
      for (const f of files) await tx.write(f.path, f.text);
      return { seeded: pages.map((p) => p.path), hadPages: false };
    },
    { vault, now: at },
  );
  try {
    if (op.result.seeded.length > 0) recordStarterPagesDone(vault, "seeded", at.toISOString());
    else if (op.result.hadPages) recordStarterPagesDone(vault, "had-pages", at.toISOString());
  } catch (err) {
    // The pages are committed: the next look finds them (or their history) and marks the vault then.
    console.warn(`[prime-radiant] starter pages could not be recorded: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (op.result.seeded.length > 0) await fs.rm(pendingFile(vault), { force: true });
  return { seeded: op.result.seeded, commit: op.commit };
}

/** Beside the vault, like the state database: never a file of the vault's own. */
function pendingFile(vault: string): string {
  return path.join(path.dirname(vault), "starter-pages.pending.json");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Take out what a seed interrupted before its commit left: only a starter
 * page or index.md that is uncommitted and still exactly as the seed wrote
 * it. Anything else (an owner's edit since) stays, and makes the tree dirty.
 * Callers hold the vault's lock (a seed, and the memory-wiki adoption before
 * it commits index.md). Returns the paths it put back or took out.
 */
export async function cleanInterruptedSeed(vault: string): Promise<string[]> {
  let listed: unknown;
  try {
    listed = (JSON.parse(await fs.readFile(pendingFile(vault), "utf8")) as { files?: unknown }).files;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    listed = [];
  }
  const ours: string[] = [];
  for (const f of Array.isArray(listed) ? (listed as Array<{ path?: unknown; sha256?: unknown; text?: unknown }>) : []) {
    if (typeof f?.path !== "string" || (f.path !== INDEX_FILE && !STARTER_PAGE_PATHS.includes(f.path))) continue;
    // The atomic write's temp file of this path (vault.ts: `<file>.tmp-<pid>-<ms>`), left when the seed stopped
    // before its rename: only a plain file nobody staged or committed (HEAD included), holding the seed's text or,
    // when the write itself stopped, a byte prefix of it (empty included).
    const abs = path.join(vault, ...f.path.split("/"));
    // Never through a symlinked folder (one out of the vault included): only the vault's own folders are gone into.
    if ((await fs.realpath(path.dirname(abs)).catch(() => null)) !== path.join(await fs.realpath(vault), path.dirname(f.path))) continue;
    const name = path.basename(abs);
    for (const entry of await fs.readdir(path.dirname(abs)).catch(() => [] as string[])) {
      if (!entry.startsWith(`${name}.tmp-`) || !/^\d+-\d+$/.test(entry.slice(name.length + 5))) continue;
      const tmpRel = f.path.includes("/") ? `${f.path.slice(0, f.path.lastIndexOf("/"))}/${entry}` : entry;
      if (!(await fs.lstat(path.join(path.dirname(abs), entry))).isFile() || (await git(vault, ["ls-files", "--", tmpRel])).stdout.trim() !== "" || (await trackedAtHead(vault, tmpRel))) continue;
      const tmpBytes = await fs.readFile(path.join(path.dirname(abs), entry));
      // The note's own copy of the seed's text, when it has an intact one; an older note has only the hash.
      const seedBytes = typeof f.text === "string" && sha256(f.text) === f.sha256 ? Buffer.from(f.text, "utf8") : null;
      if (seedBytes ? tmpBytes.length > seedBytes.length || !seedBytes.subarray(0, tmpBytes.length).equals(tmpBytes) : sha256(tmpBytes.toString("utf8")) !== f.sha256) continue;
      await fs.rm(path.join(path.dirname(abs), entry), { force: true });
    }
    let text: string;
    try {
      text = await fs.readFile(abs, "utf8");
    } catch {
      continue;
    }
    if (sha256(text) !== f.sha256) continue;
    // Committed as it is: the seed's commit went through.
    if ((await git(vault, ["status", "--porcelain", "--", f.path])).stdout.trim() === "") continue;
    // What is staged must be the seed's or HEAD's too (no entry only where HEAD has none): an owner's staged
    // draft (`MM`), staged deletion or unmerged entry is never reset.
    const entries = (await git(vault, ["ls-files", "-s", "--", f.path])).stdout.trim().split("\n").filter(Boolean);
    // Any stage but 0 is an unmerged entry, a single stage-1 one whose blob is HEAD's included.
    if (entries.some((e) => e.split(/\s+/)[2] !== "0")) continue;
    const staged = entries[0]?.split(/\s+/)[1] ?? "";
    const seedBlob = (await git(vault, ["hash-object", "--", f.path])).stdout.trim();
    const headBlob = (await git(vault, ["rev-parse", "--verify", "--quiet", `HEAD:${f.path}`], { allowFail: true })).stdout.trim();
    if (staged !== seedBlob && staged !== headBlob) continue;
    ours.push(f.path);
  }
  await restorePaths(vault, ours);
  await fs.rm(pendingFile(vault), { force: true });
  return ours;
}

/** Whether any knowledge page was ever committed on the vault's current branch. */
async function pageEverCommitted(vault: string): Promise<boolean> {
  const added = await git(vault, ["log", "-z", "--no-renames", "--diff-filter=A", "--name-only", "--format=", "HEAD"]);
  return added.stdout.split(/[\0\n]/).some((rel) => rel !== "" && isKnowledgePage(rel.trim()));
}
