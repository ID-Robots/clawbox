import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GET /setup-api/hermes/session-size (TASK-2127): how large a Hermes conversation
 * is, for the chat's long-chat check on Local AI — the live history in
 * `state.db` estimated in tokens, the window llama-server serves while Hermes
 * runs, and the line where Hermes compresses first.
 */
vi.mock("@/lib/route-auth", () => ({ requireSession: vi.fn(async () => null) }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: vi.fn(async () => "hermes") }));
// The store a read opens is the turn's scope: recorded here, so a case can say whose.
const scope = vi.hoisted(() => ({ homes: [] as Array<string | null | undefined> }));
vi.mock("@/lib/harness/hermes-turn-record", () => ({
  readHermesSessionBytes: vi.fn(),
  withHermesStateHome: (home: string | null | undefined, fn: () => unknown) => {
    scope.homes.push(home);
    return fn();
  },
}));
vi.mock("@/lib/org-mode-server", () => ({ readOrgModeStrict: vi.fn(async () => false) }));
vi.mock("@/lib/hermes-config-yaml", () => ({ readHermesConfigValue: vi.fn() }));
// An agent role's chat (TASK-3711): who asks, and whether the role is installed on Hermes.
const roleBox = vi.hoisted(() => ({ owner: true, installed: true, known: true }));
vi.mock("@/lib/owner-session", () => ({ personSession: async () => (roleBox.known ? { username: roleBox.owner ? "owner" : "maria", isOwner: roleBox.owner } : null) }));
// The role's install is admitted and HELD as the real one is: the hold is the real one (agent-roles-server.ts).
vi.mock("@/lib/agent-roles-hermes", async () => {
  const { holdRoleTurn } = await import("@/lib/agent-roles-server");
  return {
    admitRoleOnHermes: async (id: string) => (roleBox.installed
      ? { profile: `clawbox-role-${id}`, home: `/hermes/profiles/clawbox-role-${id}`, install: 1, release: holdRoleTurn(id) }
      : null),
  };
});

import { GET } from "@/app/setup-api/hermes/session-size/route";
import { requireSession } from "@/lib/route-auth";
import { getActiveHarness } from "@/lib/harness";
import { readHermesSessionBytes } from "@/lib/harness/hermes-turn-record";
import { readHermesConfigValue } from "@/lib/hermes-config-yaml";
import { readOrgModeStrict } from "@/lib/org-mode-server";
import { personHermesProfilePaths, staffHermesProfilePaths } from "@/lib/hermes-staff-profile";
import { roleTurnRunning } from "@/lib/agent-roles-server";

const SESSION = "20260810_221825_609d1e";
const ask = (id = SESSION) => GET(new Request(`http://localhost/setup-api/hermes/session-size?sessionId=${encodeURIComponent(id)}`));

const config = (values: Record<string, string>) =>
  vi.mocked(readHermesConfigValue).mockImplementation(async (key: string) => values[key] ?? null);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireSession).mockResolvedValue(null);
  vi.mocked(getActiveHarness).mockResolvedValue("hermes");
  vi.mocked(readHermesSessionBytes).mockResolvedValue(401840);
  vi.mocked(readOrgModeStrict).mockResolvedValue(false);
  scope.homes.length = 0;
  roleBox.owner = true;
  roleBox.installed = true;
  roleBox.known = true;
  config({ "compression.enabled": "true", "compression.threshold": "0.5" });
});

describe("GET /setup-api/hermes/session-size", () => {
  it("estimates the live history, a token per four bytes, against Hermes' own compression line", async () => {
    const res = await ask();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tokens: 100460, window: 65536, limit: 32768 });
    expect(readHermesSessionBytes).toHaveBeenCalledWith(SESSION);
  });

  it("takes the lower of the ratio and an absolute cap, and the shipped ratio when none is set", async () => {
    config({ "compression.threshold": "0.75", "compression.threshold_tokens": "20000" });
    expect((await (await ask()).json()).limit).toBe(20000);
    config({});
    expect((await (await ask()).json()).limit).toBe(32768);
  });

  it("names no limit with compression off, and no tokens for a store it could not read", async () => {
    config({ "compression.enabled": "false" });
    vi.mocked(readHermesSessionBytes).mockResolvedValue(null);
    expect(await (await ask()).json()).toEqual({ tokens: null, window: 65536, limit: null });
  });

  it("measures the owner's conversation in the box's own store", async () => {
    await ask();
    expect(scope.homes).toEqual([undefined]);
  });

  it("measures a member of staff's conversation in their own profile's store, and nothing when the switch cannot be read", async () => {
    roleBox.owner = false;
    vi.mocked(readOrgModeStrict).mockResolvedValue(true);
    expect((await (await ask()).json()).tokens).toBe(100460);
    expect(scope.homes).toEqual([staffHermesProfilePaths("maria")!.home]);
    vi.mocked(readOrgModeStrict).mockResolvedValue(null);
    scope.homes.length = 0;
    expect((await (await ask()).json()).tokens).toBeNull();
    expect(readHermesSessionBytes).toHaveBeenCalledTimes(1);
    expect(scope.homes).toEqual([]);
  });

  it("measures another person's conversation of a home box in their own profile's store, and nothing for a session it cannot name (TASK-4301)", async () => {
    roleBox.owner = false;
    await ask();
    expect(scope.homes).toEqual([personHermesProfilePaths("maria")!.home]);
    roleBox.known = false;
    scope.homes.length = 0;
    const res = await GET(new Request(`http://localhost/setup-api/hermes/session-size?sessionId=${SESSION}`, { headers: { cookie: "clawbox_session=x" } }));
    expect((await res.json()).tokens).toBeNull();
    expect(scope.homes).toEqual([]);
  });

  it("measures an agent role's conversation in the role's own profile's store, for the owner of an installed role only", async () => {
    const askRole = (agent: string) => GET(new Request(`http://localhost/setup-api/hermes/session-size?sessionId=${SESSION}&agent=${agent}`));
    expect((await (await askRole("clawbox-role-research")).json()).tokens).toBe(100460);
    expect(scope.homes).toEqual(["/hermes/profiles/clawbox-role-research"]);
    expect((await askRole("main")).status).toBe(400);
    roleBox.installed = false;
    expect((await askRole("clawbox-role-research")).status).toBe(404);
    roleBox.owner = false;
    expect((await askRole("clawbox-role-research")).status).toBe(403);
    expect(readHermesSessionBytes).toHaveBeenCalledTimes(1);
  });

  it("holds the role's install while its history is read, and gives it back — also when the read fails, or the request is refused (TASK-3711)", async () => {
    const askRole = () => GET(new Request(`http://localhost/setup-api/hermes/session-size?sessionId=${SESSION}&agent=clawbox-role-research`));
    const during: boolean[] = [];
    vi.mocked(readHermesSessionBytes).mockImplementationOnce(async () => {
      during.push(roleTurnRunning("research"));
      return 401840;
    });
    expect((await askRole()).status).toBe(200);
    expect(during).toEqual([true]);
    expect(roleTurnRunning("research")).toBe(false);
    vi.mocked(readHermesSessionBytes).mockImplementationOnce(async () => {
      during.push(roleTurnRunning("research"));
      throw new Error("state.db is locked");
    });
    await askRole().catch(() => undefined);
    expect(during).toEqual([true, true]);
    expect(roleTurnRunning("research")).toBe(false);
    roleBox.installed = false;
    expect((await askRole()).status).toBe(404);
    expect(roleTurnRunning("research")).toBe(false);
    // The owner's own conversation takes no hold.
    roleBox.installed = true;
    vi.mocked(readHermesSessionBytes).mockImplementationOnce(async () => {
      during.push(roleTurnRunning("research"));
      return 1;
    });
    await ask();
    expect(during).toEqual([true, true, false]);
  });

  it("reads an agent role's compression line from the role profile's own config.yaml, not the owner's", async () => {
    const roleConfig: Record<string, string> = { "compression.enabled": "false" };
    const ownerConfig: Record<string, string> = { "compression.enabled": "true", "compression.threshold": "0.5" };
    vi.mocked(readHermesConfigValue).mockImplementation(async (key: string, home?: string) =>
      (home === "/hermes/profiles/clawbox-role-research" ? roleConfig : home === undefined ? ownerConfig : {})[key] ?? null);
    const askRole = () => GET(new Request(`http://localhost/setup-api/hermes/session-size?sessionId=${SESSION}&agent=clawbox-role-research`));
    expect((await (await askRole()).json()).limit).toBeNull();
    roleConfig["compression.enabled"] = "true";
    roleConfig["compression.threshold_tokens"] = "12000";
    expect((await (await askRole()).json()).limit).toBe(12000);
    // The owner's own conversation still reads the box's config.yaml.
    expect((await (await ask()).json()).limit).toBe(32768);
  });

  it("refuses anything that is not a Hermes session id", async () => {
    const res = await ask("../state.db");
    expect(res.status).toBe(400);
    expect(readHermesSessionBytes).not.toHaveBeenCalled();
  });

  it("answers nothing on an OpenClaw box, and nothing to a caller without a session", async () => {
    vi.mocked(getActiveHarness).mockResolvedValue("openclaw");
    expect(await (await ask()).json()).toEqual({ tokens: null, window: null, limit: null });
    vi.mocked(requireSession).mockResolvedValue(new Response("{}", { status: 403 }) as never);
    expect((await ask()).status).toBe(403);
  });
});
