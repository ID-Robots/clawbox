import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within, fireEvent, act, waitFor } from "@/tests/helpers/test-utils";
import ClawKeepApp from "@/components/ClawKeepApp";
import { I18nProvider } from "@/lib/i18n";

/**
 * ClawKeep's window frame — the Coding Agent's: one header row that names the
 * app and says whether the box is paired, with Portal and Unpair beside it
 * once it is, and the cards below. The memory index moved out to the Memory
 * Shard app, and the pointer card that used to say so is gone too: the app
 * has its own icon on the desktop, and a card whose only job was to open a
 * different window was the one thing in ClawKeep that was not about backups.
 */

const BASE_STATUS = {
  paired: false,
  configured: false,
  server: "https://portal.example",
  lastBackupAtMs: 0,
  openclawInstalled: true,
  daemonInstalled: true,
  archiverReady: true,
  schedule: { enabled: false, frequency: "daily", timeOfDay: "03:00", weekday: 0, retentionKeepLast: 0 },
  nextRunAtMs: 0,
};

let status: Record<string, unknown> = { ...BASE_STATUS };
let urls: string[] = [];
// The box's "ClawKeep security scan (experimental)" switch (TASK-3477).
let scanFlag: boolean | undefined;
// What GET /setup-api/clawkeep/security-scan answers (repair availability, progress, last report).
let scanStatus: Record<string, unknown> | null = null;
let posts: Array<{ url: string; body: string }> = [];

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    if (init?.method === "POST") posts.push({ url, body: String(init.body) });
    const ok = (json: unknown) => ({ ok: true, status: 200, json: async () => json });
    if (url.startsWith("/setup-api/preferences")) return ok(scanFlag === undefined ? {} : { ui_clawkeep_security_scan: scanFlag });
    if (url.endsWith("/setup-api/clawkeep/snapshots")) return ok({ snapshots: [] });
    if (scanStatus && url.endsWith("/setup-api/clawkeep/security-scan")) return ok(scanStatus);
    if (url.includes("/setup-api/clawkeep")) return ok({ ...status, schedule: { ...(status.schedule as object) } });
    return ok({});
  }));
}

describe("ClawKeep's frame", () => {
  beforeEach(() => {
    status = { ...BASE_STATUS };
    urls = [];
    scanFlag = undefined;
    scanStatus = null;
    posts = [];
    installFetch();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("leads with the app's name and an unpaired pill, and one Pair button below", async () => {
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    expect(await screen.findByRole("button", { name: "Pair with portal" }, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "ClawKeep" })).toBeTruthy();
    expect(screen.getByTestId("clawkeep-state").textContent).toBe("Not paired");
    // Nothing to leave or open until the box is paired.
    expect(screen.queryByRole("link", { name: /Portal/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Unpair" })).toBeNull();
  });

  it("draws no security scan card while the experiment switch is unset or off (TASK-3477)", async () => {
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    expect(await screen.findByRole("button", { name: "Pair with portal" }, { timeout: 5000 })).toBeTruthy();
    await act(async () => { await Promise.resolve(); });
    expect(urls).toContain("/setup-api/preferences?keys=ui_clawkeep_security_scan");
    expect(screen.queryByTestId("clawkeep-security-scan")).toBeNull();
    // Nothing to repair here (Hermes, or no answer yet): no card at all.
    expect(screen.queryByTestId("clawkeep-repair-card")).toBeNull();
  });

  it("keeps Repair now, its progress and its last report with the switch off, and nothing of the scan", async () => {
    scanStatus = {
      running: false, startedAtMs: null, autoFix: false, aiReview: false, last: null,
      repairAvailable: true, repairRunning: true,
      lastRepair: { atMs: Date.now() - 60_000, trigger: "owner", healthyBefore: false, healthyAfter: true, steps: [{ id: "doctor", status: "ok" }] },
    };
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    const card = await screen.findByTestId("clawkeep-repair-card", {}, { timeout: 5000 });
    expect(screen.queryByTestId("clawkeep-security-scan")).toBeNull();
    expect(screen.queryByTestId("clawkeep-security-scan-now")).toBeNull();
    // In progress: said so, and not pressable twice.
    const button = within(card).getByTestId("clawkeep-repair-now");
    expect(button.textContent).toBe("Repairing…");
    expect(button).toBeDisabled();
    // The last attempt's outcome.
    expect(within(card).getByTestId("clawkeep-repair-report").textContent).toContain("Health before: not answering · after: answering");
    expect(within(card).getByTestId("clawkeep-repair-step-doctor")).toBeTruthy();
  });

  it("starts a repair from Repair now with the switch off", async () => {
    scanStatus = { running: false, startedAtMs: null, autoFix: false, aiReview: false, last: null, repairAvailable: true, repairRunning: false, lastRepair: null };
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    const button = await screen.findByTestId("clawkeep-repair-now", {}, { timeout: 5000 });
    expect(button.textContent).toBe("Repair now");
    fireEvent.click(button);
    await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/clawkeep/security-scan", body: JSON.stringify({ action: "repair" }) }));
    expect(posts.some((p) => p.body.includes('"scan"'))).toBe(false);
  });

  it("draws the security scan card with the switch on, and drops it the moment it is switched off", async () => {
    scanFlag = true;
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    expect(await screen.findByTestId("clawkeep-security-scan", {}, { timeout: 5000 })).toBeTruthy();
    act(() => { window.dispatchEvent(new CustomEvent("clawbox:clawkeep-security-scan-flag", { detail: false })); });
    expect(screen.queryByTestId("clawkeep-security-scan")).toBeNull();
  });

  it("puts Portal and Unpair in the header once paired, not as full-width buttons between the cards", async () => {
    status = { ...BASE_STATUS, paired: true, configured: true, lastBackupAtMs: Date.now() - 3_600_000, cloudBytes: 1024, snapshotCount: 2 };
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    expect(await screen.findByRole("button", { name: "Back up now" }, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByTestId("clawkeep-state").textContent).toBe("Paired");
    const header = screen.getByRole("heading", { level: 1, name: "ClawKeep" }).parentElement!.parentElement!;
    const portal = within(header).getByRole("link", { name: /Portal/ });
    expect(portal.getAttribute("href")).toBe("https://portal.example/portal/clawkeep");
    expect(portal.getAttribute("target")).toBe("_blank");
    expect(within(header).getByRole("button", { name: "Unpair" })).toBeTruthy();
  });

  it("keeps unsaved schedule input when a background status poll arrives", async () => {
    vi.useFakeTimers();
    let unmount: (() => void) | undefined;
    try {
      status = { ...BASE_STATUS, paired: true, configured: true, lastBackupAtMs: Date.now(), cloudBytes: 1024, snapshotCount: 2 };
      await act(async () => {
        ({ unmount } = render(<I18nProvider><ClawKeepApp /></I18nProvider>));
      });
      const input = screen.getByRole("spinbutton");
      fireEvent.change(input, { target: { value: "7" } });
      const pollsBefore = urls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(urls.length).toBeGreaterThan(pollsBefore);
      expect((input as HTMLInputElement).value).toBe("7");
      expect(screen.getByRole("button", { name: "Save schedule" })).toBeTruthy();
    } finally { unmount?.(); vi.useRealTimers(); }
  });

  it("renders the encryption dialog outside the transformed app window", async () => {
    status = { ...BASE_STATUS, paired: true, configured: true, encryptionConfigured: false, lastBackupAtMs: Date.now(), cloudBytes: 1024, snapshotCount: 2 };
    const { container } = render(<div style={{ transform: "translate(10px, 10px)" }}><I18nProvider><ClawKeepApp /></I18nProvider></div>);
    const button = await screen.findByRole("button", { name: /Protect my OpenClaw/i });
    fireEvent.click(button);
    const dialog = screen.getByRole("dialog");
    expect(container.contains(dialog)).toBe(false);
    expect(dialog.parentElement?.parentElement).toBe(document.body);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("contains restore-picker focus and Escape without closing the background chat", async () => {
    status = { ...BASE_STATUS, paired: true, configured: true, encryptionConfigured: true, snapshotCount: 1 };
    const backgroundEscape = vi.fn();
    window.addEventListener("keydown", backgroundEscape);
    try {
      render(<I18nProvider><ClawKeepApp /></I18nProvider>);
      const trigger = await screen.findByRole("button", { name: "Restore from snapshot" });
      trigger.focus();
      fireEvent.click(trigger);
      const dialog = screen.getByRole("dialog", { name: "Restore from cloud snapshot" });
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(trigger.closest("[inert]")).not.toBeNull();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(backgroundEscape).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(trigger);
      expect(trigger.closest("[inert]")).toBeNull();
    } finally {
      window.removeEventListener("keydown", backgroundEscape);
    }
  });

  it("no longer points at Memory Shard, nor probes the memory index", async () => {
    // The status probe shells out to the OpenClaw CLI and can hold a request
    // for up to 90 s on a cache miss. Two windows polling it would be two
    // probes competing with the indexer on an 8 GB box.
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    await screen.findByRole("button", { name: "Pair with portal" }, { timeout: 5000 });
    expect(screen.queryByText(/Memory Shard/)).toBeNull();
    expect(screen.queryByTestId("clawkeep-memory-shard-card")).toBeNull();
    expect(urls.some((u) => u.includes("/setup-api/clawkeep/memory"))).toBe(false);
  });
});
