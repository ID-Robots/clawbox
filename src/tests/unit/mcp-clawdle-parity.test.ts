/**
 * Toolbar parity (TASK-2881): everything the owner can do from Clawdle's
 * toolbar, the agent can do with a `clawdle_*` tool.
 *
 * The toolbar is the manifest (src/lib/clawdle/tools.ts); what the agent has
 * is CLAWDLE_TOOLBAR_PARITY in mcp/tools/clawdle.ts. This fails when a
 * manifest tool has no entry, when an entry names a tool or a parameter the
 * server does not register — on either edition — or when an entry does not
 * do what the toolbar tool does (`does`, in the server's own vocabulary).
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CLAWDLE_TOOLS } from "../../lib/clawdle/tools";
import { CLAWDLE_AGENT_TOOLS, CLAWDLE_TOOLBAR_PARITY, parseShape, registerClawdleTools } from "../../../mcp/tools/clawdle";
import { captureRegistrar } from "../helpers/mcp-registrar";

const EDITIONS = ["openclaw", "hermes"] as const;

function registered(edition: (typeof EDITIONS)[number]) {
  const h = captureRegistrar(edition);
  registerClawdleTools(h.reg);
  return h;
}

/** A line of the notation for each kind, as an agent would write it. */
const SAMPLE: Record<string, string> = {
  rect: "rect 10 10 100 50",
  ellipse: "ellipse 10 10 100 50",
  blur: "blur 10 10 100 50",
  pixelate: "pixelate 10 10 100 50",
  line: "line 0 0 100 100",
  arrow: "arrow 0 0 100 100",
  pen: "pen 0 0 10 10 20 5",
  highlighter: "highlighter 0 0 10 10",
  text: "text 10 10 Hello",
  callout: "callout 10 10 50 50 Look",
  step: "step 20 20",
  emoji: "emoji 20 20 👍",
};

/** The values an enum parameter accepts, read off the emitted schema. */
function enumOf(shape: Record<string, z.ZodTypeAny>, param: string): string[] {
  const emitted = z.toJSONSchema(z.object(shape), { io: "input" }) as { properties: Record<string, { enum?: string[] }> };
  return emitted.properties[param]?.enum ?? [];
}

describe("every toolbar tool has an agent equivalent", () => {
  it("has an entry for every manifest id, and none for an id the manifest dropped", () => {
    const ids = CLAWDLE_TOOLS.map((t) => t.id);
    expect(ids.filter((id) => !(id in CLAWDLE_TOOLBAR_PARITY))).toEqual([]);
    expect(Object.keys(CLAWDLE_TOOLBAR_PARITY).filter((id) => !ids.includes(id))).toEqual([]);
  });

  for (const edition of EDITIONS) {
    it(`registers the whole family on ${edition}`, () => {
      expect(registered(edition).names().sort()).toEqual([...CLAWDLE_AGENT_TOOLS].sort());
    });

    it(`names only tools and parameters ${edition} registers`, () => {
      const h = registered(edition);
      for (const tool of CLAWDLE_TOOLS) {
        const entry = CLAWDLE_TOOLBAR_PARITY[tool.id];
        expect(h.has(entry.tool), `${tool.id} → ${entry.tool}`).toBe(true);
        expect(Object.keys(h.get(entry.tool).shape), `${tool.id} → ${entry.tool}.${entry.param}`).toContain(entry.param);
      }
    });
  }

  it("does what the toolbar tool does", () => {
    const h = registered("hermes");
    for (const tool of CLAWDLE_TOOLS) {
      const entry = CLAWDLE_TOOLBAR_PARITY[tool.id];
      const does = tool.does;
      const label = `${tool.id} (${JSON.stringify(does)}) → ${entry.tool}.${entry.param}`;
      if ("read" in does) {
        expect(entry.tool, label).toBe("clawdle_export");
      } else if (does.op === "add" && does.type === "image") {
        expect(entry.tool, label).toBe("clawdle_image");
      } else if (does.op === "add") {
        expect(entry.tool, label).toBe("clawdle_draw");
        expect(entry.shape, label).toBe(does.type);
        const parsed = parseShape(SAMPLE[does.type] ?? "");
        expect(parsed.ok && parsed.object.type, label).toBe(does.type);
      } else if (does.op === "update") {
        expect(entry.tool, label).toBe("clawdle_update");
        const param = { geometry: ["dx", "dy", "x", "y", "width", "height"], color: ["color"], strokeWidth: ["stroke_width"] }[does.field];
        expect(param, label).toContain(entry.param);
      } else if (does.op === "remove") {
        expect(entry.tool, label).toBe("clawdle_erase");
      } else if (does.op === "undo" || does.op === "redo") {
        expect(entry.tool, label).toBe("clawdle_undo");
        expect(enumOf(h.get(entry.tool).shape, entry.param), label).toContain(does.op);
      } else if (does.op === "crop" || does.op === "resize" || does.op === "rename") {
        expect(entry.tool, label).toBe("clawdle_page");
        expect(enumOf(h.get(entry.tool).shape, entry.param), label).toContain(does.op);
      } else {
        // reorder and clear have no toolbar tool today; a new one needs its case here.
        throw new Error(`no parity rule for ${label}`);
      }
    }
  });
});
