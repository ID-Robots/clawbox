import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), "utf8");
const css = read("src/app/desktop.css").replace(/\/\*[\s\S]*?\*\//g, "");

/** What docs/agents/desktop.md asks of the shell's look, and what makes it there from the first paint. */
describe("the desktop's look", () => {
  it("costs a resting desktop nothing: no backdrop blur, no animation that runs on", () => {
    expect(css).not.toMatch(/backdrop-filter/);
    expect(css).not.toMatch(/infinite/);
  });

  it("moves nothing for an owner who asked for less motion", () => {
    const still = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(still).toMatch(/transition: none/);
    expect(still).toMatch(/scale: none/);
    // The one entrance is inside `no-preference`.
    expect(css.match(/animation:/g)).toHaveLength(1);
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\) \{\s*\.desk-menu, \.desk-tray \{ animation:/);
  });

  it("is in the head of both pages that draw the shell's parts", () => {
    expect(read("src/app/page.tsx")).toMatch(/^import "\.\/desktop\.css";$/m);
    expect(read("src/app/app/[id]/page.tsx")).toMatch(/^import "\.\.\/\.\.\/desktop\.css";$/m);
  });

  it("carries a font of its own from the source tree, small enough for a phone", () => {
    expect(css).toContain('url("../assets/fonts/inter-desk.woff2")');
    const size = fs.statSync(path.join(process.cwd(), "src/assets/fonts/inter-desk.woff2")).size;
    expect(size).toBeGreaterThan(20_000);
    expect(size).toBeLessThan(80_000);
  });
});
