import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@/tests/helpers/test-utils";
import SystemUpdateApp from "@/components/SystemUpdateApp";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

// TASK-3179: a trial VM is never updated in place (the pool rolls out new
// images), so System Update says so and offers no button that starts or
// retries a run — also over a failed run the box still holds.

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as unknown as Response;
}

const FAILED_STATE = {
  phase: "failed",
  currentStepIndex: -1,
  error: "fatal: pack has 2 unresolved deltas",
  steps: [
    { id: "bootstrap_updater", label: "Refreshing updater scripts", status: "failed", error: "fatal: pack has 2 unresolved deltas" },
  ],
};

describe("SystemUpdateApp on a trial box", () => {
  let me: Record<string, unknown>;
  let status: unknown;
  let runCalls: number;

  beforeEach(() => {
    _resetSessionUserForTest();
    runCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/setup-api/users/me")) return jsonResponse(me);
        if (url.includes("/setup-api/update/versions")) {
          return jsonResponse({
            clawbox: { current: "4.4.1", target: "4.4.2", updateAvailable: true },
            openclaw: { current: "2026.12.2", target: "2026.12.2", updateAvailable: false },
          });
        }
        if (url.includes("/setup-api/system/update-branch")) return jsonResponse({ branch: "main" });
        if (url.includes("/setup-api/update/status")) return jsonResponse(status);
        if (url.includes("/setup-api/update/run")) {
          runCalls++;
          return jsonResponse({ started: true });
        }
        return jsonResponse({});
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    _resetSessionUserForTest();
  });

  it("says ClawBox keeps it up to date and offers no update, retry or advanced options", async () => {
    me = { username: "owner", isOwner: true, trial: true };
    status = FAILED_STATE;
    const { findByText, queryByRole, queryByText } = render(<SystemUpdateApp />);

    await findByText("Kept up to date by ClawBox");
    await findByText("This trial ClawBox is kept up to date by ClawBox, so there is nothing to update here.");
    expect(queryByText("Update failed")).toBeNull();
    for (const name of [/Update everything/, /Try again/, /Retry/, /Resume/, /Advanced options/, /^Update$/]) {
      expect(queryByRole("button", { name })).toBeNull();
    }
    expect(runCalls).toBe(0);
  });

  it("is unchanged on a box that is not a trial", async () => {
    me = { username: "owner", isOwner: true };
    status = { phase: "idle", steps: [] };
    const { findByRole, queryByText } = render(<SystemUpdateApp />);

    await findByRole("button", { name: "Update everything" });
    await waitFor(() => expect(queryByText("Kept up to date by ClawBox")).toBeNull());
  });
});
