import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * What stands straight in a Coding Agent fold (`.co-fold` with no `Pad` around
 * it: Proof pack, the finish steps, Extra tools, the notes, the folders) keeps
 * the same sides as the fold's own head (TASK-4052, point 16).
 */
const css = (path: string) => readFileSync(`src/components/${path}`, "utf8");
const padding = (source: string, selector: string) =>
  source.split("\n").find((line) => line.startsWith(`${selector} {`))?.match(/padding: ([^;]+);/)?.[1].split(" ") ?? [];

describe("the padding inside an opened fold", () => {
  it("is the head's at both sides, and some above and below", () => {
    const head = padding(css("kit/kit.css"), ".k-fold > button");
    const body = padding(css("coding/coding.css"), ".k-fold-body > .co-fold");
    expect(body[1]).toBe(head[1]);
    expect(parseFloat(body[0])).toBeGreaterThanOrEqual(12);
    expect(parseFloat(body[2] ?? body[0])).toBeGreaterThanOrEqual(12);
  });

  it("does not add to a fold's words that have a Pad, a note or a dialog around them", () => {
    expect(padding(css("coding/coding.css"), ".k-note .co-fold")[0]).toBe("0");
    expect(padding(css("coding/coding.css"), ".k-dialog .co-fold")[0]).toBe("0");
  });
});
