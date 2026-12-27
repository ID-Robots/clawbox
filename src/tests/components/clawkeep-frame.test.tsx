import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within, fireEvent, act, waitFor } from "@/tests/helpers/test-utils";
import ClawKeepApp from "@/components/ClawKeepApp";
import { RestoreDone } from "@/components/clawkeep/Notices";
import type { RestoreResponse } from "@/components/clawkeep/model";
import { I18nProvider } from "@/lib/i18n";

/**
 * ClawKeep's window: a list of pages, the state of the box on the first, and
 * the copies, the hour, what is saved and the account each on one of their own
 * (TASK-3907; it was one long page of cards). The memory index moved out to the Memory
 * Shard app, and the pointer card that used to say so is gone too: the app
 * has its own icon on the desktop, and a card whose only job was to open a
 * different window was the one thing in ClawKeep that was not about backups.
 */

/** To one of the app's pages, by its row in the list. */
const goTo = async (page: string) => fireEvent.click(await screen.findByTestId(`clawkeep-nav-${page}`, {}, { timeout: 5000 }));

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
// What GET /setup-api/clawkeep/repair answers (repair availability, progress, last report).
let repairStatus: Record<string, unknown> | null = null;
let posts: Array<{ url: string; body: string }> = [];
let snapshots: unknown[] = [];
let refuseBackup: Record<string, unknown> | null = null;
let refuseSchedule = false;
let codes = 0;
/** Answers the polls of a pairing code, in the order they were asked. */
let polls: Array<(answer: Record<string, unknown>) => void> = [];

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    if (init?.method === "POST") posts.push({ url, body: String(init.body) });
    const ok = (json: unknown) => ({ ok: true, status: 200, json: async () => json });
    if (url.endsWith("/setup-api/clawkeep/snapshots")) return ok({ snapshots });
    if (refuseBackup && url.endsWith("/setup-api/clawkeep/backup")) return { ok: false, status: 409, statusText: "Conflict", json: async () => refuseBackup };
    if (refuseSchedule && url.endsWith("/setup-api/clawkeep/schedule")) return { ok: false, status: 500, statusText: "Server error", json: async () => ({}) };
    if (url.endsWith("/pair/start")) return ok({ user_code: `CODE-${++codes}`, verification_url: "https://portal.example/pair", interval: 5, code_length: 8 });
    if (url.endsWith("/pair/poll")) return new Promise((resolve) => { polls.push((answer) => resolve(ok(answer))); });
    if (repairStatus && url.endsWith("/setup-api/clawkeep/repair")) return ok(repairStatus);
    if (url.includes("/setup-api/clawkeep")) return ok({ ...status, schedule: { ...(status.schedule as object) } });
    return ok({});
  }));
}

describe("ClawKeep's frame", () => {
  beforeEach(() => {
    status = { ...BASE_STATUS };
    urls = [];
    repairStatus = null;
    posts = [];
    snapshots = [];
    refuseBackup = null;
    refuseSchedule = false;
    codes = 0;
    polls = [];
    installFetch();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("leads with the app's name, says the box is not paired, and offers one Pair button", async () => {
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    expect(await screen.findByRole("button", { name: "Link my account" }, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "ClawKeep" })).toBeTruthy();
    expect(screen.getByTestId("clawkeep-state").textContent).toBe("Not linked");
    // Nothing to leave or open until the box is paired.
    expect(screen.queryByTestId("clawkeep-nav-account")).toBeNull();
    expect(screen.queryByTestId("clawkeep-nav-copies")).toBeNull();
    expect(screen.queryByRole("button", { name: "Unlink" })).toBeNull();
  }, 15_000);

  it("drops a new code that arrives after Cancel, and asks nothing about it", async () => {
    const box = globalThis.fetch;
    let give: ((answer: unknown) => void) | null = null;
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Link my account" }, { timeout: 5000 }));
    await screen.findByText(/CODE-1/);
    await waitFor(() => expect(polls.length).toBe(1));
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => (String(input).endsWith("/pair/start") ? new Promise((resolve) => { give = resolve; }) : box(input as string, init))));
    fireEvent.click(screen.getByRole("button", { name: "Get a new code" }));
    await waitFor(() => expect(give).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    // The box keeps the code asked for last: no other is asked for while this one is on its way.
    expect(screen.queryByRole("button", { name: "Link my account" })).toBeNull();
    await act(async () => { give!({ ok: true, status: 200, json: async () => ({ user_code: "CODE-2", verification_url: "https://portal.example/pair", interval: 5, code_length: 8 }) }); await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByText(/CODE-2/)).toBeNull();
    expect(polls).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Link my account" })).toBeEnabled();
  }, 15_000);

  it("leaves the copy that is being named alone when an earlier one's new name is through", async () => {
    status = { ...BASE_STATUS, paired: true, configured: true, encryptionConfigured: true, snapshotCount: 2 };
    snapshots = ["A", "B"].map((label, i) => ({ name: `2026-09-0${i + 1}T10-00-00.000+00-00-openclaw-backup.tar.gz.enc`, label, size_bytes: 1_000, last_modified_ms: Date.now() - i * 1_000 }));
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    await goTo("copies");
    const nameIt = async (at: number) => {
      fireEvent.click((await screen.findAllByRole("button", { name: /^More for/ }))[at]);
      fireEvent.click(await screen.findByRole("menuitem", { name: /Rename/i }));
    };
    await waitFor(() => expect(screen.getAllByTestId("clawkeep-copy")).toHaveLength(2));
    await nameIt(0);
    const box = globalThis.fetch;
    let list: ((answer: unknown) => void) | null = null;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => (!init?.method && String(input).endsWith("/clawkeep/snapshots") ? new Promise((resolve) => { list = resolve; }) : box(input as string, init))));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "First" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(list).not.toBeNull());
    // The list is still on its way, and the next copy is being named.
    await nameIt(0);
    const boxes = screen.getAllByRole("textbox");
    fireEvent.change(boxes.at(-1)!, { target: { value: "Second, half typed" } });
    await act(async () => { list!({ ok: true, status: 200, json: async () => ({ snapshots }) }); await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.getByRole("textbox")).toHaveValue("Second, half typed");
  }, 15_000);

  it("brings what is done into view once, not again when it is drawn again after later work", () => {
    const scrolled = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrolled;
    try {
      const result = { archive: "copy.tar.gz", archiveBytes: 1_024, assets: [], restartErrors: [], ok: true } satisfies RestoreResponse;
      render(<I18nProvider><RestoreDone result={result} /></I18nProvider>).unmount();
      expect(scrolled).toHaveBeenCalledTimes(1);
      render(<I18nProvider><RestoreDone result={result} /></I18nProvider>).unmount();
      expect(scrolled).toHaveBeenCalledTimes(1);
      render(<I18nProvider><RestoreDone result={{ ...result }} /></I18nProvider>);
      expect(scrolled).toHaveBeenCalledTimes(2);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it("draws no repair card where there is nothing to repair (Hermes, or no answer yet)", async () => {
    repairStatus = { repairRunning: false, repairAvailable: false, lastRepair: null };
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    expect(await screen.findByRole("button", { name: "Link my account" }, { timeout: 5000 })).toBeTruthy();
    await waitFor(() => expect(urls).toContain("/setup-api/clawkeep/repair"));
    await act(async () => { await Promise.resolve(); });
    // Nothing to repair here (Hermes, or no answer yet): no such page at all.
    expect(screen.queryByTestId("clawkeep-nav-care")).toBeNull();
  });

  it("shows Repair now, its progress and its last report on OpenClaw, and nothing of a scan", async () => {
    repairStatus = {
      repairAvailable: true, repairRunning: true,
      lastRepair: { atMs: Date.now() - 60_000, trigger: "owner", healthyBefore: false, healthyAfter: true, steps: [{ id: "doctor", status: "ok" }] },
    };
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    await goTo("care");
    const card = await screen.findByTestId("clawkeep-repair-card", {}, { timeout: 5000 });
    expect(card.textContent).not.toMatch(/scan/i);
    // In progress: said so, and not pressable twice.
    const button = within(card).getByTestId("clawkeep-repair-now");
    expect(button.textContent).toContain("Repairing…");
    expect(button).toBeDisabled();
    // The last attempt's outcome.
    expect(within(card).getByTestId("clawkeep-repair-report").textContent).toContain("Health before: not answering · after: answering");
    expect(within(card).getByTestId("clawkeep-repair-step-doctor")).toBeTruthy();
  });

  it("starts a repair from Repair now", async () => {
    repairStatus = { repairAvailable: true, repairRunning: false, lastRepair: null };
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    await goTo("care");
    const button = await screen.findByTestId("clawkeep-repair-now", {}, { timeout: 5000 });
    expect(button.textContent).toBe("Repair now");
    fireEvent.click(button);
    await waitFor(() => expect(posts).toContainEqual({ url: "/setup-api/clawkeep/repair", body: JSON.stringify({ action: "repair" }) }));
  });

  it("puts the portal and Unpair on the account's page once paired", async () => {
    status = { ...BASE_STATUS, paired: true, configured: true, lastBackupAtMs: Date.now() - 3_600_000, cloudBytes: 1024, snapshotCount: 2 };
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    expect(await screen.findByRole("button", { name: "Back up now" }, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByTestId("clawkeep-state").textContent).toBe("Linked");
    expect(screen.queryByRole("button", { name: "Unlink" })).toBeNull();
    await goTo("account");
    const portal = screen.getByTestId("clawkeep-portal");
    expect(portal.getAttribute("href")).toBe("https://portal.example/portal/clawkeep");
    expect(portal.getAttribute("target")).toBe("_blank");
    // Leaving is asked first: the press alone sends nothing.
    fireEvent.click(screen.getByRole("button", { name: "Unlink" }));
    const dialog = await screen.findByRole("dialog");
    expect(posts.some((p) => p.url.endsWith("/unpair"))).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Unlink" }));
    await waitFor(() => expect(posts.some((p) => p.url.endsWith("/unpair"))).toBe(true));
  });

  it("keeps unsaved schedule input when a background status poll arrives", async () => {
    vi.useFakeTimers();
    let unmount: (() => void) | undefined;
    try {
      status = { ...BASE_STATUS, paired: true, configured: true, lastBackupAtMs: Date.now(), cloudBytes: 1024, snapshotCount: 2 };
      await act(async () => {
        ({ unmount } = render(<I18nProvider><ClawKeepApp /></I18nProvider>));
      });
      fireEvent.click(screen.getByTestId("clawkeep-nav-when"));
      fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "7" } });
      const pollsBefore = urls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(urls.length).toBeGreaterThan(pollsBefore);
      expect((screen.getByRole("spinbutton") as HTMLInputElement).value).toBe("7");
      expect(screen.getByRole("button", { name: "Save schedule" })).toBeTruthy();
      // Nor does a look at another page.
      fireEvent.click(screen.getByTestId("clawkeep-nav-now"));
      expect(screen.queryByRole("spinbutton")).toBeNull();
      fireEvent.click(screen.getByTestId("clawkeep-nav-when"));
      expect((screen.getByRole("spinbutton") as HTMLInputElement).value).toBe("7");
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

  it("opens the copies from the first page, and holds focus and Escape in the question before a restore", async () => {
    status = { ...BASE_STATUS, paired: true, configured: true, encryptionConfigured: true, snapshotCount: 1 };
    snapshots = [{ name: "2026-09-04T10-35-23.004+00-00-openclaw-backup.tar.gz.enc", size_bytes: 4096, last_modified_ms: Date.now() }];
    const backgroundEscape = vi.fn();
    window.addEventListener("keydown", backgroundEscape);
    try {
      render(<I18nProvider><ClawKeepApp /></I18nProvider>);
      fireEvent.click(await screen.findByRole("button", { name: "Go back to a copy" }, { timeout: 5000 }));
      const trigger = await screen.findByRole("button", { name: "Restore" });
      trigger.focus();
      fireEvent.click(trigger);
      const dialog = screen.getByRole("dialog", { name: /^Restore "/ });
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(trigger.closest("[inert]")).not.toBeNull();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(backgroundEscape).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(trigger);
      expect(trigger.closest("[inert]")).toBeNull();
      expect(posts.some((p) => p.url.endsWith("/restore"))).toBe(false);
    } finally {
      window.removeEventListener("keydown", backgroundEscape);
    }
  });

  it("keeps what went wrong on screen through the next looks, until it is closed", async () => {
    // Every good status answer used to wipe the sentence: a refused backup was on screen for up to ten seconds.
    vi.useFakeTimers();
    let unmount: (() => void) | undefined;
    try {
      status = { ...BASE_STATUS, paired: true, configured: true, encryptionConfigured: true, lastBackupAtMs: Date.now(), snapshotCount: 2 };
      refuseBackup = { error: "x", code: "tier_limit" };
      await act(async () => { ({ unmount } = render(<I18nProvider><ClawKeepApp /></I18nProvider>)); });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Back up now" })); });
      expect(screen.getByTestId("clawkeep-error").textContent).toContain("does not allow that backup");
      const looks = urls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
      expect(urls.length).toBeGreaterThan(looks);
      expect(screen.getByTestId("clawkeep-error").textContent).toContain("does not allow that backup");
      fireEvent.click(screen.getByRole("button", { name: "Close this message" }));
      expect(screen.queryByTestId("clawkeep-error")).toBeNull();
    } finally { unmount?.(); vi.useRealTimers(); }
  });

  it("turns the switch back when the box would not save it", async () => {
    status = { ...BASE_STATUS, paired: true, configured: true, lastBackupAtMs: Date.now(), snapshotCount: 2 };
    refuseSchedule = true;
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    await goTo("when");
    fireEvent.click(screen.getByRole("switch", { name: "Back up by itself" }));
    expect(await screen.findByTestId("clawkeep-error")).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("switch", { name: "Back up by itself" }).getAttribute("aria-checked")).toBe("false"));
  });

  it("is not ended by the late answer to a code that was cancelled", async () => {
    // The poll of the cancelled code is still out when the new code is up; its "error" used to take the new one down.
    status = { ...BASE_STATUS };
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Link my account" }, { timeout: 5000 }));
    expect(await screen.findByText("CODE-1")).toBeTruthy();
    await waitFor(() => expect(polls.length).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Link my account" }));
    expect(await screen.findByText("CODE-2")).toBeTruthy();
    await act(async () => { polls[0]({ status: "error", error: "that code was cancelled" }); await Promise.resolve(); });
    expect(screen.getByText("CODE-2")).toBeTruthy();
    expect(screen.queryByText("that code was cancelled")).toBeNull();
  });

  it("no longer points at Memory Shard, nor probes the memory index", async () => {
    // The status probe shells out to the OpenClaw CLI and can hold a request
    // for up to 90 s on a cache miss. Two windows polling it would be two
    // probes competing with the indexer on an 8 GB box.
    render(<I18nProvider><ClawKeepApp /></I18nProvider>);
    await screen.findByRole("button", { name: "Link my account" }, { timeout: 5000 });
    expect(screen.queryByText(/Memory Shard/)).toBeNull();
    expect(screen.queryByTestId("clawkeep-memory-shard-card")).toBeNull();
    expect(urls.some((u) => u.includes("/setup-api/clawkeep/memory"))).toBe(false);
  });
});
