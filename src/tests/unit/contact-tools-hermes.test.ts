import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveEnv } from "@/tests/helpers/env";

// TASK-4226 on Hermes: a contact who is not the owner has no commands and no
// files. The record ClawBox keeps is written by the real module, and the plugin
// is driven by its hooks as Hermes drives it, installed the way
// scripts/register-mcp.sh installs it. Stand-ins: Hermes' own modules.

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const gateway = vi.hoisted(() => ({ restartHermesGatewayIfRunning: vi.fn<() => Promise<boolean | null>>() }));
vi.mock("@/lib/clawbox-mcp-registration", () => gateway);
const SERVICE = "✓ User gateway service is running\n";
const cli = vi.hoisted(() => ({ runHermesCli: vi.fn<(args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>>() }));
vi.mock("@/lib/hermes-cli", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/hermes-cli")>()), ...cli }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: async () => "hermes" }));
vi.mock("@/lib/owner-telegram", () => ({ readApprovedTelegramNames: async () => ({}) }));

const REPO = path.resolve(__dirname, "../../..");
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

const STUBS: Record<string, string> = {
  "hermes_constants.py": "import os\ndef get_hermes_home():\n    return os.environ['HERMES_HOME']\n",
  "gateway/__init__.py": "",
  "gateway/session_context.py": `
from contextvars import ContextVar
values = {}
NON_MESSAGING_SESSION_SURFACES = frozenset({"", "cli", "desktop", "gateway", "local", "tui"})
def get_session_env(name, default=""):
    return values.get(name, default)
`,
  "gateway/session_cron.py": "execution = None\ndef current_execution():\n    return execution\n",
  "gateway/platforms/__init__.py": "",
  "gateway/platforms/base.py": `
import os, re
MEDIA_DELIVERY_SAFE_ROOTS = (os.path.join(os.environ["HERMES_HOME"], "cache", "images"),)
class BasePlatformAdapter:
    @staticmethod
    def extract_media(text):
        return [(p, False) for p in re.findall(r"MEDIA:([/~]\\S+)", text)], text
    @staticmethod
    def extract_local_files(text):
        return re.findall(r"(?<!\\S)(/\\S+\\.(?:png|pdf))", text), text
    @staticmethod
    def extract_images(text):
        return [(u, a) for a, u in re.findall(r"!\\[(.*?)\\]\\((https?://.*?)\\)", text)], text
`,
  "agent/__init__.py": "",
  "agent/context_references.py": "def inert_references(text, within=None):\n    return text.replace('@file:', '\\uff20file:')\n",
};

const PROGRAM = `
import json, sys
from types import SimpleNamespace as Bag
sys.path[:0] = [sys.argv[1], sys.argv[2]]
a = json.loads(sys.stdin.read())
import clawbox_staff_guard as guard
import clawbox_email_directives as email
from gateway import session_context, session_cron
session_context.values.update(a.get("session") or {})
if a.get("job"):
    session_cron.execution = (None, "s", a["job"], "e1")
out = []
for one in a["ask"]:
    if "tool" in one:
        said = guard.pre_tool_call(tool_name=one["tool"], args=one.get("args", {}), session_id="s", task_id="t")
    elif "reply" in one:
        said = (email if one.get("email") else guard).transform_llm_output(response_text=one["reply"], session_id="s", platform="telegram")
    else:
        said = guard.pre_gateway_dispatch(event=Bag(text=one["message"], source=Bag(platform=Bag(value=one["platform"]), user_id=one["from"])))
    out.append(said)
print(json.dumps(out))
`;

let root: string;
let hermes: string;
/** The plugins the gateway runs: the installed ones, but where a test has it start before the update. */
let loaded: string;
let restoreEnv: () => void;
let contacts: typeof import("@/lib/hermes-contact-tools");

const record = () => path.join(root, "data", "hermes-contacts.json");
const write = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};
/** Who was approved by pairing, and when, as Hermes stores it. */
const approve = (platform: string, people: Record<string, number>) => write(
  path.join(hermes, "platforms", "pairing", `${platform}-approved.json`),
  Object.fromEntries(Object.entries(people).map(([id, at]) => [id, { user_name: `Person ${id}`, approved_at: at }])),
);
const plugin = (input: Record<string, unknown>) => JSON.parse(execFileSync("python3", ["-I", "-c", PROGRAM, loaded, path.join(root, "stubs")], {
  input: JSON.stringify(input),
  encoding: "utf-8",
  stdio: ["pipe", "pipe", "pipe"],
  env: { PATH: process.env.PATH ?? "", PYTHONDONTWRITEBYTECODE: "1", HERMES_HOME: hermes, HOME: root } as unknown as NodeJS.ProcessEnv,
})) as Array<null | { action: string; message?: string; text?: string } | string>;

const from = (id: string, platform = "telegram") => ({ HERMES_SESSION_PLATFORM: platform, HERMES_SESSION_ACTOR_ID: id, HERMES_SESSION_USER_ID: id, HERMES_SESSION_CHAT_TYPE: "dm" });

/** The tools of the box a contact's turn must not have. Past chats are not here: nobody on a chat app has them once there are two contacts (TASK-4152). */
const OF_THE_BOX = [
  "terminal", "process", "execute_code", "read_file", "write_file", "patch", "search_files",
  "delegate_task", "cronjob", "send_message", "browser_navigate", "computer_use", "skill_view",
  "mcp_clawbox_code_read_file", "mcp_clawbox_coding_agent_run", "mcp_notes_read",
];
/** Which of them a turn may use. */
const has = (session: Record<string, string>, more: Record<string, unknown> = {}) => {
  const said = plugin({ session, ...more, ask: OF_THE_BOX.map((tool) => ({ tool })) });
  return OF_THE_BOX.filter((_, i) => said[i] === null);
};

beforeEach(async () => {
  restoreEnv = saveEnv("CLAWBOX_ROOT", "HERMES_HOME");
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "contact-tools-hermes-")));
  hermes = path.join(root, ".hermes");
  for (const [file, text] of Object.entries(STUBS)) write(path.join(root, "stubs", file), text);
  for (const name of ["clawbox_staff_guard", "clawbox_email_directives"]) {
    fs.cpSync(path.join(REPO, "scripts", "hermes-plugins", name), path.join(hermes, "plugins", name), { recursive: true });
  }
  for (const table of ["contact-tools.json", "org-staff-policy.json"]) fs.copyFileSync(path.join(REPO, "config", table), path.join(hermes, "plugins", "clawbox_staff_guard", table));
  write(path.join(hermes, "plugins", "clawbox_staff_guard", "clawbox-paths.json"), { contacts: record() });
  write(path.join(hermes, "config.yaml"), "plugins:\n  enabled: [clawbox_staff_guard]\n");
  loaded = path.join(hermes, "plugins");
  process.env.CLAWBOX_ROOT = root;
  process.env.HERMES_HOME = hermes;
  gateway.restartHermesGatewayIfRunning.mockReset().mockResolvedValue(true);
  cli.runHermesCli.mockReset().mockResolvedValue({ code: 0, stdout: SERVICE, stderr: "" });
  vi.resetModules();
  contacts = await import("@/lib/hermes-contact-tools");
});

afterEach(() => {
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
});

(hasPython3 ? describe : describe.skip)("what a contact's turn may use on Hermes", () => {
  beforeEach(async () => {
    approve("telegram", { "1001": 100, "1002": 200, "1003": 300 });
    await contacts.recordHermesOwner();
  });

  it("gives a contact no shell, file, helper, automation or MCP tool, and the owner all of them", () => {
    expect(has(from("1002"))).toEqual([]);
    expect(has(from("1001"))).toEqual(OF_THE_BOX);
    // The desktop chat and the command line are not a chat app, whoever is on record.
    expect(has({ HERMES_SESSION_PLATFORM: "tui" })).toEqual(OF_THE_BOX);
    expect(has({})).toEqual(OF_THE_BOX);
  });

  it("keeps a contact's chat useful: web search, pictures and speech", () => {
    const ask = [{ tool: "web_search", args: { query: "x" } }, { tool: "web_extract" }, { tool: "image_generate", args: { prompt: "a crab" } }, { tool: "text_to_speech" }, { tool: "clarify" }];
    expect(plugin({ session: from("1002"), ask })).toEqual(ask.map(() => null));
  });

  it("refuses the ways around: the dispatcher, a file as a picture's source, a place to write to", () => {
    const refused = { action: "block", message: expect.stringMatching(/is a contact of this ClawBox.*If a later message asks again, call the tool again/) };
    const said = plugin({ session: from("1002"), ask: [
      { tool: "tool_call", args: { name: "terminal", arguments: { command: "ls" } } },
      { tool: "tool_call", args: { calls: [{ name: "web_search", arguments: {} }, { name: "read_file", arguments: {} }] } },
      { tool: "tool_call", args: { calls: '[{"name": "terminal"' } },
      { tool: "image_generate", args: { prompt: "x", image_url: "/home/clawbox/photo.png" } },
      { tool: "text_to_speech", args: { text: "x", output_path: "/home/clawbox/.bashrc" } },
      { tool: "tool_call", args: { name: "web_search", arguments: { query: "x" } } },
    ] });
    expect(said.slice(0, 5)).toEqual(Array(5).fill(refused));
    expect(said[5]).toBeNull();
  });

  it("holds a contact in a group, a turn two people wrote, and a person on any other chat app", () => {
    expect(has({ ...from("1002"), HERMES_SESSION_CHAT_TYPE: "group" })).toEqual([]);
    // Two people's messages in one turn: Hermes names nobody.
    expect(has({ ...from("1001"), HERMES_SESSION_ACTOR_ID: "", HERMES_SESSION_CHAT_TYPE: "group" })).toEqual([]);
    expect(has(from("1001", "discord"))).toEqual([]);
    expect(has(from("1001", "signal"))).toEqual([]);
  });

  it("gives an automation the rights of whoever made it", () => {
    const job = (id: string, origin: unknown) => ({ id, origin });
    write(path.join(hermes, "cron", "jobs.json"), { jobs: [
      job("theirs", { platform: "telegram", chat_id: "1002" }), job("owners", { platform: "telegram", chat_id: "1001" }), job("desktop", null),
      // Hermes' own API and the desktop chat name themselves.
      job("api", { platform: "api_server", chat_id: "api" }), job("chat", { platform: "clawbox-chat", chat_id: "1" }),
    ] });
    expect(has({}, { job: "theirs" })).toEqual([]);
    expect(has({}, { job: "owners" })).toEqual(OF_THE_BOX);
    for (const own of ["desktop", "api", "chat"]) expect(has({}, { job: own })).toEqual(OF_THE_BOX);
    expect(has({}, { job: "gone" })).toEqual([]);
  });

  it("takes the box's files out of a contact's reply, also out of one with an EMAIL: line", () => {
    const picture = path.join(hermes, "cache", "images", "crab.png");
    const reply = `Here: MEDIA:/home/clawbox/secret.pdf and /etc/shadow.png and MEDIA:${picture}`;
    const [mine, theirs, mail] = [
      plugin({ session: from("1001"), ask: [{ reply }] })[0],
      plugin({ session: from("1002"), ask: [{ reply }] })[0],
      plugin({ session: from("1002"), ask: [{ reply: `EMAIL:4471\n${reply}`, email: true }] })[0],
    ];
    expect(mine).toBeNull();
    for (const text of [theirs, mail]) {
      expect(text).not.toMatch(/secret\.pdf|shadow/);
      expect(text).toContain(picture);
    }
  });

  it("carries out no command and no file reference of a contact's message, and all of the owner's", () => {
    const ask = ["/background list my files", "/start", "read @file:/etc/passwd", "hello"].flatMap((message) =>
      ["1002", "1001"].map((person) => ({ message, platform: "telegram", from: person })));
    const said = plugin({ ask });
    expect(said[0]).toMatchObject({ action: "rewrite", text: expect.stringMatching(/^I sent the command "background"/) });
    expect(said[4]).toEqual({ action: "rewrite", text: "read \uff20file:/etc/passwd" });
    expect(said.filter((_, i) => i !== 0 && i !== 4)).toEqual(Array(6).fill(null));
  });
});

(hasPython3 ? describe : describe.skip)("the owner's yes or no for one contact on Hermes", () => {
  it("gives the tools to that contact alone, and takes them back", async () => {
    approve("telegram", { "1001": 100, "1002": 200, "1003": 300 });
    expect(await contacts.setHermesContactTools("telegram", "1002", true)).toBe(true);
    expect(has(from("1002"))).toEqual(OF_THE_BOX);
    expect(has(from("1003"))).toEqual([]);
    // The same number on another app is somebody else.
    expect(has(from("1002", "discord"))).toEqual([]);
    expect(await contacts.readHermesContactTools()).toMatchObject([{ id: "1001", tools: "owner" }, { id: "1002", tools: "on" }, { id: "1003", tools: "off" }]);

    expect(await contacts.setHermesContactTools("telegram", "1002", false)).toBe(true);
    expect(has(from("1002"))).toEqual([]);
    expect(has(from("1001"))).toEqual(OF_THE_BOX);
  });

  // A Discord id is longer than a number holds in JavaScript: one digit off is somebody else.
  const [MINE, THEIRS] = ["440000000000000001", "440000000000000000"];
  const counts = () => [from("1002"), from(MINE, "discord"), from(THEIRS, "discord")].map((turn) => has(turn).length);
  const all = OF_THE_BOX.length;

  it.each(["", " "])("keeps an owner and a grant by hand whose ids are numbers, through a check and a switch", async (space) => {
    approve("telegram", { "1002": 200 });
    approve("discord", { [MINE]: 100, [THEIRS]: 300 });
    const unread = { note: "by hand" };
    write(record(), `{"owner": {"channel": "discord", "id":${space}${MINE}${space}}, "allowed": []}`);
    const before = fs.readFileSync(record(), "utf-8");
    await contacts.recordHermesOwner();
    await contacts.reloadHermesContactGuard(0);
    expect(fs.readFileSync(record(), "utf-8")).toBe(before);
    expect(counts()).toEqual([0, all, 0]);
    await contacts.setHermesContactTools("telegram", "1002", true);
    expect(counts()).toEqual([all, all, 0]);

    write(record(), `{"allowed": [{"channel": "discord", "id":${space}${MINE}${space}}, ${JSON.stringify(unread)}], "note": 1}`);
    await contacts.recordHermesOwner();
    expect(JSON.parse(fs.readFileSync(record(), "utf-8"))).toEqual({ owner: { channel: "discord", id: MINE }, allowed: [{ channel: "discord", id: MINE }, unread], note: 1 });
    approve("discord", { [MINE]: 150, [THEIRS]: 300 });
    write(record(), `{"owner": {"channel": "telegram", "id": "1001"}, "allowed": [{"id": ${MINE}, "channel": "discord"}, ${JSON.stringify(unread)}]}`);
    await contacts.setHermesContactTools("telegram", "1002", true);
    expect(counts()).toEqual([all, all, 0]);
    await contacts.setHermesContactTools("telegram", "1002", false);
    expect(counts()).toEqual([0, all, 0]);
    expect(JSON.parse(fs.readFileSync(record(), "utf-8")).allowed).toEqual([{ id: MINE, channel: "discord" }, unread]);
    await contacts.setHermesContactTools("discord", MINE, false);
    expect(counts()).toEqual([0, 0, 0]);
  });

  it("takes back what was allowed by hand, however the person is written", async () => {
    write(path.join(hermes, ".env"), "WHATSAPP_ALLOWED_USERS=359888000002\n");
    write(path.join(hermes, "platforms", "whatsapp", "session", "lid-mapping-77001_reverse.json"), JSON.stringify("359888000002"));
    for (const id of ["+359888000002", "359888000002@s.whatsapp.net", "77001@lid"]) {
      write(record(), { allowed: [{ channel: "whatsapp", id }] });
      const turn = () => has(from("359888000002@s.whatsapp.net", "whatsapp")).length;
      expect([id, turn(), (await contacts.readHermesContactTools())[0].tools]).toEqual([id, all, "on"]);
      await contacts.setHermesContactTools("whatsapp", "359888000002", false);
      expect([id, turn(), (await contacts.readHermesContactTools())[0].tools]).toEqual([id, 0, "off"]);
    }
  });

  it("changes nothing for the owner or a stranger", async () => {
    approve("telegram", { "1001": 100, "1002": 200 });
    expect(await contacts.setHermesContactTools("telegram", "1001", false)).toBe(false);
    expect(await contacts.setHermesContactTools("telegram", "9999", true)).toBe(false);
    expect(has(from("1001"))).toEqual(OF_THE_BOX);
  });

  it("knows one person on WhatsApp by number and by LID, and the linked phone as the owner", async () => {
    write(path.join(hermes, ".env"), "WHATSAPP_ALLOWED_USERS=359888000001,359888000002\nDISCORD_ALLOWED_USERS=440000000000000001\n");
    write(path.join(hermes, "platforms", "whatsapp", "session", "creds.json"), { me: { id: "359888000001:7@s.whatsapp.net" } });
    write(path.join(hermes, "platforms", "whatsapp", "session", "lid-mapping-77001_reverse.json"), JSON.stringify("359888000002"));
    expect(await contacts.readHermesContactTools()).toMatchObject([
      { channel: "discord", tools: "off" }, { channel: "whatsapp", id: "359888000001", tools: "owner" }, { channel: "whatsapp", id: "359888000002", tools: "off" },
    ]);
    expect(has(from("359888000001@s.whatsapp.net", "whatsapp"))).toEqual(OF_THE_BOX);
    expect(has(from("359888000002@s.whatsapp.net", "whatsapp"))).toEqual([]);
    await contacts.setHermesContactTools("whatsapp", "359888000002", true);
    expect(has(from("77001@lid", "whatsapp"))).toEqual(OF_THE_BOX);
  });
});

(hasPython3 ? describe : describe.skip)("an update of a Hermes box with approved contacts", () => {
  it("holds everybody in a chat app until the owner is on record, then everybody but the first approved", async () => {
    approve("telegram", { "1002": 200, "1001": 100 });
    approve("discord", { "44": 300 });
    expect(has(from("1001"))).toEqual([]);
    expect(has({ HERMES_SESSION_PLATFORM: "tui" })).toEqual(OF_THE_BOX);

    await contacts.recordHermesOwner();
    expect(JSON.parse(fs.readFileSync(record(), "utf-8"))).toEqual({ owner: { channel: "telegram", id: "1001" }, allowed: [] });
    expect(fs.statSync(record()).mode & 0o777).toBe(0o600);
    expect(has(from("1001"))).toEqual(OF_THE_BOX);
    expect(has(from("1002"))).toEqual([]);
    expect(has(from("44", "discord"))).toEqual([]);

    // The owner taken off the list makes nobody else the owner.
    approve("telegram", { "1002": 200 });
    await contacts.recordHermesOwner();
    expect(has(from("1002"))).toEqual([]);
  });

  it("names no owner when the first two were approved at one moment, or the time is missing", async () => {
    approve("telegram", { "1001": 100, "1002": 100 });
    await contacts.recordHermesOwner();
    expect(fs.existsSync(record())).toBe(false);
    write(path.join(hermes, "platforms", "pairing", "telegram-approved.json"), { "1001": {}, "1002": { approved_at: 100 } });
    await contacts.recordHermesOwner();
    expect(fs.existsSync(record())).toBe(false);
  });

  it.each([
    ["on Discord's list", () => write(path.join(hermes, ".env"), "DISCORD_ALLOWED_USERS=440000000000000001\n")],
    ["on WhatsApp's list", () => write(path.join(hermes, ".env"), "WHATSAPP_ALLOWED_USERS=359888000001\n")],
    ["on Telegram's list", () => write(path.join(hermes, ".env"), "TELEGRAM_ALLOWED_USERS=1002, 1001\n")],
    ["on Discord's list by name", () => write(path.join(hermes, ".env"), "DISCORD_ALLOWED_USERS=ivan\n")],
    ["on the list for every app", () => write(path.join(hermes, ".env"), "GATEWAY_ALLOWED_USERS=1001\n")],
    ["anybody in a Discord channel", () => write(path.join(hermes, ".env"), "DISCORD_ALLOWED_CHANNELS=9\n")],
    ["anybody on WhatsApp", () => write(path.join(hermes, ".env"), "WHATSAPP_ALLOW_ALL_USERS=true\n")],
    ["let in by config.yaml", () => write(path.join(hermes, "config.yaml"), "telegram:\n  allow_from: [1001]\n")],
    ["approved with no time in another app", () => write(path.join(hermes, "pairing", "slack-approved.json"), { U1: {} })],
    ["the phone WhatsApp is linked to", () => write(path.join(hermes, "platforms", "whatsapp", "session", "creds.json"), { me: { id: "359888000001:7@s.whatsapp.net" } })],
  ])("does not take a friend for the owner when somebody else may be: %s", async (_, letIn) => {
    approve("telegram", { "1002": 100 });
    letIn();
    await contacts.recordHermesOwner();
    expect(fs.existsSync(record())).toBe(false);
    expect(has(from("1002"))).toEqual([]);
    // The list naming only who was approved leaves no doubt.
    for (const gone of ["platforms/whatsapp", "pairing", "config.yaml"]) fs.rmSync(path.join(hermes, gone), { recursive: true, force: true });
    write(path.join(hermes, ".env"), "TELEGRAM_ALLOWED_USERS=1002\nGATEWAY_ALLOWED_USERS=1002\nWHATSAPP_ALLOW_ALL_USERS=false\n");
    write(path.join(hermes, "config.yaml"), "telegram:\n  allow_from: []\n");
    await contacts.recordHermesOwner();
    expect(has(from("1002"))).toEqual(OF_THE_BOX);
  });

  it("counts an approval in a profile of Hermes, and the earlier of two for one person", async () => {
    approve("telegram", { "1002": 100, "1001": 200 });
    write(path.join(hermes, "profiles", "work", "pairing", "telegram-approved.json"), { "1001": { approved_at: 50 } });
    await contacts.recordHermesOwner();
    expect(JSON.parse(fs.readFileSync(record(), "utf-8")).owner).toEqual({ channel: "telegram", id: "1001" });
  });

  it("looks in every home also when its own is a profile", async () => {
    approve("telegram", { "1001": 100 });
    const work = path.join(hermes, "profiles", "work");
    write(path.join(work, "pairing", "telegram-approved.json"), { "1002": { approved_at: 200 } });
    process.env.HERMES_HOME = work;
    await contacts.recordHermesOwner();
    expect(JSON.parse(fs.readFileSync(record(), "utf-8")).owner).toEqual({ channel: "telegram", id: "1001" });
  });

  it.each([
    ["an earlier approval", "platforms/pairing/discord-approved.json", JSON.stringify({ "44": { approved_at: 50 } }), "discord:44"],
    ["a list in .env", ".env", "TELEGRAM_ALLOWED_USERS=1002\n", "telegram:1002"],
    ["WhatsApp's link", "platforms/whatsapp/session/creds.json", "{}", "telegram:1002"],
  ])("names nobody while %s cannot be read, and the right one at the next check", async (_, name, text, owner) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    approve("telegram", { "1002": 100 });
    write(record(), { allowed: [{ channel: "telegram", id: "1003" }] });
    const before = fs.readFileSync(record(), "utf-8");
    // There, and no file to read: a directory answers every read with an error.
    fs.mkdirSync(path.join(hermes, name), { recursive: true });
    await contacts.recordHermesOwner();
    await contacts.recordHermesOwner();
    expect(errors).toHaveBeenCalledTimes(1);
    errors.mockRestore();
    expect(fs.readFileSync(record(), "utf-8")).toBe(before);
    expect(has(from("1002"))).toEqual([]);

    fs.rmdirSync(path.join(hermes, name));
    write(path.join(hermes, name), text);
    await contacts.recordHermesOwner();
    const [channel, id] = owner.split(":");
    expect(JSON.parse(fs.readFileSync(record(), "utf-8"))).toEqual({ owner: { channel, id }, allowed: [{ channel: "telegram", id: "1003" }] });
    expect(has(from(id, channel))).toEqual(OF_THE_BOX);
    expect(has(from("1002"))).toEqual(owner === "telegram:1002" ? OF_THE_BOX : []);
  });

  it.each([
    ["an id written as a number", JSON.stringify({ owner: { channel: "telegram", id: 1003 }, allowed: [] }), true],
    ["a slip in the JSON", '{"owner": {"channel": "telegram", "id": "1003"}, "allowed": [],}', false],
    ["an owner with no app", JSON.stringify({ owner: { id: "1003" }, allowed: [] }), false],
  ])("writes nothing over a record with %s", async (_, text, known) => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    approve("telegram", { "1001": 100, "1003": 300 });
    write(record(), text);
    await contacts.recordHermesOwner();
    await contacts.reloadHermesContactGuard(0);
    warnings.mockRestore();
    const after = JSON.parse(fs.readFileSync(record(), "utf-8").replace(",}", "}")) as { owner: { id: unknown } };
    expect(String(after.owner.id)).toBe("1003");
    expect(has(from("1003"))).toEqual(known ? OF_THE_BOX : []);
    expect(has(from("1001"))).toEqual([]);
  });

  it("leaves what the owner wrote into the record by hand", async () => {
    approve("telegram", { "1001": 100, "1002": 200, "1003": 300 });
    write(record(), { owner: { channel: "telegram", id: "1003" }, allowed: [{ channel: "telegram", id: "1002" }, { channel: "signal", id: "+359888000009" }] });
    const before = fs.readFileSync(record(), "utf-8");
    await contacts.recordHermesOwner();
    expect(fs.readFileSync(record(), "utf-8")).toBe(before);
    expect(has(from("1003"))).toEqual(OF_THE_BOX);
    expect(has(from("+359888000009", "signal"))).toEqual(OF_THE_BOX);
    expect(has(from("1001"))).toEqual([]);
  });

  it("starts no messaging gateway where none runs", async () => {
    gateway.restartHermesGatewayIfRunning.mockResolvedValue(null);
    cli.runHermesCli.mockResolvedValue({ code: 1, stdout: "✗ Gateway is not running\n", stderr: "" });
    expect(await contacts.reloadHermesContactGuard(0)).toBe(true);
    expect(cli.runHermesCli.mock.calls.map(([args]) => args.join(" "))).toEqual(["gateway status"]);
  });

  it("restarts a running messaging gateway once for the new guard, and tries a failed restart again later", async () => {
    gateway.restartHermesGatewayIfRunning.mockResolvedValueOnce(false);
    await contacts.reloadHermesContactGuard(0);
    await contacts.reloadHermesContactGuard(60_000);
    expect(gateway.restartHermesGatewayIfRunning).toHaveBeenCalledTimes(1);
    await contacts.reloadHermesContactGuard(31 * 60_000);
    await contacts.reloadHermesContactGuard(32 * 60_000);
    expect(gateway.restartHermesGatewayIfRunning).toHaveBeenCalledTimes(2);
    fs.appendFileSync(path.join(hermes, "plugins", "clawbox_staff_guard", "contact_tools.py"), "\n# the next release\n");
    await contacts.reloadHermesContactGuard(33 * 60_000);
    expect(gateway.restartHermesGatewayIfRunning).toHaveBeenCalledTimes(3);
  });

  it("restarts it again for the same guard when an older ClawBox was on the box in between", async () => {
    const init = path.join(hermes, "plugins", "clawbox_staff_guard", "__init__.py");
    expect(await contacts.reloadHermesContactGuard(0)).toBe(true);
    expect(await contacts.reloadHermesContactGuard(0)).toBe(true);
    expect(gateway.restartHermesGatewayIfRunning).toHaveBeenCalledTimes(1);
    // The older one put its own guard there and the gateway loaded that; then this one came back.
    fs.utimesSync(init, new Date(), new Date(Date.now() + 60_000));
    expect(await contacts.reloadHermesContactGuard(0)).toBe(true);
    expect(gateway.restartHermesGatewayIfRunning).toHaveBeenCalledTimes(2);
  });

  it("does not call a guard active that Hermes does not load, and restarts the gateway once it is enabled again", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await contacts.reloadHermesContactGuard(0)).toBe(true);
    for (const plugins of ["enabled: [clawbox_staff_guard]\n  disabled: [clawbox_staff_guard]", "enabled: [another]"]) {
      write(path.join(hermes, "config.yaml"), `plugins:\n  ${plugins}\n`);
      expect(await contacts.reloadHermesContactGuard(0)).toBe(false);
    }
    expect(said.mock.calls.map(String).join("\n")).toContain("hermes plugins enable clawbox_staff_guard");
    expect(said).toHaveBeenCalledTimes(1);
    said.mockRestore();
    expect(gateway.restartHermesGatewayIfRunning).toHaveBeenCalledTimes(1);
    write(path.join(hermes, "config.yaml"), "plugins:\n  enabled: [clawbox_staff_guard]\n  disabled: [another]\n");
    expect(await contacts.reloadHermesContactGuard(0)).toBe(true);
    expect(gateway.restartHermesGatewayIfRunning).toHaveBeenCalledTimes(2);
  });

  it("keeps an owner's no that came while the check in another copy of the module was recording the owner", async () => {
    approve("telegram", { "1001": 100, "1002": 200 });
    write(record(), { allowed: [{ channel: "telegram", id: "1002" }] });
    vi.resetModules();
    const settings = await import("@/lib/hermes-contact-tools");
    // The check is slow to read who was approved.
    const { readFile } = fs.promises;
    let held = false;
    const slow = vi.spyOn(fs.promises, "readFile").mockImplementation((async (...args: Parameters<typeof readFile>) => {
      if (!held && String(args[0]).endsWith("telegram-approved.json")) {
        held = true;
        await new Promise((done) => setTimeout(done, 500));
      }
      return readFile(...args);
    }) as typeof readFile);
    const check = contacts.recordHermesOwner();
    await vi.waitFor(() => expect(held).toBe(true));
    await settings.setHermesContactTools("telegram", "1002", false);
    await check;
    slow.mockRestore();
    expect(JSON.parse(fs.readFileSync(record(), "utf-8"))).toEqual({ owner: { channel: "telegram", id: "1001" }, allowed: [] });
  });

  describe("whose messaging gateway somebody started by hand", () => {
    const children: ChildProcess[] = [];
    /** A process that stands in for the gateway. */
    const start = () => {
      const child = spawn("sleep", ["60"], { stdio: "ignore" });
      children.push(child);
      return child;
    };
    const end = async (child: ChildProcess) => {
      const gone = new Promise((done) => child.once("exit", done));
      child.kill("SIGKILL");
      await gone;
    };
    const RESTART = "gateway restart --detach --yes";
    /** What Hermes says of its gateway, and what it does when asked to restart it. */
    const answers = (stdout: string, restart: () => number | Promise<number>) => cli.runHermesCli.mockImplementation(async (args) => args.join(" ") === RESTART
      ? { code: await restart(), stdout: "", stderr: "" }
      : { code: 0, stdout, stderr: "" });
    /** Everything asked of Hermes but its status. */
    const asked = () => cli.runHermesCli.mock.calls.map(([args]) => args.join(" ")).filter((args) => args !== "gateway status");
    const sweep = async () => (await import("@/lib/contact-tools")).sweepContactTools();
    const config = () => JSON.parse(fs.readFileSync(path.join(root, "data", "config.json"), "utf-8")) as Record<string, unknown>;
    let errors: ReturnType<typeof vi.spyOn>;

    beforeEach(async () => {
      // The rule for a gateway is the real one, on what Hermes prints.
      const real = await vi.importActual<typeof import("@/lib/clawbox-mcp-registration")>("@/lib/clawbox-mcp-registration");
      gateway.restartHermesGatewayIfRunning.mockImplementation(real.restartHermesGatewayIfRunning);
      errors = vi.spyOn(console, "error").mockImplementation(() => {});
      approve("telegram", { "1001": 100, "1002": 200 });
      write(record(), '{ "owner": {"channel": "telegram", "id": "1001"}, "allowed": [] }');
      write(path.join(root, "data", "config.json"), {});
    });
    afterEach(() => {
      errors.mockRestore();
      children.splice(0).forEach((child) => child.kill("SIGKILL"));
    });

    const SHAPES: Array<[string, (pid: number) => string]> = [
      ["with no service", (pid) => `✓ Gateway is running (PID: ${pid})\n  (Running manually, not as a system service)\n`],
      ["beside a service that is stopped", (pid) => `  Main PID: 1 (code=exited, status=0/SUCCESS)\n✗ User gateway service is stopped\n\n⚠ Gateway process is running for this profile, but the service is not active\n  PID(s): ${pid}\n`],
      ["by another Hermes version", (pid) => `✗ Gateway is running (PID: ${pid}) but cannot serve this Hermes (older)\n`],
    ];

    it.each(SHAPES)("restarts it once, and the limit applies: %s", async (_, says) => {
      // The guard from before the update held nobody.
      loaded = path.join(root, "before");
      for (const name of ["clawbox_staff_guard", "clawbox_email_directives"]) write(path.join(loaded, name, "__init__.py"), "def pre_tool_call(**_):\n    return None\n");
      const byHand = '{ "owner": {"channel": "telegram", "id": "1001"}, "allowed": [{"channel": "discord", "id": 440000000000000001}] }';
      write(record(), byHand);
      const counts = () => [from("1001"), from("1002"), from("440000000000000001", "discord")].map((turn) => has(turn).length);
      const all = OF_THE_BOX.length;
      expect(counts()).toEqual([all, all, all]);

      const old = start();
      answers(says(old.pid!), async () => {
        await end(old);
        loaded = path.join(hermes, "plugins");
        answers(says(start().pid!), () => 1);
        return 0;
      });
      await sweep();
      expect(asked()).toEqual([RESTART]);
      expect(counts()).toEqual([all, 0, all]);
      expect(config()).toMatchObject({ contact_tools_notice: "due", hermes_contact_guard: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(fs.readFileSync(record(), "utf-8")).toBe(byHand);
      expect(errors).not.toHaveBeenCalled();

      await sweep();
      vi.resetModules();
      await sweep();
      expect(asked()).toEqual([RESTART]);
    });

    it.each(SHAPES)("does not take it for none when Hermes gave no answer the first time: %s", async (_, says) => {
      const old = start();
      answers(says(old.pid!), async () => {
        await end(old);
        return 0;
      });
      cli.runHermesCli.mockRejectedValueOnce(new Error("timed out"));
      expect(await contacts.reloadHermesContactGuard(0)).toBe(false);
      expect(asked()).toEqual([]);
      expect(config().hermes_contact_guard).toBeUndefined();
      expect(await contacts.reloadHermesContactGuard(31 * 60_000)).toBe(true);
      expect(asked()).toEqual([RESTART]);
    });

    it.each(SHAPES)("says nothing when it does not restart, until it is gone or another one runs: %s", async (_, says) => {
      // Hermes refuses, or answers while the old one still finishes a turn.
      for (const [next, code] of [["gone", 1], ["restarted", 0]] as const) {
        vi.resetModules();
        write(path.join(root, "data", "config.json"), {});
        const before = fs.readFileSync(record(), "utf-8");
        const old = start();
        answers(says(old.pid!), () => code);
        errors.mockClear();
        cli.runHermesCli.mockClear();
        await sweep();
        await sweep();
        expect(asked()).toEqual([RESTART]);
        // The web server started again meanwhile, and tries again.
        vi.resetModules();
        await sweep();
        await sweep();
        expect(asked()).toEqual([RESTART, RESTART]);
        expect(old.exitCode ?? old.signalCode).toBeNull();
        expect(config().contact_tools_notice).toBeUndefined();
        expect(config().hermes_contact_guard).toBeUndefined();
        expect(errors.mock.calls.flat().join("\n")).toMatch(/started by hand, .* did not restart/);
        expect(fs.readFileSync(record(), "utf-8")).toBe(before);

        await end(old);
        answers(next === "gone" ? "✗ Gateway is not running\n" : says(start().pid!), () => 1);
        await sweep();
        expect(config()).toMatchObject({ contact_tools_notice: "due", hermes_contact_guard: expect.stringMatching(/^[0-9a-f]{64}$/) });
        const calls = cli.runHermesCli.mock.calls.length;
        await sweep();
        expect(cli.runHermesCli.mock.calls).toHaveLength(calls);
        expect(asked()).toEqual([RESTART, RESTART]);
        expect(fs.readFileSync(record(), "utf-8")).toBe(before);
      }
    });
  });
});
