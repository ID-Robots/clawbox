import { expect, it, vi } from "vitest";

// What the composer offers is what the chat route takes: a person who is not
// the owner is not offered the owner's commands (TASK-4301).
const who = vi.hoisted(() => ({ person: null as { username: string; isOwner: boolean } | null }));
vi.mock("@/lib/route-auth", () => ({ requireSession: async () => null }));
vi.mock("@/lib/harness", () => ({ getActiveHarness: async () => "hermes" }));
vi.mock("@/lib/hermes-dashboard-rpc", () => ({ dashboardRpc: async () => ({ pairs: [["/new", "Start over"], ["/cron", "Jobs"], ["/sessions", "Conversations"], ["/a-skill", "A skill"]] }) }));
vi.mock("@/lib/chat-scope-server", () => ({ chatPrincipalOf: async () => who.person }));
vi.mock("@/lib/org-mode-server", () => ({ orgMemberStrictOf: async () => null }));

import { GET } from "@/app/setup-api/hermes/commands/route";

const offered = async () => ((await (await GET(new Request("http://localhost/"))).json()) as { commands: Array<{ id: string }> }).commands.map((command) => command.id);

it("lists a person's own commands for them, and all of them for the owner", async () => {
  who.person = { username: "owner", isOwner: true };
  const all = await offered();
  expect(all.length).toBeGreaterThan(1);
  who.person = { username: "maria", isOwner: false };
  const theirs = await offered();
  expect(theirs).toEqual(all.filter((id) => /new$/.test(id)));
  expect(theirs).toHaveLength(1);
  who.person = null;
  expect(await offered()).toEqual(theirs);
});
