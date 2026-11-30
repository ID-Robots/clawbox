/**
 * Clawdle's toolbar manifest (src/lib/clawdle/tools.ts): the one list the
 * window draws and the agent-parity test reads. The essentials in their
 * order, the picture tools only beside a picture, the rest in the overflow,
 * every entry naming an op or object type the model really has, and nothing
 * mcp/ could not import.
 */
import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { CLAWDLE_TOOLS, CLAWDLE_TOOL_IDS, toolsShown } from "@/lib/clawdle/tools";
import { OBJECT_TYPES, OP_NAMES } from "@/lib/clawdle/model";

describe("the toolbar manifest", () => {
  it("has the essentials in one row, in order", () => {
    expect(toolsShown(false).essential.map((t) => t.id)).toEqual([
      "select", "pen", "line", "arrow", "rect", "ellipse", "text", "eraser", "image", "color", "width", "undo", "redo", "export",
    ]);
  });

  it("offers blur, pixelate and crop only while the canvas holds a picture", () => {
    expect(toolsShown(false).picture).toEqual([]);
    expect(toolsShown(true).picture.map((t) => t.id)).toEqual(["blur", "pixelate", "crop"]);
  });

  it("keeps the rest in the overflow", () => {
    expect(toolsShown(false).more.map((t) => t.id)).toEqual(["highlighter", "callout", "step", "emoji"]);
  });

  it("has unique ids and names only ops and object types the model has", () => {
    expect(new Set(CLAWDLE_TOOL_IDS).size).toBe(CLAWDLE_TOOLS.length);
    for (const tool of CLAWDLE_TOOLS) {
      expect(tool.label.length).toBeGreaterThan(0);
      if ("op" in tool.does) expect(OP_NAMES).toContain(tool.does.op);
      if ("type" in tool.does) expect(OBJECT_TYPES).toContain(tool.does.type);
      if ("read" in tool.does) expect(tool.does.read).toBe("snapshot");
    }
  });

  it("can make every object type the canvas holds", () => {
    const made = CLAWDLE_TOOLS.flatMap((t) => ("type" in t.does ? [t.does.type] : []));
    expect([...made].sort()).toEqual([...OBJECT_TYPES].sort());
  });

  it("is plain data mcp/ can import: no runtime import, no alias, no React", () => {
    const source = fs.readFileSync(path.join(__dirname, "../../lib/clawdle/tools.ts"), "utf8");
    const code = source.split("\n").filter((line) => !/^\s*\/\//.test(line));
    const imports = code.filter((line) => /^\s*(import|export .* from)\b/.test(line));
    expect(imports.length).toBeGreaterThan(0);
    for (const line of imports) expect(line).toMatch(/^import type \{[^}]+\} from "\.\/[\w-]+";$/);
    expect(code.join("\n")).not.toMatch(/@\/|react|require\(/i);
  });
});
