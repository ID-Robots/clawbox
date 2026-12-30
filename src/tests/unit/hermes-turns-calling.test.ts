import { afterEach, describe, expect, it } from "vitest";
import { beginLiveTurn, resetLiveTurns, stopLiveTurns, turnsCalling } from "@/lib/harness/hermes-live-turn";

// TASK-4107: Hermes calls a ClawBox tool without saying for whom. Its own word
// that a turn's tool began, and has not ended, is what tells two people apart.

afterEach(() => resetLiveTurns());
const DESKTOP = /(?:^|_)ui_desktop_arrange$/;
const tool = (phase: "start" | "result", id: string, name = "mcp__clawbox__ui_desktop_arrange") => ({ kind: "tool", phase, id, name });

describe("the turns that have a tool out", () => {
  it("names a conversation from the start of the call to its end, and none for another tool", async () => {
    const [ivan, maria] = [beginLiveTurn("ivan"), beginLiveTurn("maria")];
    maria.emit("tool", tool("start", "m1", "mcp__clawbox__files_list"));
    expect(turnsCalling(DESKTOP)).toEqual([]);
    ivan.emit("tool", tool("start", "i1"));
    ivan.emit("tool", tool("start", "i2"));
    expect(turnsCalling(DESKTOP)).toEqual(["ivan"]);
    ivan.emit("tool", tool("result", "i1"));
    expect(turnsCalling(DESKTOP)).toEqual(["ivan"]);
    ivan.emit("tool", tool("result", "i2"));
    expect(turnsCalling(DESKTOP)).toEqual([]);
  });

  it("forgets a turn that ended, and keeps one that was stopped: its call can still arrive", async () => {
    const [ivan, maria] = [beginLiveTurn("ivan"), beginLiveTurn("maria")];
    for (const turn of [ivan, maria]) turn.emit("tool", tool("start", "one"));
    const stopping = stopLiveTurns("maria");
    ivan.end();
    maria.end();
    await stopping;
    expect(turnsCalling(DESKTOP)).toEqual(["maria"]);
  });
});
