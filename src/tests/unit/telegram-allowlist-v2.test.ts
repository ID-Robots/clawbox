import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "events";
import { createRequire } from "module";
import os from "os";
import path from "path";
import fs from "fs/promises";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

// OpenClaw 2 (2026.8) keeps Telegram pairing state in `state/openclaw.sqlite`
// and reads ONLY from it; the `credentials/telegram-*.json` files are the
// pre-migration store. A v2 box therefore has an empty credentials dir and
// one allow-entry row per approved sender. These cases pin the sqlite path;
// telegram-pairing.test.ts keeps covering the legacy files (v1 boxes).

vi.mock("@/lib/config-store", () => ({ get: vi.fn(), set: vi.fn() }));
// `getActiveHarnessSource` answers from the same mock this suite drives, so the
// routes' one resolution says what these cases set. The single-read contract
// itself is pinned in harness-edition-read-once / harness-status, not here.
vi.mock("@/lib/harness", () => {
  const getActiveHarness = vi.fn(async () => "openclaw");
  const getEdition = vi.fn(() => "openclaw");
  return {
    getActiveHarness,
    getEdition,
    getActiveHarnessSource: async () => ({
      active: await getActiveHarness(),
      defaulted: false,
      edition: getEdition(),
      locked: true,
    }),
  };
});
vi.mock("@/lib/hermes-telegram", () => ({
  approveHermesPairing: vi.fn(),
  listHermesPairing: vi.fn(),
  readHermesApprovedUsers: vi.fn(async () => []),
  readHermesPairingRequests: vi.fn(async () => []),
  notifyHermesTelegramUser: vi.fn(),
}));

import { get } from "@/lib/config-store";

// The lib reaches node:sqlite lazily (vite cannot bundle the builtin); so do
// the fixtures.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: typeof DatabaseSyncType;
};

// OpenClaw 2026.8.1's own DDL for the two pairing tables, verbatim (STRICT).
const PAIRING_DDL = `
CREATE TABLE IF NOT EXISTS channel_pairing_requests (
  channel_key TEXT NOT NULL,
  account_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  code TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  meta_json TEXT,
  PRIMARY KEY (channel_key, account_id, request_id)
) STRICT;
CREATE TABLE IF NOT EXISTS channel_pairing_allow_entries (
  channel_key TEXT NOT NULL,
  account_id TEXT NOT NULL,
  entry TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (channel_key, account_id, entry)
) STRICT;`;

const OWNER_ID = "1234567890";

let tmpHome: string;
const origHome = process.env.OPENCLAW_HOME;
const origStateDir = process.env.OPENCLAW_STATE_DIR;
const origUserHome = process.env.HOME;

function statePath(root = tmpHome): string {
  return path.join(root, "state", "openclaw.sqlite");
}

function withDb<T>(fn: (db: DatabaseSyncType) => T, readOnly = false, root = tmpHome): T {
  const db = new DatabaseSync(statePath(root), { readOnly });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

type AllowRow = [channel: string, account: string, entry: string];
type RequestRow = {
  channel?: string;
  account?: string;
  id: string;
  code: string;
  createdAt: string;
  meta?: Record<string, unknown> | null;
};

async function makeStateDb(allow: AllowRow[], requests: RequestRow[] = [], root = tmpHome): Promise<void> {
  await fs.mkdir(path.dirname(statePath(root)), { recursive: true });
  withDb((db) => {
    db.exec(PAIRING_DDL);
    const insAllow = db.prepare(
      "INSERT INTO channel_pairing_allow_entries (channel_key, account_id, entry, sort_order, updated_at) VALUES (?, ?, ?, ?, ?)",
    );
    allow.forEach(([channel, account, entry], i) => insAllow.run(channel, account, entry, i, Date.now()));
    const insReq = db.prepare(
      "INSERT INTO channel_pairing_requests (channel_key, account_id, request_id, code, created_at, last_seen_at, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const r of requests) {
      insReq.run(
        r.channel ?? "telegram",
        r.account ?? "default",
        r.id,
        r.code,
        r.createdAt,
        r.createdAt,
        r.meta == null ? null : JSON.stringify(r.meta),
      );
    }
  }, false, root);
}

function countRows(table: string, channel: string, account: string): number {
  return withDb(
    (db) =>
      (db
        .prepare(`SELECT count(*) AS n FROM ${table} WHERE channel_key = ? AND account_id = ?`)
        .get(channel, account) as { n: number }).n,
    true,
  );
}

async function writeLegacyAllow(ids: string[]): Promise<void> {
  await fs.writeFile(
    path.join(tmpHome, "credentials", "telegram-default-allowFrom.json"),
    JSON.stringify({ version: 1, allowFrom: ids }),
    "utf-8",
  );
}

beforeEach(async () => {
  vi.resetModules();
  tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "oc-home-v2-"));
  process.env.OPENCLAW_HOME = tmpHome;
  delete process.env.OPENCLAW_STATE_DIR;
  // A v2 box: the credentials dir exists but holds no pairing files.
  await fs.mkdir(path.join(tmpHome, "credentials"), { recursive: true });
});

afterEach(async () => {
  if (origHome === undefined) delete process.env.OPENCLAW_HOME;
  else process.env.OPENCLAW_HOME = origHome;
  if (origStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = origStateDir;
  if (origUserHome === undefined) delete process.env.HOME;
  else process.env.HOME = origUserHome;
  await fs.rm(tmpHome, { recursive: true, force: true });
});

describe("readTelegramAllowFrom on an OpenClaw 2 box", () => {
  it("returns the approved sender from state/openclaw.sqlite when the credentials dir is empty", async () => {
    await makeStateDb([["telegram", "default", OWNER_ID]]);
    const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    expect(await readTelegramAllowFrom()).toEqual([OWNER_ID]);
  });

  it("keeps OpenClaw's order and ignores other channels and accounts", async () => {
    await makeStateDb([
      ["telegram", "default", "222"],
      ["discord", "default", "999"],
      ["telegram", "work", "888"],
      ["telegram", "default", "111"],
    ]);
    const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    expect(await readTelegramAllowFrom()).toEqual(["222", "111"]);
    expect(await readTelegramAllowFrom("work")).toEqual(["888"]);
  });

  it("prefers the sqlite store over a stale pre-migration JSON file", async () => {
    await makeStateDb([["telegram", "default", OWNER_ID]]);
    await writeLegacyAllow(["555"]);
    const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    expect(await readTelegramAllowFrom()).toEqual([OWNER_ID]);
  });

  it("returns [] when the store exists but nobody is approved yet", async () => {
    await makeStateDb([]);
    await writeLegacyAllow(["555"]);
    const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    expect(await readTelegramAllowFrom()).toEqual([]);
  });

  it("looks the account id up the way OpenClaw stores it (lowercased)", async () => {
    await makeStateDb([["telegram", "work", "888"]]);
    const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    expect(await readTelegramAllowFrom("Work")).toEqual(["888"]);
  });

  it("honours OPENCLAW_STATE_DIR, where OpenClaw itself resolves the store", async () => {
    const stateHome = await fs.mkdtemp(path.join(os.tmpdir(), "oc-state-dir-"));
    try {
      process.env.OPENCLAW_STATE_DIR = stateHome;
      await makeStateDb([["telegram", "default", OWNER_ID]], [], stateHome);
      const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
      expect(await readTelegramAllowFrom()).toEqual([OWNER_ID]);
    } finally {
      await fs.rm(stateHome, { recursive: true, force: true });
    }
  });

  it("expands a leading ~ in OPENCLAW_STATE_DIR the way OpenClaw does", async () => {
    // OpenClaw resolves the override through resolveUserPath, so `~/x` is the
    // user's home; statting the literal `~/x` would miss the store the gateway
    // writes and silently fall back to the (empty) legacy file.
    const userHome = await fs.mkdtemp(path.join(os.tmpdir(), "oc-user-home-"));
    try {
      process.env.HOME = userHome;
      process.env.OPENCLAW_STATE_DIR = "~/oc-state";
      await makeStateDb([["telegram", "default", OWNER_ID]], [], path.join(userHome, "oc-state"));
      const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
      expect(await readTelegramAllowFrom()).toEqual([OWNER_ID]);
    } finally {
      await fs.rm(userHome, { recursive: true, force: true });
    }
  });

  it("still reads the legacy file on a box without the v2 store", async () => {
    await writeLegacyAllow(["555"]);
    const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    expect(await readTelegramAllowFrom()).toEqual(["555"]);
  });

  it("falls back to the legacy file when the store cannot be read", async () => {
    await fs.mkdir(path.dirname(statePath()), { recursive: true });
    await fs.writeFile(statePath(), "this is not a database", "utf-8");
    await writeLegacyAllow(["555"]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    await expect(readTelegramAllowFrom()).resolves.toEqual(["555"]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("logs a store that stays unreadable once, not on every poll, and again after it recovers", async () => {
    await fs.mkdir(path.dirname(statePath()), { recursive: true });
    await fs.writeFile(statePath(), "this is not a database", "utf-8");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    await readTelegramAllowFrom();
    await readTelegramAllowFrom();
    await readTelegramAllowFrom();
    expect(warn).toHaveBeenCalledTimes(1);

    // Recovery (the store rewritten as a real database) wipes the slate...
    await fs.rm(statePath());
    await makeStateDb([["telegram", "default", OWNER_ID]]);
    expect(await readTelegramAllowFrom()).toEqual([OWNER_ID]);
    // ...so a relapse is reported again.
    await fs.writeFile(statePath(), "this is not a database", "utf-8");
    await readTelegramAllowFrom();
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe("readTelegramPairingRequests on an OpenClaw 2 box", () => {
  it("lists the pending requests with id, code, createdAt and a derived name", async () => {
    await makeStateDb([], [
      {
        id: "42",
        code: "ABCD2345",
        createdAt: "2026-09-01T10:00:00.000Z",
        meta: { firstName: "Krasi", lastName: "K", username: "krasi" },
      },
      { id: "43", code: "EFGH6789", createdAt: "2026-09-01T09:00:00.000Z", meta: null },
      { channel: "discord", id: "44", code: "ZZZZ0000", createdAt: "2026-09-01T08:00:00.000Z" },
    ]);
    const { readTelegramPairingRequests } = await import("@/lib/openclaw-config");
    const requests = await readTelegramPairingRequests();
    expect(requests.map((r) => r.id)).toEqual(["43", "42"]);
    expect(requests[1]).toMatchObject({
      id: "42",
      code: "ABCD2345",
      createdAt: "2026-09-01T10:00:00.000Z",
      meta: { firstName: "Krasi", lastName: "K", username: "krasi" },
      name: "Krasi K",
    });
    expect(requests[0].name).toBeUndefined();
  });

  it("returns [] from an empty v2 store even when a stale legacy file lingers", async () => {
    await makeStateDb([]);
    await fs.writeFile(
      path.join(tmpHome, "credentials", "telegram-pairing.json"),
      JSON.stringify({ version: 1, requests: [{ code: "OLDCODE1", id: "1" }] }),
      "utf-8",
    );
    const { readTelegramPairingRequests } = await import("@/lib/openclaw-config");
    expect(await readTelegramPairingRequests()).toEqual([]);
  });
});

describe("clearTelegramPairingState on an OpenClaw 2 box", () => {
  it("deletes the telegram allow entries and pending requests, leaving other channels alone", async () => {
    await makeStateDb(
      [
        ["telegram", "default", OWNER_ID],
        ["telegram", "default", "222"],
        ["discord", "default", "999"],
      ],
      [
        { id: "42", code: "ABCD2345", createdAt: "2026-09-01T10:00:00.000Z" },
        { channel: "discord", id: "44", code: "ZZZZ0000", createdAt: "2026-09-01T08:00:00.000Z" },
      ],
    );
    const { clearTelegramPairingState, readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    await clearTelegramPairingState();

    expect(countRows("channel_pairing_allow_entries", "telegram", "default")).toBe(0);
    expect(countRows("channel_pairing_requests", "telegram", "default")).toBe(0);
    expect(countRows("channel_pairing_allow_entries", "discord", "default")).toBe(1);
    expect(countRows("channel_pairing_requests", "discord", "default")).toBe(1);
    expect(await readTelegramAllowFrom()).toEqual([]);
  });

  it("also removes the legacy files so a later migration cannot resurrect old approvals", async () => {
    await makeStateDb([["telegram", "default", OWNER_ID]]);
    const allowFile = path.join(tmpHome, "credentials", "telegram-default-allowFrom.json");
    await writeLegacyAllow(["555"]);
    const { clearTelegramPairingState } = await import("@/lib/openclaw-config");
    await clearTelegramPairingState();
    await expect(fs.access(allowFile)).rejects.toThrow();
    expect(countRows("channel_pairing_allow_entries", "telegram", "default")).toBe(0);
  });

  it("rejects when the store cannot be opened for writing, and leaves the legacy files alone", async () => {
    // A store that exists but cannot be used still holds whatever it held and
    // the gateway keeps answering those senders, so the reset has to say so
    // instead of resolving the way the no-store case does.
    await fs.mkdir(path.dirname(statePath()), { recursive: true });
    await fs.writeFile(statePath(), "this is not a database", "utf-8");
    const allowFile = path.join(tmpHome, "credentials", "telegram-default-allowFrom.json");
    await writeLegacyAllow(["555"]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { clearTelegramPairingState } = await import("@/lib/openclaw-config");
    await expect(clearTelegramPairingState()).rejects.toThrow(/approvals/);
    expect(err).toHaveBeenCalledTimes(1);
    // Nothing else was touched: the legacy copy is not deleted behind a failed reset.
    await expect(fs.access(allowFile)).resolves.toBeUndefined();
    err.mockRestore();
  });

  it("rejects when the delete fails, leaving every row the reset could not remove", async () => {
    await makeStateDb(
      [
        ["telegram", "default", OWNER_ID],
        ["telegram", "default", "222"],
      ],
      [{ id: "42", code: "ABCD2345", createdAt: "2026-09-01T10:00:00.000Z" }],
    );
    // The transaction's second DELETE is made to fail (a locked or read-only
    // store fails the same way, only earlier), which also proves the first
    // DELETE is rolled back rather than left half-applied.
    withDb((db) =>
      db.exec(
        "CREATE TRIGGER refuse BEFORE DELETE ON channel_pairing_requests BEGIN SELECT RAISE(ABORT, 'refused'); END",
      ),
    );
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { clearTelegramPairingState, readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    const { clearPairingState } = await import("@/lib/openclaw-state-store");
    await expect(clearTelegramPairingState()).rejects.toThrow(/approvals/);
    expect(clearPairingState("telegram")).toBe(false);
    expect(countRows("channel_pairing_allow_entries", "telegram", "default")).toBe(2);
    expect(countRows("channel_pairing_requests", "telegram", "default")).toBe(1);
    expect(await readTelegramAllowFrom()).toEqual([OWNER_ID, "222"]);
    err.mockRestore();
  });

  it("reports the rows gone on a box without the v2 store, where the legacy files are the store", async () => {
    const { clearPairingState } = await import("@/lib/openclaw-state-store");
    expect(clearPairingState("telegram")).toBe(true);
  });
});

describe("GET /setup-api/telegram/pairing on an OpenClaw 2 box", () => {
  it("lists the approved sender read from the sqlite store", async () => {
    await makeStateDb([["telegram", "default", OWNER_ID]]);
    vi.mocked(get).mockImplementation(async (key: string) =>
      key === "telegram_bot_token" ? "123:abc" : key === "telegram_approved_names" ? { [OWNER_ID]: "Owner" } : null,
    );
    const { GET } = await import("@/app/setup-api/telegram/pairing/route");
    const res = await GET(new Request("http://localhost/setup-api/telegram/pairing"));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.configured).toBe(true);
    expect(body.approved).toEqual([{ id: OWNER_ID, name: "Owner" }]);
  });

  it("?poll=1 lists the pending request from the sqlite store", async () => {
    await makeStateDb([], [
      { id: "42", code: "ABCD2345", createdAt: "2026-09-01T10:00:00.000Z", meta: { firstName: "Krasi" } },
    ]);
    vi.mocked(get).mockImplementation(async (key: string) => (key === "telegram_bot_token" ? "123:abc" : null));
    const { GET } = await import("@/app/setup-api/telegram/pairing/route");
    const res = await GET(new Request("http://localhost/setup-api/telegram/pairing?poll=1"));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.pending).toHaveLength(1);
    expect(body.pending[0]).toMatchObject({ id: "42", code: "ABCD2345", name: "Krasi" });
  });
});

// A multi-account channel keeps its bots under `channels.telegram.accounts`,
// and the pairing store files each account's approvals under its own id. The
// readers used to ask for the literal "default" account, which on such a box is
// one nobody talks to, so the bot's real approvals read as nobody at all.
describe("the allowlist readers on a multi-account OpenClaw channel", () => {
  const WORK_BOT = "444444:WorkAccountBot_000";

  async function writeOpenClawConfig(config: unknown): Promise<void> {
    await fs.writeFile(path.join(tmpHome, "openclaw.json"), JSON.stringify(config), "utf-8");
  }

  it("reads the approvals of the account the box's bot is", async () => {
    await writeOpenClawConfig({
      channels: { telegram: { defaultAccount: "work", accounts: { work: { botToken: WORK_BOT } } } },
    });
    await makeStateDb([
      ["telegram", "default", "111"],
      ["telegram", "work", "888"],
    ]);
    const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    expect(await readTelegramAllowFrom()).toEqual(["888"]);
    // An explicit account is still the caller's to name.
    expect(await readTelegramAllowFrom("default")).toEqual(["111"]);
  });

  it("picks up the chosen account's config allowFrom when the top level has none", async () => {
    await writeOpenClawConfig({
      channels: {
        telegram: {
          accounts: {
            default: { botToken: WORK_BOT, allowFrom: ["tg:777", 666, "*", "@someone", "-100123", "888"] },
          },
        },
      },
    });
    await makeStateDb([["telegram", "default", "888"]]);
    const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    expect(await readTelegramAllowFrom()).toEqual(["888", "777", "666"]);
  });

  it("inherits the top-level allowFrom for an account that sets none, as OpenClaw does", async () => {
    await writeOpenClawConfig({
      channels: {
        telegram: {
          allowFrom: ["telegram:555"],
          defaultAccount: "work",
          accounts: { work: { botToken: WORK_BOT }, home: { allowFrom: ["999"] } },
        },
      },
    });
    await makeStateDb([]);
    const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    expect(await readTelegramAllowFrom()).toEqual(["555"]);
  });

  // OpenClaw: "a restrictive top-level allowFrom is a safety boundary" over an
  // account's own list. An id the root does not admit cannot DM the bot, so it
  // must not count as approved — this list also decides who may approve mail.
  it("keeps an account's own allowFrom inside a restrictive top-level list", async () => {
    await writeOpenClawConfig({
      channels: {
        telegram: {
          allowFrom: ["555", "tg:777"],
          defaultAccount: "work",
          accounts: { work: { botToken: WORK_BOT, allowFrom: ["777", "888", "*"] } },
        },
      },
    });
    await makeStateDb([]);
    const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    expect(await readTelegramAllowFrom()).toEqual(["777"]);
  });

  it("does not bound an account's list by a top-level wildcard or an empty top-level list", async () => {
    for (const rootAllowFrom of [["*", "555"], []]) {
      await writeOpenClawConfig({
        channels: {
          telegram: {
            allowFrom: rootAllowFrom,
            accounts: { default: { botToken: WORK_BOT, allowFrom: ["777", "888"] } },
          },
        },
      });
      await makeStateDb([]);
      vi.resetModules();
      const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
      expect(await readTelegramAllowFrom()).toEqual(["777", "888"]);
    }
  });

  // A pairing-store approval admits a sender only under `dmPolicy: "pairing"`,
  // OpenClaw's default: `allowlist` reads config allowFrom alone, approvals do
  // not widen `open`, and `disabled` admits no one. A stale approval left from
  // before the owner switched policy must not count — this list decides who may
  // approve mail and who gets the notice.
  it.each([
    ["the account's own allowlist policy", { dmPolicy: "allowlist" }, {}, ["777"]],
    ["an allowlist policy inherited from the top level", {}, { dmPolicy: "allowlist" }, ["777"]],
    ["an open policy with concrete ids", { dmPolicy: "open" }, {}, ["777"]],
    ["a disabled policy", { dmPolicy: "disabled" }, {}, []],
  ])("does not count stored approvals under %s", async (_name, account, root, expected) => {
    await writeOpenClawConfig({
      channels: {
        telegram: {
          ...root,
          defaultAccount: "work",
          accounts: { work: { botToken: WORK_BOT, allowFrom: ["777"], ...account } },
        },
      },
    });
    await makeStateDb([["telegram", "work", "888"]]);
    const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    expect(await readTelegramAllowFrom()).toEqual(expected);
  });

  // ...and under `pairing` the store approval IS what lets a sender in, whatever
  // a top-level allowFrom lists: bounding it by that list would drop an owner
  // who paired the ordinary way.
  it("keeps stored approvals under the pairing policy, even beside a restrictive top-level list", async () => {
    await writeOpenClawConfig({
      channels: {
        telegram: {
          allowFrom: ["555"],
          defaultAccount: "work",
          accounts: { work: { botToken: WORK_BOT, dmPolicy: "pairing" } },
        },
      },
    });
    await makeStateDb([["telegram", "work", "888"]]);
    const { readTelegramAllowFrom } = await import("@/lib/openclaw-config");
    expect(await readTelegramAllowFrom()).toEqual(["888", "555"]);
  });

  it("lists the chosen account's pending requests for the desktop poller", async () => {
    await writeOpenClawConfig({
      channels: { telegram: { accounts: { work: { botToken: WORK_BOT } } } },
    });
    await makeStateDb([], [
      { account: "default", id: "41", code: "AAAA2345", createdAt: "2026-09-01T09:00:00.000Z" },
      { account: "work", id: "42", code: "ABCD2345", createdAt: "2026-09-01T10:00:00.000Z" },
    ]);
    const { readTelegramPairingRequests } = await import("@/lib/openclaw-config");
    expect((await readTelegramPairingRequests()).map((r) => r.id)).toEqual(["42"]);
  });

  it("GET /setup-api/telegram/pairing reports the bot and its approved senders with no ClawBox mirror", async () => {
    await writeOpenClawConfig({
      channels: { telegram: { defaultAccount: "work", accounts: { work: { botToken: WORK_BOT } } } },
    });
    await makeStateDb([["telegram", "work", OWNER_ID]]);
    vi.mocked(get).mockImplementation(async () => null);
    const { GET } = await import("@/app/setup-api/telegram/pairing/route");
    const res = await GET(new Request("http://localhost/setup-api/telegram/pairing"));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.configured).toBe(true);
    expect(body.approved).toEqual([{ id: OWNER_ID }]);
  });
});

// OpenClaw's `session.dmScope` default keeps every contact's direct messages in
// the main conversation; with more than one contact each gets their own.
describe("approveTelegramPairing gives each approved contact a conversation of their own", () => {
  const SECOND = "2222222222";
  /** What the CLI was asked, in order, with `session` and `tools` as openclaw.json had them at that moment. */
  let asked: Array<{ args: string[]; session: unknown; tools: unknown }>;
  let failConfigSet: boolean;
  let approvalError: Error | null;
  let duringApproval: (() => void) | null;

  async function writeConfig(config: Record<string, unknown>): Promise<void> {
    await fs.writeFile(path.join(tmpHome, "openclaw.json"), JSON.stringify(config), "utf-8");
  }
  const readConfig = async () => JSON.parse(await fs.readFile(path.join(tmpHome, "openclaw.json"), "utf-8"));
  const commands = () => asked.map(({ args }) => args.slice(0, 2).join(" "));

  beforeEach(async () => {
    asked = [];
    failConfigSet = false;
    approvalError = null;
    duringApproval = null;
    await writeConfig({ channels: { telegram: { enabled: true } } });
    vi.doMock("@/lib/gateway-start-guard", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@/lib/gateway-start-guard")>()),
      holdWhileGatewayStarts: async () => false,
    }));
    vi.doMock("@/lib/openclaw-core-generation", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@/lib/openclaw-core-generation")>()),
      installedOpenclawCoreVersion: async () => "2026.12.22",
    }));
    vi.doMock("child_process", async (importOriginal) => ({
      ...(await importOriginal<typeof import("child_process")>()),
      // The two commands an approval runs, as the CLI carries them out.
      spawn: (_bin: string, args: string[]) => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          kill: () => true,
        });
        void (async () => {
          const config = await readConfig();
          asked.push({ args, session: config.session, tools: config.tools });
          let code = 0;
          if (args[0] === "config" && failConfigSet) code = 1;
          else if (args[1] === "unset") {
            const [, key] = args[2].split(".");
            if (key) delete config.session[key];
            else delete config.session;
            await writeConfig(config);
          } else if (args[0] === "config") {
            const entries: Array<{ path: string; value: unknown }> = args[2] === "--batch-json"
              ? JSON.parse(args[3])
              : [{ path: args[2], value: args[3] }];
            for (const { path: at, value } of entries) {
              const keys = at.split(".");
              const leaf = keys.pop()!;
              keys.reduce((node, key) => (node[key] ??= {}), config)[leaf] = value;
            }
            await writeConfig(config);
          } else if (approvalError) {
            child.emit("error", approvalError);
            return;
          } else {
            duringApproval?.();
            await new Promise((resolve) => setTimeout(resolve, 20));
            withDb((db) => {
              const row = db.prepare("SELECT request_id AS id FROM channel_pairing_requests WHERE code = ?").get(args[3]) as { id: string };
              db.prepare("INSERT OR REPLACE INTO channel_pairing_allow_entries VALUES ('telegram', 'default', ?, 9, 9)").run(row.id);
            });
          }
          child.emit("close", code);
        })();
        return child;
      },
    }));
  });

  afterEach(() => {
    vi.doUnmock("@/lib/gateway-start-guard");
    vi.doUnmock("@/lib/openclaw-core-generation");
    vi.doUnmock("child_process");
  });

  const request = (id: string, code: string, minutesAgo = 1): RequestRow =>
    ({ id, code, createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() });
  const approve = async (code = "AAAA2222") => (await import("@/lib/openclaw-config")).approveTelegramPairing(code);
  const isApproved = (id: string) => withDb(
    (db) => db.prepare("SELECT 1 FROM channel_pairing_allow_entries WHERE entry = ?").get(id) !== undefined,
    true,
  );

  it.each<[string, AllowRow[], Record<string, unknown>]>([
    ["no contact yet", [], {}],
    ["the same contact again", [["telegram", "default", SECOND]], {}],
    ["the same contact on another account and in allowFrom", [["telegram", "work", SECOND]], { telegram: { allowFrom: [`tg:${SECOND}`] } }],
  ])("leaves a box with one contact as it is: %s", async (_name, allow, channels) => {
    await writeConfig({ channels });
    await makeStateDb(allow, [request(SECOND, "AAAA2222")]);
    await approve();
    expect(commands()).toEqual(["pairing approve"]);
    expect(await readConfig()).toEqual({ channels });
  });

  it.each<[string, AllowRow[], Record<string, unknown>]>([
    ["a second one in the same app", [["telegram", "default", OWNER_ID]], {}],
    ["one each in two apps", [["whatsapp", "default", "+359888000000"]], {}],
    ["an id in a channel's allowFrom", [], { discord: { allowFrom: ["111111111111111111"] } }],
    ["an id in an account's allowFrom", [], { slack: { accounts: { work: { allowFrom: ["U1"] } } } }],
    ["anybody, by allowFrom", [], { slack: { allowFrom: ["*"] } }],
    ["anybody, by dmPolicy", [], { slack: { dmPolicy: "open" } }],
    ["an older config's dm block", [], { slack: { dm: { policy: "open" } } }],
    ["an access group", [], { slack: { allowFrom: ["accessGroup:team"] } }],
  ])("sets it before the approval: %s", async (_name, allow, channels) => {
    await writeConfig({ channels, session: { maintenance: { mode: "warn" } } });
    await makeStateDb(allow, [request(SECOND, "AAAA2222")]);
    await approve();
    expect(commands()).toEqual(["config set", "pairing approve"]);
    // In the file already when the approval was asked for, beside the other keys.
    expect(asked[1].session).toEqual({ maintenance: { mode: "warn" }, dmScope: "per-channel-peer" });
    expect(asked[1].tools).toMatchObject({ sessions: { visibility: "tree" } });
    expect(isApproved(SECOND)).toBe(true);
  });

  it.each(["main", "per-peer", "per-account-channel-peer"])("leaves a value somebody set alone: %s", async (dmScope) => {
    await writeConfig({ session: { dmScope } });
    await makeStateDb([["telegram", "default", OWNER_ID]], [request(SECOND, "AAAA2222")]);
    await approve();
    expect((await readConfig()).session).toEqual({ dmScope });
  });

  it.each<[string, string, { profile?: string; sessions?: Record<string, unknown> }]>([
    ["unset", "main", { profile: "full" }],
    ["unset", "per-channel-peer", { profile: "full", sessions: { allowThreadTargets: true } }],
    ["all", "main", { sessions: { visibility: "all" } }],
  ])("sets the session tools' visibility when it is %s, with session.dmScope already %s", async (_name, dmScope, tools) => {
    await writeConfig({ session: { dmScope }, tools });
    await makeStateDb([["telegram", "default", OWNER_ID]], [request(SECOND, "AAAA2222")]);
    await approve();
    expect(commands()).toEqual(["config set", "pairing approve"]);
    expect(asked[1].tools).toMatchObject({ ...tools, sessions: { ...tools.sessions, visibility: "tree" } });
    expect(asked[1].session).toEqual({ dmScope });
  });

  it.each(["self", "tree", "agent"])("leaves a narrower visibility alone: %s", async (visibility) => {
    await writeConfig({ tools: { sessions: { visibility } } });
    await makeStateDb([["telegram", "default", OWNER_ID]], [request(SECOND, "AAAA2222")]);
    await approve();
    expect(await readConfig()).toMatchObject({ session: { dmScope: "per-channel-peer" }, tools: { sessions: { visibility } } });
  });

  it("approves nobody when the visibility alone could not be set", async () => {
    failConfigSet = true;
    await writeConfig({ session: { dmScope: "per-channel-peer" } });
    await makeStateDb([["telegram", "default", OWNER_ID]], [request(SECOND, "AAAA2222")]);
    await expect(approve()).rejects.toMatchObject({ code: "contact_conversation_failed" });
    expect(commands()).toEqual(["config set"]);
    expect(isApproved(SECOND)).toBe(false);
  });

  it("does not take out a session.dmScope that was there before an approval that failed", async () => {
    await writeConfig({ session: { dmScope: "per-channel-peer" }, channels: { discord: { allowFrom: ["111111111111111111"] } } });
    await makeStateDb([], [request(SECOND, "AAAA2222")]);
    approvalError = new Error("spawn EAGAIN");
    await expect(approve()).rejects.toThrow("spawn EAGAIN");
    expect(commands()).toEqual(["config set", "pairing approve"]);
    expect(await readConfig()).toMatchObject({
      session: { dmScope: "per-channel-peer" },
      tools: { sessions: { visibility: "tree" } },
    });
  });

  it.each([
    ["nobody was given", "ZZZZ9999", 1],
    ["ran out", "AAAA2222", 61],
  ])("changes nothing for a code that %s", async (_name, code, minutesAgo) => {
    await makeStateDb([["telegram", "default", OWNER_ID]], [request(SECOND, "AAAA2222", minutesAgo)]);
    const before = await readConfig();
    await expect(approve(code)).rejects.toThrow("No pending pairing request");
    expect(commands()).toEqual([]);
    expect(await readConfig()).toEqual(before);
  });

  it("finds who asked on another account of the channel", async () => {
    await makeStateDb([["telegram", "default", OWNER_ID]], [{ ...request(SECOND, "AAAA2222"), account: "work" }]);
    await approve();
    expect(commands()).toEqual(["config set", "pairing approve"]);
  });

  it("approves nobody when it could not be set", async () => {
    failConfigSet = true;
    await makeStateDb([["telegram", "default", OWNER_ID]], [request(SECOND, "AAAA2222")]);
    await expect(approve()).rejects.toMatchObject({ code: "contact_conversation_failed" });
    expect(commands()).toEqual(["config set"]);
    expect(isApproved(SECOND)).toBe(false);
  });

  it("approves nobody when the contacts could not be counted", async () => {
    await fs.mkdir(path.dirname(statePath()), { recursive: true });
    await fs.writeFile(statePath(), "not a database");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(approve()).rejects.toMatchObject({ code: "contact_conversation_failed" });
    expect(commands()).toEqual([]);
  });

  describe("on a box without the state database", () => {
    const writeCredentials = (file: string, content: string) =>
      fs.writeFile(path.join(tmpHome, "credentials", file), content, "utf-8");
    beforeEach(async () => {
      await writeCredentials("telegram-pairing.json", JSON.stringify({ version: 1, requests: [request(SECOND, "AAAA2222")] }));
      // The approval itself is not carried out here: the CLI stand-in only knows the database.
      approvalError = new Error("spawn EAGAIN");
    });

    it.each([
      ["another channel", "whatsapp-default-allowFrom.json", "+359888000000"],
      ["another account", "telegram-work-allowFrom.json", OWNER_ID],
    ])("counts a contact approved on %s", async (_name, file, id) => {
      await writeCredentials(file, JSON.stringify({ version: 1, allowFrom: [id] }));
      await expect(approve()).rejects.toThrow("spawn EAGAIN");
      expect(commands().slice(0, 2)).toEqual(["config set", "pairing approve"]);
      expect(asked[1].session).toEqual({ dmScope: "per-channel-peer" });
      expect(asked[1].tools).toMatchObject({ sessions: { visibility: "tree" } });
    });

    it("sets nothing for the first contact", async () => {
      await expect(approve()).rejects.toThrow("spawn EAGAIN");
      expect(commands()).toEqual(["pairing approve"]);
    });

    it("changes nothing for a code that ran out", async () => {
      await writeCredentials("telegram-pairing.json", JSON.stringify({ version: 1, requests: [request(SECOND, "AAAA2222", 61)] }));
      await writeCredentials("telegram-default-allowFrom.json", JSON.stringify({ version: 1, allowFrom: [OWNER_ID] }));
      const before = await readConfig();
      await expect(approve()).rejects.toThrow("No pending pairing request");
      expect(commands()).toEqual([]);
      expect(await readConfig()).toEqual(before);
    });

    it("approves nobody when a list cannot be read", async () => {
      await writeCredentials("whatsapp-default-allowFrom.json", "{");
      await expect(approve()).rejects.toMatchObject({ code: "contact_conversation_failed" });
      expect(commands()).toEqual([]);
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ["no session key", {}],
    ["other session keys", { session: { maintenance: { mode: "warn" } } }],
  ])("takes session.dmScope out again when the approval itself failed: %s", async (_name, rest) => {
    const config = { channels: { discord: { allowFrom: ["111111111111111111"] } }, ...rest };
    await writeConfig(config);
    await makeStateDb([], [request(SECOND, "AAAA2222")]);
    approvalError = Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN" });
    await expect(approve()).rejects.toThrow("spawn EAGAIN");
    expect(commands()).toEqual(["config set", "pairing approve", "config unset"]);
    // The visibility is never set back, nor what the two of them may use: somebody on Discord's list may be the owner.
    const ids = ["channel:telegram:" + SECOND, "channel:discord:111111111111111111"];
    const toolsBySender = Object.fromEntries(ids.map((id) => [id, { allow: expect.not.arrayContaining(["exec"]) }]));
    expect(await readConfig()).toEqual({ ...config, tools: { sessions: { visibility: "tree" }, toolsBySender } });
  });

  it.each<[string, AllowRow[], string]>([
    ["the box had two contacts already", [["telegram", "default", OWNER_ID], ["telegram", "default", "333"]], "spawn EAGAIN"],
    ["it may still go through", [["telegram", "default", OWNER_ID]], "openclaw pairing approve timed out after 30000ms"],
  ])("keeps it after a failed approval when %s", async (_name, allow, message) => {
    await makeStateDb(allow, [request(SECOND, "AAAA2222")]);
    approvalError = new Error(message);
    await expect(approve()).rejects.toThrow(message);
    expect((await readConfig()).session).toEqual({ dmScope: "per-channel-peer" });
  });

  it("counts a Discord contact saved while a Telegram approval is under way, from another copy of the module", async () => {
    await writeConfig({ channels: { discord: { enabled: true } } });
    await makeStateDb([], [request(OWNER_ID, "AAAA1111")]);
    const telegram = await import("@/lib/openclaw-config");
    vi.resetModules();
    const discord = await import("@/lib/openclaw-config");
    expect(discord).not.toBe(telegram);
    let saved: Promise<boolean> | undefined;
    duringApproval = () => {
      saved = discord.setDiscordAccess({ guilds: [{ id: "222222222222222222", ownerId: "111111111111111111" }] });
    };
    await telegram.approveTelegramPairing("AAAA1111");
    await expect(saved).resolves.toBe(true);
    expect(await readConfig()).toMatchObject({
      channels: { discord: { allowFrom: ["111111111111111111"] } },
      session: { dmScope: "per-channel-peer" },
    });
  });

  it("counts the first of two approvals asked for at once before the second", async () => {
    await makeStateDb([], [request(OWNER_ID, "AAAA1111"), request(SECOND, "AAAA2222")]);
    await Promise.all([approve("AAAA1111"), approve("AAAA2222")]);
    expect(commands()).toEqual(["pairing approve", "config set", "pairing approve"]);
  });
});
