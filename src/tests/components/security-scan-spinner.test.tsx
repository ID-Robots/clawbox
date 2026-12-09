import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fireEvent, render, screen } from "@/tests/helpers/test-utils";
import ChromeShelf from "@/components/ChromeShelf";
import ClawKeepSecurityScan from "@/components/ClawKeepSecurityScan";
import { refreshClawkeepStatus, useClawkeepShieldStatus } from "@/hooks/useClawkeepShieldStatus";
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
      t: (key: string, params?: Record<string, string | number>) =>
        (clawkeepTranslations.en[key] ?? desktopTranslations.en[key] ?? key).replace(/\{(\w+)\}/g, (m: string, k: string) => String(params?.[k] ?? m)),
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

    // The same mounted hook drops it on the next poll.
    running = false;
    const before = fetchMock.mock.calls.length;
    await act(async () => { await refreshClawkeepStatus(); });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(before);
    await waitFor(() => expect(result.current.scanRunning).toBe(false));
    unmount();
  });
});

describe("the ClawKeep Security scan card", () => {
  const idle = { running: false, startedAtMs: null, autoFix: false, repairRunning: false, repairAvailable: true, last: null, lastRepair: null };

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("recovers from a failed first look, and sees a scan started elsewhere, on its idle poll", async () => {
    vi.useFakeTimers();
    let answer: Response | null = null;
    vi.stubGlobal("fetch", vi.fn(async () => answer ?? new Response("down", { status: 502 })));
    render(<ClawKeepSecurityScan />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByTestId("clawkeep-security-scan-now")).toBeDisabled();
    answer = new Response(JSON.stringify(idle), { status: 200 });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(screen.getByTestId("clawkeep-security-scan-now")).toBeEnabled();
    answer = new Response(JSON.stringify({ ...idle, running: true, startedAtMs: 1 }), { status: 200 });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(screen.getByTestId("clawkeep-security-scan-now")).toHaveTextContent(clawkeepTranslations.en["clawkeep.securityScan.scanning"]);
  });

  it("says the firewall could not be checked when ufw or nftables could not be read, never that none is active", async () => {
    const last = (firewall: Record<string, { installed: boolean; active: boolean | null }>) => ({
      startedAtMs: 1, finishedAtMs: Date.now(), trigger: "owner",
      facts: { updates: { checked: true, total: 0, security: 0, packages: [] }, portsChecked: false, ports: [], firewall },
      autoFix: { status: "off", fixes: [], skipped: [], failures: [] },
      gateway: { available: false, stuck: false, logs: [] },
      cleanup: { freedBytes: 0, fileCount: 0 },
      review: null,
    });
    const show = (firewall: Record<string, { installed: boolean; active: boolean | null }>) => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ...idle, last: last(firewall) }), { status: 200 })));
      return render(<ClawKeepSecurityScan />);
    };
    const UNKNOWN = clawkeepTranslations.en["clawkeep.securityScan.firewallUnknown"];
    const OFF = clawkeepTranslations.en["clawkeep.securityScan.firewallOff"];
    const unreadableUfw = show({ ufw: { installed: true, active: null }, nftables: { installed: false, active: false }, iptables: { installed: true, active: null } });
    expect(await screen.findByText(UNKNOWN)).toBeInTheDocument();
    expect(screen.queryByText(OFF)).not.toBeInTheDocument();
    unreadableUfw.unmount();
    // iptables' null means inactive: that alone is "no active firewall".
    const inactive = show({ ufw: { installed: false, active: false }, nftables: { installed: true, active: false }, iptables: { installed: true, active: null } });
    expect(await screen.findByText(OFF)).toBeInTheDocument();
    expect(screen.queryByText(UNKNOWN)).not.toBeInTheDocument();
    inactive.unmount();
    // One probe that confirms it wins over one that could not be read.
    show({ ufw: { installed: true, active: null }, nftables: { installed: true, active: true }, iptables: { installed: false, active: false } });
    expect(await screen.findByText(clawkeepTranslations.en["clawkeep.securityScan.firewallOn"])).toBeInTheDocument();
  });

  it("asks before any finding goes to an AI, and names the AI that reads them once it is on", async () => {
    const en = clawkeepTranslations.en;
    const last = {
      startedAtMs: 1, finishedAtMs: Date.now(), trigger: "timer",
      facts: { updates: { checked: true, total: 2, security: 1, packages: [] }, portsChecked: false, ports: [], firewall: { ufw: { installed: false, active: false }, nftables: { installed: false, active: false }, iptables: { installed: false, active: false } } },
      autoFix: { status: "off", fixes: [], skipped: [], failures: [] },
      gateway: { available: false, stuck: false, logs: [] },
      cleanup: { freedBytes: 0, fileCount: 0 },
      review: null,
      reviewUnavailable: "off",
    };
    let answer: Record<string, unknown> = { ...idle, aiReview: false, aiReviewer: null, last };
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        answer = { ...answer, aiReview: true, aiReviewer: "anthropic" };
        return new Response(JSON.stringify({ aiReview: true }), { status: 200 });
      }
      return new Response(JSON.stringify(answer), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ClawKeepSecurityScan />);
    const box = await screen.findByTestId("clawkeep-security-ai-review");
    // Off by default: the findings are shown, and "off" is no "unavailable".
    expect(box).not.toBeChecked();
    expect(screen.getByText(en["clawkeep.securityScan.aiReview"])).toBeInTheDocument();
    expect(screen.getByTestId("clawkeep-security-ai-review-hint")).toHaveTextContent(en["clawkeep.securityScan.aiReviewOff"]);
    expect(screen.getByTestId("clawkeep-security-scan-result")).toBeInTheDocument();
    expect(screen.queryByTestId("clawkeep-security-scan-review-unavailable")).not.toBeInTheDocument();
    fireEvent.click(box);
    await waitFor(() => expect(screen.getByTestId("clawkeep-security-ai-review")).toBeChecked());
    expect(fetchMock).toHaveBeenCalledWith("/setup-api/clawkeep/security-scan", expect.objectContaining({ method: "PUT", body: JSON.stringify({ aiReview: true }) }));
    await waitFor(() => expect(screen.getByTestId("clawkeep-security-ai-review-hint")).toHaveTextContent(en["clawkeep.securityScan.aiAnthropic"]));
    expect(screen.getByTestId("clawkeep-security-ai-review-hint")).toHaveTextContent("Sent: pending update names");
  });

  it("says a repair waited for a restart already under way, not that OpenClaw was fine", async () => {
    const lastRepair = { atMs: Date.now(), trigger: "owner", healthyBefore: false, healthyAfter: false, steps: [], note: "restart_in_flight" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ...idle, lastRepair }), { status: 200 })));
    render(<ClawKeepSecurityScan />);
    expect(await screen.findByText(clawkeepTranslations.en["clawkeep.securityScan.repairDeferred"])).toBeInTheDocument();
    expect(screen.queryByText(clawkeepTranslations.en["clawkeep.securityScan.repairNotNeeded"])).not.toBeInTheDocument();
  });
});
