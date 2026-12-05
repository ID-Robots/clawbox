/**
 * The desktop's side of a trial VM (TASK-3117, src/lib/trial-client.ts): a
 * browser the trial link never signed in asks the box nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimTrialPasswordPrompt, fetchTrialPasswordPending, trialDesktopFirstRender } from "@/lib/trial-client";

let jar: Map<string, string>;
let session: Map<string, string>;
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  jar = new Map();
  session = new Map();
  vi.stubGlobal("document", {
    get cookie() {
      return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(line: string) {
      const [pair, ...attrs] = line.split(";");
      const [name, value] = pair.split("=");
      if (attrs.some((a) => a.trim().toLowerCase() === "max-age=0")) jar.delete(name.trim());
      else jar.set(name.trim(), value);
    },
  });
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => session.get(k) ?? null,
    setItem: (k: string, v: string) => void session.set(k, v),
  });
  fetchMock.mockReset().mockImplementation(async (url) =>
    String(url) === "/setup-api/trial"
      ? new Response(JSON.stringify({ trial: true, passwordPending: true }), { status: 200 })
      : new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe("trialDesktopFirstRender", () => {
  it("asks nothing in a browser the trial link never signed in", async () => {
    jar.set("other", "x");
    await expect(trialDesktopFirstRender()).resolves.toBe(false);
    await expect(fetchTrialPasswordPending()).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports the first desktop once, and says the owner has a password to choose", async () => {
    jar.set("clawbox_trial", "1");
    jar.set("clawbox_trial_journey", "1");
    await expect(trialDesktopFirstRender()).resolves.toBe(true);
    const journeys = fetchMock.mock.calls.filter(([url]) => url === "/setup-api/trial/journey");
    expect(journeys).toHaveLength(1);
    expect(JSON.parse(String(journeys[0][1]?.body))).toEqual({ event: "desktop" });
    expect(jar.has("clawbox_trial_journey")).toBe(false);

    await expect(trialDesktopFirstRender()).resolves.toBe(true);
    expect(fetchMock.mock.calls.filter(([url]) => url === "/setup-api/trial/journey")).toHaveLength(1);
  });

  it("prompts once per browser session", () => {
    expect(claimTrialPasswordPrompt()).toBe(true);
    expect(claimTrialPasswordPrompt()).toBe(false);
  });

  it("stops asking once the owner has a password of their own", async () => {
    jar.set("clawbox_trial", "1");
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ trial: true, passwordPending: false }), { status: 200 }));
    await expect(trialDesktopFirstRender()).resolves.toBe(false);
    expect(jar.has("clawbox_trial")).toBe(false);
    await expect(fetchTrialPasswordPending()).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("prompts for nothing when the box cannot answer", async () => {
    jar.set("clawbox_trial", "1");
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    await expect(fetchTrialPasswordPending()).resolves.toBe(false);
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 404 }));
    await expect(fetchTrialPasswordPending()).resolves.toBe(false);
    expect(jar.has("clawbox_trial")).toBe(true);
  });
});
