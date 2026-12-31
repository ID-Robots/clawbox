import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";

// Starts a real process (bash / python3 / node / git): vitest's 5 s test and
// 10 s hook defaults are not enough on a loaded CI runner. See
// src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// gateway-pre-start.sh re-secures the messaging channels on EVERY gateway
// start. Two independent jobs, both load-bearing:
//
//   * strip `dmPolicy`/`allowFrom` — an older ClawBox wrote `"open"` + `["*"]`,
//     which exposed the agent's shell/file/system_power tools to anyone who
//     found the bot. Devices must self-heal without a reconfigure.
//   * reset an out-of-schema `groupPolicy` — ONE invalid value invalidates the
//     whole config, so the gateway loads no channels at all and every bot goes
//     silent while still reporting "channel active".
//
// The second is why this now covers Discord as well as Telegram: a bad Discord
// value would take a working Telegram bot down with it.

const SCRIPT = path.resolve(process.cwd(), "scripts/gateway-pre-start.sh");
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

/** Pull the channel-security block out of the .sh verbatim. */
function extractPolicy(): string {
  const src = readFileSync(SCRIPT, "utf-8");
  const start = src.indexOf('channels = cfg.get("channels")');
  const end = src.indexOf("\n# Migration: devices that configured OpenRouter", start);
  if (start < 0 || end < 0) throw new Error("channel-security block not found");
  return src.slice(start, end);
}

const POLICY = hasPython3 ? extractPolicy() : "";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "channel-security-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Applied {
  channels: Record<string, Record<string, unknown>>;
  /** `plugins.entries` after the block — the stale-enablement self-heal edits it. */
  entries: Record<string, Record<string, unknown>>;
  session?: Record<string, unknown>;
  tools?: Record<string, unknown>;
  changed: boolean;
}

/** Run the extracted policy against a config and return the resulting channels. */
function applyPolicy(config: Record<string, unknown>): Applied {
  const file = path.join(dir, "config.json");
  writeFileSync(file, JSON.stringify(config));
  const program = [
    "import json, os, re, sys",
    "cfg_path = sys.argv[1]",
    "cfg = json.load(open(cfg_path))",
    "changed = False",
    POLICY,
    "print()",
    "print(json.dumps({'session': cfg.get('session'), 'tools': cfg.get('tools'), 'channels': cfg.get('channels') or {}, 'entries': ((cfg.get('plugins') or {}).get('entries') or {}), 'changed': changed}))",
  ].join("\n");
  const lines = execFileSync("python3", ["-c", program, file], { encoding: "utf-8" }).trim().split("\n");
  return JSON.parse(lines[lines.length - 1]);
}

describe.skipIf(!hasPython3)("gateway-pre-start.sh channel security", () => {
  for (const channel of ["telegram", "discord"]) {
    describe(channel, () => {
      it("strips an inherited open DM policy", () => {
        const out = applyPolicy({
          channels: { [channel]: { enabled: true, dmPolicy: "open", allowFrom: ["*"] } },
        });
        expect(out.channels[channel]).not.toHaveProperty("dmPolicy");
        expect(out.channels[channel]).not.toHaveProperty("allowFrom");
        expect(out.changed).toBe(true);
      });

      it("keeps the rest of the channel intact", () => {
        const out = applyPolicy({
          channels: { [channel]: { enabled: true, dmPolicy: "open", token: { source: "env" } } },
        });
        expect(out.channels[channel].enabled).toBe(true);
        expect(out.channels[channel].token).toEqual({ source: "env" });
      });

      it("resets an out-of-schema groupPolicy to the safe default", () => {
        const out = applyPolicy({ channels: { [channel]: { groupPolicy: "invite-only" } } });
        expect(out.channels[channel].groupPolicy).toBe("disabled");
        expect(out.changed).toBe(true);
      });

      it("leaves a valid groupPolicy alone", () => {
        for (const value of ["open", "disabled", "allowlist"]) {
          const out = applyPolicy({ channels: { [channel]: { groupPolicy: value } } });
          expect(out.channels[channel].groupPolicy).toBe(value);
          expect(out.changed).toBe(false);
        }
      });

      it("is a no-op on an already-safe channel", () => {
        const out = applyPolicy({ channels: { [channel]: { enabled: true } } });
        expect(out.changed).toBe(false);
        expect(out.channels[channel]).toEqual({ enabled: true });
      });
    });
  }

  it("secures both channels in a single pass", () => {
    const out = applyPolicy({
      channels: {
        telegram: { enabled: true, allowFrom: ["*"] },
        discord: { enabled: true, dmPolicy: "open" },
      },
    });
    expect(out.channels.telegram).not.toHaveProperty("allowFrom");
    expect(out.channels.discord).not.toHaveProperty("dmPolicy");
  });

  describe("discord owner access", () => {
    // ClawBox writes the guild owners' numeric ids into
    // channels.discord.allowFrom so the person who connected the bot can DM it
    // without a pairing code. Those survive; nothing wider does.
    const OWNER = "123456789012345678";

    it("keeps specific numeric owner ids", () => {
      const out = applyPolicy({ channels: { discord: { enabled: true, allowFrom: [OWNER] } } });
      expect(out.channels.discord.allowFrom).toEqual([OWNER]);
      expect(out.changed).toBe(false);
    });

    it("drops the wildcard and names but keeps the ids beside them", () => {
      const out = applyPolicy({
        channels: { discord: { dmPolicy: "open", allowFrom: ["*", OWNER, "someone#0001"] } },
      });
      expect(out.channels.discord.allowFrom).toEqual([OWNER]);
      expect(out.channels.discord).not.toHaveProperty("dmPolicy");
      expect(out.changed).toBe(true);
    });

    it("preserves an owned discord allowlist policy", () => {
      // An owner who picks the allowlist over the pairing default (ClawBox
      // never writes it) had it deleted at every boot.
      const out = applyPolicy({
        channels: { discord: { enabled: true, dmPolicy: "allowlist", allowFrom: [OWNER] } },
      });
      expect(out.channels.discord.dmPolicy).toBe("allowlist");
      expect(out.channels.discord.allowFrom).toEqual([OWNER]);
      expect(out.changed).toBe(false);
    });

    it("drops an owned allowlist policy when sanitation leaves it no senders", () => {
      // Only numeric ids survive sanitation, so an allowlist holding a name and
      // nothing else ends up empty. OpenClaw reads allowlist-with-no-senders as
      // a config problem and drops every inbound DM, and no pairing prompt is
      // offered either — the box looks connected and nothing arrives. The
      // preserved policy is conditional on there being someone left to allow.
      const out = applyPolicy({
        channels: { discord: { enabled: true, dmPolicy: "allowlist", allowFrom: ["someone#0001"] } },
      });
      expect(out.channels.discord).not.toHaveProperty("dmPolicy");
      expect(out.channels.discord).not.toHaveProperty("allowFrom");
      expect(out.changed).toBe(true);
    });

    it("drops an owned allowlist policy that arrives with no allowFrom at all", () => {
      const out = applyPolicy({ channels: { discord: { enabled: true, dmPolicy: "allowlist" } } });
      expect(out.channels.discord).not.toHaveProperty("dmPolicy");
      expect(out.changed).toBe(true);
    });

    it("still strips a discord pairing policy, which the pairing default covers", () => {
      const out = applyPolicy({ channels: { discord: { dmPolicy: "pairing", allowFrom: [OWNER] } } });
      expect(out.channels.discord).not.toHaveProperty("dmPolicy");
      expect(out.changed).toBe(true);
    });

    it("still strips an owned allowlist from telegram", () => {
      // Only Discord owns this key; telegram keeps the pairing default.
      const out = applyPolicy({ channels: { telegram: { dmPolicy: "allowlist" } } });
      expect(out.channels.telegram).not.toHaveProperty("dmPolicy");
      expect(out.changed).toBe(true);
    });

    it("still strips every telegram allowFrom entry", () => {
      const out = applyPolicy({ channels: { telegram: { allowFrom: [OWNER] } } });
      expect(out.channels.telegram).not.toHaveProperty("allowFrom");
    });
  });

  it("ignores a channels value that is not an object", () => {
    const out = applyPolicy({ channels: { discord: "nope" } });
    expect(out.changed).toBe(false);
  });

  it("does nothing when the config has no channels at all", () => {
    const out = applyPolicy({ gateway: { port: 18789 } });
    expect(out.changed).toBe(false);
    expect(out.channels).toEqual({});
  });

  describe("the stale channel-plugin enablement", () => {
    // A plugin entry saying `enabled: true` for a channel that is switched off.
    // Core repairs the plugin it thinks it needs, blocks on capability consent
    // and refuses gateway readiness; from 2026.9.1 it also refuses to LOAD a
    // plugin whose channel is off, so the entry describes something that cannot
    // happen however often it is asked for.
    const contradiction = (channel: string) => ({
      channels: { [channel]: { enabled: false } },
      plugins: { entries: { [channel]: { enabled: true } } },
    });

    it("clears it for slack", () => {
      const out = applyPolicy(contradiction("slack"));
      expect(out.entries).not.toHaveProperty("slack");
      expect(out.changed).toBe(true);
    });

    it("clears it for whatsapp, which ClawBox's own unpair route creates", () => {
      // TASK-788. `/whatsapp/unpair` writes `channels.whatsapp.enabled = false`
      // and leaves the plugin entry saying true — on the pinned core that is a
      // plugin the gateway will not load, asked for on every boot.
      const out = applyPolicy(contradiction("whatsapp"));
      expect(out.entries).not.toHaveProperty("whatsapp");
      expect(out.changed).toBe(true);
    });

    it("keeps the entry when the channel is on", () => {
      const out = applyPolicy({
        channels: { whatsapp: { enabled: true } },
        plugins: { entries: { whatsapp: { enabled: true } } },
      });
      expect(out.entries.whatsapp).toEqual({ enabled: true });
    });

    it("keeps an entry the owner switched off himself", () => {
      // Not a contradiction: both say off, and rewriting the owner's explicit
      // `false` would be this block inventing a decision.
      const out = applyPolicy({
        channels: { whatsapp: { enabled: false } },
        plugins: { entries: { whatsapp: { enabled: false } } },
      });
      expect(out.entries.whatsapp).toEqual({ enabled: false });
    });

    it("leaves every other channel's entry alone", () => {
      const out = applyPolicy({
        channels: { telegram: { enabled: false }, discord: { enabled: false } },
        plugins: { entries: { telegram: { enabled: true }, discord: { enabled: true } } },
      });
      expect(out.entries.telegram).toEqual({ enabled: true });
      expect(out.entries.discord).toEqual({ enabled: true });
    });
  });

  describe("one conversation per contact", () => {
    /** Approved senders, as OpenClaw's state database beside the config keeps them. */
    function approve(...rows: Array<[channel: string, account: string, entry: string]>): void {
      mkdirSync(path.join(dir, "state"));
      execFileSync("python3", ["-c", [
        "import json, sqlite3, sys",
        "db = sqlite3.connect(sys.argv[1])",
        "db.execute('CREATE TABLE channel_pairing_allow_entries (channel_key TEXT, account_id TEXT, entry TEXT, sort_order INTEGER, updated_at INTEGER)')",
        "db.executemany('INSERT INTO channel_pairing_allow_entries VALUES (?, ?, ?, 0, 0)', json.loads(sys.argv[2]))",
        "db.commit()",
      ].join("\n"), path.join(dir, "state", "openclaw.sqlite"), JSON.stringify(rows)]);
    }

    it("leaves a box with no contact or one contact as it is", () => {
      expect(applyPolicy({ channels: { telegram: { enabled: true } } })).toMatchObject({ session: null, tools: null, changed: false });
      approve(["telegram", "default", "111"], ["telegram", "work", "111"]);
      expect(applyPolicy({ channels: { telegram: { enabled: true } } })).toMatchObject({ session: null, tools: null, changed: false });
    });

    it.each<[string, Array<[string, string, string]>]>([
      ["two in one app", [["telegram", "default", "111"], ["telegram", "default", "222"]]],
      ["one each in two apps", [["telegram", "default", "111"], ["whatsapp", "default", "+359888000000"]]],
    ])("sets it for %s, keeps the other session keys, and changes nothing when run again", (_name, rows) => {
      approve(...rows);
      const config = { channels: { telegram: { enabled: true } }, session: { maintenance: { mode: "warn" } } };
      const first = applyPolicy(config);
      expect(first).toMatchObject({ changed: true });
      expect(first.session).toEqual({ maintenance: { mode: "warn" }, dmScope: "per-channel-peer" });
      expect(first.tools).toEqual({ sessions: { visibility: "tree" } });
      const again = applyPolicy({ ...config, session: first.session, tools: first.tools });
      expect(again).toMatchObject({ session: first.session, tools: first.tools, changed: false });
    });

    it.each<[string, Record<string, unknown>]>([
      ["two ids in allowFrom", { discord: { allowFrom: ["111111111111111111", "222222222222222222"] } }],
      ["an id in each of two channels", { discord: { allowFrom: ["111111111111111111"] }, whatsapp: { allowFrom: ["+359888000000"] } }],
      ["ids on two accounts", { slack: { accounts: { a: { allowFrom: ["U1"] }, b: { allowFrom: ["U2"] } } } }],
      ["\"*\"", { whatsapp: { allowFrom: ["*"] } }],
      ["dmPolicy open", { whatsapp: { dmPolicy: "open" } }],
      ["an older config's dm block", { slack: { dm: { allowFrom: ["U1", "U2"] } } }],
      ["an access group", { slack: { allowFrom: ["accessGroup:team"] } }],
    ])("counts %s", (_name, channels) => {
      expect(applyPolicy({ channels }).session).toEqual({ dmScope: "per-channel-peer" });
    });

    it("counts one sender written in several ways once", () => {
      approve(["whatsapp", "default", "+359888000000"]);
      expect(applyPolicy({ channels: { whatsapp: { allowFrom: ["whatsapp:359888000000"] } } }).session).toBeNull();
    });

    it("does not count an open Telegram bot that this same start closed", () => {
      approve(["telegram", "default", "111"]);
      expect(applyPolicy({ channels: { telegram: { dmPolicy: "open", allowFrom: ["*"] } } }).session).toBeNull();
    });

    it.each(["main", "per-peer"])("leaves a value somebody set alone: %s", (dmScope) => {
      approve(["telegram", "default", "111"], ["telegram", "default", "222"]);
      const tools = { sessions: { visibility: "tree" } };
      expect(applyPolicy({ session: { dmScope }, tools })).toMatchObject({ session: { dmScope }, changed: false });
    });

    it.each([
      ["unset", { profile: "full", sessions: { allowThreadTargets: true } }],
      ["all", { profile: "full", sessions: { visibility: "all" } }],
    ])("sets the session tools' visibility when it is %s, with session.dmScope already there", (_name, tools) => {
      const config = { session: { dmScope: "main" }, tools };
      approve(["telegram", "default", "111"]);
      expect(applyPolicy(config)).toMatchObject({ ...config, changed: false });
      rmSync(path.join(dir, "state"), { recursive: true });
      approve(["telegram", "default", "111"], ["telegram", "default", "222"]);
      const out = applyPolicy(config);
      expect(out).toMatchObject({ session: { dmScope: "main" }, changed: true });
      expect(out.tools).toEqual({ ...tools, sessions: { ...tools.sessions, visibility: "tree" } });
    });

    it.each(["self", "tree", "agent"])("leaves a narrower visibility alone: %s", (visibility) => {
      approve(["telegram", "default", "111"], ["telegram", "default", "222"]);
      const out = applyPolicy({ tools: { sessions: { visibility } } });
      expect(out).toMatchObject({ session: { dmScope: "per-channel-peer" }, tools: { sessions: { visibility } } });
    });

    it("reads the approvals of a box that has no state database yet", () => {
      mkdirSync(path.join(dir, "credentials"));
      writeFileSync(path.join(dir, "credentials", "telegram-default-allowFrom.json"), JSON.stringify({ allowFrom: ["111", "222"] }));
      expect(applyPolicy({}).session).toEqual({ dmScope: "per-channel-peer" });
    });

    // Another process holds the database in the middle of a change. What is
    // committed counts, in its write-ahead log too; what is not does not.
    const ADD = "INSERT INTO channel_pairing_allow_entries VALUES ('telegram', 'default', '222', 1, 0)";
    // More than fits in SQLite's cache, so the change is in the file already.
    const SPILL = "INSERT INTO filler VALUES (zeroblob(5000000))";
    const TWO: Array<[string, string, string]> = [["telegram", "default", "111"], ["telegram", "default", "222"]];
    it.each<[string, Array<[string, string, string]>, string[], unknown]>([
      ["a second contact committed to the log", [TWO[0]], ["PRAGMA journal_mode = WAL", "PRAGMA locking_mode = EXCLUSIVE", ADD], { dmScope: "per-channel-peer" }],
      ["a second contact not committed to the log", [TWO[0]], ["PRAGMA journal_mode = WAL", "PRAGMA locking_mode = EXCLUSIVE", "BEGIN EXCLUSIVE", ADD, SPILL], null],
      ["a second contact not committed", [TWO[0]], ["PRAGMA cache_size = 5", "BEGIN EXCLUSIVE", ADD, SPILL], null],
      ["a removal not committed", TWO, ["PRAGMA cache_size = 5", "BEGIN EXCLUSIVE", "DELETE FROM channel_pairing_allow_entries", SPILL], { dmScope: "per-channel-peer" }],
    ])("reads a locked state database: %s", async (_name, rows, statements, session) => {
      approve(...rows);
      const holder = spawn("python3", ["-c", [
        "import json, sqlite3, sys",
        "db = sqlite3.connect(sys.argv[1], isolation_level=None)",
        "db.execute('CREATE TABLE filler (b BLOB)')",
        "for sql in json.loads(sys.argv[2]): db.execute(sql).fetchall()",
        "print('held', flush=True)",
        "sys.stdin.read()",
      ].join("\n"), path.join(dir, "state", "openclaw.sqlite"), JSON.stringify(statements)]);
      try {
        await once(holder.stdout, "data");
        expect(applyPolicy({})).toMatchObject({ session, changed: session !== null });
        expect(readdirSync(dir).sort()).toEqual(["config.json", "state"]);
      } finally {
        const gone = once(holder, "close");
        holder.stdin.end();
        await gone;
      }
    });

    // Each in turn: the order the files are listed in is the file system's.
    it.each(["signal", "telegram", "whatsapp"])("counts the other approval files when %s's cannot be read", (broken) => {
      mkdirSync(path.join(dir, "credentials"));
      for (const app of ["signal", "telegram", "whatsapp"]) {
        writeFileSync(path.join(dir, "credentials", `${app}-default-allowFrom.json`), app === broken ? "{" : JSON.stringify({ allowFrom: ["111"] }));
      }
      expect(applyPolicy({})).toMatchObject({ session: { dmScope: "per-channel-peer" }, changed: true });
    });

    it("still starts when the state database cannot be read", () => {
      mkdirSync(path.join(dir, "state"));
      writeFileSync(path.join(dir, "state", "openclaw.sqlite"), "not a database");
      expect(applyPolicy({ channels: { telegram: { enabled: true } } })).toMatchObject({ session: null, changed: false });
    });
  });
});
