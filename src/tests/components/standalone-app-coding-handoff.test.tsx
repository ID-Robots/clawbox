// @vitest-environment jsdom
/**
 * `/app/coding?decision=…` (or `?run=…`, `?team=…`) — where a tap on a phone
 * notification lands (public/push-sw.js, TASK-3704). The standalone page
 * (`src/app/app/[id]/page.tsx`) hands the named item to the Coding Agent on
 * mount, and again when the push worker posts the address of a tap to a
 * window that already shows it. One item only: decision before run before
 * team, and an id not of its shape is never handed over.
 *
 * The Coding Agent is stubbed: its reading side of the handoff is
 * ui-events-coding-team.test.ts's and the app's own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type React from "react";
import { act, render, screen } from "@/tests/helpers/test-utils";

const handoff = vi.hoisted(() => ({ decision: vi.fn(), run: vi.fn(), team: vi.fn() }));
vi.mock("@/lib/ui-events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ui-events")>()),
  handoffCodingDecision: handoff.decision,
  handoffCodingRun: handoff.run,
  handoffCodingTeam: handoff.team,
}));
vi.mock("next/navigation", () => ({ useParams: () => ({ id: "coding" }) }));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/lib/client-harness", () => ({ fetchHarness: vi.fn(async () => ({ active: "openclaw" })) }));
vi.mock("@/components/CodingAgentApp", () => ({ default: () => <div data-testid="coding-app" /> }));

import StandaloneAppPage from "@/app/app/[id]/page";

/** What the page handed over, by kind. */
const handed = () => ({ decision: handoff.decision.mock.calls, run: handoff.run.mock.calls, team: handoff.team.mock.calls });
const NONE = { decision: [], run: [], team: [] };

/** The push worker's side of `navigator.serviceWorker`: the page listens on it for a tap's address. */
let worker: EventTarget;

/** A message from the push worker, as a notification tap posts it. */
const post = (data: unknown) => act(() => { worker.dispatchEvent(new MessageEvent("message", { data })); });

async function open(search: string) {
  window.history.pushState({}, "", `/app/coding${search}`);
  render(<StandaloneAppPage />);
  await screen.findByTestId("coding-app", {}, { timeout: 5000 });
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}) })));
  worker = new EventTarget();
  Object.defineProperty(navigator, "serviceWorker", { value: worker, configurable: true });
  handoff.decision.mockClear();
  handoff.run.mockClear();
  handoff.team.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  window.history.pushState({}, "", "/");
});

describe("/app/coding with an item in the address", () => {
  it.each([
    ["?decision=dec-k3x9q2ab", { ...NONE, decision: [["dec-k3x9q2ab"]] }],
    ["?run=run-k3x9q2ab", { ...NONE, run: [["run-k3x9q2ab"]] }],
    ["?team=team-k3x9q2ab", { ...NONE, team: [["team-k3x9q2ab"]] }],
  ])("%s hands that item over", async (search, want) => {
    await open(search);
    expect(handed()).toEqual(want);
  });

  it.each([
    ["?team=team-k3x9q2ab&run=run-k3x9q2ab&decision=dec-k3x9q2ab", { ...NONE, decision: [["dec-k3x9q2ab"]] }],
    ["?team=team-k3x9q2ab&run=run-k3x9q2ab", { ...NONE, run: [["run-k3x9q2ab"]] }],
  ])("one item only, decision before run before team: %s", async (search, want) => {
    await open(search);
    expect(handed()).toEqual(want);
  });

  it.each([
    ["?run=../x", NONE],
    ["?decision=dec-K3X9Q2AB&team=team-1", NONE],
    ["?run=run-k3x9q2ab%2F..", NONE],
    // A malformed id is no id: the next kind is still read.
    ["?decision=../x&run=run-k3x9q2ab", { ...NONE, run: [["run-k3x9q2ab"]] }],
  ])("an id not of its shape is ignored: %s", async (search, want) => {
    await open(search);
    expect(handed()).toEqual(want);
    // The page is listening (a good tap still lands): nothing above was missed, it was refused.
    await post({ type: "clawbox-push-open", url: "/app/coding?team=team-zzzzzzzz" });
    expect(handed()).toEqual({ ...want, team: [...want.team, ["team-zzzzzzzz"]] });
  });
});

describe("a tap posted to a window already on /app/coding", () => {

  it("hands over the item of the tap's address", async () => {
    await open("");
    expect(handed()).toEqual(NONE);
    await post({ type: "clawbox-push-open", url: "/app/coding?run=run-k3x9q2ab" });
    expect(handed()).toEqual({ ...NONE, run: [["run-k3x9q2ab"]] });
    await post({ type: "clawbox-push-open", url: `${window.location.origin}/app/coding?decision=dec-k3x9q2ab` });
    expect(handed()).toEqual({ ...NONE, run: [["run-k3x9q2ab"]], decision: [["dec-k3x9q2ab"]] });
  });

  it("ignores a message of another type, one without an address, and a malformed id", async () => {
    await open("");
    await post({ type: "something-else", url: "/app/coding?run=run-k3x9q2ab" });
    await post({ type: "clawbox-push-open" });
    await post({ type: "clawbox-push-open", url: "/app/coding?team=../x" });
    await post(null);
    expect(handed()).toEqual(NONE);
    await post({ type: "clawbox-push-open", url: "/app/coding?team=team-zzzzzzzz" });
    expect(handed()).toEqual({ ...NONE, team: [["team-zzzzzzzz"]] });
  });
});
