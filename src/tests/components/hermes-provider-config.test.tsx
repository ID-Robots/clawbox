import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import AIModelsStep from "@/components/AIModelsStep";
import HermesProviderConfig from "@/components/HermesProviderConfig";
import { providerEn } from "@/lib/edition-translations/en-provider";
import { notifyProvidersChanged } from "@/lib/ui-events";

// The Hermes edition's AI-provider step. AIModelsStep hands the whole step to
// this panel on a Hermes box, so the wizard's auto-advance has to live here too
// — otherwise a customer who successfully configures a provider is left sitting
// on a step that has already finished.

// This panel's copy lives in the edition catalogue (`edition-translations/en-provider.ts`, TASK-458), so resolve keys
// against the real English table instead of echoing them back: the assertions
// below stay on the sentence a customer actually reads.
vi.mock("@/lib/i18n", async () => {
  const { providerEn } = await import("@/lib/edition-translations/en-provider");
  const { translations } = await import("@/lib/translations");
  return {
    I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
    useT: () => ({
      t: (key: string, params?: Record<string, string | number>) =>
        Object.entries(params ?? {}).reduce(
          (out, [name, value]) => out.replaceAll(`{${name}}`, String(value)),
          providerEn[key] ?? translations.en[key] ?? key,
        ),
      locale: "en",
      setLocale: vi.fn(),
    }),
  };
});

vi.mock("next/image", () => ({
  default: ({ alt = "" }: { alt?: string }) => <img alt={alt} />,
}));

const refreshModels = vi.fn();

vi.mock("@/hooks/useHermesModelOptions", () => ({
  useHermesModelOptions: () => ({
    scope: {
      provider: "openrouter",
      authenticated: true,
      models: [{ id: "vendor/model-a", description: "" }],
      defaultModel: "vendor/model-a",
      current: "vendor/model-a",
      savedElsewhere: null,
      source: "dashboard",
      stale: false,
      fetchedAt: Date.now(),
    },
    loading: false,
    refresh: refreshModels,
  }),
  // The factory replaces the whole module, so every export the panel imports
  // has to be listed here — a missing one is `undefined` at the call site and
  // throws inside the save path, which reads as "the wizard never advanced".
  notifyHermesModelState: vi.fn(),
}));

/** The panel's backing routes, with a configurable outcome for the save POST. */
function stubFetch({ saveOk = true }: { saveOk?: boolean } = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";

    if (url === "/setup-api/hermes/clawai") {
      return {
        ok: true,
        json: async () => ({ hasToken: false, tier: "flash", tierStored: null, active: false, model: "" }),
      } as Response;
    }
    if (url === "/setup-api/hermes/oauth") {
      return { ok: true, json: async () => ({ providers: [] }) } as Response;
    }
    if (url === "/setup-api/hermes/models" && method === "POST") {
      return saveOk
        ? { ok: true, json: async () => ({ ok: true, model: "vendor/model-a", provider: "openrouter" }) } as Response
        : { ok: false, status: 502, json: async () => ({ error: "hermes config failed" }) } as Response;
    }
    if (url === "/setup-api/hermes/models") {
      // A box whose OpenRouter key is in place: the wizard opens on that row
      // only because the harness holds a credential for it.
      return {
        ok: true,
        json: async () => ({
          provider: "openrouter",
          current: "vendor/model-a",
          providers: [{ id: "openrouter", authenticated: true, credentialPresent: true }],
        }),
      } as Response;
    }

    return { ok: true, json: async () => ({}) } as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function saveButton() {
  return await screen.findByRole("button", { name: /Save model & provider/i });
}

describe("HermesProviderConfig auto-advance", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    refreshModels.mockClear();
  });

  it("advances the wizard once a save has actually succeeded", async () => {
    stubFetch();
    const onNext = vi.fn();

    render(<HermesProviderConfig onNext={onNext} testId="hermes-ai" />);

    fireEvent.click(await saveButton());

    // The save runs behind the progress overlay; the wizard advances after
    // the overlay's minimum dwell and DONE beat, not the instant the POST lands.
    expect(await screen.findByText("Setting up OpenRouter")).toBeInTheDocument();
    await waitFor(() => {
      expect(onNext).toHaveBeenCalledTimes(1);
    }, { timeout: 6_000 });
  }, 10_000);

  it("advances exactly once even when the step is saved repeatedly", async () => {
    stubFetch();
    const onNext = vi.fn();

    render(<HermesProviderConfig onNext={onNext} testId="hermes-ai" />);

    const button = await saveButton();
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => {
      expect(onNext).toHaveBeenCalledTimes(1);
    }, { timeout: 6_000 });

    // Give a second timer every chance to fire before declaring it doesn't.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(onNext).toHaveBeenCalledTimes(1);
  }, 10_000);

  it("stays on the step when the save fails", async () => {
    stubFetch({ saveOk: false });
    const onNext = vi.fn();

    render(<HermesProviderConfig onNext={onNext} testId="hermes-ai" />);

    fireEvent.click(await saveButton());

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(onNext).not.toHaveBeenCalled();
  }, 10_000);

  it("never advances when embedded in Settings, which has no next step", async () => {
    stubFetch();
    const onNext = vi.fn();

    render(<HermesProviderConfig embedded onNext={onNext} testId="hermes-ai" />);

    fireEvent.click(await screen.findByRole("button", { name: /^OpenRouter/ }));
    fireEvent.click(await saveButton());

    await waitFor(() => {
      expect(screen.getAllByRole("status").length).toBeGreaterThan(0);
    });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(onNext).not.toHaveBeenCalled();
  }, 10_000);
});

describe("HermesProviderConfig ClawBox AI plan on an unpaired box", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  it("pre-selects Free and sends it on Connect", async () => {
    // First boot: no ClawBox AI account and nothing stored in this browser.
    // The harness holds no credential either, so the wizard opens on ClawBox AI.
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/setup-api/hermes/clawai") {
        return {
          ok: true,
          json: async () => ({ hasToken: false, tier: "flash", tierStored: null, active: false, model: "" }),
        } as Response;
      }
      if (url === "/setup-api/hermes/oauth") {
        return { ok: true, json: async () => ({ providers: [] }) } as Response;
      }
      if (url === "/setup-api/hermes/models") {
        return { ok: true, json: async () => ({ provider: "openrouter", current: "", providers: [] }) } as Response;
      }
      if (url === "/setup-api/ai-models/clawai/start") {
        return {
          ok: true,
          json: async () => ({
            user_code: "ABCD-1234",
            verification_url: "https://clawbox.com/portal/connect",
            interval: 5,
          }),
        } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HermesProviderConfig onNext={vi.fn()} testId="hermes-ai" />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/setup-api/hermes/clawai", expect.objectContaining({ cache: "no-store" }));
      expect(fetchMock).toHaveBeenCalledWith("/setup-api/hermes/models", expect.objectContaining({ cache: "no-store" }));
    });
    // Let the mount read's answer (hasToken false) re-resolve the plan first, so
    // this reads what that answer leaves selected, not just the initial state.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    fireEvent.click(screen.getByRole("button", { name: /^Plan/ }));
    const freeChecked = screen.getByRole("radio", { name: /^Free tier/ }).getAttribute("aria-checked");
    fireEvent.click(screen.getByRole("button", { name: /Get device code/i }));

    let startCall: Parameters<typeof fetch> | undefined;
    await waitFor(() => {
      startCall = fetchMock.mock.calls.find(([input]) => input === "/setup-api/ai-models/clawai/start") as
        | Parameters<typeof fetch>
        | undefined;
      expect(startCall).toBeDefined();
    });
    expect(JSON.parse(String(startCall![1]!.body)).tier).toBe("free");
    expect(freeChecked).toBe("true");
  });
});

describe("HermesProviderConfig under the wizard's external engine (TASK-2376)", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it("offers the local-only skip without a footer, as before", async () => {
    stubFetch();
    render(<HermesProviderConfig onNext={vi.fn()} testId="hermes-ai" />);
    expect(await screen.findByRole("button", { name: "Skip — I'll use only local AI" })).toBeInTheDocument();
  });

  it("puts the way back to the engine in place of the skip, and holds it while a save is out", async () => {
    stubFetch();
    render(
      <HermesProviderConfig
        onNext={vi.fn()}
        testId="hermes-ai"
        footer={<button type="button">Use echo-1 (external engine) instead</button>}
      />,
    );
    const back = await screen.findByRole("button", { name: "Use echo-1 (external engine) instead" });
    expect(back).toBeInTheDocument();
    // The skip would turn the on-device model on beside the engine.
    expect(screen.queryByRole("button", { name: "Skip — I'll use only local AI" })).toBeNull();
    fireEvent.click(await saveButton());
    expect(await screen.findByText("Setting up OpenRouter")).toBeInTheDocument();
    // A provider save landing after Continue would take the chat from the engine.
    expect(screen.queryByRole("button", { name: "Use echo-1 (external engine) instead" })).toBeNull();
  }, 10_000);
});

// A refused ClawBox AI token is still a token: the panel drew the greyed "in
// use" button over it, and the owner sent here to sign in had nothing to press.
describe("HermesProviderConfig when ClawBox AI refused the box's sign-in (TASK-4319)", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  /** A box that holds a token and runs on ClawBox AI, whose row reads `state`. */
  function stubClawaiBox(state: string) {
    const row = { id: "clawai", label: "ClawBox AI", state, isDefault: true };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/setup-api/providers/status") {
        return { ok: true, json: async () => ({ harness: "hermes", defaultProvider: "clawai", degraded: false, providers: [row] }) } as Response;
      }
      if (url === "/setup-api/hermes/clawai") {
        return {
          ok: true,
          json: async () => ({ hasToken: true, tier: "flash", tierStored: "flash", active: true, model: "deepseek-v4-flash" }),
        } as Response;
      }
      if (url === "/setup-api/hermes/oauth") return { ok: true, json: async () => ({ providers: [] }) } as Response;
      if (url === "/setup-api/ai-models/clawai/start") {
        return { ok: true, json: async () => ({ user_code: "ABCD-1234", verification_url: "https://clawbox.com/portal/connect", interval: 5 }) } as Response;
      }
      if (url === "/setup-api/hermes/models") {
        return { ok: true, json: async () => ({ provider: "clawai", current: "deepseek-v4-flash", providers: [] }) } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    return { fetchMock, row };
  }

  async function openClawai(embedded: boolean) {
    render(<HermesProviderConfig embedded={embedded} testId="hermes-ai" requestedProviderId="clawai" providerSelectionRequest={1} />);
    // The token's own answer is on screen before anything is concluded from it.
    await screen.findByText("deepseek-v4-flash");
  }

  // Settings says "Sign in", the wizard "Get device code".
  const SIGN_IN = /^(Sign in|Get device code)$/;
  const signIn = () => screen.queryByRole("button", { name: SIGN_IN });
  const inUse = () => screen.queryByRole("button", { name: providerEn["hermesProvider.clawai.inUse"] });

  it.each([["Settings", true], ["the wizard", false]])("shows the sign-in in %s when the row needs a new one", async (_where, embedded) => {
    stubClawaiBox("needs-reauth");
    render(<HermesProviderConfig embedded={embedded} testId="hermes-ai" requestedProviderId="clawai" providerSelectionRequest={1} />);
    expect(await screen.findByRole("button", { name: SIGN_IN })).toBeEnabled();
    expect(inUse()).toBeNull();
  });

  it.each([
    ["connected", true], ["connected", false],
    ["unknown", true], ["unknown", false],
    ["checking", true],
  ])("keeps a %s account as it is (embedded: %s)", async (state, embedded) => {
    const { fetchMock } = stubClawaiBox(state);
    await openClawai(embedded);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === "/setup-api/providers/status")).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(inUse()).toBeInTheDocument();
    expect(signIn()).toBeNull();
  });

  it("starts the sign-in over the refused token, and keeps the code up when the row is read again", async () => {
    const { fetchMock, row } = stubClawaiBox("needs-reauth");
    render(<HermesProviderConfig embedded testId="hermes-ai" requestedProviderId="clawai" providerSelectionRequest={1} />);
    fireEvent.click(await screen.findByRole("button", { name: SIGN_IN }));
    expect(await screen.findByText("ABCD-1234")).toBeInTheDocument();
    // The box forgets a refusal between two checks of it (30 s).
    row.state = "connected";
    const reads = () => fetchMock.mock.calls.filter(([url]) => url === "/setup-api/providers/status").length;
    const before = reads();
    act(() => notifyProvidersChanged());
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.getByText("ABCD-1234")).toBeInTheDocument();
  });

  it("opens the code when the chat asked for the sign-in, whatever the row says by then", async () => {
    const { fetchMock } = stubClawaiBox("connected");
    const box = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input) => String(input) === "/setup-api/harness/active"
      ? { ok: true, json: async () => ({ active: "hermes", edition: "hermes", activeKnown: true }) } as Response
      : box(input));
    render(<AIModelsStep embedded startExpanded defaultProviderId="clawai" currentProviderId="clawai" openClawAIOfferRequest={1} testId="hermes-ai" />);
    // The Hermes panel, not the OpenClaw one.
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === "/setup-api/hermes/clawai")).toBe(true));
    expect(await screen.findByText("ABCD-1234")).toBeInTheDocument();
    expect(inUse()).toBeNull();
    expect(fetchMock.mock.calls.filter(([url]) => url === "/setup-api/ai-models/clawai/start")).toHaveLength(1);
  });
});
