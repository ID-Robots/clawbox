import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import AIModelsStep from "@/components/AIModelsStep";
import type { ProviderStatusSummary } from "@/lib/provider-status";

/**
 * The OpenClaw AI-provider panel, wearing the treatment the Hermes panel
 * already had: a default HERO above the list, and a connection WORD on every
 * row.
 *
 * This file exists to pin the two halves of that port against each other. The
 * presentation is new; the CATALOGUE is not, and the last test here is the one
 * that matters most — the port was allowed to restyle the rows and forbidden to
 * change which rows there are, in what order, or what each one is worth.
 */

// Real copy, from the real catalogues, so a key that does not exist shows up as
// a raw key string in an assertion rather than passing silently.
vi.mock("@/lib/i18n", async () => {
  const { translations } = await import("@/lib/translations");
  const table = translations.en;
  return {
    I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
    useT: () => ({
      t: (key: string, params?: Record<string, string | number>) =>
        Object.entries(params ?? {}).reduce(
          (out, [name, value]) => out.replaceAll(`{${name}}`, String(value)),
          table[key] ?? key,
        ),
      locale: "en",
      localeResolved: true,
      setLocale: vi.fn(),
    }),
  };
});

vi.mock("next/image", () => ({
  default: ({ alt = "" }: { alt?: string }) => <img alt={alt} />,
}));

vi.mock("@/hooks/useOllamaModels", () => ({
  useOllamaModels: () => ({
    ollamaRunning: false,
    ollamaModels: [],
    ollamaSearch: "",
    ollamaSearchResults: [],
    ollamaSearching: false,
    ollamaPulling: false,
    ollamaPullProgress: null,
    ollamaSaving: false,
    checkOllamaStatus: vi.fn(),
    handleOllamaSearchChange: vi.fn(),
    pullOllamaModel: vi.fn(),
    saveOllamaConfig: vi.fn(),
    deleteOllamaModel: vi.fn(),
    formatOllamaBytes: vi.fn((bytes: number) => `${bytes}`),
    clearSearch: vi.fn(),
  }),
}));

vi.mock("@/hooks/useLlamaCppModels", () => ({
  useLlamaCppModels: () => ({
    llamaCppRunning: false,
    llamaCppInstalled: false,
    llamaCppModels: [],
    llamaCppEndpoint: "http://127.0.0.1:8080/v1",
    llamaCppSaving: false,
    llamaCppProgress: null,
    checkLlamaCppStatus: vi.fn(),
    saveLlamaCppConfig: vi.fn(),
  }),
}));

/** The box under test: ClawBox AI is the default and connected. */
const summary: ProviderStatusSummary = {
  harness: "openclaw",
  defaultProvider: "clawai",
  unrunnable: [],
  degraded: false,
  providers: [
    { id: "clawai", label: "ClawBox AI", state: "connected", isDefault: true, section: "ai", enabled: true },
    { id: "openai", label: "OpenAI GPT", state: "disconnected", isDefault: false, section: "ai", enabled: true },
    { id: "anthropic", label: "Anthropic Claude", state: "connected", isDefault: false, section: "ai", enabled: true },
    { id: "google", label: "Google Gemini", state: "disconnected", isDefault: false, section: "ai", enabled: true },
    { id: "openrouter", label: "OpenRouter", state: "disconnected", isDefault: false, section: "ai", enabled: true },
  ],
};

/** Exactly what Settings → AI Models hands the panel. */
const SETTINGS_PROVIDER_IDS = ["clawai", "openai", "anthropic", "google", "openrouter"];

function stubFetch(status: unknown = summary) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    if (url.includes("/setup-api/providers/status")) {
      return { ok: true, json: async () => status };
    }
    if (url.includes("/setup-api/ai-models/oauth/providers")) {
      return { ok: true, json: async () => ({ providers: [] }) };
    }
    return { ok: true, json: async () => ({}) };
  }));
}

function renderPanel(props: Record<string, unknown> = {}) {
  return render(
    <AIModelsStep
      embedded
      providerIds={SETTINGS_PROVIDER_IDS}
      defaultProviderId="clawai"
      currentProviderId="clawai"
      currentModel="deepseek-v4-flash"
      title="Connect AI Provider"
      description="Choose the primary AI service"
      {...props}
    />,
  );
}

/** From the page of the selected AI to the list of them all. */
async function expandCatalogue(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("button", { name: "Choose another" }));
  return screen.findByRole("list", { name: "AI Provider" });
}

describe("OpenClaw AI provider panel — Hermes treatment", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    stubFetch();
  });

  it("opens on the page of the AI in use, with its connection, and no second account of what is the default", async () => {
    renderPanel();
    const page = await screen.findByTestId("ai-connect-clawai");
    expect(within(page).getByRole("heading", { name: "ClawBox AI" })).toBeInTheDocument();
    expect(await within(page).findByText("Connected")).toBeInTheDocument();
    // Settings says it once, at the top of the AI page.
    expect(screen.queryByTestId("provider-default-hero")).not.toBeInTheDocument();
  });

  it("gives every row a connection word, never a bare dot", async () => {
    renderPanel();
    const list = await expandCatalogue();
    expect(within(list).getAllByRole("button")).toHaveLength(SETTINGS_PROVIDER_IDS.length);
    await waitFor(() => expect(within(list).getAllByText("Connected")).toHaveLength(2));
    expect(within(list).getAllByText("Not connected")).toHaveLength(3);
  });

  it("keeps the provider catalogue as it is: ids, order and names", async () => {
    renderPanel();
    const list = await expandCatalogue();
    expect(within(list).getAllByRole("button").map((r) => r.dataset.testid)).toEqual(SETTINGS_PROVIDER_IDS.map((id) => `provider-pick-${id}`));
    for (const label of ["ClawBox AI", "OpenAI GPT", "Anthropic Claude", "Google Gemini", "OpenRouter"]) {
      expect(within(list).getByText(label)).toBeInTheDocument();
    }
  });

  it("never writes a default from a row click — OpenClaw selection stays inert", async () => {
    renderPanel();
    fireEvent.click(within(await expandCatalogue()).getByTestId("provider-pick-anthropic"));

    expect(await screen.findByTestId("ai-connect-anthropic")).toBeInTheDocument();
    const calls = vi.mocked(fetch).mock.calls.map(([input]) => String(input));
    expect(calls.some((u) => u.includes("/setup-api/providers/default"))).toBe(false);
  });

  it("degrades to the plain list when the status endpoint cannot answer", async () => {
    vi.unstubAllGlobals();
    stubFetch({ nonsense: true });
    renderPanel();

    expect(within(await expandCatalogue()).getAllByRole("button")).toHaveLength(SETTINGS_PROVIDER_IDS.length);
  });
});
