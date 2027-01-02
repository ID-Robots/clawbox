import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// TASK-4301: on a home box with more people than the owner, nobody's assistant
// opens another person's chats. Drives the hooks of scripts/hermes-plugins/
// clawbox_staff_guard as Hermes does, with stand-ins for the Hermes modules they
// ask, over a box with the owner and two people.

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REPO = path.resolve(__dirname, "../../..");
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

const PROGRAM = `
import json, sys
sys.path[:0] = [sys.argv[1], sys.argv[2]]
import hermes_constants
from gateway import session_cron
import clawbox_staff_guard as guard
out = []
for call in json.loads(sys.stdin.read()):
    hermes_constants.home = call["home"]
    session_cron.running = (None, "s", call["job"], "e") if call.get("job") else None
    if "result" in call:
        out.append(guard.transform_tool_result(tool_name=call["tool"], args=call["args"], result=call["result"]) if hasattr(guard, "transform_tool_result") else None)
    else:
        out.append(guard.pre_tool_call(tool_name=call["tool"], args=call["args"], session_id="20270101_100000_abcdef", task_id="t"))
print(json.dumps(out))
`;

type Directive = { action: string; message?: string; args?: Record<string, unknown> } | null;
interface Call { home?: string | null; tool: string; args?: unknown; job?: string; result?: string }

let root: string;
let home: string;
let hermes: string;
let maria: string;
let data: string;
let installed: string;

const OWNERS_SESSION = "20261201_090000_aaaaaa";
const MARIAS_OLD = "20261202_090000_bbbbbb";
const MARIAS_OLD_NEXT = "20261203_090000_cccccc";

const put = (file: string, text = "x") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

function run(calls: Call[]): unknown[] {
  return JSON.parse(execFileSync("python3", ["-I", "-c", PROGRAM, path.join(root, "plugins"), path.join(root, "stubs")], {
    input: JSON.stringify(calls.map((call) => ({ args: {}, home: maria, ...call }))),
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "ignore"],
    env: { PATH: process.env.PATH ?? "", HOME: home, PYTHONDONTWRITEBYTECODE: "1" } as unknown as NodeJS.ProcessEnv,
  })) as unknown[];
}
const judged = (calls: Call[]) => run(calls) as Directive[];
const actions = (calls: Call[]) => judged(calls).map((d) => d?.action ?? "run");

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "person-guard-")));
  home = path.join(root, "home");
  hermes = path.join(home, ".hermes");
  maria = path.join(hermes, "profiles", "clawbox-person-maria");
  data = path.join(home, "clawbox", "data");
  installed = path.join(root, "plugins", "clawbox_staff_guard");
  fs.cpSync(path.join(REPO, "scripts/hermes-plugins/clawbox_staff_guard"), installed, { recursive: true });
  fs.copyFileSync(path.join(REPO, "config/org-staff-policy.json"), path.join(installed, "org-staff-policy.json"));
  put(path.join(root, "stubs", "gateway", "__init__.py"), "");
  put(path.join(root, "stubs", "gateway", "session_context.py"), "def get_session_env(name, default=''):\n    return default\n");
  put(path.join(root, "stubs", "gateway", "session_cron.py"), "running = None\ndef current_execution():\n    return running\n");
  put(path.join(root, "stubs", "hermes_constants.py"), "home = None\ndef get_hermes_home():\n    if home is None:\n        raise RuntimeError('no home')\n    return home\n");
  put(path.join(installed, "clawbox-paths.json"), JSON.stringify({
    attachments: path.join(data, "chat-media", "chat-attachments"),
    mediaOwners: path.join(data, "chat-media-owners.json"),
    checkout: path.join(home, "clawbox"),
    apartSince: 1_798_800_000,
  }));
  fs.mkdirSync(path.join(maria, "workspace"), { recursive: true });
  fs.mkdirSync(path.join(hermes, "profiles", "clawbox-person-ivan"), { recursive: true });
  put(path.join(data, "config.json"), JSON.stringify({ clawbox_users: [{ username: "maria" }, { username: "ivan" }] }));
  put(path.join(data, "hermes-chat-sessions.json"), JSON.stringify({ [MARIAS_OLD]: "desktop-user-maria" }));
  const db = new DatabaseSync(path.join(hermes, "state.db"));
  db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT)");
  for (const [id, parent] of [[OWNERS_SESSION, null], [MARIAS_OLD, null], [MARIAS_OLD_NEXT, MARIAS_OLD]]) db.prepare("INSERT INTO sessions VALUES (?, ?)").run(id, parent);
  db.close();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

(hasPython3 ? describe : describe.skip)("a person who is not the owner", () => {
  it("searches past chats in their own store only, by whatever name another's is asked for", () => {
    const tool = "session_search";
    // Their last messages, and a search: Hermes reads the store of their own profile.
    expect(actions([
      { tool, args: {} },
      { tool, args: { query: "holiday" } },
      { tool, args: { session_id: MARIAS_OLD } },
      { tool, args: { session_id: `@session:clawbox-person-maria/${MARIAS_OLD}`, profile: "clawbox-person-maria" } },
    ])).toEqual(["run", "run", "run", "run"]);
    expect(actions([
      { tool, args: { query: "holiday", profile: "default" } },
      { tool, args: { query: "holiday", profile: "clawbox-person-ivan" } },
      { tool, args: { query: "holiday", profile: ["default"] } },
      { tool, args: { session_id: `default/${OWNERS_SESSION}` } },
      { tool, args: { session_id: `@session:default/${OWNERS_SESSION}` } },
      { tool, args: { session_id: { id: OWNERS_SESSION } } },
      { tool: "tool_call", args: { name: tool, arguments: { query: "holiday", profile: "default" } } },
      { tool: "tool_call", args: { calls: [{ name: tool, arguments: JSON.stringify({ profile: "default" }) }] } },
    ])).toEqual(Array(8).fill("block"));
    // The other name it goes by is no tool of theirs.
    expect(actions([{ tool: "chat_history_lookup", args: {} }])).toEqual(["block"]);
  });

  it("starts nothing that could run a program or reach the owner's screen", () => {
    const tools = [
      "terminal", "process_manage", "execute_code", "browser_exec", "browser_cdp", "computer_use", "delegate_task", "cronjob_manage", "kanban_create",
      "manage_connections", "skill_manage", "message_agent", "a_tool_added_later",
      ...["coding_agent_run", "coding_agent_resume", "coding_run_message", "coding_team_run", "screen_capture", "browser_open", "browser_navigate",
        "browser_screenshot", "logs_tail", "bash", "read_file", "grep"].flatMap((name) => [`mcp__clawbox__${name}`, `mcp_clawbox_${name}`]),
      "mcp__somebodys_server__read", "mcp__clawbox__a_tool_added_later",
    ];
    expect(actions(tools.map((tool) => ({ tool })))).toEqual(tools.map(() => "block"));
    const [refusal] = judged([{ tool: "terminal", args: { command: "ls" } }]);
    expect(refusal!.message).toMatch(/each person's assistant opens only that person's own chats/);
    // The rest of the box's assistant stays theirs.
    const kept = ["web_search", "web_extract", "memory", "todo_list", "clarify", "skills_list", "mcp__clawbox__prime_radiant_search", "mcp__clawbox__ui_open_app", "mcp__clawbox__prime_radiant_settings_update", "mcp_clawbox_email_list", "tool_search"];
    expect(actions(kept.map((tool) => ({ tool })))).toEqual(kept.map(() => "run"));
  });

  it("has no file under a name that is not looked at", () => {
    const shared = path.join(home, "Documents", "list.txt");
    expect(actions([
      { tool: "read_file", args: { path: shared, file_path: "/etc/hostname" } },
      { tool: "vision_analyze", args: { image: "/etc/hostname", question: "what is it?" } },
      { tool: "search_files", args: { path: path.join(home, "Documents"), pattern: "x", target: "files" } },
    ])).toEqual(["block", "block", "run"]);
  });

  it("is kept out of every store that holds another person's chats, whichever file tool asks and however the path is written", () => {
    const stores = [
      put(path.join(hermes, "state.db.copy")), path.join(hermes, "state.db"), put(path.join(hermes, "sessions", "a.json")), put(path.join(hermes, "memories", "MEMORY.md")),
      put(path.join(hermes, "logs", "agent.log")), put(path.join(hermes, "profiles", "clawbox-person-ivan", "state.db")),
      put(path.join(data, "chat-transcripts", "desktop.jsonl")), put(path.join(data, "chat-transcripts", "desktop-user-ivan.jsonl")),
      put(path.join(data, "chat-tabs.json")), put(path.join(data, "coding-agent", "runs", "r1.json")), path.join(data, "hermes-chat-sessions.json"),
      put(path.join(home, ".openclaw", "agents", "main", "sessions", "s.jsonl")), put(path.join(home, "clawbox-harness-backups", "1", "hermes.zip")),
      // The owner's screen recordings, which Files shows nobody else.
      put(path.join(home, "Recordings", "recording-2027-01-02.png")),
    ];
    const ways = stores.flatMap((file) => {
      const fromHome = path.relative(home, file);
      return [file, `file://${file}`, `~/${fromHome}`, fromHome, `Documents/../${fromHome}`, path.join(home, "Documents", "..", fromHome)];
    });
    fs.symlinkSync(hermes, path.join(home, "shortcut"));
    ways.push("shortcut/state.db");
    expect(actions(ways.map((value) => ({ tool: "read_file", args: { path: value } })))).toEqual(ways.map(() => "block"));

    const [file] = stores;
    expect(actions([
      { tool: "search_files", args: { pattern: "word", path: hermes } },
      { tool: "search_files", args: { pattern: "word", path: path.join(data, "chat-transcripts") } },
      // From above them: a search goes down into everything.
      { tool: "search_files", args: { pattern: "word", path: home } },
      { tool: "search_files", args: { pattern: "word", path: "." } },
      { tool: "search_files", args: { pattern: "word", path: "/" } },
      { tool: "search_files", args: { pattern: "word" } },
      { tool: "vision_analyze", args: { image_url: file } },
      { tool: "image_generate", args: { prompt: "p", reference_image_urls: [file] } },
      { tool: "image_generate", args: { prompt: "p", reference_image_urls: JSON.stringify([file]) } },
      { tool: "write_file", args: { path: file, content: "x" } },
      { tool: "text_to_speech", args: { text: "x", output_path: file } },
      { tool: "patch", args: { mode: "patch", patch: `*** Begin Patch\n*** Update File: ${file}\n@@\n-x\n+y\n*** End Patch` } },
      { tool: "patch", args: { mode: "patch", patch: `*** Begin Patch\n***Move File: ${file} -> ${path.join(home, "Documents", "x")}\n*** End Patch` } },
      { tool: "patch", args: { mode: "patch", patch: `*** Begin Patch\n*** Something New: ${file}\n*** End Patch` } },
      { tool: "mcp__clawbox__describe_image", args: { path: file } },
      { tool: "mcp__clawbox__clawdle_image", args: { path: file } },
      { tool: "mcp__clawbox__memory_shard_sources_add", args: { path: hermes } },
      { tool: "mcp__clawbox__memory_shard_sources_add", args: { path: home } },
      { tool: "mcp__clawbox__prime_radiant_ingest_start", args: { folders: [path.join(data, "chat-transcripts")] } },
      { tool: "mcp__clawbox__prime_radiant_settings_update", args: { nightly_folders: [path.join(home, "Documents"), hermes] } },
      { tool: "skill_view", args: { name: "notes", file_path: "../../state.db" } },
      { tool: "skill_view", args: { name: hermes } },
      { tool: "tool_call", args: { name: "read_file", arguments: { path: file } } },
    ])).toEqual(Array(23).fill("block"));
  });

  it("keeps the box's shared files, a relative name made a full one in the home folder", () => {
    const notes = put(path.join(home, "Documents", "notes.txt"));
    put(path.join(data, "code-projects", "todo", "index.html"));
    const answers = judged([
      { tool: "read_file", args: { path: notes } },
      { tool: "read_file", args: { path: "Documents/notes.txt" } },
      { tool: "write_file", args: { path: "~/Documents/new.txt", content: "x" } },
      { tool: "search_files", args: { pattern: "word", path: "Documents", target: "files" } },
      { tool: "patch", args: { mode: "patch", patch: `*** Begin Patch\n*** Update File: ${notes}\n@@\n-x\n+y\n*** End Patch` } },
      { tool: "write_file", args: { path: path.join(data, "code-projects", "todo", "index.html"), content: "x" } },
      { tool: "vision_analyze", args: { image_url: "https://example.com/a.png" } },
      { tool: "mcp__clawbox__prime_radiant_ingest_start", args: { files: ["Documents/notes.txt"] } },
    ]);
    expect(answers).toEqual([
      null,
      { action: "modify", args: { path: notes } },
      { action: "modify", args: { path: path.join(home, "Documents", "new.txt") } },
      { action: "modify", args: { path: path.join(home, "Documents") } },
      null, null, null,
      { action: "modify", args: { files: [notes] } },
    ]);
    // A search of everything is pointed at the folders it may have.
    const [refused] = judged([{ tool: "search_files", args: { pattern: "word" } }]);
    expect(refused!.message).toContain(path.join(home, "Documents"));
    expect(refused!.message).not.toContain(path.join(home, "clawbox"));
  });

  it("opens the files of their own chat, and nobody else's", () => {
    const mine = put(path.join(data, "chat-media", "chat-attachments", "1", "mine.pdf"));
    const drawn = put(path.join(data, "chat-media", "chat-generated", "mine.png"));
    const theirs = put(path.join(data, "chat-media", "chat-attachments", "2", "theirs.pdf"));
    const owners = put(path.join(data, "chat-media", "chat-attachments", "3", "owners.pdf"));
    put(path.join(data, "chat-media-owners.json"), JSON.stringify({ [mine]: "maria", [drawn]: "maria", [theirs]: "ivan" }));
    const picture = put(path.join(maria, "cache", "images", "a.png"));
    expect(actions([mine, drawn, picture, theirs, owners].map((file) => ({ tool: "read_file", args: { path: file } })))).toEqual(["run", "run", "run", "block", "block"]);
    // Read, never changed.
    expect(actions([{ tool: "write_file", args: { path: mine, content: "x" } }])).toEqual(["block"]);
  });

  it("is refused while the rules cannot be read or the box's record is missing", () => {
    const notes = put(path.join(home, "Documents", "notes.txt"));
    fs.rmSync(path.join(installed, "clawbox-paths.json"));
    expect(actions([{ tool: "read_file", args: { path: notes } }, { tool: "terminal" }])).toEqual(["block", "block"]);
    put(path.join(installed, "org-staff-policy.json"), "{");
    expect(actions([{ tool: "read_file", args: { path: notes } }, { tool: "session_search" }, { tool: "web_search" }])).toEqual(["block", "block", "block"]);
  });
});

(hasPython3 ? describe : describe.skip)("a turn whose person cannot be told", () => {
  it("does not search past chats", () => {
    expect(actions([{ home: null, tool: "session_search" }, { home: null, tool: "tool_call", args: { name: "chat_history_lookup", arguments: {} } }])).toEqual(["block", "block"]);
  });

  it("is an automation from before people's chats were kept apart; the owner's newer ones search on", () => {
    const jobs = { jobs: [{ id: "old", deliver: "local", created_at: "2026-12-01T10:00:00+00:00" }, { id: "new", deliver: "local", created_at: "2027-01-02T10:00:00+00:00" }, { id: "undated", deliver: "local" }] };
    put(path.join(hermes, "cron", "jobs.json"), JSON.stringify(jobs));
    const ask = () => actions(["old", "undated", "gone", "new"].map((job) => ({ home: hermes, tool: "session_search", job })));
    expect(ask()).toEqual(["block", "block", "block", "run"]);
    // An unreadable list of people is not a box with one person.
    put(path.join(data, "config.json"), "{");
    expect(ask()).toEqual(["block", "block", "block", "run"]);
  });
});

(hasPython3 ? describe : describe.skip)("the owner's assistant", () => {
  const found = () => JSON.stringify({
    success: true, mode: "search", count: 3,
    results: [
      { session_id: OWNERS_SESSION, preview: "the owner's words" },
      { session_id: MARIAS_OLD, preview: "maria's words" },
      { session_id: MARIAS_OLD_NEXT, preview: "maria's next words" },
    ],
  });

  it("does not find what other people wrote while everybody shared one store", () => {
    const [search, wrapped, read] = run([
      { home: hermes, tool: "session_search", args: { query: "words" }, result: found() },
      { home: hermes, tool: "tool_call", args: { name: "session_search", arguments: {} }, result: JSON.stringify({ output: found() }) },
      { home: hermes, tool: "session_search", args: { session_id: MARIAS_OLD }, result: JSON.stringify({ success: true, session_id: MARIAS_OLD, messages: [{ content: "maria's words" }] }) },
    ]) as string[];
    expect(JSON.parse(search)).toEqual({ success: true, mode: "search", count: 1, results: [{ session_id: OWNERS_SESSION, preview: "the owner's words" }] });
    expect(wrapped).toContain("the owner's words");
    expect(wrapped).not.toContain("maria");
    expect(JSON.parse(read).error).toMatch(/belongs to another person/);
  });

  it("finds nothing when whose chats they are cannot be read", () => {
    put(path.join(data, "hermes-chat-sessions.json"), "{");
    const [search] = run([{ home: hermes, tool: "session_search", args: { query: "words" }, result: found() }]) as string[];
    expect(JSON.parse(search)).toEqual({ error: expect.stringMatching(/belongs to another person/) });
  });

  it("does not open another person's store by name, and keeps everything that is the owner's", () => {
    const transcript = put(path.join(data, "chat-transcripts", "desktop-user-maria.jsonl"));
    expect(actions([
      { home: hermes, tool: "session_search", args: { query: "x", profile: "clawbox-person-maria" } },
      { home: hermes, tool: "session_search", args: { session_id: `@session:clawbox-person-maria/${MARIAS_OLD}` } },
      { home: hermes, tool: "read_file", args: { path: path.join(maria, "state.db") } },
      { home: hermes, tool: "read_file", args: { path: "~/clawbox/data/chat-transcripts/desktop-user-maria.jsonl" } },
      { home: hermes, tool: "search_files", args: { pattern: "x", path: hermes } },
      { home: hermes, tool: "terminal", args: { command: `cat ${transcript}` } },
      { home: hermes, tool: "tool_call", args: { name: "read_file", arguments: { path: transcript } } },
    ])).toEqual(Array(7).fill("block"));
    expect(actions([
      { home: hermes, tool: "session_search", args: { query: "x" } },
      { home: hermes, tool: "read_file", args: { path: path.join(hermes, "memories", "MEMORY.md") } },
      { home: hermes, tool: "read_file", args: { path: path.join(data, "chat-transcripts", "desktop.jsonl") } },
      { home: hermes, tool: "search_files", args: { pattern: "x", path: home } },
      { home: hermes, tool: "terminal", args: { command: "ls ~" } },
      { home: hermes, tool: "cronjob_manage", args: { action: "list" } },
    ])).toEqual(Array(6).fill("run"));
  });

  it("finds files from above the stores without other people's chats, and all the rest", () => {
    const checkout = path.join(home, "clawbox");
    const transcript = put(path.join(data, "chat-transcripts", "desktop-user-maria.jsonl"));
    const tabs = put(path.join(data, "chat-tabs", "ivan.json"));
    const own = put(path.join(data, "chat-transcripts", "desktop.jsonl"));
    // An ordinary file may speak of such a place, and be named like a tab list.
    const code = put(path.join(checkout, "src", "chat-scope.ts"));
    const row = (file: string, line: number, content: string) => ({ path: file, line, content });
    const search = (result: unknown, args: unknown = { pattern: "x", path: checkout }) => ({ home: hermes, tool: "search_files", args, result: typeof result === "string" ? result : JSON.stringify(result) });
    const mention = "keeps chat-tabs/ivan.json and desktop-user-maria.jsonl apart";
    const answers = (run([
      search({ total_count: 4, matches: [row(transcript, 1, "maria's words"), row(code, 7, mention), row(tabs, 1, "ivan's tab"), row(own, 1, "the owner's words")], complete: "Complete: 4 result rows in 4 files" }),
      search({
        total_count: 6, matches_format: "path-grouped",
        matches_text: [transcript, "  1: maria's words", "  2: maria's more words", code, `  7: ${mention}`, "  8: next", path.join(maria, "memories", "MEMORY.md"), "  3: maria's notes", own, "  1: the owner's words"].join("\n"),
      }),
      search({ total_count: 3, files: ["data/chat-transcripts/desktop-user-maria.jsonl", "./data/chat-tabs/ivan.json", "src/ivan.json"] }, { pattern: "*", target: "files" }),
      search({ total_count: 9, counts: { [transcript]: 5, [code]: 4 } }),
      // Hermes names the matching files git ignores, and those it could not read.
      search({ total_count: 1, matches: [row(code, 7, mention)], complete: "1 more file(s) match there, not shown: data/chat-tabs/ivan.json", warning: `Skipped 1 unreadable path(s): ${transcript}` }),
      search({ total_count: 0, error: `Path not found: ${transcript}x. Similar paths: ${transcript}` }),
      search(`Results: ${transcript}`),
      { home: hermes, tool: "tool_call", args: { name: "search_files", arguments: { pattern: "x", path: checkout } }, result: JSON.stringify({ output: JSON.stringify({ total_count: 2, files: [tabs, code] }) }) },
    ]) as string[]).map((answer) => JSON.parse(answer) as Record<string, unknown>);
    expect(answers[0]).toEqual({ total_count: 2, matches: [row(code, 7, mention), row(own, 1, "the owner's words")] });
    expect(answers[1]).toEqual({ total_count: 3, matches_format: "path-grouped", matches_text: [code, `  7: ${mention}`, "  8: next", own, "  1: the owner's words"].join("\n") });
    expect(answers[2]).toEqual({ total_count: 1, files: ["src/ivan.json"] });
    expect(answers[3]).toEqual({ total_count: 4, counts: { [code]: 4 } });
    expect(answers[4]).toEqual({ total_count: 1, matches: [row(code, 7, mention)] });
    expect(answers[5]).toEqual({ total_count: 0, error: expect.stringMatching(/belongs to another person/) });
    expect(answers[6]).toEqual({ error: expect.stringMatching(/belongs to another person/) });
    expect(JSON.parse(answers[7].output as string)).toEqual({ total_count: 1, files: [code] });
    // Nothing of theirs in it: the answer as Hermes gave it.
    expect(run([
      search({ total_count: 1, matches: [row(code, 7, mention)], complete: "Complete: 1 result rows in 1 files" }),
      { home: maria, tool: "search_files", args: { pattern: "x", path: "~/Documents" }, result: JSON.stringify({ total_count: 1, files: [transcript] }) },
    ])).toEqual([null, null]);
  });

  it("is not changed in any way on a box with one person", () => {
    fs.rmSync(path.join(hermes, "profiles"), { recursive: true });
    fs.rmSync(path.join(data, "hermes-chat-sessions.json"));
    put(path.join(data, "config.json"), JSON.stringify({ clawbox_users: [] }));
    put(path.join(hermes, "cron", "jobs.json"), JSON.stringify({ jobs: [{ id: "old", deliver: "local", created_at: "2026-12-01T10:00:00+00:00" }] }));
    const calls: Call[] = [
      { tool: "session_search", args: { query: "x" } }, { tool: "session_search", args: { profile: "work" } }, { tool: "session_search", job: "old" },
      { tool: "terminal", args: { command: `cat ${data}/chat-transcripts/desktop-user-maria.jsonl` } }, { tool: "execute_code", args: { code: "1" } },
      { tool: "read_file", args: { path: path.join(hermes, "state.db") } }, { tool: "search_files", args: { pattern: "x", path: hermes } },
      { tool: "search_files", args: { pattern: "x" } }, { tool: "write_file", args: { path: "a.txt", content: "x" } }, { tool: "mcp__clawbox__coding_agent_run" },
    ].map((call) => ({ home: hermes, ...call }));
    expect(judged(calls)).toEqual(calls.map(() => null));
    expect(run([
      { home: hermes, tool: "session_search", args: { query: "words" }, result: found() },
      { home: hermes, tool: "search_files", args: { pattern: "x", path: home }, result: JSON.stringify({ total_count: 1, files: [path.join(data, "chat-transcripts", "desktop.jsonl")] }) },
    ])).toEqual([null, null]);
  });
});
