import crypto from "crypto";
import { execFileSync, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { saveEnv } from "@/tests/helpers/env";

// The gog stand-in is a real child process, and the Hermes cases run the real
// scripts/register-mcp.sh (bash + python3): vitest's 5 s defaults are not
// enough on a loaded CI runner. See src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * /setup-api/google/connect — "Connect Google" (TASK-1731): the owner's
 * Calendar + Drive through ClawBox's own Google client and the clawbox.com
 * relay. Pinned: the card's routes stay shut until the box has the client;
 * only the owner, from this box's pages, can start; the consent asks for the
 * three scopes and nothing else (no Gmail), with PKCE and a state that names
 * the box's origin for the relay; the relay (its callback built as
 * docs/agents/google-connect.md specifies) brings Google's answer back, and the
 * grant reaches gog through gog's OWN commands (named client "clawbox") and
 * OpenClaw's `skills.entries.gog`, or Hermes' google-workspace files; a
 * disconnect revokes it and puts everything back, leaving the owner's own
 * client and accounts alone; a refused sign-in is never revoked at Google.
 */

const h = vi.hoisted(() => ({
  denied: null as Response | null,
  sameOrigin: vi.fn(() => true),
  restart: vi.fn(async (): Promise<boolean | null> => null),
  refreshSkills: vi.fn(),
}));

vi.mock("@/lib/route-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/route-auth")>()),
  requireSession: vi.fn(async () => h.denied),
}));
vi.mock("@/lib/same-origin", () => ({ isSameOriginRequest: h.sameOrigin }));
vi.mock("@/lib/clawbox-mcp-registration", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/clawbox-mcp-registration")>()),
  restartHermesGatewayIfRunning: h.restart,
}));
vi.mock("@/lib/openclaw-skill-info", () => ({ refreshSkillsCache: h.refreshSkills }));
vi.mock("@/lib/gateway-start-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/gateway-start-guard")>()),
  holdWhileGatewayStarts: vi.fn(async () => false),
}));

const REPO = path.resolve(__dirname, "../../../..");
const CAL_READ = "https://www.googleapis.com/auth/calendar.readonly";
const CAL_EVENTS = "https://www.googleapis.com/auth/calendar.events";
const DRIVE = "https://www.googleapis.com/auth/drive.file";
const RELAY = "https://clawbox.com/oauth/google/callback";
// Placeholders in the shape of a Google Web client; never a real one.
const CLIENT_ID = "000000000000-test.apps.googleusercontent.com";
const CLIENT_SECRET = "test-client-secret";
const BOX = "http://192.168.1.50"; // public-hygiene: allow a LAN address is exactly what the relay allow-list must accept
const restorePath = process.env.PATH ?? "";

const CAN_RUN_SCRIPT =
  process.platform !== "win32"
  && spawnSync("bash", ["-c", "true"], { stdio: "ignore" }).status === 0
  && spawnSync("python3", ["-c", "import yaml"], { stdio: "ignore" }).status === 0;
const withScript = CAN_RUN_SCRIPT ? describe : describe.skip;

// A stand-in for gog: logs each call (argv, stdin, the keyring password and the
// environment's names it was given) and keeps its accounts and clients in a
// JSON file beside HOME (the only paths gog's minimal environment carries), answering the
// `--json` shapes gogcli v0.48.2 prints for the commands Connect Google runs.
const FAKE_GOG = `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
const stdin = (() => { try { return fs.readFileSync(0, "utf-8"); } catch { return ""; } })();
fs.appendFileSync(process.env.HOME + "/gog-log.jsonl", JSON.stringify({ args, stdin, password: process.env.GOG_KEYRING_PASSWORD ?? null, env: Object.keys(process.env).sort() }) + "\\n");
const file = process.env.HOME + "/gog-state.json";
// gog-fail: the command prefix to fail; with several lines, each failure moves on to the next.
// "after <prefix>": the command does its change and then fails.
const failLines = fs.existsSync(process.env.HOME + "/gog-fail") ? fs.readFileSync(process.env.HOME + "/gog-fail", "utf-8").trim().split("\\n") : [];
const failAfter = (failLines[0] ?? "").startsWith("after ");
const failOn = failAfter ? failLines[0].slice(6) : failLines[0] ?? "";
let failNow = false;
const st = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf-8")) : { backend: null, clients: [], accounts: [] };
let client = "default";
const rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--client") client = args[++i];
  else if (!["--no-input", "--json", "--force"].includes(args[i])) rest.push(args[i]);
}
const out = (v) => {
  fs.writeFileSync(file, JSON.stringify(st));
  if (failNow) { process.stderr.write("boom after the change\\n"); process.exit(1); }
  process.stdout.write(JSON.stringify(v));
};
const sub = rest.slice(0, 3).join(" ");
if (failOn && sub.startsWith(failOn)) {
  if (failLines.length > 1) fs.writeFileSync(process.env.HOME + "/gog-fail", failLines.slice(1).join("\\n"));
  if (failAfter) failNow = true;
  else { process.stderr.write("boom\\n"); process.exit(1); }
}
if (sub === "auth keyring") out({ keyring_backend: st.backend ?? "auto", source: st.backend ? "config" : "default" });
else if (sub === "auth keyring file" || sub === "auth keyring auto") { st.backend = rest[2]; out({ written: true }); }
else if (sub === "auth credentials -") { st.clients = st.clients.filter((c) => c !== client).concat(client); out({ saved: true, client }); }
else if (sub === "auth credentials list") out({ clients: st.clients.map((c) => ({ client: c })) });
else if (sub === "auth credentials remove") { st.clients = st.clients.filter((c) => c !== client); out({ removed: true }); }
else if (rest[0] === "auth" && rest[1] === "import") {
  const email = rest[rest.indexOf("--email") + 1].toLowerCase();
  st.accounts = st.accounts.filter((a) => !(a.client === client && a.email === email)).concat({ email, client });
  out({ imported: true, client, email });
}
else if (sub === "auth list") out({ accounts: st.accounts });
else if (rest[0] === "auth" && rest[1] === "remove") {
  st.accounts = st.accounts.filter((a) => !(a.client === client && a.email === rest[2].toLowerCase()));
  out({ deleted: true });
}
else { process.stderr.write("unknown: " + rest.join(" ") + "\\n"); process.exit(2); }
`;

let root: string;
let home: string;
let hermesHome: string;
let editionFile: string;
let restoreEnv: () => void;
let routeAuth: typeof import("@/lib/route-auth");
let GET: (req: Request) => Promise<Response>;
let START: (req: Request) => Promise<Response>;
let CALLBACK: (req: Request) => Promise<Response>;
let DISCONNECT: (req: Request) => Promise<Response>;
let ensureGog: () => Promise<string>;

const dataFile = (name: string) => path.join(root, "data", name);
const statePath = () => dataFile("google-connect-state.json");
const recordPath = () => dataFile("google-connect.json");
const tokenPath = () => path.join(hermesHome, "google_token.json");
const secretPath = () => path.join(hermesHome, "google_client_secret.json");
const hermesConfigPath = () => path.join(hermesHome, "config.yaml");
const openclawJson = () => path.join(home, ".openclaw", "openclaw.json");
const gogLog = () => path.join(home, "gog-log.jsonl");
const gogState = () => path.join(home, "gog-state.json");
const gogBin = () => path.join(home, ".local", "bin", "gog");

let editionWrites = 0;
function setEdition(edition: string): void {
  fs.writeFileSync(editionFile, `CLAWBOX_EDITION=${edition}\n`);
  // The edition read is cached by mtime; give every write its own.
  editionWrites += 1;
  const t = new Date(Date.UTC(2026, 0, 1) + editionWrites * 1000);
  fs.utimesSync(editionFile, t, t);
}

function gogCalls(): { args: string[]; stdin: string; password: string | null; env: string[] }[] {
  if (!fs.existsSync(gogLog())) return [];
  return fs.readFileSync(gogLog(), "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function openclawConfig(): Record<string, unknown> & { env?: { vars?: Record<string, string> } } {
  return JSON.parse(fs.readFileSync(openclawJson(), "utf-8"));
}

function gogEntry(): Record<string, unknown> | undefined {
  return (openclawConfig().skills as { entries?: Record<string, Record<string, unknown>> } | undefined)?.entries?.gog;
}

function disabledSkills(): unknown {
  const out = execFileSync(
    "python3",
    ["-c", "import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1])) or {}))", hermesConfigPath()],
    { encoding: "utf-8" },
  );
  return (JSON.parse(out).skills as Record<string, unknown> | undefined)?.disabled;
}

const mode = (file: string) => fs.statSync(file).mode & 0o777;

/** Google, stood in for: the token exchange, the account's address, revoke. */
const google = {
  scope: `${CAL_READ} ${CAL_EVENTS} ${DRIVE}`,
  email: "owner@example.com",
  tokenBodies: [] as URLSearchParams[],
  revoked: [] as string[],
  aboutAuth: [] as string[],
};

function stubGoogle(): void {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://oauth2.googleapis.com/token") {
      google.tokenBodies.push(new URLSearchParams(String(init?.body)));
      return Response.json({
        access_token: "test-access-token",
        refresh_token: "test-refresh-token",
        expires_in: 3599,
        scope: google.scope,
        token_type: "Bearer",
      });
    }
    if (url.startsWith("https://www.googleapis.com/drive/v3/about")) {
      google.aboutAuth.push(String(new Headers(init?.headers).get("authorization")));
      return Response.json({ user: { emailAddress: google.email } });
    }
    if (url.startsWith("https://www.googleapis.com/calendar/v3/calendars/primary")) return Response.json({ id: google.email });
    if (url === "https://oauth2.googleapis.com/revoke") {
      google.revoked.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
      return new Response("", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }));
}

function startReq(origin: string | null = BOX): Request {
  return new Request(`${origin ?? BOX}/setup-api/google/connect/start`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
    body: "{}",
  });
}

const getReq = () => new Request(`${BOX}/setup-api/google/connect`);
const disconnectReq = (body = JSON.stringify({ email: "owner@example.com" })) => new Request(`${BOX}/setup-api/google/connect/disconnect`, {
  method: "POST", headers: { origin: BOX }, body,
});

async function started(origin = BOX): Promise<URL> {
  const res = await START(startReq(origin));
  expect(res.status).toBe(200);
  return new URL((await res.json()).url);
}

/**
 * The callback the clawbox.com relay sends the browser to (docs/agents/google-connect.md):
 * the origin read out of the state, the fixed path, Google's parameters. It
 * rebuilds the query, so it does not check the relay's byte-for-byte copy.
 */
function throughRelay(consent: URL, googleQuery: Record<string, string>): Request {
  const state = consent.searchParams.get("state") ?? "";
  const [version, b64] = state.split(".");
  expect(version).toBe("v1");
  const origin = Buffer.from(b64, "base64url").toString("utf-8");
  const query = new URLSearchParams({ ...googleQuery, state }).toString();
  return new Request(`${origin}/setup-api/google/connect/callback?${query}`);
}

async function connect(): Promise<Response> {
  const consent = await started();
  return CALLBACK(throughRelay(consent, { code: "4/test-code", scope: google.scope }));
}

/** Hold Google's token endpoint: `reached` once a callback is exchanging its code, `release` lets it answer. */
function holdTokenExchange(): { reached: Promise<void>; release: () => void } {
  const fetchMock = vi.mocked(globalThis.fetch);
  const real = fetchMock.getMockImplementation()!;
  let reach!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  const gate = new Promise<void>((resolve) => { open = resolve; });
  fetchMock.mockImplementation(async (input, init) => {
    if (String(input) === "https://oauth2.googleapis.com/token") {
      reach();
      await gate;
    }
    return real(input, init);
  });
  return { reached, release: open };
}

/** Answer Google's revoke endpoint with `res`, everything else as before. */
function revokeAnswers(res: () => Response): void {
  const fetchMock = vi.mocked(globalThis.fetch);
  const real = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input, init) => (String(input).endsWith("/revoke") ? res() : real(input, init)));
}

beforeAll(async () => {
  restoreEnv = saveEnv(
    "CLAWBOX_ROOT", "HOME", "PATH", "HERMES_HOME", "HERMES_CONFIG", "HERMES_BIN", "BUN_BIN", "CLAWBOX_OPENCLAW_HOME",
    "CLAWBOX_EDITION", "CLAWBOX_EDITION_FILE", "CLAWBOX_GOOGLE_CLIENT_ID", "CLAWBOX_GOOGLE_CLIENT_SECRET",
    "CLAWBOX_GOOGLE_REDIRECT_URI", "CLAWBOX_GOOGLE_API_ORIGIN", "CLAWBOX_GOOGLE_CONNECT_ENABLED",
  );
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-google-connect-root-"));
  home = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-google-connect-home-"));
  hermesHome = path.join(home, ".hermes");
  editionFile = path.join(home, "edition.env");
  // What register-mcp.sh insists on before it writes: the MCP entry point, and
  // the hermes/bun binaries it names (stand-ins that succeed).
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.mkdirSync(path.join(root, "mcp"), { recursive: true });
  fs.writeFileSync(path.join(root, "mcp", "clawbox-mcp.ts"), "// stand-in\n");
  fs.symlinkSync(path.join(REPO, "scripts"), path.join(root, "scripts"));
  for (const bin of ["fake-hermes", "fake-bun"]) {
    fs.writeFileSync(path.join(home, bin), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(home, bin), 0o755);
  }
  process.env.CLAWBOX_ROOT = root;
  process.env.HOME = home;
  process.env.CLAWBOX_OPENCLAW_HOME = path.join(home, ".openclaw");
  process.env.HERMES_HOME = hermesHome;
  process.env.HERMES_CONFIG = hermesConfigPath();
  process.env.HERMES_BIN = path.join(home, "fake-hermes");
  process.env.BUN_BIN = path.join(home, "fake-bun");
  process.env.CLAWBOX_EDITION_FILE = editionFile;
  delete process.env.CLAWBOX_EDITION;
  setEdition("openclaw");
  vi.resetModules();
  routeAuth = await import("@/lib/route-auth");
  ({ GET } = await import("@/app/setup-api/google/connect/route"));
  ({ POST: START } = await import("@/app/setup-api/google/connect/start/route"));
  ({ GET: CALLBACK } = await import("@/app/setup-api/google/connect/callback/route"));
  ({ POST: DISCONNECT } = await import("@/app/setup-api/google/connect/disconnect/route"));
  ({ ensureGog } = await import("@/lib/google-connect"));
});

afterAll(() => {
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  vi.unstubAllGlobals();
  stubGoogle();
  google.scope = `${CAL_READ} ${CAL_EVENTS} ${DRIVE}`;
  google.email = "owner@example.com";
  google.tokenBodies = [];
  google.revoked = [];
  google.aboutAuth = [];
  for (const f of fs.readdirSync(path.join(root, "data"))) fs.rmSync(dataFile(f), { force: true });
  fs.rmSync(hermesHome, { recursive: true, force: true });
  fs.mkdirSync(hermesHome, { recursive: true });
  fs.writeFileSync(hermesConfigPath(), "model:\n  default: x\n");
  fs.rmSync(path.join(home, ".openclaw"), { recursive: true, force: true });
  fs.mkdirSync(path.join(home, ".openclaw"), { recursive: true });
  // What a box's onboarding leaves: the gog skill switched off (no binary then).
  fs.writeFileSync(openclawJson(), JSON.stringify({ skills: { entries: { gog: { enabled: false } } } }));
  fs.mkdirSync(path.dirname(gogBin()), { recursive: true });
  fs.writeFileSync(gogBin(), FAKE_GOG);
  fs.chmodSync(gogBin(), 0o755);
  fs.rmSync(gogLog(), { force: true });
  fs.rmSync(gogState(), { force: true });
  fs.rmSync(path.join(home, "gog-fail"), { force: true });
  setEdition("openclaw");
  process.env.CLAWBOX_GOOGLE_CLIENT_ID = CLIENT_ID;
  process.env.CLAWBOX_GOOGLE_CLIENT_SECRET = CLIENT_SECRET;
  delete process.env.CLAWBOX_GOOGLE_REDIRECT_URI;
  delete process.env.CLAWBOX_GOOGLE_API_ORIGIN;
  delete process.env.CLAWBOX_GOOGLE_CONNECT_ENABLED;
  h.denied = null;
  h.sameOrigin.mockReturnValue(true);
  h.restart.mockReset();
  h.restart.mockResolvedValue(null);
  vi.mocked(routeAuth.requireSession).mockClear();
});

describe("before the box has ClawBox's Google client", () => {
  it("reports it unconfigured (the card stays hidden) and refuses to start", async () => {
    delete process.env.CLAWBOX_GOOGLE_CLIENT_ID;
    const status = await (await GET(getReq())).json();
    expect(status).toMatchObject({ configured: false, connected: false, pending: false, shown: false });
    const res = await START(startReq());
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("not_configured");
    expect(fs.existsSync(statePath())).toBe(false);
  });
});

describe("whether Settings shows the card", () => {
  const shown = async () => (await (await GET(getReq())).json()).shown;

  it("shows it with the flag on, and with the flag off once the box has the client", async () => {
    expect(await shown()).toBe(true);
    delete process.env.CLAWBOX_GOOGLE_CLIENT_ID;
    expect(await shown()).toBe(false);
    process.env.CLAWBOX_GOOGLE_CONNECT_ENABLED = "1";
    expect(await shown()).toBe(true);
  });

  it("keeps it with the flag off and the client gone while an account is connected, and disconnects it", async () => {
    expect((await connect()).status).toBe(200);
    delete process.env.CLAWBOX_GOOGLE_CLIENT_ID;
    expect(await (await GET(getReq())).json()).toMatchObject({ configured: false, connected: true, shown: true });
    const res = await DISCONNECT(disconnectReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ connected: false, shown: false });
  });
});

describe("who may use it", () => {
  it("asks for the owner on every route and passes a refusal through", async () => {
    h.denied = Response.json({ error: "Only the box owner can do this.", code: "owner_only" }, { status: 403 });
    for (const res of [
      await GET(getReq()),
      await START(startReq()),
      await CALLBACK(new Request(`${BOX}/setup-api/google/connect/callback?state=x&code=y`)),
      await DISCONNECT(disconnectReq()),
    ]) expect(res.status).toBe(403);
    expect(vi.mocked(routeAuth.requireSession).mock.calls.every(([, opts]) => opts?.ownerOnly === true)).toBe(true);
    expect(fs.existsSync(statePath())).toBe(false);
  });

  it("refuses a start or a disconnect from another site", async () => {
    h.sameOrigin.mockReturnValue(false);
    expect((await START(startReq())).status).toBe(403);
    expect((await DISCONNECT(disconnectReq())).status).toBe(403);
  });

  it("starts only from an address the relay sends back to", async () => {
    for (const origin of ["https://evil.example", "http://8.8.8.8", "http://acme.clawbox.tech", "https://acme.clawbox.tech",
      "http://box.tail1234.ts.net", "https://box.tail1234.ts.net", null]) {
      const res = await START(startReq(origin));
      expect(res.status, String(origin)).toBe(400);
      expect((await res.json()).code).toBe("unsupported_address");
    }
    for (const origin of ["http://192.168.1.50", "http://10.0.0.7:3000", "http://clawbox.local", // public-hygiene: allow private addresses under test
      "http://localhost", "http://[fd00::5]"]) { // public-hygiene: allow private addresses under test
      expect((await START(startReq(origin))).status, origin).toBe(200);
    }
  });
});

describe("start", () => {
  it("asks Google for Calendar + drive.file only, with PKCE and a state the relay can read", async () => {
    const consent = await started("http://clawbox.local");
    expect(`${consent.origin}${consent.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const q = consent.searchParams;
    expect(q.get("client_id")).toBe(CLIENT_ID);
    expect(q.get("redirect_uri")).toBe(RELAY);
    expect(q.get("scope")?.split(" ")).toEqual([CAL_READ, CAL_EVENTS, DRIVE]);
    expect(consent.href).not.toMatch(/gmail|mail\.google/i);
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("access_type")).toBe("offline");
    expect(q.get("client_secret")).toBeNull();
    const [version, b64, nonce] = (q.get("state") ?? "").split(".");
    expect(version).toBe("v1");
    expect(Buffer.from(b64, "base64url").toString()).toBe("http://clawbox.local");
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The verifier stays on the box, 0600, and matches the challenge.
    const pending = JSON.parse(fs.readFileSync(statePath(), "utf-8"));
    expect(mode(statePath())).toBe(0o600);
    expect(crypto.createHash("sha256").update(pending.codeVerifier).digest("base64url")).toBe(q.get("code_challenge"));
    expect((await (await GET(getReq())).json()).pending).toBe(true);
  });
});

describe("OpenClaw: through the relay into gog", () => {
  it("exchanges the code on the box and hands the grant to gog with gog's own commands", async () => {
    const res = await connect();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    expect(await res.text()).toContain('data-result="connected"');

    // The box, not the relay, exchanged the code: with the secret and the verifier.
    expect(google.tokenBodies).toHaveLength(1);
    const body = google.tokenBodies[0];
    expect(Object.fromEntries(body)).toMatchObject({
      grant_type: "authorization_code", code: "4/test-code", client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: RELAY,
    });
    expect(body.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(google.aboutAuth).toEqual(["Bearer test-access-token"]);
    expect(fs.existsSync(statePath())).toBe(false);

    const calls = gogCalls();
    expect(calls.map((c) => c.args)).toEqual([
      ["--no-input", "--json", "auth", "list"],
      ["--no-input", "--json", "auth", "keyring"],
      ["--no-input", "--json", "auth", "keyring", "file"],
      ["--client", "clawbox", "--no-input", "--json", "auth", "credentials", "-"],
      ["--client", "clawbox", "--no-input", "--force", "--json", "auth", "import", "--email", "owner@example.com",
        "--refresh-token-stdin", "--services", "calendar,drive"],
    ]);
    expect(JSON.parse(calls[3].stdin)).toEqual({ web: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } });
    expect(calls[4].stdin).toBe("test-refresh-token\n");
    // One keyring password throughout, and the gateway (whose exec runs the
    // agent's gog) gets the same one in its own environment: OpenClaw blocks it
    // as a skills.entries.gog.env override.
    expect(gogEntry()).toEqual({ enabled: true, env: { GOG_ACCOUNT: "owner@example.com" } });
    const password = openclawConfig().env?.vars?.GOG_KEYRING_PASSWORD;
    expect(password).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(new Set(calls.map((c) => c.password))).toEqual(new Set([password]));
    // gog gets what it needs and none of the web server's own secrets.
    expect(calls[0].env.filter((k) => !["PWD", "SHLVL", "_"].includes(k))).toEqual(["GOG_KEYRING_PASSWORD", "HOME", "LANG", "PATH"]);

    expect(mode(recordPath())).toBe(0o600);
    expect(fs.existsSync(tokenPath())).toBe(false);
    expect(await (await GET(getReq())).json()).toMatchObject({
      configured: true, connected: true, email: "owner@example.com", scopes: [CAL_READ, CAL_EVENTS, DRIVE], pending: false,
    });
    expect((await START(startReq())).status).toBe(409);
  });

  it("keeps a keyring password the owner already has, and records only the services granted", async () => {
    const owners = {
      env: { vars: { GOG_KEYRING_PASSWORD: "owners-password" } },
      skills: { entries: { gog: { enabled: true, env: { GOG_ACCOUNT: "me@example.org" } } } },
    };
    fs.writeFileSync(openclawJson(), JSON.stringify(owners));
    google.scope = CAL_READ;
    google.email = "cal@example.com";
    expect((await connect()).status).toBe(200);
    const calls = gogCalls();
    expect(calls.every((c) => c.password === "owners-password")).toBe(true);
    expect(calls.at(-1)?.args.slice(-2)).toEqual(["--services", "calendar"]);
    expect(openclawConfig()).toEqual(owners);
    expect((await (await GET(getReq())).json()).scopes).toEqual([CAL_READ]);
  });

  it("uses the password the owner keeps in the gateway's ~/.openclaw/.env", async () => {
    fs.writeFileSync(path.join(home, ".openclaw", ".env"), "OTHER=1\nexport GOG_KEYRING_PASSWORD='dotenv-password'\n");
    expect((await connect()).status).toBe(200);
    expect(gogCalls().every((c) => c.password === "dotenv-password")).toBe(true);
    expect(openclawConfig().env).toBeUndefined();
    await DISCONNECT(disconnectReq());
    expect(openclawConfig()).toEqual({ skills: { entries: { gog: { enabled: false } } } });
  });

  it("disconnect revokes, removes ClawBox's account and client from gog, and puts the config back", async () => {
    await connect();
    fs.rmSync(gogLog());
    const res = await DISCONNECT(disconnectReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ connected: false, email: null, revoked: true });
    expect(google.revoked).toEqual(["test-refresh-token"]);
    const removals = gogCalls().map((c) => c.args).filter((a) => a.includes("remove"));
    expect(removals).toEqual([
      ["--client", "clawbox", "--no-input", "--force", "--json", "auth", "remove", "owner@example.com"],
      ["--client", "clawbox", "--no-input", "--force", "--json", "auth", "credentials", "remove"],
    ]);
    // The file keyring this connect chose goes back to gog's default once the keyring is empty.
    expect(gogCalls().at(-1)?.args).toEqual(["--no-input", "--json", "auth", "keyring", "auto"]);
    expect(JSON.parse(fs.readFileSync(gogState(), "utf-8"))).toMatchObject({ backend: "auto", clients: [], accounts: [] });
    expect(openclawConfig()).toEqual({ skills: { entries: { gog: { enabled: false } } } });
    expect(fs.existsSync(recordPath())).toBe(false);
    // And a second connect sets it up again.
    expect((await connect()).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(gogState(), "utf-8")).backend).toBe("file");
  });

  it("disconnects only the account the owner confirmed: another one connected since is left alone", async () => {
    expect((await connect()).status).toBe(200);
    const other = await DISCONNECT(disconnectReq(JSON.stringify({ email: "someone-else@example.com" })));
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ code: "connection_changed", connected: true, email: "owner@example.com" });
    expect(google.revoked).toEqual([]);
    expect(fs.existsSync(recordPath())).toBe(true);
    expect(JSON.parse(fs.readFileSync(gogState(), "utf-8")).accounts).toHaveLength(1);
    // A request that names no account disconnects nothing.
    const unnamed = await DISCONNECT(disconnectReq("{}"));
    expect(unnamed.status).toBe(400);
    expect(await unnamed.json()).toMatchObject({ code: "email_required", connected: true });
    expect(google.revoked).toEqual([]);
    const same = await DISCONNECT(disconnectReq(JSON.stringify({ email: "Owner@example.com" })));
    expect(same.status).toBe(200);
    expect(google.revoked).toEqual(["test-refresh-token"]);
    expect(fs.existsSync(recordPath())).toBe(false);
  });

  it("keeps everything when Google cannot be reached to revoke, so a retry still can", async () => {
    await connect();
    const fetchMock = vi.mocked(globalThis.fetch);
    const real = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input, init) => (String(input).endsWith("/revoke")
      ? new Response("busy", { status: 503 })
      : real!(input, init)));
    const res = await DISCONNECT(disconnectReq());
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "revoke_failed", connected: true });
    expect(fs.existsSync(recordPath())).toBe(true);
    expect(JSON.parse(fs.readFileSync(gogState(), "utf-8")).accounts).toHaveLength(1);
    // Google says the token is already gone: that is a disconnect.
    fetchMock.mockImplementation(async (input, init) => (String(input).endsWith("/revoke")
      ? Response.json({ error: "invalid_token" }, { status: 400 })
      : real!(input, init)));
    const retry = await DISCONNECT(disconnectReq());
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ connected: false, revoked: false });
    expect(fs.existsSync(recordPath())).toBe(false);
  });

  it("refuses an account the owner already set up in gog with their own client", async () => {
    fs.writeFileSync(gogState(), JSON.stringify({
      backend: "file", clients: ["default"], accounts: [{ email: "owner@example.com", client: "default" }],
    }));
    const res = await connect();
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('data-result="own_account"');
    expect(google.revoked).toEqual([]);
    expect(JSON.parse(fs.readFileSync(gogState(), "utf-8"))).toEqual({
      backend: "file", clients: ["default"], accounts: [{ email: "owner@example.com", client: "default" }],
    });
    expect(openclawConfig()).toEqual({ skills: { entries: { gog: { enabled: false } } } });
    expect(fs.existsSync(recordPath())).toBe(false);
  });

  it("never sends the client secret to a stand-in that is not on loopback", async () => {
    process.env.CLAWBOX_GOOGLE_API_ORIGIN = "https://evil.example";
    expect((await connect()).status).toBe(200);
    expect(google.tokenBodies).toHaveLength(1);
  });

  it("leaves the owner's own gog client and accounts alone, with the password and switch they need", async () => {
    fs.writeFileSync(gogState(), JSON.stringify({
      backend: "file", clients: ["default"], accounts: [{ email: "me@example.org", client: "default" }],
    }));
    const owners = { env: { vars: { GOG_KEYRING_PASSWORD: "pw" } }, skills: { entries: { gog: { enabled: true } } } };
    fs.writeFileSync(openclawJson(), JSON.stringify(owners));
    await connect();
    expect(gogCalls().map((c) => c.args.join(" "))).not.toContain("--no-input --json auth keyring file");
    await DISCONNECT(disconnectReq());
    expect(JSON.parse(fs.readFileSync(gogState(), "utf-8"))).toMatchObject({
      clients: ["default"], accounts: [{ email: "me@example.org", client: "default" }],
    });
    expect(openclawConfig()).toEqual(owners);
  });

  it("undoes a connect gog could not finish on this box only, without revoking at Google", async () => {
    fs.writeFileSync(path.join(home, "gog-fail"), "auth import");
    const res = await connect();
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('data-result="store_failed"');
    expect(google.revoked).toEqual([]);
    expect(JSON.parse(fs.readFileSync(gogState(), "utf-8")).clients).toEqual([]);
    // The file keyring it chose before the import failed goes back to gog's default too.
    expect(JSON.parse(fs.readFileSync(gogState(), "utf-8")).backend).toBe("auto");
    expect(openclawConfig()).toEqual({ skills: { entries: { gog: { enabled: false } } } });
    expect(fs.existsSync(recordPath())).toBe(false);
  });

  it("a gog failure before any gog write leaves nothing to undo: no record, no Disconnect asked, a new connect works", async () => {
    // gog's first `auth list` fails: nothing was written to gog yet.
    fs.writeFileSync(path.join(home, "gog-fail"), "auth");
    const res = await connect();
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('data-result="store_failed"');
    expect(google.revoked).toEqual([]);
    expect(fs.existsSync(recordPath())).toBe(false);
    expect(gogCalls().map((c) => c.args.join(" "))).toEqual(["--no-input --json auth list"]);
    expect(await (await GET(getReq())).json()).toMatchObject({ connected: false, pending: false });
    fs.rmSync(path.join(home, "gog-fail"));
    expect((await connect()).status).toBe(200);
  });

  it("puts gog's keyring backend back when switching it to the file keyring changed it and then failed", async () => {
    fs.writeFileSync(path.join(home, "gog-fail"), "after auth keyring file\nnever");
    const res = await connect();
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('data-result="store_failed"');
    expect(JSON.parse(fs.readFileSync(gogState(), "utf-8"))).toMatchObject({ backend: "auto", clients: [], accounts: [] });
    expect(fs.existsSync(recordPath())).toBe(false);
  });

  it("on a box with both runtimes, a connect that stopped inside gog marks only gog for Disconnect", async () => {
    setEdition("dual");
    fs.writeFileSync(path.join(home, "gog-fail"), "auth import\nauth credentials list");
    const res = await connect();
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('data-result="undo_incomplete"');
    const record = JSON.parse(fs.readFileSync(recordPath(), "utf-8"));
    expect(record.gogStarted).toMatchObject({ keyringSet: true });
    // Hermes was never reached, so there is nothing of it to clean.
    expect(record.hermesStarted).toBeUndefined();
  });

  it("a connect that stopped inside gog and could not be undone leaves Disconnect what it needs to clean gog", async () => {
    // The import fails after the keyring and the client were set up; the undo then fails too.
    fs.writeFileSync(path.join(home, "gog-fail"), "auth import\nauth credentials list");
    const res = await connect();
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('data-result="undo_incomplete"');
    expect(JSON.parse(fs.readFileSync(gogState(), "utf-8"))).toMatchObject({ backend: "file", clients: ["clawbox"], accounts: [] });
    fs.rmSync(path.join(home, "gog-fail"));
    expect((await DISCONNECT(disconnectReq())).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(gogState(), "utf-8"))).toMatchObject({ backend: "auto", clients: [], accounts: [] });
    // The keyring password the connect made up (no config held it) opened gog for the cleanup too.
    expect(new Set(gogCalls().map((c) => c.password)).size).toBe(1);
    expect(openclawConfig()).toEqual({ skills: { entries: { gog: { enabled: false } } } });
    expect(fs.existsSync(recordPath())).toBe(false);
  });

  it("does not promise Disconnect can finish an undo when the record for it cannot be written", async () => {
    fs.writeFileSync(path.join(home, "gog-fail"), "auth import\nauth credentials list");
    const rename = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (String(to) === recordPath()) throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
      return fs.renameSync(from, to);
    });
    let res: Response;
    try {
      res = await connect();
    } finally {
      rename.mockRestore();
    }
    expect(res.status).toBe(500);
    const page = await res.text();
    expect(page).toContain('data-result="undo_unrecorded"');
    expect(page).not.toContain("Press Disconnect");
    // No record is left, so Disconnect cannot finish; and on Hermes a leftover token makes a new start own_client.
    expect(page).not.toContain("Connect Google again");
    expect(page).toContain("so Disconnect cannot remove what is left. Contact ClawBox support.");
    expect(fs.existsSync(recordPath())).toBe(false);
  });

  it("leaves gog switched off when the owner turned it off while connected", async () => {
    fs.writeFileSync(openclawJson(), JSON.stringify({ skills: { entries: { gog: { enabled: true } } } }));
    expect((await connect()).status).toBe(200);
    const config = openclawConfig() as { skills: { entries: { gog: Record<string, unknown> } } };
    config.skills.entries.gog.enabled = false;
    fs.writeFileSync(openclawJson(), JSON.stringify(config));
    expect((await DISCONNECT(disconnectReq())).status).toBe(200);
    expect(gogEntry()).toEqual({ enabled: false });
  });

  it("keeps everything when Google refuses the revoke without saying the token is gone", async () => {
    await connect();
    revokeAnswers(() => Response.json({ error: "invalid_request" }, { status: 400 }));
    const res = await DISCONNECT(disconnectReq());
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "revoke_failed", connected: true });
    expect(fs.existsSync(recordPath())).toBe(true);
    expect(JSON.parse(fs.readFileSync(gogState(), "utf-8")).accounts).toHaveLength(1);
  });

  it("never lets a redirect carry the client secret or the refresh token on", async () => {
    await connect();
    await DISCONNECT(disconnectReq());
    const posts = vi.mocked(globalThis.fetch).mock.calls
      .filter(([input]) => ["https://oauth2.googleapis.com/token", "https://oauth2.googleapis.com/revoke"].includes(String(input)));
    expect(posts).toHaveLength(2);
    for (const [, init] of posts) expect(init?.redirect).toBe("error");
  });
});

describe("callback refusals", () => {
  it("refuses an answer for another sign-in and keeps the pending one", async () => {
    const consent = await started();
    const forged = new URL(consent);
    forged.searchParams.set("state", `v1.${Buffer.from(BOX).toString("base64url")}.${"A".repeat(43)}`);
    const res = await CALLBACK(throughRelay(forged, { code: "4/other" }));
    expect(res.status).toBe(403);
    expect(google.tokenBodies).toHaveLength(0);
    expect(fs.existsSync(statePath())).toBe(true);
    expect(gogCalls()).toEqual([]);
  });

  it("refuses an expired sign-in", async () => {
    const consent = await started();
    const pending = JSON.parse(fs.readFileSync(statePath(), "utf-8"));
    fs.writeFileSync(statePath(), JSON.stringify({ ...pending, createdAt: Date.now() - 11 * 60 * 1000 }));
    expect((await CALLBACK(throughRelay(consent, { code: "4/late" }))).status).toBe(400);
    expect(google.tokenBodies).toHaveLength(0);
  });

  it("takes a refusal on Google's page as nothing connected", async () => {
    const consent = await started();
    const res = await CALLBACK(throughRelay(consent, { error: "access_denied" }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('data-result="denied"');
    expect(fs.existsSync(statePath())).toBe(false);
  });

  it("refuses, before any lookup, a grant of calendar events alone, which cannot say whose account it is", async () => {
    google.scope = CAL_EVENTS;
    const res = await connect();
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('data-result="scope_too_narrow"');
    expect(google.aboutAuth).toEqual([]);
    expect(google.revoked).toEqual([]);
    expect(fs.existsSync(recordPath())).toBe(false);
    expect(gogCalls()).toEqual([]);
  });

  it("refuses, without an exchange, a state another callback claimed first", async () => {
    const consent = await started();
    const rename = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      // Another server on the same data/ took it a moment earlier.
      if (String(from) === statePath()) fs.rmSync(statePath());
      return fs.renameSync(from, to);
    });
    try {
      const res = await CALLBACK(throughRelay(consent, { code: "4/test-code", scope: google.scope }));
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('data-result="no_session"');
    } finally {
      rename.mockRestore();
    }
    expect(google.tokenBodies).toHaveLength(0);
    expect(fs.existsSync(recordPath())).toBe(false);
  });

  it("refuses, without an exchange, a state it cannot claim", async () => {
    const consent = await started();
    const denied = (file: unknown) => String(file) === statePath();
    const eacces = () => Object.assign(new Error("permission denied"), { code: "EACCES" });
    const rename = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (denied(from)) throw eacces();
      return fs.renameSync(from, to);
    });
    const unlink = vi.spyOn(fs.promises, "unlink").mockImplementation(async (file) => {
      if (denied(file)) throw eacces();
      return fs.unlinkSync(file);
    });
    try {
      const res = await CALLBACK(throughRelay(consent, { code: "4/test-code", scope: google.scope }));
      expect(res.status).toBe(500);
      expect(await res.text()).toContain('data-result="claim_failed"');
    } finally {
      rename.mockRestore();
      unlink.mockRestore();
    }
    expect(google.tokenBodies).toHaveLength(0);
    expect(fs.existsSync(recordPath())).toBe(false);
  });

  it("drops, without revoking at Google, a grant that allowed none of the scopes", async () => {
    google.scope = "openid";
    const res = await connect();
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('data-result="no_scopes"');
    expect(google.revoked).toEqual([]);
    expect(fs.existsSync(recordPath())).toBe(false);
    expect(fs.existsSync(statePath())).toBe(false);
    expect(gogCalls()).toEqual([]);
  });

  // Every ClawBox shares one Google client: a revoke here would end this
  // account's sign-in on every box, so a refusal only drops this box's tokens.
  it("drops, without revoking at Google, a grant that does not say whose account it is", async () => {
    google.email = "";
    const res = await connect();
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('data-result="no_email"');
    expect(google.revoked).toEqual([]);
    expect(fs.existsSync(recordPath())).toBe(false);
    expect(fs.existsSync(statePath())).toBe(false);
  });

  it("drops, without revoking at Google, an answer with no lasting sign-in", async () => {
    const fetchMock = vi.mocked(globalThis.fetch);
    const real = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input) === "https://oauth2.googleapis.com/token"
      ? Response.json({ access_token: "test-access-token", scope: google.scope })
      : real(input, init)));
    const res = await connect();
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('data-result="no_refresh_token"');
    expect(fetchMock.mock.calls.filter(([input]) => String(input).endsWith("/revoke"))).toEqual([]);
  });

  it("drops, without revoking at Google, a second sign-in that finished while one is connected", async () => {
    expect((await connect()).status).toBe(200);
    const record = fs.readFileSync(recordPath());
    expect((await DISCONNECT(disconnectReq())).status).toBe(200);
    google.revoked = [];
    const consent = await started();
    fs.writeFileSync(recordPath(), record);
    const res = await CALLBACK(throughRelay(consent, { code: "4/test-code", scope: google.scope }));
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('data-result="already_connected"');
    expect(google.revoked).toEqual([]);
    expect(fs.readFileSync(recordPath())).toEqual(record);
  });
});

describe("one sign-in step at a time", () => {
  it("keeps the card polling while a callback is still exchanging its code", async () => {
    const consent = await started();
    const hold = holdTokenExchange();
    const callback = CALLBACK(throughRelay(consent, { code: "4/test-code", scope: google.scope }));
    await hold.reached;
    expect(await (await GET(getReq())).json()).toMatchObject({ pending: true, connected: false });
    hold.release();
    expect((await callback).status).toBe(200);
    expect(await (await GET(getReq())).json()).toMatchObject({ pending: false, connected: true });
  });

  it("keeps the card polling when the callback finishes while a status read is still under way", async () => {
    const consent = await started();
    const hold = holdTokenExchange();
    const callback = CALLBACK(throughRelay(consent, { code: "4/test-code", scope: google.scope }));
    await hold.reached;
    // The status read takes the files as they are now (pending sign-in claimed, no
    // record yet), but its answer arrives only after the callback has finished.
    const realRead = fs.promises.readFile.bind(fs.promises);
    const watched = new Set([recordPath(), statePath()]);
    let callbackDone!: () => void;
    const done = new Promise<void>((resolve) => { callbackDone = resolve; });
    const read = vi.spyOn(fs.promises, "readFile").mockImplementation(async (...args: Parameters<typeof fs.promises.readFile>) => {
      const file = String(args[0]);
      if (!watched.delete(file)) return realRead(...args);
      const result = await realRead(...args).then((value) => ({ value }), (error: unknown) => ({ error }));
      await done;
      if ("error" in result) throw result.error;
      return result.value;
    });
    try {
      const status = GET(getReq());
      await vi.waitFor(() => expect(watched.size).toBe(0));
      hold.release();
      expect((await callback).status).toBe(200);
      callbackDone();
      const body = await (await status).json();
      // Never "not connected and nothing pending" for a sign-in that just landed.
      expect(body.pending || body.connected).toBe(true);
      expect(body).toMatchObject({ connected: true, pending: false, email: "owner@example.com" });
    } finally {
      read.mockRestore();
    }
  });

  it("keeps the card polling when another sign-in finishes while the status read is re-reading", async () => {
    const consent = await started();
    const hold = holdTokenExchange();
    const first = CALLBACK(throughRelay(consent, { code: "4/test-code", scope: google.scope }));
    await hold.reached;
    // Hold the status read's record and state reads, each round until its gate opens.
    const realRead = fs.promises.readFile.bind(fs.promises);
    const watched = [recordPath(), statePath()];
    let armed: { left: number; gate: Promise<void> } | null = null;
    const arm = () => {
      let open!: () => void;
      armed = { left: watched.length, gate: new Promise<void>((resolve) => { open = resolve; }) };
      return open;
    };
    const read = vi.spyOn(fs.promises, "readFile").mockImplementation(async (...args: Parameters<typeof fs.promises.readFile>) => {
      const round = armed;
      if (!round || round.left === 0 || !watched.includes(String(args[0]))) return realRead(...args);
      round.left -= 1;
      const result = await realRead(...args).then((value) => ({ value }), (error: unknown) => ({ error }));
      await round.gate;
      if ("error" in result) throw result.error;
      return result.value;
    });
    try {
      const openFirst = arm();
      const status = GET(getReq());
      await vi.waitFor(() => expect(armed?.left).toBe(0));
      // The first sign-in fails (no scope of ours), so the status read re-reads...
      google.scope = "openid";
      hold.release();
      expect((await first).status).toBe(400);
      const openRetry = arm();
      openFirst();
      await vi.waitFor(() => expect(armed?.left).toBe(0));
      // ...and a second sign-in connects while that re-read is still under way.
      google.scope = `${CAL_READ} ${CAL_EVENTS} ${DRIVE}`;
      armed = null;
      expect((await connect()).status).toBe(200);
      openRetry();
      const body = await (await status).json();
      // Never "not connected and nothing pending" for a sign-in that just landed.
      expect(body.pending || body.connected).toBe(true);
    } finally {
      read.mockRestore();
    }
  });

  it("a disconnect waits for a callback already exchanging its code, then removes what it connected", async () => {
    const consent = await started();
    const hold = holdTokenExchange();
    const callback = CALLBACK(throughRelay(consent, { code: "4/test-code", scope: google.scope }));
    await hold.reached;
    let answered = false;
    const disconnect = DISCONNECT(disconnectReq()).then((res) => { answered = true; return res; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(answered).toBe(false);
    hold.release();
    expect((await callback).status).toBe(200);
    const res = await disconnect;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ connected: false, revoked: true });
    expect(google.revoked).toEqual(["test-refresh-token"]);
    expect(fs.existsSync(recordPath())).toBe(false);
  });

  it("exchanges the code once when the same answer comes back twice at once", async () => {
    const consent = await started();
    const again = () => CALLBACK(throughRelay(consent, { code: "4/test-code", scope: google.scope }));
    const statuses = (await Promise.all([again(), again()])).map((r) => r.status);
    expect(statuses.sort()).toEqual([200, 400]);
    expect(google.tokenBodies).toHaveLength(1);
  });

  it("a start while a callback is exchanging waits for it, and does not stack a second sign-in", async () => {
    const consent = await started();
    const hold = holdTokenExchange();
    const callback = CALLBACK(throughRelay(consent, { code: "4/test-code", scope: google.scope }));
    await hold.reached;
    const second = START(startReq());
    hold.release();
    expect((await callback).status).toBe(200);
    const res = await second;
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("already_connected");
    expect(fs.existsSync(statePath())).toBe(false);
  });
});

describe("gog itself", () => {
  it("fetches only the pinned gogcli release, and refuses one that does not match its digest", async () => {
    fs.rmSync(gogBin());
    process.env.PATH = "/nonexistent";
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      fetched.push(String(input));
      return new Response(new Uint8Array([1, 2, 3]));
    }));
    try {
      await expect(ensureGog()).rejects.toThrow(/pinned sha256/);
    } finally {
      process.env.PATH = restorePath;
    }
    expect(fetched).toHaveLength(1);
    expect(fetched[0]).toMatch(/^https:\/\/github\.com\/openclaw\/gogcli\/releases\/download\/v0\.48\.2\/gogcli_0\.48\.2_linux_(amd64|arm64)\.tar\.gz$/);
    expect(fs.existsSync(gogBin())).toBe(false);
  });
});


withScript("Hermes: google-workspace's files, through the real register-mcp.sh", () => {
  beforeEach(() => setEdition("hermes"));

  it("writes the skill's two files, releases the skill, and a disconnect puts it all back", async () => {
    expect((await connect()).status).toBe(200);
    const token = JSON.parse(fs.readFileSync(tokenPath(), "utf-8"));
    expect(token).toMatchObject({
      token: "test-access-token", refresh_token: "test-refresh-token", token_uri: "https://oauth2.googleapis.com/token",
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scopes: [CAL_READ, CAL_EVENTS, DRIVE],
    });
    expect(mode(tokenPath())).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(secretPath(), "utf-8")).web).toMatchObject({ client_id: CLIENT_ID, redirect_uris: [RELAY] });
    expect(disabledSkills()).not.toContain("google-workspace");
    expect(gogCalls()).toEqual([]);

    expect((await DISCONNECT(disconnectReq())).status).toBe(200);
    expect(fs.existsSync(tokenPath())).toBe(false);
    expect(fs.existsSync(secretPath())).toBe(false);
    expect(disabledSkills()).toContain("google-workspace");
  });

  it("refuses at the callback a sign-in the owner set up by hand after the start", async () => {
    const consent = await started();
    const own = { refresh_token: "owners", client_id: "111-own.apps.googleusercontent.com" };
    fs.writeFileSync(tokenPath(), JSON.stringify(own));
    const res = await CALLBACK(throughRelay(consent, { code: "4/test-code", scope: google.scope }));
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('data-result="own_client"');
    expect(google.revoked).toEqual([]);
    expect(JSON.parse(fs.readFileSync(tokenPath(), "utf-8"))).toEqual(own);
  });

  it("leaves a sign-in the owner made with their own client alone", async () => {
    const own = { refresh_token: "owners", client_id: "111-own.apps.googleusercontent.com" };
    fs.writeFileSync(tokenPath(), JSON.stringify(own));
    expect((await (await GET(getReq())).json()).ownClient).toBe(true);
    const res = await START(startReq());
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("own_client");
    expect(JSON.parse(fs.readFileSync(tokenPath(), "utf-8"))).toEqual(own);
  });

  it("undoes a connect Hermes did not take up, and says so", async () => {
    h.restart.mockResolvedValueOnce(false);
    const res = await connect();
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('data-result="apply_failed"');
    expect(google.revoked).toEqual([]);
    expect(fs.existsSync(recordPath())).toBe(false);
    expect(fs.existsSync(tokenPath())).toBe(false);
    expect(fs.existsSync(secretPath())).toBe(false);
    expect(disabledSkills()).toContain("google-workspace");
    expect(await (await GET(getReq())).json()).toMatchObject({ connected: false, pending: false });
  });

  it("keeps the record when Hermes did not take the undo of a connect up either, so Disconnect finishes it", async () => {
    h.restart.mockResolvedValue(false);
    const res = await connect();
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('data-result="undo_incomplete"');
    expect(google.revoked).toEqual([]);
    expect(fs.existsSync(recordPath())).toBe(true);
    expect(fs.existsSync(tokenPath())).toBe(false);
    h.restart.mockResolvedValue(null);
    revokeAnswers(() => Response.json({ error: "invalid_token" }, { status: 400 }));
    expect((await DISCONNECT(disconnectReq())).status).toBe(200);
    expect(fs.existsSync(recordPath())).toBe(false);
    expect(disabledSkills()).toContain("google-workspace");
  });

  it("a connect that stopped inside the Hermes files and could not be undone leaves Disconnect what it needs to clean them", async () => {
    const eacces = () => Object.assign(new Error("permission denied"), { code: "EACCES" });
    // The token file is written, the client file is not; removing the token then fails too.
    const rename = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (String(to) === secretPath()) throw eacces();
      return fs.renameSync(from, to);
    });
    const unlink = vi.spyOn(fs.promises, "unlink").mockImplementation(async (file) => {
      if (String(file) === tokenPath()) throw eacces();
      return fs.unlinkSync(file);
    });
    let res: Response;
    try {
      res = await connect();
    } finally {
      rename.mockRestore();
      unlink.mockRestore();
    }
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('data-result="undo_incomplete"');
    expect(fs.existsSync(tokenPath())).toBe(true);
    expect((await DISCONNECT(disconnectReq())).status).toBe(200);
    expect(fs.existsSync(tokenPath())).toBe(false);
    expect(fs.existsSync(secretPath())).toBe(false);
    expect(fs.existsSync(recordPath())).toBe(false);
    expect(disabledSkills()).toContain("google-workspace");
  });

  it("keeps the record when Hermes did not take a disconnect up, so Disconnect again finishes it", async () => {
    expect((await connect()).status).toBe(200);
    h.restart.mockResolvedValue(false);
    const res = await DISCONNECT(disconnectReq());
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "apply_failed", connected: true });
    expect(fs.existsSync(recordPath())).toBe(true);
    expect(fs.existsSync(tokenPath())).toBe(false);
    // The retry: Google already forgot the token, Hermes takes the change up now.
    h.restart.mockResolvedValue(null);
    revokeAnswers(() => Response.json({ error: "invalid_token", error_description: "Token expired or revoked" }, { status: 400 }));
    const retry = await DISCONNECT(disconnectReq());
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ connected: false, revoked: false });
    expect(fs.existsSync(recordPath())).toBe(false);
    expect(disabledSkills()).toContain("google-workspace");
  });

  it("finishes a disconnect on a box switched to OpenClaw since, with no Hermes left to ask", async () => {
    expect((await connect()).status).toBe(200);
    setEdition("openclaw");
    h.restart.mockResolvedValue(false);
    const res = await DISCONNECT(disconnectReq());
    expect(res.status).toBe(200);
    expect(fs.existsSync(recordPath())).toBe(false);
    expect(fs.existsSync(tokenPath())).toBe(false);
  });

  it("leaves a client file the connect did not write, even one that names ClawBox's client", async () => {
    fs.writeFileSync(secretPath(), JSON.stringify({ installed: { client_id: "111-own.apps.googleusercontent.com" } }));
    expect((await connect()).status).toBe(200);
    const owners = { installed: { client_id: CLIENT_ID, client_secret: "owners-copy" } };
    fs.writeFileSync(secretPath(), JSON.stringify(owners));
    expect((await DISCONNECT(disconnectReq())).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(secretPath(), "utf-8"))).toEqual(owners);
  });

  it("keeps google-workspace off for a record that names no client", () => {
    fs.writeFileSync(recordPath(), JSON.stringify({ email: "owner@example.com", refreshToken: "x", hermes: {} }));
    fs.writeFileSync(tokenPath(), JSON.stringify({ refresh_token: "test-refresh-token" }));
    execFileSync("/bin/bash", [path.join(root, "scripts", "register-mcp.sh")], {
      env: { ...process.env, CLAWBOX_ROOT: root, HOME: home },
      stdio: "ignore",
    });
    expect(disabledSkills()).toContain("google-workspace");
  });
});
