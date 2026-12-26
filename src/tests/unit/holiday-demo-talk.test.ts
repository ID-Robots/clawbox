import { afterEach, describe, expect, it, vi } from "vitest";
import { requireHolidayDemo } from "@/app/holiday-demo/enabled";
import { offered } from "@/lib/chat-demo/reply-books";
import { ALL_SCENES } from "@/lib/chat-demo/scenes";
import { readReplySuggestions } from "@/lib/chat-reply-suggestions";
import { BOOKS, DRAFTS, type TalkLanguage } from "@/lib/holiday-demo/books";
import { DEMO_SCENES, LEFT_OUT, askQuery, readAsk } from "@/lib/holiday-demo/protocol";
import { newTalk, reply } from "@/lib/holiday-demo/talk";

afterEach(() => vi.unstubAllEnvs());

describe("the demo page's switch", () => {
  it("is a 404 unless the server was started for it", () => {
    for (const value of ["", "0", "true"]) {
      vi.stubEnv("CLAWBOX_HOLIDAY_DEMO", value);
      expect(() => requireHolidayDemo()).toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
    }
    vi.stubEnv("CLAWBOX_HOLIDAY_DEMO", "1");
    expect(() => requireHolidayDemo()).not.toThrow();
  });

  it("reads its choices back from its own address", () => {
    const ask = { look: "drafting", theme: "light", wall: "calm", scene: "approval", run: "3" } as const;
    expect(readAsk(new URLSearchParams(askQuery(ask)))).toEqual(ask);
    expect(readAsk(new URLSearchParams("look=<b>&theme=x&wall=y"))).toEqual({ look: "classic", theme: "dark", wall: "current", scene: null, run: "0" });
  });

  it("offers every scene of the chat's demo but the two it names", () => {
    const shown = DEMO_SCENES.flatMap((g) => g.scenes.map((s) => s.id));
    expect([...shown, ...LEFT_OUT].sort()).toEqual(ALL_SCENES.map((s) => s.id).sort());
  });
});

describe("the free conversation", () => {
  const to = (text: string, language: TalkLanguage = "en") => reply(newTalk(language), text).id;

  it("has a page behind every reply it offers, and a draft behind every draft", () => {
    for (const book of Object.values(BOOKS)) {
      for (const [id, page] of Object.entries(book)) {
        for (const next of page.next) expect(book[next], `${id} leads to ${next}`).toBeDefined();
        const list = offered(book, page.next);
        expect(readReplySuggestions(list), id).toEqual(list);
        const draft = /EMAIL_DRAFT:(\w+)/.exec(page.reply)?.[1];
        if (draft) expect(DRAFTS.map((d) => d.id)).toContain(draft);
      }
    }
  });

  it("knows what a visitor means, in both languages", () => {
    expect(to("Help me with marketing, please")).toBe("launch.start");
    expect(to("can you build me an app for my shop?")).toBe("app.start");
    expect(to("book a restaurant for tonight")).toBe("table.start");
    expect(to("What's on my calendar today?")).toBe("today.start");
    expect(to("What can you do on this box?")).toBe("hello.can");
    expect(to("Is this box healthy?")).toBe("hello.health");
    expect(to("помогни ми с маркетинга")).toBe("launch.start");
    expect(to("Напиши ми пост за фейсбук")).toBe("launch.start");
    expect(to("искам приложение")).toBe("app.start");
    expect(to("запази маса в ресторант")).toBe("table.start");
    expect(to("какво имам днес")).toBe("today.start");
    expect(to("Здравей")).toBe("hello.can");
    expect(to("Наред ли е тази кутия?")).toBe("hello.health");
  });

  it("answers inside the theme before it looks for another", () => {
    const state = newTalk();
    reply(state, "Help me with marketing");
    expect(reply(state, "write the post for friday").id).toBe("launch.friday");
    expect(reply(state, "make it shorter please").id).toBe("launch.shorter");
    const launch = newTalk("bg");
    reply(launch, "помогни ми с маркетинга");
    expect(reply(launch, "петък").id).toBe("launch.friday");
    const table = newTalk("bg");
    reply(table, "Намери маса за събота");
    expect(reply(table, "20:00").id).toBe("table.late");
    expect(reply(table, "да").id).toBe("table.calendar");
  });

  it("says that it is a demo when it has no answer, in the language it was asked in", () => {
    expect(reply(newTalk(), "Why is the sky blue?").page.reply).toContain("This is a demo");
    expect(reply(newTalk(), "Защо небето е синьо?").page.reply).toContain("Това е демо");
  });

  it("never runs out of ways to go on, but after a thank-you", () => {
    for (const [language, first] of [["en", "Help me with marketing"], ["bg", "Помогни ми с маркетинга"]] as const) {
      for (let pick = 0; pick < 3; pick++) {
        const state = newTalk(language);
        let answer = reply(state, first);
        for (let turn = 0; turn < 40; turn++) {
          expect(answer.page.next.length, `${answer.id}, turn ${turn}`).toBeGreaterThan(0);
          const list = offered(BOOKS[answer.language], answer.page.next);
          const chosen = list[(pick + turn) % list.length];
          answer = reply(state, chosen.send);
          expect(answer.id, chosen.send).not.toBeNull();
          expect(answer.language).toBe(language);
        }
      }
    }
    expect(reply(newTalk(), "Thank you!").page.next).toEqual([]);
  });
});
