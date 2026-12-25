import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";

// TASK-1256: the privileged halves of Settings → Users. Account creation and
// removal go through root steps fed by a 0600 file; the sign-in check goes
// through the root-owned helper with the password on STDIN. Nothing is ever
// composed into a shell string, and the owner can never be removed.

const store = new Map<string, unknown>();

vi.mock("@/lib/config-store", () => ({
  DATA_DIR: `/tmp/clawbox-users-test-${process.pid}`,
  get: vi.fn(async (key: string) => store.get(key)),
  getKnown: vi.fn(async (key: string) => (store.has("__unreadable__") ? { value: undefined, known: false } : { value: store.get(key), known: true })),
  set: vi.fn(async (key: string, value: unknown) => { store.set(key, value); }),
}));
vi.mock("@/lib/root-step-runner", () => ({ startRootStep: vi.fn() }));
vi.mock("fs/promises", async () => {
  const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises");
  return { ...actual, default: { ...actual, mkdir: vi.fn(), writeFile: vi.fn(), unlink: vi.fn() } };
});
vi.mock("child_process", async () => {
  const actual = await vi.importActual<typeof import("child_process")>("child_process");
  return { ...actual, execFile: vi.fn(), spawn: vi.fn() };
});

import fs from "fs/promises";
import { execFile, spawn } from "child_process";
import { startRootStep } from "@/lib/root-step-runner";

type ExecFileCb = (err: (Error & { code?: number }) | null, out?: { stdout: string; stderr: string }) => void;

/** getent: 0 = found, 2 = not found, per database. */
function getentAnswers(found: { passwd?: string[]; group?: string[] }, failing = false) {
  vi.mocked(execFile).mockImplementation(((bin: string, args: string[], _opts: unknown, cb: ExecFileCb) => {
    const [db, name] = args;
    if (failing) {
      cb(Object.assign(new Error("boom"), { code: 1 }));
    } else if ((found[db as "passwd" | "group"] ?? []).includes(name)) {
      cb(null, { stdout: `${name}:x:1001:1001::/home/${name}:/bin/bash\n`, stderr: "" });
    } else {
      cb(Object.assign(new Error("not found"), { code: 2 }));
    }
    return {} as never;
  }) as never);
}

function fakeChild(exitCode: number) {
  const child = new EventEmitter() as EventEmitter & { stdin: { end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> } };
  child.stdin = { end: vi.fn(), on: vi.fn() };
  setTimeout(() => child.emit("close", exitCode), 0);
  return child;
}

describe("clawbox-users", () => {
  let lib: typeof import("@/lib/clawbox-users");

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    store.clear();
    process.env.CLAWBOX_USER = "clawbox";
    getentAnswers({ passwd: ["clawbox", "root"], group: ["clawbox", "sudo"] });
    vi.mocked(startRootStep).mockResolvedValue(undefined);
    vi.mocked(fs.mkdir).mockResolvedValue(undefined);
    vi.mocked(fs.writeFile).mockResolvedValue(undefined);
    vi.mocked(fs.unlink).mockResolvedValue(undefined);
    lib = await import("@/lib/clawbox-users");
  });

  describe("createUser", () => {
    it("hands useradd one user:password record in a 0600 file, then registers the user", async () => {
      const created = await lib.createUser("alice", "correct horse");

      expect(fs.writeFile).toHaveBeenCalledWith(lib.USER_ADD_INPUT_PATH, "alice:correct horse\n", { mode: 0o600 });
      expect(startRootStep).toHaveBeenCalledWith("user_add", { timeoutMs: 60_000 });
      expect(created.username).toBe("alice");
      expect(created.sv).toMatch(/^[0-9a-f]{32}$/);
      expect(await lib.listUsers()).toEqual([created]);
    });

    it("starts a name used before clean: an earlier account's preferences and language are cleared first", async () => {
      store.set("prefs_by_user", { alice: { wp_id: "dunes" }, bob: { wp_id: "aurora" } });
      store.set("ui_language_by_user", { alice: "de" });
      await lib.createUser("alice", "correct horse");
      expect(store.get("prefs_by_user")).toEqual({ bob: { wp_id: "aurora" } });
      expect(store.get("ui_language_by_user")).toBeUndefined();
    });

    it("asks getent without a shell, argument by argument", async () => {
      await lib.createUser("alice", "correct horse");
      const calls = vi.mocked(execFile).mock.calls.map(([bin, args]) => [bin, args]);
      expect(calls).toEqual([["/usr/bin/getent", ["passwd", "alice"]], ["/usr/bin/getent", ["group", "alice"]]]);
    });

    it("refuses a name an existing Linux account or group already has", async () => {
      getentAnswers({ passwd: ["ubuntu2"], group: ["plugdev2"] });
      await expect(lib.createUser("ubuntu2", "correct horse")).rejects.toMatchObject({ code: "user_exists", status: 409 });
      await expect(lib.createUser("plugdev2", "correct horse")).rejects.toMatchObject({ code: "user_exists" });
      expect(startRootStep).not.toHaveBeenCalled();
    });

    it("fails closed when the account lookup itself fails", async () => {
      getentAnswers({}, true);
      await expect(lib.createUser("alice", "correct horse")).rejects.toMatchObject({ code: "account_check_failed" });
      expect(startRootStep).not.toHaveBeenCalled();
    });

    it("never reaches the root step for an invalid, reserved or taken name", async () => {
      await expect(lib.createUser("Alice", "correct horse")).rejects.toMatchObject({ code: "invalid_username" });
      await expect(lib.createUser("root", "correct horse")).rejects.toMatchObject({ code: "reserved_username" });
      await expect(lib.createUser("alice;id", "correct horse")).rejects.toMatchObject({ code: "invalid_username" });
      await lib.createUser("alice", "correct horse");
      vi.mocked(startRootStep).mockClear();
      await expect(lib.createUser("alice", "correct horse")).rejects.toMatchObject({ code: "user_exists" });
      expect(startRootStep).not.toHaveBeenCalled();
    });

    it("removes the password file and registers nobody when useradd fails", async () => {
      vi.mocked(startRootStep).mockRejectedValue(new Error("Job failed"));
      await expect(lib.createUser("alice", "correct horse")).rejects.toMatchObject({ code: "create_failed" });
      expect(fs.unlink).toHaveBeenCalledWith(lib.USER_ADD_INPUT_PATH);
      expect(await lib.listUsers()).toEqual([]);
    });
  });

  describe("removeUser", () => {
    beforeEach(async () => {
      await lib.createUser("alice", "correct horse");
      vi.mocked(startRootStep).mockClear();
      vi.mocked(fs.writeFile).mockClear();
    });

    it("never removes the owner", async () => {
      await expect(lib.removeUser("clawbox", { currentUser: "clawbox" })).rejects.toMatchObject({ code: "cannot_remove_owner" });
      expect(startRootStep).not.toHaveBeenCalled();
    });

    it("never removes the user who is asking", async () => {
      await expect(lib.removeUser("alice", { currentUser: "alice" })).rejects.toMatchObject({ code: "cannot_remove_self" });
      expect(startRootStep).not.toHaveBeenCalled();
    });

    it("refuses a name that is not a ClawBox user", async () => {
      await expect(lib.removeUser("root", { currentUser: "clawbox" })).rejects.toMatchObject({ code: "not_found", status: 404 });
      expect(startRootStep).not.toHaveBeenCalled();
    });

    it("drops the registry entry (ending their sessions), then runs userdel through the root step", async () => {
      vi.mocked(startRootStep).mockImplementation(async () => {
        // By the time root runs, the user's cookies are already dead.
        expect(await lib.listUsers()).toEqual([]);
      });
      await lib.removeUser("alice", { currentUser: "clawbox" });
      expect(fs.writeFile).toHaveBeenCalledWith(lib.USER_REMOVE_INPUT_PATH, "alice\n", { mode: 0o600 });
      expect(startRootStep).toHaveBeenCalledWith("user_remove", { timeoutMs: 60_000 });
      expect(await lib.listUsers()).toEqual([]);
    });

    it("forgets the user's own UI language with the account, and nobody else's", async () => {
      store.set("ui_language_by_user", { alice: "de", bob: "fr" });
      await lib.removeUser("alice", { currentUser: "clawbox" });
      expect(store.get("ui_language_by_user")).toEqual({ bob: "fr" });
    });

    it("forgets the user's own desktop preferences with the account, and nobody else's", async () => {
      store.set("prefs_by_user", { alice: { wp_id: "dunes" }, bob: { wp_id: "aurora" } });
      await lib.removeUser("alice", { currentUser: "clawbox" });
      expect(store.get("prefs_by_user")).toEqual({ bob: { wp_id: "aurora" } });
    });

    it("keeps the language of a user whose account could not be removed", async () => {
      store.set("ui_language_by_user", { alice: "de" });
      vi.mocked(startRootStep).mockRejectedValue(new Error("Job failed"));
      await expect(lib.removeUser("alice", { currentUser: "clawbox" })).rejects.toMatchObject({ code: "remove_failed" });
      expect(store.get("ui_language_by_user")).toEqual({ alice: "de" });
    });

    it("puts the user back under a NEW session version when userdel fails, so old sessions stay dead", async () => {
      const before = (await lib.listUsers())[0];
      vi.mocked(startRootStep).mockRejectedValue(new Error("Job failed"));
      await expect(lib.removeUser("alice", { currentUser: "clawbox" })).rejects.toMatchObject({ code: "remove_failed" });
      const after = await lib.listUsers();
      expect(after.map((u) => u.username)).toEqual(["alice"]);
      expect(after[0].sv).not.toBe(before.sv);
    });
  });

  describe("who may answer Coding Agent decisions (TASK-3892)", () => {
    it("nobody by default; a pick is that user's alone, and survives a password reset", async () => {
      const { createdAt } = await lib.createUser("alice", "correct horse");
      await lib.createUser("bob", "correct horse");
      expect(await lib.mayAnswerDecisions("alice")).toBe(false);
      await lib.setMayAnswerDecisions("alice", createdAt, true);
      await lib.rotateUserSessionVersion("alice");
      expect(await lib.mayAnswerDecisions("alice")).toBe(true);
      expect(await lib.mayAnswerDecisions("bob")).toBe(false);
      await lib.setMayAnswerDecisions("alice", createdAt, false);
      expect(await lib.mayAnswerDecisions("alice")).toBe(false);
    });

    it("the admin mark and the decisions mark never erase each other, and both go with the user", async () => {
      const { createdAt } = await lib.createUser("alice", "correct horse");
      const marks = async () => {
        const u = await lib.findUser("alice");
        return [u?.admin === true, u?.answersDecisions === true];
      };
      expect(await marks()).toEqual([false, false]);
      await lib.setUserAdmin("alice", createdAt, true);
      await lib.setMayAnswerDecisions("alice", createdAt, true);
      expect(await marks()).toEqual([true, true]);
      await lib.setMayAnswerDecisions("alice", createdAt, false);
      expect(await marks()).toEqual([true, false]);
      await lib.setMayAnswerDecisions("alice", createdAt, true);
      await lib.setUserAdmin("alice", createdAt, false);
      expect(await marks()).toEqual([false, true]);
      await lib.setUserAdmin("alice", createdAt, true);
      await lib.rotateUserSessionVersion("alice");
      expect(await marks()).toEqual([true, true]);
      expect(await lib.setUserAdmin("alice", "another account", false)).toBeNull();
      await lib.removeUser("alice", { currentUser: "clawbox" });
      await lib.createUser("alice", "correct horse");
      expect(await marks()).toEqual([false, false]);
    });

    it("a removed user leaves the list, and a new user of the same name is not picked", async () => {
      const { createdAt } = await lib.createUser("alice", "correct horse");
      await lib.setMayAnswerDecisions("alice", createdAt, true);
      await lib.removeUser("alice", { currentUser: "clawbox" });
      expect(await lib.mayAnswerDecisions("alice")).toBe(false);
      await lib.createUser("alice", "correct horse");
      expect(await lib.mayAnswerDecisions("alice")).toBe(false);
    });

    it("an unknown name and an unreadable list are nobody, and an unreadable list is never written over", async () => {
      expect(await lib.setMayAnswerDecisions("alice", "", true)).toBeNull();
      store.set("clawbox_users", "garbled");
      expect(await lib.mayAnswerDecisions("alice")).toBe(false);
      store.set("__unreadable__", true);
      await expect(lib.setMayAnswerDecisions("alice", "", true)).rejects.toThrow("could not be read");
      expect(store.get("clawbox_users")).toBe("garbled");
    });
  });

  describe("verifyUserPassword", () => {
    it("asks the root-owned helper with the password on stdin, never argv", async () => {
      vi.mocked(spawn).mockImplementation((() => fakeChild(0)) as never);
      expect(await lib.verifyUserPassword("alice", "p@ss word")).toBe(true);
      const [bin, args] = vi.mocked(spawn).mock.calls[0];
      expect(bin).toBe("/usr/bin/sudo");
      expect(args).toEqual(["-n", "/usr/local/libexec/clawbox/clawbox-user-helper.sh", "verify"]);
      expect(JSON.stringify(args)).not.toContain("p@ss");
      const child = vi.mocked(spawn).mock.results[0].value as ReturnType<typeof fakeChild>;
      expect(child.stdin.end).toHaveBeenCalledWith("alice\np@ss word\n");
    });

    it("is false for a wrong password (PAM_AUTH_ERR) or a missing grant", async () => {
      vi.mocked(spawn).mockImplementation((() => fakeChild(7)) as never);
      expect(await lib.verifyUserPassword("alice", "wrong")).toBe(false);
      vi.mocked(spawn).mockImplementation((() => fakeChild(1)) as never);
      expect(await lib.verifyUserPassword("alice", "wrong")).toBe(false);
    });

    it("never spawns anything for an unsafe name or password", async () => {
      expect(await lib.verifyUserPassword("alice\nroot", "x")).toBe(false);
      expect(await lib.verifyUserPassword("root", "x")).toBe(false);
      expect(await lib.verifyUserPassword("alice", "pw\nroot")).toBe(false);
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  describe("rotateUserSessionVersion", () => {
    beforeEach(() => {
      store.set("clawbox_users", [{ username: "alice", createdAt: "2026-10-01T09:00:00.000Z", sv: "a".repeat(32) }]);
    });

    it("gives the user a new session version, so every older cookie is dead", async () => {
      const before = (await lib.listUsers())[0];
      const sv = await lib.rotateUserSessionVersion("alice");
      expect(sv).toMatch(/^[0-9a-f]{32}$/);
      expect(sv).not.toBe(before.sv);
      expect((await lib.listUsers())[0].sv).toBe(sv);
    });

    it("answers null for a name the registry does not hold", async () => {
      expect(await lib.rotateUserSessionVersion("nobody")).toBeNull();
    });

    it("throws, rather than answer 'no such user', when the registry cannot be read", async () => {
      store.set("__unreadable__", true);
      await expect(lib.rotateUserSessionVersion("alice")).rejects.toThrow(/could not be read/);
    });
  });

  // Settings → Account (TASK-2435): a user changes their OWN password through
  // the helper's `passwd` verb, which checks the current one as root first.
  describe("changeUserPassword", () => {
    it("asks the helper's passwd verb with both passwords on stdin, never argv", async () => {
      vi.mocked(spawn).mockImplementation((() => fakeChild(0)) as never);
      expect(await lib.changeUserPassword("alice", "old secret", "new secret 1")).toBe("ok");
      const [bin, args] = vi.mocked(spawn).mock.calls[0];
      expect(bin).toBe("/usr/bin/sudo");
      expect(args).toEqual(["-n", "/usr/local/libexec/clawbox/clawbox-user-helper.sh", "passwd"]);
      expect(JSON.stringify(args)).not.toContain("secret");
      const child = vi.mocked(spawn).mock.results[0].value as ReturnType<typeof fakeChild>;
      expect(child.stdin.end).toHaveBeenCalledWith("alice\nold secret\nnew secret 1\n");
    });

    it("reads the helper's answer: wrong, invalid, failed, and an old helper or no grant as unavailable", async () => {
      for (const [code, verdict] of [[7, "wrong"], [65, "invalid"], [66, "failed"], [64, "unavailable"], [1, "unavailable"]] as const) {
        vi.mocked(spawn).mockImplementation((() => fakeChild(code)) as never);
        expect(await lib.changeUserPassword("alice", "old secret", "new secret 1"), String(code)).toBe(verdict);
      }
    });

    it("never spawns anything for the owner, an unsafe name, or a new password outside the rules", async () => {
      expect(await lib.changeUserPassword("clawbox", "old secret", "new secret 1")).toBe("wrong");
      expect(await lib.changeUserPassword("alice\nroot", "old secret", "new secret 1")).toBe("wrong");
      expect(await lib.changeUserPassword("alice", "", "new secret 1")).toBe("wrong");
      expect(await lib.changeUserPassword("alice", "old secret", "short")).toBe("invalid");
      expect(await lib.changeUserPassword("alice", "old secret", "new\nsecret 1")).toBe("invalid");
      expect(await lib.changeUserPassword("alice", "old secret", "x".repeat(257))).toBe("invalid");
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  // TASK-2377: the owner resets a user's password (`setpasswd`), and the Files
  // app reaches a member of staff's home through the helper's `home_access`.
  describe("resetUserPassword", () => {
    it("asks the helper's setpasswd verb with the new password on stdin, never argv", async () => {
      vi.mocked(spawn).mockImplementation((() => fakeChild(0)) as never);
      expect(await lib.resetUserPassword("alice", "new secret 1")).toBe("ok");
      const [bin, args] = vi.mocked(spawn).mock.calls[0];
      expect(bin).toBe("/usr/bin/sudo");
      expect(args).toEqual(["-n", "/usr/local/libexec/clawbox/clawbox-user-helper.sh", "setpasswd"]);
      expect(JSON.stringify(args)).not.toContain("secret");
      const child = vi.mocked(spawn).mock.results[0].value as ReturnType<typeof fakeChild>;
      expect(child.stdin.end).toHaveBeenCalledWith("alice\nnew secret 1\n");
    });

    it("reads the helper's answer, and never spawns for the owner, a bad name or a bad password", async () => {
      for (const [code, verdict] of [[7, "wrong"], [65, "invalid"], [66, "failed"], [64, "unavailable"]] as const) {
        vi.mocked(spawn).mockImplementation((() => fakeChild(code)) as never);
        expect(await lib.resetUserPassword("alice", "new secret 1"), String(code)).toBe(verdict);
      }
      vi.mocked(spawn).mockClear();
      expect(await lib.resetUserPassword("clawbox", "new secret 1")).toBe("wrong");
      expect(await lib.resetUserPassword("alice\nroot", "new secret 1")).toBe("wrong");
      expect(await lib.resetUserPassword("alice", "short")).toBe("invalid");
      expect(await lib.resetUserPassword("alice", "line\nbreak!!")).toBe("invalid");
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  describe("grantHomeAccess and userHomeDir", () => {
    it("asks home_access with the name on stdin, never argv", async () => {
      vi.mocked(spawn).mockImplementation((() => fakeChild(0)) as never);
      expect(await lib.grantHomeAccess("alice")).toBe("ok");
      const [, args] = vi.mocked(spawn).mock.calls[0];
      expect(args).toEqual(["-n", "/usr/local/libexec/clawbox/clawbox-user-helper.sh", "home_access"]);
      const child = vi.mocked(spawn).mock.results[0].value as ReturnType<typeof fakeChild>;
      expect(child.stdin.end).toHaveBeenCalledWith("alice\n");
      vi.mocked(spawn).mockImplementation((() => fakeChild(7)) as never);
      expect(await lib.grantHomeAccess("alice")).toBe("refused");
      vi.mocked(spawn).mockImplementation((() => fakeChild(64)) as never);
      expect(await lib.grantHomeAccess("alice")).toBe("unavailable");
      vi.mocked(spawn).mockClear();
      expect(await lib.grantHomeAccess("clawbox")).toBe("refused");
      expect(spawn).not.toHaveBeenCalled();
    });

    it("reads the home from getent, and null for no account", async () => {
      getentAnswers({ passwd: ["alice"] });
      expect(await lib.userHomeDir("alice")).toBe("/home/alice"); // public-hygiene: allow the getent fixture's generic home
      expect(await lib.userHomeDir("bob")).toBeNull();
      expect(await lib.userHomeDir("../etc")).toBeNull();
    });
  });
});
