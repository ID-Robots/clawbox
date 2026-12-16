/**
 * The starter pages (starter-pages.ts): a new or empty vault gets them once,
 * linted clean and listed in index.md; a vault with pages is never touched;
 * a deleted starter page never comes back. Real git in a tmp dir.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const shard = vi.hoisted(() => ({ scheduleReindexAfterCommit: vi.fn() }));
vi.mock("@/lib/prime-radiant/shard-index", () => shard);
/** A process that dies between writing the starter files and committing them: no commit, nothing put back. */
const crash = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/prime-radiant/git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/prime-radiant/git")>();
  return {
    ...actual,
    commitPaths: async (...args: Parameters<typeof actual.commitPaths>) => {
      if (crash.on) throw new Error("process died");
      return actual.commitPaths(...args);
    },
    restorePaths: async (...args: Parameters<typeof actual.restorePaths>) => (crash.on ? undefined : actual.restorePaths(...args)),
  };
});

import { commitCount, git, headCommit } from "@/lib/prime-radiant/git";
import { lintVault } from "@/lib/prime-radiant/lint";
import { validateFrontmatter } from "@/lib/prime-radiant/schema";
import {
  seedStarterPagesOnce,
  STARTER_COMMIT_MESSAGE,
  STARTER_PAGE_PATHS,
  STARTER_STALE_DAYS,
  starterPages,
  starterPagesDone,
} from "@/lib/prime-radiant/starter-pages";
import { ensureVault, readVaultSnapshot, vaultOperation } from "@/lib/prime-radiant/vault";
import { adoptPluginPages } from "@/lib/prime-radiant/plugin-repair";
import { pageText } from "../helpers/prime-radiant-fixtures";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/** A page as memory-wiki's create_synthesis writes it (its own frontmatter): what the adoption converts. */
const PLUGIN_SYNTHESIS = [
  "---",
  "pageType: synthesis",
  "id: synthesis.acme-roadmap",
  "title: Acme roadmap",
  "sourceIds:",
  "  - source.acme-plan",
  "status: active",
  'updatedAt: "2026-03-02T09:00:00.000Z"',
  "---",
  "# Acme roadmap",
  "",
  "Acme Widgets Ltd plans the green widget for the third quarter.",
  "",
].join("\n");

const base = fs.mkdtempSync(path.join(os.tmpdir(), "prime-radiant-starter-"));
let n = 0;
/** Each vault in a folder of its own: the state database sits beside it. */
const newVault = () => path.join(base, `case-${++n}`, "vault");
const NOW = new Date("2026-03-01T10:00:00Z");

afterEach(() => {
  delete process.env.PRIME_RADIANT_STARTER_PAGES;
  crash.on = false;
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe("starter pages: content", () => {
  it("is valid frontmatter, sourced from the docs, unverified, with a stale_after", () => {
    const pages = starterPages(NOW);
    expect(pages.map((p) => p.path)).toEqual(STARTER_PAGE_PATHS);
    expect(pages.length).toBeGreaterThanOrEqual(5);
    for (const p of pages) {
      expect(validateFrontmatter(p.frontmatter)).toMatchObject({ ok: true });
      expect(p.frontmatter.verified).toBeNull();
      expect(p.frontmatter.claims.every((c) => !c.verified && c.status !== "verified")).toBe(true);
      expect(p.frontmatter.stale_after).toBe(new Date(NOW.getTime() + STARTER_STALE_DAYS * 86_400_000).toISOString().slice(0, 10));
      expect(p.frontmatter.sources.length).toBeGreaterThan(0);
      for (const s of p.frontmatter.sources) expect(s).toMatch(/^https:\/\/(docs\.clawbox\.com|docs\.openclaw\.ai)(\/|$)/);
      expect(p.frontmatter.claims.length).toBeGreaterThanOrEqual(3);
      expect(p.frontmatter.claims.length).toBeLessThanOrEqual(6);
      expect(p.body).toContain("## More");
    }
  });

  it("names no prices, no IP address and the box only as clawbox.local", () => {
    const text = starterPages(NOW).map((p) => `${JSON.stringify(p.frontmatter.claims)}\n${p.body}`).join("\n");
    expect(text).not.toMatch(/[€$£]\s?\d|\d\s?(€|EUR|USD)/);
    expect(text).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/);
    expect(text).toContain("http://clawbox.local");
  });
});

describe("starter pages: when they are written", () => {
  it("a fresh vault gets them in one Prime Radiant commit, listed in index.md, lint clean", async () => {
    const vault = newVault();
    await ensureVault(vault);
    const res = await seedStarterPagesOnce(vault, () => NOW);
    expect(res.seeded).toEqual(STARTER_PAGE_PATHS);
    expect(res.commit).toMatch(/^[0-9a-f]{7,}$/);
    expect(await headCommit(vault)).toMatchObject({ subject: STARTER_COMMIT_MESSAGE, author: "Prime Radiant" });
    expect(await commitCount(vault)).toBe(2);

    const snap = await readVaultSnapshot(vault);
    expect(snap.pages.map((p) => p.path).sort()).toEqual([...STARTER_PAGE_PATHS].sort());
    expect(snap.pages.every((p) => p.parsed.ok)).toBe(true);
    for (const p of STARTER_PAGE_PATHS) expect(snap.indexBody).toContain(`[[${p.replace(/\.md$/, "")}]]`);
    const report = lintVault(snap, { now: NOW });
    expect(report.findings).toEqual([]);
    expect(report).toMatchObject({ errors: 0, warnings: 0, ok: true });
    expect(starterPagesDone(vault)).toBe(true);
  });

  it("an initialised vault with no pages gets them once: a second call writes nothing", async () => {
    const vault = newVault();
    await ensureVault(vault);
    expect((await seedStarterPagesOnce(vault, () => NOW)).seeded).toHaveLength(STARTER_PAGE_PATHS.length);
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect(await commitCount(vault)).toBe(2);
  });

  it("a vault that has pages is never touched, not even once it is emptied", async () => {
    const vault = newVault();
    await vaultOperation("ingest: own", async (tx) => {
      await tx.write("concepts/own.md", pageText({ title: "Own page", sources: ["notes.txt"] }, "An owner's page.\n"));
      await tx.write("index.md", "# Index\n\n- [[concepts/own]]\n");
    }, { vault });
    const before = await commitCount(vault);
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect(await commitCount(vault)).toBe(before);
    expect(starterPagesDone(vault)).toBe(true);

    await vaultOperation("delete: own", async (tx) => {
      await tx.remove("concepts/own.md");
      await tx.write("index.md", "# Index\n");
    }, { vault });
    expect((await seedStarterPagesOnce(vault, () => NOW)).seeded).toEqual([]);
    expect((await readVaultSnapshot(vault)).pages).toEqual([]);
  });

  it("a vault its owner emptied before any look is not seeded either (its history had pages)", async () => {
    const vault = newVault();
    await vaultOperation("ingest: own", async (tx) => {
      await tx.write("concepts/own.md", pageText({ title: "Own page", sources: ["notes.txt"] }, "An owner's page.\n"));
      await tx.write("index.md", "# Index\n\n- [[concepts/own]]\n");
    }, { vault });
    await vaultOperation("delete: own", async (tx) => {
      await tx.remove("concepts/own.md");
      await tx.write("index.md", "# Index\n");
    }, { vault });
    expect(starterPagesDone(vault)).toBe(false);
    const before = await commitCount(vault);
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect(await commitCount(vault)).toBe(before);
    expect(starterPagesDone(vault)).toBe(true);
  });

  it("a page that came in through a rename counts as one the vault had", async () => {
    const vault = newVault();
    await ensureVault(vault);
    fs.writeFileSync(path.join(vault, "notes.txt"), "An owner's page.\n");
    await git(vault, ["add", "notes.txt"]);
    await git(vault, ["commit", "--quiet", "-m", "notes"]);
    fs.mkdirSync(path.join(vault, "concepts"));
    await git(vault, ["mv", "notes.txt", "concepts/own.md"]);
    await git(vault, ["commit", "--quiet", "-m", "rename"]);
    await git(vault, ["rm", "--quiet", "concepts/own.md"]);
    await git(vault, ["commit", "--quiet", "-m", "delete"]);
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect(starterPagesDone(vault)).toBe(true);
  });

  it("an uncommitted owner edit stops the seed, is kept, and leaves the decision for a clean tree", async () => {
    const vault = newVault();
    await ensureVault(vault);
    const index = path.join(vault, "index.md");
    fs.appendFileSync(index, "\nA draft line of the owner's.\n");
    const draft = fs.readFileSync(index, "utf8");
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect(fs.readFileSync(index, "utf8")).toBe(draft);
    expect(starterPagesDone(vault)).toBe(false);
    expect(await commitCount(vault)).toBe(1);
    // Once the owner commits it, the next look seeds, the draft kept.
    await git(vault, ["commit", "--quiet", "-am", "owner draft"]);
    expect((await seedStarterPagesOnce(vault, () => NOW)).seeded).toEqual(STARTER_PAGE_PATHS);
    expect(fs.readFileSync(index, "utf8")).toContain("A draft line of the owner's.");
  });

  it("a seed interrupted before its commit is taken out and done again, once", async () => {
    const vault = newVault();
    await ensureVault(vault);
    crash.on = true;
    await expect(seedStarterPagesOnce(vault, () => NOW)).rejects.toThrow("process died");
    crash.on = false;
    expect((await readVaultSnapshot(vault)).pages).toHaveLength(STARTER_PAGE_PATHS.length);
    expect(await commitCount(vault)).toBe(1);
    expect(starterPagesDone(vault)).toBe(false);

    const res = await seedStarterPagesOnce(vault, () => NOW);
    expect(res.seeded).toEqual(STARTER_PAGE_PATHS);
    expect(await commitCount(vault)).toBe(2);
    expect((await git(vault, ["status", "--porcelain"])).stdout.trim()).toBe("");
    expect((await readVaultSnapshot(vault)).indexBody?.match(/\[\[entities\/clawbox\]\]/g)).toHaveLength(1);
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
  });

  it("never takes out a leftover the owner changed since: it stays, and nothing is seeded or decided", async () => {
    const vault = newVault();
    await ensureVault(vault);
    crash.on = true;
    await expect(seedStarterPagesOnce(vault, () => NOW)).rejects.toThrow("process died");
    crash.on = false;
    const edited = path.join(vault, "entities", "openclaw.md");
    fs.appendFileSync(edited, "\nThe owner's own line.\n");
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect(fs.readFileSync(edited, "utf8")).toContain("The owner's own line.");
    expect(fs.existsSync(path.join(vault, "entities", "clawbox.md"))).toBe(false);
    expect(starterPagesDone(vault)).toBe(false);
    expect(await commitCount(vault)).toBe(1);
  });

  it("an owner page .gitignore hides is never written over, and nothing is decided", async () => {
    const vault = newVault();
    await ensureVault(vault);
    fs.appendFileSync(path.join(vault, ".gitignore"), "entities/\n");
    await git(vault, ["commit", "--quiet", "-am", "ignore entities"]);
    fs.mkdirSync(path.join(vault, "entities"));
    const own = path.join(vault, "entities", "clawbox.md");
    const text = pageText({ title: "Our own ClawBox notes", sources: ["notes.txt"] }, "The owner's page.\n");
    fs.writeFileSync(own, text);
    expect((await git(vault, ["status", "--porcelain", "--untracked-files=all"])).stdout.trim()).toBe("");
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect(fs.readFileSync(own, "utf8")).toBe(text);
    expect(starterPagesDone(vault)).toBe(false);
    expect(await commitCount(vault)).toBe(2);
  });

  it("an ignored owner page at any other path stops the seed too", async () => {
    const vault = newVault();
    await ensureVault(vault);
    fs.appendFileSync(path.join(vault, ".gitignore"), "notes/\n");
    await git(vault, ["commit", "--quiet", "-am", "ignore notes"]);
    fs.mkdirSync(path.join(vault, "notes"));
    fs.writeFileSync(path.join(vault, "notes", "private.md"), pageText({ title: "Private notes", sources: ["notes.txt"] }, "The owner's page.\n"));
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    for (const p of STARTER_PAGE_PATHS) expect(fs.existsSync(path.join(vault, ...p.split("/")))).toBe(false);
    expect(starterPagesDone(vault)).toBe(false);
    expect(await commitCount(vault)).toBe(2);
  });

  it("an index.md HEAD does not have (untracked, ignored) is the owner's: kept, nothing seeded or decided", async () => {
    const vault = newVault();
    await ensureVault(vault);
    await git(vault, ["rm", "--quiet", "--cached", "index.md"]);
    fs.appendFileSync(path.join(vault, ".gitignore"), "/index.md\n");
    await git(vault, ["commit", "--quiet", "-am", "keep index.md private"]);
    const index = path.join(vault, "index.md");
    fs.writeFileSync(index, "# My own index\n\nPrivate.\n");
    expect((await git(vault, ["status", "--porcelain", "--untracked-files=all"])).stdout.trim()).toBe("");
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect(fs.readFileSync(index, "utf8")).toBe("# My own index\n\nPrivate.\n");
    expect(starterPagesDone(vault)).toBe(false);
  });

  it("anything already at a starter path (an ignored symlink) stays, and nothing is decided", async () => {
    const vault = newVault();
    await ensureVault(vault);
    fs.appendFileSync(path.join(vault, ".gitignore"), "entities/\n");
    await git(vault, ["commit", "--quiet", "-am", "ignore entities"]);
    fs.mkdirSync(path.join(vault, "entities"));
    const link = path.join(vault, "entities", "clawbox.md");
    fs.symlinkSync(path.join(base, "elsewhere.md"), link);
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(vault, "entities", "openclaw.md"))).toBe(false);
    expect(starterPagesDone(vault)).toBe(false);
  });

  it("never resets an owner's staged draft of an interrupted seed's file (MM), and nothing is seeded or decided", async () => {
    const vault = newVault();
    await ensureVault(vault);
    crash.on = true;
    await expect(seedStarterPagesOnce(vault, () => NOW)).rejects.toThrow("process died");
    crash.on = false;
    const index = path.join(vault, "index.md");
    const seedText = fs.readFileSync(index, "utf8");
    fs.writeFileSync(index, `${seedText}\nThe owner's staged draft.\n`);
    await git(vault, ["add", "index.md"]);
    fs.writeFileSync(index, seedText);
    expect((await git(vault, ["status", "--porcelain", "--", "index.md"])).stdout).toContain("MM index.md");
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect((await git(vault, ["show", ":index.md"])).stdout).toContain("The owner's staged draft.");
    expect(starterPagesDone(vault)).toBe(false);
    expect(await commitCount(vault)).toBe(1);
  });

  it("never resets an owner's staged deletion of an interrupted seed's index.md", async () => {
    const vault = newVault();
    await ensureVault(vault);
    crash.on = true;
    await expect(seedStarterPagesOnce(vault, () => NOW)).rejects.toThrow("process died");
    crash.on = false;
    await git(vault, ["rm", "--quiet", "--cached", "index.md"]);
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect((await git(vault, ["ls-files", "--", "index.md"])).stdout.trim()).toBe("");
    expect(starterPagesDone(vault)).toBe(false);
    expect(await commitCount(vault)).toBe(1);
  });

  it("never clears an unmerged entry, a single stage-1 one whose blob is HEAD's included", async () => {
    const vault = newVault();
    await ensureVault(vault);
    crash.on = true;
    await expect(seedStarterPagesOnce(vault, () => NOW)).rejects.toThrow("process died");
    crash.on = false;
    const headBlob = (await git(vault, ["rev-parse", "HEAD:index.md"])).stdout.trim();
    await git(vault, ["update-index", "--index-info"], { input: `0 ${"0".repeat(40)}\tindex.md\n100644 ${headBlob} 1\tindex.md\n` });
    expect((await git(vault, ["ls-files", "-s", "--", "index.md"])).stdout.trim()).toBe(`100644 ${headBlob} 1\tindex.md`);
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect((await git(vault, ["ls-files", "-s", "--", "index.md"])).stdout.trim()).toBe(`100644 ${headBlob} 1\tindex.md`);
    expect(starterPagesDone(vault)).toBe(false);
  });

  it("takes out the temp file an interrupted seed's write left, and then seeds; an owner's own stays", async () => {
    const vault = newVault();
    await ensureVault(vault);
    crash.on = true;
    await expect(seedStarterPagesOnce(vault, () => NOW)).rejects.toThrow("process died");
    crash.on = false;
    // Stopped before its rename: the page is not there yet, only its temp file with the seed's text.
    const tmp = path.join(vault, "entities", "prime-radiant.md.tmp-4242-1765000000000");
    fs.renameSync(path.join(vault, "entities", "prime-radiant.md"), tmp);
    // Not the seed's: a temp-like name of a path the seed never wrote, one the owner staged, and near misses
    // beside a listed path (not the exact temp name, not a plain file).
    const other = path.join(vault, "entities", "own.md.tmp-4242-1765000000000");
    fs.writeFileSync(other, "owner notes\n");
    const staged = path.join(vault, "entities", "hermes-agent.md.tmp-7-8");
    fs.writeFileSync(staged, "staged by the owner\n");
    await git(vault, ["add", "entities/hermes-agent.md.tmp-7-8"]);
    const nearName = path.join(vault, "entities", "clawbox.md.tmp-old");
    fs.writeFileSync(nearName, "owner\n");
    const nearLink = path.join(vault, "entities", "openclaw.md.tmp-1-2");
    fs.symlinkSync(path.join(base, "elsewhere.md"), nearLink);
    // A listed folder that is a symlink out of the vault is never gone into: what is there stays.
    const outside = path.join(path.dirname(vault), "outside-concepts");
    fs.renameSync(path.join(vault, "concepts"), outside);
    fs.symlinkSync(outside, path.join(vault, "concepts"));
    fs.writeFileSync(path.join(outside, "getting-help.md.tmp-4242-1765000000000"), "elsewhere\n");
    const outsideBefore = fs.readdirSync(outside).sort();

    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect(fs.existsSync(tmp)).toBe(false);
    expect(fs.readFileSync(other, "utf8")).toBe("owner notes\n");
    expect(fs.readFileSync(staged, "utf8")).toBe("staged by the owner\n");
    expect(fs.readFileSync(nearName, "utf8")).toBe("owner\n");
    expect(fs.lstatSync(nearLink).isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(outside).sort()).toEqual(outsideBefore);
    expect(starterPagesDone(vault)).toBe(false);

    // The owner's own gone, the next look seeds once.
    for (const f of [other, nearName, nearLink, path.join(vault, "concepts")]) fs.rmSync(f);
    await git(vault, ["rm", "--quiet", "--cached", "entities/hermes-agent.md.tmp-7-8"]);
    fs.rmSync(staged);
    expect((await seedStarterPagesOnce(vault, () => NOW)).seeded).toEqual(STARTER_PAGE_PATHS);
    expect((await git(vault, ["status", "--porcelain", "--untracked-files=all"])).stdout.trim()).toBe("");
    expect(fs.readdirSync(outside).sort()).toEqual(outsideBefore);
  });

  it("takes out a temp file the seed's write stopped in (a cut-off byte prefix of its text), and then seeds once", async () => {
    const vault = newVault();
    await ensureVault(vault);
    crash.on = true;
    await expect(seedStarterPagesOnce(vault, () => NOW)).rejects.toThrow("process died");
    crash.on = false;
    // Cut inside a multi-byte character ("→"): the write stops at any byte.
    const page = path.join(vault, "entities", "clawbox.md");
    const bytes = fs.readFileSync(page);
    const cut = bytes.indexOf(Buffer.from("→")) + 1;
    expect(cut).toBeGreaterThan(0);
    fs.rmSync(page);
    const tmp = path.join(vault, "entities", "clawbox.md.tmp-4242-1765000000000");
    fs.writeFileSync(tmp, bytes.subarray(0, cut));
    expect((await seedStarterPagesOnce(vault, () => NOW)).seeded).toEqual(STARTER_PAGE_PATHS);
    expect(fs.existsSync(tmp)).toBe(false);
    expect(await commitCount(vault)).toBe(2);
    expect((await git(vault, ["status", "--porcelain", "--untracked-files=all"])).stdout.trim()).toBe("");
  });

  it("takes out an empty temp file (the seed's write stopped before its first byte), and then seeds once", async () => {
    const vault = newVault();
    await ensureVault(vault);
    crash.on = true;
    await expect(seedStarterPagesOnce(vault, () => NOW)).rejects.toThrow("process died");
    crash.on = false;
    fs.rmSync(path.join(vault, "entities", "prime-radiant.md"));
    const tmp = path.join(vault, "entities", "prime-radiant.md.tmp-4242-1765000000000");
    fs.writeFileSync(tmp, "");
    expect((await seedStarterPagesOnce(vault, () => NOW)).seeded).toEqual(STARTER_PAGE_PATHS);
    expect(fs.existsSync(tmp)).toBe(false);
    expect(await commitCount(vault)).toBe(2);
    expect((await git(vault, ["status", "--porcelain", "--untracked-files=all"])).stdout.trim()).toBe("");
  });

  it("keeps a file named like the seed's temp file that does not hold the seed's text (an owner's)", async () => {
    const vault = newVault();
    await ensureVault(vault);
    crash.on = true;
    await expect(seedStarterPagesOnce(vault, () => NOW)).rejects.toThrow("process died");
    crash.on = false;
    const tmp = path.join(vault, "entities", "prime-radiant.md.tmp-4242-1765000000000");
    fs.renameSync(path.join(vault, "entities", "prime-radiant.md"), tmp);
    fs.appendFileSync(tmp, "\nThe owner's own line.\n");
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect(fs.readFileSync(tmp, "utf8")).toContain("The owner's own line.");
    expect(starterPagesDone(vault)).toBe(false);
  });

  it("keeps a temp-named file HEAD has that the owner untracked (git rm --cached)", async () => {
    const vault = newVault();
    await ensureVault(vault);
    crash.on = true;
    await expect(seedStarterPagesOnce(vault, () => NOW)).rejects.toThrow("process died");
    crash.on = false;
    // The seed's exact text, so only the HEAD check keeps it.
    const rel = "entities/prime-radiant.md.tmp-1-2";
    const tmp = path.join(vault, ...rel.split("/"));
    fs.copyFileSync(path.join(vault, "entities", "prime-radiant.md"), tmp);
    await git(vault, ["add", rel]);
    await git(vault, ["commit", "--quiet", "-m", "owner's file"]);
    await git(vault, ["rm", "--quiet", "--cached", rel]);
    expect((await git(vault, ["ls-files", "--", rel])).stdout.trim()).toBe("");
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect(fs.existsSync(tmp)).toBe(true);
    expect(starterPagesDone(vault)).toBe(false);
  });

  it("memory-wiki's adoption takes out an interrupted seed's files first: its commit links no missing starter page", async () => {
    const vault = newVault();
    await ensureVault(vault);
    crash.on = true;
    await expect(seedStarterPagesOnce(vault, () => NOW)).rejects.toThrow("process died");
    crash.on = false;
    fs.mkdirSync(path.join(vault, "syntheses"));
    fs.writeFileSync(path.join(vault, "syntheses", "acme-roadmap.md"), PLUGIN_SYNTHESIS);
    expect((await adoptPluginPages(vault, () => NOW)).adopted).toEqual(["syntheses/acme-roadmap.md"]);
    const committed = (await git(vault, ["show", "HEAD:index.md"])).stdout;
    expect(committed).toContain("[[syntheses/acme-roadmap]]");
    expect(committed).not.toContain("[[entities/clawbox]]");
    for (const p of STARTER_PAGE_PATHS) expect(fs.existsSync(path.join(vault, ...p.split("/")))).toBe(false);
    expect((await git(vault, ["status", "--porcelain", "--untracked-files=all"])).stdout.trim()).toBe("");
  });

  it("memory-wiki's adoption over an interrupted seed's index.md the owner changed since (not in HEAD): keeps the owner's text, links no missing starter page", async () => {
    const vault = newVault();
    await ensureVault(vault);
    await git(vault, ["rm", "--quiet", "index.md"]);
    await git(vault, ["commit", "--quiet", "-m", "no index.md"]);
    crash.on = true;
    await expect(seedStarterPagesOnce(vault, () => NOW)).rejects.toThrow("process died");
    crash.on = false;
    fs.appendFileSync(path.join(vault, "index.md"), "\nThe owner's own line.\n");
    fs.mkdirSync(path.join(vault, "syntheses"));
    fs.writeFileSync(path.join(vault, "syntheses", "acme-roadmap.md"), PLUGIN_SYNTHESIS);
    expect((await adoptPluginPages(vault, () => NOW)).adopted).toEqual(["syntheses/acme-roadmap.md"]);
    const committed = (await git(vault, ["show", "HEAD:index.md"])).stdout;
    expect(committed).toContain("The owner's own line.");
    expect(committed).toContain("[[syntheses/acme-roadmap]]");
    for (const p of STARTER_PAGE_PATHS) {
      expect(fs.existsSync(path.join(vault, ...p.split("/")))).toBe(false);
      expect(committed).not.toContain(`[[${p.replace(/\.md$/, "")}]]`);
    }
  });

  it("memory-wiki's adoption over an interrupted seed's index.md with the owner's note on a starter page's line: waits (the note kept, no link to a missing page committed), adopts once the line is the seed's again", async () => {
    const vault = newVault();
    await ensureVault(vault);
    await git(vault, ["rm", "--quiet", "index.md"]);
    await git(vault, ["commit", "--quiet", "-m", "no index.md"]);
    crash.on = true;
    await expect(seedStarterPagesOnce(vault, () => NOW)).rejects.toThrow("process died");
    crash.on = false;
    const indexPath = path.join(vault, "index.md");
    const seeded = fs.readFileSync(indexPath, "utf8");
    const seedLine = "- [[entities/clawbox]] — ClawBox\n";
    expect(seeded).toContain(seedLine);
    fs.writeFileSync(indexPath, `${seeded.replace(seedLine, "- [[entities/clawbox]] — ClawBox  the owner's note\n")}\nThe owner's own line.\n`);
    fs.mkdirSync(path.join(vault, "syntheses"));
    fs.writeFileSync(path.join(vault, "syntheses", "acme-roadmap.md"), PLUGIN_SYNTHESIS);
    const head = (await git(vault, ["rev-parse", "HEAD"])).stdout.trim();
    // Twice: the second pass has no record of the seed left (the first one's cleanup took it), and still waits.
    for (let pass = 0; pass < 2; pass++) {
      expect(await adoptPluginPages(vault, () => NOW)).toEqual({ adopted: [], commit: null });
      expect((await git(vault, ["rev-parse", "HEAD"])).stdout.trim()).toBe(head);
      expect(fs.readFileSync(indexPath, "utf8")).toContain("- [[entities/clawbox]] — ClawBox  the owner's note\n");
    }
    // The owner takes the note off: that line is the seed's again and goes with the others.
    fs.writeFileSync(indexPath, fs.readFileSync(indexPath, "utf8").replace("ClawBox  the owner's note\n", "ClawBox\n"));
    expect((await adoptPluginPages(vault, () => NOW)).adopted).toEqual(["syntheses/acme-roadmap.md"]);
    const committed = (await git(vault, ["show", "HEAD:index.md"])).stdout;
    expect(committed).toContain("The owner's own line.");
    expect(committed).toContain("[[syntheses/acme-roadmap]]");
    for (const p of STARTER_PAGE_PATHS) {
      expect(fs.existsSync(path.join(vault, ...p.split("/")))).toBe(false);
      expect(committed).not.toContain(`[[${p.replace(/\.md$/, "")}]]`);
    }
  });

  it("a deleted starter page is never added again", async () => {
    const vault = newVault();
    await ensureVault(vault);
    await seedStarterPagesOnce(vault, () => NOW);
    await vaultOperation("delete: all starter pages", async (tx) => {
      for (const p of STARTER_PAGE_PATHS) await tx.remove(p);
      await tx.write("index.md", "# Index\n");
    }, { vault });
    const after = await commitCount(vault);
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect((await readVaultSnapshot(vault)).pages).toEqual([]);
    expect(await commitCount(vault)).toBe(after);
  });

  it("leaves a vault that does not exist yet alone, and unmarked", async () => {
    const vault = newVault();
    expect(await seedStarterPagesOnce(vault, () => NOW)).toEqual({ seeded: [], commit: null });
    expect(fs.existsSync(vault)).toBe(false);
  });

  it("is switched off by PRIME_RADIANT_STARTER_PAGES=0 without marking the vault", async () => {
    const vault = newVault();
    await ensureVault(vault);
    process.env.PRIME_RADIANT_STARTER_PAGES = "0";
    expect((await seedStarterPagesOnce(vault, () => NOW)).seeded).toEqual([]);
    expect(starterPagesDone(vault)).toBe(false);
    delete process.env.PRIME_RADIANT_STARTER_PAGES;
    expect((await seedStarterPagesOnce(vault, () => NOW)).seeded).toEqual(STARTER_PAGE_PATHS);
  });
});
