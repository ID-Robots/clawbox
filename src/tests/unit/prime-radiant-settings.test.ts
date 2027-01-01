/**
 * Prime Radiant's settings file (the ingest half and the cost rates): read
 * over the defaults without creating anything, written strictly and
 * atomically, keys it does not own kept; "Skip code projects"; the
 * exclude-list grammar and its migration (an earlier default list follows
 * today's, an owner's own list is never touched); the cost rates as one
 * object with the owner's overrides laid over it.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_COST_RATES,
  estimateUsd,
  mergeCostRates,
  readRateOverrides,
} from "@/lib/prime-radiant/cost-rates";
import {
  DEFAULT_INGEST_EXCLUDES,
  EXCLUDE_DEFAULTS_GENERATION,
  PREVIOUS_DEFAULT_INGEST_EXCLUDES,
  compileExcludes,
  isDefaultExcludeList,
  readExcludeList,
} from "@/lib/prime-radiant/ingest-exclude";
import {
  DEFAULT_INGEST_PARALLEL,
  DEFAULT_SEARCH_INDEX_LIMIT_MB,
  MAX_SEARCH_INDEX_LIMIT_MB,
  MIN_SEARCH_INDEX_LIMIT_MB,
  SettingsError,
  defaultSettings,
  effectiveCostRates,
  readInMemorySettings,
  readSettings,
  readSettingsPatch,
  searchIndexLimitBytes,
  settingsPath,
  writeSettings,
} from "@/lib/prime-radiant/settings";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "prime-radiant-settings-"));
const prevDir = process.env.PRIME_RADIANT_DIR;
let n = 0;
let root: string;

beforeEach(() => {
  root = path.join(base, `case-${++n}`, "prime-radiant");
  process.env.PRIME_RADIANT_DIR = root;
});

afterAll(() => {
  if (prevDir === undefined) delete process.env.PRIME_RADIANT_DIR;
  else process.env.PRIME_RADIANT_DIR = prevDir;
  fs.rmSync(base, { recursive: true, force: true });
});

describe("readSettings", () => {
  it("answers the defaults and creates nothing on a fresh box", () => {
    const s = readSettings();
    expect(s.ingest).toEqual({ exclude: [...DEFAULT_INGEST_EXCLUDES], skipCodeProjects: true, parallel: DEFAULT_INGEST_PARALLEL, folders: [] });
    expect(DEFAULT_INGEST_PARALLEL).toBe(128);
    expect(s.costRates).toEqual({});
    expect(fs.existsSync(root)).toBe(false);
  });

  it("reads the valid sections of the file and the defaults for the rest", () => {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify({ ingest: { exclude: ["drafts"], parallel: 9999 }, costRates: "nope" }));
    const s = readSettings();
    expect(s.ingest).toEqual({ exclude: ["drafts"], skipCodeProjects: true, parallel: DEFAULT_INGEST_PARALLEL, folders: [] });
    expect(s.costRates).toEqual({});
  });

  it("reads a file that is not JSON as the defaults", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(settingsPath(), "{ not json");
    expect(readSettings().ingest.parallel).toBe(DEFAULT_INGEST_PARALLEL);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("writeSettings", () => {
  it("writes each given field, keeps keys it does not own, and puts a default back on null", () => {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify({ schedule: "03:00", ingest: { other: true } }));
    const s = writeSettings({ ingest: { exclude: ["drafts", "Drafts", " archive-* "], parallel: 64 } });
    expect(s.ingest).toEqual({ exclude: ["drafts", "archive-*"], skipCodeProjects: true, parallel: 64, folders: [] });
    const raw = JSON.parse(fs.readFileSync(settingsPath(), "utf8"));
    expect(raw).toMatchObject({ schedule: "03:00", ingest: { other: true, parallel: 64 } });
    expect(fs.statSync(settingsPath()).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(root).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    const back = writeSettings({ ingest: { exclude: null, parallel: null } });
    expect(back.ingest).toEqual({ exclude: [...DEFAULT_INGEST_EXCLUDES], skipCodeProjects: true, parallel: DEFAULT_INGEST_PARALLEL, folders: [] });
  });

  it("refuses a bad field whole and writes nothing", () => {
    for (const patch of [
      { ingest: { parallel: 0 } },
      { ingest: { parallel: 1.5 } },
      { ingest: { parallel: 257 } },
      { ingest: { exclude: "node_modules" } },
      { ingest: { exclude: ["a/b"] } },
      { ingest: { exclude: [".."] } },
      { ingest: { exclude: [""] } },
      { ingest: { exclude: ["x".repeat(81)] } },
      { ingest: { exclude: Array.from({ length: 201 }, (_, i) => `d${i}`) } },
      { ingest: { skipCodeProjects: "yes" } },
      { ingest: { skipCodeProjects: 0 } },
      { costRates: { "deepseek-v4-flash": { input: -1, output: 1 } } },
      { costRates: { "bad model id!": { input: 1, output: 1 } } },
      { costRates: [] },
    ]) {
      expect(() => writeSettings(patch), JSON.stringify(patch).slice(0, 60)).toThrow(SettingsError);
    }
    expect(fs.existsSync(settingsPath())).toBe(false);
  });
});

describe("a file from before the core block was retired", () => {
  // `context` was the Prime Radiant core block's section ({ enabled, n, maxChars }).
  const OLD = { context: { enabled: true, n: 50, maxChars: 4000 }, nightly: { time: "04:30" }, summaries: { maxPages: 10 } };

  it("reads as any file with a key it does not own: no error, no context, the rest in force", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(OLD));
    const s = readSettings();
    expect(s).not.toHaveProperty("context");
    expect(defaultSettings()).not.toHaveProperty("context");
    expect(s).toEqual({ ...defaultSettings(), nightly: { enabled: true, time: "04:30" }, summaries: { ...defaultSettings().summaries, maxPages: 10 } });
    expect(err).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it("refuses a patch that names context as an unknown section, and saves the others over such a file", () => {
    for (const body of [{ context: { enabled: true } }, { context: { n: 10, maxChars: 2000 } }, { context: null }, { nightly: { time: "05:00" }, context: {} }]) {
      expect(() => readSettingsPatch(body), JSON.stringify(body)).toThrow(new SettingsError("Unknown setting: context."));
    }
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(OLD));
    const saved = writeSettings(readSettingsPatch({ nightly: { time: "05:00" } }));
    expect(saved.nightly.time).toBe("05:00");
    expect(saved).not.toHaveProperty("context");
  });
});

describe("the search index size limit", () => {
  it("is 160 MB by default, from 32 to 4,096, whole MB, and is what the index budgets in bytes", () => {
    expect([DEFAULT_SEARCH_INDEX_LIMIT_MB, MIN_SEARCH_INDEX_LIMIT_MB, MAX_SEARCH_INDEX_LIMIT_MB]).toEqual([160, 32, 4096]);
    expect(defaultSettings().search).toEqual({ indexLimitMb: 160 });
    expect(readSettings().search.indexLimitMb).toBe(160);
    expect(searchIndexLimitBytes(undefined, 64 * 1024 ** 3)).toBe(160 * 1024 * 1024);
    expect(fs.existsSync(settingsPath())).toBe(false);

    for (const ok of [32, 512, 4096]) {
      expect(writeSettings({ search: { indexLimitMb: ok } }).search.indexLimitMb).toBe(ok);
      expect(searchIndexLimitBytes(undefined, 64 * 1024 ** 3)).toBe(ok * 1024 * 1024);
    }
    // The other sections are left as they were.
    expect(readSettings().ingest.parallel).toBe(DEFAULT_INGEST_PARALLEL);
    expect(writeSettings({ search: { indexLimitMb: null } }).search.indexLimitMb).toBe(160);
    writeSettings({ search: { indexLimitMb: 256 } });
    expect(writeSettings({ search: null }).search.indexLimitMb).toBe(160);
  });

  it("never budgets more than a quarter of the box's memory, nor less than the minimum", () => {
    writeSettings({ search: { indexLimitMb: 4096 } });
    expect(searchIndexLimitBytes(undefined, 8 * 1024 ** 3)).toBe(2048 * 1024 * 1024);
    expect(searchIndexLimitBytes(undefined, 64 * 1024 ** 3)).toBe(4096 * 1024 * 1024);
    expect(searchIndexLimitBytes(undefined, 64 * 1024 * 1024)).toBe(32 * 1024 * 1024);
    writeSettings({ search: { indexLimitMb: 160 } });
    expect(searchIndexLimitBytes(undefined, 8 * 1024 ** 3)).toBe(160 * 1024 * 1024);
    writeSettings({ search: null });
  });

  it("refuses a limit out of range, fractional or not a number, whole, and writes nothing", () => {
    writeSettings({ search: { indexLimitMb: 256 } });
    for (const bad of [31, 4097, 0, -160, 100.5, "160", true, Number.NaN]) {
      expect(() => writeSettings({ search: { indexLimitMb: bad } }), String(bad)).toThrow(SettingsError);
    }
    expect(() => writeSettings({ search: { indexLimitMb: 31 } })).toThrow(/from 32 to 4096/);
    expect(readSettings().search.indexLimitMb).toBe(256);
    expect(() => readSettingsPatch({ search: { limitMb: 64 } })).toThrow(SettingsError);
    expect(() => readSettingsPatch({ search: 64 })).toThrow(SettingsError);
    expect(readSettingsPatch({ search: { indexLimitMb: 64 } })).toEqual({ search: { indexLimitMb: 64 } });
  });

  it("reads a bad stored value as the default, never as a budget of nothing", () => {
    fs.mkdirSync(root, { recursive: true });
    for (const stored of [8, 10_000, "512", null, 64.5]) {
      fs.writeFileSync(settingsPath(), JSON.stringify({ search: { indexLimitMb: stored } }));
      expect(readSettings().search.indexLimitMb, String(stored)).toBe(160);
    }
  });
});

describe("skipping code projects", () => {
  it("is on by default, and the owner's choice is stored, read back and reset", () => {
    expect(readSettings().ingest.skipCodeProjects).toBe(true);
    expect(writeSettings({ ingest: { skipCodeProjects: false } }).ingest.skipCodeProjects).toBe(false);
    expect(JSON.parse(fs.readFileSync(settingsPath(), "utf8")).ingest.skipCodeProjects).toBe(false);
    expect(readSettings().ingest.skipCodeProjects).toBe(false);
    expect(writeSettings({ ingest: { skipCodeProjects: null } }).ingest.skipCodeProjects).toBe(true);
    expect(readSettingsPatch({ ingest: { skipCodeProjects: true } })).toEqual({ ingest: { skipCodeProjects: true } });
  });

  it("reads a stored value that is not true or false as the default", () => {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify({ ingest: { skipCodeProjects: "no" } }));
    expect(readSettings().ingest.skipCodeProjects).toBe(true);
  });
});

describe("exclude-list migration", () => {
  const [previous] = PREVIOUS_DEFAULT_INGEST_EXCLUDES;

  it("reads a stored copy of the earlier default list (what saving the form stored) as today's defaults", () => {
    fs.mkdirSync(root, { recursive: true });
    // In another order and letter case, as an owner's file may hold it.
    fs.writeFileSync(settingsPath(), JSON.stringify({ ingest: { exclude: [...previous].reverse().map((p) => p.toUpperCase()), parallel: 32 } }));
    const s = readSettings();
    expect(s.ingest.exclude).toEqual([...DEFAULT_INGEST_EXCLUDES]);
    expect(s.ingest.exclude).toEqual(expect.arrayContaining(["snap", "logs", "tests", "examples"]));
    expect(s.ingest.parallel).toBe(32);
    // Reading never rewrites the file.
    expect(JSON.parse(fs.readFileSync(settingsPath(), "utf8")).ingest.exclude).toHaveLength(previous.length);
  });

  it("never touches an owner's own list, even one that differs from a default by one pattern", () => {
    fs.mkdirSync(root, { recursive: true });
    const custom = [...previous, "Private"];
    fs.writeFileSync(settingsPath(), JSON.stringify({ ingest: { exclude: custom } }));
    expect(readSettings().ingest.exclude).toEqual(custom);
    const trimmed = previous.filter((p) => p !== "build");
    expect(writeSettings({ ingest: { exclude: trimmed } }).ingest.exclude).toEqual(trimmed);
    expect(JSON.parse(fs.readFileSync(settingsPath(), "utf8")).ingest.exclude).toEqual(trimmed);
  });

  it("stores nothing when the default list is saved (Restore the default list), so it keeps following ClawBox", () => {
    writeSettings({ ingest: { exclude: ["drafts"] } });
    const s = writeSettings({ ingest: { exclude: [...DEFAULT_INGEST_EXCLUDES] } });
    expect(s.ingest.exclude).toEqual([...DEFAULT_INGEST_EXCLUDES]);
    const stored = JSON.parse(fs.readFileSync(settingsPath(), "utf8")).ingest;
    expect(stored).not.toHaveProperty("exclude");
    expect(stored).not.toHaveProperty("excludeSavedWith");
  });

  it("keeps the earlier default list when the owner saves it now (removing exactly the patterns added since)", () => {
    const s = writeSettings({ ingest: { exclude: [...previous] } });
    expect(s.ingest.exclude).toEqual([...previous]);
    expect(JSON.parse(fs.readFileSync(settingsPath(), "utf8")).ingest).toMatchObject({ exclude: [...previous], excludeSavedWith: EXCLUDE_DEFAULTS_GENERATION });
    expect(readSettings().ingest.exclude).toEqual([...previous]);
    // Put back to the defaults, the marker goes with the list.
    writeSettings({ ingest: { exclude: null } });
    expect(JSON.parse(fs.readFileSync(settingsPath(), "utf8")).ingest).toEqual({});
  });

  it("recognises today's and every earlier default list, and nothing else", () => {
    expect(isDefaultExcludeList(DEFAULT_INGEST_EXCLUDES)).toBe(true);
    expect(isDefaultExcludeList(previous)).toBe(true);
    // Saved under today's generation, the earlier list is the owner's choice.
    expect(isDefaultExcludeList(previous, EXCLUDE_DEFAULTS_GENERATION)).toBe(false);
    expect(isDefaultExcludeList(DEFAULT_INGEST_EXCLUDES, EXCLUDE_DEFAULTS_GENERATION)).toBe(true);
    expect(isDefaultExcludeList(previous, "2")).toBe(true);
    expect(isDefaultExcludeList([])).toBe(false);
    expect(isDefaultExcludeList(["node_modules"])).toBe(false);
    // The earlier list is a frozen record: today's grew from it.
    for (const p of previous) expect(DEFAULT_INGEST_EXCLUDES).toContain(p);
    expect(Object.isFrozen(previous)).toBe(true);
  });
});

describe("what is kept in memory (inMemory)", () => {
  const off = { pages: false, pageBodies: false, searchVectors: false };

  it("is all off by default, each switch stored on its own, read back and reset", () => {
    expect(defaultSettings().inMemory).toEqual(off);
    expect(readSettings().inMemory).toEqual(off);
    expect(writeSettings({ inMemory: { pages: true } }).inMemory).toEqual({ ...off, pages: true });
    expect(writeSettings({ inMemory: { searchVectors: true } }).inMemory).toEqual({ ...off, pages: true, searchVectors: true });
    expect(JSON.parse(fs.readFileSync(settingsPath(), "utf8")).inMemory).toEqual({ pages: true, searchVectors: true });
    expect(writeSettings({ inMemory: { pages: null } }).inMemory).toEqual({ ...off, searchVectors: true });
    expect(writeSettings({ inMemory: null }).inMemory).toEqual(off);
  });

  it("refuses a value that is not true or false, or a key it does not know, and reads a bad stored value as off", () => {
    expect(() => writeSettings({ inMemory: { pageBodies: "yes" } })).toThrow(/inMemory.pageBodies must be true or false/);
    expect(() => readSettingsPatch({ inMemory: { everything: true } })).toThrow(/Unknown setting: inMemory.everything/);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify({ inMemory: { pages: 1, pageBodies: true } }));
    expect(readSettings().inMemory).toEqual({ ...off, pageBodies: true });
  });

  it("is read again by readInMemorySettings as soon as the file changes", () => {
    expect(readInMemorySettings()).toEqual(off);
    writeSettings({ inMemory: { pages: true } });
    expect(readInMemorySettings().pages).toBe(true);
    // A settled file is answered from the last read until it changes.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10_000 });
    try {
      expect(readInMemorySettings().pages).toBe(true);
      writeSettings({ inMemory: { pages: false } });
      expect(readInMemorySettings().pages).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the exclude list", () => {
  it("matches folder names exactly or by wildcard, without regard to case", () => {
    const match = compileExcludes(["node_modules", "*-spikes", "coding-agent-*", "cache?", "a.b"]);
    expect(match("node_modules")).toBe(true);
    expect(match("Node_Modules")).toBe(true);
    expect(match("widget-spikes")).toBe(true);
    expect(match("spikes-widget")).toBe(false);
    expect(match("coding-agent-archive")).toBe(true);
    expect(match("cache1")).toBe(true);
    expect(match("cache12")).toBe(false);
    expect(match("a.b")).toBe(true);
    expect(match("axb")).toBe(false);
  });

  it("covers version control, dependencies, caches, build output, worktrees, scratch and agent-run archives", () => {
    const match = compileExcludes(DEFAULT_INGEST_EXCLUDES);
    for (const name of [".git", "node_modules", ".venv", "__pycache__", ".cache", "dist", "worktrees", "acme-spikes", "scratch", "coding-agent-history"]) {
      expect(match(name), name).toBe(true);
    }
    for (const name of ["Documents", "invoices", "marketing", "reports"]) expect(match(name), name).toBe(false);
  });

  it("reads a caller's list strictly", () => {
    expect(readExcludeList(["a", "A", "b*"])).toEqual({ ok: true, patterns: ["a", "b*"] });
    expect(readExcludeList([1]).ok).toBe(false);
    expect(readExcludeList(["a\\b"]).ok).toBe(false);
    expect(readExcludeList(["a\u0000"]).ok).toBe(false);
  });
});

describe("cost rates", () => {
  it("are one object labelled as an estimate", () => {
    expect(DEFAULT_COST_RATES).toMatchObject({ basis: "estimate", currency: "USD", unit: "per-million-tokens" });
    expect(Object.isFrozen(DEFAULT_COST_RATES.models)).toBe(true);
  });

  it("take the owner's overrides model by model, and price a model with no rate at zero", () => {
    const rates = mergeCostRates({ "deepseek-v4-flash": { input: 1, cachedInput: 0.5, output: 2 }, "other-model": { input: 3, cachedInput: 3, output: 4 } });
    expect(estimateUsd("deepseek-v4-flash", { promptTokens: 1_000_000, completionTokens: 1_000_000, cacheHitTokens: 0 }, rates)).toBe(3);
    expect(estimateUsd("other-model", { promptTokens: 1_000_000, completionTokens: 0, cacheHitTokens: 0 }, rates)).toBe(3);
    expect(estimateUsd("unpriced", { promptTokens: 1_000_000, completionTokens: 1_000_000, cacheHitTokens: 0 }, rates)).toBe(0);
    // The defaults are untouched.
    expect(DEFAULT_COST_RATES.models["deepseek-v4-flash"].input).toBe(0.14);
  });

  it("read an override strictly; cachedInput defaults to input", () => {
    expect(readRateOverrides({ m: { input: 1, output: 2 } })).toEqual({ ok: true, models: { m: { input: 1, cachedInput: 1, output: 2 } } });
    expect(readRateOverrides({ m: { input: "1", output: 2 } }).ok).toBe(false);
    expect(readRateOverrides(null)).toEqual({ ok: true, models: {} });
  });

  it("in force are the settings file's", () => {
    writeSettings({ costRates: { "deepseek-v4-flash": { input: 10, output: 20 } } });
    expect(effectiveCostRates().models["deepseek-v4-flash"]).toEqual({ input: 10, cachedInput: 10, output: 20 });
    writeSettings({ costRates: null });
    expect(effectiveCostRates().models["deepseek-v4-flash"]).toEqual(DEFAULT_COST_RATES.models["deepseek-v4-flash"]);
  });
});

describe("settle: what the night settles by itself", () => {
  it("is on by default, with a count and a cost limit, and takes only sane ones", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "prime-radiant-settle-settings-"));
    try {
      expect(readSettings(root).settle).toEqual({ enabled: true, maxItems: 200, capUsd: 0.25, assistantItems: 10 });
      expect(writeSettings(readSettingsPatch({ settle: { maxItems: 0, capUsd: 1.5, assistantItems: 0 } }), root).settle).toEqual({ enabled: true, maxItems: 0, capUsd: 1.5, assistantItems: 0 });
      for (const bad of [{ enabled: "yes" }, { maxItems: -1 }, { maxItems: 1.5 }, { maxItems: 5001 }, { capUsd: -0.1 }, { capUsd: 101 }, { capUsd: "1" }, { assistantItems: 51 }, { assistantItems: -1 }]) {
        expect(() => writeSettings({ settle: bad }, root)).toThrow(SettingsError);
      }
      expect(() => readSettingsPatch({ settle: { maxPages: 1 } })).toThrow(SettingsError);
      // A bad field in the file reads as its default, the good ones stand.
      fs.writeFileSync(settingsPath(root), JSON.stringify({ settle: { maxItems: "many", capUsd: 2 } }));
      expect(readSettings(root).settle).toEqual({ enabled: true, maxItems: 200, capUsd: 2, assistantItems: 10 });
      expect(writeSettings({ settle: null }, root).settle).toEqual(defaultSettings().settle);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
