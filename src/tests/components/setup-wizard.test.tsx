import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SetupWizard from "@/components/SetupWizard";
import { resetHarnessCache } from "@/lib/client-harness";

const setLocale = vi.hoisted(() => vi.fn());

vi.mock("@/lib/i18n", () => ({
  I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  // The header now owns the language control, so the shell reads locale and
  // LANGUAGES as well as t.
  LANGUAGES: [
    { code: "en", flag: "🇬🇧", label: "English" },
    { code: "bg", flag: "🇧🇬", label: "Български" },
  ],
  useT: () => ({
    t: (key: string) => key,
    locale: "en",
    setLocale,
  }),
}));

vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

vi.mock("next/image", () => ({
  default: ({ alt = "" }: { alt?: string }) => <img alt={alt} />,
}));

vi.mock("@/components/ProgressBar", () => ({
  default: ({ currentStep }: { currentStep: number }) => <div data-testid="progress-step">{currentStep}</div>,
}));

vi.mock("@/components/WifiStep", () => ({
  default: ({ onNext }: { onNext: () => void }) => <button onClick={onNext}>wifi-next</button>,
}));

vi.mock("@/components/UpdateStep", () => ({
  default: ({ onNext }: { onNext: () => void }) => <button onClick={onNext}>update-next</button>,
}));

vi.mock("@/components/CredentialsStep", () => ({
  default: ({ onNext, onPasswordSaved }: { onNext: () => void; onPasswordSaved?: () => void }) => (
    <>
      <button onClick={onNext}>credentials-next</button>
      <button onClick={onPasswordSaved}>password-saved</button>
    </>
  ),
}));

vi.mock("@/components/AIModelsStep", () => ({
  default: ({
    onNext,
    configureScope,
  }: {
    onNext?: () => void;
    configureScope?: "primary" | "local";
  }) => (
    <button
      data-testid={configureScope === "local" ? "mock-local-ai" : "mock-primary-ai"}
      onClick={() => onNext?.()}
    >
      {configureScope === "local" ? "local-ai-next" : "primary-ai-next"}
    </button>
  ),
}));

vi.mock("@/components/TelegramStep", () => ({
  default: ({ onNext }: { onNext: () => void }) => <button onClick={onNext}>telegram-next</button>,
}));

vi.mock("@/components/StatusMessage", () => ({
  default: ({ message }: { message: string }) => <div>{message}</div>,
}));

// The completion overlay runs on real time: 0.9 s before the first phase, a
// readiness poll of SETUP_COMPLETION_MAX_HEALTH_CHECKS (6) attempts 2 s apart,
// and 2 s in the finished phase before onComplete. A device whose agent never
// reports ready therefore takes ~15 s to finish — which two cases below wait
// out for real, and a third waits ~3 s. Fake timers (advancing on their own so
// RTL's waitFor and React's scheduler keep working, as elsewhere in this
// suite) jump the clock instead; the phases, the attempt budget and the
// interval are the wizard's own and are not changed here.
const FIRST_PHASE_MS = 900;
const HEALTH_POLL_BUDGET_MS = 6 * 2_000;
const FINISHED_PHASE_MS = 2_000;

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function jsonResponse(data: unknown, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => data,
  } as Response;
}

/** Did the wizard call this path at least once? */
function called(fetchMock: ReturnType<typeof vi.fn>, path: string): boolean {
  return fetchMock.mock.calls.some(([input]) => String(input) === path);
}

describe("SetupWizard", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The edition is cached for the lifetime of a document; without this the
    // first test's answer would decide every later test's edition.
    resetHarnessCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    resetHarnessCache();
  });

  it("resumes from persisted setup progress after a reload", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === "/setup-api/setup/status") {
        return jsonResponse({
          setup_complete: false,
          wifi_configured: true,
          update_completed: true,
          password_configured: true,
          ai_model_configured: true,
          local_ai_configured: false,
          telegram_configured: false,
          // Pre-removal persistence had Local AI as step 5 and Telegram as
          // 6. The wizard now collapses to 5 steps total, so this stale
          // value should land on the new final step (Telegram = 5).
          setup_progress_step: 5,
        });
      }

      return jsonResponse({});
    }));

    render(<SetupWizard />);

    expect(await screen.findByText("telegram-next")).toBeInTheDocument();
    expect(screen.getByTestId("progress-step")).toHaveTextContent("5");
  });

  // The security step can only set a FIRST password. A box that reaches the
  // update step with an owner's password already on the account was walked into
  // it anyway, where the save was refused for a current password the step has
  // no field for. The page-load resume already goes past it; so does this.
  it("goes past the security step after the update when a password already exists", async () => {
    let passwordConfigured = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === "/setup-api/setup/status") {
        return jsonResponse({
          setup_complete: false,
          wifi_configured: true,
          update_completed: false,
          password_configured: passwordConfigured,
          ai_model_configured: false,
        });
      }
      return jsonResponse({});
    }));

    render(<SetupWizard />);
    const updateNext = await screen.findByText("update-next");
    // The owner's password lands on the account while the update step is up.
    passwordConfigured = true;
    fireEvent.click(updateNext);

    expect(await screen.findByTestId("mock-primary-ai")).toBeInTheDocument();
    expect(screen.getByTestId("progress-step")).toHaveTextContent("4");
    expect(screen.queryByText("credentials-next")).toBeNull();
  });

  it("still shows the security step after the update on a box with no password", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === "/setup-api/setup/status") {
        return jsonResponse({
          setup_complete: false,
          wifi_configured: true,
          update_completed: false,
          password_configured: false,
          ai_model_configured: false,
        });
      }
      return jsonResponse({});
    }));

    render(<SetupWizard />);
    fireEvent.click(await screen.findByText("update-next"));

    expect(await screen.findByText("credentials-next")).toBeInTheDocument();
    expect(screen.getByTestId("progress-step")).toHaveTextContent("3");
  });

  // The box refuses the language before a password exists, the update step
  // reloads the page in between, and the pick was never sent again.
  it("keeps a language picked before the password across a reload, and saves it with the password", async () => {
    setLocale.mockClear();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ setup_complete: false, wifi_configured: true, update_completed: true })));

    const first = render(<SetupWizard />);
    await screen.findByText("credentials-next");
    fireEvent.click(screen.getByText("language").closest("button")!);
    fireEvent.click(screen.getByText("Български"));
    first.unmount();

    setLocale.mockClear();
    const reloaded = render(<SetupWizard />);
    await screen.findByText("password-saved");
    expect(setLocale.mock.calls).toEqual([["bg"]]);
    fireEvent.click(screen.getByText("password-saved"));
    expect(setLocale.mock.calls).toEqual([["bg"], ["bg"]]);
    reloaded.unmount();

    // Saved: a later visit says nothing about the language.
    setLocale.mockClear();
    render(<SetupWizard />);
    fireEvent.click(await screen.findByText("password-saved"));
    expect(setLocale).not.toHaveBeenCalled();
  });

  // `telegram_configured` changed meaning: it used to be written only by the
  // wizard's own Telegram step, and it now reports that SOME HARNESS on this box
  // holds a bot — which a restore with ~/.openclaw or ~/.hermes intact answers
  // `true` before the wizard has been through a screen. Ending the wizard on it
  // alone skipped the AI-model step and marked setup complete on a box whose
  // agent cannot answer.
  it("does not finish the wizard on a harness bot when the AI model step is unfinished", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === "/setup-api/setup/status") {
        return jsonResponse({
          setup_complete: false,
          wifi_configured: true,
          update_completed: true,
          password_configured: true,
          ai_model_configured: false,
          local_ai_configured: false,
          telegram_configured: true,
        });
      }
      return jsonResponse({});
    }));

    render(<SetupWizard />);

    expect(await screen.findByTestId("mock-primary-ai")).toBeInTheDocument();
    expect(screen.getByTestId("progress-step")).toHaveTextContent("4");
  });

  it("still finishes the wizard on a bot once every earlier step is done", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === "/setup-api/setup/status") {
        return jsonResponse({
          setup_complete: false,
          wifi_configured: true,
          update_completed: true,
          password_configured: true,
          ai_model_configured: true,
          local_ai_configured: false,
          telegram_configured: true,
        });
      }
      return jsonResponse({});
    }));

    render(<SetupWizard />);

    // The COMPLETION overlay, not the absence of the Telegram step: `currentStep`
    // starts at 1 and `TelegramStep` renders only at 5, so `telegram-next` is
    // already absent at mount and a `waitFor` on it passes on its first tick,
    // before /setup-api/setup/status has been handled at all — asserting nothing
    // about the gate this test exists for.
    expect(await screen.findByTestId("setup-completion-overlay")).toBeInTheDocument();
  });

  it("persists setup progress when advancing to the next step", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url === "/setup-api/setup/status") {
        return jsonResponse({
          setup_complete: false,
          wifi_configured: true,
          update_completed: false,
          password_configured: false,
          ai_model_configured: false,
          local_ai_configured: false,
          telegram_configured: false,
          setup_progress_step: 2,
        });
      }
      if (url === "/setup-api/setup/progress") {
        return jsonResponse({
          success: true,
          step: JSON.parse(String(init?.body ?? "{}")).step,
        });
      }

      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SetupWizard />);

    fireEvent.click(await screen.findByText("update-next"));

    expect(await screen.findByText("credentials-next")).toBeInTheDocument();
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/setup-api/setup/progress", expect.objectContaining({
        method: "POST",
      }));
    });
    const progressCall = fetchMock.mock.calls.find((call) => call[0]?.toString() === "/setup-api/setup/progress");
    expect(progressCall).toBeDefined();
    expect(JSON.parse(String(progressCall?.[1]?.body ?? "{}"))).toEqual({ step: 3 });
  });

  it("completes setup even when gateway health stays offline", async () => {
    const onComplete = vi.fn();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === "/setup-api/setup/status") {
        return jsonResponse({
          setup_complete: false,
          wifi_configured: true,
          update_completed: true,
          password_configured: true,
          ai_model_configured: true,
          local_ai_configured: true,
          telegram_configured: false,
          setup_progress_step: 5,
        });
      }
      if (url === "/setup-api/setup/progress") {
        return jsonResponse({ success: true, step: 5 });
      }
      if (url === "/setup-api/setup/complete") {
        return jsonResponse({ success: true });
      }
      if (url === "/setup-api/gateway/health") {
        return jsonResponse({ available: false });
      }
      if (url === "/setup-api/harness/active") {
        return jsonResponse({ active: "openclaw", edition: "openclaw" });
      }

      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SetupWizard onComplete={onComplete} />);

    fireEvent.click(await screen.findByText("telegram-next"));

    // The whole attempt budget has to run out first — an offline gateway must
    // not end setup early, and must not stop it either.
    await advance(FIRST_PHASE_MS + HEALTH_POLL_BUDGET_MS / 2);
    expect(onComplete).not.toHaveBeenCalled();

    await advance(HEALTH_POLL_BUDGET_MS / 2 + FINISHED_PHASE_MS);
    await waitFor(() => {
      expect(onComplete).toHaveBeenCalledTimes(1);
    });

    // An OpenClaw box still waits on its gateway, and never on the Hermes side.
    expect(called(fetchMock, "/setup-api/gateway/health")).toBe(true);
    expect(called(fetchMock, "/setup-api/hermes/models")).toBe(false);
  });

  it("waits on the Hermes agent, not the OpenClaw gateway, on a hermes device", async () => {
    const onComplete = vi.fn();
    let modelsCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === "/setup-api/setup/status") {
        return jsonResponse({
          setup_complete: false,
          wifi_configured: true,
          update_completed: true,
          password_configured: true,
          ai_model_configured: true,
          local_ai_configured: true,
          telegram_configured: false,
          setup_progress_step: 5,
        });
      }
      if (url === "/setup-api/setup/progress") {
        return jsonResponse({ success: true, step: 5 });
      }
      if (url === "/setup-api/setup/complete") {
        return jsonResponse({ success: true });
      }
      if (url === "/setup-api/harness/active") {
        return jsonResponse({ active: "hermes", edition: "hermes" });
      }
      if (url === "/setup-api/hermes/models") {
        // `stale: false` is the models route's "the live Hermes dashboard
        // answered" signal. It comes on the SECOND attempt: the copy under
        // test is on screen only while the wizard is polling, and a first
        // answer that is already ready ends the poll in the same tick the
        // edition is resolved — there is nothing in between to look at.
        modelsCalls += 1;
        return jsonResponse(
          modelsCalls === 1
            ? { stale: true, source: "cold-start", models: [] }
            : { stale: false, source: "dashboard", models: [] },
        );
      }

      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SetupWizard onComplete={onComplete} />);

    fireEvent.click(await screen.findByText("telegram-next"));

    expect(await screen.findByTestId("setup-completion-overlay")).toBeInTheDocument();
    // The edition is resolved once the first phase has passed, and the first
    // poll has been answered "not yet".
    await advance(FIRST_PHASE_MS);
    // The copy names the agent this device actually runs...
    await waitFor(() => {
      expect(screen.getByText("wizard.completionHermesTitle")).toBeInTheDocument();
    });
    expect(screen.getByText("wizard.completionHermesSaving")).toBeInTheDocument();
    expect(screen.getByText("wizard.completionHermesStarting")).toBeInTheDocument();
    // ...and never the gateway, which is not installed on a Hermes box.
    expect(screen.queryByText("openclaw.connecting")).not.toBeInTheDocument();
    expect(screen.queryByText("ai.restartingGateway")).not.toBeInTheDocument();
    expect(screen.queryByText("telegram.waitingGateway")).not.toBeInTheDocument();
    expect(screen.queryByText("telegram.pleaseWait")).not.toBeInTheDocument();

    // One poll interval to the answer that is ready, then the finished phase.
    await advance(2_000 + FINISHED_PHASE_MS);
    await waitFor(() => {
      expect(onComplete).toHaveBeenCalledTimes(1);
    });

    expect(called(fetchMock, "/setup-api/gateway/health")).toBe(false);
    // Asked, told "not yet", asked again — and not a third time once ready.
    expect(modelsCalls).toBe(2);
  });

  it("still finishes on a hermes device whose agent never reports ready", async () => {
    const onComplete = vi.fn();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === "/setup-api/setup/status") {
        return jsonResponse({
          setup_complete: false,
          wifi_configured: true,
          update_completed: true,
          password_configured: true,
          ai_model_configured: true,
          local_ai_configured: true,
          telegram_configured: false,
          setup_progress_step: 5,
        });
      }
      if (url === "/setup-api/setup/progress") {
        return jsonResponse({ success: true, step: 5 });
      }
      if (url === "/setup-api/setup/complete") {
        return jsonResponse({ success: true });
      }
      if (url === "/setup-api/harness/active") {
        return jsonResponse({ active: "hermes", edition: "hermes" });
      }
      if (url === "/setup-api/hermes/models") {
        // Dashboard still coming up: every source but the live one is stale.
        return jsonResponse({ stale: true, source: "cold-start", models: [] });
      }

      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SetupWizard onComplete={onComplete} />);

    fireEvent.click(await screen.findByText("telegram-next"));

    await advance(FIRST_PHASE_MS + HEALTH_POLL_BUDGET_MS / 2);
    expect(onComplete).not.toHaveBeenCalled();

    await advance(HEALTH_POLL_BUDGET_MS / 2 + FINISHED_PHASE_MS);
    await waitFor(() => {
      expect(onComplete).toHaveBeenCalledTimes(1);
    });

    // Both halves matter. The negative alone would also hold if the wizard
    // polled NOTHING — a different bug with the same symptom — so assert that
    // it did reach for the Hermes readiness signal and simply never got it.
    expect(called(fetchMock, "/setup-api/gateway/health")).toBe(false);
    expect(called(fetchMock, "/setup-api/hermes/models")).toBe(true);
  });

  it("offers the GitHub star link on the finished screen, in a new tab", async () => {
    const onComplete = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === "/setup-api/setup/status") {
        return jsonResponse({
          setup_complete: false,
          wifi_configured: true,
          update_completed: true,
          password_configured: true,
          ai_model_configured: true,
          local_ai_configured: true,
          telegram_configured: false,
          setup_progress_step: 5,
        });
      }
      if (url === "/setup-api/setup/progress") return jsonResponse({ success: true, step: 5 });
      if (url === "/setup-api/setup/complete") return jsonResponse({ success: true });
      if (url === "/setup-api/gateway/health") return jsonResponse({ available: true });
      if (url === "/setup-api/harness/active") return jsonResponse({ active: "openclaw", edition: "openclaw" });
      return jsonResponse({});
    }));

    render(<SetupWizard onComplete={onComplete} />);
    fireEvent.click(await screen.findByText("telegram-next"));

    // Still finishing: not there yet.
    expect(await screen.findByTestId("setup-completion-overlay")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /settings\.starOnGitHub/ })).toBeNull();

    await advance(FIRST_PHASE_MS);
    const link = await screen.findByRole("link", { name: /settings\.starOnGitHub/ });
    expect(link).toHaveAttribute("href", "https://github.com/ID-Robots/clawbox");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(onComplete).not.toHaveBeenCalled();
  });
});
