/**
 * A trial VM's two doors in the request proxy (TASK-3117) — the pool agent's
 * hand-over and the one-time sign-in link: public only on a box
 * with /etc/clawbox/trial.env; on every other box they answer exactly as an
 * unknown path of the same kind does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import fs from "fs";
import os from "os";
import path from "path";

const TRIAL_ENV = "/etc/clawbox/trial.env";

describe("proxy: the trial doors", () => {
  let tmpRoot: string;
  let trialOn = false;
  let proxy: typeof import("@/proxy").proxy;

  beforeEach(async () => {
    vi.resetModules();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-trial-mw-"));
    fs.mkdirSync(path.join(tmpRoot, "data"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "data", "config.json"), JSON.stringify({ setup_complete: true }));
    process.env.CLAWBOX_ROOT = tmpRoot;
    process.env.SESSION_SECRET = "test-secret";
    delete process.env.CLAWBOX_TEST_MODE;
    trialOn = false;
    const realStat = fs.statSync;
    vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (p === TRIAL_ENV) {
        if (trialOn) return {} as fs.Stats;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return (realStat as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.statSync);
    proxy = (await import("@/proxy")).proxy;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.SESSION_SECRET;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const call = (pathname: string, method = "GET") =>
    proxy(new NextRequest(new URL(`http://localhost${pathname}`), { method }));

  async function shape(pathname: string, method = "GET") {
    const res = await call(pathname, method);
    return { status: res.status, location: res.headers.get("location"), next: res.headers.get("x-middleware-next") };
  }

  it("keeps the pool agent's hand-over behind the session gate on a box without trial.env", async () => {
    const unknown = await shape("/setup-api/trial/unknown", "POST");
    expect(unknown.status).toBe(401);
    expect(await shape("/setup-api/trial/apply", "POST")).toEqual(unknown);
    expect(await shape("/setup-api/trial/tunnel", "POST")).toEqual(unknown);
    expect(await shape("/setup-api/trial/relogin", "POST")).toEqual(unknown);
    expect(await shape("/setup-api/trial/login-refresh", "POST")).toEqual(unknown);
  });

  it("sends /trial-login to /login like any unknown page on a box without trial.env", async () => {
    const unknown = await shape("/trial-unknown?t=abc");
    const login = await shape("/trial-login?t=abc");
    expect(login.status).toBe(unknown.status);
    expect(login.next).toBeNull();
    expect(new URL(login.location!, "http://localhost").pathname).toBe("/login");
    expect(new URL(unknown.location!, "http://localhost").pathname).toBe("/login");
  });

  it("opens the agent's four hand-overs and the sign-in link, and nothing beside them, on a trial box", async () => {
    trialOn = true;
    expect((await shape("/setup-api/trial/apply", "POST")).next).toBe("1");
    expect((await shape("/setup-api/trial/tunnel", "POST")).next).toBe("1");
    expect((await shape("/setup-api/trial/relogin", "POST")).next).toBe("1");
    expect((await shape("/setup-api/trial/login-refresh", "POST")).next).toBe("1");
    expect((await shape("/trial-login?t=abc")).next).toBe("1");
    expect((await shape("/setup-api/trial/unknown", "POST")).status).toBe(401);
    expect((await shape("/setup-api/trial")).status).toBe(401);
    expect((await shape("/setup-api/trial/journey", "POST")).status).toBe(401);
    expect((await shape("/trial-unknown")).next).toBeNull();
  });
});
