import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { render, screen } from "@/tests/helpers/test-utils";
import ChromeShelf from "@/components/ChromeShelf";
import { useClawkeepShieldStatus } from "@/hooks/useClawkeepShieldStatus";
import { clawkeepTranslations } from "@/lib/clawkeep-translations";

/**
 * The desktop's corner spinner while ClawKeep's security scan runs
 * (TASK-3301): drawn in the shelf's tray off the ClawKeep status the shield
 * already polls, gone when the scan is, still for reduced motion.
 */

vi.mock("@/lib/i18n", async () => {
  const { clawkeepTranslations } = await import("@/lib/clawkeep-translations");
  const { desktopTranslations } = await import("@/lib/desktop-translations");
  return {
    useT: () => ({
      t: (key: string) => clawkeepTranslations.en[key] ?? desktopTranslations.en[key] ?? key,
    }),
  };
});

const RUNNING = clawkeepTranslations.en["clawkeep.securityScan.running"];

function makeApp(id: string): { id: string; name: string; icon: ReactNode; isOpen: boolean; isActive: boolean; isPinned: boolean } {
  return { id, name: id, icon: <span>{id}</span>, isOpen: false, isActive: false, isPinned: true };
}

const baseProps = {
  apps: [makeApp("settings")],
  onAppClick: vi.fn(),
  onLauncherClick: vi.fn(),
  onTrayClick: vi.fn(),
  onClawKeepShieldClick: vi.fn(),
  clawAiAuthenticated: true,
};

describe("the security scan spinner in the shelf", () => {
  it("shows while a scan runs, with its tooltip, and spins only where motion is welcome", () => {
    render(<ChromeShelf {...baseProps} clawkeepStatus={{ protection: null, busy: false, restoring: false, scanRunning: true }} />);
    const spinner = screen.getByTestId("shelf-security-scan-spinner");
    expect(spinner).toHaveAttribute("title", RUNNING);
    expect(spinner).toHaveAttribute("aria-label", RUNNING);
    expect(spinner).toHaveAttribute("role", "status");
    const ring = spinner.querySelector("span[aria-hidden='true']");
    // `motion-safe:` — a reduced-motion owner sees a still ring.
    expect(ring?.className).toContain("motion-safe:animate-spin");
    expect(ring?.className).not.toMatch(/(^|\s)animate-spin/);
  });

  it("is gone when no scan runs", () => {
    const { rerender } = render(<ChromeShelf {...baseProps} clawkeepStatus={{ protection: null, busy: false, restoring: false, scanRunning: true }} />);
    expect(screen.getByTestId("shelf-security-scan-spinner")).toBeInTheDocument();
    rerender(<ChromeShelf {...baseProps} clawkeepStatus={{ protection: null, busy: false, restoring: false, scanRunning: false }} />);
    expect(screen.queryByTestId("shelf-security-scan-spinner")).not.toBeInTheDocument();
    rerender(<ChromeShelf {...baseProps} clawkeepStatus={{ protection: null, busy: false, restoring: false }} />);
    expect(screen.queryByTestId("shelf-security-scan-spinner")).not.toBeInTheDocument();
  });
});

describe("useClawkeepShieldStatus — scanRunning", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("follows `securityScanRunning` on the ClawKeep status it already polls", async () => {
    let running = true;
    const fetchMock = vi.fn<(url: string) => Promise<Response>>(async () => new Response(JSON.stringify({ paired: false, securityScanRunning: running }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { result, unmount } = renderHook(() => useClawkeepShieldStatus());
    await waitFor(() => expect(result.current.scanRunning).toBe(true));
    // Only the one status request: the spinner costs the box nothing extra.
    expect(fetchMock.mock.calls.every(([url]) => url === "/setup-api/clawkeep")).toBe(true);
    unmount();

    running = false;
    const again = renderHook(() => useClawkeepShieldStatus());
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() => expect(again.result.current.scanRunning).toBe(false));
    again.unmount();
  });
});
