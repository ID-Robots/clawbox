import { describe, expect, it } from "vitest";
import { durationWords } from "@/lib/duration";

describe("durationWords", () => {
  it("says the box's own shorthand in the page's language", () => {
    expect(durationWords("6d 4h", "en")).toBe("6 days, 4 hours");
    expect(durationWords("6d 4h", "bg")).toBe("6 дни и 4 часа");
    expect(durationWords("1h 1m", "en")).toBe("1 hour, 1 minute");
  });
  it("keeps the two biggest parts and never skips one to say a crumb", () => {
    expect(durationWords("6d 4h 12m", "en")).toBe("6 days, 4 hours");
    expect(durationWords("3d 12m", "en")).toBe("3 days");
    expect(durationWords(125, "en")).toBe("2 minutes, 5 seconds");
  });
  it("says nothing passed as nothing, and leaves alone what is no duration", () => {
    expect(durationWords("0m", "en")).toBe("0 minutes");
    expect(durationWords(0, "en")).toBe("0 seconds");
    expect(durationWords("unknown", "bg")).toBe("unknown");
  });
});
