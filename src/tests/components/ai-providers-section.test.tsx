import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import HermesProviderConfig from "@/components/HermesProviderConfig";
import { notifyProvidersChanged } from "@/lib/ui-events";
import type { ProviderStatusSummary } from "@/lib/provider-status";

/**
 * The AI Providers section — the merge of what used to be two.
 *
 * Replaces provider-status-strip.test.tsx: every property that file asserted
 * still has to hold (a WORD for every state, exactly one default, a live
 * re-read on the shared signal, a refusal reported rather than swallowed), but
 * now of the ONE section rather than of a strip sitting above a picker that
 * knew none of it. The new properties are the hero and the radio's two verbs.
 */

// Copy comes from two catalogues here, which is the point: the panel chrome is
// Hermes' (hermesProvider.*) and the connection vocabulary is the edition-
// neutral one the removed strip already had translated (settings.providers.*).
vi.mock("@/lib/i18n", async () => {
  const { translations } = await import("@/lib/translations");
  const { providerEn } = await import("@/lib/edition-translations/en-provider");
  const { desktopTranslations } = await import("@/lib/desktop-translations");
  // The wizard shell strings ("Show more providers…", the local-only skip) live
  // in the base table; the provider panel's own strings in the other two.
  const table: Record<string, string> = { ...translations.en, ...desktopTranslations.en, ...providerEn };
  return {
    I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
    useT: () => ({
      t: (key: string, params?: Record<string, string | number>) =>
        Object.entries(params ?? {}).reduce(
          (out, [name, value]) => out.replaceAll(`{${name}}`, String(value)),
          table[key] ?? key,
        ),
      locale: "en",
      setLocale: vi.fn(),
    }),
  };
});

vi.mock("next/image", () => ({
  default: ({ alt = "" }: { alt?: string }) => <img alt={alt} />,
}));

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
    refresh: vi.fn(),
  }),
  notifyHermesModelState: vi.fn(),
}));

/** The box this section is reading: ClawBox AI is the default and connected. */
const summary = (overrides: Partial<ProviderStatusSummary> = {}): ProviderStatusSummary => ({
  harness: "hermes",
  defaultProvider: "clawai",
  unrunnable: [],
  degraded: false,
  providers: [
    { id: "clawai", label: "ClawBox AI", state: "connected", isDefault: true, section: "ai", enabled: true },
    { id: "openrouter", label: "OpenRouter", state: "disconnected", isDefault: false, section: "ai", enabled: true },
    { id: "anthropic", label: "Anthropic", state: "connected", isDefault: false, section: "ai", enabled: true },
    { id: "openai-codex", label: "OpenAI Codex", state: "connected", isDefault: false, section: "ai", enabled: true },
    { id: "gemini", label: "Google Gemini", state: "needs-reauth", isDefault: false, section: "ai", enabled: true },
    { id: "nous", label: "Nous Portal", state: "unknown", isDefault: false, section: "ai", enabled: true },
  ],
  ...overrides,
});

let statusBody: ProviderStatusSummary;
let pairing: { provider: string; current: string };
/** What ClawBox AI's own read reports, which the tier decides. */
let clawaiModel: string;
let defaultResponse: { ok: boolean; status: number; body: unknown };
let fetchMock: ReturnType<typeof vi.fn>;

function stubFetch() {
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";

    if (url.startsWith("/setup-api/providers/status")) {
      return { ok: true, json: async () => statusBody } as Response;
    }
    if (url.startsWith("/setup-api/providers/default")) {
      return {
        ok: defaultResponse.ok,
        status: defaultResponse.status,
        json: async () => defaultResponse.body,
      } as Response;
    }
    if (url === "/setup-api/hermes/clawai") {
      return {
        ok: true,
        json: async () => ({
          hasToken: true,
          tier: "flash",
          tierStored: "flash",
          active: true,
          model: clawaiModel,
        }),
      } as Response;
    }
    if (url === "/setup-api/hermes/oauth") {
      return { ok: true, json: async () => ({ providers: [] }) } as Response;
    }
    if (url === "/setup-api/hermes/models" && method === "GET") {
      return { ok: true, json: async () => pairing } as Response;
    }
    // Wizard connect flows: the pairing write, the API-key save, and the inline
    // provider-OAuth start/submit. All succeed by default.
    if (url === "/setup-api/hermes/models" && method === "POST") {
      return { ok: true, json: async () => ({ ok: true }) } as Response;
    }
    if (url === "/setup-api/hermes/provider-key") {
      return { ok: true, json: async () => ({ ok: true, provider: "openrouter" }) } as Response;
    }
    if (url === "/setup-api/hermes/oauth/start") {
      return {
        ok: true,
        json: async () => ({
          flow: "pkce",
          session_id: "sess-abcdefgh",
          auth_url: "https://console.anthropic.com/oauth/authorize",
        }),
      } as Response;
    }
    if (url === "/setup-api/hermes/oauth/submit") {
      return { ok: true, json: async () => ({ ok: true }) } as Response;
    }
    return { ok: true, json: async () => ({}) } as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
}

/** The pairing-write POSTs this section made, as bodies. */
function modelsPostCalls(): unknown[] {
  return fetchMock.mock.calls
    .filter(([url, init]) => String(url) === "/setup-api/hermes/models" && (init as RequestInit | undefined)?.method === "POST")
    .map(([, init]) => JSON.parse((init as RequestInit).body as string));
}

/** The row of the list carrying this provider, once it has rendered. */
async function row(label: string): Promise<HTMLElement> {
  return (await screen.findByText(label)).closest("button") as HTMLElement;
}

/** The POSTs this section made to the make-default endpoint, as bodies. */
function defaultCalls(): unknown[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).startsWith("/setup-api/providers/default"))
    .map(([, init]) => JSON.parse((init as RequestInit).body as string));
}

beforeEach(() => {
  vi.unstubAllGlobals();
  statusBody = summary();
  pairing = { provider: "clawai", current: "deepseek-v4-flash" };
  clawaiModel = "deepseek-v4-flash";
  defaultResponse = { ok: true, status: 200, body: { ok: true } };
  stubFetch();
});

afterEach(() => vi.unstubAllGlobals());

describe("every row is honest about its own connection", () => {
  it("carries a WORD for every state, not only a colour", async () => {
    // Roughly one man in twelve cannot separate the two hues that would
    // otherwise be the only difference between "connected" and "needs sign-in".
    render(<HermesProviderConfig embedded testId="hermes-ai" />);

    expect(within(await row("OpenRouter")).getByText("Not connected")).toBeInTheDocument();
    expect(within(await row("Google Gemini")).getByText("Needs sign-in")).toBeInTheDocument();
    expect(within(await row("Nous Portal")).getByText("Unknown")).toBeInTheDocument();
    expect(within(await row("Anthropic")).getByText("Connected")).toBeInTheDocument();
  });

  it("says so when the box could not be asked", async () => {
    statusBody = summary({ degraded: true });
    render(<HermesProviderConfig embedded testId="hermes-ai" />);
    expect(await screen.findByText(/some states may be out of date/i)).toBeInTheDocument();
  });

  // TASK-663. Before the box's first probe lands there is nothing to be right
  // OR wrong about, and the panel used to say the two most alarming things it
  // knows — every row "Unknown" under a "couldn't reach the agent" banner — for
  // the whole boot window. "Checking…" is the honest word, and it comes with
  // motion so it reads as a state in progress rather than a verdict.
  it("says Checking, with a spinner, for a row nobody has probed yet", async () => {
    statusBody = summary({
      degraded: false,
      providers: summary().providers.map((p) =>
        p.id === "nous" ? { ...p, state: "checking" as const } : p,
      ),
    });
    render(<HermesProviderConfig embedded testId="hermes-ai" />);

    const nous = within(await row("Nous Portal"));
    expect(nous.getByText("Checking...")).toBeInTheDocument();
    expect(nous.queryByText("Unknown")).not.toBeInTheDocument();
    expect(nous.getByTestId("provider-state-spinner")).toBeInTheDocument();
    expect(screen.queryByText(/some states may be out of date/i)).not.toBeInTheDocument();
  });

  // The other direction, so "checking" cannot become a blanket excuse: a probe
  // that actually ran and failed still says degraded.
  it("still shows degraded when a real probe came back bad", async () => {
    statusBody = summary({
      degraded: true,
      providers: summary().providers.map((p) =>
        p.id === "nous" ? { ...p, state: "unknown" as const } : p,
      ),
    });
    render(<HermesProviderConfig embedded testId="hermes-ai" />);

    expect(await screen.findByText(/some states may be out of date/i)).toBeInTheDocument();
    expect(within(await row("Nous Portal")).getByText("Unknown")).toBeInTheDocument();
  });
});

/** Settings opens on the list: this is what the list has to have before a row is pressed. */
const listed = () => waitFor(() => expect(screen.getAllByText("Connected").length).toBeGreaterThan(0));

describe("choosing one from the list", () => {
  it("makes a CONNECTED provider the default, and opens its page", async () => {
    render(<HermesProviderConfig embedded testId="hermes-ai" />);
    await listed();
    fireEvent.click(await row("Anthropic"));

    await waitFor(() => expect(defaultCalls()).toEqual([{ provider: "anthropic" }]));
    expect(screen.getByRole("heading", { name: "Anthropic" })).toBeInTheDocument();
  });

  it("routes a DISCONNECTED provider to its sign-in flow instead", async () => {
    render(<HermesProviderConfig embedded testId="hermes-ai" />);
    await listed();
    fireEvent.click(await row("OpenRouter"));

    // A provider with no credential cannot be made the default — the write would be refused, and
    // pretending otherwise is what the row's state is there to prevent. It gets the key field instead.
    expect(await screen.findByLabelText("OpenRouter key")).toBeInTheDocument();
    expect(defaultCalls()).toEqual([]);
  });

  it("writes nothing when the provider chosen is already the default", async () => {
    render(<HermesProviderConfig embedded testId="hermes-ai" />);
    await listed();
    fireEvent.click(await row("ClawBox AI"));

    await new Promise((r) => setTimeout(r, 50));
    expect(defaultCalls()).toEqual([]);
  });

  it("reports a refusal instead of pretending it worked", async () => {
    defaultResponse = { ok: false, status: 409, body: { error: "provider_unauthenticated" } };
    render(<HermesProviderConfig embedded testId="hermes-ai" />);
    await listed();
    fireEvent.click(await row("Anthropic"));

    expect(await screen.findByText(/provider_unauthenticated/)).toBeInTheDocument();
  });

  it("goes back to the list, with the focus on it", async () => {
    render(<HermesProviderConfig embedded testId="hermes-ai" />);
    await listed();
    fireEvent.click(await row("OpenRouter"));
    expect(screen.queryByText("Google Gemini")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Choose another" }));
    expect(await screen.findByText("Google Gemini")).toBeInTheDocument();
    expect(screen.getByTestId("hermes-ai")).toHaveFocus();
  });
});

describe("staying live", () => {
  it("re-reads the box when anything reports a provider change", async () => {
    render(<HermesProviderConfig embedded testId="hermes-ai" />);
    expect(within(await row("OpenRouter")).getByText("Not connected")).toBeInTheDocument();

    // The signal a successful sign-in in the panel below emits.
    statusBody = summary({
      providers: summary().providers.map((p) =>
        p.id === "openrouter" ? { ...p, state: "connected" as const } : p,
      ),
    });
    notifyProvidersChanged();

    await waitFor(async () => {
      expect(within(await row("OpenRouter")).getByText("Connected")).toBeInTheDocument();
    });
  });

  it("keeps the last good answer when a refresh fails", async () => {
    render(<HermesProviderConfig embedded testId="hermes-ai" />);
    await listed();

    fetchMock.mockImplementation(async () => ({ ok: false, status: 500, json: async () => ({}) }) as Response);
    notifyProvidersChanged();

    // A section that emptied itself on a transient failure would read as
    // "everything disconnected", which is the one thing it must never say by
    // accident.
    await new Promise((r) => setTimeout(r, 250));
    expect(screen.getByText("ClawBox AI")).toBeInTheDocument();
    expect(screen.getAllByText("Connected").length).toBeGreaterThan(0);
  });
});

/** The wizard opens on ClawBox AI alone; the other providers sit behind one tap. */
async function expandWizardProviders() {
  fireEvent.click(await screen.findByRole("button", { name: /Show more providers/i }));
}

describe("in the setup wizard (not embedded)", () => {
  // The wizard passes an onNext and NO `embedded`; Settings passes `embedded`
  // and no onNext. That one prop is the whole surface distinction.
  it("hides the default-model dropdown that Settings shows for the same provider", async () => {
    const { unmount } = render(<HermesProviderConfig testId="hermes-wizard" onNext={vi.fn()} />);
    await expandWizardProviders();
    fireEvent.click(await screen.findByRole("radio", { name: /Anthropic/ }));
    // Give the row's scoped controls a beat to render.
    await new Promise((r) => setTimeout(r, 50));
    // Choosing a default model is a post-setup concern — not in the wizard.
    expect(screen.queryByLabelText(/Default model/i)).toBeNull();
    unmount();

    render(<HermesProviderConfig embedded testId="hermes-settings" onNext={vi.fn()} />);
    fireEvent.click(await row("Anthropic"));
    // …but Settings still owns it.
    expect(await screen.findByLabelText(/Default model/i)).toBeInTheDocument();
  });

  it("auto-advances with a Connected affirmation once a provider signs in via OAuth", async () => {
    // The reported first-boot flow: Anthropic connects via OAuth, and the step
    // is done — no model-picking, no Save click.
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);
    const onNext = vi.fn();
    render(<HermesProviderConfig testId="hermes-wizard" onNext={onNext} />);

    await expandWizardProviders();
    fireEvent.click(await screen.findByRole("radio", { name: /Anthropic/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));

    const codeInput = await screen.findByPlaceholderText(/Paste the code/i);
    fireEvent.change(codeInput, { target: { value: "auth-code-abc123" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit code" }));

    // The connect runs behind the same progress overlay the OpenClaw step
    // shows, and the wizard only moves on after its DONE beat.
    expect(await screen.findByText("Setting up Anthropic")).toBeInTheDocument();
    expect(onNext).not.toHaveBeenCalled();
    // The just-connected provider is pinned as the device default with its OWN
    // recommended model (no `model` field → the server picks it), so chat works.
    await waitFor(() => expect(modelsPostCalls()).toContainEqual({ provider: "anthropic" }));
    // …and the wizard advances after the overlay's DONE beat.
    await screen.findByText("Connected!", {}, { timeout: 4_000 });
    await waitFor(() => expect(onNext).toHaveBeenCalledTimes(1), { timeout: 2_500 });
  }, 10_000);

  it("also finishes the step when a provider is connected with an API key", async () => {
    const onNext = vi.fn();
    render(<HermesProviderConfig testId="hermes-wizard" onNext={onNext} />);

    await expandWizardProviders();
    fireEvent.click(await screen.findByRole("radio", { name: /OpenRouter/ }));
    fireEvent.change(
      await screen.findByLabelText(/OpenRouter API key/i),
      { target: { value: "sk-or-abcdefgh12345678" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save model & provider" }));

    expect(await screen.findByText("Setting up OpenRouter")).toBeInTheDocument();
    await screen.findByText("Connected!", {}, { timeout: 4_000 });
    await waitFor(() => expect(onNext).toHaveBeenCalledTimes(1), { timeout: 2_500 });
  }, 10_000);

  it("runs an OAuth sign-in in Settings behind the overlay too, and stays put", { timeout: 10_000 }, async () => {
    vi.stubGlobal("open", vi.fn());
    const onNext = vi.fn();
    render(<HermesProviderConfig embedded testId="hermes-settings" onNext={onNext} />);

    fireEvent.click(await row("Anthropic"));
    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    const codeInput = await screen.findByLabelText(/Paste the code/i);
    fireEvent.change(codeInput, { target: { value: "auth-code-abc123" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit code" }));

    expect(await screen.findByText("Setting up Anthropic")).toBeInTheDocument();
    await screen.findByText("Connected!", {}, { timeout: 4_000 });
    await waitFor(() => expect(screen.queryByText("Connected!")).toBeNull(), { timeout: 2_500 });
    expect(onNext).not.toHaveBeenCalled();
  });

  it("does NOT auto-advance in Settings — there is nowhere to go", { timeout: 10_000 }, async () => {
    const onNext = vi.fn();
    // Settings embeds the same panel; a connect there must not navigate.
    render(<HermesProviderConfig embedded testId="hermes-settings" onNext={onNext} />);

    fireEvent.click(await row("OpenRouter"));
    fireEvent.change(
      await screen.findByLabelText("OpenRouter key"),
      { target: { value: "sk-or-abcdefgh12345678" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save model & provider" }));

    // Settings shows the same progress overlay the wizard does…
    expect(await screen.findByText("Setting up OpenRouter")).toBeInTheDocument();
    await screen.findByText("Connected!", {}, { timeout: 4_000 });
    // …then returns to the panel instead of navigating anywhere.
    await waitFor(() => expect(screen.queryByText("Connected!")).toBeNull(), { timeout: 2_500 });
    expect(screen.queryByText(/Setting up/)).toBeNull();
    expect(onNext).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Save model & provider" })).toBeInTheDocument();
  });
});
