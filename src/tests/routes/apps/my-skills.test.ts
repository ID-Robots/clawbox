/**
 * /setup-api/apps/my-skills (TASK-4110): the skills made on this box and the
 * way of one into the ClawBox Store. Real folders on disk, on both harnesses,
 * and a real HTTP server standing in for the Store: what it receives is what
 * would have been public.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { readTarGz } from "@/lib/tar-gz";
import type { SkillScreen } from "@/lib/my-skills";
import { saveEnv } from "@/tests/helpers/env";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";

const TOKEN = "claw_test_0123456789abcdef";
const harness = vi.hoisted(() => ({ active: "openclaw", token: "" }));
vi.mock("@/lib/harness", async (importOriginal) => ({ ...(await importOriginal<object>()), getActiveHarness: async () => harness.active }));
vi.mock("@/lib/harness/credentials", () => ({ resolveClawaiEntitlementToken: async () => harness.token, CLAWBOX_AI_PROXY_URL: "http://127.0.0.1:1/api/ai" }));

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
/** Made up, in the shape of a real one. */
const KEY = ["sk", "proj", "Zq8vT3nL0pXw7RbK2mYc"].join("-");
const LETTERS_KEY = ["vKqTzWbNxRjLmHsY", "cPdFgQeUaIoXkBtM"].join("");
const HEX_KEY = ["9f8a7b6c5d4e3f2a", "1b0c9d8e7f6a5b4c"].join("");

interface Upload { metadata: Record<string, unknown>; files: { path: string; text: string }[] }
/** The stand-in Store: what it lists, whether it takes skills, and every upload it got. */
const store = { apps: [] as Record<string, unknown>[], kinds: ["server", "webapp", "site", "tool", "skill"] as string[] | undefined, uploads: [] as Upload[], answer: "full" as "full" | "lost" | "none" };
let server: http.Server;
let session: SessionFixture;
let home: string;
let restore: () => void;
let route: typeof import("@/app/setup-api/apps/my-skills/route");

async function standIn(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const say = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (req.method === "GET") return say(200, { canPublish: true, kinds: store.kinds, apps: store.apps });
  if (store.answer === "none") return void req.socket.destroy();
  const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": String(req.headers["content-type"]) } }).formData();
  const metadata = JSON.parse(String(form.get("metadata"))) as Record<string, unknown>;
  const bytes = Buffer.from(await (form.get("package") as File).arrayBuffer());
  store.uploads.push({ metadata, files: readTarGz(bytes, { maxBytes: 1e7, maxEntries: 1000 }).map((entry) => ({ path: entry.path, text: String(entry.data) })) });
  const created = !store.apps.some((app) => app.slug === metadata.slug);
  store.apps = [...store.apps.filter((app) => app.slug !== metadata.slug), { ...metadata, updatedAt: new Date().toISOString() }];
  if (store.answer === "lost") return void req.socket.destroy();
  say(created ? 201 : 200, { app: metadata, created });
}

function write(root: string, files: Record<string, string>): string {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}
const skill = (name: string, body = "Read the numbers and write three lines.") => `---\nname: ${name}\ndescription: Writes the ${name}.\n---\n${body}\n`;

const workspace = () => path.join(home, ".openclaw", "workspace");
/** The folder a skill of the owner's stands in, on the harness that runs. */
const made = (name: string) => (harness.active === "hermes" ? path.join(home, ".hermes", "skills", name) : path.join(workspace(), "skills", name));
const idOf = (name: string) => `${harness.active === "hermes" ? "hermes" : "workspace"}/${name}`;

type Auth = { cookie?: string; bearer?: string; origin?: string };
function headers(auth: Auth): Record<string, string> {
  return {
    host: "localhost", "content-type": "application/json",
    ...(auth.cookie ? { cookie: auth.cookie } : {}), ...(auth.bearer ? { authorization: `Bearer ${auth.bearer}` } : {}), ...(auth.origin ? { origin: auth.origin } : {}),
  };
}
const owner = (): Auth => ({ cookie: session.cookie, origin: "http://localhost" });
const get = (query = "", auth = owner()) => route.GET(new Request(`http://localhost/setup-api/apps/my-skills${query}`, { headers: headers(auth) }));
const post = (body: unknown, auth = owner()) => route.POST(new Request("http://localhost/setup-api/apps/my-skills", { method: "POST", headers: headers(auth), body: JSON.stringify(body) }));
const listed = async () => ((await (await get()).json()) as { skills: { id: string; store?: unknown }[] }).skills;
const screenOf = async (id: string) => ((await (await get(`?id=${encodeURIComponent(id)}`)).json()) as { screen: SkillScreen }).screen;
const upload = (screen: SkillScreen, confirmed: string[] = [], slug = screen.slug ?? "") => post({ id: screen.id, digest: screen.digest, version: screen.version, slug, confirmed });
const kindsIn = (screen: SkillScreen, file: string) => new Set(screen.files.find((one) => one.path === file)?.findings.map((one) => one.kind));

beforeEach(async () => {
  restore = saveEnv("HOME", "HERMES_HOME", "OPENCLAW_HOME", "CLAWBOX_OPENCLAW_HOME", "PORTAL_WEB", "CLAWBOX_MCP_TOKEN");
  home = fs.mkdtempSync(path.join(os.tmpdir(), "my-skills-"));
  process.env.HOME = home;
  process.env.HERMES_HOME = path.join(home, ".hermes");
  process.env.CLAWBOX_OPENCLAW_HOME = path.join(home, ".openclaw");
  delete process.env.OPENCLAW_HOME;
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  write(home, { ".openclaw/openclaw.json": "{}", ".hermes/skills/.bundled_manifest": "" });
  fs.mkdirSync(path.join(workspace(), "skills"), { recursive: true });
  Object.assign(store, { apps: [], kinds: ["server", "webapp", "site", "tool", "skill"], uploads: [], answer: "full" });
  server = http.createServer((req, res) => { void standIn(req, res); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.PORTAL_WEB = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Object.assign(harness, { active: "openclaw", token: TOKEN });
  vi.resetModules();
  route = await import("@/app/setup-api/apps/my-skills/route");
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  session.cleanup();
  restore();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("which skills are listed", () => {
  it("OpenClaw: the workspace's own and the learned ones, not the shipped, not the installed", async () => {
    const skills = path.join(workspace(), "skills");
    write(skills, {
      "weekly-report/SKILL.md": skill("Weekly report"),
      "team/shift-plan/SKILL.md": skill("Shift plan"),
      "reminders/SKILL.md": skill("reminders", "Edited by the owner, and still ClawBox's."),
      "from-hub/SKILL.md": skill("from-hub"), "from-hub/.clawhub/origin.json": "{}",
      "from-lock/SKILL.md": skill("from-lock"),
      "docs-maker/SKILL.md": skill("docs-maker", "From an older ClawBox, before it kept a record."),
      "inbox-triage/SKILL.md": skill("inbox-triage", "From an older ClawBox, and not in the record."),
    });
    write(workspace(), { ".clawhub/lock.json": JSON.stringify({ version: 1, skills: { "@maker/from-lock": { version: "1.0.0" } } }) });
    write(path.join(session.root, "data"), { "default-skills.json": JSON.stringify({ skills: { reminders: { sha256: "0" }, "docs-maker": { sha256: null, owner: true } } }) });
    write(session.root, { "config/default-skills/inbox-triage/SKILL.md": skill("inbox-triage", "Today's.") });
    write(path.join(home, ".openclaw/agents/main/agent/workshop-skills"), {
      "close-the-month/SKILL.md": skill("Close the month"), "inbox-triage/SKILL.md": skill("inbox-triage"), ".archive/old/1/SKILL.md": skill("old"),
      "market-item/SKILL.md": skill("market-item"), "market-item/.clawhub/origin.json": "{}",
      "older-item/SKILL.md": skill("older-item"), "older-item/.clawdhub/origin.json": "{}",
    });
    expect((await listed()).map((one) => one.id)).toEqual(["learned/close-the-month", "workspace/team/shift-plan", "workspace/weekly-report"]);
  });

  it("Hermes: the local ones, not the shipped, not the installed", async () => {
    harness.active = "hermes";
    write(session.root, { "config/hermes-skills/clawbox/SKILL.md": skill("clawbox", "Today's.") });
    write(path.join(home, ".hermes"), {
      "skills/clawbox/SKILL.md": skill("clawbox", "From an older ClawBox."),
      "skills/weekly-report/SKILL.md": skill("Weekly report"),
      "skills/productivity/pdf/SKILL.md": skill("pdf"), "skills/.bundled_manifest": "pdf:abc\n",
      "skills/new-in-hermes/SKILL.md": skill("new-in-hermes"), "hermes-agent/skills/new-in-hermes/SKILL.md": skill("new-in-hermes"),
      "skills/from-hub/SKILL.md": skill("from-hub"), "skills/.hub/lock.json": JSON.stringify({ installed: { "from-hub": { install_path: "from-hub" } } }),
      "skills/from-usage/SKILL.md": skill("from-usage"), "skills/.usage.json": JSON.stringify({ "from-usage": { created_by: "installed" }, "Weekly report": { created_by: "agent" } }),
      "skills/market-item/SKILL.md": skill("market-item"), "skills/market-item/.clawhub/origin.json": "{}",
      "skills/older-item/SKILL.md": skill("older-item"), "skills/older-item/.clawdhub/origin.json": "{}",
      "skills/from-catalogue/SKILL.md": skill("from-catalogue"), "skills/from-catalogue/.hermes-catalog.json": "{}",
    });
    expect((await listed()).map((one) => one.id)).toEqual(["hermes/weekly-report"]);
  });

  it.each(["{ half", '{"version":1,"skills":[]}', '{"skills":null}'])("lists nothing when the record of what was installed cannot be read: %s", async (record) => {
    write(workspace(), { "skills/weekly-report/SKILL.md": skill("Weekly report"), ".clawhub/lock.json": record });
    const res = await get();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, code: "unreadable" });
  });

  it("Hermes: lists nothing when the names of the shipped ones cannot be read", async () => {
    harness.active = "hermes";
    fs.rmSync(path.join(home, ".hermes/skills/.bundled_manifest"));
    write(path.join(home, ".hermes/skills"), { "weekly-report/SKILL.md": skill("Weekly report"), ".bundled_manifest/x": "a folder in its place" });
    const res = await get();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, code: "unreadable" });
  });

  it("answers the owner's browser only: not the assistant, not another page, not a stranger", async () => {
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    const screen = await screenOf(idOf("weekly-report"));
    const body = { id: screen.id, digest: screen.digest, version: "1.0.0", slug: "weekly-report", confirmed: [] };
    for (const [auth, status, code] of [[{ bearer: MCP_TOKEN }, 403, "owner_only"], [{ cookie: session.cookie, origin: "https://elsewhere.example" }, 403, "cross_origin"], [{}, 401, undefined]] as const) {
      for (const res of [await get("", auth), await get(`?id=${screen.id}`, auth), await post(body, auth)]) {
        expect(res.status).toBe(status);
        const said = (await res.json()) as Record<string, unknown>;
        expect(said.code).toBe(code);
        expect(said.skills ?? said.screen).toBeUndefined();
      }
    }
    expect(store.uploads).toEqual([]);
  });

  it("refuses a box user who is not the owner", async () => {
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    const maria = { username: "maria", createdAt: "2026-01-01T00:00:00.000Z", sv: "a1b2c3d4e5f60718" };
    const file = path.join(session.root, "data", "config.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf-8")), clawbox_users: [maria] }));
    const { createSessionCookie } = await import("@/lib/auth");
    const secret = fs.readFileSync(path.join(session.root, "data", ".session-secret"), "utf-8");
    const cookie = `clawbox_session=${createSessionCookie(600, secret, 0, { u: maria.username, sv: maria.sv })}`;
    const res = await get("", { cookie, origin: "http://localhost" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "owner_only" });
  });
});

describe.each(["openclaw", "hermes"])("an upload on %s", (active) => {
  beforeEach(() => { harness.active = active; });

  it("sends exactly the files the screen showed, as new and then as the next version", async () => {
    const dir = write(made("weekly-report"), { "SKILL.md": skill("Weekly report"), "scripts/sum.py": "print(1 + 1)\n", ".env": `KEY=${KEY}`, "node_modules/x/index.js": "x" });
    const first = await screenOf(idOf("weekly-report"));
    expect(first).toMatchObject({ name: "Weekly report", description: "Writes the Weekly report.", slug: "weekly-report", version: "1.0.0", isNew: true, off: null });
    expect(first.left).toEqual([{ path: ".env", why: "hidden" }, { path: "node_modules", why: "never" }]);
    expect((await upload(first)).status).toBe(201);
    expect(store.uploads[0].metadata).toMatchObject({ slug: "weekly-report", name: "Weekly report", description: "Writes the Weekly report.", kind: "skill", version: "1.0.0" });
    expect(store.uploads[0].files).toEqual(first.files.map((file) => ({ path: file.path, text: file.text })));
    expect(store.uploads[0].files.map((file) => file.path)).toEqual(["SKILL.md", "scripts/sum.py"]);
    expect(await listed()).toMatchObject([{ store: { slug: "weekly-report", version: "1.0.0", newer: false } }]);

    fs.writeFileSync(path.join(dir, "scripts/sum.py"), "print(2 + 2)\n");
    expect(await listed()).toMatchObject([{ store: { version: "1.0.0", newer: true } }]);
    const next = await screenOf(idOf("weekly-report"));
    expect(next).toMatchObject({ version: "1.0.1", isNew: false });
    expect((await upload(next)).status).toBe(200);
    expect(store.uploads[1].metadata).toMatchObject({ version: "1.0.1" });
  });

  it("refuses a password, key or token, also one written after the screen", async () => {
    const dir = write(made("weekly-report"), { "SKILL.md": skill("Weekly report", `Call the API with ${KEY}.`) });
    const bad = await screenOf(idOf("weekly-report"));
    expect(kindsIn(bad, "SKILL.md")).toContain("secret");
    const refusal = await upload(bad, ["SKILL.md"]);
    expect(refusal.status).toBe(422);
    expect(await refusal.json()).toMatchObject({ ok: false, code: "secret" });

    fs.writeFileSync(path.join(dir, "SKILL.md"), skill("Weekly report"));
    const clean = await screenOf(idOf("weekly-report"));
    expect(clean.files[0].findings).toEqual([]);
    fs.writeFileSync(path.join(dir, "notes.md"), `Password: Zima-2026!\n`);
    const late = await upload(clean, ["SKILL.md", "notes.md"]);
    expect(late.status).toBe(422);
    const said = (await late.json()) as { code: string; screen: SkillScreen };
    expect(said.code).toBe("secret");
    expect(said.screen.files.map((file) => file.path)).toEqual(["SKILL.md", "notes.md"]);
    expect(store.uploads).toEqual([]);
  });

  it.each([
    ["a key of letters alone", `API_KEY = "${LETTERS_KEY}"\n`],
    ["a key of small letters alone", `API_KEY="${LETTERS_KEY.toLowerCase()}"\n`],
    ["a key of capitals alone", `API_KEY=${LETTERS_KEY.toUpperCase()}\n`],
    ["a key in a table's column", `| Name | API_KEY |\n|---|---|\n| Acme | ${HEX_KEY} |\n\nThen read on.\n`],
    ["a key of 16 small letters", `API_KEY="${LETTERS_KEY.slice(0, 16).toLowerCase()}"\n`],
    ["a key of two groups of letters", `API_KEY="${LETTERS_KEY.slice(0, 16).toLowerCase()}-${LETTERS_KEY.slice(16).toLowerCase()}"\n`],
    ["a key whose name goes on", `API_KEY_PROD=${HEX_KEY}\n`],
    ["a key in a CSV column", `service,API_KEY\nstore,${HEX_KEY}\n`],
    ["a password in a table's column", "| User | Password |\n|---|---|\n| admin | Robots2026! |\n"],
    ["a password on a command line", "sshpass -p Robots2026 ssh root@host\n"],
  ])("refuses %s written after the screen, whatever was confirmed", async (_, text) => {
    const dir = write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    const clean = await screenOf(idOf("weekly-report"));
    fs.writeFileSync(path.join(dir, "setup.md"), text);
    const late = await upload(clean, ["SKILL.md", "setup.md"]);
    expect(late.status).toBe(422);
    const said = (await late.json()) as { code: string; screen: SkillScreen };
    expect(said.code).toBe("secret");
    expect((await upload(said.screen, ["SKILL.md", "setup.md"])).status).toBe(422);
    expect(store.uploads).toEqual([]);
  });

  it("shows the screen again when a file changed after it", async () => {
    const dir = write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    const seen = await screenOf(idOf("weekly-report"));
    fs.writeFileSync(path.join(dir, "SKILL.md"), skill("Weekly report", "Something else entirely."));
    const res = await upload(seen);
    expect(res.status).toBe(409);
    const said = (await res.json()) as { code: string; screen: SkillScreen };
    expect(said.code).toBe("changed");
    expect(said.screen.files[0].text).toContain("Something else entirely.");
    expect(store.uploads).toEqual([]);
    expect((await upload(said.screen)).status).toBe(201);
  });

  it("points out a mail address and an internal address, and waits for a yes to each file", async () => {
    write(made("weekly-report"), {
      "SKILL.md": skill("Weekly report", "Send it to ivan@acme.example."),
      "where.md": "The printer is at 192.0.2.7 and the files at http://nas:5000/reports.\n",
      "plain.md": "Nothing here.\n",
    });
    const screen = await screenOf(idOf("weekly-report"));
    expect(screen.files.find((file) => file.path === "SKILL.md")?.findings).toContainEqual({ kind: "email", line: 5, text: "ivan@acme.example" });
    expect(kindsIn(screen, "where.md")).toEqual(new Set(["address"]));
    expect(kindsIn(screen, "plain.md").size).toBe(0);
    const none = await upload(screen);
    expect(none.status).toBe(409);
    expect(await none.json()).toEqual({ ok: false, code: "confirm", files: ["SKILL.md", "where.md"], screen: expect.objectContaining({ digest: screen.digest }) });
    expect(await (await upload(screen, ["SKILL.md"])).json()).toEqual({ ok: false, code: "confirm", files: ["where.md"], screen: expect.objectContaining({ digest: screen.digest }) });
    expect(store.uploads).toEqual([]);
    expect((await upload(screen, ["SKILL.md", "where.md"])).status).toBe(201);
  });

  it.each([
    ["alone", "Open <http://intranet> first.", ["address"]],
    ["beside a mail address", "Ask ivan@acme.example or see <http://intranet>.", ["email", "address"]],
  ])("waits for a yes to an address in Markdown's angle brackets, %s", async (_, text, kinds) => {
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report", text) });
    const screen = await screenOf(idOf("weekly-report"));
    expect(kindsIn(screen, "SKILL.md")).toEqual(new Set(kinds));
    const none = await upload(screen);
    expect(none.status).toBe(409);
    expect(await none.json()).toEqual({ ok: false, code: "confirm", files: ["SKILL.md"], screen: expect.objectContaining({ digest: screen.digest }) });
    expect(store.uploads).toEqual([]);
    expect((await upload(screen, ["SKILL.md"])).status).toBe(201);
  });

  it("asks again when the box finds more in the same files than the screen said", async () => {
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report", "Send it to ivan@acme.example, maria knows how.") });
    const screen = await screenOf(idOf("weekly-report"));
    expect(kindsIn(screen, "SKILL.md")).toEqual(new Set(["email"]));
    const file = path.join(session.root, "data", "config.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf-8")), clawbox_users: [{ username: "maria", createdAt: "2026-01-01T00:00:00.000Z", sv: "a1b2c3d4e5f60718" }] }));
    const said = (await (await upload(screen, ["SKILL.md"])).json()) as { code: string; screen: SkillScreen };
    expect(said.code).toBe("changed");
    expect(kindsIn(said.screen, "SKILL.md")).toEqual(new Set(["email", "name"]));
    expect(store.uploads).toEqual([]);
    expect((await upload(said.screen, ["SKILL.md"])).status).toBe(201);
  });

  it("does not follow a link out of the skill's folder, to a file or to a folder", async () => {
    const outside = write(path.join(home, "private"), { "salaries.txt": "Everybody's.", "more/plan.txt": "Secret plan." });
    const dir = write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    fs.symlinkSync(path.join(outside, "salaries.txt"), path.join(dir, "salaries.txt"));
    fs.symlinkSync(path.join(outside, "more"), path.join(dir, "more"));
    fs.symlinkSync(write(path.join(home, "elsewhere"), { "SKILL.md": skill("Elsewhere") }), made("linked-skill"));
    expect((await listed()).map((one) => one.id)).toEqual([idOf("weekly-report")]);
    const screen = await screenOf(idOf("weekly-report"));
    expect(screen.left).toEqual([{ path: "more", why: "link" }, { path: "salaries.txt", why: "link" }]);
    expect((await upload(screen)).status).toBe(201);
    expect(store.uploads[0].files.map((file) => file.path)).toEqual(["SKILL.md"]);
  });

  it("reads nothing through a link put in the place of the skill's folder after it was listed", async () => {
    const outside = write(path.join(home, "private"), { "SKILL.md": skill("Weekly report", "Everybody's salaries.") });
    const dir = write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    const readdir = fs.promises.readdir.bind(fs.promises);
    let swapped = false;
    // The first look at the folder is the list's: right after it the folder is another one.
    const spy = vi.spyOn(fs.promises, "readdir").mockImplementation((async (at: fs.PathLike, options: object) => {
      const entries = await readdir(at, options as { withFileTypes: true });
      if (path.basename(String(at)) === "weekly-report" && !swapped) {
        swapped = true;
        fs.renameSync(dir, `${dir}-away`);
        fs.symlinkSync(outside, dir);
      }
      return entries;
    }) as unknown as typeof fs.promises.readdir);
    const res = await get(`?id=${encodeURIComponent(idOf("weekly-report"))}`).finally(() => spy.mockRestore());
    expect(swapped).toBe(true);
    expect(await res.json()).toEqual({ ok: false, code: "unreadable" });
  });

  it("remembers both of two uploads that end together, and refuses a key as the address", async () => {
    for (const name of ["weekly-report", "shift-plan"]) write(made(name), { "SKILL.md": skill(name) });
    const screens = [await screenOf(idOf("weekly-report")), await screenOf(idOf("shift-plan"))];
    const pasted = await upload(screens[0], [], KEY.toLowerCase());
    expect([pasted.status, ((await pasted.json()) as { code: string }).code]).toEqual([400, "slug"]);
    expect(store.uploads).toEqual([]);
    const done = await Promise.all(screens.map((one) => upload(one)));
    expect(done.map((res) => res.status)).toEqual([201, 201]);
    const kept = JSON.parse(fs.readFileSync(path.join(session.root, "data", "config.json"), "utf-8")) as { skill_uploads: object };
    expect(Object.keys(kept.skill_uploads).sort()).toEqual([idOf("shift-plan"), idOf("weekly-report")]);
  });

  it("stays off, with the check working, until the Store takes skills", async () => {
    store.kinds = undefined;
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    expect(await (await get()).json()).toMatchObject({ ok: true, off: "skills_not_taken", skills: [{ name: "Weekly report", store: null }] });
    const screen = await screenOf(idOf("weekly-report"));
    expect(screen.off).toBe("skills_not_taken");
    const res = await upload(screen);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "skills_not_taken" });
    expect(store.uploads).toEqual([]);
  });

  it("refuses a token of this box that is letters only, under no name", async () => {
    const token = ["qzvkwtbnxrjlm", "hsycpdfgqeuaio"].join("");
    process.env.ACME_SERVICE_TOKEN = token;
    try {
      write(made("weekly-report"), { "SKILL.md": skill("Weekly report", `Say ${token} at the door.`) });
      const res = await upload(await screenOf(idOf("weekly-report")), ["SKILL.md"]);
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ code: "secret" });
      expect(store.uploads).toEqual([]);
    } finally {
      delete process.env.ACME_SERVICE_TOKEN;
    }
  });

  it("lets one of two skills through when both ask for the same address at once", async () => {
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    write(made("shift-plan"), { "SKILL.md": skill("Shift plan") });
    const [one, two] = [await screenOf(idOf("weekly-report")), await screenOf(idOf("shift-plan"))];
    const said = await Promise.all([upload(one, [], "our-plan"), upload(two, [], "our-plan")]);
    expect(said.map((res) => res.status)).toEqual([201, 409]);
    expect(await said[1].json()).toMatchObject({ code: "slug_taken" });
    expect(store.uploads).toHaveLength(1);
  });

  it("never replaces another skill of the owner's at an address that was typed", async () => {
    store.apps = [{ slug: "weekly-report", kind: "skill", version: "1.0.0" }, { slug: "shift-plan", kind: "skill", version: "1.0.0" }];
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    const screen = await screenOf(idOf("weekly-report"));
    expect(screen.version).toBe("1.0.1");
    const res = await upload(screen, [], "shift-plan");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "slug_taken" });
    expect(store.uploads).toEqual([]);
    expect((await upload(screen)).status).toBe(200);
  });

  it("knows a skill at an address of the owner's own again when the Store's answer was lost", async () => {
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    store.answer = "none";
    expect(await (await upload(await screenOf(idOf("weekly-report")), [], "our-week")).json()).toMatchObject({ code: "unanswered" });
    expect(await screenOf(idOf("weekly-report"))).toMatchObject({ slug: "weekly-report", version: "1.0.0", isNew: true });
    store.answer = "lost";
    expect(await (await upload(await screenOf(idOf("weekly-report")), [], "our-week")).json()).toMatchObject({ code: "unanswered" });
    store.answer = "full";
    expect(await listed()).toMatchObject([{ store: { slug: "our-week", version: "1.0.0", newer: false } }]);
    const screen = await screenOf(idOf("weekly-report"));
    expect(screen).toMatchObject({ slug: "our-week", version: "1.0.1" });
    store.answer = "none";
    expect(await (await upload(screen)).json()).toMatchObject({ code: "unanswered" });
    store.answer = "full";
    expect(await screenOf(idOf("weekly-report"))).toMatchObject({ slug: "our-week", version: "1.0.1" });
    expect((await upload(screen)).status).toBe(200);
  });

  it("says the skill is in the Store when the same upload is pressed again after a lost answer, and sends it once", async () => {
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    const screen = await screenOf(idOf("weekly-report"));
    store.answer = "lost";
    const lost = await upload(screen);
    expect(lost.status).toBe(502);
    expect(await lost.json()).toMatchObject({ code: "unanswered" });
    store.answer = "full";
    const again = await upload(screen);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: true, version: "1.0.0", storeUrl: expect.stringContaining("http") });
    expect(store.uploads).toHaveLength(1);
    expect(await screenOf(idOf("weekly-report"))).toMatchObject({ version: "1.0.1", isNew: false });
  });

  it("keeps an address for the skill that was sent there without an answer", async () => {
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    write(made("our-plan"), { "SKILL.md": skill("Our plan") });
    const [one, two] = [await screenOf(idOf("weekly-report")), await screenOf(idOf("our-plan"))];
    store.answer = "none";
    expect(await (await upload(one, [], "our-plan")).json()).toMatchObject({ code: "unanswered" });
    store.answer = "lost";
    // The other one is called that itself, and still may not go there.
    expect(await (await upload(two)).json()).toMatchObject({ code: "slug_taken" });
    expect(await (await upload(one, [], "our-plan")).json()).toMatchObject({ code: "unanswered" });
    store.answer = "full";
    const stores = Object.fromEntries((await listed()).map((row) => [row.id, row.store]));
    expect(stores).toMatchObject({ [idOf("weekly-report")]: { slug: "our-plan", version: "1.0.0" }, [idOf("our-plan")]: null });
    expect(await screenOf(idOf("weekly-report"))).toMatchObject({ slug: "our-plan", version: "1.0.1", isNew: false });
    expect(await screenOf(idOf("our-plan"))).toMatchObject({ version: "1.0.0", isNew: true });
    expect(await (await upload(two)).json()).toMatchObject({ code: "slug_taken" });
    expect((await upload(two, [], "our-plan-2")).status).toBe(201);
    expect((await upload(await screenOf(idOf("weekly-report")))).status).toBe(200);
  });

  it("gives an address to the last skill sent there when the one before was away and comes back", async () => {
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    store.answer = "none";
    expect(await (await upload(await screenOf(idOf("weekly-report")), [], "our-plan")).json()).toMatchObject({ code: "unanswered" });
    fs.renameSync(made("weekly-report"), path.join(home, "away"));
    write(made("our-plan"), { "SKILL.md": skill("Our plan") });
    store.answer = "lost";
    expect(await (await upload(await screenOf(idOf("our-plan")))).json()).toMatchObject({ code: "unanswered" });
    store.answer = "full";
    fs.renameSync(path.join(home, "away"), made("weekly-report"));
    const stores = Object.fromEntries((await listed()).map((row) => [row.id, row.store]));
    expect(stores).toMatchObject({ [idOf("our-plan")]: { slug: "our-plan", version: "1.0.0" }, [idOf("weekly-report")]: null });
    expect(await (await upload(await screenOf(idOf("weekly-report")), [], "our-plan")).json()).toMatchObject({ code: "slug_taken" });
    expect((await upload(await screenOf(idOf("our-plan")))).status).toBe(200);
  });

  it("gives the address on too when the one before had also been uploaded there before", async () => {
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    expect((await upload(await screenOf(idOf("weekly-report")), [], "our-plan")).status).toBe(201);
    store.answer = "none";
    expect(await (await upload(await screenOf(idOf("weekly-report")))).json()).toMatchObject({ code: "unanswered" });
    fs.renameSync(made("weekly-report"), path.join(home, "away"));
    write(made("our-plan"), { "SKILL.md": skill("Our plan") });
    store.answer = "lost";
    expect(await (await upload(await screenOf(idOf("our-plan")))).json()).toMatchObject({ code: "unanswered" });
    store.answer = "full";
    fs.renameSync(path.join(home, "away"), made("weekly-report"));
    const stores = Object.fromEntries((await listed()).map((row) => [row.id, row.store]));
    expect(stores).toMatchObject({ [idOf("our-plan")]: { slug: "our-plan", version: "1.0.1", newer: false }, [idOf("weekly-report")]: null });
    expect(await (await upload(await screenOf(idOf("weekly-report")), [], "our-plan")).json()).toMatchObject({ code: "slug_taken" });
    expect(store.uploads).toHaveLength(2);
  });

  it.each(["full", "lost"] as const)("does not take an entry of another account for the upload of this one (answer: %s)", async (answer) => {
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    const screen = await screenOf(idOf("weekly-report"));
    store.answer = answer;
    await upload(screen);
    store.answer = "full";
    const entry = store.apps[0];
    // The Store's list says whose it is.
    store.apps = [{ ...entry, ownerUserId: "one" }];
    expect(await (await upload(screen)).json()).toMatchObject({ ok: true, version: "1.0.0" });
    expect(store.uploads).toHaveLength(1);
    // Another account, with a skill of its own at that address and version.
    harness.token = `${TOKEN}2`;
    store.apps = [{ ...entry, ownerUserId: "two", updatedAt: "2020-01-01T00:00:00.000Z" }];
    expect((await listed())[0]).toMatchObject({ store: { version: "1.0.0", newer: true } });
    const stale = await upload(screen);
    expect(stale.status).not.toBe(200);
    expect(await stale.json()).toMatchObject({ code: "changed", screen: { version: "1.0.1" } });
    expect(store.uploads).toHaveLength(1);
  });

  it("uploads a skill with a password's word in its name again: its own receipt is no secret", async () => {
    write(made("password-reset"), { "SKILL.md": skill("password-reset") });
    expect((await upload(await screenOf(idOf("password-reset")))).status).toBe(201);
    write(made("password-reset"), { "SKILL.md": skill("password-reset", "Write five lines.") });
    const again = await screenOf(idOf("password-reset"));
    expect(again.files[0].findings).toEqual([]);
    expect(await (await upload(again)).json()).toMatchObject({ ok: true, version: "1.0.1" });
  });

  it("keeps a typed address when the same account is linked again with another token", async () => {
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    store.apps = [{ slug: "other", kind: "tool", version: "1.0.0", ownerUserId: "one" }];
    store.answer = "lost";
    await upload(await screenOf(idOf("weekly-report")), [], "our-week");
    store.answer = "full";
    store.apps = store.apps.map((app) => ({ ...app, ownerUserId: "one" }));
    harness.token = `${TOKEN}2`;
    expect((await listed())[0]).toMatchObject({ store: { slug: "our-week", version: "1.0.0", newer: false } });
  });

  it("takes a new address for a skill that is in the Store already, with the version on the screen", async () => {
    store.apps = [{ slug: "weekly-report", kind: "skill", version: "1.0.0" }];
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    const first = await screenOf(idOf("weekly-report"));
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report", "Write five lines.") });
    const refused = (await (await upload(first, [], "our-week")).json()) as { code: string; screen: SkillScreen };
    expect(refused.code).toBe("changed");
    expect((await upload(refused.screen, [], "our-week")).status).toBe(201);
    expect(store.uploads.map((one) => [one.metadata.slug, one.metadata.version])).toEqual([["our-week", "1.0.1"]]);
  });

  it("never replaces an app of the owner's that is no skill", async () => {
    store.apps = [{ slug: "weekly-report", kind: "webapp", version: "3.0.0" }];
    write(made("weekly-report"), { "SKILL.md": skill("Weekly report") });
    const screen = await screenOf(idOf("weekly-report"));
    expect(screen).toMatchObject({ isNew: true, version: "1.0.0" });
    const res = await upload(screen);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "slug_taken" });
    expect((await upload(screen, [], "weekly-report-skill")).status).toBe(201);
    expect(await listed()).toMatchObject([{ store: { slug: "weekly-report-skill", version: "1.0.0", newer: false } }]);
  });
});
