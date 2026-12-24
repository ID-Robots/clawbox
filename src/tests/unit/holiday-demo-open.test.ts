import { describe, expect, it } from "vitest";
import { PAGE_IDS } from "@/components/settings/map";
import { askedToOpen, readAsk } from "@/lib/holiday-demo/protocol";

const asked = (query: string) => askedToOpen(readAsk(new URLSearchParams(query)));

describe("what the demo's address opens", () => {
  it("opens a page of Settings for each of its own names, old ones too", () => {
    for (const page of [...PAGE_IDS, "users", "account"]) expect(asked(`open=${page}`), page).toEqual({ section: page });
  });

  it("opens the app for every app of the desktop, never Settings in its place", () => {
    for (const app of ["settings", "clawbox", "coding", "files", "store", "clawkeep", "terminal", "system_update", "memory-shard", "prime-radiant", "vault", "browser", "vnc", "screenshot", "live-activity", "clawdle", "hermes-skills", "openclaw", "installed-inbox-tidy"]) {
      expect(asked(`open=${app}`), app).toEqual({ app });
    }
  });

  it("keeps `app=`, alone and beside a page", () => {
    expect(asked("app=files")).toEqual({ app: "files" });
    expect(asked("open=wifi&app=files")).toEqual({ section: "wifi", app: "files" });
    expect(asked("")).toEqual({});
  });
});
