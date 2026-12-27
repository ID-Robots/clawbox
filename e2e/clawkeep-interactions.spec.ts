import type { Page, Route } from "@playwright/test";
import { expect, test } from "./helpers/coverage";
import { installClawboxMocks, openLauncher } from "./helpers/clawbox";

// Interaction-level coverage for ClawKeepApp. The smoke spec
// (clawkeep-smoke.spec.ts) only exercises top-level render branches;
// the modals, confirm dialogs, schedule editor, and passphrase setup
// stay un-rendered at top-level entry. These tests open each of those
// subtrees so the bundle covers their render + handler code paths.

interface ClawKeepStatusOverrides {
  paired?: boolean;
  configured?: boolean;
  encryptionConfigured?: boolean;
  cloudBytes?: number;
  snapshotCount?: number;
  lastBackupAtMs?: number;
  scheduleEnabled?: boolean;
  scheduleFrequency?: "daily" | "weekly";
}

function buildStatus(overrides: ClawKeepStatusOverrides = {}) {
  return {
    paired: overrides.paired ?? false,
    configured: overrides.configured ?? false,
    server: "https://clawbox.com",
    lastBackupAtMs: overrides.lastBackupAtMs ?? 0,
    lastHeartbeatAtMs: 0,
    lastHeartbeatStatus: "idle",
    currentStep: "",
    currentStepAtMs: 0,
    cloudBytes: overrides.cloudBytes ?? 0,
    snapshotCount: overrides.snapshotCount ?? 0,
    uploadBytesTotal: 0,
    uploadBytesDone: 0,
    uploadStartedAtMs: 0,
    openclawInstalled: true,
    daemonInstalled: true,
    schedule: {
      enabled: overrides.scheduleEnabled ?? false,
      frequency: overrides.scheduleFrequency ?? "weekly",
      timeOfDay: "03:00",
      weekday: 0,
    },
    nextRunAtMs: 0,
    encryptionConfigured: overrides.encryptionConfigured ?? false,
  };
}

async function fulfillJson(route: Route, body: unknown, status = 200) {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function setupDesktop(page: Page) {
  await installClawboxMocks(page, {
    initialSetup: {
      setup_complete: true,
      wifi_configured: true,
      update_completed: true,
      password_configured: true,
      ai_model_configured: true,
      telegram_configured: true,
    },
  });
}

async function openClawkeep(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("desktop-root")).toBeVisible();
  await openLauncher(page);
  await page.getByTestId("app-launcher").getByRole("button", { name: "ClawKeep" }).click();
  const clawkeep = page.getByTestId("chrome-window-clawkeep");
  await expect(clawkeep).toBeVisible();
  return clawkeep;
}

test("pair-start renders the challenge card and Cancel returns to pair card", async ({ page }) => {
  await setupDesktop(page);

  await page.route("**/setup-api/clawkeep", (route) =>
    fulfillJson(route, buildStatus({ paired: false })),
  );
  await page.route("**/setup-api/clawkeep/pair/start", (route) =>
    fulfillJson(route, {
      user_code: "ABCD-1234",
      verification_url: "https://clawbox.com/clawkeep/pair",
      interval: 5,
      code_length: 9,
    }),
  );
  await page.route("**/setup-api/clawkeep/pair/poll", (route) =>
    fulfillJson(route, { status: "pending" }),
  );

  // Stub out the new-window popup so the verification-url open call is a
  // no-op — we only need its handler to run, not the page to actually load.
  await page.addInitScript(() => {
    window.open = () => null;
  });

  const clawkeep = await openClawkeep(page);
  await clawkeep.getByRole("button", { name: "Link my account" }).click();

  // Challenge card is mounted — verifies the user_code-copy useEffect
  // and the polling-loop useEffect setup both ran.
  await expect(clawkeep.getByText("ABCD-1234")).toBeVisible({ timeout: 5000 });

  // Cancel button on the challenge card: distinct from the titlebar
  // close, scoped by accessible name to the in-card control.
  await clawkeep.getByRole("button", { name: "Cancel" }).click();

  // Back on the pair card.
  await expect(clawkeep.getByRole("button", { name: "Link my account" })).toBeVisible();
});

test("the copies page lists the snapshots, and Esc closes the restore question", async ({ page }) => {
  await setupDesktop(page);

  await page.route("**/setup-api/clawkeep", (route) =>
    fulfillJson(
      route,
      buildStatus({
        paired: true,
        configured: true,
        encryptionConfigured: true,
        cloudBytes: 16_000_000,
        snapshotCount: 3,
        lastBackupAtMs: Date.now() - 7_200_000,
      }),
    ),
  );

  // Three snapshots gives the list-rendering branch real items to map
  // over (covers parseSnapshotName, the per-row formatting, and the
  // hover/active states even if we only hover passively).
  const now = Date.now();
  await page.route("**/setup-api/clawkeep/snapshots", (route) =>
    fulfillJson(route, {
      snapshots: [
        { name: "openclaw-2026-05-01T12-00-00Z", size_bytes: 5_000_000, last_modified_ms: now - 7_200_000 },
        { name: "openclaw-2026-04-30T12-00-00Z", size_bytes: 4_900_000, last_modified_ms: now - 86_400_000 - 7_200_000 },
        { name: "openclaw-2026-04-29T12-00-00Z", size_bytes: 4_800_000, last_modified_ms: now - 172_800_000 - 7_200_000 },
      ],
    }),
  );

  const clawkeep = await openClawkeep(page);
  await clawkeep.getByRole("button", { name: "Go back to a copy" }).click();

  // The copies are a page of the app: covers the snapshots fetch, the
  // parseSnapshotName helper and the list. Polled by the count: the list
  // arrives from a fetch the page starts on mount.
  const copies = clawkeep.getByTestId("clawkeep-copy");
  await expect(copies).toHaveCount(3);

  // The question traps keyboard navigation, not just the pointer. A global
  // listener models the open chat's Escape handler behind the dialog.
  await page.evaluate(() => {
    (window as Window & { restoreEscapeLeaks?: number }).restoreEscapeLeaks = 0;
    window.addEventListener("keydown", (event) => {
      const state = window as Window & { restoreEscapeLeaks?: number };
      if (event.key === "Escape") state.restoreEscapeLeaks = (state.restoreEscapeLeaks ?? 0) + 1;
    });
  });
  const restore = copies.first().getByRole("button", { name: "Restore", exact: true });
  await restore.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const buttons = dialog.getByRole("button");
  await expect(buttons.first()).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(buttons.last()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(buttons.first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  expect(await page.evaluate(() => (window as Window & { restoreEscapeLeaks?: number }).restoreEscapeLeaks)).toBe(0);
  await expect(restore).toBeFocused();
});

test("unpair flow opens the confirm dialog and Esc dismisses it without unpairing", async ({ page }) => {
  await setupDesktop(page);

  let unpairCalled = 0;
  await page.route("**/setup-api/clawkeep", (route) =>
    fulfillJson(
      route,
      buildStatus({
        paired: true,
        configured: true,
        encryptionConfigured: true,
        snapshotCount: 0,
      }),
    ),
  );
  await page.route("**/setup-api/clawkeep/unpair", (route) => {
    unpairCalled += 1;
    return fulfillJson(route, { ok: true });
  });

  const clawkeep = await openClawkeep(page);
  // Unlinking lives on the Account page. The click is still dispatched
  // straight to the element rather than by position, so a toast or the shelf
  // overlapping the window cannot swallow it.
  await clawkeep.getByRole("navigation").getByRole("button", { name: "Account" }).click();
  const unpairButton = clawkeep.getByRole("button", { name: "Unlink" });
  await expect(unpairButton).toBeVisible();
  await unpairButton.dispatchEvent("click");

  // ConfirmDialog mounts with the unpair copy — exercises the dialog
  // render branch, the global Esc keydown listener registration, and
  // the danger-palette path.
  const dialog = page.getByRole("dialog", { name: "Stop backing up this box?" });
  await expect(dialog).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  expect(unpairCalled).toBe(0);
});

test("paired dashboard renders the schedule card with an off-state subtitle", async ({ page }) => {
  await setupDesktop(page);

  await page.route("**/setup-api/clawkeep", (route) =>
    fulfillJson(
      route,
      buildStatus({
        paired: true,
        configured: true,
        encryptionConfigured: true,
        scheduleEnabled: false,
        snapshotCount: 0,
      }),
    ),
  );

  const clawkeep = await openClawkeep(page);
  // The schedule is a page of its own, and off is said in words.
  await clawkeep.getByRole("navigation").getByRole("button", { name: "When it runs" }).click();
  await expect(clawkeep.getByRole("switch", { name: "Back up by itself" })).toHaveAttribute("aria-checked", "false");
  await expect(clawkeep.getByText("Off. A copy is made only when you press “Back up now”.")).toBeVisible();
});

test("backup click renders the result card on success", async ({ page }) => {
  await setupDesktop(page);

  let backupCalled = 0;
  await page.route("**/setup-api/clawkeep", (route) =>
    fulfillJson(
      route,
      buildStatus({
        paired: true,
        configured: true,
        encryptionConfigured: true,
        // lastBackupAtMs > 0 puts deriveProtection() into "protected"
        // state, which surfaces the "Back up now" button. With it at 0
        // the dashboard renders "Protect my OpenClaw" instead and the
        // click locator times out.
        lastBackupAtMs: Date.now() - 3_600_000,
        snapshotCount: 1,
      }),
    ),
  );
  await page.route("**/setup-api/clawkeep/backup", (route) => {
    backupCalled += 1;
    return fulfillJson(route, {
      ok: true,
      exitCode: 0,
      stdoutTail: "snapshot saved\n",
      stderrTail: "",
    });
  });

  const clawkeep = await openClawkeep(page);
  await clawkeep.getByRole("button", { name: "Back up now" }).click();

  // The result stands on the page once `backupResult` is set. Asserting any
  // of its visible text confirms the success-render branch ran.
  await expect(clawkeep.getByText("The backup is done")).toBeVisible({ timeout: 10_000 });
  expect(backupCalled).toBe(1);
});

test("restoring a copy asks first, and Esc keeps the page", async ({ page }) => {
  await setupDesktop(page);

  await page.route("**/setup-api/clawkeep", (route) =>
    fulfillJson(
      route,
      buildStatus({
        paired: true,
        configured: true,
        encryptionConfigured: true,
        snapshotCount: 2,
      }),
    ),
  );
  const now = Date.now();
  await page.route("**/setup-api/clawkeep/snapshots", (route) =>
    fulfillJson(route, {
      snapshots: [
        { name: "openclaw-2026-05-01T12-00-00Z", size_bytes: 5_000_000, last_modified_ms: now - 7_200_000 },
        { name: "openclaw-2026-04-30T12-00-00Z", size_bytes: 4_900_000, last_modified_ms: now - 86_400_000 },
      ],
    }),
  );

  const clawkeep = await openClawkeep(page);
  await clawkeep.getByRole("button", { name: "Go back to a copy" }).click();
  await clawkeep.getByTestId("clawkeep-copy").first().getByRole("button", { name: "Restore", exact: true }).click();

  const confirm = page.getByTestId("clawkeep-confirm");
  await expect(confirm.getByText(/restore/i).first()).toBeVisible();
  await page.keyboard.press("Escape");
  // Escape closes only the question; the copies are still there.
  await expect(confirm).toHaveCount(0);
  await expect(clawkeep.getByTestId("clawkeep-copy")).toHaveCount(2);
});

test("paired-without-encryption opens the passphrase setup modal on backup", async ({ page }) => {
  await page.setViewportSize({ width: 1271, height: 594 });
  await setupDesktop(page);

  await page.route("**/setup-api/clawkeep", (route) =>
    fulfillJson(
      route,
      buildStatus({
        paired: true,
        configured: true,
        encryptionConfigured: false,
        snapshotCount: 0,
      }),
    ),
  );

  const clawkeep = await openClawkeep(page);
  await clawkeep.getByRole("button", { name: "Protect my OpenClaw" }).click();

  // The dialog is portalled above the desktop, not trapped in its app window.
  const dialog = page.getByRole("dialog", { name: "Choose a backup password" });
  const passwordInputs = dialog.locator('input[type="password"]');
  await expect(passwordInputs.first()).toBeVisible();
  await passwordInputs.nth(0).fill("strong-passphrase-1234");
  await passwordInputs.nth(1).fill("strong-passphrase-1234");
  await dialog.getByRole("checkbox").check();
  await expect(dialog.getByRole("button", { name: "Save the password" })).toBeEnabled();
  // A real pointer click must reach the controls above the desktop taskbar.
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
});
