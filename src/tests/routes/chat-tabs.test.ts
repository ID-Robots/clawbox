import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";

/**
 * /setup-api/chat/tabs — the chat strip as ONE list for every browser signed in
 * to the box (TASK-1159).
 *
 * The bug: a conversation opened on the phone was missing from the desktop's
 * strip, which showed the main "ClawBox" tab alone. The sessions were on the box
 * all along; the LIST was each browser's localStorage, so nothing ever asked the
 * box which ones existed. These run the real route against a real data folder:
 * what one device writes, the other reads; a close is final for both; the owner
 * alone may write; and conversations the list never heard of — a Hermes
 * transcript, an OpenClaw session — are found on the box and listed.
 */

// vite cannot bundle the builtin; a test file is never bundled, so this is the
// same lazy route openclaw-session-store.test.ts takes to build its fixtures.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");

let denied: Response | null = null;
const OWNER = { username: "clawbox", isOwner: true };
const ALICE = { username: "alice", isOwner: false };
/** Who the request's cookie speaks for; null is the agent's bearer (no person). */
let person: { username: string; isOwner: boolean } | null = OWNER;
vi.mock("@/lib/route-auth", () => ({
  requireSession: vi.fn(async () => denied),
}));
vi.mock("@/lib/owner-session", () => ({
  personSession: vi.fn(async () => person),
}));

const PHONE_TAB = "agent:main:clawbox-0a1b2c3d4e5f";
const DESKTOP_TAB = "agent:main:clawbox-9f8e7d6c5b4a";
const HERMES_TAB = "desktop-0a1b2c3d4e5f";

let root: string;
let openclawHome: string;

async function load() {
  vi.resetModules();
  return import("@/app/setup-api/chat/tabs/route");
}

const URL_BASE = "http://clawbox.local/setup-api/chat/tabs";
const get = () => new NextRequest(URL_BASE);
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(URL_BASE, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });

const inventoryFile = () => path.join(root, "data", "chat-tabs.json");
const tab = (key: string, extra: Record<string, unknown> = {}) => ({ key, label: "Chat 2", createdAt: 1_000, autoLabel: true, seq: 2, ...extra });

function writeTranscript(key: string, lines: object[]) {
  const dir = path.join(root, "data", "chat-transcripts");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${key}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
}

/** An agent store shaped like OpenClaw 2026.8's, with the rows given. */
function writeAgentStore(agentId: string, rows: Record<string, object>) {
  const dir = path.join(openclawHome, "agents", agentId, "agent");
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "openclaw-agent.sqlite"));
  db.exec("CREATE TABLE session_nodes (session_key TEXT PRIMARY KEY, entry_json TEXT NOT NULL, entry_valid INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL DEFAULT 0)");
  const insert = db.prepare("INSERT INTO session_nodes (session_key, entry_json) VALUES (?, ?)");
  for (const [key, entry] of Object.entries(rows)) insert.run(key, JSON.stringify(entry));
  db.close();
}

async function tabsOf(res: Response) {
  expect(res.status).toBe(200);
  return ((await res.json()) as { tabs: Array<Record<string, unknown>> }).tabs;
}

describe("/setup-api/chat/tabs", () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-chat-tabs-"));
    openclawHome = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-chat-tabs-oc-"));
    process.env.CLAWBOX_ROOT = root;
    process.env.CLAWBOX_OPENCLAW_HOME = openclawHome;
    denied = null;
    person = OWNER;
  });

  afterEach(() => {
    delete process.env.CLAWBOX_ROOT;
    delete process.env.CLAWBOX_OPENCLAW_HOME;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(openclawHome, { recursive: true, force: true });
  });

  it("answers an empty list on a box with no tabs, and writes nothing for it", async () => {
    const route = await load();
    expect(await tabsOf(await route.GET(get()))).toEqual([]);
    expect(fs.existsSync(inventoryFile())).toBe(false);
  });

  it("hands the desktop the tab the phone opened — the bug this route exists for", async () => {
    const route = await load();
    // The phone syncs its strip: one side conversation, already named.
    const fromPhone = await tabsOf(await route.POST(post({ upsert: [tab(PHONE_TAB, { label: "Plan my week in Lisbon p…", autoLabel: false })] })));
    expect(fromPhone.map((t) => t.key)).toEqual([PHONE_TAB]);
    // A different browser, with nothing cached, asks the box.
    const onDesktop = await tabsOf(await (await load()).GET(get()));
    expect(onDesktop).toEqual([{ key: PHONE_TAB, label: "Plan my week in Lisbon p…", createdAt: 1_000, seq: 2 }]);
    // The owner's first words are in that file: 0600, like the transcripts.
    expect(fs.statSync(inventoryFile()).mode & 0o777).toBe(0o600);
  });

  it("keeps a Hermes role tab's agent on disk for every device (TASK-3711)", async () => {
    const route = await load();
    const role = { key: HERMES_TAB, label: "Research", createdAt: 1_000, agent: "clawbox-role-research" };
    expect(await tabsOf(await route.POST(post({ upsert: [role] })))).toEqual([role]);
    // Another browser, and the file itself.
    expect(await tabsOf(await (await load()).GET(get()))).toEqual([role]);
    expect(JSON.parse(fs.readFileSync(inventoryFile(), "utf8")).tabs).toEqual([role]);
    // A transcript found on the box beside it does not take the agent away.
    writeTranscript(HERMES_TAB, [{ role: "user", text: "Find three reviews", timestamp: 900 }]);
    expect(await tabsOf(await (await load()).GET(get()))).toEqual([role]);
  });

  it("merges two devices' strips instead of letting the later one overwrite the earlier", async () => {
    const route = await load();
    await route.POST(post({ upsert: [tab(PHONE_TAB, { createdAt: 2_000 })] }));
    // The desktop never saw the phone's tab and sends only its own.
    const merged = await tabsOf(await route.POST(post({ upsert: [tab(DESKTOP_TAB, { createdAt: 1_500 })] })));
    expect(merged.map((t) => [t.key, t.seq])).toEqual([[DESKTOP_TAB, 3], [PHONE_TAB, 2]]);
  });

  it("closes a tab for every device: a stale cache sending it again does not bring it back", async () => {
    const route = await load();
    await route.POST(post({ upsert: [tab(PHONE_TAB), tab(DESKTOP_TAB, { seq: 3 })] }));
    const afterClose = await tabsOf(await route.POST(post({ upsert: [tab(DESKTOP_TAB, { seq: 3 })], close: [PHONE_TAB] })));
    expect(afterClose.map((t) => t.key)).toEqual([DESKTOP_TAB]);
    // The phone was offline for the close and still lists the tab.
    const fromStalePhone = await tabsOf(await route.POST(post({ upsert: [tab(PHONE_TAB), tab(DESKTOP_TAB, { seq: 3 })] })));
    expect(fromStalePhone.map((t) => t.key)).toEqual([DESKTOP_TAB]);
  });

  it("keeps what is not a tab out of the file", async () => {
    const route = await load();
    const tabs = await tabsOf(await route.POST(post({
      upsert: [tab("agent:main:main"), tab("agent:main:telegram:direct:42"), tab("../../etc/passwd"), "junk", tab(PHONE_TAB)],
      close: ["agent:main:main", 7],
    })));
    expect(tabs.map((t) => t.key)).toEqual([PHONE_TAB]);
    expect(JSON.parse(fs.readFileSync(inventoryFile(), "utf8")).closed).toEqual([]);
  });

  describe("who may write", () => {
    it("refuses the agent's bearer: only a person's own browser changes the strip", async () => {
      person = null;
      const route = await load();
      const res = await route.POST(post({ upsert: [tab(PHONE_TAB)] }));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "owner_only" });
      expect(fs.existsSync(inventoryFile())).toBe(false);
      // Reading is the session's, as for every chat route.
      expect(await tabsOf(await route.GET(get()))).toEqual([]);
    });

    it("refuses a write from another site's page", async () => {
      const route = await load();
      const res = await route.POST(post({ upsert: [tab(PHONE_TAB)] }, { origin: "https://evil.example" }));
      expect(res.status).toBe(403);
      expect(fs.existsSync(inventoryFile())).toBe(false);
    });

    it("answers the session gate's own refusal on both methods", async () => {
      denied = NextResponse.json({ error: "Authentication required" }, { status: 401 });
      const route = await load();
      expect((await route.GET(get())).status).toBe(401);
      expect((await route.POST(post({ upsert: [tab(PHONE_TAB)] }))).status).toBe(401);
    });
  });

  describe("malformed requests", () => {
    it.each([
      ["not JSON", "{nope", 400],
      ["a list", [tab(PHONE_TAB)], 400],
      ["upsert that is not a list", { upsert: tab(PHONE_TAB) }, 400],
      ["close that is not a list", { close: PHONE_TAB }, 400],
      ["a body past the cap", JSON.stringify({ upsert: [tab(PHONE_TAB, { label: "x".repeat(70_000) })] }), 413],
    ])("refuses %s", async (_name, body, status) => {
      const route = await load();
      expect((await route.POST(post(body))).status).toBe(status);
      expect(fs.existsSync(inventoryFile())).toBe(false);
    });

    it("treats a damaged file as an empty strip and writes a whole one over it", async () => {
      fs.mkdirSync(path.join(root, "data"), { recursive: true });
      fs.writeFileSync(inventoryFile(), "{torn");
      const route = await load();
      expect(await tabsOf(await route.POST(post({ upsert: [tab(PHONE_TAB)] })))).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(inventoryFile(), "utf8")).tabs).toHaveLength(1);
    });
  });

  describe("conversations on the box that no list ever named", () => {
    it("lists a Hermes tab's transcript, named after the first thing the owner said in it", async () => {
      // A phone opened this tab before the list lived on the box, and has not
      // opened the chat since: its transcript is the only record of it.
      writeTranscript(HERMES_TAB, [
        { role: "user", text: "Plan my week in Lisbon please", timestamp: 5_000 },
        { role: "assistant", text: "Sure.", timestamp: 6_000 },
      ]);
      writeTranscript("desktop", [{ role: "user", text: "main thread", timestamp: 1 }]);
      writeTranscript("desktop-emptyfile000", []);
      const route = await load();
      expect(await tabsOf(await route.GET(get()))).toEqual([
        { key: HERMES_TAB, label: "Plan my week in Lisbon p…", createdAt: 5_000 },
      ]);
      // Adopted, so every later read is the same list without re-reading it.
      expect(JSON.parse(fs.readFileSync(inventoryFile(), "utf8")).tabs.map((t: { key: string }) => t.key)).toEqual([HERMES_TAB]);
    });

    it("lists OpenClaw's tab sessions — and only those — from each agent's store", async () => {
      writeAgentStore("main", {
        "agent:main:main": { sessionId: "s0", updatedAt: 10 },
        [PHONE_TAB]: { sessionId: "s1", updatedAt: 7_000 },
        "agent:main:telegram:direct:42": { sessionId: "s2", updatedAt: 8_000 },
        "agent:main:cron:nightly": { sessionId: "s3" },
      });
      // An agent the doctor has not migrated yet still lists its sessions in JSON.
      const legacy = path.join(openclawHome, "agents", "helper", "sessions");
      fs.mkdirSync(legacy, { recursive: true });
      fs.writeFileSync(path.join(legacy, "sessions.json"), JSON.stringify({
        "agent:helper:clawbox-00aa11bb22cc": { sessionId: "s9", updatedAt: 9_000, label: "Weekly report" },
        "agent:main:clawbox-ffffffffffff": { sessionId: "s8", updatedAt: 9_500 },
      }));
      const route = await load();
      const tabs = await tabsOf(await route.GET(get()));
      expect(tabs).toEqual([
        { key: PHONE_TAB, label: "", createdAt: 7_000, autoLabel: true, seq: 2 },
        { key: "agent:helper:clawbox-00aa11bb22cc", label: "Weekly report", createdAt: 9_000 },
      ]);
    });

    it("never lists a closed conversation again, even while its session lingers", async () => {
      writeTranscript(HERMES_TAB, [{ role: "user", text: "hello", timestamp: 5_000 }]);
      const route = await load();
      expect(await tabsOf(await route.GET(get()))).toHaveLength(1);
      // Closed — and the delete behind the close has not landed yet.
      expect(await tabsOf(await route.POST(post({ close: [HERMES_TAB] })))).toEqual([]);
      expect(await tabsOf(await route.GET(get()))).toEqual([]);
    });

    it("keeps the name a device gave a tab over one guessed from its transcript", async () => {
      writeTranscript(HERMES_TAB, [{ role: "user", text: "hello there", timestamp: 5_000 }]);
      const route = await load();
      const tabs = await tabsOf(await route.POST(post({ upsert: [tab(HERMES_TAB, { label: "Trip", autoLabel: false, createdAt: 4_000 })] })));
      expect(tabs).toEqual([{ key: HERMES_TAB, label: "Trip", createdAt: 4_000, seq: 2 }]);
    });
  });

  // TASK-1364: the strip was the same everywhere, but the phone still opened
  // main while the owner's conversation was a side tab on the desktop. The box
  // now says which conversation the owner last sent a turn in.
  describe("where the owner left off", () => {
    const activeOf = async (res: Response) => {
      expect(res.status).toBe(200);
      return ((await res.json()) as { active: unknown }).active;
    };

    it("answers no record on a box nobody has spoken on yet", async () => {
      const route = await load();
      const res = await route.GET(get());
      expect(await res.json()).toEqual({ tabs: [], active: null });
    });

    it("records the desktop's turn in a new tab, and hands it to the phone", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_790_000_000_000);
      try {
        const route = await load();
        // The desktop opens a tab and speaks in it, in one sync.
        const fromDesktop = await route.POST(post({ upsert: [tab(DESKTOP_TAB, { label: "Plan a trip to Lisbon", autoLabel: false })], activity: { key: DESKTOP_TAB } }));
        expect(await activeOf(fromDesktop)).toEqual({ key: DESKTOP_TAB, at: 1_790_000_000_000 });
        // The phone, with nothing cached, reads the box.
        const onPhone = await (await load()).GET(get());
        expect(await onPhone.json()).toEqual({
          tabs: [{ key: DESKTOP_TAB, label: "Plan a trip to Lisbon", createdAt: 1_000, seq: 2 }],
          active: { key: DESKTOP_TAB, at: 1_790_000_000_000 },
        });
        // The phone carries on in main: main is where the owner is now.
        vi.setSystemTime(1_790_000_060_000);
        expect(await activeOf(await route.POST(post({ upsert: [], activity: { key: null } })))).toEqual({ key: null, at: 1_790_000_060_000 });
        expect(JSON.parse(fs.readFileSync(inventoryFile(), "utf8")).active).toEqual({ key: null, at: 1_790_000_060_000 });
      } finally {
        vi.useRealTimers();
      }
    });

    it("forgets the record when its conversation is closed on any device", async () => {
      const route = await load();
      await route.POST(post({ upsert: [tab(PHONE_TAB)], activity: { key: PHONE_TAB } }));
      expect(await activeOf(await route.POST(post({ close: [PHONE_TAB] })))).toBeNull();
      expect(await activeOf(await route.GET(get()))).toBeNull();
    });

    it("does not record a key the strip does not hold", async () => {
      const route = await load();
      expect(await activeOf(await route.POST(post({ activity: { key: PHONE_TAB } })))).toBeNull();
      expect(fs.existsSync(inventoryFile())).toBe(false);
    });

    it("refuses an activity that is not { key } naming main or a tab", async () => {
      const route = await load();
      for (const activity of ["main", { key: "agent:main:main" }, { key: "agent:main:telegram:direct:42" }, { key: 7 }, [PHONE_TAB]]) {
        const res = await route.POST(post({ upsert: [tab(PHONE_TAB)], activity }));
        expect(res.status, JSON.stringify(activity)).toBe(400);
      }
      expect(fs.existsSync(inventoryFile())).toBe(false);
    });

    it("lets only a person's own browser move it", async () => {
      person = null;
      const route = await load();
      expect((await route.POST(post({ activity: { key: null } }))).status).toBe(403);
      expect(fs.existsSync(inventoryFile())).toBe(false);
    });
  });

  describe("one strip per person", () => {
    const ALICE_TAB = "agent:main:clawbox-utab-0a1b2c3d4e5f-alice";
    const ALICE_HERMES_TAB = "desktop-utab-0a1b2c3d4e5f-alice";
    const aliceFile = () => path.join(root, "data", "chat-tabs", "alice.json");

    it("keeps a user's tabs in their own list, never the owner's, and the owner's out of theirs", async () => {
      person = OWNER;
      await (await load()).POST(post({ upsert: [tab(PHONE_TAB, { label: "Owner's plans", autoLabel: false })] }));

      person = ALICE;
      const route = await load();
      const theirs = await tabsOf(await route.POST(post({ upsert: [tab(ALICE_TAB, { label: "Alice's trip", autoLabel: false })] })));
      expect(theirs.map((t) => t.key)).toEqual([ALICE_TAB]);
      expect(fs.existsSync(aliceFile())).toBe(true);
      expect(JSON.stringify(theirs)).not.toContain("Owner's plans");

      person = OWNER;
      const owners = await tabsOf(await (await load()).GET(get()));
      expect(owners.map((t) => t.key)).toEqual([PHONE_TAB]);
      expect(JSON.stringify(owners)).not.toContain("Alice's trip");
    });

    it("drops a key in someone else's space before it reaches the user's file", async () => {
      person = ALICE;
      const route = await load();
      const listed = await tabsOf(await route.POST(post({
        upsert: [tab(PHONE_TAB), tab("agent:main:clawbox-utab-0a1b2c3d4e5f-bob"), tab(ALICE_TAB)],
        activity: { key: PHONE_TAB },
      })));
      expect(listed.map((t) => t.key)).toEqual([ALICE_TAB]);
      const file = JSON.parse(fs.readFileSync(aliceFile(), "utf8"));
      expect(file.tabs.map((t: { key: string }) => t.key)).toEqual([ALICE_TAB]);
      expect(file.active).toBeUndefined();
      // …and the owner's list was never touched.
      expect(fs.existsSync(inventoryFile())).toBe(false);
    });

    it("finds a user's own conversations on the box, and only theirs", async () => {
      writeTranscript(ALICE_HERMES_TAB, [{ role: "user", text: "Alice asks about Rome", timestamp: 5_000 }]);
      writeTranscript(HERMES_TAB, [{ role: "user", text: "The owner asks about taxes", timestamp: 6_000 }]);
      writeAgentStore("main", {
        [ALICE_TAB]: { createdAt: 7_000, label: "Alice in OpenClaw" },
        [DESKTOP_TAB]: { createdAt: 8_000, label: "Owner in OpenClaw" },
        "agent:main:clawbox-user-alice": { createdAt: 9_000 },
      });

      person = ALICE;
      const aliceTabs = await tabsOf(await (await load()).GET(get()));
      // Her main conversation on the owner's agent too: she has an agent of her
      // own by now, and can read there what she said before it (TASK-4317).
      expect(aliceTabs.map((t) => t.key).sort()).toEqual([ALICE_HERMES_TAB, ALICE_TAB, "agent:main:clawbox-user-alice"].sort());
      expect(JSON.stringify(aliceTabs)).not.toMatch(/taxes|Owner in OpenClaw/);

      person = OWNER;
      const ownerTabs = await tabsOf(await (await load()).GET(get()));
      expect(ownerTabs.map((t) => t.key).sort()).toEqual([HERMES_TAB, DESKTOP_TAB].sort());
      expect(JSON.stringify(ownerTabs)).not.toMatch(/Rome|Alice in OpenClaw/);
    });

    it("lists no main conversation as a tab for an Admin, or on an organisation box, or the one on a person's own agent (TASK-4317)", async () => {
      const MAIN_ON_OWNERS = "agent:main:clawbox-user-alice";
      const config = (values: object) => fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify(values));
      const alice = { username: "alice", createdAt: "2026-01-01T00:00:00.000Z", sv: "0123456789abcdef" };
      fs.mkdirSync(path.join(root, "data"), { recursive: true });
      writeAgentStore("main", { [MAIN_ON_OWNERS]: { createdAt: 9_000 } });
      writeAgentStore("clawbox-person-alice", { "agent:clawbox-person-alice:clawbox-user-alice": { createdAt: 9_500 } });
      person = ALICE;
      const keys = async () => (await tabsOf(await (await load()).GET(get()))).map((t) => t.key);

      config({ clawbox_users: [alice] });
      expect(await keys()).toEqual([MAIN_ON_OWNERS]);
      // The owner marks them Admin: that conversation is their main one again, and no tab — not even from the kept list.
      config({ clawbox_users: [{ ...alice, admin: true }] });
      expect(await keys()).toEqual([]);
      config({ clawbox_users: [alice], org_mode: true });
      expect(await keys()).toEqual([]);
      config({ clawbox_users: [alice] });
      expect(await keys()).toEqual([MAIN_ON_OWNERS]);
    });
  });
});
