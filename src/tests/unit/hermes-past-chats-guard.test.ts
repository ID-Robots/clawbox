import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// TASK-4152: one approved contact must not find another's chats. Drives the
// pre_tool_call hook of scripts/hermes-plugins/clawbox_staff_guard as Hermes
// does, with stand-ins for the two Hermes modules it asks (the session's
// ContextVars and the profile home).

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REPO = path.resolve(__dirname, "../../..");
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

const SESSION_CONTEXT = `
import os
from contextvars import ContextVar
_UNSET = object()
_VARS = {name: ContextVar(name, default=_UNSET) for name in ("HERMES_SESSION_PLATFORM", "HERMES_SESSION_SOURCE", "HERMES_CRON_SESSION", "HERMES_CRON_AUTO_DELIVER_PLATFORM")}
NON_MESSAGING_SESSION_SURFACES = frozenset({"", "api_server", "cli", "codex", "desktop", "gateway", "kanban", "local", "msgraph_webhook", "tool", "tui", "webhook"})
def get_session_env(name, default=""):
    value = _VARS[name].get()
    return os.environ.get(name, default) if value is _UNSET else value
`;

const SESSION_CRON = `
from contextvars import ContextVar
_execution = ContextVar("cron_owner_execution", default=None)
def current_execution():
    return _execution.get()
`;

const PROGRAM = `
import contextvars, json, sys, threading
sys.path[:0] = [sys.argv[1], sys.argv[2]]
a = json.loads(sys.stdin.read())
from clawbox_staff_guard import pre_tool_call
if a["session"] is not None:
    from gateway import session_context
    for key, value in a["session"].items():
        session_context._VARS[key].set(value)
if a["job"]:
    from gateway import session_cron
    session_cron._execution.set((None, a["sessionId"], a["job"], "e1"))
out = []
def run():
    out.append(pre_tool_call(tool_name=a["tool"], args=a["args"], session_id=a["sessionId"], task_id=a["taskId"]))
if a["helper"]:
    # A helper agent: Hermes' pool runs it in a copy of the turn's context.
    worker = threading.Thread(target=contextvars.copy_context().run, args=(run,))
    worker.start(); worker.join()
else:
    run()
print(json.dumps(out[0]))
`;

let root: string;
let stubs: string;
let home: string;

const TELEGRAM = { HERMES_SESSION_PLATFORM: "telegram", HERMES_SESSION_SOURCE: "telegram" };
const REFUSED = { action: "block", message: expect.stringMatching(/past chats can be searched from the chat on the ClawBox desktop/) };

interface Turn {
  tool?: string;
  args?: unknown;
  session?: Record<string, string> | null;
  sessionId?: string;
  taskId?: string;
  /** The scheduled job Hermes says this turn runs. */
  job?: string | null;
  helper?: boolean;
  home?: string;
  env?: Record<string, string>;
}

function call({ tool = "session_search", args = { query: "x" }, session = TELEGRAM, sessionId = "20261231_100000_abcdef", taskId = "t", job = null, helper = false, home: at = home, env = {} }: Turn = {}) {
  return JSON.parse(execFileSync("python3", ["-I", "-c", PROGRAM, path.join(root, "plugins"), stubs], {
    input: JSON.stringify({ tool, args, session, sessionId, taskId, job, helper }),
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "ignore"],
    env: { PATH: process.env.PATH ?? "", PYTHONDONTWRITEBYTECODE: "1", TEST_HERMES_HOME: at, ...env } as unknown as NodeJS.ProcessEnv,
  })) as { action: string; message: string } | null;
}

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
  fs.writeFileSync(path.join(home, file), text);
};
const approve = (platform: string, ids: string[], dir = "platforms/pairing") =>
  write(`${dir}/${platform}-approved.json`, JSON.stringify(Object.fromEntries(ids.map((id) => [id, { user_name: "Contact", approved_at: 1 }]))));

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "past-chats-")));
  home = path.join(root, ".hermes");
  stubs = path.join(root, "stubs");
  fs.mkdirSync(home);
  // The plugin as register-mcp.sh installs it, on a box with one person.
  const installed = path.join(root, "plugins", "clawbox_staff_guard");
  fs.cpSync(path.join(REPO, "scripts/hermes-plugins/clawbox_staff_guard"), installed, { recursive: true });
  fs.copyFileSync(path.join(REPO, "config/org-staff-policy.json"), path.join(installed, "org-staff-policy.json"));
  fs.mkdirSync(path.join(root, "clawbox", "data"), { recursive: true });
  fs.writeFileSync(path.join(root, "clawbox", "data", "config.json"), "{}");
  fs.writeFileSync(path.join(installed, "clawbox-paths.json"), JSON.stringify({ checkout: path.join(root, "clawbox"), apartSince: 1_790_000_000 }));
  fs.mkdirSync(path.join(stubs, "gateway"), { recursive: true });
  fs.writeFileSync(path.join(stubs, "gateway", "__init__.py"), "");
  fs.writeFileSync(path.join(stubs, "gateway", "session_context.py"), SESSION_CONTEXT);
  fs.writeFileSync(path.join(stubs, "gateway", "session_cron.py"), SESSION_CRON);
  fs.writeFileSync(path.join(stubs, "hermes_constants.py"), "import os\ndef get_hermes_home():\n    return os.environ['TEST_HERMES_HOME']\n");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

(hasPython3 ? describe : describe.skip)("past chats from a chat app", () => {
  it("refuses session_search with two approved contacts, called directly", () => {
    approve("telegram", ["1001", "1002"]);
    expect(call()).toEqual(REFUSED);
    expect(call({ tool: "chat_history_lookup" })).toEqual(REFUSED);
    // Only that tool.
    expect(call({ tool: "web_search" })).toBeNull();
    expect(call({ tool: "tool_search", args: { query: "session_search" } })).toBeNull();
  });

  it.each([
    ["name", { name: "session_search", arguments: { query: "x" } }],
    ["id", { id: "hermes:core:session_search", args: { query: "x" } }],
    ["flat", { tool: "session_search", query: "x" }],
    ["several calls, one of them", { calls: [{ name: "web_search", arguments: { query: "x" } }, { arguments: { query: "x" }, tool: "session_search" }] }],
    ["the other name", { calls: [{ name: "chat_history_lookup", arguments: "{}" }] }],
    ["calls as JSON text", { calls: JSON.stringify([{ name: "todo_list" }, { name: "session_search" }]) }],
    ["everything as JSON text", JSON.stringify({ calls: [{ name: "session_search" }] })],
    ["broken JSON text", { calls: '[{"name": "session_search", "arguments": {}},' }],
    ["one inside another", { name: "tool_call", arguments: { name: "session_search", arguments: {} } }],
  ])("refuses it through tool_call: %s", (_form, args) => {
    approve("telegram", ["1001", "1002"]);
    expect(call({ tool: "tool_call", args })).toEqual(REFUSED);
  });

  it("lets a tool_call for other tools run, and refuses a helper agent the turn started", () => {
    approve("telegram", ["1001", "1002"]);
    expect(call({ tool: "tool_call", args: { calls: [{ name: "web_search", arguments: { query: "past session_search tips" } }] } })).toBeNull();
    expect(call({ helper: true })).toEqual(REFUSED);
  });

  it("keeps it for the desktop chat and the CLI", () => {
    approve("telegram", ["1001", "1002"]);
    const sessions: Record<string, string>[] = [
      { HERMES_SESSION_PLATFORM: "tui", HERMES_SESSION_SOURCE: "clawbox-chat" },
      { HERMES_SESSION_PLATFORM: "desktop" },
      { HERMES_SESSION_PLATFORM: "cli" },
      {},
    ];
    for (const session of sessions) {
      expect(call({ session })).toBeNull();
    }
  });

  describe("scheduled jobs", () => {
    // Hermes runs a job without the platform of the chat it was made in.
    const IN_JOB = { HERMES_SESSION_PLATFORM: "", HERMES_SESSION_SOURCE: "", HERMES_CRON_SESSION: "1" };
    const jobs = (dir = "cron") => write(`${dir}/jobs.json`, JSON.stringify({ jobs: [
      { id: "aaaaaaaaaaaa", origin: { platform: "telegram", chat_id: "1002" } },
      { id: "bbbbbbbbbbbb", origin: null },
      { id: "cccccccccccc", origin: { platform: "local", chat_id: "x" } },
    ] }));
    const NAMED: [string, (id: string) => Turn][] = [
      ["by the running job", (job) => ({ job, sessionId: "local-a18b8c" })],
      ["by its task", (id) => ({ taskId: `cron:${id}:e1`, sessionId: "local-a18b8c" })],
      ["by its session", (id) => ({ sessionId: `cron_${id}_20261231_100000` })],
    ];

    it.each(NAMED)("refuses one made in a chat app and keeps the others, told %s", (_how, turn) => {
      approve("telegram", ["1001", "1002"]);
      jobs();
      expect(call({ session: IN_JOB, ...turn("aaaaaaaaaaaa") })).toEqual(REFUSED);
      expect(call({ session: IN_JOB, ...turn("bbbbbbbbbbbb") })).toBeNull();
      expect(call({ session: IN_JOB, ...turn("cccccccccccc") })).toBeNull();
    });

    it("refuses a helper agent of such a job", () => {
      approve("telegram", ["1001", "1002"]);
      jobs();
      expect(call({ session: IN_JOB, job: "aaaaaaaaaaaa", helper: true })).toEqual(REFUSED);
      expect(call({ session: IN_JOB, job: "bbbbbbbbbbbb", helper: true })).toBeNull();
    });

    it("reads the job in the profile that runs it, also when another has the same id", () => {
      approve("telegram", ["1001", "1002"]);
      write("cron/jobs.json", JSON.stringify({ jobs: [{ id: "aaaaaaaaaaaa", origin: null }] }));
      jobs("profiles/work/cron");
      const work = path.join(home, "profiles", "work");
      expect(call({ session: IN_JOB, job: "aaaaaaaaaaaa", home: work })).toEqual(REFUSED);
      expect(call({ session: IN_JOB, job: "aaaaaaaaaaaa" })).toBeNull();
      expect(call({ session: IN_JOB, job: "bbbbbbbbbbbb" })).toEqual(REFUSED);
    });

    it("refuses a job made elsewhere that reports to a chat app", () => {
      // A contact can change the task and the delivery of a job; its origin stays.
      approve("telegram", ["1001", "1002"]);
      const run = (deliver: unknown, target = "") => {
        write("cron/jobs.json", JSON.stringify({ jobs: [{ id: "bbbbbbbbbbbb", origin: null, deliver }] }));
        return call({ session: { ...IN_JOB, HERMES_CRON_AUTO_DELIVER_PLATFORM: target }, job: "bbbbbbbbbbbb" });
      };
      for (const deliver of ["telegram:1002", "telegram", "local, Telegram:1002", "all", ["telegram:1002"]]) {
        expect(run(deliver)).toEqual(REFUSED);
      }
      // "origin" without one goes to the home channel, when there is one.
      expect(run("origin", "telegram")).toEqual(REFUSED);
      for (const deliver of ["origin", "local", "inbox", "bot-chat:work", "", null]) {
        expect(run(deliver)).toBeNull();
      }
    });

    it("refuses a chat app's turn in a session named like a job", () => {
      approve("telegram", ["1001", "1002"]);
      jobs();
      expect(call({ sessionId: "cron_bbbbbbbbbbbb_20261231_100000" })).toEqual(REFUSED);
    });

    it("keeps it for a sole contact's job", () => {
      approve("telegram", ["1001"]);
      jobs();
      expect(call({ session: IN_JOB, job: "aaaaaaaaaaaa" })).toBeNull();
    });

    it("refuses a job whose origin cannot be told", () => {
      approve("telegram", ["1001", "1002"]);
      expect(call({ session: IN_JOB, job: "bbbbbbbbbbbb" })).toEqual(REFUSED);
      jobs();
      expect(call({ session: IN_JOB, job: "dddddddddddd" })).toEqual(REFUSED);
      expect(call({ session: IN_JOB })).toEqual(REFUSED);
      write("cron/jobs.json", "{ not json");
      expect(call({ session: IN_JOB, job: "bbbbbbbbbbbb" })).toEqual(REFUSED);
      expect(call({ session: IN_JOB, job: "bbbbbbbbbbbb", tool: "web_search" })).toBeNull();
    });
  });

  it("keeps it for a sole contact, and counts one approved a moment later", () => {
    approve("telegram", ["1001"]);
    // The same id in both stores, the environment and .env is one contact.
    approve("telegram", ["1001"], "pairing");
    write(".env", "export TELEGRAM_ALLOWED_USERS=\"1001\" # me\n#DISCORD_ALLOWED_USERS=1,2\nTELEGRAM_ALLOW_ALL_USERS=false\n");
    const env = { TELEGRAM_ALLOWED_USERS: "1001", GATEWAY_ALLOWED_USERS: "1001" };
    expect(call({ env })).toBeNull();
    expect(call({ env, tool: "tool_call", args: { calls: [{ name: "session_search" }] } })).toBeNull();
    approve("telegram", ["1001", "1002"], "pairing");
    expect(call({ env })).toEqual(REFUSED);
  });

  it.each<[string, Record<string, string>]>([
    ["a second allowed user", { TELEGRAM_ALLOWED_USERS: "1001, 1002" }],
    ["a user of another app", { DISCORD_ALLOWED_USERS: "2001" }],
    ["a group's user", { TELEGRAM_GROUP_ALLOWED_USERS: "1003" }],
    ["a user of every app", { GATEWAY_ALLOWED_USERS: "1004" }],
    ["*", { TELEGRAM_ALLOWED_USERS: "*" }],
    ["one app open to all", { WHATSAPP_ALLOW_ALL_USERS: "true" }],
    ["every app open to all", { GATEWAY_ALLOW_ALL_USERS: "1" }],
    ["a role", { DISCORD_ALLOWED_ROLES: "3001" }],
    ["a whole channel", { DISCORD_ALLOWED_CHANNELS: "4001" }],
  ])("counts the allowed-user settings beside the approved contact: %s", (_what, env) => {
    approve("telegram", ["1001"]);
    expect(call({ env })).toEqual(REFUSED);
    write(".env", Object.entries(env).map(([key, value]) => `${key}=${value}\n`).join(""));
    expect(call()).toEqual(REFUSED);
  });

  it.each([
    ['TELEGRAM_ALLOWED_USERS="1001"#owner', true],
    ["TELEGRAM_ALLOWED_USERS='1001'#owner", true],
    ['export TELEGRAM_ALLOWED_USERS="1001" # owner', true],
    ["TELEGRAM_ALLOWED_USERS=1001 # owner", true],
    ['TELEGRAM_ALLOWED_USERS=""#nobody else', true],
    ['TELEGRAM_ALLOW_ALL_USERS="false"#private', true],
    ['TELEGRAM_ALLOWED_USERS="1001,1002"#two', false],
    ['TELEGRAM_ALLOWED_USERS="*"#all', false],
    ["TELEGRAM_ALLOWED_USERS='*'#all", false],
    ['TELEGRAM_ALLOW_ALL_USERS="true"#public', false],
    ['TELEGRAM_ALLOWED_USERS="1001,\n1002"', false], // over two lines: cannot be read here
  ])("reads .env as Hermes does: %s", (line, allowed) => {
    approve("telegram", ["1001"]);
    write(".env", `${line}\n`);
    expect(call()).toEqual(allowed ? null : REFUSED);
  });

  it("takes a quoted * with a comment for many when no other contact is listed", () => {
    write(".env", 'TELEGRAM_ALLOWED_USERS="*"#all\n');
    expect(call()).toEqual(REFUSED);
    write(".env", 'TELEGRAM_ALLOWED_USERS="1001"#owner\n');
    expect(call()).toBeNull();
  });

  it.each([
    ['telegram:\n  allow_from: ["1002"]', false],
    ["platforms:\n  telegram:\n    extra:\n      allow_from:\n        - 1002", false],
    ["platforms: {whatsapp: {extra: {allowFrom: [x]}}}", false],
    ["telegram:\n  group_allow_from: 1002", false],
    ["discord:\n  allowed_roles: '3001'", false],
    ["TELEGRAM_ALLOWED_USERS: 1002", false],
    ["gateway:\n  allow_all_users: true", false],
    ["platforms:\n  wecom:\n    dm_policy: open", false],
    ["model: x\ntelegram:\n  enabled: true\n  allow_admin_from: [1001]\n  dm_policy: pairing", true],
    ["telegram:\n  allow_from: []\n  allowed_chats: '' # none\ndiscord:\n  allowed_channels: \"\"\nallow_all_users: false\n# allow_from: [1002]", true],
  ])("takes access given in config.yaml for more than one contact: %s", (yaml, allowed) => {
    approve("telegram", ["1001"]);
    write("config.yaml", `${yaml}\n`);
    expect(call()).toEqual(allowed ? null : REFUSED);
    fs.rmSync(path.join(home, "config.yaml"));
    write("profiles/work/config.yaml", `${yaml}\n`);
    expect(call()).toEqual(allowed ? null : REFUSED);
  });

  it("counts a contact of another profile's bot", () => {
    approve("telegram", ["1001"]);
    approve("telegram", ["1002"], "profiles/work/platforms/pairing");
    expect(call()).toEqual(REFUSED);
    expect(call({ home: path.join(home, "profiles", "work") })).toEqual(REFUSED);
  });

  it("does not let one profile's Discord user stand for another profile's open channel", () => {
    const users = "DISCORD_ALLOWED_USERS=2001\n";
    write(".env", `${users}DISCORD_ALLOWED_CHANNELS=4001\n`);
    expect(call()).toBeNull();
    write("profiles/work/.env", "DISCORD_ALLOWED_CHANNELS=4002\n");
    expect(call()).toEqual(REFUSED);
    write("profiles/work/.env", `DISCORD_ALLOWED_CHANNELS=4002\n${users}`);
    expect(call()).toBeNull();
  });

  it("takes the spellings ClawBox writes for one WhatsApp owner for one contact", () => {
    const env = { WHATSAPP_ALLOWED_USERS: "15550000001@s.whatsapp.net,15550000001,200000000000001@lid,200000000000001" };
    const session = { HERMES_SESSION_PLATFORM: "whatsapp" };
    expect(call({ env, session })).toEqual(REFUSED);
    write("platforms/whatsapp/session/creds.json", JSON.stringify({ me: { id: "15550000001:7@s.whatsapp.net", lid: "200000000000001:7@lid" } }));
    expect(call({ env, session })).toBeNull();
    expect(call({ env: { ...env, GATEWAY_ALLOWED_USERS: "200000000000001@lid" }, session })).toBeNull();
    // An unknown LID is another person, until the bridge has learned whose it is.
    approve("whatsapp", ["200000000000002@lid"]);
    expect(call({ env, session })).toEqual(REFUSED);
    write("platforms/whatsapp/session/lid-mapping-200000000000002_reverse.json", JSON.stringify("15550000001"));
    expect(call({ env, session })).toBeNull();
  });

  it("refuses when the contacts cannot be told", () => {
    // Nobody listed, though someone wrote.
    expect(call()).toEqual(REFUSED);
    approve("telegram", ["1001"]);
    write("pairing/discord-approved.json", "{ not json");
    expect(call()).toEqual(REFUSED);
    write("pairing/discord-approved.json", "[]");
    expect(call()).toEqual(REFUSED);
    // …but only in a chat app's turn.
    expect(call({ session: { HERMES_SESSION_PLATFORM: "cli" } })).toBeNull();
    fs.rmSync(path.join(home, "pairing/discord-approved.json"));
    expect(call()).toBeNull();
    fs.mkdirSync(path.join(home, ".env"));
    expect(call()).toEqual(REFUSED);
  });

  it("refuses when Hermes cannot say who asks, unless one contact is all there is", () => {
    fs.rmSync(path.join(stubs, "gateway"), { recursive: true });
    approve("telegram", ["1001"]);
    expect(call({ session: null })).toBeNull();
    approve("telegram", ["1001", "1002"]);
    expect(call({ session: null })).toEqual(REFUSED);
    expect(call({ session: null, tool: "web_search" })).toBeNull();
  });

  it("leaves a member of staff's profile to its own rules", () => {
    approve("telegram", ["1001", "1002"]);
    expect(call({ home: path.join(home, "profiles", "clawbox-staff-maria") })).toBeNull();
  });
});
