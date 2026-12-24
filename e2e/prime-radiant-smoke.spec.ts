import crypto from "crypto";
import fs from "fs";
import path from "path";
import type { Page } from "@playwright/test";
import { expect, test } from "./helpers/coverage";
import { installClawboxMocks } from "./helpers/clawbox";
import {
  PRIME_RADIANT_BASE_URL,
  PRIME_RADIANT_E2E_DIR,
  PRIME_RADIANT_E2E_ROOT,
  PRIME_RADIANT_E2E_SECRET,
} from "./helpers/prime-radiant-server";

// Prime Radiant end to end, against a REAL server: the desktop's own routes
// stay mocked as in every other spec, while `/setup-api/prime-radiant/**`
// goes through to the test-mode server playwright.config.ts starts for this
// spec (deterministic model and embedder, every root in a temp directory —
// see helpers/prime-radiant-server.ts). Open the app (which makes the vault),
// drop three synthetic documents, read the pages in Browse, run the nightly
// pass so the contradiction between two of them becomes a review item, settle
// it in Review and find the verified claim on its page. Then: point an import
// at the whole (fake) home folder and see the preview leave out a code
// project, boilerplate, a temporary file and a log before anything is read.

const FIXTURES = path.join(__dirname, "fixtures", "prime-radiant");
const DOCUMENTS = ["warehouse-handbook.md", "inventory-audit.md", "office-guide.md"];
const TITLES = [
  "Acme Widgets Ltd warehouse handbook",
  "Acme Widgets Ltd inventory audit",
  "Acme Widgets Ltd office guide",
];
const WINNER = "The Acme Widgets warehouse stores 950 crates of sprockets.";

/** The secret the test server signs sessions with: the one on its disk, or one we put there first. */
function sessionSecret(): string {
  try {
    const existing = fs.readFileSync(PRIME_RADIANT_E2E_SECRET, "utf-8").trim();
    if (existing.length >= 32) return existing;
  } catch {
    // not written yet
  }
  const secret = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(PRIME_RADIANT_E2E_SECRET), { recursive: true });
  fs.writeFileSync(PRIME_RADIANT_E2E_SECRET, secret, { mode: 0o600 });
  return secret;
}

/** An owner session cookie, minted the way `createSessionCookie` mints one. */
function ownerCookie(): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, gen: 0 })).toString("base64url");
  const sig = crypto.createHmac("sha256", sessionSecret()).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

async function openPrimeRadiant(page: Page) {
  await installClawboxMocks(page, {
    initialSetup: {
      setup_complete: true,
      wifi_configured: true,
      update_completed: true,
      password_configured: true,
      ai_model_configured: true,
      telegram_configured: true,
    },
    chatFacts: { onboardingArmed: false },
  });
  // Registered after the mocks, so it is asked first: Prime Radiant's routes
  // reach the server.
  await page.route("**/setup-api/prime-radiant/**", (route) => route.continue());
  await page.context().addCookies([{ name: "clawbox_session", value: ownerCookie(), url: PRIME_RADIANT_BASE_URL }]);

  await page.goto(`${PRIME_RADIANT_BASE_URL}/`);
  await expect(page.getByTestId("desktop-root")).toBeVisible();
  // Pinned on the shelf beside Memory Shard.
  await page.getByTestId("shelf-app-prime-radiant").click();
  const window = page.getByTestId("chrome-window-prime-radiant");
  await expect(window).toBeVisible();
  const app = window.getByTestId("prime-radiant-app");
  // A fresh box: the app sends POST init and lands on the start page with no pages.
  await expect(app.getByTestId("prime-radiant-app-nav-browse")).toBeVisible({ timeout: 30_000 });
  await expect(app.getByTestId("prime-radiant-empty")).toBeVisible();
  return app;
}

test.describe("Prime Radiant", () => {
  // One server, one vault: two tests of this file at once would wipe each
  // other's vault. CI runs one worker; locally, `--repeat-each` needs
  // `--workers=1` for the same reason.
  test.describe.configure({ mode: "serial" });

  test.beforeEach(() => {
    // Every attempt (a retry included) starts on a box with no vault, so
    // the nightly pass is a first night and judges every claim. The server
    // reads PRIME_RADIANT_DIR per call, so removing it is a fresh box.
    fs.rmSync(PRIME_RADIANT_E2E_DIR, { recursive: true, force: true });
  });

  test("ingest three documents, settle the contradiction, see the verified claim", async ({ page }) => {
    test.setTimeout(180_000);
    const app = await openPrimeRadiant(page);

    // ── ingest: three dropped documents, the stub model writes a page each
    await app.getByTestId("prime-radiant-app-nav-ingest").click();
    await app.getByTestId("prime-radiant-file-input").setInputFiles(DOCUMENTS.map((name) => path.join(FIXTURES, name)));
    const job = app.getByTestId("prime-radiant-ingest-job").first();
    await expect(job).toContainText("Finished", { timeout: 60_000 });
    await expect(job).toContainText("Pages: 3");

    // ── browse: the three pages, and one of them in full
    await app.getByTestId("prime-radiant-app-nav-browse").click();
    const rows = app.getByTestId("prime-radiant-page-row");
    await expect(rows).toHaveCount(3);
    for (const title of TITLES) await expect(rows.filter({ hasText: title })).toHaveCount(1);
    await rows.filter({ hasText: TITLES[0] }).click();
    await expect(app.getByTestId("prime-radiant-claim").filter({ hasText: "1200 crates" })).toBeVisible();
    await expect(app.getByTestId("prime-radiant-sources")).toBeVisible();
    await app.getByTestId("prime-radiant-app-back").click();

    // ── the nightly pass: the hash embedder pairs the two warehouse claims,
    // the stub judge calls 1200 against 950 a contradiction
    await app.getByTestId("prime-radiant-app-nav-settings").click();
    await app.getByTestId("prime-radiant-nightly-run").click();
    await expect(app.getByTestId("prime-radiant-nightly-run-row").first()).toHaveAttribute(
      "data-status",
      /^(merged|held|nothing)$/,
      { timeout: 60_000 },
    );

    // ── review: one contradiction, two candidates; keep the audit's figure
    await app.getByTestId("prime-radiant-app-nav-review").click();
    const item = app.getByTestId("prime-radiant-review-item").filter({ has: page.getByTestId("prime-radiant-review-candidate").filter({ hasText: WINNER }) });
    await expect(item).toHaveCount(1);
    await expect(item).toHaveAttribute("data-kind", "contradiction");
    const candidates = item.getByTestId("prime-radiant-review-candidate");
    await expect(candidates).toHaveCount(2);
    await expect(candidates.filter({ hasText: "1200 crates" })).toHaveCount(1);
    // The disputed fact is shown in words; its id rides on the element.
    const disputed = item.getByTestId("prime-radiant-review-claim");
    const claimId = (await disputed.getAttribute("data-claim-id")) ?? "";
    expect(claimId).toMatch(/^[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9-]+$/);
    await expect(disputed).not.toHaveText(claimId);
    await candidates.filter({ hasText: WINNER }).getByTestId("prime-radiant-review-pick").click();
    await expect(app.locator(`[data-testid="prime-radiant-review-claim"][data-claim-id="${claimId}"]`)).toHaveCount(0);

    // ── browse again: the page carrying the claim is verified, the claim
    // holds the picked text and says who verified it; the losing figure is gone
    await app.getByTestId("prime-radiant-app-nav-browse").click();
    const verifiedRow = rows.filter({ hasText: "Confirmed" });
    await expect(verifiedRow).toHaveCount(1);
    await verifiedRow.click();
    const claim = app.locator(`[data-testid="prime-radiant-claim"][title="${claimId}"]`);
    await expect(claim).toContainText(WINNER);
    await expect(claim).toContainText("Confirmed by");
    await app.getByTestId("prime-radiant-app-back").click();
    for (const title of TITLES) {
      await rows.filter({ hasText: title }).click();
      await expect(app.getByTestId("prime-radiant-claims")).toBeVisible();
      await expect(app.getByTestId("prime-radiant-claim").filter({ hasText: "1200 crates" })).toHaveCount(0);
      await app.getByTestId("prime-radiant-app-back").click();
    }
    await app.getByTestId("prime-radiant-app-nav-home").click();
    // Five: the nightly pass wrote two overview pages beside the three documents.
    await expect(app.getByTestId("prime-radiant-count-verified")).toContainText("1 of 5 pages");
  });

  test("previews the home folder before importing it, leaving out code, boilerplate, temporary files and logs", async ({ page }) => {
    test.setTimeout(120_000);
    // The server's Files root is the folder picker's root: "Your home folder".
    const home = path.join(PRIME_RADIANT_E2E_ROOT, "files");
    const tops = new Set<string>();
    const put = (rel: string, text: string) => {
      const abs = path.join(home, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
      // Owner-only, like the server's session secret beside them.
      fs.writeFileSync(abs, text, { mode: 0o600 });
      tops.add(rel.split("/")[0]);
    };
    put("Documents/supplier-terms.md", "Acme Widgets Ltd pays its suppliers within 30 days of the invoice date.");
    put("Documents/LICENSE.md", "MIT License. Permission is hereby granted, free of charge, to any person.");
    put(
      "Documents/server.txt",
      Array.from({ length: 20 }, (_, i) => `2026-10-14 08:00:${String(i).padStart(2, "0")} INFO request ${i} served in 12ms`).join("\n"),
    );
    put("Projects/storefront/package.json", "{}");
    put("Projects/storefront/README.md", "How the storefront is deployed.");
    put("Downloads/~$draft.docx", "lock");
    try {
      const app = await openPrimeRadiant(page);
      await page.route("**/setup-api/coding-agent/browse**", (route) => route.continue());
      await app.getByTestId("prime-radiant-app-nav-ingest").click();
      await app.getByTestId("prime-radiant-ingest-folders-home").click();

      const preview = app.getByTestId("prime-radiant-ingest-preview");
      await expect(preview).toHaveAttribute("data-state", "ready", { timeout: 30_000 });
      await expect(preview).toHaveAttribute("data-documents", "1");
      await expect(preview).toContainText("Documents to read: 1");
      await preview.getByRole("button", { name: /Left out/ }).click();
      const skips = app.getByTestId("prime-radiant-ingest-preview-skips");
      await expect(skips).toContainText("Programming projects: 1");
      await expect(skips).toContainText("Licences and lists of changes: 1");
      await expect(skips).toContainText("Logs and data files: 1");
      await expect(skips).toContainText("Temporary or partial files: 1");
      await expect(app.getByTestId("prime-radiant-ingest-preview-folders")).toContainText("Documents");

      // Under 500 documents: Start starts without asking.
      await app.getByTestId("prime-radiant-ingest-start").click();
      const job = app.getByTestId("prime-radiant-ingest-job").first();
      await expect(job).toContainText("Finished", { timeout: 60_000 });
      await expect(job).toContainText("Pages: 1");
      await expect(job.getByTestId("prime-radiant-ingest-job-skips")).toContainText("Programming projects: 1");
      await expect(job.getByTestId("prime-radiant-ingest-job-skips")).toContainText("Logs and data files: 1");
    } finally {
      for (const top of tops) fs.rmSync(path.join(home, top), { recursive: true, force: true });
    }
  });

  test("a golden question added in Questions is checked by the nightly pass, and the accuracy shows", async ({ page }) => {
    test.setTimeout(180_000);
    const app = await openPrimeRadiant(page);
    // The mascot wanders the shelf at real timer speed and can sit on the app's
    // header buttons (Refresh among them); it has nothing to do with this test.
    await page.evaluate(() => window.dispatchEvent(new Event("clawbox-hide-mascot")));
    await app.getByTestId("prime-radiant-app-nav-ingest").click();
    await app.getByTestId("prime-radiant-file-input").setInputFiles(DOCUMENTS.map((name) => path.join(FIXTURES, name)));
    await expect(app.getByTestId("prime-radiant-ingest-job").first()).toContainText("Finished", { timeout: 60_000 });

    // ── Questions: nothing checked yet; add the owner's own test question
    await app.getByTestId("prime-radiant-app-nav-questions").click();
    await expect(app.getByTestId("prime-radiant-accuracy")).toContainText("Not measured yet");
    await expect(app.getByTestId("prime-radiant-golden-empty")).toBeVisible();
    await app.getByTestId("prime-radiant-golden-add").click();
    // The form is a dialog over the whole desktop, so it is looked for on the page.
    await page.getByTestId("prime-radiant-golden-question").fill("How many crates of sprockets does the warehouse store?");
    await page.getByTestId("prime-radiant-golden-expected").fill("950 crates");
    await page.getByTestId("prime-radiant-golden-domain").fill("general");
    await page.getByTestId("prime-radiant-golden-save").click();
    const row = app.getByTestId("prime-radiant-golden-row");
    await expect(row).toHaveCount(1);
    await expect(row).toHaveAttribute("data-verdict", "none");

    // ── the nightly pass answers it from the wiki; the stub judge finds the expected figure
    await app.getByTestId("prime-radiant-app-nav-settings").click();
    await app.getByTestId("prime-radiant-nightly-run").click();
    await expect(app.getByTestId("prime-radiant-nightly-run-row").first()).toHaveAttribute("data-status", /^(merged|held|nothing)$/, { timeout: 60_000 });
    await app.getByTestId("prime-radiant-app-nav-home").click();
    await app.getByTestId("prime-radiant-refresh").click();
    await app.getByTestId("prime-radiant-app-nav-questions").click();
    await expect(app.getByTestId("prime-radiant-accuracy-percent")).toContainText("100% right");
    await expect(row).toHaveAttribute("data-verdict", "correct");
    // No domain has an owner yet: no daily questions, and sending is off.
    await expect(app.getByTestId("prime-radiant-daily-none")).toBeVisible();
    await app.getByTestId("prime-radiant-app-nav-home").click();
    await expect(app.getByTestId("prime-radiant-count-accuracy")).toContainText("100% right");
  });
});
