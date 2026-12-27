/**
 * The Anthropic accounts card, in German (TASK-902).
 *
 * A re-authentication with the WRONG Claude account is refused by the pool
 * (`wrong_account`, `duplicate`), and the route sends the facts of it beside an
 * English sentence. The card says it in the owner's language. An English line
 * in a German panel was what the visual pass saw. Any other refusal still shows
 * the route's own sentence. The armed Remove button is named for what it does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import AnthropicAccountsCard from "@/components/AnthropicAccountsCard";

const GERMAN = translations.de as Record<string, string>;

vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n")>()),
  useT: () => ({
    locale: "de",
    localeResolved: true,
    setLocale: () => {},
    t: (key: string, params?: Record<string, string | number>) => {
      let text = GERMAN[key] ?? key;
      for (const [k, v] of Object.entries(params ?? {})) text = text.replaceAll(`{${k}}`, String(v));
      return text;
    },
  }),
}));

const WORK = "aaaaaaaa";
const VIEW = {
  accounts: [
    { id: WORK, label: "Work Max", email: "work@example.com", kind: "oauth", status: "ok", limitedUntil: null, priority: 1, active: true },
    { id: "bbbbbbbb", label: "Personal Max", email: "me@example.com", kind: "oauth", status: "ok", limitedUntil: null, priority: 2, active: false },
  ],
  health: { total: 2, healthy: 2, limited: 0, allLimited: false, nextResetAt: null },
  activeAccountId: WORK,
  loginAvailable: false,
};
const SERVER_SENTENCE = "An English sentence the German panel must not show.";

let refusal: { status: number; body: Record<string, unknown> };

function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
  refusal = {
    status: 409,
    body: { error: SERVER_SENTENCE, code: "wrong_account", details: { signedIn: "stranger@example.org", expected: "work@example.com", label: "Work Max" } },
  };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/setup-api/ai-models/oauth/start")) return answer({ url: "https://claude.ai/oauth/authorize?code=true" });
    if (url.includes("/setup-api/ai-models/oauth/exchange")) return answer({ status: "complete" });
    if (url.includes("/setup-api/anthropic/accounts")) {
      if ((init?.method ?? "GET") === "GET") return answer(VIEW);
      return answer(refusal.body, refusal.status);
    }
    return answer({}, 404);
  }));
  vi.spyOn(window, "open").mockImplementation(() => null);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** What can be done with an account stands behind its three dots. */
async function pick(what: string): Promise<void> {
  fireEvent.click(await screen.findByTestId(`anthropic-account-menu-${WORK}`));
  fireEvent.click(await screen.findByTestId(`anthropic-account-${what}-${WORK}`));
}

/** Re-authenticate "Work Max": sign in, paste a code, Connect. Answers the alert's text. */
async function reauthenticate(): Promise<string> {
  render(<AnthropicAccountsCard />);
  await pick("reauth");
  fireEvent.click(await screen.findByTestId("anthropic-accounts-signin"));
  const code = await screen.findByLabelText(GERMAN["settings.anthropicAccounts.codePlaceholder"]);
  fireEvent.change(code, { target: { value: "code#state" } });
  fireEvent.click(await screen.findByRole("button", { name: GERMAN["settings.anthropicAccounts.connect"] }));
  return (await screen.findByTestId("anthropic-accounts-error")).querySelector("p")?.textContent ?? "";
}

describe("a re-authentication refused as another Claude account, in German", () => {
  it("says which account signed in and which one this is, in German, not the route's English", async () => {
    const text = await reauthenticate();
    expect(text).toBe("Diese Anmeldung gehört zu stranger@example.org, nicht zu work@example.com. Melden Sie sich als work@example.com an, um Work Max zu erneuern, oder verbinden Sie stranger@example.org als eigenes Konto.");
    expect(text).not.toContain(SERVER_SENTENCE);
  });

  it("says the sign-in is already on the list, in German", async () => {
    refusal.body = { error: SERVER_SENTENCE, code: "duplicate", details: { signedIn: "me@example.com", label: "Personal Max" } };
    expect(await reauthenticate()).toBe("Diese Anmeldung gehört zu me@example.com, das bereits als Personal Max in der Liste steht.");
  });

  it("keeps the route's own sentence for any other refusal, or one without its facts", async () => {
    refusal = { status: 503, body: { error: "The store would not write.", code: "store_unavailable" } };
    expect(await reauthenticate()).toBe("The store would not write.");
  });

  it("tells the owner up front to sign in with the SAME account", async () => {
    render(<AnthropicAccountsCard />);
    await pick("reauth");
    expect(await screen.findByText(GERMAN["settings.anthropicAccounts.stepSignInReauth"])).toBeTruthy();
    expect(screen.queryByText(GERMAN["settings.anthropicAccounts.stepSignIn"])).toBeNull();
  });
});

describe("Remove", () => {
  it("asks on the account itself first, naming it, and Cancel takes the question away", async () => {
    render(<AnthropicAccountsCard />);
    const posted = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST");
    await pick("remove");
    const confirm = await screen.findByTestId(`anthropic-account-remove-confirm-${WORK}`);
    expect(confirm).toBeTruthy();
    expect(posted()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: GERMAN["settings.anthropicAccounts.cancel"] }));
    expect(screen.queryByTestId(`anthropic-account-remove-confirm-${WORK}`)).toBeNull();
    await pick("remove");
    fireEvent.click(await screen.findByTestId(`anthropic-account-remove-confirm-${WORK}`));
    await waitFor(() => expect(posted()).toHaveLength(1));
  });

  it("takes the keyboard to the question, and back to the menu on Cancel", async () => {
    render(<AnthropicAccountsCard />);
    await pick("remove");
    await screen.findByTestId(`anthropic-account-remove-confirm-${WORK}`);
    const cancel = screen.getByRole("button", { name: GERMAN["settings.anthropicAccounts.cancel"] });
    expect(cancel).toHaveFocus();
    fireEvent.click(cancel);
    expect(screen.getByTestId(`anthropic-account-menu-${WORK}`)).toHaveFocus();
  });
});
