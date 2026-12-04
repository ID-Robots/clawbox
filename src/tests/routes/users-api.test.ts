import fs from "fs";
import os from "os";
import path from "path";
import { describe, expect, it, vi, beforeEach } from "vitest";

// Settings → Users. A person's cookie only — the owner's or any other ClawBox
// user's, who all get the owner's Settings — never the MCP bearer;
// same-origin for the writes; and the owner and the caller can never be
// removed. A failure carries its reason and, where there is one, the repair.

vi.mock("@/lib/owner-session", () => ({ hasPersonSession: vi.fn() }));
vi.mock("@/lib/user-chats", () => ({ isolateUserChats: vi.fn(async () => {}) }));
vi.mock("@/lib/root-step-runner", () => ({ rootStepRepairCommand: vi.fn(() => "sudo bash /opt/clawbox/install-x64.sh --step root_step_contract") }));
vi.mock("@/lib/same-origin", () => ({ isSameOriginRequest: vi.fn() }));
vi.mock("@/lib/route-auth", () => ({ sessionIdentity: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getSystemUsername: vi.fn().mockReturnValue("clawbox") }));
vi.mock("@/lib/clawbox-users", async () => {
  const actual = await vi.importActual<typeof import("@/lib/clawbox-users")>("@/lib/clawbox-users");
  return {
    UserAdminError: actual.UserAdminError,
    listUsers: vi.fn(),
    createUser: vi.fn(),
    removeUser: vi.fn(),
    userHelperAvailable: vi.fn(),
  };
});

import { hasPersonSession } from "@/lib/owner-session";
import { isolateUserChats } from "@/lib/user-chats";
import { isSameOriginRequest } from "@/lib/same-origin";
import { sessionIdentity } from "@/lib/route-auth";
import { createUser, listUsers, removeUser, UserAdminError, userHelperAvailable } from "@/lib/clawbox-users";
import { getSystemUsername } from "@/lib/auth";

const ALICE = { username: "alice", createdAt: "2026-09-27T10:00:00.000Z", sv: "a1b2c3d4e5f60718" };

function req(method: string, body?: unknown): Request {
  return new Request("http://localhost/setup-api/users", {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("/setup-api/users", () => {
  let route: typeof import("@/app/setup-api/users/route");

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.mocked(hasPersonSession).mockResolvedValue(true);
    vi.mocked(isSameOriginRequest).mockReturnValue(true);
    vi.mocked(sessionIdentity).mockResolvedValue({ username: "clawbox", isOwner: true });
    vi.mocked(listUsers).mockResolvedValue([ALICE]);
    vi.mocked(userHelperAvailable).mockResolvedValue(true);
    vi.mocked(getSystemUsername).mockReturnValue("clawbox");
    route = await import("@/app/setup-api/users/route");
  });

  describe("who may manage users", () => {
    it.each([
      ["GET", undefined],
      ["POST", { username: "bob", password: "correct horse" }],
      ["DELETE", { username: "alice" }],
    ] as const)("%s refuses the MCP bearer (no person's session) with 403 owner_only", async (method, body) => {
      vi.mocked(hasPersonSession).mockResolvedValue(false);
      const handler = route[method];
      const res = await handler(req(method, body));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "owner_only" });
      expect(createUser).not.toHaveBeenCalled();
      expect(removeUser).not.toHaveBeenCalled();
      expect(listUsers).not.toHaveBeenCalled();
    });

    it("lets another signed-in ClawBox user list and add users — they get the owner's Settings", async () => {
      vi.mocked(sessionIdentity).mockResolvedValue({ username: "alice", isOwner: false });
      vi.mocked(createUser).mockResolvedValue({ username: "bob", createdAt: "2026-09-27T12:00:00.000Z", sv: "b0b0b0b0b0b0b0b0" });
      const list = await route.GET(req("GET"));
      expect(list.status).toBe(200);
      expect((await list.json()).currentUser).toBe("alice");
      const add = await route.POST(req("POST", { username: "bob", password: "correct horse" }));
      expect(add.status).toBe(201);
    });

    it("tells the library who is asking, so nobody removes themselves or the owner", async () => {
      vi.mocked(sessionIdentity).mockResolvedValue({ username: "alice", isOwner: false });
      vi.mocked(removeUser).mockRejectedValue(new UserAdminError("cannot_remove_owner", "The box owner cannot be removed."));
      const res = await route.DELETE(req("DELETE", { username: "clawbox" }));
      expect(removeUser).toHaveBeenCalledWith("clawbox", { currentUser: "alice" });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "cannot_remove_owner" });
    });

    it("asked as a job (TASK-2157): the job reads the body it was asked with and who asked off the person's own request", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-users-job-"));
      const restore = process.env.CLAWBOX_ROOT;
      process.env.CLAWBOX_ROOT = root;
      try {
        const tasks = await import("@/lib/background-tasks");
        tasks.resetBackgroundTasksForTests();
        // Only the person's own request carries who they are.
        vi.mocked(sessionIdentity).mockImplementation(async (r) => (r?.headers.get("x-test-person") === "alice" ? { username: "alice", isOwner: false } : null));
        vi.mocked(removeUser).mockRejectedValue(new UserAdminError("cannot_remove_self", "You cannot remove the account you are signed in as."));
        const asked = req("DELETE", { username: "alice", background: true });
        asked.headers.set("x-test-person", "alice");
        const res = await route.DELETE(asked);
        expect(res.status).toBe(202);
        const { taskId, task } = await res.json();
        expect(task).toMatchObject({ kind: "user-account", meta: { subject: "user:alice", action: "remove" } });
        await vi.waitFor(() => expect(tasks.getBackgroundTask(taskId)?.state).toBe("failed"));
        expect(removeUser).toHaveBeenCalledWith("alice", { currentUser: "alice" });
        expect(tasks.getBackgroundTask(taskId)?.result).toMatchObject({ code: "cannot_remove_self", httpStatus: 400 });

        vi.mocked(createUser).mockResolvedValue({ username: "bob", createdAt: "2026-09-27T12:00:00.000Z", sv: "b0b0b0b0b0b0b0b0" });
        const add = await route.POST(req("POST", { username: "bob", password: "correct horse", background: true }));
        expect(add.status).toBe(202);
        const added = await add.json();
        expect(JSON.stringify(added.task)).not.toContain("correct horse");
        await vi.waitFor(() => expect(tasks.getBackgroundTask(added.taskId)?.state).toBe("succeeded"));
        expect(createUser).toHaveBeenCalledWith("bob", "correct horse");
        expect(tasks.getBackgroundTask(added.taskId)?.result).toMatchObject({ user: { username: "bob" }, httpStatus: 201 });
        tasks.resetBackgroundTasksForTests();
      } finally {
        if (restore === undefined) delete process.env.CLAWBOX_ROOT;
        else process.env.CLAWBOX_ROOT = restore;
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it.each(["POST", "DELETE"] as const)("%s refuses a cross-origin write even from the owner", async (method) => {
      vi.mocked(isSameOriginRequest).mockReturnValue(false);
      const res = await route[method](req(method, { username: "alice", password: "correct horse" }));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "cross_origin" });
      expect(createUser).not.toHaveBeenCalled();
      expect(removeUser).not.toHaveBeenCalled();
    });
  });

  it("GET lists the owner and the other users, never a session version", async () => {
    const res = await route.GET(req("GET"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      owner: { username: "clawbox" },
      users: [{ username: "alice", createdAt: ALICE.createdAt }],
      currentUser: "clawbox",
      signIn: { available: true },
    });
    expect(JSON.stringify(body)).not.toContain(ALICE.sv);
  });

  it("GET says when other users cannot sign in yet, with the command that repairs it", async () => {
    vi.mocked(userHelperAvailable).mockResolvedValue(false);
    const body = await (await route.GET(req("GET"))).json();
    expect(body.signIn).toEqual({
      available: false,
      repairCommand: "sudo bash /opt/clawbox/install-x64.sh --step root_step_contract",
    });
  });

  it("POST creates a user and answers 201 with the new listing", async () => {
    vi.mocked(createUser).mockResolvedValue({ username: "bob", createdAt: "2026-09-27T12:00:00.000Z", sv: "b0b0b0b0b0b0b0b0" });
    const res = await route.POST(req("POST", { username: "bob", password: "correct horse" }));
    expect(res.status).toBe(201);
    expect(createUser).toHaveBeenCalledWith("bob", "correct horse");
    const body = await res.json();
    expect(body.user).toEqual({ username: "bob", createdAt: "2026-09-27T12:00:00.000Z" });
    expect(JSON.stringify(body)).not.toContain("correct horse");
    // The box now has two people: the assistant's session tools are narrowed.
    expect(isolateUserChats).toHaveBeenCalledTimes(1);
  });

  it("POST passes the box's own reason and the repair command on to the panel", async () => {
    vi.mocked(createUser).mockRejectedValue(new UserAdminError(
      "root_step_unavailable",
      "This box's system permissions are older than this build…",
      { repairCommand: "sudo bash /opt/clawbox/install-x64.sh --step root_step_contract" },
    ));
    const res = await route.POST(req("POST", { username: "carol", password: "correct horse" }));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      code: "root_step_unavailable",
      repairCommand: "sudo bash /opt/clawbox/install-x64.sh --step root_step_contract",
    });
    expect(isolateUserChats).not.toHaveBeenCalled();
  });

  it("POST relays what the system tools said", async () => {
    vi.mocked(createUser).mockRejectedValue(new UserAdminError("create_failed", "The account could not be created: useradd could not create 'carol'", { detail: "useradd could not create 'carol'" }));
    const res = await route.POST(req("POST", { username: "carol", password: "correct horse" }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "The account could not be created: useradd could not create 'carol'",
      code: "create_failed",
      detail: "useradd could not create 'carol'",
    });
  });

  it("POST relays a refusal with its stable code and status", async () => {
    vi.mocked(createUser).mockRejectedValue(new UserAdminError("reserved_username", "That name is reserved for the system."));
    const res = await route.POST(req("POST", { username: "root", password: "correct horse" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "reserved_username" });
  });

  it("DELETE removes a user, telling the library who is asking", async () => {
    const res = await route.DELETE(req("DELETE", { username: "alice" }));
    expect(res.status).toBe(200);
    expect(removeUser).toHaveBeenCalledWith("alice", { currentUser: "clawbox" });
  });

  it("DELETE relays the refusal to remove the owner", async () => {
    vi.mocked(removeUser).mockRejectedValue(new UserAdminError("cannot_remove_owner", "The box owner cannot be removed."));
    const res = await route.DELETE(req("DELETE", { username: "clawbox" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "cannot_remove_owner" });
  });

  it("DELETE without a username is a 400 before anything is touched", async () => {
    const res = await route.DELETE(req("DELETE", {}));
    expect(res.status).toBe(400);
    expect(removeUser).not.toHaveBeenCalled();
  });
});

describe("/setup-api/users/me", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.mocked(listUsers).mockResolvedValue([ALICE]);
  });

  it("names a second user and says they are not the owner", async () => {
    vi.mocked(sessionIdentity).mockResolvedValue({ username: "alice", isOwner: false });
    const { GET } = await import("@/app/setup-api/users/me/route");
    const res = await GET(new Request("http://localhost/setup-api/users/me"));
    expect(await res.json()).toEqual({ username: "alice", isOwner: false, multiUser: true, openclawShared: false, orgMode: false });
  });

  it("answers 401 without a session (the MCP bearer is not a person)", async () => {
    vi.mocked(sessionIdentity).mockResolvedValue(null);
    const { GET } = await import("@/app/setup-api/users/me/route");
    const res = await GET(new Request("http://localhost/setup-api/users/me"));
    expect(res.status).toBe(401);
  });
});

describe("/login-api/users (the login picker)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.mocked(getSystemUsername).mockReturnValue("clawbox");
  });

  it("says nothing about names on a single-user box", async () => {
    vi.mocked(listUsers).mockResolvedValue([]);
    const { GET } = await import("@/app/login-api/users/route");
    const res = await GET(new Request("http://localhost/login-api/users"));
    expect(await res.json()).toEqual({ multiUser: false });
  });

  it("lists the owner first, then the other users, on the LAN", async () => {
    vi.mocked(listUsers).mockResolvedValue([ALICE]);
    const { GET } = await import("@/app/login-api/users/route");
    const res = await GET(new Request("http://localhost/login-api/users"));
    expect(await res.json()).toEqual({
      multiUser: true,
      users: [{ username: "clawbox", owner: true }, { username: "alice", owner: false }],
    });
  });

  it("names nobody over the remote-access tunnel", async () => {
    vi.mocked(listUsers).mockResolvedValue([ALICE]);
    const { GET } = await import("@/app/login-api/users/route");
    const res = await GET(new Request("http://localhost/login-api/users", { headers: { "cf-connecting-ip": "203.0.113.9" } }));
    expect(await res.json()).toEqual({ multiUser: true, users: null });
  });
});
