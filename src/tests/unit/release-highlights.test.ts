/**
 * TASK-1205: the Highlights of a release, read out of its notes for the
 * /updating screen's "What's new" panel.
 *
 * What is pinned here:
 *  - the real 4.6.0, 4.5.1, 4.5.0, 4.4.2, 4.4.0, 4.3.0, 4.2.0, 4.1.0 and 4.0.0 notes in
 *    this checkout (which are also the GitHub release bodies) give their Highlights,
 *    joined across wrapped lines and without a single Markdown mark, and the
 *    4.6.0 ones are word for word the desktop card's English copy;
 *  - the 3.9 shape (`**Title** — body`) splits the same way;
 *  - notes with no Highlights section — the older "What's Changed" PR lists —
 *    give NOTHING, so the panel shows its fallback rather than PR titles;
 *  - HTML is removed until none is left, so no removal splices a new tag;
 *  - the output is capped, and whatever the input, the parser never throws.
 */
import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import {
  capText,
  checkReleaseMedia,
  MAX_BODY_CHARS,
  MAX_HIGHLIGHTS,
  MAX_TITLE_CHARS,
  parseReleaseHighlights,
  plainInline,
  splitHighlight,
  stripTags,
} from "@/lib/release-highlights";
import { whatsNewEn } from "@/lib/edition-translations/en-whats-new";
import { WHATS_NEW_HIGHLIGHTS } from "@/lib/whats-new";

const notes = (version: string) =>
  fs.readFileSync(path.join(process.cwd(), `RELEASE-NOTES-${version}.md`), "utf-8");

describe("parseReleaseHighlights on the releases this repo shipped", () => {
  it("reads 4.5.1's own highlight first, then the 4.5.0 ones for a box coming from 4.4.x (TASK-3817)", () => {
    const highlights = parseReleaseHighlights(notes("4.5.1"));
    // A box on old code announces the first three titles of the target's notes.
    expect(highlights.map((h) => h.title)).toEqual([
      "A clean checkout after every update",
      "ClawBox on your phone",
      "One Claude sign-in for the whole box",
      "Make me an app",
    ]);
    expect(parseReleaseHighlights(notes("4.5.1"), 100)).toEqual(highlights);
    // The 4.5.0 ones word for word, clips included.
    expect(highlights.slice(1)).toEqual(parseReleaseHighlights(notes("4.5.0")));
    // The fix release's own: no picture or clip to show, so the panel lists it as text.
    expect(highlights[0].media).toBeNull();
    for (const h of highlights) {
      expect(h.body).not.toBe("");
      expect(`${h.title} ${h.body}`).not.toMatch(/\*\*|__|`|\[|\]\(|<|\s{2}|…/);
      expect(h.title.length).toBeLessThan(MAX_TITLE_CHARS);
      expect(h.body.length).toBeLessThan(MAX_BODY_CHARS);
    }
  });

  it("reads the seven 4.6.0 highlights, title and body, in order, word for word the card's English copy", () => {
    const highlights = parseReleaseHighlights(notes("4.6.0"));
    // Seven, and nothing past the panel's cap was cut to get there.
    expect(highlights).toHaveLength(7);
    expect(parseReleaseHighlights(notes("4.6.0"), 100)).toEqual(highlights);
    expect(highlights.map((h) => ({ title: h.title, body: h.body }))).toEqual(
      WHATS_NEW_HIGHLIGHTS.map((item) => ({ title: whatsNewEn[item.title], body: whatsNewEn[item.body] })),
    );
    // The one-way OpenClaw and Hermes Agent moves are the notes' "Before you
    // update", not highlights.
    expect(notes("4.6.0")).toMatch(/^## Before you update$/m);
    for (const h of highlights) {
      expect(`${h.title} ${h.body}`).not.toMatch(/\*\*|__|`|\[|\]\(|<|\s{2}|…|2026\.12\.22|v1\.1\.2/);
      expect(h.title.length).toBeLessThan(MAX_TITLE_CHARS);
      expect(h.body.length).toBeLessThan(MAX_BODY_CHARS);
    }
  });

  it("reads the three 4.5.0 highlights, in order", () => {
    const highlights = parseReleaseHighlights(notes("4.5.0"));
    expect(highlights.map((h) => h.title)).toEqual([
      "ClawBox on your phone",
      "One Claude sign-in for the whole box",
      "Make me an app",
    ]);
    // Three, and nothing past the panel's cap was cut to get there.
    expect(parseReleaseHighlights(notes("4.5.0"), 100)).toEqual(highlights);
    // The one-way OpenClaw and Hermes Agent moves are the notes' "Before you
    // update", not highlights.
    expect(notes("4.5.0")).toMatch(/^## Before you update$/m);
    for (const h of highlights) {
      expect(h.body).not.toBe("");
      expect(`${h.title} ${h.body}`).not.toMatch(/\*\*|__|`|\[|\]\(|<|\s{2}|…|2026\.12\.6|v1\.0\.0/);
      expect(h.title.length).toBeLessThan(MAX_TITLE_CHARS);
      expect(h.body.length).toBeLessThan(MAX_BODY_CHARS);
    }
  });

  it("reads the four 4.4.2 highlights the update screen shows while a box installs 4.4.2", () => {
    const highlights = parseReleaseHighlights(notes("4.4.2"));
    expect(highlights.map((h) => h.title)).toEqual([
      "Record the screen",
      "Public links that keep their address",
      "Updates get past a broken plugin",
      "Each chat shows its own coding runs",
    ]);
    // Four, and nothing past the panel's cap was cut to get there.
    expect(parseReleaseHighlights(notes("4.4.2"), 100)).toEqual(highlights);
    for (const h of highlights) {
      expect(h.body).not.toBe("");
      expect(`${h.title} ${h.body}`).not.toMatch(/\*\*|__|`|\[|\]\(|<|\s{2}|…/);
      expect(h.title.length).toBeLessThan(MAX_TITLE_CHARS);
      expect(h.body.length).toBeLessThan(MAX_BODY_CHARS);
    }
  });

  it("reads the five 4.4.0 highlights, title and body, in order", () => {
    const highlights = parseReleaseHighlights(notes("4.4.0"));
    expect(highlights.map((h) => h.title)).toEqual([
      "ClawBox Vault, passwords built in",
      "Organisation mode, for a company's staff",
      "A ClawBox Workstation as your AI engine",
      "A weekly update check, on Telegram too",
      "Word, Excel and PowerPoint files in the chat",
    ]);
    // Five, and nothing past the panel's cap was cut to get there.
    expect(parseReleaseHighlights(notes("4.4.0"), 100)).toEqual(highlights);
    expect(highlights.length).toBeLessThanOrEqual(MAX_HIGHLIGHTS);
    // The changes an update makes on its way to 4.4 are the notes' "Before
    // you update", not highlights.
    expect(notes("4.4.0")).toMatch(/^## Before you update$/m);
    for (const h of highlights) {
      expect(`${h.title} ${h.body}`).not.toMatch(/\*\*|`|\s{2}|2026\.11\.5|deepseek/);
      expect(h.title.length).toBeLessThan(MAX_TITLE_CHARS);
      expect(h.body.length).toBeLessThan(MAX_BODY_CHARS);
    }
  });

  it("reads the eleven 4.3.0 highlights, title and body, in order, the panel's handful first", () => {
    const highlights = parseReleaseHighlights(notes("4.3.0"), 100);
    expect(highlights.map((h) => h.title)).toEqual([
      "Screenshots, built in",
      "One browser for you and your assistant",
      "Share an app with a public link",
      "xAI Grok, and model changes without a restart",
      "Hold to talk",
      "The Coding Agent, on a live chart",
      "Prime Radiant, a living wiki",
      "Coding runs report back in the chat",
      "Updates that ask before they stop your agents",
      "Local AI installs wait in line",
      "Alerts for scheduled jobs",
    ]);
    // A box that reads these notes draws the first seven, the release's
    // headline features; a 4.3 build draws all eleven from its own catalogue.
    expect(parseReleaseHighlights(notes("4.3.0"))).toEqual(highlights.slice(0, MAX_HIGHLIGHTS));
    // Wrapped lines are joined with single spaces, and "Settings → Voice" is
    // text, not Markdown, and survives.
    expect(highlights[4].body).toMatch(/ Settings → Voice can play every reply aloud, /);
    for (const h of highlights) {
      expect(`${h.title} ${h.body}`).not.toMatch(/\*\*|`|\s{2}/);
      expect(h.title.length).toBeLessThan(MAX_TITLE_CHARS);
      expect(h.body.length).toBeLessThan(MAX_BODY_CHARS);
    }
  });

  it("reads the seven 4.2.0 highlights, title and body, in order, all of them within the panel's handful", () => {
    const highlights = parseReleaseHighlights(notes("4.2.0"));
    expect(highlights.map((h) => h.title)).toEqual([
      "Several people, one ClawBox",
      "Monitor mode, with a drop-down terminal",
      "Back up project folders to GitHub",
      "Kiosk mode",
      "Choose OpenClaw or Hermes at setup",
      "ClawKeep backups fixed",
      "Fixes from hardware testing",
    ]);
    // Seven, and nothing past the panel's cap was cut to get there.
    expect(parseReleaseHighlights(notes("4.2.0"), 100)).toEqual(highlights);
    expect(highlights.length).toBeLessThanOrEqual(MAX_HIGHLIGHTS);
    // The arrows of "Settings → Users" are text, not Markdown, and survive.
    expect(highlights[0].body).toMatch(/^The owner adds users in Settings → Users\. /);
    for (const h of highlights) {
      expect(`${h.title} ${h.body}`).not.toMatch(/\*\*|`/);
      expect(h.body.length).toBeLessThan(MAX_BODY_CHARS);
    }
  });

  it("reads the four 4.1.0 highlights, title and body, in order", () => {
    const highlights = parseReleaseHighlights(notes("4.1.0"));
    expect(highlights.map((h) => h.title)).toEqual([
      "More of the phone for the chat",
      "A conversation that cannot reopen says why",
      "Web apps from before 4.0 find their data",
      "Coding Agent pull requests merge when green",
    ]);
    // Wrapped lines are joined into one sentence, with single spaces.
    expect(highlights[0].body).toBe(
      "On a phone the chat opens full screen, its header and the message box's options fold away, "
        + "and the text can be set from 85% to 150%. Both choices are remembered on that phone.",
    );
    expect(highlights[3].body).toMatch(/A pull request labelled hold, or one into main, is never merged\.$/);
  });

  it("matches the desktop card's English copy of the same highlights", async () => {
    // The card's catalogue says it was taken from these notes; the parser must
    // read the notes the same way a person did, and the /updating panel (notes)
    // and its fallback (the card's keys) must say the same thing.
    const { whatsNewEn } = await import("@/lib/edition-translations/en-whats-new");
    const { WHATS_NEW_HIGHLIGHTS } = await import("@/lib/whats-new");
    // Every highlight carries its picture, and its clip where the card has one.
    const at = "https://docs.clawbox.com/whats-new/4.6.0/";
    const media = ["look", "call", "live-words", "roles", "phone", "desktop", "coding-agent"].map((slug, i) => (WHATS_NEW_HIGHLIGHTS[i].video
      ? { src: `${at}${slug}.mp4`, poster: `${at}${slug}.webp`, kind: "video" }
      : { src: `${at}${slug}.webp`, kind: "image" }));
    expect(parseReleaseHighlights(notes("4.6.0"), 100)).toEqual(
      WHATS_NEW_HIGHLIGHTS.map((item, i) => ({ title: whatsNewEn[item.title], body: whatsNewEn[item.body], media: media[i] })),
    );
    // docs.clawbox.com is docs-site/'s static export: each file is in the repo, small.
    for (const url of media.flatMap((m) => [m.src, m.poster ?? m.src])) {
      const file = path.join(process.cwd(), "docs-site", new URL(url).pathname);
      expect(fs.statSync(file).size, url).toBeLessThan(1.5 * 1024 * 1024);
    }
    // The docs page lists the same highlights, over the same pictures and clips.
    const docs = fs.readFileSync(path.join(process.cwd(), "docs-site/whats-new.mdx"), "utf8");
    const section = docs.slice(docs.indexOf("\n## ClawBox 4.6\n"), docs.indexOf("\n## ClawBox 4.5.1\n"));
    for (const [, captions] of section.matchAll(/<track [^>]*src="([^"]+)"/g)) {
      expect(fs.existsSync(path.join(process.cwd(), "docs-site", captions)), captions).toBe(true);
    }
    const shown = section
      .replace(/<video controls playsInline [^>]*poster="([^"]+)" src="([^"]+)"[^>]*>(?:<track [^>]*>)?<\/video>/g, "![]($2) ![]($1)")
      .replaceAll("](/whats-new/", "](https://docs.clawbox.com/whats-new/");
    expect(parseReleaseHighlights(shown, 100)).toEqual(
      parseReleaseHighlights(notes("4.6.0"), 100),
    );
  });

  it("caps the 4.0.0 notes' eight highlights at the panel's handful, and strips the code span", () => {
    const highlights = parseReleaseHighlights(notes("4.0.0"));
    expect(highlights).toHaveLength(MAX_HIGHLIGHTS);
    expect(highlights[0].title).toBe("Coding Agent");
    const hostname = highlights.find((h) => h.title === "A hostname that stays");
    expect(hostname?.body).toContain("<boxHandle>.clawbox.tech");
    for (const h of highlights) {
      expect(`${h.title} ${h.body}`).not.toMatch(/\*\*|`/);
    }
  });
});

describe("parseReleaseHighlights on other shapes", () => {
  it("splits the 3.9 `**Title** — body` bullets", () => {
    const body = [
      "## Highlights",
      "",
      "- **Hermes edition** — a single-harness SKU locked at install time (`openclaw` | `hermes` | `dual`).",
      "- **Local model hardening** — Gemma 4 reasoning-effort handling.",
      "",
      "Full list of changes below.",
      "",
      "## What's Changed",
      "* Harden gateway recovery after updates by @yalexx in https://github.com/ID-Robots/clawbox/pull/263",
    ].join("\n");
    expect(parseReleaseHighlights(body)).toEqual([
      { title: "Hermes edition", body: "a single-harness SKU locked at install time (openclaw | hermes | dual).", media: null },
      { title: "Local model hardening", body: "Gemma 4 reasoning-effort handling.", media: null },
    ]);
  });

  it("gives nothing for notes without a Highlights section — never the PR list", () => {
    const body = "## What's Changed\n* fix(mascot): stop crab teleporting by @yalexx in https://github.com/x/y/pull/268\n";
    expect(parseReleaseHighlights(body)).toEqual([]);
  });

  it("stops at the next heading, skips nested bullets and reads CRLF notes", () => {
    const body = [
      "# ClawBox 9.9.0",
      "### Highlights",
      "- **One.** First",
      "  continues here.",
      "  - a nested detail that is not a highlight",
      "    that wraps too",
      "- A bullet with no bold lead",
      "## Upgrade notes",
      "- **Not a highlight.** Upgrade text.",
    ].join("\r\n");
    expect(parseReleaseHighlights(body)).toEqual([
      { title: "One", body: "First continues here.", media: null },
      { title: "", body: "A bullet with no bold lead", media: null },
    ]);
  });

  it("reduces links, images, HTML, emphasis and entities to their words", () => {
    const body = "## Highlights\n- **[Docs](https://x.y) & more:** Read <b>this</b> ![img](a.png) _now_ &amp; *then* &lt;ok&gt;.";
    expect(parseReleaseHighlights(body)).toEqual([{ title: "Docs & more", body: "Read this img now & then <ok>.", media: null }]);
  });

  it("caps long titles and bodies with an ellipsis", () => {
    const long = "word ".repeat(200).trim();
    const [item] = parseReleaseHighlights(`## Highlights\n- **${long}** ${long}`);
    expect(item.title.length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
    expect(item.body.length).toBeLessThanOrEqual(MAX_BODY_CHARS);
    expect(item.title.endsWith("…")).toBe(true);
    expect(item.body.endsWith("…")).toBe(true);
  });

  it("reads a pathological bullet in bounded time", () => {
    // Unclosed bold markers are the worst case for the inline regexes; the
    // bullet is cut to what a panel could ever show before they run.
    const body = `## Highlights\n- **x ${"** a ".repeat(100_000)}\n`;
    const started = Date.now();
    const [item] = parseReleaseHighlights(body);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(item.title.length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
    expect(item.body.length).toBeLessThanOrEqual(MAX_BODY_CHARS);
  });

  it("honours a smaller cap and never throws on junk", () => {
    const body = "## Highlights\n- **A.** a\n- **B.** b\n- **C.** c";
    expect(parseReleaseHighlights(body, 2).map((h) => h.title)).toEqual(["A", "B"]);
    expect(parseReleaseHighlights(body, -1)).toEqual([]);
    for (const junk of [undefined, null, 42, {}, "", "## Highlights", "## Highlights\n\n- ", "**"]) {
      expect(parseReleaseHighlights(junk)).toEqual([]);
    }
  });
});

describe("the helpers", () => {
  it("capText leaves short text alone and cuts at a word", () => {
    expect(capText("short", 10)).toBe("short");
    expect(capText("alpha beta gamma delta", 12)).toBe("alpha beta…");
    expect(capText("abcdefghijklmnop", 8)).toBe("abcdefg…");
  });

  it("stripTags leaves no tag behind, not even one spliced from the text around a removed one", () => {
    expect(stripTags("Read <b>this</b> now")).toBe("Read this now");
    expect(stripTags("<scr<b>ipt>alert(1)</script>")).toBe("ipt>alert(1)");
    expect(stripTags("<<b>script>alert(1)<</b>/script>")).not.toMatch(/<[a-z/!]/i);
    expect(plainInline("Hi <scr<i>ipt>alert(1)</scr</i>ipt> there")).not.toMatch(/<\/?script/i);
  });

  it("plainInline keeps a lone asterisk or underscore that is not emphasis", () => {
    expect(plainInline("5 * 3 = 15 and snake_case_name")).toBe("5 * 3 = 15 and snake_case_name");
  });

  it("splitHighlight takes a colon lead as well as a full stop", () => {
    expect(splitHighlight("**Faster updates:** less waiting")).toEqual({ title: "Faster updates", body: "less waiting" });
  });
});

/*
 * TASK-3164: a highlight's clip — a line under its bullet made only of
 * Markdown images — taken from https://docs.clawbox.com/whats-new/<version>/
 * and from nowhere else.
 */
describe("parseReleaseHighlights — a highlight's clip", () => {
  const BASE = "https://docs.clawbox.com/whats-new/4.4.3";
  const withMedia = (line: string) => `## Highlights\n\n- **Record the screen.** One click records it. It lands in Files.\n  ${line}\n- **Next.** Text.\n`;

  it("takes a video and its poster from the media line, and keeps the line out of the text", () => {
    const [item, next] = parseReleaseHighlights(withMedia(`![Record the screen](${BASE}/record-screen.webm) ![](${BASE}/record-screen.webp)`));
    expect(item).toEqual({
      title: "Record the screen",
      body: "One click records it. It lands in Files.",
      media: { src: `${BASE}/record-screen.webm`, poster: `${BASE}/record-screen.webp`, kind: "video" },
    });
    expect(next.media).toBeNull();
  });

  it("takes an mp4 without a poster, and an animated webp or gif as a picture", () => {
    expect(parseReleaseHighlights(withMedia(`![](${BASE}/a.mp4)`))[0].media).toEqual({ src: `${BASE}/a.mp4`, kind: "video" });
    expect(parseReleaseHighlights(withMedia(`![](${BASE}/a.webp)`))[0].media).toEqual({ src: `${BASE}/a.webp`, kind: "image" });
    expect(parseReleaseHighlights(withMedia(`![](${BASE}/a.gif)`))[0].media).toEqual({ src: `${BASE}/a.gif`, kind: "image" });
    expect(parseReleaseHighlights(withMedia(`![](${BASE}/a.gif) ![](${BASE}/a-still.webp)`))[0].media)
      .toEqual({ src: `${BASE}/a.gif`, poster: `${BASE}/a-still.webp`, kind: "image" });
    // A pre-release's folder is a version too; the media line may follow a blank line.
    const pre = "## Highlights\n\n- **A.** a\n\n  ![](https://docs.clawbox.com/whats-new/4.5.0-beta.1/clip.webm)\n";
    expect(parseReleaseHighlights(pre)[0].media?.src).toBe("https://docs.clawbox.com/whats-new/4.5.0-beta.1/clip.webm");
  });

  it("ignores any address but docs.clawbox.com/whats-new/<version>/<file>", () => {
    for (const url of [
      "https://evil.example/whats-new/4.4.3/a.webm",
      "http://docs.clawbox.com/whats-new/4.4.3/a.webm",
      "https://docs.clawbox.com.evil.example/whats-new/4.4.3/a.webm",
      "https://docs.clawbox.com@evil.example/whats-new/4.4.3/a.webm",
      "https://docs.clawbox.com/whats-new/a.webm",
      "https://docs.clawbox.com/whats-new/latest/a.webm",
      "https://docs.clawbox.com/whats-new/4.4/a.webm",
      "https://docs.clawbox.com/whats-new/4.4.3/../../a.webm",
      "https://docs.clawbox.com/whats-new/4.4.3/sub/a.webm",
      "https://docs.clawbox.com/whats-new/4.4.3/a.webm?x=1",
      "https://docs.clawbox.com/whats-new/4.4.3/a.svg",
      "https://docs.clawbox.com/whats-new/4.4.3/a.png",
      "javascript:alert",
      `${BASE}/${"a".repeat(300)}.webm`,
    ]) {
      const [item] = parseReleaseHighlights(withMedia(`![x](${url})`));
      expect(item.media, url).toBeNull();
      expect(item.body, url).toBe("One click records it. It lands in Files.");
    }
  });

  it("takes a poster only after a video, and only an allowed .webp", () => {
    expect(parseReleaseHighlights(withMedia(`![](${BASE}/a.webp) ![](${BASE}/a.webm)`))[0].media)
      .toEqual({ src: `${BASE}/a.webm`, kind: "video" });
    expect(parseReleaseHighlights(withMedia(`![](${BASE}/a.webm) ![](https://evil.example/whats-new/4.4.3/a.webp)`))[0].media)
      .toEqual({ src: `${BASE}/a.webm`, kind: "video" });
    expect(parseReleaseHighlights(withMedia(`![](${BASE}/a.webm) ![](${BASE}/a.gif)`))[0].media)
      .toEqual({ src: `${BASE}/a.webm`, kind: "video" });
  });

  it("an image inside the text is still its words, never a clip; a nested bullet's line is not the highlight's", () => {
    const inline = parseReleaseHighlights(`## Highlights\n- **A.** See ![the clip](${BASE}/a.webm) here.`)[0];
    expect(inline).toEqual({ title: "A", body: "See the clip here.", media: null });
    const nested = parseReleaseHighlights(`## Highlights\n- **A.** a\n  - nested\n    ![](${BASE}/a.webm)\n`)[0];
    expect(nested.media).toBeNull();
  });

  it("another base is honoured only when the caller names it", () => {
    const test = "http://127.0.0.1:8765/whats-new/";
    const line = `![](${test}4.4.3/a.webm)`;
    expect(parseReleaseHighlights(withMedia(line))[0].media).toBeNull();
    expect(parseReleaseHighlights(withMedia(line), MAX_HIGHLIGHTS, test)[0].media).toEqual({ src: `${test}4.4.3/a.webm`, kind: "video" });
  });

  it("checkReleaseMedia passes a stored clip only as the parser would have made it", () => {
    const media = { src: `${BASE}/a.webm`, poster: `${BASE}/a.webp`, kind: "video" };
    expect(checkReleaseMedia(media)).toEqual(media);
    expect(checkReleaseMedia({ ...media, kind: "image" })).toBeNull();
    expect(checkReleaseMedia({ ...media, src: "https://evil.example/whats-new/4.4.3/a.webm" })).toBeNull();
    expect(checkReleaseMedia({ ...media, poster: "https://evil.example/a.webp" })).toBeNull();
    expect(checkReleaseMedia(media, "http://127.0.0.1:8765/whats-new/")).toBeNull();
    for (const junk of [undefined, null, "x", 1, {}, { src: 1, kind: "video" }]) expect(checkReleaseMedia(junk)).toBeNull();
  });
});
