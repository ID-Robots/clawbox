import { describe, expect, it } from "vitest";
import { DEFAULT_PHONE_DOCK, addToPhoneDock, phoneDockApps, readPhoneDock, removeFromPhoneDock } from "@/lib/phone-dock";

// TASK-4193: the four places of a phone's dock.

const HOME = ["clawbox", "settings", "files", "store", "terminal", "installed-notes"];

describe("readPhoneDock", () => {
  it("answers null for nothing saved or anything that is no dock, so the default four are drawn", () => {
    for (const value of [undefined, null, "files", 4, { 0: "files" }]) expect(readPhoneDock(value)).toBeNull();
  });

  it("always answers four places, each app in one of them", () => {
    expect(readPhoneDock([])).toEqual(["", "", "", ""]);
    expect(readPhoneDock(["files", 7, "files"])).toEqual(["files", "", "", ""]);
    expect(readPhoneDock(["a", "b", "c", "d", "e"])).toEqual(["a", "b", "c", "d"]);
  });
});

describe("the places", () => {
  it("are Chat, Settings, Files and Store at first", () => {
    expect(phoneDockApps(DEFAULT_PHONE_DOCK, HOME)).toEqual(["clawbox", "settings", "files", "store"]);
  });

  it("draw Hermes Skills where that is the store, once", () => {
    const hermes = ["clawbox", "settings", "files", "hermes-skills"];
    expect(phoneDockApps(DEFAULT_PHONE_DOCK, hermes)).toEqual(["clawbox", "settings", "files", "hermes-skills"]);
    expect(phoneDockApps(["hermes-skills", "", "", "store"], hermes)).toEqual(["hermes-skills", null, null, null]);
    expect(removeFromPhoneDock(DEFAULT_PHONE_DOCK, hermes, "hermes-skills")).toEqual(["clawbox", "settings", "files", ""]);
  });

  it("do not draw Hermes Skills again from the Store's place once it is taken out", () => {
    const saved = ["store", "hermes-skills", "files", "settings"];
    const hermes = ["clawbox", "settings", "files", "hermes-skills"];
    expect(removeFromPhoneDock(saved, hermes, "hermes-skills")).toEqual(["", "", "files", "settings"]);
    // Where both are on the home pages the Store is an app of its own and stays.
    expect(removeFromPhoneDock(saved, [...hermes, "store"], "hermes-skills")).toEqual(["store", "", "files", "settings"]);
  });

  it("stay where they are when one is taken out or its app is uninstalled", () => {
    expect(removeFromPhoneDock(DEFAULT_PHONE_DOCK, HOME, "settings")).toEqual(["clawbox", "", "files", "store"]);
    expect(phoneDockApps(["clawbox", "installed-gone", "files", "store"], HOME)).toEqual(["clawbox", null, "files", "store"]);
  });

  it("take a new app in the first empty one, an uninstalled app's too, and refuse a fifth", () => {
    expect(addToPhoneDock(["clawbox", "", "", "store"], HOME, "terminal")).toEqual(["clawbox", "terminal", "", "store"]);
    expect(addToPhoneDock(["clawbox", "installed-gone", "files", "store"], HOME, "installed-notes")).toEqual(["clawbox", "installed-notes", "files", "store"]);
    expect(addToPhoneDock(DEFAULT_PHONE_DOCK, HOME, "terminal")).toBeNull();
    expect(addToPhoneDock(DEFAULT_PHONE_DOCK, HOME, "files")).toEqual([...DEFAULT_PHONE_DOCK]);
  });
});
