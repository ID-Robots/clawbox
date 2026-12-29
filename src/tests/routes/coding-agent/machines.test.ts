/**
 * /setup-api/coding-agent/machines (+ /probe, /test) — the coding agent's
 * Machines (TASK-3655, src/lib/coding-machines.ts).
 *
 * The properties under test: the owner's cookie and the MCP bearer are
 * admitted, a signed-in non-owner is 403 `owner_only` and nobody else gets in;
 * probe → add → list → test → remove works end to end with the real store and
 * secret store; no answer ever carries the private key; refusals are
 * { error, kind }.
 *
 * child_process is mocked: ssh-keyscan and ssh answer from a script.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { createSessionCookie } from "@/lib/auth";
import { saveEnv } from "@/tests/helpers/env";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";

const proc = vi.hoisted(() => ({ calls: [] as { bin: string; argv: string[] }[], scan: "", probe: "" }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const { EventEmitter } = await import("events");
  const spawn = (bin: string, argv: string[]) => {
    proc.calls.push({ bin, argv: [...argv] });
    const child = new EventEmitter() as InstanceType<typeof EventEmitter> & Record<string, unknown>;
    const stdout = new EventEmitter();
    child.stdout = stdout;
    child.stderr = new EventEmitter();
    child.kill = () => true;
    setTimeout(() => {
      stdout.emit("data", Buffer.from(bin === "ssh-keyscan" ? proc.scan : proc.probe));
      child.emit("close", 0);
    }, 0);
    return child;
  };
  return { ...actual, default: { ...actual, spawn }, spawn };
});

const MCP_TOKEN = "mcp-bearer-token-for-the-agent-0123456789";
const ALICE = { username: "alice", createdAt: "2026-09-27T10:00:00.000Z", sv: "a1b2c3d4e5f60718" };
const HOST = "203.0.113.20";

function sshString(b: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(b.length);
  return Buffer.concat([length, b]);
}

let session: SessionFixture;
let restore: () => void;
let privateKey: string;
let fingerprint: string;
let routes: {
  main: typeof import("@/app/setup-api/coding-agent/machines/route");
  probe: typeof import("@/app/setup-api/coding-agent/machines/probe/route");
  test: typeof import("@/app/setup-api/coding-agent/machines/test/route");
};

type Auth = { cookie?: string; bearer?: string; origin?: string };

function request(method: string, url: string, auth: Auth, body?: unknown): Request {
  const headers: Record<string, string> = { host: "localhost" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (auth.cookie) headers.cookie = auth.cookie;
  if (auth.bearer) headers.authorization = `Bearer ${auth.bearer}`;
  if (auth.origin !== undefined) headers.origin = auth.origin;
  return new Request(`http://localhost/setup-api/coding-agent/machines${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

function userCookie(): string {
  const dataDir = path.join(session.root, "data");
  const configPath = path.join(dataDir, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
  config.clawbox_users = [ALICE];
  fs.writeFileSync(configPath, JSON.stringify(config));
  const secret = fs.readFileSync(path.join(dataDir, ".session-secret"), "utf8");
  return `clawbox_session=${createSessionCookie(3600, secret, 0, { u: ALICE.username, sv: ALICE.sv })}`;
}

/** The owner's Remote machines switch, written where the box keeps it; undefined takes the key out. */
function machinesSwitch(on: boolean | undefined): void {
  const configPath = path.join(session.root, "data", "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(configPath, "utf8")), coding_agent_machines_enabled: on }));
}

const owner = () => ({ cookie: session.cookie });
const agent = () => ({ bearer: MCP_TOKEN });
const keyBody = () => privateKey.split("\n")[1];

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_MCP_TOKEN");
  process.env.CLAWBOX_MCP_TOKEN = MCP_TOKEN;
  session = installSessionFixture();
  machinesSwitch(true);
  const raw = crypto.generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const blob = Buffer.concat([sshString(Buffer.from("ssh-ed25519")), sshString(raw)]).toString("base64");
  fingerprint = `SHA256:${crypto.createHash("sha256").update(Buffer.from(blob, "base64")).digest("base64").replace(/=+$/, "")}`;
  privateKey = crypto.generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  proc.calls = [];
  proc.scan = `${HOST} ssh-ed25519 ${blob}\n`;
  proc.probe = ["CBM:reach", "CBM:proc", "CBM:disk 10485760", "CBM:git git version 2.43.0", "CBM:node v22.11.0", "CBM:claude 2.1.0 (Claude Code)", "CBM:end"].join("\n");
  vi.resetModules();
  (await import("@/lib/project-secrets"))._resetSecretKeyCacheForTests();
  routes = {
    main: await import("@/app/setup-api/coding-agent/machines/route"),
    probe: await import("@/app/setup-api/coding-agent/machines/probe/route"),
    test: await import("@/app/setup-api/coding-agent/machines/test/route"),
  };
});

afterEach(() => {
  session.cleanup();
  restore();
});

describe("who may call", () => {
  it("admits the owner's session and the box's own agent", async () => {
    for (const auth of [owner(), agent()]) {
      const res = await routes.main.GET(request("GET", "", auth));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ machines: [], budget: expect.objectContaining({ capEur: 200, spentEur: 0, level: "ok" }) });
    }
  });

  it("refuses a signed-in non-owner with 403 owner_only, on every route, before anything runs", async () => {
    const cookie = userCookie();
    const answers = [
      await routes.main.GET(request("GET", "", { cookie })),
      await routes.main.POST(request("POST", "", { cookie }, { kind: "ssh" })),
      await routes.main.DELETE(request("DELETE", "?id=build-pc", { cookie })),
      await routes.probe.POST(request("POST", "/probe", { cookie }, { host: HOST })),
      await routes.test.POST(request("POST", "/test", { cookie }, { id: "build-pc" })),
    ];
    for (const res of answers) {
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ kind: "owner_only" });
    }
    expect(proc.calls).toEqual([]);
  });

  it("leaves adding a machine to the owner's own session: the agent's add and host-key read are 403 owner_only, nothing probed or saved (TASK-3655)", async () => {
    const answers = [
      await routes.probe.POST(request("POST", "/probe", agent(), { host: HOST, port: 22 })),
      await routes.main.POST(request("POST", "", agent(), { kind: "ssh", name: "build-pc", host: HOST, port: 22, user: "dev", privateKey, hostKey: fingerprint })),
      await routes.main.POST(request("POST", "", agent(), { kind: "ec2", name: "cloud", region: "eu-central-1", instanceTypes: ["t3.large"], ami: "ami-0123456789abcdef0", accessKeyId: "EXAMPLEKEYID", secretAccessKey: "example-secret" })),
    ];
    for (const res of answers) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ kind: "owner_only", error: "Only the box owner can add a machine, in the Coding Agent app -> Settings -> Remote machines." });
    }
    expect(proc.calls).toEqual([]);
    expect(fs.existsSync(path.join(session.root, "data", "coding-machines.json"))).toBe(false);
    // The owner adds it; the agent may still list, test and remove it.
    const added = await routes.main.POST(request("POST", "", owner(), { kind: "ssh", name: "build-pc", host: HOST, port: 22, user: "dev", privateKey, hostKey: fingerprint }));
    expect(added.status).toBe(200);
    const { id } = ((await added.json()) as { machine: { id: string } }).machine;
    expect(((await (await routes.main.GET(request("GET", "", agent()))).json()) as { machines: unknown[] }).machines).toHaveLength(1);
    expect((await routes.test.POST(request("POST", "/test", agent(), { id: "build-pc" }))).status).toBe(200);
    expect((await routes.main.DELETE(request("DELETE", `?id=${id}`, agent()))).status).toBe(200);
  });

  it("refuses a coding run's own bearer a remove and a test (403 owner_only, nothing run, the machine kept); it still reads the list, and the owner and the assistant still test and remove", async () => {
    const added = await routes.main.POST(request("POST", "", owner(), { kind: "ssh", name: "build-pc", host: HOST, port: 22, user: "dev", privateKey, hostKey: fingerprint }));
    const { id } = ((await added.json()) as { machine: { id: string } }).machine;
    const { ensureMcpRunTokenFile } = await import("@/lib/mcp-token");
    const run = { bearer: fs.readFileSync(ensureMcpRunTokenFile(), "utf8").trim() };
    expect(run.bearer).not.toBe(MCP_TOKEN);
    proc.calls = [];
    const answers = [
      await routes.main.DELETE(request("DELETE", `?id=${id}`, run)),
      await routes.test.POST(request("POST", "/test", run, { id })),
    ];
    for (const res of answers) {
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ kind: "owner_only" });
    }
    expect(proc.calls).toEqual([]);
    // It reads the list (coding_machine_list, in the read-only tools a project may hand its runs): the machine is still there.
    const listed = await routes.main.GET(request("GET", "", run));
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { machines: { id: string }[] }).machines.map((m) => m.id)).toEqual([id]);
    // The owner's session and the assistant's bearer: unchanged.
    expect((await routes.test.POST(request("POST", "/test", owner(), { id }))).status).toBe(200);
    expect((await routes.test.POST(request("POST", "/test", agent(), { id }))).status).toBe(200);
    expect((await routes.main.DELETE(request("DELETE", `?id=${id}`, agent()))).status).toBe(200);
  });

  it("leaves discarding work a machine keeps to the owner's own session: the assistant's is 403 owner_only and the machine stays", async () => {
    const added = await routes.main.POST(request("POST", "", owner(), { kind: "ssh", name: "build-pc", host: HOST, port: 22, user: "dev", privateKey, hostKey: fingerprint }));
    const { id } = ((await added.json()) as { machine: { id: string } }).machine;
    const refused = await routes.main.DELETE(request("DELETE", `?id=${id}&discardKept=1`, agent()));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ kind: "owner_only" });
    expect(((await (await routes.main.GET(request("GET", "", owner()))).json()) as { machines: unknown[] }).machines).toHaveLength(1);
    expect((await routes.main.DELETE(request("DELETE", `?id=${id}&discardKept=1`, owner()))).status).toBe(200);
  });

  it("refuses no credential, a wrong bearer and another site's page", async () => {
    expect((await routes.main.GET(request("GET", "", {}))).status).toBe(403);
    expect((await routes.main.GET(request("GET", "", { bearer: "not-the-token-of-this-box-000000" }))).status).toBe(403);
    const crossSite = await routes.probe.POST(request("POST", "/probe", { ...owner(), origin: "https://example.com" }, { host: HOST }));
    expect(crossSite.status).toBe(403);
    expect(await crossSite.json()).toMatchObject({ kind: "cross_origin" });
    expect(proc.calls).toEqual([]);
  });
});

describe("probe, add, list, test, remove", () => {
  it("works end to end and no answer carries the key", async () => {
    const answers: string[] = [];
    const read = async (res: Response) => {
      const text = await res.text();
      answers.push(text);
      return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
    };

    const probe = await read(await routes.probe.POST(request("POST", "/probe", owner(), { host: HOST, port: 22 })));
    expect(probe).toMatchObject({ status: 200, body: { host: HOST, port: 22, keyType: "ssh-ed25519", fingerprint } });
    expect(fs.existsSync(path.join(session.root, "data", "coding-machines.json"))).toBe(false);

    const added = await read(await routes.main.POST(request("POST", "", owner(), {
      kind: "ssh", name: "build-pc", host: HOST, port: 22, user: "dev", privateKey, hostKey: probe.body.fingerprint,
    })));
    expect(added.status).toBe(200);
    expect(added.body.machine).toMatchObject({ name: "build-pc", kind: "ssh", fingerprint, hasKey: true, busy: false, healthy: null });

    const listed = await read(await routes.main.GET(request("GET", "", owner())));
    expect(listed.body.machines).toHaveLength(1);

    const tested = await read(await routes.test.POST(request("POST", "/test", owner(), { id: "build-pc" })));
    expect(tested.status).toBe(200);
    expect(tested.body.test).toMatchObject({ ok: true, reachable: true, failure: null });
    expect(tested.body.machine).toMatchObject({ healthy: true });
    expect(tested.body.message).toMatch(/ready/);

    const removed = await read(await routes.main.DELETE(request("DELETE", `?id=${(added.body.machine as { id: string }).id}`, agent())));
    expect(removed).toMatchObject({ status: 200, body: { removed: { name: "build-pc" } } });

    for (const text of answers) {
      expect(text).not.toContain(keyBody());
      expect(text).not.toMatch(/PRIVATE KEY/);
    }
  });
});

describe("Remote machines off (the owner's switch)", () => {
  it("answers every route 409 machines_off once the caller is admitted, reads and runs nothing, and keeps the saved machines", async () => {
    await routes.main.POST(request("POST", "", owner(), { kind: "ssh", name: "build-pc", host: HOST, user: "dev", privateKey, hostKey: fingerprint }));
    proc.calls = [];
    machinesSwitch(false);
    const answers = [
      await routes.main.GET(request("GET", "", owner())),
      await routes.main.POST(request("POST", "", agent(), { kind: "ssh", name: "laptop", host: HOST, user: "dev", privateKey, hostKey: fingerprint })),
      await routes.main.DELETE(request("DELETE", "?id=build-pc", owner())),
      await routes.probe.POST(request("POST", "/probe", agent(), { host: HOST })),
      await routes.test.POST(request("POST", "/test", agent(), { id: "build-pc" })),
    ];
    for (const res of answers) {
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ kind: "machines_off", error: expect.stringMatching(/Coding Agent app -> Settings/) });
    }
    expect(proc.calls).toEqual([]);
    // Missing is off too.
    machinesSwitch(undefined);
    expect(await (await routes.main.GET(request("GET", "", owner()))).json()).toMatchObject({ kind: "machines_off" });
    // A non-owner still learns nothing more than before.
    expect((await routes.main.GET(request("GET", "", { cookie: userCookie() }))).status).toBe(403);
    // Turned back on: the machine saved before is still there.
    machinesSwitch(true);
    const listed = await (await routes.main.GET(request("GET", "", owner()))).json() as { machines: { name: string }[] };
    expect(listed.machines.map((m) => m.name)).toEqual(["build-pc"]);
  });
});

describe("refusals", () => {
  it("removes a machine by its id only: a name is refused 400 and removes nothing, so a repeated DELETE never takes a same-name machine added since", async () => {
    const added = await routes.main.POST(request("POST", "", owner(), { kind: "ssh", name: "build-pc", host: HOST, port: 22, user: "dev", privateKey, hostKey: fingerprint }));
    const { id } = ((await added.json()) as { machine: { id: string } }).machine;
    for (const auth of [owner(), agent()]) {
      const byName = await routes.main.DELETE(request("DELETE", "?id=build-pc", auth));
      expect(byName.status).toBe(400);
      expect(await byName.json()).toMatchObject({ kind: "invalid", field: "id" });
    }
    const listed = await (await routes.main.GET(request("GET", "", owner()))).json() as { machines: { id: string }[] };
    expect(listed.machines.map((m) => m.id)).toEqual([id]);
    expect((await routes.main.DELETE(request("DELETE", `?id=${id}`, owner()))).status).toBe(200);
  });

  it("are { error, kind } and save nothing", async () => {
    const badKind = await routes.main.POST(request("POST", "", owner(), { kind: "vm", name: "x" }));
    expect(badKind.status).toBe(400);
    expect(await badKind.json()).toMatchObject({ kind: "invalid", field: "kind", error: expect.any(String) });

    const reserved = await routes.main.POST(request("POST", "", owner(), { kind: "ssh", name: "auto", host: HOST, user: "dev", privateKey, hostKey: fingerprint }));
    expect(reserved.status).toBe(400);
    expect(await reserved.json()).toMatchObject({ kind: "invalid", field: "name" });

    const otherKey = await routes.main.POST(request("POST", "", owner(), {
      kind: "ssh", name: "build-pc", host: HOST, user: "dev", privateKey, hostKey: `SHA256:${"A".repeat(43)}`,
    }));
    expect(otherKey.status).toBe(409);
    const refusal = await otherKey.text();
    expect(JSON.parse(refusal)).toMatchObject({ kind: "host_key_mismatch" });
    expect(refusal).not.toContain(keyBody());

    const missing = await routes.main.DELETE(request("DELETE", "?id=m-zzzzzzzz", owner()));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ kind: "not_found" });

    expect(fs.existsSync(path.join(session.root, "data", "coding-machines.json"))).toBe(false);
  });

  it("answers a test 404 when its machine is not there, and never tests one added right after that lookup", async () => {
    const store = path.join(session.root, "data", "coding-machines.json");
    const added = await routes.main.POST(request("POST", "", owner(), { kind: "ssh", name: "build-pc", host: HOST, port: 22, user: "dev", privateKey, hostKey: fingerprint }));
    expect(added.status).toBe(200);
    const withMachine = fs.readFileSync(store, "utf8");
    fs.writeFileSync(store, JSON.stringify({ version: 1, machines: [] }));
    // The route's own lookup reads no machine; it is back in the file the moment after.
    const realReadFile = fsp.readFile;
    const spy = vi.spyOn(fsp, "readFile").mockImplementation((async (...args: Parameters<typeof realReadFile>) => {
      const out = await realReadFile(...args);
      if (String(args[0]).endsWith("coding-machines.json")) {
        spy.mockRestore();
        fs.writeFileSync(store, withMachine);
      }
      return out;
    }) as typeof realReadFile);
    proc.calls = [];
    const res = await routes.test.POST(request("POST", "/test", owner(), { id: "build-pc" }));
    spy.mockRestore();
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ kind: "not_found" });
    expect(proc.calls.filter((c) => c.bin === "ssh")).toEqual([]);
  });

  it("cut a body with no Content-Length off at 32 KiB, counted in bytes, without reading the rest", async () => {
    let pulled = 0;
    const chunk = new TextEncoder().encode(`"${"é".repeat(4_000)}"`);
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 1_000) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const base = request("POST", "/probe", owner());
    const big = new Request(base.url, { method: "POST", headers: base.headers, body: endless, duplex: "half" } as RequestInit);
    expect(big.headers.get("content-length")).toBeNull();
    const res = await routes.probe.POST(big);
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ kind: "too_large" });
    expect(pulled).toBeLessThan(10);
    // 20,000 two-byte characters: under 32 KiB as characters, over it as bytes.
    const wide = await routes.probe.POST(request("POST", "/probe", owner(), { host: "é".repeat(20_000) }));
    expect(wide.status).toBe(413);
  });
});
