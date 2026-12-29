/**
 * The tools of the accounts connected in Settings → Connections
 * (mcp/tools/connections.ts, TASK-4097, TASK-4098): there while the service is connected
 * and gone when it is not, on a running server too.
 */
import { describe, expect, it, vi } from "vitest";

import type { Connected } from "../../../mcp/lib/context";
import { registerConnectionTools, watchConnections } from "../../../mcp/tools/connections";
import { captureRegistrar } from "../helpers/mcp-registrar";

const ALL: Connected = { microsoft: true, slack: true };
const NONE: Connected = { microsoft: false, slack: false };

function server(edition: "openclaw" | "hermes", connected: Connected | undefined) {
  const tools = captureRegistrar(edition);
  registerConnectionTools(tools.reg, connected);
  return tools;
}

describe("the tools of a connected account", () => {
  it.each(["openclaw", "hermes"] as const)("are on %s only while it is connected", (edition) => {
    expect(server(edition, undefined).names()).toEqual([]);
    expect(server(edition, NONE).names()).toEqual([]);
    expect(server(edition, { ...NONE, microsoft: true }).names().every((name) => name.startsWith("microsoft_"))).toBe(true);
    expect(server(edition, { ...NONE, slack: true }).names().sort()).toEqual(["slack_channels", "slack_post", "slack_read", "slack_search"]);
  });

  it("take the conversation from the box, and are never a coding run's to read", () => {
    const tools = server("openclaw", ALL);
    for (const name of tools.names()) {
      expect(tools.get(name).shape, name).toHaveProperty("conversation");
      // A run's `run-read` server registers every tool that declares it.
      expect(tools.get(name).opts.readOnly, name).toBeUndefined();
      expect(tools.get(name).opts.profile, name).toBeUndefined();
    }
  });

  it.each(["microsoft_event_add", "slack_post"])("need confirm for a write, as a literal true: %s", (name) => {
    const { confirm } = server("openclaw", ALL).get(name).shape;
    expect([true, false, undefined, "true"].map((value) => confirm.safeParse(value).success)).toEqual([true, false, false, false]);
  });
});

describe("a running server", () => {
  it("follows Connect and Disconnect, and changes nothing when the box does not answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tools = server("openclaw", NONE);
    let answer: Connected | null = ALL;
    const watch = watchConnections(tools.reg, NONE, { probe: async () => answer });
    await watch.refreshNow();
    const names = tools.names();
    expect(names.length).toBeGreaterThan(0);
    answer = null;
    await watch.refreshNow();
    expect(tools.names()).toEqual(names);
    answer = { ...ALL, slack: false };
    await watch.refreshNow();
    expect(tools.names()).toEqual(names.filter((name) => name.startsWith("microsoft_")));
    answer = NONE;
    await watch.refreshNow();
    expect(tools.names()).toEqual([]);
    watch.stop();
    answer = ALL;
    await watch.refreshNow();
    expect(tools.names()).toEqual([]);
  });
});
