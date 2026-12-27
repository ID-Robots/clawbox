import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fireEvent, render, screen } from "@/tests/helpers/test-utils";
import ChromeShelf from "@/components/ChromeShelf";
import ClawKeepRepair from "@/components/ClawKeepRepair";
import { refreshClawkeepStatus, useClawkeepShieldStatus } from "@/hooks/useClawkeepShieldStatus";
import { clawkeepTranslations } from "@/lib/clawkeep-translations";

/**
 * The desktop's corner spinner while an OpenClaw repair runs (TASK-3301):
 * drawn in the shelf's tray off the ClawKeep status the shield already polls,
 * gone when the repair is, still for reduced motion. And ClawKeep's "Repair
 * now" card, which keeps asking while a repair runs.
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

const RUNNING = clawkeepTranslations.en["clawkeep.repair.running"];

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

describe("the repair spinner in the shelf", () => {
  it("shows while a repair runs, with its tooltip, and spins only where motion is welcome", () => {
    render(<ChromeShelf {...baseProps} clawkeepStatus={{ protection: null, busy: false, restoring: false, repairRunning: true }} />);
    const spinner = screen.getByTestId("shelf-repair-spinner");
    expect(spinner).toHaveAttribute("title", RUNNING);
    expect(spinner).toHaveAttribute("aria-label", RUNNING);
    expect(spinner).toHaveAttribute("role", "status");
    const ring = spinner.querySelector("span[aria-hidden='true']");
    // `motion-safe:` — a reduced-motion owner sees a still ring.
    expect(ring?.className).toContain("motion-safe:animate-spin");
    expect(ring?.className).not.toMatch(/(^|\s)animate-spin/);
  });

  it("is gone when no repair runs", () => {
    const { rerender } = render(<ChromeShelf {...baseProps} clawkeepStatus={{ protection: null, busy: false, restoring: false, repairRunning: true }} />);
    expect(screen.getByTestId("shelf-repair-spinner")).toBeInTheDocument();
    rerender(<ChromeShelf {...baseProps} clawkeepStatus={{ protection: null, busy: false, restoring: false, repairRunning: false }} />);
    expect(screen.queryByTestId("shelf-repair-spinner")).not.toBeInTheDocument();
    rerender(<ChromeShelf {...baseProps} clawkeepStatus={{ protection: null, busy: false, restoring: false }} />);
    expect(screen.queryByTestId("shelf-repair-spinner")).not.toBeInTheDocument();
  });
});

describe("useClawkeepShieldStatus — repairRunning", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("follows `repairRunning` on the ClawKeep status it already polls", async () => {
    let running = true;
    const fetchMock = vi.fn<(url: string) => Promise<Response>>(async () => new Response(JSON.stringify({ paired: false, repairRunning: running }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { result, unmount } = renderHook(() => useClawkeepShieldStatus());
    await waitFor(() => expect(result.current.repairRunning).toBe(true));
    // Only the one status request: the spinner costs the box nothing extra.
    expect(fetchMock.mock.calls.every(([url]) => url === "/setup-api/clawkeep")).toBe(true);

    // The same mounted hook drops it on the next poll.
    running = false;
    const before = fetchMock.mock.calls.length;
    await act(async () => { await refreshClawkeepStatus(); });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(before);
    await waitFor(() => expect(result.current.repairRunning).toBe(false));
    unmount();
  });
});

describe("the ClawKeep Repair now card", () => {
  const idle = { repairRunning: false, repairAvailable: true, lastRepair: null };

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("recovers from a failed first look, and sees a repair started elsewhere, on its idle poll", async () => {
    vi.useFakeTimers();
    let answer: Response | null = null;
    vi.stubGlobal("fetch", vi.fn(async () => answer ?? new Response("down", { status: 502 })));
    render(<ClawKeepRepair />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    // Nothing known yet: no card.
    expect(screen.queryByTestId("clawkeep-repair-card")).not.toBeInTheDocument();
    answer = new Response(JSON.stringify(idle), { status: 200 });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(screen.getByTestId("clawkeep-repair-now")).toBeEnabled();
    answer = new Response(JSON.stringify({ ...idle, repairRunning: true }), { status: 200 });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(screen.getByTestId("clawkeep-repair-now")).toBeDisabled();
    expect(screen.getByTestId("clawkeep-repair-now")).toHaveTextContent(clawkeepTranslations.en["clawkeep.repair.repairing"]);
    // While one runs it asks again after 3 s, not 30.
    answer = new Response(JSON.stringify(idle), { status: 200 });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByTestId("clawkeep-repair-now")).toBeEnabled();
  });

  it("draws no card where a repair cannot run (a Hermes box)", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ...idle, repairAvailable: false }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<ClawKeepRepair />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId("clawkeep-repair-card")).not.toBeInTheDocument();
  });

  it("starts a repair from the button, and says so when it could not start", async () => {
    let fail = false;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return fail ? new Response("no", { status: 403 }) : new Response(JSON.stringify({ started: true, running: true }), { status: 202 });
      return new Response(JSON.stringify(idle), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ClawKeepRepair />);
    fireEvent.click(await screen.findByTestId("clawkeep-repair-now"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/setup-api/clawkeep/repair", expect.objectContaining({ method: "POST", body: JSON.stringify({ action: "repair" }) })));
    fail = true;
    fireEvent.click(await screen.findByTestId("clawkeep-repair-now"));
    expect(await screen.findByRole("alert")).toHaveTextContent(clawkeepTranslations.en["clawkeep.repair.startFailed"]);
  });

  it("says an update is running when that is why the repair was refused (TASK-3883)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "POST"
      ? new Response(JSON.stringify({ code: "update_in_progress" }), { status: 409 })
      : new Response(JSON.stringify(idle), { status: 200 }))));
    render(<ClawKeepRepair />);
    fireEvent.click(await screen.findByTestId("clawkeep-repair-now"));
    // The mocked `t` answers a key outside ClawKeep's own table as it is.
    expect(await screen.findByRole("alert")).toHaveTextContent("assistant.updateRunning");
  });

  it("keeps an accepted repair on screen when the look after it fails, and asks again in 3 s", async () => {
    vi.useFakeTimers();
    let answer = () => new Response(JSON.stringify(idle), { status: 200 });
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "POST"
      ? new Response(JSON.stringify({ started: true, running: true }), { status: 202 })
      : answer())));
    render(<ClawKeepRepair />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    answer = () => new Response("down", { status: 502 });
    fireEvent.click(screen.getByTestId("clawkeep-repair-now"));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByTestId("clawkeep-repair-now")).toBeDisabled();
    expect(screen.getByTestId("clawkeep-repair-now")).toHaveTextContent(clawkeepTranslations.en["clawkeep.repair.repairing"]);
    answer = () => new Response(JSON.stringify(idle), { status: 200 });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByTestId("clawkeep-repair-now")).toBeEnabled();
  });

  it("ignores an older look that answers after a newer one", async () => {
    vi.useFakeTimers();
    let release: (r: Response) => void = () => {};
    let gets = 0;
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.resolve(new Response(JSON.stringify({ started: true, running: true }), { status: 202 }));
      gets += 1;
      // The idle poll hangs; the look after the press answers first.
      if (gets === 2) return new Promise<Response>((resolve) => { release = resolve; });
      return Promise.resolve(new Response(JSON.stringify({ ...idle, repairRunning: gets > 2 }), { status: 200 }));
    }));
    render(<ClawKeepRepair />);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    fireEvent.click(screen.getByTestId("clawkeep-repair-now"));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByTestId("clawkeep-repair-now")).toBeDisabled();
    await act(async () => { release(new Response(JSON.stringify(idle), { status: 200 })); await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByTestId("clawkeep-repair-now")).toBeDisabled();
  });

  it("says a repair waited for a restart already under way, not that OpenClaw was fine", async () => {
    const lastRepair = { atMs: Date.now(), trigger: "owner", healthyBefore: false, healthyAfter: false, steps: [], note: "restart_in_flight" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ...idle, lastRepair }), { status: 200 })));
    render(<ClawKeepRepair />);
    expect(await screen.findByText(clawkeepTranslations.en["clawkeep.repair.deferred"])).toBeInTheDocument();
    expect(screen.queryByText(clawkeepTranslations.en["clawkeep.repair.notNeeded"])).not.toBeInTheDocument();
  });
});
