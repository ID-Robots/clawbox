/**
 * Settings → Local AI → App keys (TASK-3509, src/components/local-ai/AppKeysCard.tsx):
 * every app with a key to the box's local AI, its use, and a Revoke behind a
 * second tap that posts to the one route and reads the list again.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import { I18nProvider } from "@/lib/i18n";
import AppKeysCard from "@/components/local-ai/AppKeysCard";

type Row = {
  app: string;
  name: string;
  createdAt: string;
  revokedAt: string | null;
  usage: { requests: number; promptTokens: number; completionTokens: number; lastUsedAt: string | null };
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function stubRoute(rows: Row[], revokeAnswer?: () => Response) {
  const posts: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url !== "/setup-api/local-ai/app-keys") return json({ error: "unexpected" }, 404);
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { app: string };
      posts.push(body);
      if (revokeAnswer) return revokeAnswer();
      const row = rows.find((r) => r.app === body.app);
      if (row) row.revokedAt = "2026-12-15T10:00:00.000Z";
      return json({ ok: true });
    }
    return json({ apps: rows });
  }));
  return posts;
}

/** Rendered, with the English table loaded (the provider loads it after mount). */
async function renderCard() {
  render(<I18nProvider><AppKeysCard /></I18nProvider>);
  await screen.findByText("Which apps use it");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AppKeysCard", () => {
  it("lists each app with its requests, tokens, last use and status", async () => {
    stubRoute([
      { app: "notes", name: "Notes", createdAt: "2026-12-01T09:00:00.000Z", revokedAt: null, usage: { requests: 12, promptTokens: 340, completionTokens: 1200, lastUsedAt: "2026-12-14T18:30:00.000Z" } },
      { app: "old-game", name: "Old Game", createdAt: "2026-11-01T09:00:00.000Z", revokedAt: "2026-12-02T09:00:00.000Z", usage: { requests: 0, promptTokens: 0, completionTokens: 0, lastUsedAt: null } },
    ]);
    await renderCard();
    const notes = await screen.findByTestId("local-ai-app-key-notes");
    expect(notes.textContent).toContain("Notes");
    expect(notes.textContent).toContain("Requests: 12");
    expect(notes.textContent).toContain("340 in, 1,200 out");
    expect(notes.textContent).toContain("Last used");
    expect(screen.getByTestId("local-ai-app-key-status-notes").textContent).toBe("Active");

    const old = screen.getByTestId("local-ai-app-key-old-game");
    expect(old.textContent).toContain("Not used yet");
    expect(screen.getByTestId("local-ai-app-key-status-old-game").textContent).toBe("Revoked");
    // A revoked key has nothing left to revoke.
    expect(screen.queryByTestId("local-ai-app-key-revoke-old-game")).toBeNull();
  });

  it("says so when no app has a key", async () => {
    stubRoute([]);
    await renderCard();
    expect((await screen.findByTestId("local-ai-app-keys-empty")).textContent).toContain("No app has a key yet");
  });

  it("revokes only after the second tap, then shows the key revoked", async () => {
    const posts = stubRoute([
      { app: "notes", name: "Notes", createdAt: "2026-12-01T09:00:00.000Z", revokedAt: null, usage: { requests: 1, promptTokens: 1, completionTokens: 1, lastUsedAt: null } },
    ]);
    await renderCard();
    fireEvent.click(await screen.findByTestId("local-ai-app-key-revoke-notes"));
    expect(posts).toHaveLength(0);
    expect(screen.getByTestId("local-ai-app-key-notes").textContent).toContain("This key for Notes will stop working, and Notes will not get a new key.");

    fireEvent.click(screen.getByTestId("local-ai-app-key-revoke-confirm-notes"));
    await waitFor(() => expect(screen.getByTestId("local-ai-app-key-status-notes").textContent).toBe("Revoked"));
    expect(posts).toEqual([{ action: "revoke", app: "notes" }]);
    expect(screen.queryByTestId("local-ai-app-key-revoke-notes")).toBeNull();
  });

  it("tells a user who is not the owner that only the owner can revoke", async () => {
    stubRoute(
      [{ app: "notes", name: "Notes", createdAt: "2026-12-01T09:00:00.000Z", revokedAt: null, usage: { requests: 0, promptTokens: 0, completionTokens: 0, lastUsedAt: null } }],
      () => json({ code: "owner_only" }, 403),
    );
    await renderCard();
    fireEvent.click(await screen.findByTestId("local-ai-app-key-revoke-notes"));
    fireEvent.click(screen.getByTestId("local-ai-app-key-revoke-confirm-notes"));
    expect((await screen.findByTestId("local-ai-app-keys-failure")).textContent).toContain("Only the box owner");
    // Nothing was taken back: the question still stands on the row.
    expect(screen.getByTestId("local-ai-app-key-revoke-confirm-notes")).toBeTruthy();
  });
});
