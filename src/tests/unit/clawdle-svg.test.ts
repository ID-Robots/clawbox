/**
 * The canvas as SVG (src/lib/clawdle/svg.ts), the document the server's PNG
 * snapshot rasterises: pure, every type drawn, every string escaped, pictures
 * embedded through the caller's resolver, blur and pixelate as a clipped blur
 * of what lies beneath them.
 */
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { docToSvg, escapeXml } from "@/lib/clawdle/svg";
import { applyOps, blankDoc, type ClawdleDoc } from "@/lib/clawdle/model";

const ASSET = `${"cd".repeat(16)}.png`;

function docWith(ops: unknown[], start: ClawdleDoc = blankDoc("c1", { width: 400, height: 200 })): ClawdleDoc {
  const r = applyOps(start, ops);
  if (!r.ok) throw new Error(r.error);
  return r.doc;
}

describe("docToSvg", () => {
  it("draws a blank canvas as a white page the size of the canvas", () => {
    const svg = docToSvg(blankDoc("c1", { width: 400, height: 200 }));
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]* width="400" height="200" viewBox="0 0 400 200"/);
    expect(svg).toContain('<rect x="0" y="0" width="400" height="200" fill="#ffffff"/>');
    expect(svg.endsWith("</svg>")).toBe(true);
  });

  it("rasterises at the size asked, the viewBox staying the page", () => {
    expect(docToSvg(blankDoc("c1", { width: 400, height: 200 }), { width: 100, height: 50 }))
      .toMatch(/width="100" height="50" viewBox="0 0 400 200"/);
  });

  it("draws every vector type", () => {
    const svg = docToSvg(docWith([
      { op: "add", object: { type: "line", from: { x: 0, y: 0 }, to: { x: 10, y: 0 } } },
      { op: "add", object: { type: "arrow", from: { x: 0, y: 0 }, to: { x: 100, y: 0 } } },
      { op: "add", object: { type: "rect", rect: { x: 10, y: 10, width: -5, height: 5 } } },
      { op: "add", object: { type: "ellipse", rect: { x: 0, y: 0, width: 20, height: 10 } } },
      { op: "add", object: { type: "pen", points: [{ x: 0, y: 0 }, { x: 5, y: 5 }, { x: 9, y: 2 }] } },
      { op: "add", object: { type: "highlighter", points: [{ x: 0, y: 0 }, { x: 5, y: 5 }] } },
      { op: "add", object: { type: "text", at: { x: 0, y: 0 }, text: "two\nlines" } },
      { op: "add", object: { type: "callout", at: { x: 0, y: 0 }, tip: { x: 300, y: 150 }, text: "tip" } },
      { op: "add", object: { type: "step", at: { x: 50, y: 50 }, number: 7 } },
      { op: "add", object: { type: "emoji", at: { x: 50, y: 50 }, emoji: "🔥" } },
    ]));
    expect(svg).toContain("<line ");
    expect(svg).toMatch(/<polygon points="100,0 /); // the arrow head's point
    expect(svg).toContain('<rect x="5" y="10" width="5" height="5" fill="none"'); // normalised
    expect(svg).toContain("<ellipse ");
    expect(svg).toMatch(/<path d="M0 0Q5 5 7 3.5L9 2"/);
    expect(svg).toContain('opacity="0.4" style="mix-blend-mode:multiply"');
    expect(svg.match(/>two<\/text>|>lines<\/text>/g)).toHaveLength(2);
    expect(svg).toContain(">tip</text>");
    expect(svg).toContain(">7</text>");
    expect(svg).toContain(">🔥</text>");
  });

  it("escapes every string, and replaces what XML cannot hold", () => {
    const svg = docToSvg(docWith([
      { op: "add", object: { type: "text", at: { x: 0, y: 0 }, text: "<script>alert('x')</script> & \"q\"" } },
    ]));
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt; &amp; &quot;q&quot;");
    expect(escapeXml("a\ud800b\u0001c")).toBe("a�b�c");
    expect(escapeXml("😀")).toBe("😀");
  });

  it("embeds a picture through the resolver, and marks one it cannot have", () => {
    const doc = docWith([{ op: "add", object: { id: "pic", type: "image", asset: ASSET, rect: { x: 10, y: 20, width: 30, height: 40 } } }]);
    const href = "data:image/png;base64,AAAA";
    expect(docToSvg(doc, { imageHref: (o) => (o.id === "pic" ? href : null) }))
      .toContain(`<image x="10" y="20" width="30" height="40" preserveAspectRatio="none" href="${href}"`);
    expect(docToSvg(doc)).toContain('stroke-dasharray="8 6"');
  });

  it("blurs what lies beneath an effect, clipped to its area, and nothing drawn after it", () => {
    const svg = docToSvg(docWith([
      { op: "add", object: { type: "rect", rect: { x: 0, y: 0, width: 50, height: 50 } } },
      { op: "add", object: { type: "blur", rect: { x: 0, y: 0, width: 20, height: 20 } } },
      { op: "add", object: { type: "ellipse", rect: { x: 0, y: 0, width: 20, height: 10 } } },
      { op: "add", object: { type: "pixelate", rect: { x: 5, y: 5, width: 20, height: 20 } } },
    ]));
    expect(svg).toContain('<clipPath id="cl-c1">');
    expect(svg).toContain('<feGaussianBlur stdDeviation="7"');
    expect(svg).toContain('<feGaussianBlur stdDeviation="12.6"');
    // Layer 1 holds the page and the rect; layer 3 holds layer 1, its blur and the ellipse.
    const l1 = svg.indexOf('<g id="cl-l1">');
    const l3 = svg.indexOf('<g id="cl-l3">');
    expect(l3).toBeGreaterThan(-1);
    expect(l1).toBeGreaterThan(l3);
    expect(svg.indexOf("<ellipse")).toBeGreaterThan(svg.indexOf('<use href="#cl-l1"'));
    expect(svg.indexOf("<ellipse")).toBeLessThan(svg.indexOf('<use href="#cl-l3"'));
  });

  it("is a document sharp can draw: a red bar lands red", async () => {
    const doc = docWith([
      { op: "add", object: { type: "line", from: { x: 0, y: 100 }, to: { x: 400, y: 100 }, color: "#ff0000", strokeWidth: 40 } },
      { op: "add", object: { type: "text", at: { x: 10, y: 10 }, text: "Ünïcode & <tags>" } },
      { op: "add", object: { type: "blur", rect: { x: 300, y: 0, width: 100, height: 200 } } },
    ]);
    const { data, info } = await sharp(Buffer.from(docToSvg(doc))).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 400, height: 200 });
    const at = (x: number, y: number) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
    expect(at(100, 100)).toEqual([255, 0, 0]);
    expect(at(100, 190)).toEqual([255, 255, 255]);
  });
});
