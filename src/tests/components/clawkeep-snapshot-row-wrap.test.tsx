import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/tests/helpers/test-utils";
import ClawKeepApp from "@/components/ClawKeepApp";
import { I18nProvider } from "@/lib/i18n";

/**
 * The restore picker's metadata line on a LABELLED snapshot.
 *
 * A labelled row shows the timestamp under the label, and the timestamp is
 * the whole filename when the parser does not recognise the name (an
 * encrypted `…+00-00-openclaw-backup.tar.gz.enc`, as on the box the sweep ran
 * against). The three spans sat in a flex row with no rule about who gives
 * way, so the filename broke onto two lines and "7.8 MB" / "2d ago" were
 * squeezed into two-line columns beside it (UI sweep, 2026-09-07). jsdom lays
 * nothing out, so the test pins the rule itself: the timestamp truncates, the
 * size and the age never wrap and never shrink.
 */

const BASE_STATUS = {
  paired: true,
  configured: true,
  server: "https://portal.example",
  lastBackupAtMs: Date.now() - 3_600_000,
  openclawInstalled: true,
  daemonInstalled: true,
  archiverReady: true,
  encryptionConfigured: true,
  snapshotCount: 1,
  cloudBytes: 1024,
  schedule: { enabled: false, frequency: "daily", timeOfDay: "03:00", weekday: 0, retentionKeepLast: 0 },
  nextRunAtMs: 0,
};

// The offset form the box actually writes.
const SNAPSHOT = "2026-09-04T10-35-23.004+00-00-openclaw-backup.tar.gz.enc";
// A name with no day in it that can be read: shown whole.
const ODD = "copied-by-hand-from-the-old-box-before-the-big-move-openclaw-backup.tar.gz.enc";
let snapshot = SNAPSHOT;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    const ok = (json: unknown) => ({ ok: true, status: 200, json: async () => json });
    if (url.includes("/setup-api/clawkeep/snapshots")) {
      return ok({
        snapshots: [{ name: snapshot, label: "test", size_bytes: 8_178_892, last_modified_ms: Date.now() - 2 * 86_400_000 }],
      });
    }
    if (url.includes("/setup-api/clawkeep")) return ok(BASE_STATUS);
    return ok({});
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const openCopies = async () => {
  render(<I18nProvider><ClawKeepApp /></I18nProvider>);
  fireEvent.click(await screen.findByRole("button", { name: /Go back to a copy/i }, { timeout: 5000 }));
};

describe("ClawKeep's copies: the line under a named one", () => {
  it("lets the file name give way and keeps the size and the age whole", async () => {
    snapshot = ODD;
    await openCopies();
    const stamp = await screen.findByText(ODD, {}, { timeout: 5000 });
    // The one part of the line that may be long is the one that gives way (clawkeep.css, `.ck-stamp`), and its full text stays reachable.
    expect(stamp.className).toBe("ck-stamp");
    expect(stamp.getAttribute("title")).toBe(ODD);
    const line = stamp.parentElement!;
    expect(line.classList.contains("ck-when")).toBe(true);
    for (const span of [screen.getByText("7.8 MB"), screen.getByText("2d ago")]) {
      expect(span.parentElement).toBe(line);
      expect(span.classList.contains("ck-stamp")).toBe(false);
    }
  });

  it("shows the day of a copy named the way the box names them, not its file name", async () => {
    // `…+00-00-…` was not understood, so the owner read the whole file name.
    snapshot = SNAPSHOT;
    await openCopies();
    await screen.findByText("7.8 MB", {}, { timeout: 5000 });
    expect(screen.queryByText(SNAPSHOT)).toBeNull();
    expect(document.querySelector(".ck-stamp")?.textContent).toMatch(/Sep 4/);
  });
});
