// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/** The kit has one layout in two colour sets (TASK-3907): a set is values for --k-* and nothing else. */
const read = (name: string) => fs.readFileSync(path.join(process.cwd(), "src/components/kit", name), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");
const named = (css: string) => new Set([...css.matchAll(/(--k-[\w-]+)\s*:/g)].map((m) => m[1]));

describe("the kit's colours", () => {
  const kit = read("kit.css"), classic = read("classic.css");

  it("Classic sets only colours the kit has, and nothing that is not one", () => {
    const has = named(kit);
    expect([...named(classic)].filter((name) => !has.has(name))).toEqual([]);
    const inside = [...classic.matchAll(/\{([^}]*)\}/g)].flatMap((m) => m[1].replace(/url\("[^"]*"\)/g, "url()").split(";")).map((line) => line.trim()).filter(Boolean);
    expect(inside.filter((line) => !line.startsWith("--k-"))).toEqual([]);
  });

  it("no rule of the kit writes a colour of its own, so a set changes all of it", () => {
    for (const name of ["kit.css", "host.css"]) {
      const rules = read(name).replace(/url\("[^"]*"\)/g, "url()").replace(/--k-[\w-]+\s*:[^;}]*[;}]/g, "").replace(/\[class\*="[^"]*"\]/g, "");
      expect(rules.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g) ?? [], name).toEqual([]);
    }
  });
});
