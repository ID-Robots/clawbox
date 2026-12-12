/**
 * The owner's password on a trial VM (TASK-3117): signed in by the one-time
 * link, the owner never knew the image's random password, so their first
 * password of their own needs the owner's session and nothing else. Every
 * other change still needs the current password.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import fs from "fs/promises";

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
  get: vi.fn(async (key: string) => key === "password_configured"),
  DATA_DIR: "/test/data",
}));
vi.mock("@/lib/auth", () => ({
  getSystemUsername: vi.fn(() => "clawbox"),
  PASSWORD_CONTROL_CHAR_RE: /[\r\n\x00-\x1f\x7f]/,
  isSafePasswordChars: (s: string) => !/[\r\n\x00-\x1f\x7f]/.test(s),
  verifyPassword: vi.fn(async () => true),
  bumpSessionGeneration: vi.fn(async () => 1),
  getSessionSigningSecret: vi.fn(async () => "test-secret"),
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
});
