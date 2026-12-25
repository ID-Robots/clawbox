import { spawn } from "child_process";
import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAgentRole, type AgentRoleNeeds } from "@/lib/agent-roles";

// Starts real `flock` processes.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// What an uninstall keeps of an agent role (TASK-3711, src/lib/agent-role-files.ts),
// on both runtimes: the files the role or the owner made, and the templates one
// of them changed, are put in Documents/Agent roles before anything is removed.

const box = vi.hoisted(() => ({ root: "", openclaw: "", config: {} as { agents: { entries: Record<string, unknown> } }, onWithdraw: () => {}, gateway: null as null | ((method: string, params: Record<string, unknown>) => void) }));
vi.mock("@/lib/openclaw-config", () => ({
  get OPENCLAW_HOME() {
    return box.openclaw;
  },
  openclawIsAbsent: () => false,
  GatewayNotReadyError: class extends Error {},
  readConfigStrict: async () => structuredClone(box.config),
  runOpenclawConfigSetBatch: async (batch: Array<readonly string[]>) => {
    for (const [p, json] of batch) {
      const id = /^agents\.entries\["([^"]+)"\]$/.exec(p)?.[1];
      if (id) box.config.agents.entries[id] = JSON.parse(json);
      if (p === "agents.list") {
        const fewer = (box.config.agents as { list?: unknown[] }).list?.length ?? 0;
        (box.config.agents as { list?: unknown[] }).list = JSON.parse(json);
        if (JSON.parse(json).length < fewer) box.onWithdraw();
      }
    }
  },
  runOpenclawConfigUnset: async (p: string) => {
    box.onWithdraw();
    delete box.config.agents.entries[/\["([^"]+)"\]/.exec(p)![1]];
  },
}));
// The gateway cannot be asked: the config is edited instead, and nothing restarts.
vi.mock("@/lib/openclaw-gateway-ws", () => {
  class GatewayWsUnavailableError extends Error {}
  return {
    GatewayWsUnavailableError,
    GatewayRpcError: class extends Error {},
    gatewayWsCall: async (method: string, params: Record<string, unknown>) => {
      if (box.gateway) return box.gateway(method, params);
      throw new GatewayWsUnavailableError("down");
    },
  };
});
vi.mock("@/lib/config-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config-store")>()),
  get: async () => undefined,
  set: async () => undefined,
  resolveConfigRoot: () => box.root,
}));
vi.mock("@/lib/language-persona", () => ({ openclawWorkspaceDir: () => path.join(box.openclaw, "workspace") }));
vi.mock("@/lib/hermes-dashboard-control", () => ({ hermesDashboardMainPid: async () => null }));

import { installRoleOnHermes, uninstallRoleFromHermes } from "@/lib/agent-roles-hermes";
import { installRoleOnOpenclaw, uninstallRoleFromOpenclaw } from "@/lib/agent-roles-openclaw";

const ROLE_FILE = {
  id: "bookkeeping-helper",
  version: 1,
  name: "Bookkeeping helper",
  tagline: "Keeps the books.",
  description: "Records income and expenses.",
  icon: "receipt_long",
  persona: { name: "Bea", instructions: "You are Bea." },
  skills: [],
  connections: [],
  firstTask: "Record a receipt.",
};
const ROLE = parseAgentRole(ROLE_FILE).role!;
const NEEDS: AgentRoleNeeds = { skills: [], connections: [] };

let root: string;
const kept = () => path.join(root, "home", "Documents", "Agent roles");
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const NAME = () => `Bookkeeping helper ${today()}`;
/** Every path under `dir`, files only. */
const filesIn = (dir: string): string[] =>
  fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => !fs.lstatSync(path.join(dir, f)).isDirectory()).sort() : [];
const failing = (code: string) => Object.assign(new Error(code), { code });

const RUNTIMES = [
  {
    runtime: "OpenClaw",
    home: () => path.join(root, "home", ".openclaw", "roles", ROLE.id),
    install: () => installRoleOnOpenclaw(ROLE, NEEDS, []),
    uninstall: (confirmed?: string[]) => uninstallRoleFromOpenclaw(ROLE.id, confirmed),
    template: "USER.md",
    untouched: ["IDENTITY.md", "SOUL.md"],
    installed: () => ROLE_AGENT in box.config.agents.entries,
  },
  {
    runtime: "Hermes",
    home: () => path.join(root, "home", ".hermes", "profiles", ROLE_AGENT),
    install: () => installRoleOnHermes(ROLE, NEEDS, [], path.join(root, "home", ".hermes")),
    uninstall: (confirmed?: string[]) => uninstallRoleFromHermes(ROLE.id, path.join(root, "home", ".hermes"), confirmed),
    template: "SOUL.md",
    untouched: ["config.yaml"],
    installed: () => fs.existsSync(path.join(root, "home", ".hermes", "profiles", ROLE_AGENT, ".clawbox-role.json")),
  },
];
const ROLE_AGENT = `clawbox-role-${ROLE.id}`;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-roles-kept-"));
  box.root = root;
  box.onWithdraw = () => {};
  box.gateway = null;
  fs.mkdirSync(path.join(root, "config", "agent-roles"), { recursive: true });
  fs.writeFileSync(path.join(root, "config", "agent-roles", `${ROLE.id}.json`), JSON.stringify(ROLE_FILE));
  vi.stubEnv("FILES_ROOT", path.join(root, "home"));
  box.openclaw = path.join(root, "home", ".openclaw");
  box.config = { agents: { entries: { main: { workspace: path.join(box.openclaw, "workspace") } } } };
  fs.mkdirSync(path.join(box.openclaw, "workspace"), { recursive: true });
  fs.writeFileSync(path.join(box.openclaw, "workspace", "USER.md"), "# USER.md\n");
  fs.mkdirSync(path.join(root, "home", ".hermes"), { recursive: true });
  fs.writeFileSync(path.join(root, "home", ".hermes", "config.yaml"), "model: {}\n");
  fs.writeFileSync(path.join(root, "home", ".hermes", ".env"), "KEY=placeholder\n");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe.each(RUNTIMES)("uninstalling a role on $runtime", ({ runtime, home, install, uninstall, template, untouched, installed }) => {
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(home(), rel)), { recursive: true });
    fs.writeFileSync(path.join(home(), rel), text);
  };
  const madeFiles = async () => {
    await install();
    write("ledger.csv", "date,net\n2026-12-23,12.50\n");
    write("notes/receipts.md", "two receipts\n");
  };
  const answered = (folder: string) => `Documents/Agent roles/${folder}`;

  it("keeps the files the role made and the template that was changed, not the untouched ones, and removes the role", async () => {
    await madeFiles();
    fs.appendFileSync(path.join(home(), template), "The owner's fiscal year starts in April.\n");
    expect(await uninstall()).toBe(answered(NAME()));
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv", "notes/receipts.md", template].sort());
    expect(fs.readFileSync(path.join(kept(), NAME(), "ledger.csv"), "utf-8")).toBe("date,net\n2026-12-23,12.50\n");
    expect(fs.readFileSync(path.join(kept(), NAME(), template), "utf-8")).toContain("fiscal year starts in April");
    for (const name of untouched) expect(fs.existsSync(path.join(kept(), NAME(), name))).toBe(false);
    expect(fs.existsSync(home())).toBe(false);
    expect(installed()).toBe(false);
  });

  it("makes no folder when there is nothing of the role's or the owner's, also after an Update", async () => {
    await install();
    await install();
    await uninstall();
    expect(fs.existsSync(home())).toBe(false);
    expect(fs.existsSync(path.join(root, "home", "Documents", "Agent roles"))).toBe(false);
    // …while one that has something gets it: an Update does not make a changed template the install's.
    await install();
    if (template === "USER.md") fs.appendFileSync(path.join(home(), template), "changed\n");
    await install();
    write("ledger.csv", "x\n");
    await uninstall();
    expect(filesIn(path.join(kept(), NAME()))).toEqual(template === "USER.md" ? ["USER.md", "ledger.csv"] : ["ledger.csv"]);
  });

  it("an Update leaves the text the owner changed beside the new one, once, and the uninstall keeps it", async () => {
    await install();
    const soul = fs.readFileSync(path.join(home(), "SOUL.md"), "utf-8");
    for (const rule of ["First rule.\n", "Second rule.\n"]) {
      fs.appendFileSync(path.join(home(), "SOUL.md"), rule);
      await install();
      await install();
      expect(fs.readFileSync(path.join(home(), "SOUL.md"), "utf-8")).toBe(soul);
    }
    expect(filesIn(home()).filter((f) => f.includes("before update"))).toEqual(["SOUL (before update 2).md", "SOUL (before update).md"]);
    await uninstall();
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["SOUL (before update 2).md", "SOUL (before update).md"]);
    expect(fs.readFileSync(path.join(kept(), NAME(), "SOUL (before update).md"), "utf-8")).toBe(`${soul}First rule.\n`);
    expect(fs.readFileSync(path.join(kept(), NAME(), "SOUL (before update 2).md"), "utf-8")).toBe(`${soul}Second rule.\n`);
  });

  it("never follows a link: what it points at is neither kept nor touched", async () => {
    await madeFiles();
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "private.txt"), "not the role's");
    fs.symlinkSync(outside, path.join(home(), "folder-link"));
    fs.symlinkSync(path.join(outside, "private.txt"), path.join(home(), "notes", "file-link.txt"));
    await uninstall();
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv", "notes/receipts.md"]);
    expect(fs.readFileSync(path.join(outside, "private.txt"), "utf-8")).toBe("not the role's");
  });

  it("fails rather than looking behind a folder that was swapped for a link while the files were read (TASK-3935)", async () => {
    await madeFiles();
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "private.txt"), "not the role's");
    const readdir = fs.promises.readdir.bind(fs.promises);
    let swapped = false;
    vi.spyOn(fs.promises, "readdir").mockImplementation((async (dir: fs.PathLike, options?: unknown) => {
      const entries = await readdir(dir, options as never);
      if (!swapped && path.resolve(String(dir)) === home() && (options as { withFileTypes?: boolean } | undefined)?.withFileTypes) {
        swapped = true;
        fs.renameSync(path.join(home(), "notes"), path.join(root, "notes-was"));
        fs.symlinkSync(outside, path.join(home(), "notes"));
      }
      return entries;
    }) as typeof fs.promises.readdir);
    await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesNotKeptError" });
    expect(swapped).toBe(true);
    expect(installed()).toBe(true);
    expect(filesIn(kept())).toEqual([]);
    // Asked again it is a link like any other: not followed.
    await uninstall();
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv"]);
  });

  it("puts no credential, token or session store in the folder, whatever folder it is in", async () => {
    await madeFiles();
    const byName = [
      "work/.env", "work/prod.env", "work/.env.local", "work/google_token.json", "work/credentials.json", "work/api-key.txt", "client_secret_1.apps.json",
      "work/.ssh/id_ed25519", "id_rsa", "work/.config/gh/hosts.yml", "work/.netrc", "work/auth-profiles.json", "work/cookies.txt", "secrets/stripe.txt",
    ];
    byName.forEach((rel) => write(rel, "placeholder"));
    const key = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
    write("work/server.key", `${key}\nplaceholder\n`);
    write("work/deploy_key_work", `${["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" ")}\nplaceholder\n`);
    write("work/service-account.json", JSON.stringify({ type: "service_account", private_key: `${key}\nplaceholder\n` }));
    write("work/site/.git/config", "[remote \"origin\"]\n\turl = https://user:placeholder@example.com/x.git\n");
    write("work/site/.git/HEAD", "ref: refs/heads/main\n");
    // Not a secret for its name, or for what it writes about: the owner's.
    write("work/token-usage.md", "tokens used this month\n");
    write("work/design-tokens.json", "{}");
    write("work/.env.example", "API_KEY=\n");
    write("work/ssh-brief.md", `A key file starts with "${key}" and must stay private.\n`);
    // The runtime's own session stores.
    fs.mkdirSync(path.join(box.openclaw, "agents", ROLE_AGENT, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(box.openclaw, "agents", ROLE_AGENT, "sessions", "a.jsonl"), "{}");
    if (runtime === "OpenClaw") write(".openclaw/workspace-state.json", "{}");
    await uninstall([...byName, "work/deploy_key_work", "work/server.key", "work/service-account.json", "work/site/.git/config"]);
    expect(filesIn(path.join(kept(), NAME()))).toEqual([
      "ledger.csv", "notes/receipts.md", "work/.env.example", "work/design-tokens.json", "work/site/.git/HEAD", "work/ssh-brief.md", "work/token-usage.md",
    ]);
  });

  it.each([
    "credentials.csv", "tokens.json.bak", "tokens.json~", "credentials (1).json", "google_credentials-backup.json", "passwords.xlsx", "my passwords.txt",
    "passwords.md", "api_key", "prod.env.bak", ".env~", "auth.json.old", "id_rsa.bak", "secrets.yaml", "aws_credentials", "server.p12.bak", ".npmrc", "cookies.sqlite",
    "token-2026-12-23.json", "access-token.txt", "credentials/google.csv", "oauth/google.txt", "tokens/google.txt", "storage_state.json",
  ])("does not keep a credential under the name %s, nor a copy of one, and names it before it is deleted", async (name) => {
    await madeFiles();
    write(`work/${name}`, "placeholder");
    await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesToConfirmError", files: [`work/${name}`] });
    await uninstall([`work/${name}`]);
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv", "notes/receipts.md"]);
  });

  it("names every file with a credential's name or in a folder with one, never what is in it, and deletes it only once exactly those are confirmed", async () => {
    await madeFiles();
    const files = [".clients/credentials.csv", ".env.production", ".secrets/2026/bank.csv", ".tokens/google.txt", "credentials.csv", "event-sign-ins.csv", "secrets/bank.csv", "secrets/clients/2026/plan.md"];
    files.forEach((rel) => write(rel, "Ivan Ivanov,placeholder1\n"));
    const before = filesIn(home());
    for (const confirmed of [undefined, files.slice(1), [...files, "ledger.csv"]]) {
      const refusal = await uninstall(confirmed).then(() => null, (err: Error & { files?: string[] }) => err);
      expect(refusal).toMatchObject({ name: "RoleFilesToConfirmError", files });
      expect(String(refusal)).not.toContain("placeholder1");
      expect(filesIn(home())).toEqual(before);
      expect(fs.existsSync(kept())).toBe(false);
      expect(installed()).toBe(true);
    }
    expect(await uninstall(files)).toBe(answered(NAME()));
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv", "notes/receipts.md"]);
    expect(fs.existsSync(home())).toBe(false);
    for (const [line] of vi.mocked(console.log).mock.calls) expect(String(line)).not.toContain("placeholder1");
  });

  it.each<[string, string]>([
    ["config.json", JSON.stringify({ api: { access_token: "placeholder-value" } })],
    ["shop.yaml", "shop: acme\npassword: placeholder-value\n"],
    ["settings.ini.bak", "client_secret = placeholder-value\n"],
    ["wifi-password.md", "Password: placeholder-value\n"],
    ["settings.json", JSON.stringify({ smtpPassword: "abc123" })],
    ["pin.json", JSON.stringify({ user: "me", pass: "hunter" })],
    ["login.txt", "me\nabc123\n"],
    ["router.txt", "Admin\nPassword: abc123\n"],
    ["notes-shop.md", "# Shop\n\n- **API key:** `abc123def`\n"],
    [".env.example", "API_KEY=abc123def\n"],
    ["accounts.csv", "site,user,password\nshop,me,abc123\n"],
    ["db.txt", "postgres://me:abc123@db.example.com/shop\n"],
    ["deploy.sh", "export API_KEY=abc123def\n"],
    ["redis.conf", "port 6379\nrequirepass abc123\n"],
    ["mail.py", "password = 'abc123'\n"],
    ["mail-words.py", "smtp_password = \"placeholderphrase\"\n"],
    ["client.json", JSON.stringify({ headers: { Authorization: "Bearer placeholder-value-1" } })],
    ["request.txt", "GET /orders\nAuthorization: Bearer placeholder-value-1\n"],
    ["call.sh", "curl -H \"Authorization: Basic cGxhY2Vob2xkZXI=\" https://example.com\n"],
    ["brief.md", `Use ${["sk", "ant", "abcdefghijklmnopqrstuvwxyz"].join("-")} for it.\n`],
  ])("does not keep a file with a sign-in filled in, and deletes it only once it is confirmed: %s", async (name, text) => {
    await madeFiles();
    write(`work/${name}`, text);
    await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesToConfirmError", files: [`work/${name}`] });
    expect(installed()).toBe(true);
    expect(fs.readFileSync(path.join(home(), "work", name), "utf-8")).toBe(text);
    await uninstall([`work/${name}`]);
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv", "notes/receipts.md"]);
  });

  it.each<[string, string]>([
    ["how-to-rotate-an-api-key.md", "Open the console first.\n"],
    ["How to reset a password.md", "Ask the owner.\n"],
    ["token-usage.csv", "day,tokens\n"],
    ["auth.py", "password = getpass.getpass()\n"],
    ["config.json", JSON.stringify({ api_key: "SHOP_API_KEY", token: "", tokens: 1200 })],
    [".env.example", "API_KEY=your-key-here\nDB_PASSWORD=\nTOKEN=<token>\n"],
    ["recipe.md", "Secret: garlic\nPassword: required\n"],
    ["sklearn.md", "https://example.com/sk-learn-tutorial-for-beginners\n"],
    ["form.html", "<input type=\"password\" name=\"password\">\n"],
    ["deploy.sh", "export API_KEY=$1\n"],
    ["client.ts", "headers: { Authorization: `Bearer ${token}` }, labels: { password: \"Kennwort\" }, ok: password === \"placeholder\"\n"],
    ["api-notes.md", "Authorization: Bearer YOUR_TOKEN_1\nAuthorization: Basic authentication is off\nAuthorization: Bearer <token-1>\n"],
    ["who-to-ask.txt", "Password: ask the owner for it\n"],
    ["tokens/colors.json", "{}"],
    ["cookies-sales.xlsx", "x"],
    ["secretary-tasks.csv", "x"],
    ["receipts (1).csv", "x"],
    ["notes.bak", "x"],
  ])("keeps the owner's file %s, which only sounds like one", async (name, text) => {
    await madeFiles();
    write(`work/${name}`, text);
    await uninstall();
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv", "notes/receipts.md", `work/${name}`]);
  });

  it.each([["dashes", "-"], ["underscores", "_"], ["digits and letters", "f0"]])("reads a work file with a very long line of %s in no time", async (_what, part) => {
    await madeFiles();
    // Nothing here ends such a scan: a slow one holds up the whole server. 400 dashes took seconds.
    write("work/table.txt", `${part.repeat(400)}\n`);
    write("work/wide.txt", `${part.repeat(10_000)}\n`);
    const { holdsSecret } = await import("@/lib/agent-role-secrets");
    const slowest = async (name: string) => {
      const from = performance.now();
      expect(await holdsSecret(home(), `work/${name}`)).toBe(false);
      return performance.now() - from;
    };
    expect(await slowest("table.txt")).toBeLessThan(500);
    expect(await slowest("wide.txt")).toBeLessThan(500);
    await uninstall();
    expect(filesIn(path.join(kept(), NAME()))).toContain("work/wide.txt");
  });

  it.each([["double", '"'], ["single", "'"]])("reads program text with a long run of digits in a %s quote that never closes in no time, and still finds a value that does close", async (_what, quote) => {
    await madeFiles();
    write("work/data.ts", `const token = ${quote}${"1".repeat(64 * 1024)}\n`);
    write("work/login.ts", `const token = ${quote}placeholder-1${quote};\n`);
    write("work/labels.ts", `const token = ${quote}placeholder${quote};\n`);
    const { holdsSecret } = await import("@/lib/agent-role-secrets");
    const from = performance.now();
    expect(await holdsSecret(home(), "work/data.ts")).toBe(false);
    expect(performance.now() - from).toBeLessThan(500);
    expect(await holdsSecret(home(), "work/login.ts")).toBe(true);
    expect(await holdsSecret(home(), "work/labels.ts")).toBe(false);
  });

  it("refuses to delete work files for a line in them until exactly those are confirmed; a changed list is refused again", async () => {
    await madeFiles();
    write("notes/meeting.md", "# The bank\nA decision.\n- Password: placeholder1\n");
    write("scripts/import.py", "db = \"postgres://me:placeholder1@host/db\"\n");
    fs.appendFileSync(path.join(home(), template), "Password: placeholder1\n");
    write("credentials.csv", "placeholder");
    // A second name of one that is a credential by its place: both are named. One of a file that stays elsewhere is not.
    write("secrets/bank.txt", "Password: placeholder1\n");
    fs.linkSync(path.join(home(), "secrets", "bank.txt"), path.join(home(), "bank.txt"));
    write("tokens/google.txt", "Password: placeholder1\n");
    fs.linkSync(path.join(home(), "tokens", "google.txt"), path.join(home(), "google-too.txt"));
    fs.writeFileSync(path.join(root, "elsewhere.txt"), "Password: placeholder1\n");
    fs.linkSync(path.join(root, "elsewhere.txt"), path.join(home(), "elsewhere.txt"));
    fs.linkSync(path.join(root, "elsewhere.txt"), path.join(home(), "secrets", "elsewhere.txt"));
    const roster = structuredClone(box.config);
    const refusedWith = async (confirmed: string[] | undefined, files: string[]) => {
      const before = filesIn(home());
      const refusal = await uninstall(confirmed).then(() => null, (err: Error & { files?: string[] }) => err);
      expect(refusal).toMatchObject({ name: "RoleFilesToConfirmError", files });
      expect(String(refusal)).not.toContain("placeholder1");
      expect(filesIn(home())).toEqual(before);
      expect(fs.existsSync(kept())).toBe(false);
      expect(installed()).toBe(true);
      expect(box.config).toEqual(roster);
    };
    const byName = ["bank.txt", "credentials.csv", "google-too.txt", "secrets/bank.txt", "tokens/google.txt"];
    const files = ["notes/meeting.md", "scripts/import.py", template, ...byName].sort();
    await refusedWith(undefined, files);
    await refusedWith(files.slice(1), files);
    await refusedWith([...files, "ledger.csv"], files);
    // One more since they were confirmed, and another in place of one.
    write("notes/late.md", "Password: placeholder1\n");
    await refusedWith(files, [...files, "notes/late.md"].sort());
    fs.rmSync(path.join(home(), "notes", "meeting.md"));
    const now = ["notes/late.md", "scripts/import.py", template, ...byName].sort();
    await refusedWith(files, now);
    expect(await uninstall([...now].reverse())).toBe(answered(NAME()));
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv", "notes/receipts.md"]);
    expect(fs.existsSync(home())).toBe(false);
    expect(fs.readFileSync(path.join(root, "elsewhere.txt"), "utf-8")).toBe("Password: placeholder1\n");
    for (const [line] of vi.mocked(console.log).mock.calls) expect(String(line)).not.toContain("placeholder1");
  });

  it("refuses a confirmation again when none of its files is left, and goes on without one", async () => {
    await madeFiles();
    const before = filesIn(home());
    await expect(uninstall(["notes/meeting.md"])).rejects.toMatchObject({ name: "RoleFilesToConfirmError", files: [] });
    expect(filesIn(home())).toEqual(before);
    expect(fs.existsSync(kept())).toBe(false);
    expect(installed()).toBe(true);
    expect(await uninstall()).toBe(answered(NAME()));
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv", "notes/receipts.md"]);
    expect(fs.existsSync(home())).toBe(false);
  });

  it("never overwrites: a folder of that name stays, the files go to a new one", async () => {
    fs.mkdirSync(path.join(kept(), NAME()), { recursive: true });
    fs.writeFileSync(path.join(kept(), NAME(), "ledger.csv"), "last time's");
    await madeFiles();
    expect(await uninstall()).toBe(answered(`${NAME()} (2)`));
    expect(fs.readFileSync(path.join(kept(), NAME(), "ledger.csv"), "utf-8")).toBe("last time's");
    expect(filesIn(path.join(kept(), `${NAME()} (2)`))).toEqual(["ledger.csv", "notes/receipts.md"]);
  });

  it("fails and removes nothing when the folder cannot be made; asked again, it works", async () => {
    await madeFiles();
    const before = filesIn(home());
    fs.writeFileSync(path.join(root, "home", "Documents"), "not a folder");
    await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesNotKeptError" });
    expect(filesIn(home())).toEqual(before);
    expect(installed()).toBe(true);
    fs.rmSync(path.join(root, "home", "Documents"));
    expect(await uninstall()).toBe(answered(NAME()));
    expect(fs.existsSync(home())).toBe(false);
  });

  it("refuses a Documents linked to where the Files app cannot show it, and removes nothing", async () => {
    await madeFiles();
    fs.mkdirSync(path.join(root, "elsewhere"));
    fs.symlinkSync(path.join(root, "elsewhere"), path.join(root, "home", "Documents"));
    await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesNotKeptError" });
    expect(fs.existsSync(path.join(home(), "ledger.csv"))).toBe(true);
    expect(fs.readdirSync(path.join(root, "elsewhere"))).toEqual([]);
  });

  it.each([["with files to keep", true], ["with none", false]])("touches nothing in a folder Documents is linked to outside the home, %s", async (_what, made) => {
    await (made ? madeFiles() : install());
    const theirs = path.join(root, "elsewhere", "Agent roles", `.${ROLE.id}.partial`, "theirs.txt");
    fs.mkdirSync(path.dirname(theirs), { recursive: true });
    fs.writeFileSync(theirs, "not the role's");
    fs.symlinkSync(path.join(root, "elsewhere"), path.join(root, "home", "Documents"));
    if (made) await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesNotKeptError" });
    else await uninstall();
    expect(installed()).toBe(made);
    expect(fs.readFileSync(theirs, "utf-8")).toBe("not the role's");
  });

  it("never keeps a hard link to a file outside the role's folder, which stays; one inside is kept as a file of its own", async () => {
    await madeFiles();
    fs.writeFileSync(path.join(root, "outside.txt"), "not the role's");
    fs.linkSync(path.join(root, "outside.txt"), path.join(home(), "outside.txt"));
    fs.linkSync(path.join(home(), "ledger.csv"), path.join(home(), "ledger-too.csv"));
    write("work/.env", "placeholder");
    fs.linkSync(path.join(home(), "work", ".env"), path.join(home(), "harmless.txt"));
    write("credentials/shops/mail.txt", "placeholder");
    fs.linkSync(path.join(home(), "credentials", "shops", "mail.txt"), path.join(home(), "alias.txt"));
    await uninstall(["alias.txt", "credentials/shops/mail.txt", "harmless.txt", "work/.env"]);
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger-too.csv", "ledger.csv", "notes/receipts.md"]);
    expect(fs.readFileSync(path.join(root, "outside.txt"), "utf-8")).toBe("not the role's");
    expect(fs.statSync(path.join(kept(), NAME(), "ledger.csv")).nlink).toBe(1);
  });

  it("clears away only the hidden folder it made: one of the owner's beside it stays, also when the copy fails", async () => {
    await madeFiles();
    const theirs = [`.${ROLE.id}.partial`, `.${ROLE.id}.partial-theirs`].map((dir) => path.join(kept(), dir, "owner.txt"));
    for (const file of theirs) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "the owner's");
    }
    const copy = vi.spyOn(fs.promises, "copyFile").mockRejectedValue(failing("EIO"));
    await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesNotKeptError" });
    copy.mockRestore();
    expect(fs.readdirSync(kept())).toHaveLength(2);
    // Cut off: what it had half-made is noted, and goes when it is asked again.
    const rename = vi.spyOn(fs.promises, "rename").mockRejectedValue(failing("EIO"));
    const rm = vi.spyOn(fs.promises, "rm").mockRejectedValue(failing("EIO"));
    await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesNotKeptError" });
    rename.mockRestore();
    rm.mockRestore();
    expect(await uninstall()).toBe(answered(NAME()));
    for (const file of theirs) expect(fs.readFileSync(file, "utf-8")).toBe("the owner's");
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv", "notes/receipts.md"]);
  });

  it.each(["copyFile", "rename"] as const)("fails and removes nothing when the move breaks half-way (%s): no half folder is left, and asked again it works", async (step) => {
    await madeFiles();
    const before = filesIn(home());
    const real = fs.promises[step].bind(fs.promises) as (a: fs.PathLike, b: fs.PathLike) => Promise<void>;
    let broke = false;
    const spy = vi.spyOn(fs.promises, step as "rename").mockImplementation(async (from: fs.PathLike, to: fs.PathLike) => {
      const theirs = step === "copyFile" ? String(from).endsWith("receipts.md") : String(to).startsWith(kept());
      if (theirs) {
        broke = true;
        throw failing("EIO");
      }
      return real(from, to);
    });
    await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesNotKeptError" });
    expect(broke).toBe(true);
    expect(installed()).toBe(true);
    expect(filesIn(home())).toEqual(before);
    expect(filesIn(kept())).toEqual([]);
    spy.mockRestore();
    expect(await uninstall()).toBe(answered(NAME()));
    expect(fs.readdirSync(kept())).toEqual([NAME()]);
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv", "notes/receipts.md"]);
  });

  it("removes nothing when a copy did not arrive whole", async () => {
    await madeFiles();
    const copy = vi.spyOn(fs.promises, "copyFile").mockImplementation(async (_from, to) => fs.writeFileSync(to as string, "half"));
    await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesNotKeptError" });
    expect(fs.readFileSync(path.join(home(), "notes/receipts.md"), "utf-8")).toBe("two receipts\n");
    expect(filesIn(kept())).toEqual([]);
    copy.mockRestore();
    expect(await uninstall()).toBe(answered(NAME()));
    expect(fs.readFileSync(path.join(kept(), NAME(), "notes/receipts.md"), "utf-8")).toBe("two receipts\n");
  });

  it("asked again when a folder in the kept one is a link by now, puts everything into a new folder and nothing behind the link", async () => {
    await madeFiles();
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    const realRm = fs.promises.rm.bind(fs.promises);
    const rm = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
      const own = String(target);
      if (!own.includes(".tmp-") && (own === home() || own.startsWith(`${home()}${path.sep}`))) throw failing("EBUSY");
      return realRm(target, options);
    });
    await expect(uninstall()).rejects.toThrow("EBUSY");
    rm.mockRestore();
    fs.rmSync(path.join(kept(), NAME(), "notes"), { recursive: true });
    fs.symlinkSync(outside, path.join(kept(), NAME(), "notes"));
    expect(await uninstall()).toBe(answered(`${NAME()} (2)`));
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(filesIn(path.join(kept(), `${NAME()} (2)`))).toEqual(["ledger.csv", "notes/receipts.md"]);
  });

  it("finishes a removal that was cut short after the files were put aside: one folder, named again, with everything", async () => {
    await madeFiles();
    const realRm = fs.promises.rm.bind(fs.promises);
    const rm = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
      const own = String(target);
      // Not the marker's own temporary file.
      if (!own.includes(".tmp-") && (own === home() || own.startsWith(`${home()}${path.sep}`))) {
        // Some of the role's files are gone when it is cut.
        fs.rmSync(path.join(home(), "ledger.csv"), { force: true });
        throw failing("EBUSY");
      }
      return realRm(target, options);
    });
    await expect(uninstall()).rejects.toThrow("EBUSY");
    rm.mockRestore();
    expect(await uninstall()).toBe(answered(NAME()));
    expect(fs.readdirSync(kept())).toEqual([NAME()]);
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv", "notes/receipts.md"]);
    expect(fs.existsSync(home())).toBe(false);
  });

  it("a role installed again starts clean, and its next uninstall keeps only what it made since", async () => {
    await madeFiles();
    await uninstall();
    await install();
    expect(filesIn(home()).filter((f) => f.includes("ledger") || f.includes("notes"))).toEqual([]);
    write("ledger.csv", "new\n");
    expect(await uninstall()).toBe(answered(`${NAME()} (2)`));
    expect(filesIn(path.join(kept(), `${NAME()} (2)`))).toEqual(["ledger.csv"]);
  });
});

it("OpenClaw: an uninstall that cannot keep the files leaves the role in the roster", async () => {
  await installRoleOnOpenclaw(ROLE, NEEDS, []);
  fs.writeFileSync(path.join(box.openclaw, "roles", ROLE.id, "ledger.csv"), "x");
  fs.writeFileSync(path.join(root, "home", "Documents"), "not a folder");
  const before = structuredClone(box.config);
  await expect(uninstallRoleFromOpenclaw(ROLE.id)).rejects.toMatchObject({ name: "RoleFilesNotKeptError" });
  expect(box.config).toEqual(before);
});

it("OpenClaw: a role with only what the core and the install wrote is removed without a question, its sign-ins too", async () => {
  const workspace = path.join(box.openclaw, "roles", ROLE.id);
  const agent = path.join(box.openclaw, "agents", ROLE_AGENT);
  box.gateway = (method, params) => {
    if (method === "agents.delete") return void delete box.config.agents.entries[String(params.agentId)];
    box.config.agents.entries[String(params.agentId)] = { workspace: params.workspace };
    // What `agents.create` seeds, then the core's own state and its store of sign-ins and sessions.
    for (const name of ["AGENTS.md", "TOOLS.md", "IDENTITY.md"]) fs.writeFileSync(path.join(workspace, name), "Password: placeholder1\n");
  };
  await installRoleOnOpenclaw(ROLE, NEEDS, []);
  for (const file of [
    path.join(workspace, "openclaw-workspace-state.json"), path.join(workspace, ".openclaw", "credentials.json"),
    path.join(agent, "agent", "openclaw-agent.sqlite"), path.join(agent, "agent", "auth-profiles.json"), path.join(agent, "agent", "auth.json"), path.join(agent, "sessions", "sessions.json"),
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "api_key: placeholder1\n");
  }
  expect(await uninstallRoleFromOpenclaw(ROLE.id)).toBeUndefined();
  expect(fs.existsSync(kept())).toBe(false);
  expect(fs.existsSync(workspace) || fs.existsSync(agent)).toBe(false);
});

it("OpenClaw: a file that is a sign-in's by its second name in the agent's folder is named, not kept", async () => {
  await installRoleOnOpenclaw(ROLE, NEEDS, []);
  const store = path.join(box.openclaw, "agents", ROLE_AGENT, "credentials", "google.txt");
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.writeFileSync(store, "placeholder");
  fs.linkSync(store, path.join(box.openclaw, "roles", ROLE.id, "google.txt"));
  await expect(uninstallRoleFromOpenclaw(ROLE.id)).rejects.toMatchObject({ name: "RoleFilesToConfirmError", files: ["google.txt"] });
  await uninstallRoleFromOpenclaw(ROLE.id, ["google.txt"]);
  expect(fs.existsSync(kept())).toBe(false);
});

it("OpenClaw: a file the role made while it was withdrawn is kept too", async () => {
  await installRoleOnOpenclaw(ROLE, NEEDS, []);
  const workspace = path.join(box.openclaw, "roles", ROLE.id);
  fs.writeFileSync(path.join(workspace, "ledger.csv"), "x");
  box.onWithdraw = () => fs.writeFileSync(path.join(workspace, "late.csv"), "y");
  const answer = await uninstallRoleFromOpenclaw(ROLE.id);
  expect(filesIn(path.join(root, "home", answer!))).toEqual(["late.csv", "ledger.csv"]);
  expect(fs.readdirSync(kept())).toEqual([NAME()]);
});

it("OpenClaw: a file with a password line made while the role was withdrawn is asked about, the role back in the roster", async () => {
  await installRoleOnOpenclaw(ROLE, NEEDS, []);
  const workspace = path.join(box.openclaw, "roles", ROLE.id);
  fs.writeFileSync(path.join(workspace, "ledger.csv"), "x");
  const before = structuredClone(box.config);
  box.onWithdraw = () => fs.writeFileSync(path.join(workspace, "late.md"), "Password: placeholder1\n");
  await expect(uninstallRoleFromOpenclaw(ROLE.id)).rejects.toMatchObject({ name: "RoleFilesToConfirmError", files: ["late.md"] });
  expect(box.config).toEqual(before);
  expect(filesIn(workspace)).toEqual(expect.arrayContaining(["late.md", "ledger.csv"]));
  await uninstallRoleFromOpenclaw(ROLE.id, ["late.md"]);
  expect(fs.readdirSync(kept())).toEqual([NAME()]);
  expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv"]);
  expect(fs.existsSync(workspace)).toBe(false);
});

it.each(["entries", "list"] as const)("OpenClaw: when a file made while the role was withdrawn cannot be kept, the role is back in the roster (%s), and asked again there is one folder", async (shape) => {
  await installRoleOnOpenclaw(ROLE, NEEDS, []);
  if (shape === "list") {
    box.config = { agents: { list: Object.entries(box.config.agents.entries).map(([id, entry]) => ({ id, ...(entry as object) })) } } as never;
  }
  const workspace = path.join(box.openclaw, "roles", ROLE.id);
  fs.writeFileSync(path.join(workspace, "ledger.csv"), "x");
  const before = structuredClone(box.config);
  box.onWithdraw = () => {
    fs.writeFileSync(path.join(workspace, "late.csv"), "y");
    fs.appendFileSync(path.join(workspace, "ledger.csv"), " and more");
  };
  const copyFile = fs.promises.copyFile.bind(fs.promises) as (from: fs.PathLike, to: fs.PathLike, mode?: number) => Promise<void>;
  const copy = vi.spyOn(fs.promises, "copyFile").mockImplementation(async (from: fs.PathLike, to: fs.PathLike, mode?: number) => {
    if (String(from).endsWith("late.csv")) throw failing("EIO");
    return copyFile(from, to, mode);
  });
  await expect(uninstallRoleFromOpenclaw(ROLE.id)).rejects.toMatchObject({ name: "RoleFilesNotKeptError" });
  expect(box.config).toEqual(before);
  expect(fs.readFileSync(path.join(workspace, "late.csv"), "utf-8")).toBe("y");
  copy.mockRestore();
  box.onWithdraw = () => {};
  await uninstallRoleFromOpenclaw(ROLE.id);
  expect(fs.readdirSync(kept())).toEqual([NAME()]);
  expect(filesIn(path.join(kept(), NAME()))).toEqual(["late.csv", "ledger (2).csv", "ledger.csv"]);
  expect(fs.readFileSync(path.join(kept(), NAME(), "ledger (2).csv"), "utf-8")).toBe("x and more");
  expect(fs.existsSync(workspace)).toBe(false);
});

it("OpenClaw: the role is put back through the gateway that took it out, its own IDENTITY.md kept", async () => {
  await installRoleOnOpenclaw(ROLE, NEEDS, []);
  const workspace = path.join(box.openclaw, "roles", ROLE.id);
  const identity = fs.readFileSync(path.join(workspace, "IDENTITY.md"), "utf-8");
  fs.writeFileSync(path.join(workspace, "ledger.csv"), "x");
  const before = structuredClone(box.config);
  const asked: string[] = [];
  box.gateway = (method, params) => {
    asked.push(method);
    if (method === "agents.delete") {
      delete box.config.agents.entries[String(params.agentId)];
      fs.writeFileSync(path.join(workspace, "late.csv"), "y");
    } else {
      box.config.agents.entries[String(params.agentId)] = { workspace: params.workspace };
      fs.writeFileSync(path.join(workspace, "IDENTITY.md"), "the core's");
    }
  };
  const copyFile = fs.promises.copyFile.bind(fs.promises) as (from: fs.PathLike, to: fs.PathLike, mode?: number) => Promise<void>;
  vi.spyOn(fs.promises, "copyFile").mockImplementation(async (from: fs.PathLike, to: fs.PathLike, mode?: number) => {
    if (String(from).endsWith("late.csv")) throw failing("EIO");
    return copyFile(from, to, mode);
  });
  await expect(uninstallRoleFromOpenclaw(ROLE.id)).rejects.toMatchObject({ name: "RoleFilesNotKeptError" });
  expect(asked).toEqual(["agents.delete", "agents.create"]);
  expect(box.config).toEqual(before);
  expect(fs.readFileSync(path.join(workspace, "IDENTITY.md"), "utf-8")).toBe(identity);
});

it.each(["skills", "plugins"])("Hermes: a %s folder that is a link is unlinked; the links in what it points at stay, on an Update too", async (name) => {
  const hermes = path.join(root, "home", ".hermes");
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync("/dev/null", path.join(outside, "theirs"));
  const linked = path.join(hermes, "profiles", ROLE_AGENT, name);
  const linkIt = () => {
    fs.rmSync(linked, { recursive: true });
    fs.symlinkSync(outside, linked);
  };
  await installRoleOnHermes(ROLE, NEEDS, [], hermes);
  linkIt();
  await installRoleOnHermes(ROLE, NEEDS, [], hermes);
  expect(fs.readdirSync(outside)).toEqual(["theirs"]);
  linkIt();
  await uninstallRoleFromHermes(ROLE.id, hermes);
  expect(fs.existsSync(path.dirname(linked))).toBe(false);
  expect(fs.readdirSync(outside)).toEqual(["theirs"]);
});

it("OpenClaw: a file the role made while an Update ran is the role's, and is kept", async () => {
  await installRoleOnOpenclaw(ROLE, NEEDS, []);
  const workspace = path.join(box.openclaw, "roles", ROLE.id);
  const readdir = fs.promises.readdir.bind(fs.promises) as (...args: unknown[]) => Promise<string[]>;
  vi.spyOn(fs.promises, "readdir").mockImplementationOnce((async (...args: unknown[]) => {
    const names = await readdir(...args);
    fs.writeFileSync(path.join(workspace, "ledger.csv"), "written after the Update looked\n");
    return names;
  }) as never);
  await installRoleOnOpenclaw(ROLE, NEEDS, []);
  await uninstallRoleFromOpenclaw(ROLE.id);
  expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv"]);
});

it("Hermes: a role that only chatted leaves no folder: the turns its dashboard had open are Hermes' own", async () => {
  const hermes = path.join(root, "home", ".hermes");
  await installRoleOnHermes(ROLE, NEEDS, [], hermes);
  const desktop = path.join(hermes, "profiles", ROLE_AGENT, "desktop");
  fs.mkdirSync(desktop);
  fs.writeFileSync(path.join(desktop, "interrupted_turns.json"), "{}");
  fs.writeFileSync(path.join(desktop, "interrupted_turns.json.lock"), "");
  // `true`: removed, with no folder to name.
  expect(await uninstallRoleFromHermes(ROLE.id, hermes)).toBe(true);
  expect(fs.existsSync(kept())).toBe(false);
});

/** `text`, or for a lock, a socket or a process's id what Hermes writes in one. */
const orLock = (rel: string, text: string) => (/\.(lock|sock)$/.test(rel) ? "" : rel.endsWith(".pid") ? "4242\n1766\n" : text);

it("Hermes: keeps the role's memory, its jobs' output, its pictures and its own skill; never Hermes' state or a skill Hermes shipped", async () => {
  const hermes = path.join(root, "home", ".hermes");
  await installRoleOnHermes(ROLE, NEEDS, [], hermes);
  const profile = path.join(hermes, "profiles", ROLE_AGENT);
  const write = (rel: string, text = "x") => {
    fs.mkdirSync(path.dirname(path.join(profile, rel)), { recursive: true });
    fs.writeFileSync(path.join(profile, rel), text);
  };
  const theirs = [
    // Its folder is where the role works, so names like Hermes' own are the role's unless they are exactly that.
    "google_ads.csv", "gateway-notes.md", "gateway-routes.json", "gateway-costs.json", "price_cache.json", "telegram_flood_cooldown_notes.json", "expenses.log", "backups/books.csv", "tools/convert.py",
    "desktop/plan.md", "yarn.lock", "work/Cargo.lock", "work/package-lock.json",
    "memories/MEMORY.md", "memories/USER.md", "cron/output/job1/2026-12-23.md", "cache/images/chart.png", "skills/my-skill/SKILL.md", "skills/office/edited/SKILL.md", "skills/office/DESCRIPTION.md", "workspace/plan.md", "home/draft.txt",
    // Hidden, and not one Hermes writes: a project the role works on.
    ".gitignore", ".github/workflows/ci.yml", ".git/HEAD", ".git/objects/1a/602d9bd07ce5272ddaa64e21da12dbca2b8c9f", ".hermes.md", ".notes/plan.md", ".update_plan.md",
  ];
  theirs.forEach((rel) => write(rel));
  for (const rel of [
    "state.db", "state.db-wal", "sessions/20261223_101500_0a1b2c.json", "logs/agent.log", "cron/jobs.json", "cache/model_catalog.json", "gateway_state.json", "google_token.json", "auth.json.bak",
    "backups/hermes-backup-2026-12-23.zip", "webapp/session-token", "desktop/interrupted_turns.json", "desktop/interrupted_turns.json.lock",
    "auth.lock", "config.yaml.lock", "cache/images/index.json.lock", "work/.sync.lock", "work/serve.pid", "hook_outputs/s1/0123456789abcdef0123456789abcdef.txt", "shared-state.db", "gateway.parked", "gateway-connection-tokens.json", "google_chat_user_token.json",
    "memories/MEMORY.md.lock", "skills/.usage.json", "home/.gitconfig", ".hermes_history", "models_dev_cache.json",
  ]) write(rel, orLock(rel, "x"));
  write("mcp-tokens/docs.json", JSON.stringify({ access_token: "placeholder", token_type: "Bearer" }));
  write("platforms/pairing/telegram-approved.json", JSON.stringify({ 1: { user_name: "a", approved_at: 1 } }));
  // Shipped by Hermes and unchanged (tools/skills_sync.py dir_hash: md5 over each path and its bytes), and one that was changed since.
  write("skills/office/notion/SKILL.md", "shipped");
  write("skills/office/notion/scripts/run.py", "print()");
  const shipped = createHash("md5").update("SKILL.md").update("shipped").update("scripts/run.py").update("print()").digest("hex");
  write("skills/.bundled_manifest", `edited:${"0".repeat(32)}\nnotion:${shipped}\n`);
  await uninstallRoleFromHermes(ROLE.id, hermes);
  expect(filesIn(path.join(kept(), NAME()))).toEqual([...theirs].sort());
});

// Hermes keeps its own files in folders of the profile the role works in too. By what is in it, not by its name, is such a folder's file the role's.
const hermesRole = async () => {
  const hermes = path.join(root, "home", ".hermes");
  await installRoleOnHermes(ROLE, NEEDS, [], hermes);
  const profile = path.join(hermes, "profiles", ROLE_AGENT);
  return {
    profile,
    write: (rel: string, text = "date,net\n2026-12-23,12.50\n") => {
      fs.mkdirSync(path.dirname(path.join(profile, rel)), { recursive: true });
      fs.writeFileSync(path.join(profile, rel), text);
    },
    uninstall: (confirmed?: string[]) => uninstallRoleFromHermes(ROLE.id, hermes, confirmed),
  };
};
/** What Hermes writes in each folder, under the names the pinned version gives (src/lib/agent-roles-hermes.ts names the modules). */
const HEX = "0123456789abcdef0123456789abcdef";
const HERMES_WRITES = [
  "logs/agent.log.1", "logs/gateway-exit-diag.log", "logs/action-doctor.log", "logs/hermes-update.action_id", "logs/curator/20261223-101500/REPORT.md",
  "logs/update_receipts/latest.json", "logs/process-results/proc_0a1b.json", "logs/request_dump_s1_20261223_101500_1.json", "logs/subagent-timeout-sa-0-0a1b2c3d-20261223_101500.log", "logs/gateway-restart.action_id",
  "state/gateway.heartbeat", "state/rich_sent_index.json", "runtime/active_sessions.json", "runtime/active_sessions.lock", `runtime/bot_live_delivery/${HEX}.json`,
  "gateway/dead_targets.json", "gateway/discord_message_recovery.db-wal", "cron/jobs.json", "cron/executions.db-shm", "cron/ticker_heartbeat", "cron/.tick.lock",
  "desktop/interrupted_turns.json", "pending/memory/21dff388.json", `pending_messages/pending-${HEX}.json`, "pastes/paste_1_101500.txt", "pastes/pending.json",
  `hook_outputs/s1/${HEX}.txt`, "exec_spill/stdout-0123456789ab.txt", "worker-outboxes/admission-worker-1/pending.json", "moa-traces/20261223_101500_0a1b2c.jsonl",
  "spawn-trees/s1/_index.jsonl", "spawn-trees/s1/20261223T101500.json", "terminal-sessions/tty-dev-pts-3", "disk-cleanup/tracked.json", "source-checks/0123456789abcdef.json", "plugin-update-checks/last-run",
  "checkpoints/store/HEAD", "checkpoints/store/objects/1a/602d9bd07ce5272ddaa64e21da12dbca2b8c9f", "checkpoints/.last_prune", "kanban/current", "kanban/boards/shop/board.json", "kanban/logs/t_0a1b2c3d.log.1", "bot_relay/roster.json", `bot_relay/outbox/${HEX}.json`,
  "bin/uv", "gateway-service/Hermes.cmd", "bootstrap-cache/install-main.sh", "lsp/node_modules/pyright/package.json", "lsp/node_modules/pyright/README.md", "lsp/node_modules/.bin/pyright", "lsp/bin/gopls", "node_modules/.package-lock.json",
  "photon/sidecar/index.mjs", "photon/sidecar/README.md", "plugin-data/cua/state.db", "telemetry/shared_metrics/metrics.sqlite3", "sandboxes/docker/t1/home/.bash_history",
  "home/.config/gh/hosts.yml", "backups/pre-update-2026-12-23.zip", "backups/config/config.yaml.good.20261223-101500", "webapp/native-sign-in-tokens.json",
  "cache/model_catalog.json", "cache/audio/tts_20261223_101500_123456.mp3", "cache/documents/doc_0123456789ab_offer.csv", "cache/web/example.com-2dce0a4c50.md", "cache/exec/stdout-0123456789ab.txt",
  "cache/delegation/live/d1/task-0.log", "cache/spillover/call_1.txt", "cache/spillover/budget_0.txt", "cache/spillover/tool_result.txt", "cache/spillover/call_8f3a1b2c_part1.txt", "cache/spillover/functions.terminal_0_0a1b2c3d4e5f.txt", "state/gateway.loop-tick.4242.sock", "cache/scratch/hermes_kernel_z8f3bvb6/tools.py", "cache/scratch/hermes-cwd-2792f9a840ad.txt", "cache/browser/chromium/0123456789abcdef-1/Default/Cookies", "cache/scratch/tmpab12cd34.csv", "cache/uv/archive-v0/0Tz3kQ9bXv1sLm8PqWe2R/pkg/METADATA",
  "cache/scratch/hermes-dm-a1.txt", "cache/default-plugins.placed-photon", "cache/left-core-honcho.failed", "cache/vision/temp_image_01234567-89ab-cdef-0123-456789abcdef.img", "cache/video/temp_video_01234567-89ab-cdef-0123-456789abcdef.mp4", "cron/.jobs_ab12cd34.tmp",
  "audio_cache/audio_0123456789ab.ogg", "auth/google_oauth.json", "sessions/20261223_101500_0a1b2c.jsonl", "sessions/cron_1e4997bbfba1_20261223_101500.jsonl", "sessions/sessions.json",
  "state-snapshots/20261223-101500-x/state.db", "vault/vault.json.enc", "vault/vault.key",
  "platforms/pairing/_rate_limits.json", "platforms/whatsapp/session/creds.json", "whatsapp/session/pre-key-1.json", "matrix/store/crypto.db",
  "proxy/ca.key", "proxy/mappings.json", "backend_migration/env.bak", `desktop-ssh/${HEX}/backend.lock.json`,
  "bot-desktop/launcher.log", "bot-desktop/browser-profile/Default/Cookies", "browser-profile/chrome/Local State", "chrome-debug/Default/Login Data",
  "chrome-debug/ZxcvbnData/3/passwords.txt", "chrome-debug/Default/Extensions/nmmhkkegccagdldgiimedpiccmgmieda/1.0/readme.txt",
];
/** Its records in folders where the name is a server's, an account's or a chat's: told by their keys. */
const HERMES_RECORDS = {
  "mcp-tokens/docs.json": { access_token: "placeholder", token_type: "Bearer" }, "mcp-tokens/docs.client.json": { client_id: "a", redirect_uris: [] },
  "mcp-tokens/docs.meta.json": { issuer: "https://example.com", authorization_endpoint: "https://example.com/a" }, "weixin/accounts/a.json": { token: "placeholder", base_url: "https://example.com" },
  "pairing/telegram-approved.json": { 1: { user_name: "a", approved_at: 1 } }, "platforms/pairing/telegram-pending.json": {}, "platforms/pairing/slack-pending.json": { 1: { hash: "a", salt: "b", user_id: "1", created_at: 1 } },
  "google_chat_user_tokens/me.json": { refresh_token: "placeholder", token_uri: "https://example.com" }, "google_chat_user_oauth_pending/me.json": { state: "a", code_verifier: "b", redirect_uri: "https://example.com" },
  "a2a_conversations/c1.jsonl": { ts: 1, role: "user", text: "Hi", task_id: "" }, "pending/memory/20261223.json": { id: "20261223", subsystem: "memory", origin: "foreground", payload: {} },
};
/** Its folders that hold sign-ins, sessions or a browser's profile. */
const SIGN_INS = [
  "auth", "sessions", "session-exports", "a2a_conversations", "state-snapshots", "mcp-tokens", "vault", "pairing", "platforms", "matrix", "whatsapp", "whatsapp_cloud",
  "weixin", "proxy", "backend_migration", "desktop-ssh", "google_chat_user_tokens", "google_chat_user_oauth_pending", "bot-desktop", "browser-profile", "browser-profiles", "browser_profiles", "browser_auth", "chrome-debug", "webapp",
];

it.each(["pending", "logs", "state", "bin", "vault", "kanban", "whatsapp", "matrix", "proxy", "gateway", "platforms", "runtime", "notes", "desktop", "cache"])(
  "Hermes: a work file in a folder called %s is kept, or named before it is deleted",
  async (folder) => {
    const { profile, write, uninstall } = await hermesRole();
    const file = `${folder}/invoices.csv`;
    write(file);
    if (SIGN_INS.includes(folder)) {
      await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesToConfirmError", files: [file] });
      expect(fs.existsSync(path.join(profile, file))).toBe(true);
      await uninstall([file]);
      expect(fs.existsSync(kept())).toBe(false);
    } else {
      await uninstall();
      expect(filesIn(path.join(kept(), NAME()))).toEqual([file]);
    }
    expect(fs.existsSync(profile)).toBe(false);
  },
);

it("Hermes: a work file beside Hermes' own in any of its folders is kept or named; Hermes' own are neither", async () => {
  const { write, uninstall } = await hermesRole();
  HERMES_WRITES.forEach((rel) => write(rel, orLock(rel, "password: placeholder-value\n")));
  Object.entries(HERMES_RECORDS).forEach(([rel, record]) => write(rel, JSON.stringify(record)));
  const folders = [...new Set([...[...HERMES_WRITES, ...Object.keys(HERMES_RECORDS)].map((rel) => rel.split("/")[0]), "image_cache", "price_cache", "session-exports"])];
  const [named, own] = [true, false].map((signIn) => folders.filter((f) => SIGN_INS.includes(f) === signIn).map((f) => `${f}/2026/invoices.csv`).sort());
  // Also where it cannot say all it fills the folder with, and in a job's or a picture's.
  own.push("cache/generated/images/chart.png", "cache/scratch/report.xlsx", "cache/browser-use/workspace/s1/prices.csv", "sandboxes/docker/t1/workspace/plan.md", "kanban/workspaces/t1/draft.md", "cron/plan.md");
  // Nor is a name that only begins like one of Hermes' its own.
  own.push(
    "bin/hermes-export-invoices", "logs/action-invoicing.log", "logs/invoicing.action_id", "logs/update_receipts/update_invoices.json", "logs/process-results/proc_invoices.json", "logs/subagent-timeout-notes-20261223_101500.log",
    "kanban/logs/invoices.csv", "kanban/logs/sales.log", "kanban/board-exports/q4.tar.gz", "bot_relay/replies/invoices.json", "state/sales_xai_storage_notice_seen", "cron/ticker_symbols", "cron/jobs.json.csv", "cron/cancels/plan.md",
    "cache/scratch/2026/billing/plan.md", "cache/scratch/tmpinvoices.csv", "cache/scratch/npm-packages/list.txt", "cache/scratch/chart.png", "cache/terminal/run.sh", "cache/spillover/invoices.json", "cache/pruned/plan.txt", "cache/audio/tts_intro.mp3",
    "cache/uv/plan.md", "cache/uv/archive-v0/plan.md", "cache/pet-gen/cat/plan.png", "cache/connectors/shop.json", "checkpoints/store/plan.md", "checkpoints/store/objects/1a/plan.md", "lsp/node_modules/finance/plan.md", "lsp/bin/report", "photon/sidecar/plan.md", "plugin-data/shop/orders.json", "telemetry/shared_metrics/q4.csv",
    "moa-traces/plan.jsonl", "spawn-trees/2026/12-23.json", "source-checks/2026.json", "terminal-sessions/tty-notes.md", "node_modules/.notes.md", "gateway-service/start.cmd", "backups/pre-sales.zip.csv", "backups/config/config.yaml.notes",
  );
  own.push("pending/invoices/20261223.json", "pending/receipts/20250101.json", "pending/memory/20250101.json", "cache/spillover/invoices1.txt", "cache/spillover/call_invoices1.txt", "state/gateway.loop-tick.reports/2026.csv");
  own.push("pending_messages/budget.json", "logs/request_dump_notes.json", "cache/default-plugins-budget.xlsx", "cache/video/intro.mp4", "cache/scratch/hermes-plan.md", "cron/.notes.md", "desktop/interrupted_turns.notes.md");
  own.push(
    "cache/pet-gen/cat/reference-prices.csv", "cache/scratch/hermes-results/invoices.csv", "cache/scratch/hermes_results/invoices.csv", "cache/scratch/hermes_rpc/plan.md", "cache/scratch/hermes-ssh/hosts.csv",
    "kanban/kanban.db-budget", "cron/executions.db-notes", "state.db-budget.csv", "projects.db.csv", "config.yaml-notes.md",
  );
  named.push("chrome-debug/orders.txt", "browser-profile/chrome/Default/orders.pdf");
  [...named, ...own].forEach((rel) => write(rel, "date,net\n"));
  await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesToConfirmError", files: [...named].sort() });
  expect(fs.existsSync(kept())).toBe(false);
  await uninstall(named);
  expect(filesIn(path.join(kept(), NAME()))).toEqual([...own].sort());
});

it("Hermes: nothing among its sign-ins, sessions and browser profiles is ever copied, whatever it is called; what is not its own is named", async () => {
  const { profile, write, uninstall } = await hermesRole();
  const files = SIGN_INS.map((folder) => `${folder}/notes/plan.md`);
  files.push("vault/passwords.csv", "mcp-tokens/secrets/shop.txt");
  write("ledger.csv");
  // Also where only the browser's or Hermes' own names are around it, and in a profile the browser had for one use.
  files.push(
    "browser-profile/chrome/Default/finance/plan.md", "bot-desktop/browser-profile/Default/invoices.html", "chrome-debug/Default/market-research.html", "chrome-debug/Default/Finance/2026/plan.md", "chrome-debug/Default/Cache/prices.json",
    "chrome-debug/ZxcvbnData/orders.csv", "chrome-debug/Default/Extensions/list.txt", "chrome-debug/Default/sales.db", "chrome-debug/Default/invoices", "chrome-debug/Default/Cache/invoices", "chrome-debug/Default/.com.google.Chrome.notes", "chrome-debug/Default/IndexedDB/plan", "chrome-debug/Default/Search Logos/prices.csv", "chrome-debug/Crash Reports/completed/invoices.meta", "cache/browser/chromium/0123456789abcdef-1/Default/plan.md", "cache/browser/prices.csv",
    "bot-desktop/xdg/plan.md", "bot-desktop/xdg/.local-share/Trash/files/plan.xml", "sessions/q4-invoices.json", "sessions/notes.jsonl", "sessions/saved/hermes_conversation_plan.json", "mcp-tokens/invoices.json", "pairing/invoices.json",
    "platforms/pairing/invoices-pending.json", "a2a_conversations/plan.jsonl", "weixin/accounts/plan.json", "google_chat_user_tokens/plan.json", "whatsapp/session/session-plan.json", "state-snapshots/20261223-101500-x/invoices.csv", "backend_migration/legacy-plan.md",
  );
  files.push("chrome-debug/Default/Finance/2026/ledger.dat", "browser-profile/chrome/Default/Finance/2026/manifest.json", "proxy/mappings.json.rotated-20261223/invoices.csv");
  files.push("webapp/billing.csv", "webapp/index.html", "browser-profile/chrome/Default/Quarterly Report", "chrome-debug/Default/Finance/2026/Invoices", "chrome-debug/Default/Cache/Invoices");
  files.forEach((rel) => write(rel, "A plan.\n"));
  // An order with a key a sign-in has too, and a workbook with no ending.
  const others = { "mcp-tokens/orders.json": '{"order": 1, "client_id": "a"}', "google_chat_user_oauth_pending/orders.json": '{"order": 1, "state": "paid"}', "chrome-debug/Default/Budget": "PK\x03\x04\0\0" };
  Object.entries(others).forEach(([rel, text]) => write(rel, text));
  files.push(...Object.keys(others));
  // Chrome's own under a name that is not listed: a store, with no text in it.
  write("chrome-debug/Default/New Store", "SQLite format 3\0");
  write("chrome-debug/Default/New Database/Entries", "\0\x01");
  // One of them under a second name elsewhere, and a session of Hermes'.
  fs.linkSync(path.join(profile, "vault", "passwords.csv"), path.join(profile, "copy.csv"));
  write("whatsapp/session/session-1.json", "{}");
  fs.linkSync(path.join(profile, "whatsapp", "session", "session-1.json"), path.join(profile, "chat.json"));
  files.push("copy.csv", "chat.json");
  await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesToConfirmError", files: [...files].sort() });
  await uninstall(files);
  expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv"]);
});

it("Hermes: a role that chatted, ran a job, used the browser and made a picture is removed without a question, and only its own work is kept", async () => {
  const { profile, write, uninstall } = await hermesRole();
  // The files the pinned version left in a profile after exactly that.
  const left = [
    "backups/config/config.yaml.good.20261223-151044", "cache/audio/audio_b2491c9f3783.ogg", "cache/browser/chromium-records/.holders.lock", "cache/delegation/subagent-summary-0-20261223_151217_263927.txt",
    "cache/documents/doc_9bd3c740723b_invoice may.csv", "cache/exec/stdout-51f605621b2b.txt", "cache/local_endpoint_probes.json", "cache/model_catalog.json", "cache/oauth_heal_clean.json",
    "cache/openrouter_curated_catalog.json", "cache/plugin-catalog.json", "cache/plugin_toolset_keys.json", "cache/reasoning_caps.json", "cache/schema_columns.json",
    "cache/scratch/hermes_kernel_z8f3bvb6/hermes_kernel_runner.py", "cache/scratch/hermes-snap-2792f9a840ad.sh", "cache/scratch/.last_prune", "cache/scratch/uv-38912854478f33d7.lock",
    "cache/terminal-output/out-1798031479-14215-b820.log", "cache/web/example.com-2dce0a4c50.md", "channel_directory.json", "checkpoints/store/config", "checkpoints/store/HEAD",
    "checkpoints/store/hooks/pre-commit.sample", "checkpoints/store/indexes/1c6f5b82d5876ae4", "checkpoints/store/objects/1a/602d9bd07ce5272ddaa64e21da12dbca2b8c9f", "checkpoints/store/projects/1c6f5b82d5876ae4.json",
    "context_length_cache.yaml", "context_length_cache.yaml.lock", "cron/executions.db", "cron/executions.db-shm", "cron/executions.db-wal", "cron/.fire-8f6563fab0b356b2b79ecd37a92cd0c2.lock", "cron/jobs.json",
    "cron/.jobs.lock", "cron/notepad.db", "cron/ticker_heartbeat", "cron/ticker_last_success", "cron/.tick.lock", "cron/usage_audit.jsonl", "desktop/interrupted_turns.json", "gateway.lock", "gateway.pid", "gateway.sock.path",
    "gateway-starts.log", "gateway_state.json", `hook_outputs/s1/${HEX}.txt`, "log_hash_salt", "logs/agent.log", "logs/errors.log", "logs/gateway-exit-diag.log", "logs/gateway_faulthandler.log", "logs/gateway.log",
    "logs/gateway-stdio.log", "logs/scratch-prune.log", "logs/update_receipts/latest.json", `logs/update_receipts/pm_20261223T131113Z-plugin-check-14215-${HEX}.json`, "logs/update_receipts/.pm-write.lock",
    "memories/MEMORY.md.lock", "pending/memory/21dff388.json", "plugin-update-checks/last-run", "plugin-update-checks/results.json", "projects.db", "runtime/active_sessions.json", "runtime/active_sessions.lock",
    "runtime/bot_live_delivery/.lock", "skills/.bundled_manifest", ".skills_prompt_snapshot.json", ".hermes_history", ".restart_last_processed.json", ".restart_failure_counts", ".clean_shutdown", ".chat_mutes.json", ".update_check", ".update_pending.claimed.json", ".gateway-planned-stop.json", ".no-bundled-skills", ".mcp-discovery.lock", "state/dashboard_clients.heartbeat", "state.db", "state.db.fts_rebuild.lock", "state.db.quarantine.lock", "state.db-shm",
    "state.db-wal", "state/gateway.heartbeat", "state/gateway.lifecycle.json", "state-snapshots/20261223-131218-x/manifest.json", "state-snapshots/20261223-131218-x/cron/jobs.json",
    // A browser's own profile, as it lays it out.
    ...["Local State", "Last Version", "Variations", "DevToolsActivePort", "chrome_shutdown_ms.txt", "component_crx_cache/metadata.json", "Default/Cookies", "Default/Preferences", "Default/README",
      "Default/heavy_ad_intervention_opt_out.db", "Dictionaries/en-US-10-2.bdic", "optimization_guide_model_store/24/E6DC/7FDA/vocab_en-us.txt", "extensions_crx_cache/metadata.json", "WasmTtsEngine/20261221.1/offscreen.html", "Subresource Filter/Unindexed Rules/9.74.0/LICENSE.txt", "Crash Reports/settings.dat",
      "Default/Service Worker/CacheStorage/379f1cbab5b08b6fc9e08681e42d8be311441c88/index.txt", "Default/Local Storage/leveldb/000003.log", "Default/chrome_cart_db/LOG.old", "Default/Accounts Data/000005.ldb", "ZxcvbnData/3/passwords.txt",
      "Default/Extensions/nmmhkkegccagdldgiimedpiccmgmieda/1.0.0.6_0/_locales/bg/messages.json", "Default/Extensions/nmmhkkegccagdldgiimedpiccmgmieda/1.0.0.6_0/README.md",
      // And after months of use.
      ".com.google.Chrome.Local State.00bXZX", "Default/.com.google.Chrome.0EbdQC", "Default/.com.google.Chrome.Network Persistent State.a1B2c3", "Default/File System/001/t/.usage", "Default/WebStorage/12/FileSystem/t/.usage",
      "Default/IndexedDB/https_example.com_0.indexeddb.blob/1/0c/c1a", "Default/DNR Extension Rules/nmmhkkegccagdldgiimedpiccmgmieda/rules.json", "Default/Web Applications/Manifest Resources/nmmhkkegccagdldgiimedpiccmgmieda/Shortcuts Menu Icons/Monochrome/0/96.png",
      "Crash Reports/completed/0a1b2c3d-3466-41d9-930f-0123456789ab.meta", "Default/CdmStorage.db", "Default/Search Logos/dark_logo", "Default/engine_allowlist.bf", "Default/feedv2/streamdb/LOG.old",
      "Default/AccountBookmarks", "Default/BrowsingTopicsState", "Default/DownloadMetadata.bak", "Profile 1/EncryptedBookmarks2.bak"].map((f) => `bot-desktop/browser-profile/${f}`),
  ];
  left.push(
    "state.db.pre-update-emergency-20261223-101500.bak", "state.db.corrupt-1798031479", "config.yaml.good.20261223-151044", "auth.json.corrupt", "kanban/kanban.db.corrupt.0123456789abcdef.bak", "cache/pet-gen/0a1b2c3d4e5f/reference.png",
    "cache/scratch/hermes-results/toolu_01AbCdEfGhIjKlMnOpQrStUv.txt", "cache/scratch/hermes_rpc/req_000001", "cache/scratch/hermes_rpc/res_000001.tmp", "cache/scratch/hermes-ssh/0123456789abcdef.sock", "proxy/mappings.json.rotated-20261223T101500",
  );
  left.forEach((rel) => write(rel, orLock(rel, "api_key: placeholder-value\n")));
  write("runtime/worker.pid", '{"kind": "worker", "pid": 4242}');
  write("bot-desktop/browser-profile/NewComponent/7/manifest.json", '{"manifest_version": 2, "name": "api_key: placeholder-value"}');
  const work = ["cache/generated/images/image_20261223_151216_bf6e10ee.png", "cron/output/1e4997bbfba1/2026-12-23_15-12-14.md", "memories/MEMORY.md"];
  work.forEach((rel) => write(rel, "The owner likes tea.\n"));
  expect(await uninstall()).toBe(`Documents/Agent roles/${NAME()}`);
  expect(filesIn(path.join(kept(), NAME()))).toEqual(work);
  expect(fs.existsSync(profile)).toBe(false);
});

// Hermes' gateway runs the jobs of every profile, whether or not the role's chat has a turn, and marks each run in
// `cron/jobs.json` (`fire_claim`, renewed every minute) from before it starts until after its output is written (TASK-3935).
const jobsFile = (claimedMsAgo: number | null, more: object = {}) =>
  JSON.stringify({ jobs: [{ id: "1e4997bbfba1", fire_claim: claimedMsAgo === null ? null : { at: new Date(Date.now() - claimedMsAgo).toISOString(), by: "box:1" }, ...more }] });
const OUTPUT = "cron/output/1e4997bbfba1/2026-12-25_15-12-14.md";

it("Hermes: while a job of the role runs nothing is removed; asked again once it ended, what it wrote is kept", async () => {
  const { profile, write, uninstall } = await hermesRole();
  write("cron/jobs.json", jobsFile(30_000));
  await expect(uninstall()).rejects.toMatchObject({ name: "RoleJobRunningError" });
  expect(fs.existsSync(path.join(profile, ".clawbox-role.json"))).toBe(true);
  expect(fs.existsSync(kept())).toBe(false);
  write(OUTPUT, "The report.\n");
  write("cron/jobs.json", jobsFile(null, { last_status: "ok" }));
  expect(await uninstall()).toBe(`Documents/Agent roles/${NAME()}`);
  expect(filesIn(path.join(kept(), NAME()))).toEqual([OUTPUT]);
  expect(fs.existsSync(profile)).toBe(false);
});

it.each([["idle", null], ["running", 30_000]] as const)("Hermes: a cron folder that is a link goes as a link, what is behind it (%s) stays (TASK-3935)", async (_state, claimed) => {
  const { profile, uninstall } = await hermesRole();
  const other = path.join(box.root, "other-cron");
  fs.mkdirSync(other, { recursive: true });
  const jobs = jobsFile(claimed);
  fs.writeFileSync(path.join(other, "jobs.json"), jobs);
  fs.rmSync(path.join(profile, "cron"), { recursive: true, force: true });
  fs.symlinkSync(other, path.join(profile, "cron"));
  expect(await uninstall()).toBe(true);
  expect(fs.existsSync(profile)).toBe(false);
  expect(fs.readdirSync(other)).toEqual(["jobs.json"]);
  expect(fs.readFileSync(path.join(other, "jobs.json"), "utf-8")).toBe(jobs);
});

it("Hermes: jobs that cannot be read stop the uninstall by name, before anything is removed (TASK-3935)", async () => {
  const { profile, write, uninstall } = await hermesRole();
  write("cron/jobs.json", jobsFile(null));
  const readFile = fs.promises.readFile.bind(fs.promises);
  const unreadable = vi.spyOn(fs.promises, "readFile").mockImplementation((async (file: string, ...rest: []) => {
    if (String(file).endsWith("cron/jobs.json")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return readFile(file, ...rest);
  }) as typeof fs.promises.readFile);
  await expect(uninstall()).rejects.toMatchObject({ name: "RoleJobsNotReadError" });
  unreadable.mockRestore();
  expect(fs.existsSync(path.join(profile, "cron", "jobs.json"))).toBe(true);
  expect(fs.existsSync(path.join(profile, ".clawbox-role.json"))).toBe(true);
  expect(await uninstall()).toBe(true);
});

it("Hermes: jobs that vanish after the last look at them do not stop the uninstall (TASK-3935)", async () => {
  const { profile, write, uninstall } = await hermesRole();
  write("cron/jobs.json", jobsFile(null));
  const hermes = spawn("flock", [path.join(profile, "cron", ".jobs.lock"), "sh", "-c", "echo held; cat > /dev/null"], { stdio: ["pipe", "pipe", "ignore"] });
  await new Promise((resolve) => hermes.stdout.once("data", resolve));
  const removal = uninstall();
  await new Promise((resolve) => setTimeout(resolve, 500));
  fs.rmSync(path.join(profile, "cron", "jobs.json"));
  hermes.stdin.end();
  expect(await removal).toBe(true);
  expect(fs.existsSync(profile)).toBe(false);
});

it("Hermes: a run that died without an end does not hold the role", async () => {
  const { profile, write, uninstall } = await hermesRole();
  write("cron/jobs.json", jobsFile(10 * 60_000));
  expect(await uninstall()).toBe(true);
  expect(fs.existsSync(profile)).toBe(false);
});

it("Hermes: what a job writes while the role's files are being put aside is kept too", async () => {
  const { profile, write, uninstall } = await hermesRole();
  write("cron/jobs.json", jobsFile(null));
  write("memories/MEMORY.md", "The owner likes tea.\n");
  const rename = fs.promises.rename.bind(fs.promises);
  let ran = false;
  vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
    await rename(from, to);
    // The files have just got their final folder: a short job starts and ends now.
    if (ran || path.dirname(String(to)) !== kept()) return;
    ran = true;
    write(OUTPUT, "The report.\n");
    write("cron/jobs.json", jobsFile(null, { last_status: "ok" }));
  });
  expect(await uninstall()).toBe(`Documents/Agent roles/${NAME()}`);
  expect(ran).toBe(true);
  expect(filesIn(path.join(kept(), NAME()))).toEqual([OUTPUT, "memories/MEMORY.md"]);
  expect(fs.existsSync(profile)).toBe(false);
});

it("Hermes: a job that runs after the last look at the jobs, before they are removed, keeps its output (TASK-3935)", async () => {
  const { profile, write, uninstall } = await hermesRole();
  write("cron/jobs.json", jobsFile(null, { name: "Отчет" }));
  // Hermes holds its lock while it marks the run: the uninstall comes to it in the middle of that.
  const lock = path.join(profile, "cron", ".jobs.lock");
  const hermes = spawn("flock", [lock, "sh", "-c", "echo held; cat > /dev/null"], { stdio: ["pipe", "pipe", "ignore"] });
  await new Promise((resolve) => hermes.stdout.once("data", resolve));
  const removal = uninstall();
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(fs.existsSync(path.join(profile, "cron", "jobs.json"))).toBe(true);
  write(OUTPUT, "The report.\n");
  write("cron/jobs.json", jobsFile(null, { name: "Отчет", last_status: "ok" }));
  hermes.stdin.end();
  expect(await removal).toBe(`Documents/Agent roles/${NAME()}`);
  expect(filesIn(path.join(kept(), NAME()))).toEqual([OUTPUT]);
  expect(fs.existsSync(profile)).toBe(false);
});

it("Hermes: the sign-ins it keeps in a profile raise no question; a file of the role's that is only called like one does", async () => {
  const { profile, write, uninstall } = await hermesRole();
  // hermes_cli/profiles.py `PROFILE_CREDENTIAL_PATHS`, with the copies their modules leave.
  const stores = [
    ".env", ".env.bak-20261223", ".env_0a1b2c3d.tmp", ".op.env", ".anthropic_oauth.json", ".copilot_jwt.json", ".room-link-grant-secret", "auth.json", "auth.json.corrupt", "auth/google_oauth.json", "npmrc",
    "google_token.json", "google_client_secret.json", "google_oauth_pending.json", "google_token.tmp.4242.0a1b2c3d", "google_chat_user_token.json", "google_chat_user_client_secret.json", "google_chat_user_oauth_pending.json",
    "slack_tokens.json", "honcho.json", "mem0.json", "webhook_subscriptions.json", "gateway-connections.json", "gateway-connection-tokens.json", "photon-sidecar.json", "bws_cache.json", "bws_cache.enc.json", "op_cache.json",
    "workspace/meetings/node_token.json", "proxy/management.token", "proxy/iron-proxy.nonce", "proxy/ca.key", "webapp/session-token", "vault/vault.key", "home/.netrc", "home/.ssh/id_ed25519", "home/.aws/credentials",
  ];
  // The install's links: a tool that writes one anew leaves a file.
  for (const link of [".env", "auth.json"]) fs.unlinkSync(path.join(profile, link));
  stores.forEach((rel) => write(rel, "api_key: placeholder1\n"));
  for (const name of ["docs.client.json", "docs.client.json.bak"]) write(`mcp-tokens/${name}`, JSON.stringify({ client_id: "a", redirect_uris: [] }));
  // A hidden file that is not called after one is not opened.
  write(".hermes_history", "");
  fs.chmodSync(path.join(profile, ".hermes_history"), 0);
  const before = filesIn(profile);
  const files = [".credentials.csv", "google_token.json.csv", "google_tokens.csv", "workspace/meetings/sign-ins.csv"];
  files.forEach((rel) => write(rel, "Ivan Ivanov\n"));
  await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesToConfirmError", files });
  files.forEach((rel) => fs.rmSync(path.join(profile, rel)));
  expect(filesIn(profile)).toEqual(before);
  expect(await uninstall()).toBe(true);
  expect(fs.existsSync(kept())).toBe(false);
  expect(fs.existsSync(profile)).toBe(false);
});

const ID22 = "4LgfljfTmvKwrB-vPyIzU";
it("Hermes: a hidden or visible work file in home/ or skills/ is kept, or named before it is deleted; what Hermes and the tools write there is neither", async () => {
  const { write, uninstall } = await hermesRole();
  const own = [
    "home/.notes.txt", "home/.notes.lock", "notes/plan.md.lock", "notes/walk.pid", "home/.project/plan.md", "home/.local/bin/import.sh", "home/.cache/plan.md", "home/.npm/plan.md", "home/visible.txt", "sandboxes/docker/t1/home/.notes.txt",
    "skills/.drafts/idea.md", "skills/.notes.md", "skills/.drafts/DESCRIPTION.md", "skills/.git/HEAD", "skills/.hub/plan.md", "skills/.hub/index-cache/plan.json", "skills/.hub/quarantine/plan.md", "skills/.locks/plan.md", "skills/.curator_backups/plan.md",
    // A skill of the role's that Hermes only moved away.
    "skills/.archive/invoices/SKILL.md", "skills/.restore-backups/official-optional-20261223-101500/office/invoices/SKILL.md", ".curator_backups/plan.md",
    // Called, or put, much like what Hermes or a tool keeps there.
    "home/work/requirements.prod.lock", "home/work/.sync.lock", "home/work/serve.pid", "work/requirements.prod.lock", "home/work/__pycache__/budget.csv", "sandboxes/docker/t1/home/work/requirements.prod.lock",
    "home/.cache/uv/reports-v1/budget.csv", "home/.cache/uv/wheels-v5/budget.csv", "home/.cache/uv/simple-v16/pypi/budget.csv", "home/.cache/uv/environments-v2/shop/budget.csv", "home/.cache/uv/sdists-v9/pypi/shop/1.0/src/budget.csv",
    `home/.cache/uv/archive-v0/${ID22}/budget.csv`, `home/.cache/uv/archive-v0/${ID22}/six.dist-info/budget.csv`, "home/.local/lib/python3.12/site-packages/budget.csv", "home/.local/lib/python3.12/site-packages/six/budget.csv",
    "home/.cache/pip/http/budget.csv", "home/.cache/pip/wheels/budget.csv", "home/.cache/pip/selfcheck/budget.csv", "home/.npm/_cacache/tmp/budget.csv", "home/.npm/_cacache/content-v2/budget.csv", "home/.npm/_prebuilds/budget.csv",
    "home/.npm/_npx/8f497369b2d6166e/budget.csv", "home/.npm/_npx/8f497369b2d6166e/node_modules/invoices/budget.csv", "home/.cache/pnpm/v3/budget.csv", "home/.cache/pnpm/metadata/budget.json", "home/.cache/pnpm/dlx/budget.csv", "home/.cache/node-gyp/24.0.0/budget.csv",
    "home/.cache/node/corepack/v1/budget.csv", "home/.cache/ms-playwright/chromium-1200/budget.csv", "home/.cache/ms-playwright/.links/budget.csv", "home/.cache/huggingface/hub/budget.csv", "home/.cache/huggingface/datasets/sales/budget.csv", "home/.cache/huggingface/hub/models--acme--shop/snapshots/budget.csv",
    "home/.cache/gh/2026/budget.csv", "home/.cargo/registry/budget.csv", "home/.cargo/git/db/budget.csv", "home/.rustup/toolchains/budget.csv", "home/.rustup/update-hashes/budget.csv", "home/.bun/install/cache/budget.csv", "home/.bun/install/global/budget.csv",
    "skills/.drafts/api/requirements.dev.lock", "skills/my-skill/uv.dev.lock", "skills/custom/DESCRIPTION.md", "skills/apple/DESCRIPTION.md", "skills/office/DESCRIPTION.md", "skills/my-skill/__pycache__/budget.csv", "skills/.locks/plan.dev.lock",
    "skills/.hub/index-cache/my_project_notes.json", "skills/.hub/index-cache/clawhub_search_notes.json", "skills/.hub/index-cache/my_order_list.json", "skills/.hub/quarantine/invoices-20261223/invoices/budget.csv",
    // What Hermes shipped, with a file of the role's in it, is the role's as a whole.
    "skills/office/slides/__pycache__/budget.csv", "skills/office/slides/SKILL.md",
  ];
  // Taken for a credential, or among the settings and sign-ins of a tool and not clearly one of its files.
  const named = [
    "home/.secrets/shop.txt", "home/.env", "home/.bashrc", "home/.config/notes.md", "home/.config/gh/plan.md", "home/.ssh/hosts.csv", "home/.ssh/config", "home/.ssh/authorized_keys", "home/.pgpass", "home/.pypirc", "home/.config/himalaya/config.toml", "home/.aws/plan.md", "home/.local/share/ideas/plan.md", "home/.config/google-chrome/Default/plan.md",
    "sandboxes/docker/t1/home/.config/plan.md", "skills/.drafts/token.txt",
    "home/.local/share/uv/tools/shop/budget.csv", "home/.local/share/uv/python/budget.csv", "home/.local/share/pnpm/global/5/budget.csv", "home/.local/share/pnpm/store/v10/budget.csv", "home/.config/notes.dev.lock",
  ];
  [...own, ...named].forEach((rel) => write(rel, "my own work\n"));
  write("skills/.hub/index-cache/my_order_list.json", '[{"name": "Ivan Ivanov", "source": "shop"}]');
  for (const rel of [
    "home/.gitconfig", "home/.bash_history", "home/.config/gh/hosts.yml", "home/.config/gcloud/configurations/config_default", "home/.config/google-chrome/Default/Cookies", "home/.ssh/known_hosts", "home/.gnupg/pubring.kbx", "home/.gnupg/pubring.db.lock",
    // As npm, pip, uv, pnpm and the others left them.
    `home/.npm/_cacache/index-v5/00/ee/${HEX}`, `home/.npm/_cacache/content-v2/sha512/06/ba/${HEX}${HEX}`, "home/.npm/_npx/8f497369b2d6166e/package.json", "home/.npm/_npx/8f497369b2d6166e/package-lock.json", "home/.npm/_npx/8f497369b2d6166e/node_modules/.package-lock.json", "home/.npm/_npx/8f497369b2d6166e/node_modules/yargs/package.json", "home/.npm/_npx/8f497369b2d6166e/node_modules/yargs/README.md", "home/.npm/_npx/8f497369b2d6166e/node_modules/@acme/shop/package.json",
    "home/.npm/_logs/2026-12-23T10_15_00_123Z-debug-0.log", "home/.npm/_update-notifier-last-checked", `home/.cache/pip/http-v2/0/a/b/c/d/${HEX}.body`, `home/.cache/pip/wheels/0a/1b/2c/${HEX}/six-1.17.0-py2.py3-none-any.whl`, `home/.cache/pip/selfcheck/${HEX}`,
    "home/.cache/uv/CACHEDIR.TAG", "home/.cache/uv/.gitignore", "home/.cache/uv/interpreter-v4/b8a8b90f79c28ad9/1fad84fdec3c11b2.msgpack", "home/.cache/uv/sdists-v9/.git", "home/.cache/uv/sdists-v9/pypi/docopt/0.6.2/.lock", "home/.cache/uv/sdists-v9/pypi/docopt/0.6.2/revision.http",
    `home/.cache/uv/sdists-v9/pypi/docopt/0.6.2/${ID22}/metadata.msgpack`, `home/.cache/uv/sdists-v9/pypi/docopt/0.6.2/${ID22}/docopt-0.6.2-py2.py3-none-any.whl`, `home/.cache/uv/sdists-v9/pypi/docopt/0.6.2/${ID22}/src/PKG-INFO`, `home/.cache/uv/sdists-v9/pypi/docopt/0.6.2/${ID22}/src/examples/git/git.py`,
    "home/.cache/uv/wheels-v5/pypi/six/1.17.0-py2.py3-none-any.http", "home/.cache/uv/wheels-v5/pypi/setuptools/84.2.1-py3-none-any.msgpack", "sandboxes/docker/t1/home/.cache/uv/simple-v16/pypi/six.rkyv",
    `home/.cache/uv/archive-v0/${ID22}/six.py`, `home/.cache/uv/archive-v0/${ID22}/six.dist-info/METADATA`, "home/.local/lib/python3.12/site-packages/six.py", "home/.local/lib/python3.12/site-packages/six/data,1.csv", "home/.local/lib/python3.12/site-packages/six.dist-info/INSTALLER", "home/.local/lib/python3.12/site-packages/__pycache__/six.cpython-312.pyc", "home/.local/bin/six",
    "home/.local/share/uv/tools/.lock", "home/.local/share/uv/tools/cowsay/pyvenv.cfg", "home/.local/share/uv/tools/cowsay/uv-receipt.toml", "home/.local/share/uv/tools/cowsay/bin/activate", "home/.local/share/uv/tools/cowsay/bin/cowsay", "home/.local/share/uv/tools/cowsay/lib/python3.12/site-packages/cowsay/main.py", "home/.local/share/uv/python/cpython-3.12.1-linux-aarch64-gnu/bin/python3", "home/.local/share/uv/python/cpython-3.12.1-linux-aarch64-gnu/lib/python3.12/os.py",
    `home/.local/share/pnpm/store/v10/files/0a/${HEX}${HEX}-exec`, "home/.cache/pnpm/metadata-v1.3/registry.npmjs.org/left-pad.json", "home/.cache/node-gyp/22.1.0/installVersion", "home/.cache/node-gyp/22.1.0/include/node/v8.h", "home/.cache/ms-playwright/chromium-1100/INSTALLATION_COMPLETE", "home/.cache/ms-playwright/chromium-1100/chrome-linux/chrome",
    `home/.cache/huggingface/hub/models--acme--shop/blobs/${HEX}${HEX}`, "home/.cache/huggingface/hub/models--acme--shop/refs/main", "home/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/libc-0.2.1/.cargo-ok", "home/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/libc-0.2.1/README.md", "home/.cargo/registry/cache/index.crates.io-1949cf8c6b5b557f/libc-0.2.1.crate",
    "skills/.bundled_manifest", "skills/.bundled_manifest_ab12cd34.tmp", "skills/.usage.json", "skills/.usage.json.lock", "skills/.curator_state", "skills/.curator_suppressed", "skills/.curator_ledger.jsonl", "skills/.curator_ledger.jsonl.trim.tmp",
    `skills/.locks/${HEX}${HEX}.lock`, "skills/.locks/ledger.lock", "skills/.locks/curator-run", "skills/.locks/curator-run.guard", "skills/.curator_backups/2026-12-23T10-15-00Z/skills.tar.gz", "skills/.curator_backups/2026-12-23T10-15-00Z-01/manifest.json",
    "skills/.hub/lock.json", "skills/.hub/lock.json.lock", "skills/.hub/install.lock", "skills/.hub/taps.json", "skills/.hub/audit.log", "skills/.hub/.ignore", `skills/.hub/scan-cache/${HEX}${HEX}-0123456789abcdef.json`,
    ...["hermes-index", "lobehub_index", "browse_sh_catalog", "official_optional_dirs", "clawhub_catalog_v1", `clawhub_search_listing_v1_${HEX}_20`, `clawhub_search_catalog_v1_${HEX}`, "skills_sh_sitemap_v1", "skills_sh_featured", `skills_sh_search_${HEX}`, `skills_sh_detail_${HEX}`, `well_known_index_${HEX}`].map((key) => `skills/.hub/index-cache/${key}.json`),
    "skills/.hub/quarantine/notion-ab12cd34/notion/SKILL.md", "skills/.hub/quarantine/notion-ab12cd34/notion/scripts/run.py", `.curator_backups/blobs/${HEX}${HEX}`,
  ]) write(rel, orLock(rel, "api_key: placeholder-value\n"));
  // The list of its files that comes with every Python package.
  write(`home/.cache/uv/archive-v0/${ID22}/six.dist-info/RECORD`, "six.py,sha256=a,1\nsix.dist-info/METADATA,,\nsix.dist-info/RECORD,,\n");
  write("home/.local/lib/python3.12/site-packages/six.dist-info/RECORD", 'six.py,sha256=a,1\r\n"six/data,1.csv",sha256=a,1\r\n../../../bin/six,sha256=a,1\r\n');
  write("home/.local/share/uv/tools/cowsay/lib/python3.12/site-packages/cowsay.dist-info/RECORD", "cowsay/main.py,sha256=a,1\n../../../bin/cowsay,sha256=a,1\n");
  // The listing of a repository's skills, by what is in it: its name has the repository's.
  write("skills/.hub/index-cache/acme_skills_skills_.json", '[{"name": "a", "description": "api_key: placeholder-value", "source": "github", "identifier": "acme/skills/a", "trust_level": "community"}]');
  // One Hermes shipped, unchanged, that it moved away, and another in use, in a category the role wrote the text of.
  write("skills/.archive/notion/SKILL.md", "shipped");
  write("skills/office/excel/SKILL.md", "shipped");
  write("skills/office/excel/__pycache__/run.cpython-312.pyc", "\0");
  write("skills/office/slides/SKILL.md", "shipped");
  write("skills/.bundled_manifest", `notion:${createHash("md5").update("SKILL.md").update("shipped").digest("hex")}\n`);
  await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesToConfirmError", files: [...named].sort() });
  expect(fs.existsSync(kept())).toBe(false);
  await uninstall(named);
  expect(filesIn(path.join(kept(), NAME()))).toEqual([...own].sort());
});

it("Hermes: the text of a skill category is its own only while it is the one the installed Hermes ships", async () => {
  const { write, uninstall } = await hermesRole();
  const shipped = path.join(root, "home", ".hermes", "hermes-agent", "skills");
  for (const category of ["apple", "email"]) {
    fs.mkdirSync(path.join(shipped, category), { recursive: true });
    fs.writeFileSync(path.join(shipped, category, "DESCRIPTION.md"), "shipped\n");
  }
  write("skills/apple/DESCRIPTION.md", "shipped\n");
  write("skills/email/DESCRIPTION.md", "How the owner sorts the mail.\n");
  // One Hermes ships no text for, though a skill it shipped is in it.
  write("skills/office/DESCRIPTION.md", "How the owner files the papers.\n");
  write("skills/office/notion/SKILL.md", "shipped");
  write("skills/.bundled_manifest", `notion:${createHash("md5").update("SKILL.md").update("shipped").digest("hex")}\n`);
  write("skills/shop/DESCRIPTION.md", "password: placeholder-value\n");
  await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesToConfirmError", files: ["skills/shop/DESCRIPTION.md"] });
  await uninstall(["skills/shop/DESCRIPTION.md"]);
  expect(filesIn(path.join(kept(), NAME()))).toEqual(["skills/email/DESCRIPTION.md", "skills/office/DESCRIPTION.md"]);
});

it("Hermes: a package npm put in the profile is not kept, another file in node_modules is", async () => {
  const { write, uninstall } = await hermesRole();
  for (const rel of ["package.json", "node_modules/left-pad/package.json", "node_modules/left-pad/README.md", "node_modules/@acme/shop/package.json", "node_modules/invoices/2026.csv"]) write(rel, "{}");
  await uninstall();
  expect(filesIn(path.join(kept(), NAME()))).toEqual(["node_modules/invoices/2026.csv", "package.json"]);
});
