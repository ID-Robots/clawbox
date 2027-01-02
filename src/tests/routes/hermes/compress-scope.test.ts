import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /setup-api/hermes/compress compresses the CALLER's own conversation
 * only (TASK-2435 review): a ClawBox user — a member of staff on an
 * organisation box, whose chat routes are theirs — may not compress the
 * owner's session or another user's by naming its id.
 */
const h = vi.hoisted(() => ({
  principal: vi.fn(async (): Promise<{ username: string; isOwner: boolean } | null> => ({ username: "alice", isOwner: false })),
  sessionFor: vi.fn((_p: unknown, requested: string) => requested),
}));
vi.mock("@/lib/route-auth", () => ({ requireSession: vi.fn(async () => null) }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: vi.fn(async () => "hermes") }));
vi.mock("@/lib/hermes-slash-exec", () => ({ runHermesSlashCommand: vi.fn() }));
vi.mock("@/lib/chat-scope-server", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/chat-scope-server")>()), chatPrincipalOf: h.principal, hermesSessionFor: h.sessionFor }));
const organisation = vi.hoisted(() => ({ on: false as boolean | null }));
vi.mock("@/lib/org-mode-server", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/org-mode-server")>()), readOrgModeStrict: async () => organisation.on }));
// An agent role's chat (TASK-3711): who asks, and whether the role is installed on Hermes.
const roleBox = vi.hoisted(() => ({ owner: true, installed: true }));
vi.mock("@/lib/owner-session", () => ({ personSession: async () => ({ username: roleBox.owner ? "owner" : "maria", isOwner: roleBox.owner }) }));
// The role's install is admitted and HELD as the real one is: the hold is the real one (agent-roles-server.ts).
vi.mock("@/lib/agent-roles-hermes", async () => {
  const { holdRoleTurn } = await import("@/lib/agent-roles-server");
  return {
    admitRoleOnHermes: async (id: string) => (roleBox.installed
      ? { profile: `clawbox-role-${id}`, home: `/hermes/profiles/clawbox-role-${id}`, install: 1, release: holdRoleTurn(id) }
      : null),
  };
});

import { POST } from "@/app/setup-api/hermes/compress/route";
import { runHermesSlashCommand } from "@/lib/hermes-slash-exec";
import { roleTurnRunning, TIMED_OUT_COMMAND_HOLD_MS } from "@/lib/agent-roles-server";

const SESSION = "20260810_221825_609d1e";
const post = (extra: Record<string, unknown> = {}) => POST(new Request("http://localhost/setup-api/hermes/compress", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ sessionId: SESSION, ...extra }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  roleBox.owner = true;
  roleBox.installed = true;
});

describe("POST /setup-api/hermes/compress — whose conversation", () => {
  it("refuses a session that is not the caller's, and runs nothing", async () => {
    h.sessionFor.mockReturnValue("");
    const res = await post();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "not_your_chat" });
    expect(runHermesSlashCommand).not.toHaveBeenCalled();
    expect(h.sessionFor).toHaveBeenCalledWith({ username: "alice", isOwner: false }, SESSION);
  });

  it("runs on the caller's own session", async () => {
    h.sessionFor.mockImplementation((_p: unknown, requested: string) => requested);
    vi.mocked(runHermesSlashCommand).mockResolvedValue({ output: "", sessionId: SESSION, sessionModel: "", sessionProvider: "", result: { compressed: true, status: "compressed", before_tokens: 9000, after_tokens: 3000 } } as never);
    const res = await post();
    expect(res.status).toBe(200);
    // Which lies in a Hermes profile of their own (TASK-4301).
    expect(vi.mocked(runHermesSlashCommand).mock.calls[0][0]).toMatchObject({ profile: "clawbox-person-alice" });
  });

  it("runs on nobody's when whose it is cannot be told", async () => {
    h.principal.mockResolvedValueOnce(null);
    expect((await post()).status).toBe(503);
    organisation.on = null;
    expect((await post()).status).toBe(503);
    organisation.on = false;
    expect(runHermesSlashCommand).not.toHaveBeenCalled();
  });

  it("shortens an agent role's conversation on the role's own profile, for the owner of an installed role only", async () => {
    h.sessionFor.mockImplementation((_p: unknown, requested: string) => requested);
    vi.mocked(runHermesSlashCommand).mockResolvedValue({ output: "", sessionId: SESSION, sessionModel: "", sessionProvider: "", result: { compressed: true, status: "compressed", before_tokens: 9000, after_tokens: 3000 } } as never);
    expect((await post({ agent: "clawbox-role-research" })).status).toBe(200);
    expect(runHermesSlashCommand).toHaveBeenCalledWith(expect.objectContaining({ sessionId: SESSION, profile: "clawbox-role-research" }));
    expect((await post({ agent: "main" })).status).toBe(400);
    roleBox.installed = false;
    expect((await post({ agent: "clawbox-role-research" })).status).toBe(404);
    roleBox.owner = false;
    expect((await post({ agent: "clawbox-role-research" })).status).toBe(403);
    expect(runHermesSlashCommand).toHaveBeenCalledTimes(1);
  });

  describe("holds the role's install while the command runs (TASK-3711)", () => {
    const ROLE = { agent: "clawbox-role-research" };
    const compressed = { output: "", sessionId: SESSION, sessionModel: "", sessionProvider: "", result: { compressed: true, status: "compressed", before_tokens: 9000, after_tokens: 3000 } };

    it("takes the hold before the command is handed to Hermes and gives it back after, whatever the command answers", async () => {
      h.sessionFor.mockImplementation((_p: unknown, requested: string) => requested);
      const during: boolean[] = [];
      for (const answer of [compressed, null, "throws"] as const) {
        vi.mocked(runHermesSlashCommand).mockImplementationOnce((async () => {
          during.push(roleTurnRunning("research"));
          if (answer === "throws") throw new Error("socket closed");
          return answer;
        }) as never);
        await post(ROLE).catch(() => undefined);
        expect(roleTurnRunning("research")).toBe(false);
      }
      expect(during).toEqual([true, true, true]);
    });

    it("gives it back when the request is refused before the command, and takes none for the owner's own conversation", async () => {
      h.sessionFor.mockImplementation((_p: unknown, requested: string) => requested);
      roleBox.installed = false;
      expect((await post(ROLE)).status).toBe(404);
      expect(roleTurnRunning("research")).toBe(false);
      roleBox.installed = true;
      vi.mocked(runHermesSlashCommand).mockImplementationOnce((async () => {
        expect(roleTurnRunning("research")).toBe(false);
        return compressed;
      }) as never);
      expect((await post()).status).toBe(200);
    });

    it("keeps it a bounded while longer after a compression ClawBox stopped waiting for, then gives it back", async () => {
      h.sessionFor.mockImplementation((_p: unknown, requested: string) => requested);
      const timers: Array<{ run: () => void; ms: number | undefined }> = [];
      const real = globalThis.setTimeout;
      const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
        if (ms === TIMED_OUT_COMMAND_HOLD_MS) {
          timers.push({ run: fn, ms });
          return { unref() {} } as never;
        }
        return real(fn, ms, ...(rest as []));
      }) as never);
      try {
        vi.mocked(runHermesSlashCommand).mockResolvedValueOnce({ output: "That command is still running on the box.", sessionId: SESSION, sessionModel: "", sessionProvider: "", stillRunning: true } as never);
        await post(ROLE);
        expect(roleTurnRunning("research")).toBe(true);
        expect(timers).toHaveLength(1);
        timers[0].run();
        expect(roleTurnRunning("research")).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
