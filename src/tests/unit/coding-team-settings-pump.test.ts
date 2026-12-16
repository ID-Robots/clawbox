/**
 * The two team settings (`coding_teams_at_once`, `coding_teams_per_project`)
 * start the team queue's pump when they move: a raised limit starts a queued
 * team without waiting for another team to settle. What the pump starts is
 * coding-team.test.ts's; here, that a save asks it and a refused value does not.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const configGet = vi.hoisted(() => vi.fn());
const configSet = vi.hoisted(() => vi.fn());
vi.mock("@/lib/config-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config-store")>()),
  get: configGet,
  set: configSet,
}));
const queue = vi.hoisted(() => ({ startNextQueuedTeam: vi.fn(async () => null) }));
vi.mock("@/lib/coding-team", () => queue);

import { CodingAgentError, setTeamsAtOnce, setTeamsPerProject } from "@/lib/coding-agent";

beforeEach(() => {
  configGet.mockReset().mockResolvedValue(undefined);
  configSet.mockReset().mockResolvedValue(undefined);
  queue.startNextQueuedTeam.mockClear();
});

describe("the team settings and the team queue", () => {
  it("a saved teams at once or teams per project asks the queue to start what it now allows", async () => {
    expect(await setTeamsAtOnce(2)).toBe(2);
    await vi.waitFor(() => expect(queue.startNextQueuedTeam).toHaveBeenCalledTimes(1));
    expect(await setTeamsPerProject("multi")).toBe("multi");
    await vi.waitFor(() => expect(queue.startNextQueuedTeam).toHaveBeenCalledTimes(2));
  });

  it("a refused value writes nothing and starts nothing", async () => {
    await expect(setTeamsAtOnce(9)).rejects.toBeInstanceOf(CodingAgentError);
    await expect(setTeamsPerProject("many")).rejects.toBeInstanceOf(CodingAgentError);
    await new Promise((r) => setTimeout(r, 50));
    expect(configSet).not.toHaveBeenCalled();
    expect(queue.startNextQueuedTeam).not.toHaveBeenCalled();
  });
});
