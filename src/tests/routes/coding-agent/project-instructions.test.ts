/**
 * /setup-api/coding-agent/project-instructions — what the owner wants from
 * every run in a project (src/lib/project-instructions.ts): read with a
 * session, written by a PERSON at this box's own pages, never the MCP bearer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";

const requireSession = vi.hoisted(() => vi.fn());
const hasPersonSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/owner-session", () => ({ hasPersonSession }));
vi.mock("@/lib/route-auth", async () => ({
  ...(await vi.importActual<typeof import("@/lib/route-auth")>("@/lib/route-auth")),
  requireSession,
}));

let route: typeof import("@/app/setup-api/coding-agent/project-instructions/route");
let root: string;
let restore: () => void;

const configFile = () => path.join(root, "data", "config.json");
const URL_ = "http://localhost/setup-api/coding-agent/project-instructions";
const get = (query: string) => route.GET(new Request(`${URL_}?${query}`, { headers: { host: "localhost" } }));
const put = (body: unknown, headers: Record<string, string> = {}) => route.PUT(new Request(URL_, {
  method: "PUT",
  headers: { host: "localhost", "content-type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
}));

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_ROOT");
  root = fs.mkdtempSync(path.join(os.tmpdir(), "instructions-route-"));
  fs.mkdirSync(path.join(root, "data"));
  fs.writeFileSync(configFile(), "{}");
  process.env.CLAWBOX_ROOT = root;
  vi.resetModules();
  requireSession.mockReset().mockResolvedValue(null);
  hasPersonSession.mockReset().mockResolvedValue(true);
  route = await import("@/app/setup-api/coding-agent/project-instructions/route");
});

afterEach(() => {
  restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a project's instructions over HTTP", () => {
  it("answers none for a project that has none, saves them whole, and removes them on an empty text", async () => {
    expect(await (await get("kind=folder&project=shop")).json()).toEqual({ project: "shop", instructions: "", maxChars: 8000 });
    const saved = await put({ kind: "folder", project: "shop", instructions: " Use tabs.\r\n" });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ project: "shop", instructions: "Use tabs.", maxChars: 8000 });
    expect(await (await get("kind=folder&project=shop")).json()).toMatchObject({ instructions: "Use tabs." });
    expect(await (await get("kind=folder&project=other")).json()).toMatchObject({ instructions: "" });
    expect(await (await put({ kind: "folder", project: "shop", instructions: "" })).json()).toMatchObject({ instructions: "" });
    expect(JSON.parse(fs.readFileSync(configFile(), "utf8"))).toEqual({});
  });

  it("tells a folder project from a code project of the same name", async () => {
    await put({ kind: "folder", project: "shop", instructions: "For the folder." });
    await put({ kind: "codeProject", project: "shop", instructions: "For the app." });
    expect(await (await get("kind=folder&project=shop")).json()).toMatchObject({ instructions: "For the folder." });
    expect(await (await get("kind=codeProject&project=shop")).json()).toMatchObject({ instructions: "For the app." });
  });

  it("takes a person's session — not the assistant's — to read and to write, and writes from this box's own pages only", async () => {
    requireSession.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await get("kind=folder&project=shop")).status).toBe(401);
    hasPersonSession.mockResolvedValueOnce(false);
    expect((await get("kind=folder&project=shop")).status).toBe(403);
    hasPersonSession.mockResolvedValueOnce(false);
    const bearer = await put({ kind: "folder", project: "shop", instructions: "x" });
    expect(bearer.status).toBe(403);
    expect((await bearer.json()).code).toBe("owner_only");
    expect((await put({ kind: "folder", project: "shop", instructions: "x" }, { origin: "https://elsewhere.example" })).status).toBe(403);
    expect(JSON.parse(fs.readFileSync(configFile(), "utf8"))).toEqual({});
  });

  it("refuses what it cannot keep, with the reason", async () => {
    const codes: [unknown, number, string][] = [
      [{ kind: "folder", project: "shop", instructions: "x".repeat(8001) }, 400, "too_long"],
      [{ kind: "folder", project: "shop", instructions: "x".repeat(70_000) }, 413, "too_long"],
      [{ kind: "folder", project: "shop", instructions: "token=ghp_abcdefghijklmnopqrstuvwxyz0123" }, 400, "secret"],
      [{ kind: "folder", project: "../etc", instructions: "x" }, 400, "invalid_project"],
      [{ project: "shop", instructions: "x" }, 400, "invalid_project"],
      [{ kind: "folder", project: "shop" }, 400, "invalid"],
      ["not json", 400, "invalid"],
    ];
    for (const [body, status, code] of codes) {
      const res = await put(body);
      expect(res.status, code).toBe(status);
      expect((await res.json()).code).toBe(code);
    }
    expect((await get("kind=folder&project=")).status).toBe(400);
    expect((await get("project=shop")).status).toBe(400);
  });

  it("says that a project of that name is being removed, and saves nothing meanwhile", async () => {
    const shop = path.join(root, "shop");
    fs.mkdirSync(shop);
    const { beginProjectRemoval } = await import("@/lib/coding-project-removal-lock"), release = beginProjectRemoval(shop);
    await (await import("@/lib/project-instructions")).markProjectInstructionsRemoved({ kind: "folder", name: "shop" }, shop);
    const res = await put({ kind: "folder", project: "shop", instructions: "x" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("being_removed");
    release();
    expect((await put({ kind: "folder", project: "shop", instructions: "x" })).status).toBe(200);
  });

  it("says so when the settings file cannot be read, rather than show an empty page", async () => {
    fs.writeFileSync(configFile(), "{ not json");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await get("kind=folder&project=shop");
    quiet.mockRestore();
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe("store_unreadable");
  });
});
