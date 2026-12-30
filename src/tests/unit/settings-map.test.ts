import { describe, expect, it } from "vitest";
import { FINDINGS, NAV, PAGE_ICON, PAGE_IDS, PAGE_NAME, navOf, search, toPage } from "@/components/settings/map";
import type { Locale } from "@/lib/i18n";
import { newWords } from "@/lib/new-words";
import { NOTIFY_ACTION_FOCUS, NOTIFY_ACTION_TARGETS } from "@/lib/notify-action";
import { settingsTranslations } from "@/lib/settings-translations";
import { translations } from "@/lib/translations";

/** The sections of Settings before the redesign (TASK-3907): links to them are in notices, chats and saved pages. */
const OLD_SECTIONS = ["appearance", "account", "monitors", "wifi", "ai", "localAi", "localModels", "harness", "voice", "channels", "telegram", "email", "whatsapp", "discord", "remote", "linkedBoxes", "system", "update", "about", "users"];

const find = (locale: "en" | "bg", query: string) => search(query, FINDINGS.map((finding) => ({
  finding, label: translations[locale][finding.label], text: `${translations[locale][finding.find]} ${translations[locale][PAGE_NAME[finding.page]]}`,
})))[0]?.id;

describe("Settings: where everything is", () => {
  it("opens a page for every section name there ever was, and for nothing else", () => {
    for (const old of OLD_SECTIONS) expect(toPage(old), old).not.toBeNull();
    expect(toPage("users")).toBe("people");
    expect(toPage("account")).toBe("password");
    expect(toPage("localModels")).toBe("localAi");
    for (const other of ["codingAgent", "constructor", "__proto__", "", 7, null, undefined, {}]) expect(toPage(other)).toBeNull();
  });

  it("takes every notice's destination, and the block it asks for to the page the block is on now", () => {
    for (const section of Object.keys(NOTIFY_ACTION_TARGETS.settings)) expect(toPage(section), section).not.toBeNull();
    expect(toPage(NOTIFY_ACTION_FOCUS.jobAlerts.section, "jobAlerts")).toBe("jobs");
    expect(toPage(NOTIFY_ACTION_FOCUS.anthropicAccounts.section, "anthropicAccounts")).toBe("ai");
    expect(toPage("harness")).toBe("harness");
    expect(toPage("ai", "jobAlerts")).toBe("ai");
    // The Google card moved from Channels to Connections (TASK-3709).
    expect(toPage("channels", "set-google")).toBe("connections");
    expect(toPage("channels")).toBe("channels");
    expect(toPage("ai", "set-google")).toBe("ai");
  });

  it("has every page in the list once, or under the row of another, with a name, an icon and a way to find it", () => {
    const rows = NAV.flatMap((group) => group.pages);
    expect(new Set(rows).size).toBe(rows.length);
    for (const page of PAGE_IDS) {
      expect(rows, page).toContain(navOf(page));
      expect(translations.en[PAGE_NAME[page]], page).toBeTruthy();
      expect(PAGE_ICON[page], page).toBeTruthy();
      expect(FINDINGS.some((one) => one.page === page), page).toBe(true);
    }
  });

  it.each([
    ["connect Telegram", "telegram"], ["connect Google", "google"], ["connections", "connections"], ["change the language", "language"], ["which AI am I using", "ai"], ["add a user", "people"], ["turn on remote access", "remote"],
    ["update the box", "update"], ["why is it slow", "health"], ["change my password", "password"], ["use my own ChatGPT account", "aiConnect"], ["restart the box", "restart"],
    // The names of before.
    ["Providers", "ai"], ["Harness", "harness"], ["Network", "wifi"], ["Remote Control", "remote"], ["System Update", "update"], ["Local AI", "localAi"], ["hotspot", "hotspot"], ["factory reset", "reset"], ["users", "people"], ["Agent databases", "databases"], ["Performance mode", "performance"],
  ])("finds “%s”", (query, id) => { expect(find("en", query)).toBe(id); });

  it.each([
    ["свържи телеграм", "telegram"], ["свържи Google", "google"], ["връзки", "connections"], ["смени езика", "language"], ["кой AI ползвам", "ai"], ["добави човек", "people"], ["отдалечен достъп", "remote"], ["обнови кутията", "update"], ["защо е бавна", "health"], ["смени паролата", "password"], ["моят ChatGPT акаунт", "aiConnect"], ["рестартирай", "restart"],
  ])("намира „%s“", (query, id) => { expect(find("bg", query)).toBe(id); });

  it("finds nothing for nothing", () => {
    expect(search("  ", [])).toEqual([]);
    expect(find("en", "zzzz")).toBeUndefined();
  });
});

describe("Settings: its words", () => {
  it("says every new sentence in Bulgarian, with the same gaps to fill", () => {
    const gaps = (text: string) => [...text.matchAll(/\{\w+\}/g)].map(String).sort();
    for (const key of Object.keys(settingsTranslations.en)) {
      const bg = settingsTranslations.bg[key];
      expect(bg, key).toBeTruthy();
      expect(gaps(bg), key).toEqual(gaps(settingsTranslations.en[key]));
      if (!["set.ai"].includes(key)) expect(bg, key).not.toBe(settingsTranslations.en[key]);
    }
  });
  it("says every new sentence in the other eight languages too", () => {
    for (const locale of Object.keys(newWords).filter((l) => l !== "en" && l !== "bg") as Locale[]) {
      for (const key of Object.keys(settingsTranslations.en)) expect(translations[locale][key], `${locale} ${key}`).toBeTruthy();
    }
  });
});
