import { notFound } from "next/navigation";

/**
 * The desktop mockups (TASK-3837) answer 404 everywhere but on a server
 * started with CLAWBOX_DESKTOP_MOCKUPS=1 (scripts/desktop-mockups/serve.mjs).
 */
export function requireDesktopMockups(): void {
  if (process.env.CLAWBOX_DESKTOP_MOCKUPS !== "1") notFound();
}
