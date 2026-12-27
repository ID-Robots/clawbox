import { expect, test } from "./helpers/coverage";
import { installClawboxMocks } from "./helpers/clawbox";

test("mobile Settings renders account and password confirmation overlays", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installClawboxMocks(page, {
    initialSetup: {
      setup_complete: true,
      wifi_configured: true,
      update_completed: true,
      password_configured: true,
      ai_model_configured: false,
      telegram_configured: false,
    },
  });

  await page.goto("/app/settings");
  await page.getByTestId("settings-nav-remote").click();
  await page.getByRole("button", { name: "Open ClawBox Portal" }).click();
  await expect(page.getByRole("dialog", { name: "Sign in to use Remote Control" })).toBeVisible();
  await page.getByRole("button", { name: "Maybe later" }).click();

  // The box's password has a page of its own.
  await page.getByTestId("settings-back").click();
  await page.getByTestId("settings-nav-password").click();
  await page.getByPlaceholder("Current password").fill("existing-password");
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("textbox", { name: "New password", exact: true }).fill("new-password-123");
  await page.getByRole("textbox", { name: "Confirm new password", exact: true }).fill("new-password-123");
  const updatePassword = page.getByRole("button", { name: "Update password" });
  await updatePassword.click();

  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("New password");

  // The keyboard stays in the question until it is answered.
  await expect(dialog.getByRole("button", { name: "Reveal password" })).toBeVisible();
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(updatePassword).toBeFocused();
});
