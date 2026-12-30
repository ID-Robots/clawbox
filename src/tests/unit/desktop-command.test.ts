import { describe, expect, it } from "vitest";
import { ARRANGE_ACTIONS, parsePlace, parseSize, RADIANT_ACTIONS, readCommand } from "@/lib/desktop-command";

// TASK-4062: the words the assistant may say to a desktop, as they arrive.
describe("a place, in words or numbers", () => {
  it.each([
    ["left", { word: "left" }],
    ["to the right", { word: "right" }],
    ["Top Right corner", { word: "top-right" }],
    ["bottom-left", { word: "bottom-left" }],
    ["upper left", { word: "top-left" }],
    ["center", { word: "middle" }],
    ["in the middle of the screen", { word: "middle" }],
    ["left half", { word: "left" }],
    ["120,80", { x: 120, y: 80 }],
    ["120 80", { x: 120, y: 80 }],
    ["-1600, 0", { x: -1600, y: 0 }],
  ])("%s", (said, place) => {
    expect(parsePlace(said)).toEqual(place);
  });

  it.each(["", "left right", "top bottom", "next to Files", "120", "left; rm", "NaN,NaN"])("nobody can stand at %j", (said) => {
    expect(parsePlace(said)).toBeNull();
  });
});

describe("a size, in words or numbers", () => {
  const now = { width: 800, height: 600 };
  const room = { width: 1600, height: 1000 };
  it.each([
    ["700x500", { width: 700, height: 500 }],
    ["700", { width: 700, height: 600 }],
    ["50%x100%", { width: 800, height: 1000 }],
    ["400%x100%", { width: 1600, height: 1000 }],
    ["bigger", { width: 1000, height: 750 }],
    ["narrower", { width: 640, height: 600 }],
    ["taller", { width: 800, height: 750 }],
  ])("%s", (said, size) => {
    expect(parseSize(said, now, room)).toEqual(size);
  });

  it.each(["", "huge", "0x500", "-5x5", "constructor"])("says nothing: %j", (said) => {
    expect(parseSize(said, now, room)).toBeNull();
  });
});

describe("a command off the wire", () => {
  it("keeps the fields it knows and drops the rest", () => {
    expect(readCommand({ action: "window_place", target: " files ", place: "left", monitor: 2, user: "maria", desk: "x" }))
      .toEqual({ action: "window_place", target: "files", place: "left", monitor: 2 });
  });

  it("takes the Prime Radiant window's actions, whose names are nobody else's", () => {
    for (const action of RADIANT_ACTIONS) expect(readCommand({ action, target: "map" })).toEqual({ action, target: "map" });
    expect(readCommand({ action: "radiant_look" })).toEqual({ action: "radiant_look" });
    expect(RADIANT_ACTIONS.filter((action) => (ARRANGE_ACTIONS as readonly string[]).includes(action))).toEqual([]);
  });

  it.each([
    null, [], "look", {}, { action: "approve" }, { action: "vault_unlock" }, { action: "toString" },
    { action: "look", target: 5 }, { action: "look", target: "x".repeat(301) },
    { action: "window_place", monitor: 0 }, { action: "window_place", monitor: 1.5 },
    { action: "open", state: "fullscreen" }, { action: "open", inside: { path: 5 } }, { action: "open", inside: ["x"] },
  ])("refuses %j", (raw) => {
    expect(readCommand(raw)).toBeNull();
  });
});
