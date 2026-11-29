/**
 * The server's PNG of a canvas (src/lib/clawdle/snapshot.ts): fitted inside
 * the edge asked for, never enlarged, under 700,000 bytes even for a page of
 * noise, pictures drawn where they sit — and a refusal with a code when sharp
 * cannot load.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "crypto";
import sharp from "sharp";
import { applyOps, blankDoc, type ClawdleDoc, type ImageObject } from "@/lib/clawdle/model";
import { SNAPSHOT_MAX_BYTES, SNAPSHOT_MAX_EMBEDDED_CHARS, fitSize, renderSnapshot, snapshotEdge } from "@/lib/clawdle/snapshot";

/** The SVG writer as it is, unless a case wants to see the data URIs handed to it (and stop there). */
const svg = vi.hoisted(() => ({ peek: null as null | ((hrefs: Array<string | null>) => void) }));
vi.mock("@/lib/clawdle/svg", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/clawdle/svg")>();
  return {
    ...real,
    docToSvg: (...args: Parameters<typeof real.docToSvg>) => {
      const [doc, opts] = args;
      if (svg.peek) {
        svg.peek(doc.objects.filter((o): o is ImageObject => o.type === "image").map((o) => opts?.imageHref?.(o) ?? null));
        throw new Error("peeked");
      }
      return real.docToSvg(...args);
    },
  };
});

const ASSET = `${"ef".repeat(16)}.png`;

function docWith(ops: unknown[], start: ClawdleDoc): ClawdleDoc {
  const r = applyOps(start, ops);
  if (!r.ok) throw new Error(r.error);
  return r.doc;
}

afterEach(() => {
  vi.doUnmock("sharp");
  vi.resetModules();
});

describe("the edge", () => {
  it("reads ?max= inside its bounds", () => {
    expect(snapshotEdge(null)).toBe(1024);
    expect(snapshotEdge("abc")).toBe(1024);
    expect(snapshotEdge("10")).toBe(32);
    expect(snapshotEdge("99999")).toBe(2048);
    expect(snapshotEdge("300")).toBe(300);
  });

  it("fits the page on its longer side and never enlarges it", () => {
    expect(fitSize({ width: 1600, height: 1000 }, 800)).toMatchObject({ width: 800, height: 500 });
    expect(fitSize({ width: 100, height: 50 }, 800)).toMatchObject({ width: 100, height: 50, scale: 1 });
  });
});

describe("renderSnapshot", () => {
  it("draws the canvas and its picture where they sit", async () => {
    const red = await sharp({ create: { width: 40, height: 40, channels: 3, background: "#ff0000" } }).png().toBuffer();
    const doc = docWith(
      [{ op: "add", object: { type: "image", asset: ASSET, rect: { x: 0, y: 0, width: 800, height: 500 } } }],
      blankDoc("c1", { width: 1600, height: 1000 }),
    );
    const png = await renderSnapshot(doc, async (asset) => (asset === ASSET ? red : null), 400);
    const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 400, height: 250 });
    const at = (x: number, y: number) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
    expect(at(50, 50)).toEqual([255, 0, 0]);
    expect(at(350, 200)).toEqual([255, 255, 255]);
  });

  it("never reads or shrinks a picture wholly off the page", async () => {
    const OFF = `${"0f".repeat(16)}.png`;
    const red = await sharp({ create: { width: 40, height: 40, channels: 3, background: "#ff0000" } }).png().toBuffer();
    const doc = docWith(
      [
        { op: "add", object: { type: "image", asset: ASSET, rect: { x: 0, y: 0, width: 100, height: 100 } } },
        { op: "add", object: { type: "image", asset: OFF, rect: { x: 5000, y: 5000, width: 3000, height: 3000 } } },
      ],
      blankDoc("c1", { width: 400, height: 400 }),
    );
    const read = vi.fn<(asset: string) => Promise<Buffer>>(async () => red);
    expect((await renderSnapshot(doc, read, 400)).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(read.mock.calls).toEqual([[ASSET]]);
  });

  it("counts every placement of a picture, both copies the SVG writes, against the budget", async () => {
    const side = 600;
    const noisy = await sharp(randomBytes(side * side * 3), { raw: { width: side, height: side, channels: 3 } }).png().toBuffer();
    // One picture, placed twelve times at one size: one encoding, twelve placements in the SVG.
    const doc = docWith(
      Array.from({ length: 12 }, () => ({ op: "add", object: { type: "image", asset: ASSET, rect: { x: 0, y: 0, width: side, height: side } } })),
      blankDoc("c1", { width: side, height: side }),
    );
    let hrefs: Array<string | null> = [];
    svg.peek = (seen) => { hrefs = seen; };
    try {
      await expect(renderSnapshot(doc, async () => noisy, side)).rejects.toThrow("peeked");
    } finally {
      svg.peek = null;
    }
    const embedded = hrefs.filter((h): h is string => h !== null);
    // Each placement's URI is written as href and as xlink:href.
    const total = embedded.reduce((sum, h) => sum + h.length * 2, 0);
    expect(embedded.length).toBeGreaterThan(0);
    expect(embedded.length).toBeLessThan(12);
    expect(total).toBeLessThanOrEqual(SNAPSHOT_MAX_EMBEDDED_CHARS);
    // The first placements got the picture; the ones past the budget the placeholder.
    expect(hrefs.slice(0, embedded.length).every((h) => h !== null)).toBe(true);
  }, 60_000);

  it("stays under the byte cap for a page of noise", async () => {
    const side = 1100;
    const noise = randomBytes(side * side * 3);
    const noisy = await sharp(noise, { raw: { width: side, height: side, channels: 3 } }).png().toBuffer();
    const doc = docWith(
      [{ op: "add", object: { type: "image", asset: ASSET, rect: { x: 0, y: 0, width: side, height: side } } }],
      blankDoc("c1", { width: side, height: side }),
    );
    const png = await renderSnapshot(doc, async () => noisy, 2048);
    expect(noisy.length).toBeGreaterThan(SNAPSHOT_MAX_BYTES * 4);
    expect(png.length).toBeLessThanOrEqual(SNAPSHOT_MAX_BYTES);
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    // It fitted by drawing smaller, the page's shape kept.
    const meta = await sharp(png).metadata();
    expect(meta.width).toBeLessThan(side);
    expect(meta.width).toBe(meta.height);
  }, 60_000);

  it("refuses with renderer_unavailable when sharp will not load", async () => {
    vi.doMock("sharp", () => {
      throw new Error("Could not load the sharp module");
    });
    const { renderSnapshot: render, SnapshotUnavailableError } = await import("@/lib/clawdle/snapshot");
    const err = await render(blankDoc("c1"), async () => null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SnapshotUnavailableError);
    expect(err).toMatchObject({ code: "renderer_unavailable", status: 503 });
  });
});
