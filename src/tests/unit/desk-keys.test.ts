// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { spatialNext, typeAheadIndex, wrapIndex } from "@/components/desk/menu-keys";

/** The desktop's look (TASK-3907): what its stylesheets may do, and the arithmetic of its keyboard. */
const read = (name: string) => readFileSync(`src/components/desk/${name}`, "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");

describe.each(["desk.css", "finish.css", "theme.css", "colours.css"])("%s", (name) => {
  it("matches nothing in a build with the shipped look", () => {
    // Top-level selectors only: what is nested hangs on its parent.
    let depth = 0, head = "";
    const selectors: string[] = [];
    for (const c of read(name).replace(/@font-face\s*\{[^}]*\}|@keyframes [\w-]+\s*\{(?:[^{}]|\{[^{}]*\})*\}/g, "").replace(/@media[^{]*\{((?:[^{}]|\{[^{}]*\})*)\}/g, "$1")) {
      if (c === "{") { if (depth === 0) selectors.push(head.trim()); depth += 1; head = ""; } else if (c === "}") { depth -= 1; head = ""; } else head += c;
    }
    expect(selectors.length).toBeGreaterThan(0);
    // The one exception: the dark theme's named surfaces, which the kit reads in either look. Names only, so they paint nothing.
    const names = name === "colours.css" ? /^:root \{\s*(?:--dark-[\w-]+: [^;{}]+;\s*)+\}/m.exec(read(name)) : null;
    if (name === "colours.css") expect(names).not.toBeNull();
    expect(selectors.filter((s) => s === ":root")).toHaveLength(names ? 1 : 0);
    for (const s of selectors) if (s !== ":root") expect(s).toMatch(/^html\[data-desk/);
  });

  it("puts no blur and no endless animation on the desktop", () => {
    expect(read(name)).not.toMatch(/\binfinite\b/);
    expect(read(name).replace(/backdrop-filter: none/g, "")).not.toMatch(/backdrop-filter:/);
  });
});

describe("menu keys", () => {
  it("walks round the ends", () => {
    expect(wrapIndex(-1, 1, 4)).toBe(0);
    expect(wrapIndex(-1, -1, 4)).toBe(3);
    expect(wrapIndex(3, 1, 4)).toBe(0);
    expect(wrapIndex(0, -1, 4)).toBe(3);
    expect(wrapIndex(0, 1, 0)).toBe(-1);
  });

  it("finds what was typed, and walks a repeated letter", () => {
    const labels = ["App Store", "Terminal", "Settings", "Select all", "Refresh"];
    expect(typeAheadIndex(labels, "s", -1)).toBe(2);
    expect(typeAheadIndex(labels, "s", 2)).toBe(3);
    expect(typeAheadIndex(labels, "ss", 3)).toBe(2);
    expect(typeAheadIndex(labels, "sel", 2)).toBe(3);
    expect(typeAheadIndex(labels, "x", 0)).toBe(-1);
  });

  it("moves to the nearest icon that way, its own row first", () => {
    const at = (col: number, row: number) => ({ left: col * 100, top: row * 110, width: 80, height: 100 });
    const boxes = [at(0, 0), at(1, 0), at(0, 1), at(1, 1), at(2, 1)];
    expect(spatialNext(at(0, 0), boxes, "ArrowRight")).toBe(1);
    expect(spatialNext(at(0, 0), boxes, "ArrowDown")).toBe(2);
    expect(spatialNext(at(1, 1), boxes, "ArrowUp")).toBe(1);
    expect(spatialNext(at(0, 0), boxes, "ArrowLeft")).toBe(-1);
  });
});
