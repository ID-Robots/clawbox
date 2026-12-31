import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import nextConfig from "../../../next.config";
import { PORTAL_PLANS_URL } from "@/lib/clawai-usage";
import {
  displayVersion,
  hasPlanCta,
  isWhatsNewState,
  isWhatsNewVersion,
  releaseLineOf,
  WHATS_NEW_DOCS_URL,
  WHATS_NEW_HIGHLIGHTS,
  WHATS_NEW_PLANS_URL,
  WHATS_NEW_RELEASE,
  withUtm,
  type WhatsNewState,
} from "@/lib/whats-new";

/** TASK-1059, TASK-1195: the pure half of the "What's new in 4.6" card. */

const VALID: WhatsNewState = {
  show: true,
  release: "4.6",
  version: "4.6.0",
  edition: "openclaw",
  cta: { paidFeatures: true, editionSwitch: "hermes" },
  freeMonthCode: null,
};

describe("the card's links", () => {
  it("tags the portal's plans page with this release's campaign, before the fragment", () => {
    expect(WHATS_NEW_PLANS_URL).toBe(
      "https://clawbox.com/portal/dashboard?utm_source=box&utm_medium=update_card&utm_campaign=v4.6#subscription",
    );
    const url = new URL(WHATS_NEW_PLANS_URL);
    expect(`${url.origin}${url.pathname}${url.hash}`).toBe(PORTAL_PLANS_URL);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      utm_source: "box",
      utm_medium: "update_card",
      utm_campaign: "v4.6",
    });
  });

  it("withUtm keeps an existing query and replaces a tag rather than repeating it", () => {
    expect(withUtm("https://example.com/p?a=1&utm_source=old#x", { utm_source: "box" }))
      .toBe("https://example.com/p?a=1&utm_source=box#x");
  });

  it("links the docs site's What's new page", () => {
    expect(WHATS_NEW_DOCS_URL).toBe("https://docs.clawbox.com/whats-new");
  });
});

describe("which versions the card is about", () => {
  it.each([
    ["4.5.0", [4, 5]],
    ["v4.5.0", [4, 5]],
    ["4.5.2", [4, 5]],
    ["v4.5.0-12-gabc1234", [4, 5]],
    ["4.5", [4, 5]],
    ["3.9.0", [3, 9]],
    ["4.30.0", [4, 30]],
    ["10.0.0", [10, 0]],
    [" 4.5.0 ", [4, 5]],
  ])("releaseLineOf(%j) is %j", (version, line) => {
    expect(releaseLineOf(version)).toEqual(line);
  });

  it.each([null, undefined, "", "unknown", "4", "vX.Y"])("releaseLineOf(%j) is null", (version) => {
    expect(releaseLineOf(version)).toBeNull();
  });

  it.each(["4.6.0", "4.6.9", "v4.6.0", "v4.6.0-12-gabc1234"])("is about %j, on the 4.6 line", (version) => {
    expect(isWhatsNewVersion(version)).toBe(true);
  });

  // 4.5.x is the release a box that already dismissed the 4.5 card may still
  // report (4.4.x, 4.3.x and older the ones before it); 4.60 is not 4.6;
  // a later release waits for a card of its own.
  it.each(["4.5.0", "4.5.3", "v4.5.0-12-gabc1234", "4.4.0", "4.3.0", "4.2.0", "4.1.0", "4.0.0", "4.60.0", "4.7.0", "3.9.0", "5.4.0", "unknown"])(
    "is not about %j",
    (version) => {
      expect(isWhatsNewVersion(version)).toBe(false);
    },
  );

  it("is about nothing when no version could be read", () => {
    expect(isWhatsNewVersion(null)).toBe(false);
    expect(isWhatsNewVersion(undefined)).toBe(false);
  });

  it("announces release 4.6, not 4.5", () => {
    expect(WHATS_NEW_RELEASE).toBe("4.6");
  });

  it("shows every highlight over a picture of its own, never a stand-in, and every file is in public/", () => {
    const files = WHATS_NEW_HIGHLIGHTS.flatMap(({ image, fullImage }) => [image, fullImage]);
    // A stand-in is a picture from outside this release's folder, or one used twice.
    for (const file of files) expect(file).toMatch(new RegExp(`^/whats-new/${WHATS_NEW_RELEASE}/[a-z-]+\\.webp$`));
    const pictures = files.map((file) => readFileSync(path.join(process.cwd(), "public", file)).toString("base64"));
    expect(new Set(pictures).size).toBe(files.length);
  });

  it("names every clip and caption file there is, beside its highlight's picture, each a small MP4 that starts before it is whole", () => {
    for (const { image, video, captions } of WHATS_NEW_HIGHLIGHTS) {
      const beside = (extension: string) => image.replace(/\.webp$/, extension);
      const there = (file: string) => existsSync(path.join(process.cwd(), "public", file));
      expect([video, captions], image).toEqual([".mp4", ".vtt"].map((extension) => (there(beside(extension)) ? beside(extension) : undefined)));
      if (!video) continue;
      const bytes = readFileSync(path.join(process.cwd(), "public", video));
      expect(bytes.length, video).toBeLessThan(1.5 * 1024 * 1024);
      expect(bytes.indexOf("moov"), video).toBeGreaterThan(0);
      expect(bytes.indexOf("moov"), video).toBeLessThan(bytes.indexOf("mdat"));
    }
  });

  it("prints the version without its tag prefix", () => {
    expect(displayVersion("v4.5.0")).toBe("4.5.0");
    expect(displayVersion("4.5.0")).toBe("4.5.0");
    expect(displayVersion(null)).toBeNull();
    expect(displayVersion("v")).toBeNull();
  });
});

describe("the plan section", () => {
  it("has something to offer when either line applies", () => {
    expect(hasPlanCta({ paidFeatures: true, editionSwitch: null })).toBe(true);
    expect(hasPlanCta({ paidFeatures: false, editionSwitch: "openclaw" })).toBe(true);
    expect(hasPlanCta({ paidFeatures: false, editionSwitch: null })).toBe(false);
  });
});

describe("isWhatsNewState: the route's answer off the wire", () => {
  it("accepts a complete answer", () => {
    expect(isWhatsNewState(VALID)).toBe(true);
    expect(isWhatsNewState({ ...VALID, version: null, edition: "dual", cta: { paidFeatures: false, editionSwitch: null } })).toBe(true);
  });

  it.each([
    ["null", null],
    ["a string", "yes"],
    ["no show", { ...VALID, show: undefined }],
    ["a string show", { ...VALID, show: "true" }],
    ["no release", { ...VALID, release: undefined }],
    ["an unknown edition", { ...VALID, edition: "business" }],
    ["no cta", { ...VALID, cta: undefined }],
    ["a null cta", { ...VALID, cta: null }],
    ["an unknown switch target", { ...VALID, cta: { paidFeatures: true, editionSwitch: "dual" } }],
    ["a missing paidFeatures", { ...VALID, cta: { editionSwitch: null } }],
    ["a numeric version", { ...VALID, version: 4 }],
    ["no freeMonthCode field", { ...VALID, freeMonthCode: undefined }],
  ])("refuses %s", (_label, value) => {
    expect(isWhatsNewState(value)).toBe(false);
  });
});

describe("the clips and pictures a box serves", () => {
  it("are kept by the browser for an hour, so a clip plays again while an update has the server down", async () => {
    const group = (await nextConfig.headers!()).find(({ source }) => source === "/whats-new/:path*");
    expect(group?.headers).toEqual([{ key: "Cache-Control", value: "private, max-age=3600" }]);
    for (const { image, video } of WHATS_NEW_HIGHLIGHTS) expect([image, video ?? image].every((src) => src.startsWith("/whats-new/")), image).toBe(true);
  });
});
