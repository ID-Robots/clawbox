import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { TRIAL_COOKIE, TRIAL_JOURNEY_COOKIE } from "@/lib/trial-client";

/**
 * TASK-3117: a trial VM's owner, signed in by the one-time link, is asked for a
 * password of their own on the first desktop. The answer from /setup-api/trial
 * can come before the desktop is drawn — and ToastHost mounts with the desktop,
 * so a toast dispatched earlier was lost, and the prompt spent for the session.
 * Proved on a real clone: no prompt. The prompt now waits for the desktop.
 */

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));
vi.mock("@/components/FilesApp", () => ({ default: () => <div data-testid="files-app-stub" /> }));
vi.mock("@/components/SettingsApp", () => ({ default: () => <div data-testid="settings-app-stub" /> }));
vi.mock("@/components/ChatPopup", () => ({ default: () => null, CHAT_PANEL_GAP: 12 }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

function answer(body: unknown) {
  return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
}

let releaseSetupStatus: () => void = () => {};
let trialAnswered: Promise<void> = Promise.resolve();
let journeyPosts = 0;
let trialAsks = 0;

function installFetch() {
  const setupStatusGate = new Promise<void>((resolve) => { releaseSetupStatus = resolve; });
  let markTrialAnswered: () => void = () => {};
  trialAnswered = new Promise<void>((resolve) => { markTrialAnswered = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/setup-api/setup/status")) {
      await setupStatusGate;
      return answer({ setup_complete: true });
    }
    if (url.includes("/setup-api/trial/journey")) {
      if ((init?.method ?? "GET").toUpperCase() === "POST") journeyPosts += 1;
      return answer({ ok: true });
    }
    if (url.includes("/setup-api/trial")) {
      trialAsks += 1;
      markTrialAnswered();
      return answer({ trial: { claimedAt: "2026-12-05T00:00:00.000Z" }, passwordPending: true });
    }
    if (url.includes("/setup-api/users/me")) return answer({ username: "clawbox", isOwner: true, multiUser: false });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return answer({});
  }));
}

function setCookie(name: string, maxAge: number) {
  document.cookie = `${name}=1; Max-Age=${maxAge}; Path=/`;
}

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  window.localStorage.clear();
  window.sessionStorage.clear();
  journeyPosts = 0;
  trialAsks = 0;
  setCookie(TRIAL_COOKIE, 600);
  setCookie(TRIAL_JOURNEY_COOKIE, 600);
  installFetch();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }));
});

afterEach(() => {
  setCookie(TRIAL_COOKIE, 0);
  setCookie(TRIAL_JOURNEY_COOKIE, 0);
  vi.unstubAllGlobals();
});

describe("a trial owner's first desktop", () => {
  it("shows the set-password prompt even when the trial answer comes before the desktop is drawn", async () => {
    render(<ChromeDesktop />);
    // The desktop is not drawn yet: setup status is still on its way.
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.queryByTestId("toast-host")).toBeNull();

    await act(async () => { releaseSetupStatus(); });
    await trialAnswered;
    const host = await screen.findByTestId("toast-host");
    await waitFor(() => expect(host).toHaveTextContent(/Set a password for your ClawBox|settings\.security\.trialPasswordPrompt/));
    // The portal hears "desktop" once, from the drawn desktop.
    await waitFor(() => expect(journeyPosts).toBe(1));
  });

  it("asks nothing in a browser the trial link never signed in", async () => {
    setCookie(TRIAL_COOKIE, 0);
    setCookie(TRIAL_JOURNEY_COOKIE, 0);
    render(<ChromeDesktop />);
    await act(async () => { releaseSetupStatus(); });
    await screen.findByTestId("desktop-notice-stack");
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(trialAsks).toBe(0);
    expect(journeyPosts).toBe(0);
  });
});
