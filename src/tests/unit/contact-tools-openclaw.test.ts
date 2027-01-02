import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeConfigGateway, runFakeOpenclawCli } from "@/tests/helpers/fake-config-gateway";
import { heldTurn, withoutFiles } from "../../../scripts/openclaw-plugins/clawbox-staff-guard/contact-tools.mjs";
import { onContactReply, onContactToolCall } from "../../../scripts/openclaw-plugins/clawbox-staff-guard/index.mjs";

// TASK-4226 on OpenClaw: a contact who is not the owner has no commands and no
// files. ClawBox writes OpenClaw's own setting per sender with its real module,
// to a real openclaw.json through the ported gateway (or the CLI's stand-in),
// and the real guard plugin judges what has no setting yet.

const state = vi.hoisted(() => ({ gateway: null as import("@/tests/helpers/fake-config-gateway").FakeConfigGateway | null, file: "", home: "", spawned: [] as string[][], refused: "" }));
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

vi.mock("@/lib/openclaw-gateway-ws", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/openclaw-gateway-ws")>();
  const up = () => {
    if (!state.gateway) throw new actual.GatewayWsUnavailableError("connect ECONNREFUSED");
    return state.gateway;
  };
  return {
    ...actual,
    gatewayWsCall: async (method: string, params: Record<string, unknown>) => up().call(method, params),
    gatewayWsPatchConfig: async (patch: Record<string, unknown>, options: { baseHash: string; replacePaths?: string[] }) => up().patch(patch, options),
  };
});
vi.mock("@/lib/gateway-start-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/gateway-start-guard")>()), holdWhileGatewayStarts: async () => false,
}));
vi.mock("@/lib/openclaw-core-generation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openclaw-core-generation")>()), installedOpenclawCoreVersion: async () => "2026.12.22",
}));
vi.mock("child_process", () => ({
  execFile: vi.fn(),
  spawn: (_bin: string, argv: string[]) => {
    state.spawned.push(argv);
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { end() {}, write() {}, on() {} }, kill() {} });
    setTimeout(() => {
      if (argv[0] === "pairing") approvedByCore(argv);
      const out = runFakeOpenclawCli(state.file, argv, () => (argv[0] === "config" && state.refused) || null);
      if (out.stderr) child.stderr.emit("data", Buffer.from(out.stderr));
      child.emit("close", out.code);
    }, 1);
    return child;
  },
}));

type Config = { commands?: { ownerAllowFrom?: string[] }; channels?: Record<string, unknown>; tools?: { toolsBySender?: Record<string, { allow?: string[] }> } };
const config = (): Config => JSON.parse(fs.readFileSync(state.file, "utf-8"));
const write = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(path.join(state.home, file)), { recursive: true });
  fs.writeFileSync(path.join(state.home, file), JSON.stringify(value));
};
const read = (file: string) => JSON.parse(fs.readFileSync(path.join(state.home, file), "utf-8"));
const approved = (...ids: string[]) => write("credentials/telegram-default-allowFrom.json", { version: 1, allowFrom: ids });
const asks = (id: string, code: string) => {
  const now = new Date().toISOString();
  write("credentials/telegram-pairing.json", { version: 1, requests: [{ id, code, createdAt: now, lastSeenAt: now, meta: {} }] });
};

/** `pairing approve telegram <code> [--owner]`: the sender joins the list, and is the owner only when asked for and there is none. */
function approvedByCore(argv: string[]): void {
  const { id } = read("credentials/telegram-pairing.json").requests[0];
  const list = "credentials/telegram-default-allowFrom.json";
  approved(...(fs.existsSync(path.join(state.home, list)) ? read(list).allowFrom : []), id);
  const now = config();
  if (argv.includes("--owner") && !now.commands?.ownerAllowFrom?.length) {
    fs.writeFileSync(state.file, JSON.stringify({ ...now, commands: { ...now.commands, ownerAllowFrom: [`telegram:${id}`] } }));
  }
}

const OF_THE_BOX = [
  "exec", "process", "code_execution", "read", "write", "edit", "apply_patch", "pdf", "view_image",
  "browser", "nodes", "sessions_spawn", "sessions_send", "sessions_history", "cron", "gateway", "memory_search", "memory_get", "message",
  "clawbox__code_read_file", "clawbox__coding_agent_run", "notes__search",
];
type Asker = { channel: string; senderId?: string; senderE164?: string; senderIsOwner?: boolean };
let run = 0;
/** May this turn use the tool: the core's own setting for the sender, then the guard plugin. */
function may(tool: string, requester: Asker | undefined, sessionKey: string, params: Record<string, unknown> = {}): boolean {
  const now = config();
  const entries = now.tools?.toolsBySender ?? {};
  const entry = requester && (entries[`channel:${requester.channel}:${requester.senderId}`] ?? entries[`id:${requester.senderId}`] ?? entries[`e164:${requester.senderE164}`] ?? entries["*"]);
  if (entry?.allow && !entry.allow.includes(tool)) return false;
  return onContactToolCall({ toolName: tool, params }, { requester, sessionKey, runId: `run-${run++}` }, () => now) === undefined;
}
const telegram = (id: string) => [{ channel: "telegram", senderId: id }, `agent:main:telegram:direct:${id}`] as const;
const has = (...turn: readonly [Asker | undefined, string]) => OF_THE_BOX.filter((tool) => may(tool, ...turn));

let lib: typeof import("@/lib/openclaw-config");

beforeEach(async () => {
  state.home = fs.mkdtempSync(path.join(os.tmpdir(), "contact-tools-openclaw-"));
  state.file = path.join(state.home, "openclaw.json");
  state.gateway = new FakeConfigGateway(state.file);
  state.spawned = [];
  state.refused = "";
  vi.stubEnv("CLAWBOX_OPENCLAW_HOME", state.home);
  vi.stubEnv("OPENCLAW_HOME", state.home);
  fs.writeFileSync(state.file, JSON.stringify({ channels: { telegram: { enabled: true }, discord: {}, whatsapp: {} } }));
  vi.resetModules();
  lib = await import("@/lib/openclaw-config");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(state.home, { recursive: true, force: true });
});

describe("what a contact's turn may use on OpenClaw", () => {
  it("approves the first contact as the owner, with everything, and the second with no shell or file tools", async () => {
    asks("1001", "AAAA1111");
    await lib.approveTelegramPairing("AAAA1111");
    expect(config().commands?.ownerAllowFrom).toEqual(["telegram:1001"]);
    asks("1002", "AAAA2222");
    await lib.approveTelegramPairing("AAAA2222");

    expect(has(...telegram("1002"))).toEqual([]);
    expect(has(...telegram("1001"))).toEqual(OF_THE_BOX);
    // The desktop chat, also inside that contact's conversation, and a schedule of the box.
    expect(has({ channel: "webchat" }, "agent:main:main")).toEqual(OF_THE_BOX);
    expect(has({ channel: "webchat" }, "agent:main:telegram:direct:1002")).toEqual(OF_THE_BOX);
    expect(has(undefined, "agent:main:cron:nightly")).toEqual(OF_THE_BOX);
    // Never "*": that would hold a turn with no sender too.
    expect(Object.keys(config().tools!.toolsBySender!)).toEqual(["channel:telegram:1002"]);
  });

  it("keeps a contact's chat useful: web search, pictures and speech", async () => {
    write("openclaw.json", { commands: { ownerAllowFrom: ["telegram:1001"] }, channels: { telegram: {} } });
    approved("1001", "1002");
    await lib.limitOpenclawContacts();
    for (const tool of ["web_search", "web_fetch", "image_generate", "tts", "ask_user"]) expect(may(tool, ...telegram("1002")), tool).toBe(true);
  });

  it("does not approve anybody whose limit could not be written", async () => {
    write("openclaw.json", { commands: { ownerAllowFrom: ["telegram:1001"] }, channels: { telegram: {} } });
    approved("1001");
    asks("1002", "AAAA2222");
    state.gateway = null;
    state.refused = "Config invalid";
    await expect(lib.approveTelegramPairing("AAAA2222")).rejects.toMatchObject({ code: "contact_conversation_failed" });
    expect(read("credentials/telegram-default-allowFrom.json").allowFrom).toEqual(["1001"]);
  });

  describe("somebody with no setting yet", () => {
    beforeEach(() => write("openclaw.json", { commands: { ownerAllowFrom: ["telegram:1001"] }, channels: { telegram: {}, discord: {}, whatsapp: {} } }));

    it.each<[string, Asker | undefined, string]>([
      ["in their own chat", ...telegram("1003")],
      ["in a group", { channel: "telegram", senderId: "1003" }, "agent:main:telegram:group:-100"],
      ["in a Discord server", { channel: "discord", senderId: "44" }, "agent:main:discord:channel:9"],
      ["on WhatsApp", { channel: "whatsapp", senderId: "359888000002@s.whatsapp.net" }, "agent:main:whatsapp:direct:+359888000002"],
      ["with a helper's answer coming back to their chat", undefined, "agent:main:telegram:direct:1003"],
      ["in a group where nobody is named", undefined, "agent:main:telegram:group:-100"],
    ])("is held by the guard plugin: %s", (_where, requester, sessionKey) => {
      expect(has(requester, sessionKey)).toEqual([]);
      expect(may("web_search", requester, sessionKey)).toBe(true);
    });

    it("is not let through by the dispatcher, a server's tool with a known name, or a file as a picture's source", () => {
      const turn = telegram("1003");
      expect(may("tool_call", ...turn, { id: "openclaw:core:exec", args: { command: "id" } })).toBe(false);
      expect(may("tool_call", ...turn, { id: "mcp:docs:web_search", args: {} })).toBe(false);
      expect(may("tool_call", ...turn, { id: "openclaw:core:web_search", args: { query: "x" } })).toBe(true);
      expect(may("image_generate", ...turn, { prompt: "x", image: "/home/clawbox/photo.png" })).toBe(false);
      expect(may("image_generate", ...turn, { prompt: "x", images: ["https://example.com/a.png"] })).toBe(true);
    });

    it("stays held in the call the dispatcher makes, which names nobody", () => {
      const ctx = { runId: "r1", sessionKey: "agent:main:main" };
      expect(onContactToolCall({ toolName: "tool_search", params: {} }, { ...ctx, requester: { channel: "telegram", senderId: "1003" } }, config)).toBeUndefined();
      expect(onContactToolCall({ toolName: "exec", params: {} }, ctx, config)).toMatchObject({ block: true });
    });

    it("gets no file of the box in a reply, only what the assistant made", () => {
      const made = path.join(state.home, "media", "outbound", "crab.png");
      const payload = { text: "Here", mediaUrls: ["/home/clawbox/state.db", made, "https://example.com/a.png"], mediaUrl: "/home/clawbox/state.db" };
      expect(withoutFiles(payload, state.home)).toEqual({ text: "Here", mediaUrls: [made, "https://example.com/a.png"] });
      // The core decodes a file address before it opens it.
      const urls = [`file://${made}`, `file://${state.home}/media/outbound/%2e%2e/%2e%2e/openclaw.json`, "file://elsewhere/a.png", "file://%"];
      expect(withoutFiles({ mediaUrls: urls }, state.home)).toEqual({ mediaUrls: urls.slice(0, 1) });
      const event = { channel: "telegram", sessionKey: "agent:main:telegram:direct:1003", payload: { mediaUrl: "/etc/passwd" } };
      expect(onContactReply(event, { channelId: "telegram", senderId: "1003" }, config)).toEqual({ payload: {} });
      expect(onContactReply(event, { channelId: "telegram", senderId: "1001" }, config)).toBeUndefined();
    });
  });

  it("gives a schedule from before the update the rights of whoever made it", () => {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const file = path.join(state.home, "state", "openclaw.sqlite");
    fs.mkdirSync(path.dirname(file));
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE cron_jobs (store_key TEXT, job_id TEXT, job_json TEXT)");
    const jobs: Record<string, unknown> = {
      theirs: { sessionKey: "agent:main:telegram:direct:1003" },
      shared: { sessionKey: "agent:main:main", createdActor: { type: "human", source: "channel", id: "1003" }, delivery: { channel: "telegram", to: "1003" } },
      owners: { sessionKey: "agent:main:telegram:direct:1001", createdActor: { type: "human", source: "channel", id: "1001" } },
      // From an app the owner has taken off the box since.
      left: { sessionKey: "agent:main:discord:direct:44", createdActor: { type: "human", source: "channel", id: "44" } },
      // Made on the desktop, and sent to a contact.
      desktop: { sessionKey: "agent:main:main", delivery: { channel: "telegram", to: "1003" } },
    };
    for (const [id, job] of Object.entries(jobs)) db.prepare("INSERT INTO cron_jobs VALUES ('main', ?, ?)").run(id, JSON.stringify(job));
    db.close();
    const now = { commands: { ownerAllowFrom: ["telegram:1001"] }, channels: { telegram: {} } };
    const held = (job: string) => heldTurn({ sessionKey: `agent:main:cron:${job}:run:1` }, now, state.home) !== null;
    expect(Object.fromEntries([...Object.keys(jobs), "gone"].map((job) => [job, held(job)]))).toEqual({ theirs: true, shared: true, owners: false, left: true, desktop: false, gone: false });
    // With a setting of their own too: the core looks that up by the sender, and a schedule has none.
    const limited = { ...now, tools: { toolsBySender: { "channel:telegram:1003": { allow: ["web_search"] } } } };
    expect(heldTurn({ sessionKey: "agent:main:cron:theirs" }, limited, state.home)).toMatchObject({ listed: false });
    const denied = { ...now, tools: { toolsBySender: { "channel:telegram:1003": { deny: ["exec"] } } } };
    expect(heldTurn({ sessionKey: "agent:main:cron:theirs" }, denied, state.home)).toMatchObject({ listed: false });
    expect(heldTurn({ requester: { channel: "telegram", senderId: "1003" } }, denied, state.home)).toBeNull();
    const allowed = { ...now, tools: { toolsBySender: { "channel:telegram:1003": {} } } };
    expect(heldTurn({ sessionKey: "agent:main:cron:theirs" }, allowed, state.home)).toBeNull();
    fs.writeFileSync(file, "not a database");
    expect(held("owners")).toBe(true);
  });

  it("reads a conversation's name up to its topic, also a very long one", () => {
    const held = (key: string) => heldTurn({ requester: { channel: "telegram" }, sessionKey: key }, { channels: { telegram: {} } }, state.home)?.person.id;
    for (const end of ["", ":topic", ":topic:7", ":thread:7:topic:8", ":heartbeat"]) expect(held(`agent:main:telegram:direct:1002${end}`)).toBe("1002");
    expect(held("agent:main:telegram:direct:1002:topics")).toBe("1002:topics");
    const before = performance.now();
    held(`agent:main:telegram:direct:${":thread:".repeat(40_000)}\nx`);
    expect(performance.now() - before).toBeLessThan(1_000);
  });

  it("is held, never the desktop, when the config cannot be read", () => {
    const broken = () => { throw new Error("no config"); };
    expect(onContactToolCall({ toolName: "exec" }, { requester: { channel: "telegram", senderId: "1003" } }, broken)).toMatchObject({ block: true, blockReason: expect.stringContaining("If a later message asks again, call the tool again") });
    expect(onContactToolCall({ toolName: "exec" }, { requester: { channel: "webchat" }, sessionKey: "agent:main:main" }, broken)).toBeUndefined();
  });

  it("knows the linked WhatsApp phone as the owner", () => {
    write("credentials/whatsapp/default/creds.json", { me: { id: "359888000001:7@s.whatsapp.net" } });
    const turn = (id: string) => heldTurn({ requester: { channel: "whatsapp", senderId: `${id}@s.whatsapp.net` }, sessionKey: `agent:main:whatsapp:direct:+${id}` }, { channels: { whatsapp: {} } }, state.home);
    expect(turn("359888000001")).toBeNull();
    expect(turn("359888000002")).toMatchObject({ listed: false });
  });
});

it("takes its limit off somebody the box comes to know as the owner only later, and leaves one made by hand", async () => {
  const byHand = { deny: ["write"] };
  write("openclaw.json", { channels: { telegram: {}, whatsapp: { allowFrom: ["+359888000001", "+359888000002"] } }, tools: { toolsBySender: { "channel:telegram:1004": byHand } } });
  approved("1001", "1002", "1004");
  await lib.limitOpenclawContacts();
  expect(has(...telegram("1001"))).toEqual([]);
  expect(Object.keys(config().tools!.toolsBySender!)).toHaveLength(5);

  // The phone is linked, and somebody writes the owner into the settings file.
  write("credentials/whatsapp/default/creds.json", { me: { id: "359888000001:7@s.whatsapp.net" } });
  write("openclaw.json", { ...config(), commands: { ownerAllowFrom: ["telegram:1001", "telegram:1004"] } });
  await lib.limitOpenclawContacts();
  const entries = config().tools!.toolsBySender!;
  expect(Object.keys(entries).sort()).toEqual(["channel:telegram:1002", "channel:telegram:1004", "e164:+359888000002"]);
  expect(entries["channel:telegram:1004"]).toEqual(byHand);
  expect(has(...telegram("1001"))).toEqual(OF_THE_BOX);
  expect(has(...telegram("1002"))).toEqual([]);
});

describe.each(["through the running gateway", "through the CLI"])("the owner's yes or no for one contact on OpenClaw, %s", (how) => {
  beforeEach(async () => {
    if (how === "through the CLI") state.gateway = null;
    write("openclaw.json", { commands: { ownerAllowFrom: ["telegram:1001"] }, channels: { telegram: {} } });
    approved("1001", "1002", "1003");
    await lib.limitOpenclawContacts();
  });

  it("gives the tools to that contact alone, and takes them back", async () => {
    expect(await lib.setOpenclawContactTools("telegram", "1002", true)).toBe(true);
    expect(has(...telegram("1002"))).toEqual(OF_THE_BOX);
    expect(has(...telegram("1003"))).toEqual([]);
    expect(await lib.readOpenclawContactTools()).toEqual([
      { channel: "telegram", id: "1001", tools: "owner" }, { channel: "telegram", id: "1002", tools: "on" }, { channel: "telegram", id: "1003", tools: "off" },
    ]);
    // A later check does not take it back.
    await lib.limitOpenclawContacts();
    expect(has(...telegram("1002"))).toEqual(OF_THE_BOX);

    expect(await lib.setOpenclawContactTools("telegram", "1002", false)).toBe(true);
    expect(has(...telegram("1002"))).toEqual([]);
    expect(has(...telegram("1001"))).toEqual(OF_THE_BOX);
    if (how === "through the running gateway") expect(state.spawned).toEqual([]);
  });

  it("keeps apart two people with the same digits in two apps", async () => {
    const digits = "1234567890";
    write("openclaw.json", { commands: { ownerAllowFrom: ["telegram:1001"] }, channels: { telegram: {}, discord: { allowFrom: ["7777"] }, whatsapp: { allowFrom: [`+${digits}`] } } });
    approved("1001", digits, "7777");
    const both = () => [
      has({ channel: "whatsapp", senderId: `+${digits}`, senderE164: `+${digits}` }, `agent:main:whatsapp:direct:+${digits}`), has(...telegram(digits)),
    ].map((tools) => tools.length);
    const all = OF_THE_BOX.length;
    // Allowed on WhatsApp is no entry for the other one, before and after ClawBox writes one.
    write("openclaw.json", { ...config(), tools: { toolsBySender: { [`e164:+${digits}`]: {} } } });
    expect(both()).toEqual([all, 0]);
    await lib.limitOpenclawContacts();
    expect(Object.keys(config().tools!.toolsBySender!)).toContain(`channel:telegram:${digits}`);
    expect(both()).toEqual([all, 0]);
    await lib.setOpenclawContactTools("telegram", digits, true);
    expect(both()).toEqual([all, all]);
    await lib.setOpenclawContactTools("telegram", digits, false);
    expect(both()).toEqual([all, 0]);
    await lib.setOpenclawContactTools("whatsapp", digits, false);
    expect(both()).toEqual([0, 0]);

    // `id:` by hand names a person in every app: one of them changes, the other keeps what they had.
    const discord = [{ channel: "discord", senderId: "7777" }, "agent:main:discord:direct:7777"] as const;
    write("openclaw.json", { ...config(), tools: { toolsBySender: { "id:7777": {} } } });
    expect([has(...telegram("7777")), has(...discord)]).toEqual([OF_THE_BOX, OF_THE_BOX]);
    await lib.setOpenclawContactTools("telegram", "7777", false);
    expect([has(...telegram("7777")), has(...discord)]).toEqual([[], OF_THE_BOX]);
    // Nor does a member of a server lose it, whom no list names.
    write("openclaw.json", { ...config(), tools: { toolsBySender: { [`id:${digits}`]: {} } } });
    await lib.setOpenclawContactTools("telegram", digits, false);
    expect([has(...telegram(digits)), has({ channel: "discord", senderId: digits }, "agent:main:discord:channel:5")]).toEqual([[], OF_THE_BOX]);
  });

  it("finds the people a group, its topic and a second account name", async () => {
    write("openclaw.json", { ...config(), channels: { telegram: {
      groups: { "-1001": { allowFrom: ["5001"], topics: { "7": { allowFrom: [5002] } } } },
      accounts: { second: { groups: { "-1002": { allowFrom: ["telegram:5003", "*"] } } } },
    } } });
    for (const id of ["5001", "5002", "5003"]) expect(await lib.setOpenclawContactTools("telegram", id, true), id).toBe(true);
  });

  it("changes nothing for the owner or a stranger", async () => {
    const before = config();
    expect(await lib.setOpenclawContactTools("telegram", "1001", false)).toBe(false);
    expect(await lib.setOpenclawContactTools("telegram", "9999", true)).toBe(false);
    expect(config()).toEqual(before);
  });
});

describe("who becomes the owner of an OpenClaw box with none on record", () => {
  const approve = async () => {
    approved();
    asks("1002", "AAAA2222");
    await lib.approveTelegramPairing("AAAA2222");
  };

  it.each<[string, Record<string, unknown>]>([
    ["named in Telegram's own list", { telegram: { allowFrom: ["tg:1001"] } }],
    ["named on another account", { telegram: {}, discord: { accounts: { second: { allowFrom: ["111111111111111111"] } } } }],
    ["named in a group's list", { telegram: { groupAllowFrom: ["1001"] } }],
    ["named on Discord", { telegram: {}, discord: { allowFrom: ["111111111111111111"] } }],
    ["named in a Discord server", { telegram: {}, discord: { guilds: { "9": { users: ["111111111111111111"] } } } }],
    ["anybody in a Discord server", { telegram: {}, discord: { guilds: { "9": { requireMention: false } } } }],
    ["anybody on WhatsApp", { telegram: {}, whatsapp: { dmPolicy: "open", allowFrom: ["*"] } }],
    ["anybody in an open group", { telegram: { groupPolicy: "open", groupAllowFrom: ["*"], groups: { "-1001": {} } } }],
    ["anybody in any group, by the default for all apps", { defaults: { groupPolicy: "open" }, telegram: {} }],
    ["anybody in a group, by the group's list", { telegram: { groupAllowFrom: ["*"] } }],
    ["an access group of the same name", { telegram: { groupAllowFrom: ["accessGroup:1002"] } }],
    ["anybody in a second bot's groups", { telegram: { accounts: { default: {}, second: { groupPolicy: "open" } } } }],
    ["anybody in one group", { telegram: { groups: { "-1001": { groupPolicy: "open" } } } }],
    ["named in one group", { telegram: { groups: { "-1001": { allowFrom: ["1002", 1001] } } } }],
    ["anybody in a topic", { telegram: { groups: { "-1001": { topics: { "7": { groupPolicy: "open" } } } } } }],
    ["named in a topic", { telegram: { groups: { "-1001": { topics: { "7": { allowFrom: ["1001"] } } } } } }],
    ["named for a private chat", { telegram: { direct: { "1001": { allowFrom: ["1001"] } } } }],
    ["somebody in an app ClawBox does not connect", { telegram: {}, slack: { enabled: true } }],
  ])("is not the first one approved while somebody else may be: %s", async (_, channels) => {
    write("openclaw.json", { channels });
    await approve();
    expect(state.spawned.find((argv) => argv[0] === "pairing")).not.toContain("--owner");
    expect(config().commands?.ownerAllowFrom).toBeUndefined();
    expect(has(...telegram("1002"))).toEqual([]);
  });

  it.each([["linked", JSON.stringify({ me: { id: "359888000001:7@s.whatsapp.net" } })], ["in a file that cannot be read", "{"]])("nor while WhatsApp has a phone: %s", async (_, creds) => {
    write("credentials/whatsapp/default/creds.json", {});
    fs.writeFileSync(path.join(state.home, "credentials/whatsapp/default/creds.json"), creds);
    await approve();
    expect(has(...telegram("1002"))).toEqual([]);
  });

  it("is the first one approved when the lists name nobody but them", async () => {
    // A group that is only named lets nobody in.
    const groups = { "-1001": { requireMention: true, allowFrom: [1002], topics: { "7": {} } }, "-1002": {} };
    write("openclaw.json", { channels: { defaults: { groupPolicy: "allowlist" }, telegram: { allowFrom: ["tg:1002"], groupPolicy: "allowlist", groups }, discord: {}, whatsapp: {}, slack: { enabled: false } } });
    write("credentials/whatsapp/default/creds.json", {});
    await approve();
    expect(config().commands?.ownerAllowFrom).toEqual(["telegram:1002"]);
    expect(has(...telegram("1002"))).toEqual(OF_THE_BOX);
  });
});

describe("an update of an OpenClaw box with approved contacts", () => {
  it("limits everybody but the owner, in every chat app, and leaves what the owner set by hand", async () => {
    const byHand = { "channel:telegram:1003": { deny: ["exec"] }, "id:1004": { allow: ["read"] }, "username:ivan": { allow: ["exec"] } };
    write("openclaw.json", {
      commands: { ownerAllowFrom: ["telegram:1001"] },
      session: { dmScope: "main" },
      channels: {
        telegram: { allowFrom: ["tg:1005"] },
        discord: { allowFrom: ["111111111111111111"], guilds: { "9": { users: ["222222222222222222"] } } },
        whatsapp: { allowFrom: ["+359888000002", "*"] },
      },
      tools: { web: { search: { enabled: true } }, toolsBySender: byHand },
    });
    approved("1001", "1002", "1003", "1004");
    const before = config();
    await lib.limitOpenclawContacts();

    const after = config();
    const written = after.tools!.toolsBySender!;
    expect(written).toMatchObject(byHand);
    expect(Object.keys(written).filter((key) => !(key in byHand)).sort()).toEqual([
      "channel:discord:111111111111111111", "channel:discord:222222222222222222", "channel:telegram:1002", "channel:telegram:1005", "e164:+359888000002",
    ]);
    // Nothing else of the file changed.
    expect({ ...after, tools: { ...after.tools, toolsBySender: byHand } }).toEqual(before);
    for (const id of ["1002", "1005"]) expect(has(...telegram(id))).toEqual([]);
    expect(has(...telegram("1001"))).toEqual(OF_THE_BOX);
    expect((await lib.readOpenclawContactTools()).filter((one) => one.tools === "custom").map((one) => one.id)).toEqual(["1003", "1004"]);
    expect(await lib.setOpenclawContactTools("telegram", "1003", true)).toBe(false);

    // And only once: the next check writes nothing.
    const patches = state.gateway!.calls.filter((one) => one.method === "config.patch").length;
    await lib.limitOpenclawContacts();
    expect(state.gateway!.calls.filter((one) => one.method === "config.patch")).toHaveLength(patches);
  });

  it("holds everybody in the chat apps when the box has no owner on record, and the desktop never", async () => {
    write("openclaw.json", { channels: { telegram: {} } });
    approved("1001", "1002");
    await lib.limitOpenclawContacts();
    expect(has(...telegram("1001"))).toEqual([]);
    expect(has(...telegram("1002"))).toEqual([]);
    expect(has({ channel: "webchat" }, "agent:main:main")).toEqual(OF_THE_BOX);
    // The owner allows themselves, from the desktop.
    await lib.setOpenclawContactTools("telegram", "1001", true);
    expect(has(...telegram("1001"))).toEqual(OF_THE_BOX);
  });
});
