import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { translations } from "@/lib/translations";
import { displayVersion, releaseLineOf, WHATS_NEW_RELEASE } from "@/lib/whats-new";

/**
 * TASK-1195: every surface that names the running release names the SAME one,
 * read off the shipped files rather than fixtures that can agree with a stale
 * number for ever.
 *
 * The release build still called itself 4.0.0 on real boxes, and its What's new
 * card was keyed "4.0", so an owner who had closed the 4.0 card would never
 * have been shown 4.1's. 4.2 to 4.6 were made the same way since:
 * an owner who closed the 4.5 card is shown 4.6's. The surfaces are:
 *
 *   package.json ─┬─ readClawboxVersion() → /setup-api/update/versions → System Update, About
 *                 ├─ next.config.ts NEXT_PUBLIC_APP_VERSION → About until that route answers
 *                 └─ /setup-api/whats-new version, and WHATS_NEW_RELEASE → the card
 *
 * A minor bump (`npm version 4.7.0`) without a new card fails here, on purpose:
 * the card would otherwise go on announcing 4.6, or show nothing at all.
 */

// Imports next.config and the updater: longer than vitest's 5 s default on a
// loaded CI runner. See src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REPO_ROOT = path.resolve(__dirname, "../../..");
const PACKAGE_VERSION = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf-8")) as { version: string }).version;
const PREVIOUS_RELEASE = "4.5";

vi.mock("@/lib/edition-source", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/edition-source")>()),
  readEditionSource: vi.fn(() => ({ edition: "openclaw", defaulted: false })),
}));

describe("the release the box ships", () => {
  it("is 4.6.0", () => {
    expect(PACKAGE_VERSION).toBe("4.6.0");
  });

  it("is the release line the What's new card announces", () => {
    const [major, minor] = releaseLineOf(PACKAGE_VERSION) ?? [];
    expect(WHATS_NEW_RELEASE).toBe(`${major}.${minor}`);
    expect(WHATS_NEW_RELEASE).not.toBe(PREVIOUS_RELEASE);
  });
});

describe("About, System Update, the update status API and the card agree", () => {
  let root: string;
  const savedRoot = process.env.CLAWBOX_ROOT;
  const savedAppVersion = process.env.NEXT_PUBLIC_APP_VERSION;

  beforeEach(() => {
    // A box whose checkout is this one: the shipped package.json, and an owner
    // who closed the 4.5 card on the previous build.
    root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-release-identity-"));
    fs.copyFileSync(path.join(REPO_ROOT, "package.json"), path.join(root, "package.json"));
    fs.mkdirSync(path.join(root, "data"));
    fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ whats_new_dismissed: PREVIOUS_RELEASE }));
    process.env.CLAWBOX_ROOT = root;
    vi.resetModules();
  });

  afterEach(() => {
    if (savedRoot === undefined) delete process.env.CLAWBOX_ROOT;
    else process.env.CLAWBOX_ROOT = savedRoot;
    if (savedAppVersion === undefined) delete process.env.NEXT_PUBLIC_APP_VERSION;
    else process.env.NEXT_PUBLIC_APP_VERSION = savedAppVersion;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("all name package.json's version", async () => {
    const { default: nextConfig } = await import("../../../next.config");
    const buildTime = nextConfig.env?.NEXT_PUBLIC_APP_VERSION;
    const { readClawboxVersion } = await import("@/lib/updater");
    const statusCurrent = await readClawboxVersion();
    const { GET } = await import("@/app/setup-api/whats-new/route");
    const card = await (await GET()).json();

    // The update status API's `clawbox.current`: what System Update and About print.
    expect(statusCurrent).toBe(`v${PACKAGE_VERSION}`);
    // About's fallback, the same string, so the row cannot change as the route answers.
    expect(buildTime).toBe(statusCurrent);
    // The card's subtitle.
    expect(card.version).toBe(PACKAGE_VERSION);
    expect(new Set([statusCurrent, buildTime, card.version].map((v) => displayVersion(v)))).toEqual(new Set([PACKAGE_VERSION]));
  });

  it("the card is shown on this release to a box that dismissed the previous one", async () => {
    const { GET } = await import("@/app/setup-api/whats-new/route");
    const card = await (await GET()).json();
    expect(card).toMatchObject({ show: true, release: WHATS_NEW_RELEASE, version: PACKAGE_VERSION });
  });

  it("About's fallback agrees when package.json cannot be read at run time", async () => {
    const { default: nextConfig } = await import("../../../next.config");
    process.env.NEXT_PUBLIC_APP_VERSION = nextConfig.env?.NEXT_PUBLIC_APP_VERSION;
    fs.rmSync(path.join(root, "package.json"));
    const { readClawboxVersion } = await import("@/lib/updater");
    const { GET } = await import("@/app/setup-api/whats-new/route");
    const card = await (await GET()).json();

    expect(await readClawboxVersion()).toBe(`v${PACKAGE_VERSION}`);
    expect(displayVersion(card.version)).toBe(PACKAGE_VERSION);
    expect(card.show).toBe(true);
  });
});

describe("every catalogue names the release the card announces", () => {
  // The card's own chrome. A highlight may name an older release — that is
  // history, not the card's identity — so only these four are held to it.
  const CHROME = ["whatsNew.title", "whatsNew.highlightsLabel", "whatsNew.readMore", "whatsNew.dismiss"];
  const previous = new RegExp(`(^|[^\\d.])${PREVIOUS_RELEASE.replace(".", "\\.")}(?![\\d])`);

  it.each(Object.keys(translations))("%s", (locale) => {
    const table = translations[locale as keyof typeof translations];
    for (const key of CHROME) {
      expect(table[key], `${locale} ${key}`).toContain(WHATS_NEW_RELEASE);
      expect(table[key], `${locale} ${key} still names ${PREVIOUS_RELEASE}`).not.toMatch(previous);
    }
  });
});

describe("the release-facing documents follow the release", () => {
  const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf-8");

  it("has release notes for this version, headed with it", () => {
    expect(read(`RELEASE-NOTES-${PACKAGE_VERSION}.md`).split("\n")[0]).toBe(`# ClawBox ${PACKAGE_VERSION}`);
  });

  it("the README points at this version's release notes", () => {
    expect(read("README.md")).toContain(`](RELEASE-NOTES-${PACKAGE_VERSION}.md)`);
  });

  it("the docs page the card links to leads with this release", () => {
    // A patch release (4.4.1) leads with a section of its own, above its line's (4.4).
    const releases = [...read("docs-site/whats-new.mdx").matchAll(/^## (ClawBox .+)$/gm)].map((m) => m[1]);
    const isPatch = PACKAGE_VERSION !== `${WHATS_NEW_RELEASE}.0`;
    expect(releases[0]).toBe(isPatch ? `ClawBox ${PACKAGE_VERSION}` : `ClawBox ${WHATS_NEW_RELEASE}`);
    expect(releases).toContain(`ClawBox ${WHATS_NEW_RELEASE}`);
  });

  it("the previous release's notes still describe the previous release", () => {
    // 4.5.1, 4.5.0, 4.4.2 and 4.4.0 as they shipped.
    const notes451 = read("RELEASE-NOTES-4.5.1.md");
    expect(notes451.split("\n")[0]).toBe("# ClawBox 4.5.1");
    expect(notes451).toContain("Previous release: v4.5.0, 16 December 2026.");
    expect(notes451).not.toMatch(/4\.6\.0|2026\.12\.22|v1\.1\.2/);
    const notes450 = read("RELEASE-NOTES-4.5.0.md");
    expect(notes450.split("\n")[0]).toBe("# ClawBox 4.5.0");
    expect(notes450).toContain("Previous release: v4.4.2, 5 December 2026. 281 commits.");
    expect(notes450).toContain("- **ClawBox on your phone.** On a phone, apps open full screen.");
    expect(notes450).not.toMatch(/4\.5\.1|A clean checkout after every update/);
    const notes442 = read("RELEASE-NOTES-4.4.2.md");
    expect(notes442.split("\n")[0]).toBe("# ClawBox 4.4.2");
    expect(notes442).toContain("Previous release: v4.4.1, 3 December 2026. 15 commits.");
    expect(notes442).toContain("- **Record the screen.** The Screenshot app has a Record button");
    expect(notes442).not.toMatch(/2026\.12\.6|v1\.0\.0|One Claude sign-in|Make me an app/);
    const notes440 = read("RELEASE-NOTES-4.4.0.md");
    expect(notes440.split("\n")[0]).toBe("# ClawBox 4.4.0");
    expect(notes440).toContain("Previous release: v4.3.0, 6 November 2026.");
    expect(notes440).toContain("- **ClawBox Vault, passwords built in.**");
    expect(notes440).toContain("- A dismissal of the 4.3 card is kept but no longer hides anything");
  });

  it("the releases before it are left as they shipped too", () => {
    const notes = read("RELEASE-NOTES-4.3.0.md");
    expect(notes.split("\n")[0]).toBe("# ClawBox 4.3.0");
    expect(notes).toContain("Previous release: v4.2.0, 5 October 2026. 943 commits.");
    expect(notes).toContain("- **Screenshots, built in.** The new Screenshot app captures the whole screen,");
    expect(notes).toContain("- A dismissal of the 4.2 card is kept but no longer hides anything");
    // The pins 4.3.0 shipped with (v4.3.0's install.sh): the later OpenClaw and
    // Hermes moves, and the check-in job that came with 2026.11.5, are 4.4's.
    expect(notes).toContain("- OpenClaw is updated to 2026.10.9 and Hermes Agent to v0.22.5.");
    expect(notes).not.toMatch(/2026\.11\.[35]|v0\.23\.|ClawBox Vault|Organisation mode/);

    const notes42 = read("RELEASE-NOTES-4.2.0.md");
    expect(notes42.split("\n")[0]).toBe("# ClawBox 4.2.0");
    expect(notes42).toContain("Previous release: v4.1.0, 25 September 2026. 78 commits.");
    expect(notes42).toContain("- **Several people, one ClawBox.** The owner adds users in Settings → Users.");
    expect(notes42).toContain("- None. A dismissal of the 4.1 card is kept but no longer hides anything");
    // Seven highlights, as it shipped: the 4.3 copy went into 4.3's own notes.
    expect(notes42).toContain("- **Choose OpenClaw or Hermes at setup.**");
    expect(notes42).not.toMatch(/Screenshot|Agent Browser|public link|Grok/);

    const notes41 = read("RELEASE-NOTES-4.1.0.md");
    expect(notes41.split("\n")[0]).toBe("# ClawBox 4.1.0");
    expect(notes41).toContain("**OpenClaw is pinned to 2026.9.4** (state schema 17).");
    expect(notes41).toContain("After the update the desktop shows **What's new in 4.1**");

    const notes40 = read("RELEASE-NOTES-4.0.0.md");
    expect(notes40.split("\n")[0]).toBe("# ClawBox 4.0.0");
    expect(notes40).toContain("OpenClaw is pinned to 2026.9.3.");
  });

  it("this release's notes name the release they follow", () => {
    // 4.6.0 follows the last release of the previous line, 4.5.1; 4.5.1
    // followed 4.5.0 and 4.5.0 followed 4.4.2; 4.4.2 followed 4.4.1 and 4.4.1 followed
    // 4.4.0, and 4.4.0 followed 4.3.0.
    expect(read(`RELEASE-NOTES-${PACKAGE_VERSION}.md`)).toContain(`Previous release: v${PREVIOUS_RELEASE}.1, 16 December 2026.`);
    expect(read("RELEASE-NOTES-4.5.0.md")).toContain("Previous release: v4.4.2, 5 December 2026.");
    expect(read("RELEASE-NOTES-4.4.2.md")).toContain("Previous release: v4.4.1, 3 December 2026.");
    expect(read("RELEASE-NOTES-4.4.1.md")).toContain("Previous release: v4.4.0, 28 November 2026.");
    expect(read("RELEASE-NOTES-4.4.0.md")).toContain("Previous release: v4.3.0, 6 November 2026.");
  });

  it("the newest release notes and the docs page name an OpenClaw the pin has not fallen behind", () => {
    // config/openclaw-target.txt is what install.sh installs; the notes and the
    // docs page must not announce a NEWER core than the pin (a box would be
    // promised a version it never gets). The pin may run ahead of the newest
    // TAGGED notes on beta. 4.6.0 moved to 2026.12.22; 4.5.0 moved to 2026.12.6 and 4.5.1
    // kept it; 4.4.2's notes and What's New section
    // stay as they shipped (2026.12.2), as 4.4.1's stay on 2026.11.12.
    const pin = read("config/openclaw-target.txt").trim();
    const asNumbers = (v: string) => v.split(".").map(Number);
    const notAhead = (announced: string) => {
      const [a, p] = [asNumbers(announced), asNumbers(pin)];
      for (let i = 0; i < 3; i++) if (a[i] !== p[i]) return a[i] < p[i];
      return true;
    };
    const notes460 = read(`RELEASE-NOTES-${PACKAGE_VERSION}.md`);
    expect(notes460).toContain("OpenClaw is updated to 2026.12.22");
    expect(read("docs-site/whats-new.mdx")).toContain("OpenClaw is updated to 2026.12.22");
    const notes451 = read("RELEASE-NOTES-4.5.1.md");
    expect(notes451).toContain("OpenClaw stays on 2026.12.6");
    expect(notes451).not.toMatch(/OpenClaw is updated to/);
    const notes450 = read("RELEASE-NOTES-4.5.0.md");
    expect(notes450).toContain("OpenClaw is updated to 2026.12.6");
    expect(read("docs-site/whats-new.mdx")).toContain("OpenClaw is updated to 2026.12.6");
    const notes442 = read("RELEASE-NOTES-4.4.2.md");
    expect(notes442.split("\n")[0]).toBe("# ClawBox 4.4.2");
    expect(notes442).toContain("OpenClaw is updated to 2026.12.2");
    expect(read("docs-site/whats-new.mdx")).toContain("OpenClaw is updated to 2026.12.2");
    const notes441 = read("RELEASE-NOTES-4.4.1.md");
    expect(notes441.split("\n")[0]).toBe("# ClawBox 4.4.1");
    expect(notes441).toContain("Previous release: v4.4.0, 28 November 2026.");
    expect(notes441).toContain("OpenClaw is updated to 2026.11.12");
    expect(read("RELEASE-NOTES-4.4.0.md")).toContain("OpenClaw is updated to 2026.11.5");
    expect(read("docs-site/whats-new.mdx")).toContain("OpenClaw is updated to 2026.11.12");
    for (const doc of ["RELEASE-NOTES-4.6.0.md", "RELEASE-NOTES-4.5.0.md", "RELEASE-NOTES-4.4.2.md", "RELEASE-NOTES-4.4.1.md", "docs-site/whats-new.mdx"]) {
      for (const [, announced] of read(doc).matchAll(/OpenClaw is updated to (\d{4}\.\d+\.\d+)/g)) {
        expect(notAhead(announced), `${doc} announces OpenClaw ${announced}, past the pin ${pin}`).toBe(true);
      }
    }
  });

  it("the README still links the previous releases' notes", () => {
    for (const version of ["4.5.1", "4.5.0", "4.4.2", "4.4.1", "4.4.0", "4.3.0"]) {
      expect(read("README.md")).toContain(`](RELEASE-NOTES-${version}.md)`);
    }
  });

  it("the docs page marks the previous release as released", () => {
    // The previous line's last release, marked on the day its tag was made.
    expect(read("docs-site/whats-new.mdx")).toMatch(/^## ClawBox 4\.4\.2\n\n\*\*Released December 5, 2026\*\*$/m);
    expect(read("docs-site/whats-new.mdx")).not.toContain("offered 4.4.2 as `v4.4.2` once it is released");
    expect(read("docs-site/whats-new.mdx")).toMatch(/^## ClawBox 4\.4\n\n\*\*Released November 28, 2026\*\*$/m);
    expect(read("docs-site/whats-new.mdx")).toMatch(/^## ClawBox 4\.3\n\n\*\*Released November 6, 2026\*\*$/m);
    expect(read("docs-site/whats-new.mdx")).not.toContain("4.3.0 is being validated on beta devices");
    // A patch release marks the one it follows released too, on the day its tag was made.
    expect(read("docs-site/whats-new.mdx")).toMatch(/^## ClawBox 4\.4\.1\n\n\*\*Released December 3, 2026\*\*$/m);
    expect(read("docs-site/whats-new.mdx")).toMatch(/^## ClawBox 4\.5\n\n\*\*Released December 16, 2026\*\*$/m);
    expect(read("docs-site/whats-new.mdx")).not.toContain("offered 4.5.0 as `v4.5.0` once it is released");
    expect(read("docs-site/whats-new.mdx")).toMatch(/^## ClawBox 4\.5\.1\n\n\*\*Released December 16, 2026\*\*$/m);
    expect(read("docs-site/whats-new.mdx")).not.toContain("offered 4.5.1 as `v4.5.1` once it is released");
  });
});
