import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@/tests/helpers/test-utils";
import AIModelsStep from "@/components/AIModelsStep";

/**
 * TASK-3422. One Claude sign-in for the whole box: a Claude account already on
 * the box's Anthropic account list serves the chat when the owner chooses
 * Claude in Settings, with no second sign-in — through the accounts card's own
 * `use_for_chat`. Offered only while the chat can run on the list and does not
 * yet; nothing moves until the owner presses it.
 */

vi.mock("@/lib/wait-for-gateway", () => ({
  GATEWAY_BACK_WAIT_MS: 180_000,
  waitForGatewayAfterRestart: vi.fn(async () => true),
}));

vi.mock("@/lib/i18n", () => ({
  useT: () => ({
    t: (key: string, vars?: Record<string, string>) => (vars?.label ? `${key}:${vars.label}` : key),
  }),
  I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock("@/hooks/useOllamaModels", () => ({
  useOllamaModels: () => ({
    ollamaRunning: true, ollamaModels: [], ollamaSearch: "", ollamaSearchResults: [], ollamaSearching: false,
    ollamaPulling: false, ollamaPullProgress: null, ollamaSaving: false, checkOllamaStatus: vi.fn(),
    handleOllamaSearchChange: vi.fn(), pullOllamaModel: vi.fn(), saveOllamaConfig: vi.fn(),
    deleteOllamaModel: vi.fn(), formatOllamaBytes: vi.fn((bytes: number) => `${bytes}`), clearSearch: vi.fn(),
  }),
}));

vi.mock("@/hooks/useLlamaCppModels", () => ({
  useLlamaCppModels: () => ({
    llamaCppRunning: false, llamaCppInstalled: true, llamaCppModels: [], llamaCppEndpoint: "http://127.0.0.1:8080/v1",
    llamaCppSaving: false, llamaCppProgress: null, checkLlamaCppStatus: vi.fn(), saveLlamaCppConfig: vi.fn(),
  }),
}));

interface Pool {
  accounts: { id: string; label: string; kind: string; status: string; active: boolean }[];
  gateway: { following: boolean; available: boolean };
}

const CONTACT = { id: "aaaaaaaa", label: "Contact", kind: "oauth", status: "ok", active: true };

function stubBox(pool: Pool) {
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      if (url === "/setup-api/anthropic/accounts") return json({ ...pool, gateway: { ...pool.gateway, following: true } });
      return json({ url: "https://claude.ai/oauth/authorize?x=1" });
    }
    if (url.includes("/setup-api/ai-models/oauth/providers")) return json({ providers: ["anthropic"] });
    if (url === "/setup-api/anthropic/accounts") return json(pool);
    return json({});
  }));
  return posts;
}

async function chooseAnthropic(onConfigured = vi.fn()) {
  const utils = render(
    <AIModelsStep embedded providerIds={["clawai", "openai", "anthropic"]} defaultProviderId="clawai" onConfigured={onConfigured} />,
  );
  await waitFor(() => expect(fetch).toHaveBeenCalledWith("/setup-api/ai-models/oauth/providers"));
  const more = utils.queryByRole("button", { name: /ai\.showMore/i });
  if (more) fireEvent.click(more);
  fireEvent.click(utils.getByRole("radio", { name: /Anthropic/i }));
  return utils;
}

describe("AIModelsStep — Claude for the chat from the box's account list", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("offers the list's account and puts the chat on it with no sign-in", async () => {
    const posts = stubBox({ accounts: [CONTACT], gateway: { following: false, available: true } });
    const onConfigured = vi.fn();
    const utils = await chooseAnthropic(onConfigured);

    const button = await utils.findByRole("button", { name: "settings.anthropicAccounts.chatFromList:Contact" });
    // Nothing moved by itself: no write until the owner presses it.
    expect(posts).toEqual([]);
    fireEvent.click(button);

    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ url: "/setup-api/anthropic/accounts", body: { action: "use_for_chat" } });
    // No sign-in was started, and no credential travelled.
    expect(posts.some((p) => p.url.includes("/oauth/"))).toBe(false);
    await waitFor(() => expect(onConfigured).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  });

  it("offers nothing where the chat cannot run on the list, already does, or the list has no usable Claude account", async () => {
    for (const pool of [
      { accounts: [CONTACT], gateway: { following: false, available: false } },
      { accounts: [CONTACT], gateway: { following: true, available: true } },
      { accounts: [{ ...CONTACT, status: "revoked" }, { ...CONTACT, id: "bbbbbbbb", kind: "api_key" }], gateway: { following: false, available: true } },
    ]) {
      stubBox(pool);
      const utils = await chooseAnthropic();
      await waitFor(() => expect(fetch).toHaveBeenCalledWith("/setup-api/anthropic/accounts", { cache: "no-store" }));
      // The pool's answer applied (its body read, the state set) before absence is judged.
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
      // The sign-in is still there, and no offer beside it.
      expect(await utils.findByText("ai.anthropicConnect")).toBeInTheDocument();
      expect(utils.queryByTestId("ai-anthropic-use-list-account")).toBeNull();
      utils.unmount();
    }
  });
});
