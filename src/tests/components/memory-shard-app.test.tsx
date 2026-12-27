import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import MemoryShardApp from "@/components/MemoryShardApp";
import { I18nProvider } from "@/lib/i18n";

/**
 * TASK-398, added UI scope, on the surface the owner actually uses — now its
 * own window. These are the memory-index assertions that used to drive
 * ClawKeepApp, mounted on Memory Shard instead: the routes, the copy and the
 * controls are the same, only the window changed.
 *
 * The point of the panel is that a customer can see whether their notes are
 * embedded on the box or in somebody's cloud, and can reindex without SSH.
 */

/**
 * `I18nProvider` loads its catalogue through a dynamic import, so the first
 * mount in this file pays for that before a single translated word is on
 * screen — and every assertion here is about words. Vitest's five-second
 * default is what that lands under on a loaded six-core box, which is how the
 * suite's first two tests came to be the only ones that ever failed. The
 * `chat-approval-card-batch` precedent: raise it for the file rather than
 * sprinkle per-test overrides on whichever test happens to run first.
 */
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const LOCAL_MEMORY = {
  available: true,
  provider: "ollama",
  model: "qwen3-embedding:0.6b",
  location: "local",
  health: "healthy",
  semanticAvailable: true,
  indexIdentity: "valid",
  fingerprint: "a1b2c3d4e5f6",
  sourceCount: 2,
  files: 41,
  chunks: 318,
  vectors: 318,
  pendingFiles: 0,
  failedItems: 0,
  dirty: false,
  indexBytes: 4_194_304,
  error: "",
  run: { status: "idle", mode: "", trigger: "", startedAtMs: 0, finishedAtMs: 0, durationMs: 0, error: "" },
  schedule: { enabled: false, frequency: "daily", timeOfDay: "03:00", weekday: 0 },
  nextRunAtMs: 0,
  // The app shows the SETUP WIZARD until the owner has been through it, so a
  // fixture describing an already-configured box has to say so — otherwise
  // every test below would be looking at the wizard rather than the index card
  // it means to exercise. The wizard's own behaviour is covered by
  // memory-shard-wizard.test.tsx.
  enabled: true,
  setupComplete: true,
};

let memory: Record<string, unknown> = { ...LOCAL_MEMORY };
let indexCalls: unknown[] = [];
let scheduleCalls: unknown[] = [];
let enableCalls: unknown[] = [];
let resetCalls = 0;
let indexStatus = 200;
let indexRefusalKind: string | null = null;
/** The index request never gets an answer: a tunnel dropped it while the box was still working on it. */
let indexDrops = false;
/** ...and by then the box has the pass on record as going. */
let indexDropsWithRunOnRecord = false;
/** ...or as already finished. */
let indexDropsWithRunFinished = false;
// A promise a POST/PUT waits on before answering — never resolved when a test
// needs the request to stay in flight.
let indexGate: Promise<void> | null = null;
let scheduleGate: Promise<void> | null = null;
/** The same, for the status read the window opens with. */
let statusGate: Promise<void> | null = null;
/** The desktop's language, as the preferences route reports it. */
let uiLanguage = "en";

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const ok = (json: unknown, status = 200) => ({ ok: status < 400, status, json: async () => json });
    if (url.includes("/setup-api/clawkeep/memory/index")) {
      indexCalls.push(JSON.parse(String(init?.body ?? "{}")));
      if (indexGate) await indexGate;
      if (indexDrops) {
        if (indexDropsWithRunOnRecord) {
          memory = { ...memory, run: { status: "running", mode: "full", trigger: "manual", startedAtMs: Date.now(), finishedAtMs: 0, durationMs: 0, error: "" } };
        }
        if (indexDropsWithRunFinished) {
          const at = Date.now();
          memory = { ...memory, run: { status: "succeeded", mode: "full", trigger: "manual", startedAtMs: at - 2_000, finishedAtMs: at, durationMs: 2_000, error: "" } };
        }
        throw new TypeError("Failed to fetch");
      }
      if (indexStatus === 409 && indexRefusalKind) return ok({ error: "no", kind: indexRefusalKind }, 409);
      return ok({ accepted: indexStatus === 200, run: memory.run, status: memory }, indexStatus);
    }
    if (url.includes("/setup-api/clawkeep/memory/schedule")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      scheduleCalls.push(body);
      if (scheduleGate) await scheduleGate;
      return ok({ schedule: body, nextRunAtMs: Date.now() + 3_600_000 });
    }
    if (url.includes("/setup-api/clawkeep/memory/enable")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { enabled?: boolean };
      enableCalls.push(body);
      // The route answers the state as it stands after the write, and the
      // window is expected to adopt THAT rather than what was clicked.
      memory = { ...memory, enabled: body.enabled };
      return ok({ enabled: body.enabled, setupComplete: memory.setupComplete });
    }
    if (url.includes("/setup-api/clawkeep/memory/reset")) {
      resetCalls += 1;
      memory = { ...memory, enabled: false, setupComplete: false };
      return ok({ enabled: false, setupComplete: false });
    }
    if (url.includes("/setup-api/clawkeep/memory")) {
      if (statusGate) await statusGate;
      return ok(memory);
    }
    // How the desktop's language reaches `I18nProvider`. English unless a test
    // says otherwise, which is what every other case here assumes.
    if (url.startsWith("/setup-api/preferences")) return ok({ ui_language: uiLanguage });
    return ok({});
  }));
}

function mount() {
  return render(<I18nProvider><MemoryShardApp /></I18nProvider>);
}

/** The numbers and the big repair are one press away from the page. */
const openDetails = () => fireEvent.click(screen.getByTestId("memory-shard-details-open"));
const askFull = async () => {
  fireEvent.click(await screen.findByTestId("memory-shard-details-open"));
  fireEvent.click(screen.getByTestId("memory-shard-full-reindex"));
};

describe("the Memory Shard app", () => {
  beforeEach(() => {
    memory = { ...LOCAL_MEMORY };
    indexCalls = [];
    scheduleCalls = [];
    enableCalls = [];
    resetCalls = 0;
    indexStatus = 200;
    indexRefusalKind = null;
    indexDrops = false;
    indexDropsWithRunOnRecord = false;
    indexDropsWithRunFinished = false;
    indexGate = null;
    scheduleGate = null;
    statusGate = null;
    uiLanguage = "en";
    installFetch();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("says out loud that the embedding is happening on the device", async () => {
    mount();
    // The privacy claim is the feature. If this reads "Cloud" on a local
    // embedder, or reads nothing, the panel is worse than not shipping it.
    // This file runs beside 500 others on a six-core Jetson: the default
    // one-second wait was the only thing that ever failed here, and only
    // under that load. Five seconds went the same way once this suite grew a
    // second page of tests — it is the FIRST mount that pays for the i18n
    // catalogue's dynamic import, so this one assertion carries the whole
    // file's cold start.
    expect(await screen.findByText("on this box", {}, { timeout: 15_000 })).toBeTruthy();
    // The state is the page's first sentence; the model's name is for whoever helps, one press away.
    expect(screen.getByTestId("memory-shard-hero").getAttribute("data-tone")).toBe("good");
    expect(screen.getByText("Knows 41 files")).toBeTruthy();
    openDetails();
    expect(screen.getByText("qwen3-embedding:0.6b")).toBeTruthy();
  });

  it("opens the setup wizard on a box whose owner has not been through it", async () => {
    memory = { ...LOCAL_MEMORY, enabled: false, setupComplete: false };
    mount();
    expect(await screen.findByTestId("memory-shard-wizard")).toBeTruthy();
    // The wizard REPLACES the card: an index card underneath it would invite
    // "Index now" on a box with no embedding model yet.
    expect(screen.queryByRole("button", { name: "Look for new files" })).toBeNull();
  });

  it("does not put a configured owner in front of onboarding when the status carries no flag", async () => {
    // The e2e mock's `{}` again, and a server mid-restart answers the same way.
    // A missing `setupComplete` says nothing about setup: only an explicit
    // false opens the wizard, so the page stays and says there is no answer yet.
    memory = {} as Record<string, unknown>;
    mount();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(await screen.findByText(/does not answer about its memory/)).toBeTruthy();
    expect(screen.queryByTestId("memory-shard-wizard")).toBeNull();
  });

  it("says that there is no answer when the route answers something else, rather than throwing", async () => {
    // Exactly what the e2e mock does: any unrecognised /setup-api/* path is
    // answered `{}` with HTTP 200. That used to be adopted as a status, and
    // the first render read `status.run.status` off undefined and threw —
    // back then it took the whole ClawKeep window down. Now that the panel is
    // the window, the rule is the same: an answer it does not recognise is
    // ignored, not rendered.
    memory = {} as Record<string, unknown>;
    mount();
    expect(screen.getByTestId("memory-shard-app")).toBeTruthy();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    // Awaited: the copy arrives with the locale's chunk, a moment after mount.
    expect(await screen.findByText(/does not answer about its memory/)).toBeTruthy();
  });

  it("shows a cloud embedder as cloud", async () => {
    memory = { ...LOCAL_MEMORY, provider: "openai", model: "text-embedding-3-large", location: "cloud" };
    mount();
    expect(await screen.findByText("in the cloud")).toBeTruthy();
  });

  it("shows the index it actually has, not a spinner", async () => {
    mount();
    expect(await screen.findByText("Knows 41 files")).toBeTruthy();
    openDetails();
    expect(screen.getByText("318")).toBeTruthy();
    expect(screen.getByText("4.0 MB")).toBeTruthy();
    expect(screen.getByText(/a1b2c3d4e5f6/)).toBeTruthy();
  });

  it("runs an incremental index from the button, without a confirmation", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Look for new files" }));
    await waitFor(() => expect(indexCalls).toEqual([{ mode: "incremental" }]));
  });

  it("reads Indexing… from the click, not from the first status read that comes back", async () => {
    // A short pass is over before the status read after the click answers;
    // waiting for that read to flip the label meant no feedback for the whole
    // run and a flash of "Indexing…" once it was done.
    indexGate = new Promise(() => {});
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Look for new files" }));
    const button = await screen.findByRole("button", { name: "Looking…" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows who started the last run, what it did and how long it took", async () => {
    // Without these a scheduled pass was indistinguishable from a click, and
    // "Index now" on an empty index — which runs a full build — looked like
    // the incremental pass it was not.
    memory = {
      ...LOCAL_MEMORY,
      run: { status: "succeeded", mode: "full", trigger: "schedule", startedAtMs: Date.now() - 68_248, finishedAtMs: Date.now() - 60_000, durationMs: 8_248, error: "" },
    };
    mount();
    expect(await screen.findByText("1m ago")).toBeTruthy();
    openDetails();
    const line = screen.getByText(/8 s/);
    expect(line.textContent).toContain("by itself");
    expect(line.textContent).toContain("read everything");
  });

  it("says there is nothing to index yet on a box whose assistant has written no memory", async () => {
    // A stock box showed "Healthy" over six zeros and nothing else; the CLI's
    // own hint for that state carries a path, so the panel says it in its
    // own words instead.
    memory = { ...LOCAL_MEMORY, files: 0, chunks: 0, vectors: 0, pendingFiles: 0, sourceCount: 1, indexBytes: 131_072 };
    mount();
    expect(await screen.findByText(/Nothing to remember yet/)).toBeTruthy();
  });

  it("emphasises Full reindex when the index was built by another model", async () => {
    // The banner says "Run a full reindex" while "Index now" was the filled
    // primary and "Full reindex" the grey secondary: the advice and the
    // emphasised control pointed at two different buttons, and an incremental
    // pass leaves every chunk that another model embedded exactly where it is.
    memory = {
      ...LOCAL_MEMORY,
      health: "degraded",
      indexIdentity: "mismatched",
      error: "The index does not match the configured embedding model. Run a full reindex.",
      errorCode: "index_identity_mismatched",
    };
    mount();
    const full = await screen.findByTestId("memory-shard-full-reindex");
    // One main button a page, and it is the one the sentence asks for.
    expect(full.getAttribute("data-kind")).toBe("main");
    expect(screen.queryByTestId("memory-shard-index-now")).toBeNull();
  });

  it("leaves Index now as the emphasised action on an index that matches", async () => {
    mount();
    const incremental = await screen.findByTestId("memory-shard-index-now");
    expect(incremental.getAttribute("data-kind")).toBe("main");
    openDetails();
    expect(screen.getByTestId("memory-shard-full-reindex").getAttribute("data-kind")).not.toBe("main");
  });

  it("asks before a full reindex, and only sends it once confirmed", async () => {
    mount();
    await askFull();
    // A full reindex re-embeds everything on an 8 GB box. It must not be one
    // stray click away.
    expect(await screen.findByText("Read everything again?")).toBeTruthy();
    expect(indexCalls).toEqual([]);
    fireEvent.click(screen.getByTestId("memory-shard-full-confirm"));
    await waitFor(() => expect(indexCalls).toEqual([{ mode: "full" }]));
  });

  it("tells the customer when a run was declined because one is already going", async () => {
    indexStatus = 409;
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Look for new files" }));
    expect(await screen.findByText(/already looking through your files/)).toBeTruthy();
  });

  it("lets the customer dismiss that notice, since nothing else in this window clears it", async () => {
    indexStatus = 409;
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Look for new files" }));
    await screen.findByText(/already looking through your files/);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText(/already looking through your files/)).toBeNull();
  });

  it("saves the schedule the moment it is switched on, so it cannot be half-applied", async () => {
    mount();
    await screen.findByText("on this box");
    fireEvent.click(screen.getByLabelText("Look by itself"));
    await waitFor(() => expect(scheduleCalls).toEqual([
      { enabled: true, frequency: "daily", timeOfDay: "03:00", weekday: 0 },
    ]));
    // And the controls it gates appear, rather than staying hidden behind a
    // separate Save the user has to find.
    expect(await screen.findByLabelText("Time")).toBeTruthy();
  });

  it("does not save a half-typed time, so the field cannot jump under the user", async () => {
    // `<input type="time">` fires onChange while the value is still being
    // entered and reports an incomplete entry as "". Sent as-is, the server
    // sanitises it to 03:00 and the panel adopts that — the field jumps to a
    // time the customer never chose, mid-keystroke.
    memory = { ...LOCAL_MEMORY, schedule: { enabled: true, frequency: "daily", timeOfDay: "03:00", weekday: 0 } };
    mount();
    const time = await screen.findByLabelText("Time");
    fireEvent.change(time, { target: { value: "" } });
    await waitFor(() => expect((time as HTMLInputElement).value).toBe(""));
    expect(scheduleCalls).toEqual([]);

    fireEvent.change(time, { target: { value: "04:45" } });
    await waitFor(() => expect(scheduleCalls).toEqual([
      { enabled: true, frequency: "daily", timeOfDay: "04:45", weekday: 0 },
    ]));
  });

  it("keeps the saved time when another control is clicked mid-edit, rather than sending the half-typed one", async () => {
    // One Backspace in the time field leaves it at "". The toggle, Daily/Weekly
    // and the weekday buttons all spread the draft into their save, and a ""
    // in there came back from the server as 03:00 — the saved 21:45 was lost
    // to a click on "Daily".
    memory = { ...LOCAL_MEMORY, schedule: { enabled: true, frequency: "weekly", timeOfDay: "21:45", weekday: 3 } };
    mount();
    const time = await screen.findByLabelText("Time");
    fireEvent.change(time, { target: { value: "" } });
    await waitFor(() => expect((time as HTMLInputElement).value).toBe(""));
    fireEvent.click(screen.getByRole("button", { name: "Every day" }));
    await waitFor(() => expect(scheduleCalls).toEqual([
      { enabled: true, frequency: "daily", timeOfDay: "21:45", weekday: 3 },
    ]));
    // And the field snaps back to the time that is actually saved.
    await waitFor(() => expect((time as HTMLInputElement).value).toBe("21:45"));
  });

  it("never disables the schedule controls while a save is in flight, so focus and keystrokes survive it", async () => {
    // Chrome drops focus to <body> the moment the focused control is disabled:
    // in the time field that ate the rest of what was being typed, and after
    // Space on the toggle the next Tab started over from the shelf. jsdom does
    // not move focus, so the attribute is what is asserted.
    memory = { ...LOCAL_MEMORY, schedule: { enabled: true, frequency: "daily", timeOfDay: "03:00", weekday: 0 } };
    scheduleGate = new Promise(() => {});
    mount();
    const time = await screen.findByLabelText("Time");
    fireEvent.change(time, { target: { value: "04:45" } });
    await waitFor(() => expect(scheduleCalls).toHaveLength(1));
    expect((time as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Every day" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText("Look by itself") as HTMLButtonElement).disabled).toBe(false);
  });

  it("names the weekday picker as a group, since no single control owns that label", async () => {
    memory = { ...LOCAL_MEMORY, schedule: { enabled: true, frequency: "weekly", timeOfDay: "03:00", weekday: 2 } };
    mount();
    const group = await screen.findByRole("group", { name: "Day" });
    expect(group).toBeTruthy();
    // And the chosen day is announced as chosen, not merely coloured.
    expect(screen.getByRole("button", { name: "Tue" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Wed" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("shows the shard animation while the first status is still being read, rather than an empty window", async () => {
    // The status route shells out to the OpenClaw CLI and can take up to 90
    // seconds on a cold box. That used to be a blank column under a header,
    // which reads as an app that failed to open.
    let release = () => {};
    statusGate = new Promise<void>((resolve) => { release = resolve; });
    mount();
    expect(await screen.findByTestId("memory-shard-loading")).toBeTruthy();
    // Neither face before the box has answered: a fresh-looking window must
    // not offer onboarding it may not need, nor an index it has not read.
    expect(screen.queryByTestId("memory-shard-wizard")).toBeNull();
    expect(screen.queryByRole("button", { name: "Look for new files" })).toBeNull();

    release();
    expect(await screen.findByRole("button", { name: "Look for new files" }, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByTestId("memory-shard-loading")).toBeNull();
  });

  it("paints the index from the status the window already read, instead of asking twice", async () => {
    // Two reads meant two OpenClaw probes for one payload — the second of them
    // behind the same 90 s ceiling as the first.
    mount();
    await screen.findByText("on this box");
    const reads = (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .filter((call) => String(call[0]).endsWith("/setup-api/clawkeep/memory"));
    expect(reads).toHaveLength(1);
  });

  it("opens its settings page from the header and comes back the same way", async () => {
    mount();
    fireEvent.click(await screen.findByTestId("memory-shard-open-settings"));
    expect(await screen.findByTestId("memory-shard-settings-panel")).toBeTruthy();
    // The page REPLACES the index card rather than stacking over it, so Back
    // is the only way out and the window has one subject at a time.
    expect(screen.queryByRole("button", { name: "Look for new files" })).toBeNull();

    fireEvent.click(screen.getByTestId("memory-shard-app-back"));
    expect(await screen.findByRole("button", { name: "Look for new files" })).toBeTruthy();
  });

  it("switches the shard off through the route, and shows what the route answered", async () => {
    mount();
    fireEvent.click(await screen.findByTestId("memory-shard-open-settings"));
    fireEvent.click(await screen.findByTestId("memory-shard-switch"));
    await waitFor(() => expect(enableCalls).toEqual([{ enabled: false }]));
    // Never optimistic: this switch is the owner's consent for the box to read
    // their documents, so what it shows is what the box said, not what was
    // clicked. The page behind reads the same state.
    await waitFor(() => expect(screen.getByTestId("memory-shard-switch").getAttribute("aria-checked")).toBe("false"));
    expect(screen.getByTestId("memory-shard-off-hint")).toBeTruthy();
    fireEvent.click(screen.getByTestId("memory-shard-app-back"));
    expect(await screen.findByText("Memory Shard is off")).toBeTruthy();
  });

  it("offers no indexing at all while the shard is switched off", async () => {
    // The route refuses these too; a button that posts into a refusal is worse
    // than one that says why it is not available.
    memory = { ...LOCAL_MEMORY, enabled: false };
    mount();
    expect(await screen.findByTestId("memory-shard-paused")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Look for new files" })).toBeNull();
    openDetails();
    expect((screen.getByTestId("memory-shard-full-reindex") as HTMLButtonElement).disabled).toBe(true);
    expect(indexCalls).toEqual([]);
    // What there is to do instead stands in its place.
    fireEvent.click(screen.getByRole("button", { name: "Turn it on" }));
    await waitFor(() => expect(enableCalls).toEqual([{ enabled: true }]));
    expect(await screen.findByRole("button", { name: "Look for new files" })).toBeTruthy();
  });

  it("goes on saying what went wrong while the shard is switched off", async () => {
    memory = { ...LOCAL_MEMORY, enabled: false, run: { ...LOCAL_MEMORY.run, status: "failed", error: "The disk is full." } };
    mount();
    expect(await screen.findByTestId("memory-shard-paused")).toBeTruthy();
    expect(screen.getByTestId("memory-shard-untold")).toHaveTextContent("The disk is full.");
  });

  it("does not let an answer that comes a minute late bring back a pass that is over", async () => {
    mount();
    await screen.findByRole("button", { name: "Look for new files" });
    // The window asks again when it comes to the front; the box takes its time over that one.
    let release = () => {};
    const slow = new Promise<void>((done) => { release = done; });
    statusGate = slow;
    fireEvent(document, new Event("visibilitychange"));
    statusGate = null;
    await new Promise((done) => setTimeout(done, 5));
    // Meanwhile a look is asked for here, begun and over.
    const over = memory;
    fireEvent.click(screen.getByRole("button", { name: "Look for new files" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Look for new files" })).toBeEnabled());
    expect(indexCalls).toHaveLength(1);
    // The slow answer was drawn up while the pass ran.
    memory = { ...memory, run: { ...(memory.run as object), status: "running" } };
    await act(async () => { release(); await slow; await new Promise((done) => setTimeout(done, 20)); });
    memory = over;
    expect(screen.queryByTestId("memory-shard-progress")).toBeNull();
    expect(screen.getByRole("button", { name: "Look for new files" })).toBeEnabled();
  });

  it("does not let a late answer put back the switch, or the hour, that was changed meanwhile", async () => {
    memory = { ...memory, schedule: { enabled: true, frequency: "daily", timeOfDay: "03:00", weekday: 0 } };
    mount();
    const time = await screen.findByLabelText("Time");
    expect(time).toHaveValue("03:00");
    let release = () => {};
    const slow = new Promise<void>((done) => { release = done; });
    /** The window asks; the box answers from what it holds NOW, and that answer is slow. */
    const askSlowly = () => {
      const then = JSON.parse(JSON.stringify(memory)) as typeof memory;
      const real = globalThis.fetch;
      let taken = false;
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        if (taken || !String(url).endsWith("/setup-api/clawkeep/memory")) return real(url, init);
        taken = true;
        await slow;
        return { ok: true, status: 200, json: async () => then };
      }));
      fireEvent(document, new Event("visibilitychange"));
    };
    askSlowly();
    await new Promise((done) => setTimeout(done, 5));
    fireEvent.change(time, { target: { value: "04:00" } });
    fireEvent.blur(time);
    await waitFor(() => expect(scheduleCalls).toHaveLength(1));
    await new Promise((done) => setTimeout(done, 5));
    await act(async () => { release(); await slow; await new Promise((done) => setTimeout(done, 20)); });
    expect(screen.getByLabelText("Time")).toHaveValue("04:00");
  });

  it("keeps the shard off when the answer that still says on was asked for before", async () => {
    mount();
    await screen.findByRole("button", { name: "Look for new files" });
    const on = memory;
    let release = () => {};
    const slow = new Promise<void>((done) => { release = done; });
    const real = globalThis.fetch;
    let taken = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (taken || !String(url).endsWith("/setup-api/clawkeep/memory")) return real(url, init);
      taken = true;
      await slow;
      return { ok: true, status: 200, json: async () => ({ ...on, run: { ...(on.run as object) } }) };
    }));
    fireEvent(document, new Event("visibilitychange"));
    await new Promise((done) => setTimeout(done, 5));
    // Switched off in another window; a look here is answered with that.
    memory = { ...memory, enabled: false };
    fireEvent.click(screen.getByRole("button", { name: "Look for new files" }));
    await screen.findByTestId("memory-shard-paused");
    await act(async () => { release(); await slow; await new Promise((done) => setTimeout(done, 20)); });
    expect(screen.getByTestId("memory-shard-paused")).toBeTruthy();
  });

  it("says that the hour was not saved although its settings were opened before the answer", async () => {
    memory = { ...memory, schedule: { enabled: true, frequency: "daily", timeOfDay: "03:00", weekday: 0 } };
    let refuse = () => {};
    scheduleGate = new Promise<void>((_done, fail) => { refuse = () => fail(new TypeError("Failed to fetch")); });
    mount();
    const time = await screen.findByLabelText("Time");
    fireEvent.change(time, { target: { value: "04:00" } });
    fireEvent.blur(time);
    fireEvent.click(screen.getByTestId("memory-shard-open-settings"));
    await screen.findByTestId("memory-shard-settings-panel");
    await act(async () => { refuse(); await new Promise((done) => setTimeout(done, 5)); });
    expect(await screen.findByTestId("memory-shard-said")).toBeTruthy();
    fireEvent.click(screen.getByTestId("memory-shard-app-back"));
    expect(await screen.findByTestId("memory-shard-said")).toBeTruthy();
  });

  it("sends the owner to the settings, not into a full pass, when the model does not answer", async () => {
    memory = { ...memory, health: "degraded", error: "The embedding model did not answer.", errorCode: "embedder_unavailable" };
    mount();
    const hero = await screen.findByTestId("memory-shard-hero");
    await screen.findByTestId("memory-shard-status-error");
    expect(within(hero).queryByTestId("memory-shard-full-reindex")).toBeNull();
    fireEvent.click(within(hero).getByRole("button"));
    expect(await screen.findByTestId("memory-shard-settings-panel")).toBeTruthy();
  });

  it("says why the last look failed also while the index itself needs a look", async () => {
    memory = { ...memory, health: "degraded", indexIdentity: "mismatched", error: "The index does not match.", errorCode: "index_identity_mismatched", run: { ...(memory.run as object), status: "failed", error: "Another pass is still moving the index.", errorCode: "migration_busy" } };
    mount();
    await screen.findByTestId("memory-shard-status-error");
    expect(screen.getByTestId("memory-shard-untold")).toBeTruthy();
  });

  it("lets a box with only wiki pages be asked", async () => {
    memory = { ...memory, files: 0, chunks: 0, vectors: 0, pendingFiles: 0, sourceCount: 0 };
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => (String(url).endsWith("/setup-api/prime-radiant/status")
      ? { ok: true, status: 200, json: async () => ({ initialised: true, vault: { pages: 7 } }) }
      : real(url, init))));
    mount();
    expect(await screen.findByTestId("memory-shard-try")).toBeTruthy();
  });

  it("carries the switch it just flipped back to the index card, without waiting on the status probe", async () => {
    mount();
    await screen.findByRole("button", { name: "Look for new files" });
    // Every status read from here on hangs, the way a cold box's does: the
    // route shells out to the OpenClaw CLI and can take a minute and a half.
    statusGate = new Promise<void>(() => {});

    fireEvent.click(screen.getByTestId("memory-shard-open-settings"));
    fireEvent.click(await screen.findByTestId("memory-shard-switch"));
    await waitFor(() => expect(enableCalls).toEqual([{ enabled: false }]));

    // Back REMOUNTS the card, which seeds itself from the status the window is
    // holding. Without the switch reaching that copy the card kept its live
    // buttons over a route that refuses them, for as long as the probe took.
    fireEvent.click(screen.getByTestId("memory-shard-app-back"));
    expect(await screen.findByTestId("memory-shard-paused")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Look for new files" })).toBeNull();
  });

  it("says the shard is off when that is why a run was declined, not that one is already going", async () => {
    // Both refusals are 409. Telling the owner a run is in progress when the
    // switch is simply off sends them looking for something nobody started.
    indexStatus = 409;
    indexRefusalKind = "disabled";
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Look for new files" }));
    expect(await screen.findByText(/Turn it on first/)).toBeTruthy();
    expect(screen.queryByText(/already looking through your files/)).toBeNull();
  });

  it("says the assistant keeps the index current when that is why an Index now was declined", async () => {
    // The third 409. On OpenClaw the running assistant does an incremental
    // pass by itself; the box no longer stops it for one, and "already
    // running" would send the owner looking for a run nobody started.
    indexStatus = 409;
    indexRefusalKind = "gateway_indexes";
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Look for new files" }));
    expect(await screen.findByText(/keeps this up to date by itself/)).toBeTruthy();
    expect(screen.queryByText(/already looking through your files/)).toBeNull();
  });

  it("does not say a pass could not be started when the request was dropped while the pass is on record as going", async () => {
    // A full pass on OpenClaw waits for the assistant to stop, which takes
    // minutes on one in use; a tunnel drops the request near 100 s and the box
    // starts the pass anyway. "Try again" over that is a second press into a
    // 409.
    indexDrops = true;
    indexDropsWithRunOnRecord = true;
    mount();
    await askFull();
    fireEvent.click(screen.getByTestId("memory-shard-full-confirm"));
    await waitFor(() => expect(indexCalls).toEqual([{ mode: "full" }]));
    // The page has adopted the run the box has on record: it says so...
    expect(await screen.findByText("Looking through your files")).toBeTruthy();
    // ...and says nothing about a pass that could not be started.
    expect(screen.queryByText(/could not start looking/)).toBeNull();
  });

  it("does not say so either when the dropped request's pass has already finished", async () => {
    // A short pass can be over before the box is asked: the run on record is
    // then a success that STARTED after the one that was there before the press.
    indexDrops = true;
    indexDropsWithRunFinished = true;
    mount();
    await askFull();
    fireEvent.click(screen.getByTestId("memory-shard-full-confirm"));
    await waitFor(() => expect(indexCalls).toEqual([{ mode: "full" }]));
    await waitFor(() => expect(screen.getByRole("button", { name: "Look for new files" })).toBeTruthy());
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/setup-api/clawkeep/memory")).length).toBeGreaterThan(1));
    expect(screen.queryByText(/could not start looking/)).toBeNull();
  });

  it("is not reassured by an older success that was already on record before the press", async () => {
    indexDrops = true;
    memory = { ...LOCAL_MEMORY, run: { status: "succeeded", mode: "full", trigger: "manual", startedAtMs: 1_700_000_000_000, finishedAtMs: 1_700_000_060_000, durationMs: 60_000, error: "" } };
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Look for new files" }));
    expect(await screen.findByText(/could not start looking/)).toBeTruthy();
  });

  it("still says a pass could not be started when the request failed and nothing is going", async () => {
    indexDrops = true;
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Look for new files" }));
    expect(await screen.findByText(/could not start looking/)).toBeTruthy();
  });

  it("asks twice before a reset, and then puts the setup wizard back in front of the owner", async () => {
    mount();
    fireEvent.click(await screen.findByTestId("memory-shard-open-settings"));
    fireEvent.click(await screen.findByTestId("memory-shard-reset"));
    // The first press only asks, and says what goes and what stays.
    expect(resetCalls).toBe(0);
    expect(screen.getByRole("alertdialog").textContent).toContain("Your folders, the model and what it knows stay");

    fireEvent.click(screen.getByTestId("memory-shard-reset-confirm"));
    await waitFor(() => expect(resetCalls).toBe(1));
    // And the window leaves the settings page on its own — the setup it
    // described no longer exists.
    expect(await screen.findByTestId("memory-shard-wizard")).toBeTruthy();
  });

  it("keeps reading at the fast cadence for a few ticks after it sees a run end — so a stale reading cannot sit for 30 s", async () => {
    // F-C of the real-browser sweep: the read that flipped `running` off
    // carried the mid-rebuild reading (identity "mismatched") and the poll
    // then slowed to 30 s, leaving the amber "Run a full reindex" banner over
    // an index that had just been rebuilt. The server now waits for the
    // settled reading before answering that read; for the one case it still
    // answers stale (two passes settling under one probe), a few more 3 s
    // reads after the card SEES the run end are what pay the correcting
    // probe — counted in ticks, never measured against the box's clock —
    // and then the slow cadence alone remains.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const statusReads = () => (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .filter(([input]) => String(input) === "/setup-api/clawkeep/memory").length;
    const startedAtMs = Date.now() - 4_000;
    memory = {
      ...LOCAL_MEMORY,
      run: { ...LOCAL_MEMORY.run, status: "running", mode: "full", trigger: "manual", startedAtMs },
    };
    mount();
    await screen.findByRole("progressbar");
    const before = statusReads();

    // The run ends; the fast poll's next tick is the read that flips `running` off.
    memory = {
      ...LOCAL_MEMORY,
      run: {
        ...LOCAL_MEMORY.run, status: "succeeded", mode: "full", trigger: "manual",
        startedAtMs, finishedAtMs: Date.now(), durationMs: 4_000,
      },
    };
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    await screen.findByRole("button", { name: "Look for new files" });
    // Two: the tick that flipped it, and the poll's own immediate re-read on
    // a change of cadence, which it has always done.
    expect(statusReads()).toBe(before + 2);

    // ...then three more fast reads, where the slow cadence alone would have
    // waited 30 s for the next one.
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    expect(statusReads()).toBe(before + 3);
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    expect(statusReads()).toBe(before + 4);
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    expect(statusReads()).toBe(before + 5);
    // ...and no more: the next read is the slow poll's, 30 s after the flip.
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(statusReads()).toBe(before + 5);
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(statusReads()).toBe(before + 6);
  });

  /**
   * The bar. The whole of the customer's ask: a pass that is going must show
   * something moving, and where the box knows the numbers it must show those
   * rather than a spinner — but where it does NOT know them (a pass that
   * has not counted anything yet, or an OpenClaw box with no terminal to run
   * its CLI on, whose reporter prints only to one) the bar must claim no
   * percentage at all, or the owner is watching an invented one.
   */
  describe("while a pass is going", () => {
    const RUNNING = (progress: unknown) => ({
      ...LOCAL_MEMORY,
      run: {
        ...LOCAL_MEMORY.run,
        status: "running",
        mode: "full",
        trigger: "manual",
        startedAtMs: Date.now() - 20_000,
        progress,
      },
    });

    it("draws the files it has done of the files it found, and the percentage", async () => {
      memory = RUNNING({ filesDone: 140, filesTotal: 980, chunks: 3412 });
      mount();
      // The copy, not the test id, is awaited: `I18nProvider` loads its
      // catalogue through a dynamic import, so the card paints its keys raw
      // for a tick or two first.
      expect(await screen.findByText("140 of 980 files · 3,412 pieces of text", {}, { timeout: 8000 })).toBeTruthy();
      expect(screen.getByTestId("memory-shard-progress-percent").textContent).toBe("14%");
      // What assistive tech reads: a real fraction, not a busy spinner.
      expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("14");
      expect(screen.getByRole("progressbar").querySelector("i")?.getAttribute("style")).toContain("width: 14%");
    });

    it("draws the same fraction for an OpenClaw box's pass, read off its CLI's reporter", async () => {
      // The case the bar was missing on: a linked OpenClaw box with cloud
      // embeddings, a Full reindex of 6 files / 12 chunks. The server now
      // fills `progress` from `openclaw memory index` run on a terminal, in
      // the same shape the box's own indexer uses — so the card has no branch
      // for it, and this is the proof.
      memory = {
        ...RUNNING({ filesDone: 3, filesTotal: 6, chunks: 7 }),
        provider: "openai-compatible",
        model: "text-embedding-3-large",
        location: "cloud",
      };
      mount();
      expect(await screen.findByText("3 of 6 files · 7 pieces of text", {}, { timeout: 8000 })).toBeTruthy();
      expect(screen.getByTestId("memory-shard-progress-percent").textContent).toBe("50%");
      expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50");
      expect(screen.queryByText(/Working through your files/)).toBeNull();
    });

    it("says an OpenClaw box's numbers in Bulgarian too", async () => {
      uiLanguage = "bg";
      memory = {
        ...RUNNING({ filesDone: 3, filesTotal: 6, chunks: 7 }),
        provider: "openai-compatible",
        model: "text-embedding-3-large",
        location: "cloud",
      };
      mount();
      expect(await screen.findByText(/3 от 6 файла · 7 части текст/, {}, { timeout: 8000 })).toBeTruthy();
      expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50");
    });

    it("claims no percentage on a box whose indexer cannot count", async () => {
      // An OpenClaw box with no terminal to run its CLI on sends
      // `progress: null`. A bar reading 0% for twenty minutes is a worse
      // answer than a bar that says only "working".
      memory = RUNNING(null);
      mount();
      expect(await screen.findByText(/Working through your files/, {}, { timeout: 8000 })).toBeTruthy();
      expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBeNull();
      expect(screen.queryByTestId("memory-shard-progress-percent")).toBeNull();
    });

    it("claims no percentage while the scan is still walking the folders", async () => {
      // Before the scan finishes there is no denominator, and the pass says so
      // with a total of zero rather than by holding the bar back.
      memory = RUNNING({ filesDone: 0, filesTotal: 0, chunks: 0 });
      mount();
      await screen.findByTestId("memory-shard-progress");
      expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBeNull();
      expect(screen.queryByTestId("memory-shard-progress-percent")).toBeNull();
    });

    it("keeps the bar off the card when no pass is going", async () => {
      mount();
      await screen.findByText("on this box", {}, { timeout: 8000 });
      expect(screen.queryByTestId("memory-shard-progress")).toBeNull();
    });

    it("says it in the language of the desktop", async () => {
      // The one thing a hard-coded English bar would have got past every other
      // test in this file. The locale arrives the way it does on the box:
      // `I18nProvider` asks the preferences route on mount.
      uiLanguage = "de";
      memory = RUNNING({ filesDone: 3, filesTotal: 4, chunks: 12 });
      mount();
      expect(await screen.findByText(/3 von 4 Dateien/, {}, { timeout: 8000 })).toBeTruthy();
    });
  });

  /** The search answers, on the edition whose index is ClawBox's own. */
  const answerSearch = (answer: (q: string) => { status: number; body: unknown }) => {
    const box = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.includes("/memory/search")) return box(input, init);
      const { status, body } = answer(new URL(url, "http://box").searchParams.get("q") ?? "");
      return { ok: status < 400, status, json: async () => body } as Response;
    });
  };

  it("answers a question from the passages it found, and says when there are none", async () => {
    answerSearch((q) => (!q ? { status: 400, body: { code: "no_query" } } : q === "deposit"
      ? { status: 200, body: { results: [{ path: "Documents/lease.pdf", snippet: "The deposit is returned within 14 days.", score: 0.9 }] } }
      : { status: 200, body: { results: [] } }));
    mount();
    const box = await screen.findByRole("searchbox");
    fireEvent.change(box, { target: { value: "deposit" } });
    fireEvent.click(await screen.findByRole("button", { name: "Look" }));
    expect(await screen.findByText("lease.pdf")).toBeTruthy();
    expect(screen.getByText("The deposit is returned within 14 days.")).toBeTruthy();
    fireEvent.change(box, { target: { value: "zebra" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByText(/Nothing about “zebra” yet/)).toBeTruthy();
    expect(screen.queryByText("lease.pdf")).toBeNull();
  });

  it("takes the question to the chat, unsent, where the assistant is the one who searches", async () => {
    answerSearch(() => ({ status: 409, body: { code: "edition" } }));
    const drafts: unknown[] = [];
    const heard = (e: Event) => drafts.push((e as CustomEvent).detail);
    window.addEventListener("clawbox:open-chat", heard);
    mount();
    fireEvent.change(await screen.findByRole("searchbox"), { target: { value: "What did the tiles cost?" } });
    fireEvent.click(await screen.findByRole("button", { name: "Ask in the chat" }));
    expect(drafts).toEqual([{ draft: "What did the tiles cost?" }]);
    window.removeEventListener("clawbox:open-chat", heard);
  });

  it("surfaces a mismatched index as something to fix, not as a healthy box", async () => {
    memory = {
      ...LOCAL_MEMORY,
      health: "degraded",
      indexIdentity: "mismatched",
      error: "The index does not match the configured embedding model. Run a full reindex.",
    };
    mount();
    // A server that names no code: its own sentence is the floor.
    expect(await screen.findByText(/does not match the configured embedding model/)).toBeTruthy();
    expect(screen.getByText("The memory needs you")).toBeTruthy();
    expect(screen.getByTestId("memory-shard-hero").getAttribute("data-tone")).toBe("warn");
  });
});
