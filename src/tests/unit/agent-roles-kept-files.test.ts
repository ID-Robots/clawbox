import { createHash } from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAgentRole, type AgentRoleNeeds } from "@/lib/agent-roles";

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

describe.each(RUNTIMES)("uninstalling a role on $runtime", ({ home, install, uninstall, template, untouched, installed }) => {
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

  it("puts no credential, token or session store in the folder, whatever folder it is in", async () => {
    await madeFiles();
    for (const rel of [
      "work/.env", "work/prod.env", "work/.env.local", "google_token.json", "work/credentials.json", "work/api-key.txt", "client_secret_1.apps.json",
      "work/.ssh/id_ed25519", "id_rsa", "work/.config/gh/hosts.yml", "work/.netrc", "work/auth-profiles.json", "work/cookies.txt",
    ]) write(rel, "placeholder");
    const key = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
    write("work/server.key", `${key}\nplaceholder\n`);
    write("work/deploy_key_work", `${["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" ")}\nplaceholder\n`);
    write("work/service-account.json", JSON.stringify({ type: "service_account", private_key: `${key}\nplaceholder\n` }));
    write("secrets/stripe.txt", "placeholder");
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
    write(".openclaw/workspace-state.json", "{}");
    // Those by name or place are not asked about; those only by their text are.
    await uninstall(["work/deploy_key_work", "work/server.key", "work/service-account.json", "work/site/.git/config"]);
    expect(filesIn(path.join(kept(), NAME()))).toEqual([
      "ledger.csv", "notes/receipts.md", "work/.env.example", "work/design-tokens.json", "work/site/.git/HEAD", "work/ssh-brief.md", "work/token-usage.md",
    ]);
  });

  it.each([
    "credentials.csv", "tokens.json.bak", "tokens.json~", "credentials (1).json", "google_credentials-backup.json", "passwords.xlsx", "my passwords.txt",
    "passwords.md", "api_key", "prod.env.bak", ".env~", "auth.json.old", "id_rsa.bak", "secrets.yaml", "aws_credentials", "server.p12.bak", ".npmrc", "cookies.sqlite",
    "token-2026-12-23.json", "access-token.txt", "credentials/google.csv", "oauth/google.txt", "tokens/google.txt", "storage_state.json",
  ])("does not keep a credential under the name %s, nor a copy of one", async (name) => {
    await madeFiles();
    write(`work/${name}`, "placeholder");
    await uninstall();
    expect(filesIn(path.join(kept(), NAME()))).toEqual(["ledger.csv", "notes/receipts.md"]);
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
    // By its name it is one: not asked about.
    const asked = name !== "login.txt";
    if (asked) {
      await expect(uninstall()).rejects.toMatchObject({ name: "RoleFilesToConfirmError", files: [`work/${name}`] });
      expect(installed()).toBe(true);
      expect(fs.readFileSync(path.join(home(), "work", name), "utf-8")).toBe(text);
    }
    await uninstall(asked ? [`work/${name}`] : undefined);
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

  it("refuses to delete work files for a line in them until exactly those are confirmed; a changed list is refused again", async () => {
    await madeFiles();
    write("notes/meeting.md", "# The bank\nA decision.\n- Password: placeholder1\n");
    write("scripts/import.py", "db = \"postgres://me:placeholder1@host/db\"\n");
    fs.appendFileSync(path.join(home(), template), "Password: placeholder1\n");
    write("credentials.csv", "placeholder");
    // A second name of one that is a credential by its place, and one of a file that stays elsewhere.
    write("secrets/bank.txt", "Password: placeholder1\n");
    fs.linkSync(path.join(home(), "secrets", "bank.txt"), path.join(home(), "bank.txt"));
    write("tokens/google.txt", "Password: placeholder1\n");
    fs.linkSync(path.join(home(), "tokens", "google.txt"), path.join(home(), "google-too.txt"));
    fs.writeFileSync(path.join(root, "elsewhere.txt"), "Password: placeholder1\n");
    fs.linkSync(path.join(root, "elsewhere.txt"), path.join(home(), "elsewhere.txt"));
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
    const files = ["notes/meeting.md", "scripts/import.py", template].sort();
    await refusedWith(undefined, files);
    await refusedWith(files.slice(1), files);
    await refusedWith([...files, "ledger.csv"], files);
    // One more since they were confirmed, and another in place of one.
    write("notes/late.md", "Password: placeholder1\n");
    await refusedWith(files, [...files, "notes/late.md"].sort());
    fs.rmSync(path.join(home(), "notes", "meeting.md"));
    const now = ["notes/late.md", "scripts/import.py", template].sort();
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
    await uninstall();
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
    "google_ads.csv", "gateway-notes.md", "expenses.log", "backups/books.csv", "tools/convert.py", "webapp/index.html",
    "desktop/plan.md", "yarn.lock", "work/Cargo.lock", "work/package-lock.json",
    "memories/MEMORY.md", "memories/USER.md", "cron/output/job1/2026-12-23.md", "cache/images/chart.png", "skills/my-skill/SKILL.md", "skills/office/edited/SKILL.md", "workspace/plan.md", "home/draft.txt",
  ];
  theirs.forEach((rel) => write(rel));
  for (const rel of [
    "state.db", "state.db-wal", "sessions/a.json", "logs/agent.log", "cron/jobs.json", "cache/model_catalog.json", "gateway_state.json", "google_token.json", "auth.json.bak",
    "backups/hermes-backup-2026-12-23.zip", "webapp/session-token", "desktop/interrupted_turns.json", "desktop/interrupted_turns.json.lock",
    "auth.lock", "config.yaml.lock", "cache/images/index.json.lock", "work/.sync.lock", "work/serve.pid", "hook_outputs/a.txt", "shared-state.db", "gateway.parked", "gateway-connection-tokens.json", "google_chat_user_token.json",
    "mcp-tokens/docs.json", "memories/MEMORY.md.lock", "skills/.usage.json", "skills/office/DESCRIPTION.md", "home/.gitconfig", ".hermes_history", "models_dev_cache.json", "platforms/pairing/a.json",
  ]) write(rel);
  // Shipped by Hermes and unchanged (tools/skills_sync.py dir_hash: md5 over each path and its bytes), and one that was changed since.
  write("skills/office/notion/SKILL.md", "shipped");
  write("skills/office/notion/scripts/run.py", "print()");
  const shipped = createHash("md5").update("SKILL.md").update("shipped").update("scripts/run.py").update("print()").digest("hex");
  write("skills/.bundled_manifest", `edited:${"0".repeat(32)}\nnotion:${shipped}\n`);
  await uninstallRoleFromHermes(ROLE.id, hermes);
  expect(filesIn(path.join(kept(), NAME()))).toEqual([...theirs].sort());
});
