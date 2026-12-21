import { afterEach, describe, expect, it, vi } from "vitest";
import { requireDesktopMockups } from "@/app/desktop-mockups/enabled";

afterEach(() => vi.unstubAllEnvs());

describe("the desktop mockups page", () => {
  it("is a 404 unless the server was started for it", () => {
    for (const value of ["", "0", "true"]) {
      vi.stubEnv("CLAWBOX_DESKTOP_MOCKUPS", value);
      expect(() => requireDesktopMockups()).toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
    }
  });

  it("answers with the flag", () => {
    vi.stubEnv("CLAWBOX_DESKTOP_MOCKUPS", "1");
    expect(() => requireDesktopMockups()).not.toThrow();
  });
});
