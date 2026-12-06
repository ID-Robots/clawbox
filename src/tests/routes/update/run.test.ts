import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";

// The busy gate (GitHub #1269) asks the coding agent and the gateway: idle here
// unless a test says otherwise.
vi.mock("@/lib/update-busy", () => ({
  activeAgentWork: vi.fn(async () => ({ coding: 0, agents: 0, total: 0 })),
}));

vi.mock("@/lib/updater", () => ({
  startUpdate: vi.fn(),
  isUpdateCompleted: vi.fn(),
  startWouldOverlapUpdate: vi.fn(),
  releaseBusyWait: vi.fn(() => false),
}));

// The audit trail, watched: a mid-run "Update anyway" leaves a record too.
vi.mock("@/lib/audit-log", async (orig) => ({
  ...(await orig<typeof import("@/lib/audit-log")>()),
  recordAudit: vi.fn(async () => {}),
}));

// The /updating screen's "What's new" prefetch (TASK-1205): git and GitHub,
// which this route only ever fires and forgets.
vi.mock("@/lib/update-whats-new-server", () => ({
  prefetchUpdateWhatsNew: vi.fn(),
}));

// A trial VM (TASK-3179): not one unless a test says so.
vi.mock("@/lib/trial", () => ({ isTrialBox: vi.fn(async () => false) }));

import { startUpdate, isUpdateCompleted, releaseBusyWait, startWouldOverlapUpdate } from "@/lib/updater";
import { activeAgentWork } from "@/lib/update-busy";
import { prefetchUpdateWhatsNew } from "@/lib/update-whats-new-server";
import { recordAudit } from "@/lib/audit-log";
import { isTrialBox } from "@/lib/trial";

const mockStartUpdate = vi.mocked(startUpdate);
const mockIsUpdateCompleted = vi.mocked(isUpdateCompleted);
const mockStartWouldOverlap = vi.mocked(startWouldOverlapUpdate);
const mockPrefetch = vi.mocked(prefetchUpdateWhatsNew);
const mockActiveAgentWork = vi.mocked(activeAgentWork);
const mockReleaseBusyWait = vi.mocked(releaseBusyWait);
const mockRecordAudit = vi.mocked(recordAudit);
const mockIsTrialBox = vi.mocked(isTrialBox);

describe("POST /setup-api/update/run", () => {
  let updateRunPost: (req: Request) => Promise<Response>;
  let session: SessionFixture;

  function jsonRequest(body: unknown): Request {
    return new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: session.cookie },
      body: JSON.stringify(body),
    });
  }

  function emptyRequest(): Request {
    return new Request("http://localhost/test", {
      method: "POST",
      headers: { Cookie: session.cookie },
    });
  }

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    session = installSessionFixture();

    mockStartUpdate.mockReturnValue({ started: true });
    mockIsUpdateCompleted.mockResolvedValue(false);
    mockStartWouldOverlap.mockResolvedValue(false);
    mockPrefetch.mockResolvedValue(undefined);
    mockReleaseBusyWait.mockReturnValue(false);
    mockIsTrialBox.mockResolvedValue(false);

    const mod = await import("@/app/setup-api/update/run/route");
    updateRunPost = mod.POST;
  });

  afterEach(() => {
    vi.clearAllMocks();
    session.cleanup();
  });

  it("starts nothing while an update this server has not taken over yet is in flight, and answers as a refused start", async () => {
    // A server restarted by an update owns nothing until its first ask, while
    // the flag on disk says the rebuild unit may still run: startUpdate alone
    // would start. The update screen reads `started: false` and shows the run
    // the status route then reports.
    mockStartWouldOverlap.mockResolvedValue(true);
    const res = await updateRunPost(jsonRequest({ force: true }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ started: false, error: "Update already in progress" });
    expect(mockStartUpdate).not.toHaveBeenCalled();
  });

  // TASK-3179: a trial VM is never updated in place (the pool rolls out new
  // images), so the route refuses with a sentence and starts nothing.
  it("refuses on a trial box, even forced, starting nothing", async () => {
    mockIsTrialBox.mockResolvedValue(true);
    const res = await updateRunPost(jsonRequest({ force: true, ignoreBusy: true }));
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data).toMatchObject({ started: false, code: "trial_box" });
    expect(data.error).toMatch(/trial ClawBox is kept up to date by ClawBox/);
    expect(mockStartUpdate).not.toHaveBeenCalled();
    expect(mockRecordAudit).not.toHaveBeenCalled();
  });

  it("starts an update successfully", async () => {
    const res = await updateRunPost(emptyRequest());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.started).toBe(true);
    expect(mockStartUpdate).toHaveBeenCalled();
  });

  it("skips update when already completed", async () => {
    mockIsUpdateCompleted.mockResolvedValue(true);

    const res = await updateRunPost(emptyRequest());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.started).toBe(false);
    expect(body.already_completed).toBe(true);
    expect(mockStartUpdate).not.toHaveBeenCalled();
  });

  describe("busy gate (GitHub #1269)", () => {
    it("refuses with 409 and the counts while agent work runs, starting nothing", async () => {
      mockActiveAgentWork.mockResolvedValueOnce({ coding: 1, agents: 2, total: 3 });
      const res = await updateRunPost(jsonRequest({ force: true }));
      const body = await res.json();
      expect(res.status).toBe(409);
      expect(body).toMatchObject({ started: false, busy: true, work: { coding: 1, agents: 2, total: 3 } });
      expect(mockStartUpdate).not.toHaveBeenCalled();
    });

    it("starts anyway with ignoreBusy, without asking", async () => {
      mockActiveAgentWork.mockResolvedValue({ coding: 1, agents: 0, total: 1 });
      const res = await updateRunPost(jsonRequest({ force: true, ignoreBusy: true }));
      expect(res.status).toBe(200);
      expect(mockStartUpdate).toHaveBeenCalledWith({ allowHarnessDowngrade: false, ignoreBusy: true });
      expect(mockActiveAgentWork).not.toHaveBeenCalled();
    });

    it("/updating's Resume and Try again skip the start check only: the run they start still waits", async () => {
      mockActiveAgentWork.mockResolvedValue({ coding: 1, agents: 0, total: 1 });
      const res = await updateRunPost(jsonRequest({ force: true, skipBusyCheck: true }));
      expect(res.status).toBe(200);
      expect(mockStartUpdate).toHaveBeenCalledWith({ allowHarnessDowngrade: false, ignoreBusy: false });
      expect(mockActiveAgentWork).not.toHaveBeenCalled();
    });

    it("a run that starts without ignoreBusy is told so, and still waits before its gateway stops", async () => {
      const res = await updateRunPost(jsonRequest({ force: true }));
      expect(res.status).toBe(200);
      expect(mockStartUpdate).toHaveBeenCalledWith({ allowHarnessDowngrade: false, ignoreBusy: false });
    });

    it("releaseBusyWait during a run that holds a gateway stop back is that run's \"Update anyway\", never a second run", async () => {
      mockReleaseBusyWait.mockReturnValue(true);
      mockStartWouldOverlap.mockResolvedValue(true);
      const res = await updateRunPost(jsonRequest({ releaseBusyWait: true }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ started: false, busyReleased: true });
      expect(mockReleaseBusyWait).toHaveBeenCalledTimes(1);
      expect(mockRecordAudit).toHaveBeenCalledWith(
        expect.objectContaining({ event: "update_start", detail: { busyReleased: true } }),
        expect.anything(),
      );
      expect(mockStartUpdate).not.toHaveBeenCalled();
      expect(mockActiveAgentWork).not.toHaveBeenCalled();
    });

    it("a release that lands once no wait holds a stop back (the run ended, or its wait did) changes nothing and starts nothing", async () => {
      const res = await updateRunPost(jsonRequest({ releaseBusyWait: true }));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ started: false, busyReleased: false });
      expect(mockReleaseBusyWait).toHaveBeenCalledTimes(1);
      expect(mockStartUpdate).not.toHaveBeenCalled();
      expect(mockRecordAudit).not.toHaveBeenCalled();
    });

    it("ignoreBusy alone during a run is not the release: the wizard, Resume and Try again are told it is in progress", async () => {
      mockReleaseBusyWait.mockReturnValue(true);
      mockStartWouldOverlap.mockResolvedValue(true);
      const res = await updateRunPost(jsonRequest({ force: true, ignoreBusy: true }));
      expect(await res.json()).toEqual({ started: false, error: "Update already in progress" });
      const resumed = await updateRunPost(jsonRequest({ force: true, skipBusyCheck: true }));
      expect(await resumed.json()).toEqual({ started: false, error: "Update already in progress" });
      expect(mockReleaseBusyWait).not.toHaveBeenCalled();
      expect(mockStartUpdate).not.toHaveBeenCalled();
    });

    it("without ignoreBusy a running update's wait is left alone", async () => {
      mockStartWouldOverlap.mockResolvedValue(true);
      const res = await updateRunPost(jsonRequest({ force: true }));
      expect(await res.json()).toEqual({ started: false, error: "Update already in progress" });
      expect(mockReleaseBusyWait).not.toHaveBeenCalled();
    });

    it("only a literal true is the override", async () => {
      mockActiveAgentWork.mockResolvedValueOnce({ coding: 0, agents: 1, total: 1 });
      const res = await updateRunPost(jsonRequest({ force: true, ignoreBusy: "yes" }));
      expect(res.status).toBe(409);
      expect(mockStartUpdate).not.toHaveBeenCalled();
    });

    it("an already-completed update is answered before the gate asks", async () => {
      mockIsUpdateCompleted.mockResolvedValue(true);
      const res = await updateRunPost(emptyRequest());
      expect((await res.json()).already_completed).toBe(true);
      expect(mockActiveAgentWork).not.toHaveBeenCalled();
    });
  });

  it("forces update even when completed", async () => {
    mockIsUpdateCompleted.mockResolvedValue(true);

    const res = await updateRunPost(jsonRequest({ force: true }));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.started).toBe(true);
    expect(mockStartUpdate).toHaveBeenCalled();
  });

  it("passes the owner's explicit downgrade override, and nothing short of a literal true", async () => {
    // "Back up and update anyway" (src/lib/harness-downgrade.ts): without it the
    // updater refuses a run that would install an older harness.
    await updateRunPost(jsonRequest({ force: true }));
    expect(mockStartUpdate).toHaveBeenLastCalledWith({ allowHarnessDowngrade: false, ignoreBusy: false });
    await updateRunPost(jsonRequest({ force: true, allowHarnessDowngrade: "true" }));
    expect(mockStartUpdate).toHaveBeenLastCalledWith({ allowHarnessDowngrade: false, ignoreBusy: false });
    await updateRunPost(jsonRequest({ force: true, allowHarnessDowngrade: true }));
    expect(mockStartUpdate).toHaveBeenLastCalledWith({ allowHarnessDowngrade: true, ignoreBusy: false });
  });

  it("handles invalid JSON body gracefully", async () => {
    const req = new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: session.cookie },
      body: "not json",
    });

    const res = await updateRunPost(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.started).toBe(true);
    // Invalid JSON is treated as no body, so force=false
  });

  it("prefetches the What's new panel once the update has started, without waiting for it", async () => {
    // A prefetch that never settles must not hold the answer.
    mockPrefetch.mockReturnValue(new Promise(() => {}));

    const res = await updateRunPost(emptyRequest());

    expect((await res.json()).started).toBe(true);
    expect(mockPrefetch).toHaveBeenCalledTimes(1);
  });

  it("prefetches nothing when no update started", async () => {
    mockStartUpdate.mockReturnValue({ started: false, error: "An update is already running" });
    await updateRunPost(emptyRequest());
    mockIsUpdateCompleted.mockResolvedValue(true);
    await updateRunPost(emptyRequest());

    expect(mockPrefetch).not.toHaveBeenCalled();
  });

  it("returns 500 when startUpdate throws", async () => {
    mockStartUpdate.mockImplementation(() => {
      throw new Error("Update system unavailable");
    });

    const res = await updateRunPost(emptyRequest());
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.error).toBe("Update system unavailable");
  });

  it("returns generic error for non-Error throws", async () => {
    mockStartUpdate.mockImplementation(() => {
      throw "unknown error";
    });

    const res = await updateRunPost(emptyRequest());
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.error).toBe("Failed to start update");
  });
});
