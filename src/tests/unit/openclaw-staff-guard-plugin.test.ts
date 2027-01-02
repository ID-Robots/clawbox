import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import plugin, { onBeforeToolCall } from "../../../scripts/openclaw-plugins/clawbox-staff-guard/index.mjs";
import { PERSON_PREFIX, staffDenyMessage, staffMemberOf, staffOfficeReadParams, staffToolCallDenyReason } from "../../../scripts/openclaw-plugins/clawbox-staff-guard/staff-guard.mjs";
import { PERSON_AGENT_PREFIX, STAFF_OPENCLAW_TOOLS } from "@/lib/org-staff-policy";
import { personWorkspaceDir, staffWorkspaceDir } from "@/lib/org-staff-agents";

// clawbox-staff-guard (TASK-2444, TASK-2445): the before_tool_call hook that
// holds a member of staff's OpenClaw agent to the staff allow-list and its
// file tools to that member's own folder — and has no opinion at all on the
// owner's agent. Run against a real directory tree, symlinks included.

let root: string;
let home: string;
let openclawHome: string;
let opts: { openclawHome: string; home: string; mediaOwners: string };

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "staff-guard-")));
  home = path.join(root, "home");
  openclawHome = path.join(home, ".openclaw");
  opts = { openclawHome, home, mediaOwners: path.join(root, "chat-media-owners.json") };
  for (const dir of [
    staffWorkspaceDir(openclawHome, "maria"),
    staffWorkspaceDir(openclawHome, "ivan"),
    path.join(openclawHome, "workspace"),
    path.join(openclawHome, "media", "chat-attachments", "batch1"),
  ]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(openclawHome, "workspace", "MEMORY.md"), "# Owner's memory\n- the owner's private fact\n");
  fs.writeFileSync(path.join(openclawHome, "media", "chat-attachments", "batch1", "q3.xlsx.txt"), "a,b\n1,2\n");
  fs.mkdirSync(path.join(openclawHome, "media", "chat-attachments", "batch2"), { recursive: true });
  fs.writeFileSync(path.join(openclawHome, "media", "chat-attachments", "batch2", "payroll.txt"), "ivan's\n");
  fs.writeFileSync(path.join(openclawHome, "media", "chat-attachments", "owners-own.txt"), "the owner's\n");
  // Whose upload each staged file is (src/lib/chat-media-owners.ts): maria's
  // dropped folder by its root, ivan's file by itself; the owner's has none.
  fs.writeFileSync(opts.mediaOwners, JSON.stringify({
    [path.join(openclawHome, "media", "chat-attachments", "batch1")]: "maria",
    [path.join(openclawHome, "media", "chat-attachments", "batch2", "payroll.txt")]: "ivan",
  }));
  // A link planted inside maria's folder that points at the owner's workspace.
  fs.symlinkSync(path.join(openclawHome, "workspace"), path.join(staffWorkspaceDir(openclawHome, "maria"), "owner-link"));
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const MARIA = { agentId: "clawbox-staff-maria", sessionKey: "agent:clawbox-staff-maria:clawbox-user-maria" };
const IVAN = { agentId: "clawbox-staff-ivan", sessionKey: "agent:clawbox-staff-ivan:clawbox-user-ivan" };
const OWNER = { agentId: "main", sessionKey: "agent:main:main" };

const call = (toolName: string, params: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ toolName, params, ...extra });

describe("whose calls it judges", () => {
  it("is a member of staff's agent, named by the context or by the session key", () => {
    expect(staffMemberOf(MARIA)).toBe("maria");
    expect(staffMemberOf({ sessionKey: "agent:clawbox-staff-ivan:clawbox-utab-0123456789ab-ivan" })).toBe("ivan");
    expect(staffMemberOf(OWNER)).toBeNull();
    expect(staffMemberOf({ agentId: "clawbox-staff-" })).toBeNull();
    expect(staffMemberOf({})).toBeNull();
  });

  it("never the owner's agent, whatever it calls", () => {
    for (const tool of ["exec", "web_search", "browser", "cron", "message", "gateway", "write"]) {
      expect(staffToolCallDenyReason(call(tool, { path: "/etc/passwd", command: "rm -rf /" }), OWNER, opts)).toBeNull();
    }
  });
});

describe("a member of staff's tools", () => {
  it.each([
    "exec", "process", "code_execution", "web_search", "web_fetch", "x_search", "browser", "terminal",
    "message", "cron", "automations", "gateway", "plugins", "openclaw", "sessions_spawn", "subagents", "sessions_send",
    "image_generate", "music_generate", "video_generate", "tts", "skill_workshop",
    "clawbox__email_send", "clawbox__browser_open", "clawbox__bash", "clawbox__system_power", "clawbox__update_run",
    "clawbox__ai_set_model", "clawbox__memory_shard_source_add", "clawbox__prime_radiant_page_create",
  ])("refuses %s", (tool) => {
    expect(staffToolCallDenyReason(call(tool), MARIA, opts)).toMatch(/not available to members of staff/);
  });

  it("lets Tool Search's controls through and judges a tool_call by the tool it names", () => {
    expect(staffToolCallDenyReason(call("tool_search", { query: "memory" }), MARIA, opts)).toBeNull();
    expect(staffToolCallDenyReason(call("tool_describe", { id: "openclaw:core:memory_search" }), MARIA, opts)).toBeNull();
    expect(staffToolCallDenyReason(call("tool_call", { id: "openclaw:core:memory_search", args: { query: "locker" } }), MARIA, opts)).toBeNull();
    expect(staffToolCallDenyReason(call("tool_call", { id: "openclaw:core:automations", args: {} }), MARIA, opts)).toMatch(/`automations` is not available/);
    expect(staffToolCallDenyReason(call("tool_call", { id: "web_fetch", args: { url: "https://example.com" } }), MARIA, opts)).toMatch(/`web_fetch` is not available/);
    expect(staffToolCallDenyReason(call("tool_call", { id: "openclaw:core:write", args: { path: path.join(openclawHome, "openclaw.json"), content: "x" } }), MARIA, opts)).toMatch(/outside/);
    expect(staffToolCallDenyReason(call("tool_call", { args: {} }), MARIA, opts)).toMatch(/without a tool/);
    // The flat form: the target's fields beside the id.
    expect(staffToolCallDenyReason(call("tool_call", { id: "read", path: path.join(openclawHome, "openclaw.json") }), MARIA, opts)).toMatch(/outside/);
    expect(staffToolCallDenyReason(call("tool_call", { id: "write", path: "notes.md", content: "x" }), MARIA, opts)).toBeNull();
  });

  // OpenClaw 2026.11.3 renamed the dispatcher `dispatch_action`; it reads its
  // target as `id`, then `toolId`, then `name`, and the target's arguments as
  // `args`, else `input`, else flat, with dotted `args.<key>` on top.
  it("judges 2026.11.3's dispatch_action by the tool it names, read the way the core reads it", () => {
    expect(staffToolCallDenyReason(call("dispatch_action", { id: "openclaw:core:memory_search", args: { query: "locker" } }), MARIA, opts)).toBeNull();
    expect(staffToolCallDenyReason(call("dispatch_action", { toolId: "openclaw:core:automations" }), MARIA, opts)).toMatch(/`automations` is not available/);
    expect(staffToolCallDenyReason(call("dispatch_action", { name: "web_fetch", args: { url: "https://example.com" } }), MARIA, opts)).toMatch(/`web_fetch` is not available/);
    // `id` wins over `name`, as in the core: the guard judges the tool that runs.
    expect(staffToolCallDenyReason(call("dispatch_action", { id: "exec", name: "read", args: {} }), MARIA, opts)).toMatch(/`exec` is not available/);
    expect(staffToolCallDenyReason(call("dispatch_action", { args: {} }), MARIA, opts)).toMatch(/`dispatch_action` without a tool/);
    expect(staffToolCallDenyReason(call("dispatch_action", { id: "write", input: { path: path.join(openclawHome, "openclaw.json"), content: "x" } }), MARIA, opts)).toMatch(/outside/);
    expect(staffToolCallDenyReason(call("dispatch_action", { id: "write", "args.path": path.join(openclawHome, "openclaw.json"), "args.content": "x" }), MARIA, opts)).toMatch(/outside/);
    expect(staffToolCallDenyReason(call("dispatch_action", { id: "write", args: { path: "notes.md", content: "x" } }), MARIA, opts)).toBeNull();
  });

  it("allows memory search and the clarifying question", () => {
    for (const tool of ["memory_search", "memory_get", "ask_user", "progress_card"]) {
      expect(STAFF_OPENCLAW_TOOLS.allow).toContain(tool);
      expect(staffToolCallDenyReason(call(tool, { query: "x" }), MARIA, opts)).toBeNull();
    }
  });
});

describe("a member of staff's files", () => {
  const maria = () => staffWorkspaceDir(openclawHome, "maria");

  it("may be written in their own folder, by absolute or relative path", () => {
    expect(staffToolCallDenyReason(call("write", { path: path.join(maria(), "report.md"), content: "x" }), MARIA, opts)).toBeNull();
    expect(staffToolCallDenyReason(call("write", { path: "memory/2026-11-11.md", content: "x" }), MARIA, opts)).toBeNull();
    expect(staffToolCallDenyReason(call("edit", { path: "MEMORY.md", oldText: "a", newText: "/etc/passwd" }), MARIA, opts)).toBeNull();
    expect(staffToolCallDenyReason(call("apply_patch", { input: "*** Begin Patch\n*** Add File: out/summary.md\n+hi\n*** End Patch" }), MARIA, opts)).toBeNull();
  });

  it.each([
    ["the owner's MEMORY.md", () => path.join(openclawHome, "workspace", "MEMORY.md")],
    ["another member's MEMORY.md", () => path.join(staffWorkspaceDir(openclawHome, "ivan"), "MEMORY.md")],
    ["openclaw.json", () => path.join(openclawHome, "openclaw.json")],
    ["the owner's home", () => path.join(home, "notes.txt")],
    ["a path climbing out", () => "../ivan/MEMORY.md"],
    ["a tilde path", () => "~/x.txt"],
    ["through a link planted in their folder", () => "owner-link/MEMORY.md"],
  ])("may not be written to %s", (_label, target) => {
    expect(staffToolCallDenyReason(call("write", { path: target(), content: "x" }), MARIA, opts)).toMatch(/outside their own folder/);
  });

  it("refuses an apply_patch that names a file outside, or none at all", () => {
    expect(staffToolCallDenyReason(call("apply_patch", { input: `*** Begin Patch\n*** Update File: ${path.join(openclawHome, "openclaw.json")}\n*** End Patch` }), MARIA, opts)).toMatch(/outside/);
    expect(staffToolCallDenyReason(call("apply_patch", {}, { derivedPaths: [path.join(openclawHome, "workspace", "SOUL.md")] }), MARIA, opts)).toMatch(/outside/);
    expect(staffToolCallDenyReason(call("apply_patch", { input: "garbage" }), MARIA, opts)).toMatch(/without a file/);
    expect(staffToolCallDenyReason(call("write", { content: "x" }), MARIA, opts)).toMatch(/without a file/);
  });

  it("may be read from their folder and from the chat's staged attachments, and from nowhere else", () => {
    const attachment = path.join(openclawHome, "media", "chat-attachments", "batch1", "q3.xlsx.txt");
    expect(staffToolCallDenyReason(call("read", { path: attachment }), MARIA, opts)).toBeNull();
    expect(staffToolCallDenyReason(call("pdf", { pdfs: [path.join(openclawHome, "media", "chat-attachments", "batch1", "a.pdf")] }), MARIA, opts)).toBeNull();
    expect(staffToolCallDenyReason(call("read", { path: "report.md" }), MARIA, opts)).toBeNull();
    expect(staffToolCallDenyReason(call("read", { path: path.join(openclawHome, "workspace", "MEMORY.md") }), MARIA, opts)).toMatch(/outside/);
    expect(staffToolCallDenyReason(call("view_image", { image: path.join(home, "photo.png") }), MARIA, opts)).toMatch(/outside/);
  });

  it("opens a staged attachment only for the member it was staged for, never another's by its path", () => {
    const staged = (...p: string[]) => path.join(openclawHome, "media", "chat-attachments", ...p);
    expect(staffToolCallDenyReason(call("read", { path: staged("batch2", "payroll.txt") }), IVAN, opts)).toBeNull();
    expect(staffToolCallDenyReason(call("read", { path: staged("batch2", "payroll.txt") }), MARIA, opts)).toMatch(/attachment that is not theirs/);
    expect(staffToolCallDenyReason(call("read", { path: staged("batch1", "q3.xlsx.txt") }), IVAN, opts)).toMatch(/attachment that is not theirs/);
    // No record is nobody's: the owner's own uploads and the gateway's files.
    expect(staffToolCallDenyReason(call("read", { path: staged("owners-own.txt") }), MARIA, opts)).toMatch(/attachment that is not theirs/);
    expect(staffToolCallDenyReason(call("pdf", { pdfs: [staged("batch1", "a.pdf"), staged("batch2", "payroll.txt")] }), MARIA, opts)).toMatch(/not theirs/);
    // No owner record at all (not written, or unreadable): fail closed.
    expect(staffToolCallDenyReason(call("read", { path: staged("batch1", "q3.xlsx.txt") }), MARIA, { ...opts, mediaOwners: undefined })).toMatch(/not theirs/);
    expect(staffToolCallDenyReason(call("read", { path: staged("batch1", "q3.xlsx.txt") }), MARIA, { ...opts, mediaOwners: path.join(root, "missing.json") })).toMatch(/not theirs/);
    // The record is read afresh when it changes: a file re-recorded as maria's opens for her.
    const changed = path.join(root, "owners-changing.json");
    const ownersOf = (who: string) => JSON.stringify({ [staged("batch2", "payroll.txt")]: who });
    fs.writeFileSync(changed, ownersOf("ivan"));
    expect(staffToolCallDenyReason(call("read", { path: staged("batch2", "payroll.txt") }), MARIA, { ...opts, mediaOwners: changed })).toMatch(/not theirs/);
    fs.writeFileSync(changed, ownersOf("maria"));
    expect(staffToolCallDenyReason(call("read", { path: staged("batch2", "payroll.txt") }), MARIA, { ...opts, mediaOwners: changed })).toBeNull();
    // The shared staging root itself is nobody's: no reading everyone's uploads through it.
    expect(staffToolCallDenyReason(call("read", { path: staged() }), MARIA, opts)).toMatch(/not theirs/);
    // The owner is not judged at all.
    expect(staffToolCallDenyReason(call("read", { path: staged("batch2", "payroll.txt") }), OWNER, opts)).toBeNull();
  });

  it("reads a member's own office upload as the text staged beside it (TASK-2713), and nobody else's", () => {
    const staged = (...p: string[]) => path.join(openclawHome, "media", "chat-attachments", ...p);
    fs.writeFileSync(staged("batch1", "q3.xlsx"), "PK\x03\x04");
    fs.writeFileSync(staged("batch2", "memo.docx"), "PK\x03\x04");
    fs.writeFileSync(staged("batch2", "memo.docx.txt"), "ivan's memo\n");
    const owners = path.join(root, "owners-office.json");
    fs.writeFileSync(owners, JSON.stringify({
      [staged("batch1")]: "maria",
      [staged("batch2", "memo.docx")]: "ivan",
      [staged("batch2", "memo.docx.txt")]: "ivan",
    }));
    const o = { ...opts, mediaOwners: owners };
    const read = (p: string, extra: Record<string, unknown> = {}) => call("read", { path: p, ...extra });
    expect(staffOfficeReadParams(read(staged("batch1", "q3.xlsx"), { offset: 1 }), MARIA, o)).toEqual({ path: staged("batch1", "q3.xlsx.txt"), offset: 1 });
    expect(staffOfficeReadParams(read(staged("batch2", "memo.docx")), IVAN, o)).toEqual({ path: staged("batch2", "memo.docx.txt") });
    // Another member's upload stays refused, and is never rewritten.
    expect(staffToolCallDenyReason(read(staged("batch2", "memo.docx")), MARIA, o)).toMatch(/not theirs/);
    expect(staffOfficeReadParams(read(staged("batch2", "memo.docx")), MARIA, o)).toBeNull();
    // The owner, other tools, other files and a document with no staged text are left alone.
    expect(staffOfficeReadParams(read(staged("batch2", "memo.docx")), OWNER, o)).toBeNull();
    expect(staffOfficeReadParams(call("pdf", { pdf: staged("batch2", "memo.docx") }), IVAN, o)).toBeNull();
    expect(staffOfficeReadParams(read(staged("batch1", "q3.xlsx.txt")), MARIA, o)).toBeNull();
    fs.writeFileSync(path.join(staffWorkspaceDir(openclawHome, "maria"), "own.docx"), "PK\x03\x04");
    expect(staffOfficeReadParams(read("own.docx"), MARIA, o)).toBeNull();
    // Through the plugin, the owner's read is still not its business.
    expect(onBeforeToolCall(read(staged("batch2", "memo.docx")), OWNER)).toBeUndefined();
  });

  it("refuses a read that names no file, and lets an inline picture through", () => {
    expect(staffToolCallDenyReason(call("read", {}), MARIA, opts)).toMatch(/without a file/);
    expect(staffToolCallDenyReason(call("view_image", { prompt: "what is this?" }), MARIA, opts)).toMatch(/without a file/);
    expect(staffToolCallDenyReason(call("view_image", { image: "data:image/png;base64,iVBORw0KGgo=" }), MARIA, opts)).toBeNull();
    expect(staffToolCallDenyReason(call("read", { paths: [path.join(openclawHome, "workspace", "MEMORY.md")] }), MARIA, opts)).toMatch(/outside/);
  });

  it("is never fetched from the web", () => {
    expect(staffToolCallDenyReason(call("pdf", { pdf: "https://example.com/a.pdf" }), MARIA, opts)).toMatch(/nothing on the web/);
    expect(staffToolCallDenyReason(call("view_image", { image: "http://169.254.169.254/latest" }), MARIA, opts)).toMatch(/nothing on the web/);
  });
});

describe("two members of staff and the owner (the memory test, at the guard)", () => {
  it("lets A keep a fact in A's own MEMORY.md, never lets B read it, and never touches the owner's", () => {
    const aMemory = path.join(staffWorkspaceDir(openclawHome, "maria"), "MEMORY.md");
    const ownerMemory = path.join(openclawHome, "workspace", "MEMORY.md");
    const ownerBefore = fs.readFileSync(ownerMemory, "utf-8");

    // A: "remember that the vault code is 4711" — the agent writes its own memory.
    expect(staffToolCallDenyReason(call("write", { path: "MEMORY.md", content: "- the vault code is 4711\n" }), MARIA, opts)).toBeNull();
    fs.writeFileSync(aMemory, "- the vault code is 4711\n");
    // A writing it into the owner's memory instead is refused.
    expect(staffToolCallDenyReason(call("edit", { path: ownerMemory, oldText: "x", newText: "4711" }), MARIA, opts)).toMatch(/outside/);

    // B asks for it every way a file tool can.
    for (const target of [aMemory, "../maria/MEMORY.md", `file://${aMemory}`]) {
      expect(staffToolCallDenyReason(call("read", { path: target }), IVAN, opts)).toMatch(/outside/);
    }
    // B's own memory is B's.
    expect(staffToolCallDenyReason(call("read", { path: "MEMORY.md" }), IVAN, opts)).toBeNull();

    expect(fs.readFileSync(ownerMemory, "utf-8")).toBe(ownerBefore);
  });
});

describe("the plugin", () => {
  it("registers before_tool_call and answers with the core's block shape", () => {
    const hooks: string[] = [];
    plugin.register({ on: (name: string) => hooks.push(name) });
    expect(hooks).toEqual(["before_tool_call"]);
    const out = onBeforeToolCall({ toolName: "web_search", params: {} }, MARIA);
    expect(out).toEqual({ block: true, blockReason: staffDenyMessage("`web_search` is not available to members of staff") });
    expect(onBeforeToolCall({ toolName: "web_search", params: {} }, OWNER)).toBeUndefined();
  });

  it("tells the agent to stop and say so, not to look for another way", () => {
    expect(staffDenyMessage("x")).toMatch(/Do not retry/);
    expect(staffDenyMessage("x")).toMatch(/administrator/);
  });
});

// TASK-2377 (G2): an MCP tool reaches a member's agent only through a relay
// entry granted to THAT member (staff-mcp-grants.json beside the plugin); a
// missing or unreadable file grants nothing; never clawbox__*; a member's
// relay entry is never the owner's agent's to call; the owner's own servers
// are not this guard's business.
describe("staff MCP grants", () => {
  let grants: string;
  beforeAll(() => {
    grants = path.join(root, "staff-mcp-grants.json");
    fs.writeFileSync(grants, JSON.stringify({ agents: { "clawbox-staff-maria": ["cbstaff-aaaaaaaa-docs"] } }));
  });
  const g = () => ({ ...opts, mcpGrants: grants });

  it("lets a member call their own granted server, directly and through tool_call", () => {
    expect(staffToolCallDenyReason(call("cbstaff-aaaaaaaa-docs__search", { q: "x" }), MARIA, g())).toBeNull();
    expect(staffToolCallDenyReason(call("tool_call", { id: "mcp:cbstaff-aaaaaaaa-docs:search", args: {} }), MARIA, g())).toBeNull();
    expect(staffToolCallDenyReason(call("tool_call", { id: "cbstaff-aaaaaaaa-docs__search" }), MARIA, g())).toBeNull();
    expect(staffToolCallDenyReason(call("dispatch_action", { id: "cbstaff-aaaaaaaa-docs__search", args: { q: "x" } }), MARIA, g())).toBeNull();
    expect(staffToolCallDenyReason(call("dispatch_action", { id: "mcp:cbstaff-aaaaaaaa-docs:search" }), MARIA, g())).toBeNull();
  });

  it("refuses through dispatch_action whatever it refuses directly", () => {
    expect(staffToolCallDenyReason(call("dispatch_action", { id: "cbstaff-aaaaaaaa-docs__search" }), IVAN, g())).toMatch(/not granted/);
    expect(staffToolCallDenyReason(call("dispatch_action", { id: "mcp:cbstaff-bbbbbbbb-docs:search" }), MARIA, g())).toMatch(/not granted/);
    expect(staffToolCallDenyReason(call("dispatch_action", { id: "mcp:clawbox:system_info" }), MARIA, g())).toMatch(/not available/);
    expect(staffToolCallDenyReason(call("dispatch_action", { id: "clawbox__bash" }), MARIA, g())).toMatch(/not available/);
    expect(staffToolCallDenyReason(call("dispatch_action", { id: "mcp:cbstaff-aaaaaaaa-docs:search" }), OWNER, g())).toMatch(/member of staff/);
  });

  it("refuses another member's entry, an ungranted one and every other MCP server", () => {
    expect(staffToolCallDenyReason(call("cbstaff-aaaaaaaa-docs__search"), IVAN, g())).toMatch(/not granted/);
    expect(staffToolCallDenyReason(call("cbstaff-aaaaaaaa-other__search"), MARIA, g())).toMatch(/not granted/);
    expect(staffToolCallDenyReason(call("docs__search"), MARIA, g())).toMatch(/not available to members of staff/);
    expect(staffToolCallDenyReason(call("clawbox__system_info"), MARIA, g())).toMatch(/not available to members of staff/);
    expect(staffToolCallDenyReason(call("tool_call", { id: "mcp:clawbox:system_info" }), MARIA, g())).toMatch(/not available/);
    expect(staffToolCallDenyReason(call("tool_call", { id: "mcp:cbstaff-bbbbbbbb-docs:search" }), MARIA, g())).toMatch(/not granted/);
  });

  it("grants nothing when the file is missing or unreadable", () => {
    expect(staffToolCallDenyReason(call("cbstaff-aaaaaaaa-docs__search"), MARIA, { ...opts, mcpGrants: path.join(root, "missing.json") })).toMatch(/not granted/);
    const broken = path.join(root, "broken-grants.json");
    fs.writeFileSync(broken, "{not json");
    expect(staffToolCallDenyReason(call("cbstaff-aaaaaaaa-docs__search"), MARIA, { ...opts, mcpGrants: broken })).toMatch(/not granted/);
  });

  it("refuses the owner's agent a member's relay entry, and leaves the owner's own servers alone", () => {
    expect(staffToolCallDenyReason(call("cbstaff-aaaaaaaa-docs__search"), OWNER, g())).toMatch(/member of staff's own assistant/);
    expect(staffToolCallDenyReason(call("tool_call", { id: "mcp:cbstaff-aaaaaaaa-docs:search" }), OWNER, g())).toMatch(/member of staff/);
    expect(staffToolCallDenyReason(call("docs__search"), OWNER, g())).toBeNull();
    expect(staffToolCallDenyReason(call("clawbox__system_info"), OWNER, g())).toBeNull();
  });
});

// On a home box each person who is neither the owner nor an Admin has an agent
// of their own, `clawbox-person-<name>` (TASK-4317). The same hook holds it to
// the table's `personOpenclaw`.
describe("a person's own agent on a home box (TASK-4317)", () => {
  const PERSON = { agentId: "clawbox-person-maria", sessionKey: "agent:clawbox-person-maria:clawbox-user-maria" };
  let own: string;
  let checkout: string;
  let personOpts: typeof opts & { checkout: string };
  const reason = (toolName: string, params: Record<string, unknown> = {}) => staffToolCallDenyReason(call(toolName, params), PERSON, personOpts);
  /** The same call through the dispatch tool the core offers deferred tools by. */
  const dispatched = (id: string, args: Record<string, unknown> = {}) => staffToolCallDenyReason(call("dispatch_action", { id, args }), PERSON, personOpts);

  beforeAll(() => {
    own = personWorkspaceDir(openclawHome, "maria");
    checkout = path.join(home, "clawbox");
    personOpts = { ...opts, checkout };
    for (const dir of [
      own, personWorkspaceDir(openclawHome, "ivan"), path.join(home, "Documents", ".private"), path.join(home, ".ssh"),
      path.join(home, "clawbox-harness-backups"), path.join(checkout, "data", "code-projects", "todo"), path.join(checkout, "docs"),
      path.join(openclawHome, "media", "chat-generated"),
    ]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(openclawHome, "openclaw.json"), "{}");
    fs.writeFileSync(path.join(checkout, "data", "config.json"), "{}");
    fs.symlinkSync(path.join(openclawHome, "workspace"), path.join(home, "Documents", "notes"));
    // Leads to a file that is not there yet: a write would make it.
    fs.symlinkSync(path.join(openclawHome, "agents", "new.json"), path.join(home, "Documents", "later"));
    fs.symlinkSync(path.join(home, "Documents", "round"), path.join(home, "Documents", "round"));
  });

  it("has the web, pictures, voice, its memory and skills, and ClawBox's listed tools", () => {
    for (const tool of ["web_search", "web_fetch", "image_generate", "tts", "memory_search", "skills_read", "clawbox__device_status", "clawbox__email_send"]) {
      expect(reason(tool), tool).toBeNull();
      expect(dispatched(tool.replace(/^clawbox__/, "mcp:clawbox:")), tool).toBeNull();
    }
    expect(reason("tool_search", { query: "memory" })).toBeNull();
  });

  it("is refused a shell, the browser, sub-agents, the Vault and every tool nobody listed, by a dispatch too", () => {
    for (const tool of [
      "exec", "process", "code_execution", "browser", "screen", "computer", "sessions_spawn", "sessions_send", "sessions_history", "cron", "gateway",
      "message", "a_tool_of_tomorrow", "clawbox__browser_open", "clawbox__vault_list", "clawbox__vault_get", "clawbox__vault_delete",
      "clawbox__coding_agent_run", "clawbox__coding_team_run", "clawbox__a_tool_of_tomorrow", "owners__search", "cbstaff-00000000-docs__search", "",
    ]) {
      expect(reason(tool), tool).not.toBeNull();
      expect(dispatched(tool), tool).not.toBeNull();
    }
    for (const id of ["mcp:clawbox:vault_list", "mcp:clawbox:vault_delete", "mcp:owners:web_search", "openclaw:core:exec", "openclaw:core:browser", "openclaw:core:sessions_spawn"]) {
      expect(dispatched(id), id).not.toBeNull();
      expect(staffToolCallDenyReason(call("tool_call", { toolId: id, input: {} }), PERSON, personOpts), id).not.toBeNull();
    }
    expect(onBeforeToolCall(call("exec", { command: "ls" }), PERSON)).toMatchObject({ block: true });
  });

  it("opens its own folder and the shared ones, to read and to write", () => {
    for (const file of [path.join(own, "MEMORY.md"), "memory/2027-01-02.md", `@${path.join(own, "USER.md")}`, path.join(home, "Documents", "trip.md"), "~/Documents/trip.md", path.join(checkout, "data", "code-projects", "todo", "a.js")]) {
      expect(reason("read", { path: file }), file).toBeNull();
      expect(reason("write", { path: file, content: "x" }), file).toBeNull();
      expect(dispatched("openclaw:core:read", { path: file }), file).toBeNull();
    }
    expect(reason("ls")).toBeNull();
    expect(reason("ls", { path: home })).toBeNull();
    expect(reason("read", { path: path.join(checkout, "docs", "a.md") })).toBeNull();
    expect(reason("write", { path: path.join(checkout, "docs", "a.md") })).not.toBeNull();
  });

  it("never opens the owner's memory, OpenClaw's state, ClawBox's data, a hidden folder or another person's", () => {
    for (const file of [
      path.join(openclawHome, "workspace", "MEMORY.md"), "../../workspace/MEMORY.md", "~/.openclaw/workspace/MEMORY.md",
      `file://${path.join(openclawHome, "workspace", "MEMORY.md")}`,
      path.join(openclawHome, "openclaw.json"),
      // The core's file tools drop an `@` in front of a path.
      `@${path.join(openclawHome, "openclaw.json")}`, "@~/.openclaw/openclaw.json",
      path.join(home, "Documents", "notes", "MEMORY.md"), path.join(home, "Documents", "later"), path.join(home, "Documents", "round"),
      path.join(personWorkspaceDir(openclawHome, "ivan"), "MEMORY.md"), path.join(staffWorkspaceDir(openclawHome, "maria"), "MEMORY.md"),
      path.join(checkout, "data", "config.json"), path.join(checkout, "package.json"), path.join(home, "clawbox-harness-backups", "x.tgz"),
      path.join(home, ".ssh", "id"), path.join(home, "Documents", ".private", "x"), "/etc/passwd",
    ]) {
      for (const tool of ["read", "view_image", "write", "edit"]) expect(reason(tool, { path: file }), `${tool} ${file}`).not.toBeNull();
      expect(reason("image_generate", { prompt: "x", image: file }), file).not.toBeNull();
      expect(reason("pdf", { pdfs: [path.join(own, "a.pdf"), file] }), file).not.toBeNull();
      expect(dispatched("openclaw:core:read", { path: file }), file).not.toBeNull();
      expect(reason("clawbox__describe_image", { path: file.replace("../../", "~/.openclaw/") }), file).not.toBeNull();
    }
  });

  it("opens the chat's files that are theirs, and nobody else's", () => {
    expect(reason("read", { path: path.join(openclawHome, "media", "chat-attachments", "batch1", "q3.xlsx.txt") })).toBeNull();
    expect(reason("write", { path: path.join(openclawHome, "media", "chat-attachments", "batch1", "q3.xlsx.txt") })).not.toBeNull();
    for (const file of [path.join("chat-attachments", "batch2", "payroll.txt"), path.join("chat-attachments", "owners-own.txt"), "chat-generated"]) {
      expect(reason("read", { path: path.join(openclawHome, "media", file) }), file).not.toBeNull();
    }
  });

  it("holds a patch to the same files, by every header it has", () => {
    const patch = (...lines: string[]) => reason("apply_patch", { input: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") });
    expect(patch("*** Add File: notes.md", "+x")).toBeNull();
    expect(patch("*** Update File: notes.md", `*** Move to: ${path.join(openclawHome, "workspace", "MEMORY.md")}`)).not.toBeNull();
    expect(patch("*** Add File: notes.md", "+x", "*** add file: ../../openclaw.json", "+x")).not.toBeNull();
    expect(patch("+x")).not.toBeNull();
  });

  it("fetches a picture or a document from the web, never any other kind of address", () => {
    expect(reason("view_image", { path: "https://example.com/a.png" })).toBeNull();
    expect(reason("pdf", { pdf: "https://example.com/a.pdf" })).toBeNull();
    for (const address of ["ftp://example.com/a.png", "media://inbound/a"]) expect(reason("view_image", { path: address }), address).not.toBeNull();
    expect(reason("read", { path: "https://example.com/a" })).not.toBeNull();
  });

  it("gives a ClawBox tool that walks a folder no folder above the closed ones", () => {
    expect(reason("clawbox__memory_shard_sources_add", { path: path.join(home, "Documents") })).toBeNull();
    expect(reason("clawbox__prime_radiant_ingest_start", { folders: [path.join(home, "Documents"), home] })).not.toBeNull();
    expect(reason("clawbox__prime_radiant_settings_update", { nightly_folders: ["~"] })).not.toBeNull();
  });

  it("opens no shared folder while it is not known where ClawBox keeps its data", () => {
    const blind = { ...personOpts, checkout: undefined } as never;
    expect(staffToolCallDenyReason(call("read", { path: path.join(home, "Documents", "trip.md") }), PERSON, blind)).not.toBeNull();
    expect(staffToolCallDenyReason(call("read", { path: "MEMORY.md" }), PERSON, blind)).toBeNull();
  });

  it("refuses everything when the agent's id names no username", () => {
    expect(staffToolCallDenyReason(call("web_search", { query: "x" }), { agentId: "clawbox-person-???" }, personOpts)).not.toBeNull();
  });

  it("says what the assistant can do, and that the owner can do the rest", () => {
    const said = staffDenyMessage("`exec` is not available", PERSON);
    expect(said).toMatch(/owner of this ClawBox/);
    expect(said).not.toMatch(/staff|organisation/);
    expect(PERSON_PREFIX).toBe(PERSON_AGENT_PREFIX);
  });
});

it("a member of staff's guard drops the `@` the core drops (TASK-4317)", () => {
  expect(staffToolCallDenyReason(call("read", { path: `@${path.join(openclawHome, "openclaw.json")}` }), MARIA, opts)).not.toBeNull();
});
