/**
 * The owner's password on a trial VM (TASK-3117): signed in by the one-time
 * link, the owner never knew the image's random password, so their first
 * password of their own needs the owner's session and nothing else. Every
 * other change still needs the current password.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import fs from "fs/promises";
import crypto from "crypto";
import { writeFileSync } from "node:fs";
import path from "path";

vi.mock("@/lib/root-step-runner", () => ({
  ROOT_STEP_LAUNCHER: "/usr/local/libexec/clawbox/clawbox-run-root-step.sh",
  startRootStep: vi.fn(async () => {}),
}));
vi.mock("child_process", () => ({ execFile: vi.fn(), spawn: vi.fn() }));
vi.mock("fs/promises", () => ({
  default: { mkdir: vi.fn(), writeFile: vi.fn(), unlink: vi.fn() },
}));
vi.mock("@/lib/config-store", () => ({
  set: vi.fn(),
  // The unspent phone-pairing codes are cleared through it (TASK-3703).
  setMany: vi.fn(),
  get: vi.fn(async (key: string) => key === "password_configured"),
  DATA_DIR: "/test/data",
}));
vi.mock("@/lib/auth", async () => ({
  getSystemUsername: vi.fn(() => "clawbox"),
  PASSWORD_CONTROL_CHAR_RE: /[\r\n\x00-\x1f\x7f]/,
  isSafePasswordChars: (s: string) => !/[\r\n\x00-\x1f\x7f]/.test(s),
  verifyPassword: vi.fn(async () => true),
  bumpSessionGeneration: vi.fn(async () => 1),
  // The fixture's own secret and the real check, so the route's read of the
  // caller's claims (TASK-3703) verifies the fixture cookie.
  getSessionSigningSecret: vi.fn(async () => process.env.SESSION_SECRET ?? "test-secret"),
  getSessionGeneration: vi.fn(async () => 0),
  readSessionClaims: (await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth")).readSessionClaims,
  createSessionCookie: vi.fn(() => "reissued.cookie"),
}));
vi.mock("@/lib/trial", () => ({
  trialPasswordPending: vi.fn(async () => true),
}));

import { verifyPassword } from "@/lib/auth";
import { startRootStep } from "@/lib/root-step-runner";
import { set } from "@/lib/config-store";
import { trialPasswordPending } from "@/lib/trial";

describe("POST /setup-api/system/credentials on a trial VM", () => {
  let session: SessionFixture;
  let post: (req: Request) => Promise<Response>;

  const request = (body: unknown, headers: Record<string, string> = {}) =>
    new Request("http://localhost/setup-api/system/credentials", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    session = installSessionFixture();
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    vi.mocked(fs.writeFile).mockResolvedValue();
    vi.mocked(trialPasswordPending).mockResolvedValue(true);
    post = (await import("@/app/setup-api/system/credentials/route")).POST;
  });

  afterEach(() => session.cleanup());

  it("sets the owner's first password with their session alone, and records when, which ends the prompt", async () => {
    const res = await post(request({ password: "my-own-password" }, { Cookie: session.cookie }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, reauthenticated: true });
    expect(verifyPassword).not.toHaveBeenCalled();
    expect(startRootStep).toHaveBeenCalled();
    expect(fs.writeFile).toHaveBeenCalledWith(expect.any(String), "clawbox:my-own-password\n", expect.anything());
    expect(set).toHaveBeenCalledWith("password_configured_at", expect.any(String));
  });

  it("still needs a session", async () => {
    const res = await post(request({ password: "my-own-password" }));
    expect(res.status).toBe(401);
    expect(startRootStep).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it("needs the current password once the owner has chosen one", async () => {
    vi.mocked(trialPasswordPending).mockResolvedValue(false);
    const res = await post(request({ password: "another-password" }, { Cookie: session.cookie }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Current password is required" });
    expect(startRootStep).not.toHaveBeenCalled();
  });

  it("decides by the box's state alone: a current password sent meanwhile changes nothing", async () => {
    const res = await post(request({ password: "my-own-password", currentPassword: "anything" }, { Cookie: session.cookie }));
    expect(res.status).toBe(200);
    expect(verifyPassword).not.toHaveBeenCalled();
    expect(startRootStep).toHaveBeenCalled();
  });

  it("checks a current password as before once the owner has chosen one", async () => {
    vi.mocked(trialPasswordPending).mockResolvedValue(false);
    vi.mocked(verifyPassword).mockResolvedValueOnce(false);
    const res = await post(request({ password: "another-password", currentPassword: "guess" }, { Cookie: session.cookie }));
    expect(res.status).toBe(401);
    expect(verifyPassword).toHaveBeenCalledWith("guess");
    expect(startRootStep).not.toHaveBeenCalled();
  });

  // TASK-3703: a phone paired by QR code is an owner session that Revoke ends,
  // but a password it chose would outlive the Revoke. Setting the first
  // password with no current one stays the trial link's session's alone.
  it("refuses a paired phone's session: 403 paired_device, nothing written", async () => {
    const pd = "d".repeat(32);
    const at = new Date().toISOString();
    writeFileSync(path.join(session.root, "data", "config.json"), JSON.stringify({
      password_configured: true,
      setup_complete: true,
      session_generation: 0,
      paired_devices: [{ id: pd, username: "clawbox", name: "", pairedAt: at, lastSeen: at }],
    }));
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, gen: 0, pd })).toString("base64url");
    const sig = crypto.createHmac("sha256", process.env.SESSION_SECRET!).update(payload).digest("hex");

    const res = await post(request({ password: "phone-chosen-password" }, { Cookie: `clawbox_session=${payload}.${sig}` }));

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "paired_device" });
    expect(startRootStep).not.toHaveBeenCalled();
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalledWith("password_configured_at", expect.any(String));
  });
});
