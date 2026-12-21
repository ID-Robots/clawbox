import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /setup-api/hermes/compress compresses the CALLER's own conversation
 * only (TASK-2435 review): a ClawBox user — a member of staff on an
 * organisation box, whose chat routes are theirs — may not compress the
 * owner's session or another user's by naming its id.
 */
const h = vi.hoisted(() => ({
  principal: vi.fn(async () => ({ username: "alice", isOwner: false })),
  sessionFor: vi.fn((_p: unknown, requested: string) => requested),
}));
vi.mock("@/lib/route-auth", () => ({ requireSession: vi.fn(async () => null) }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: vi.fn(async () => "hermes") }));
vi.mock("@/lib/hermes-slash-exec", () => ({ runHermesSlashCommand: vi.fn() }));
vi.mock("@/lib/chat-scope-server", () => ({ chatPrincipalOf: h.principal, hermesSessionFor: h.sessionFor }));
// An agent role's chat (TASK-3711): who asks, and whether the role is installed on Hermes.
const roleBox = vi.hoisted(() => ({ owner: true, installed: true }));
vi.mock("@/lib/owner-session", () => ({ personSession: async () => ({ username: roleBox.owner ? "owner" : "maria", isOwner: roleBox.owner }) }));
vi.mock("@/lib/agent-roles-server", () => ({ roleInstalledOn: async () => roleBox.installed }));
vi.mock("@/lib/agent-roles-hermes", () => ({
  installedRoleHermesProfile: async (id: string) => ({ profile: `clawbox-role-${id}`, home: `/hermes/profiles/clawbox-role-${id}` }),
}));

import { POST } from "@/app/setup-api/hermes/compress/route";
import { runHermesSlashCommand } from "@/lib/hermes-slash-exec";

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
    expect(runHermesSlashCommand).toHaveBeenCalled();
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
});
