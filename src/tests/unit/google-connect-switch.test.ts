/** The flag of the Google card in Settings → Connections (TASK-3709). */
import { expect, it } from "vitest";

import { googleConnectEnabled, googleConnectOffered } from "@/lib/google-connect-switch";

it("is off by default, and on only for exactly 1", () => {
  expect(googleConnectEnabled({})).toBe(false);
  for (const value of ["", "0", "true", "yes", "on", "2"]) expect(googleConnectEnabled({ CLAWBOX_GOOGLE_CONNECT_ENABLED: value }), value).toBe(false);
  for (const value of ["1", " 1 "]) expect(googleConnectEnabled({ CLAWBOX_GOOGLE_CONNECT_ENABLED: value }), value).toBe(true);
});

it("offers the card with the flag, or with a whole client", () => {
  expect(googleConnectOffered({})).toBe(false);
  expect(googleConnectOffered({ CLAWBOX_GOOGLE_CLIENT_ID: "test-client" })).toBe(false);
  expect(googleConnectOffered({ CLAWBOX_GOOGLE_CLIENT_ID: "test-client", CLAWBOX_GOOGLE_CLIENT_SECRET: "test-value" })).toBe(true);
  expect(googleConnectOffered({ CLAWBOX_GOOGLE_CONNECT_ENABLED: "1" })).toBe(true);
});
