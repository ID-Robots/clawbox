import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/updater", () => ({
  getVersionInfo: vi.fn(),
  invalidateVersionCache: vi.fn(),
}));

vi.mock("@/lib/trial", () => ({ isTrialBox: vi.fn() }));

import { getVersionInfo, invalidateVersionCache } from "@/lib/updater";
import { isTrialBox } from "@/lib/trial";

const mockGetVersionInfo = vi.mocked(getVersionInfo);
const mockInvalidateVersionCache = vi.mocked(invalidateVersionCache);
const mockIsTrialBox = vi.mocked(isTrialBox);

const makeRequest = (url = "http://localhost/setup-api/update/versions") =>
  new Request(url) as unknown as Request;

describe("GET /setup-api/update/versions", () => {
  let getVersions: (req: Request) => Promise<Response>;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mockIsTrialBox.mockResolvedValue(false);

    mockGetVersionInfo.mockResolvedValue({
      clawbox: { current: "v2.2.2", target: "v2.2.3" },
      openclaw: { current: "2026.4.5", target: "2026.4.6" },
      edition: "openclaw", remote: { reachable: true },
    });

    const mod = await import("@/app/setup-api/update/versions/route");
    getVersions = mod.GET;
  });

  it("returns version info", async () => {
    const response = await getVersions(makeRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      clawbox: { current: "v2.2.2", target: "v2.2.3" },
      openclaw: { current: "2026.4.5", target: "2026.4.6" },
      edition: "openclaw", remote: { reachable: true },
    });
    expect(mockInvalidateVersionCache).not.toHaveBeenCalled();
  });

  // TASK-3117: a trial is never offered an update, so the desktop's "Update
  // available" card has nothing to offer.
  it("offers no update on a trial box, every component on its current version", async () => {
    mockIsTrialBox.mockResolvedValue(true);
    mockGetVersionInfo.mockResolvedValue({
      clawbox: { current: "v4.4.2", target: "feat/x@3895678", updateAvailable: true },
      openclaw: { current: "2026.4.5", target: "2026.4.6", updateAvailable: true },
      hermes: { current: "v0.20.5", target: "v0.21.0", updateAvailable: true },
      edition: "dual", remote: { reachable: true },
    });

    const response = await getVersions(makeRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      clawbox: { current: "v4.4.2", target: "v4.4.2", updateAvailable: false },
      openclaw: { current: "2026.4.5", target: "2026.4.5", updateAvailable: false },
      hermes: { current: "v0.20.5", target: "v0.20.5", updateAvailable: false },
      edition: "dual", remote: { reachable: true },
    });
  });

  it("tells the System Update window what is really available on a trial box", async () => {
    mockIsTrialBox.mockResolvedValue(true);
    const real = {
      clawbox: { current: "v4.4.2", target: "v4.4.3", updateAvailable: true },
      openclaw: { current: "2026.4.5", target: "2026.4.6", updateAvailable: true },
      edition: "openclaw" as const, remote: { reachable: true },
    };
    mockGetVersionInfo.mockResolvedValue(real);
    const response = await getVersions(makeRequest("http://localhost/setup-api/update/versions?surface=update&force=1"));
    await expect(response.json()).resolves.toEqual(real);
    expect(mockInvalidateVersionCache).toHaveBeenCalledTimes(1);
  });

  it("adds no hermes component on a trial box that has none", async () => {
    mockIsTrialBox.mockResolvedValue(true);

    const response = await getVersions(makeRequest());

    const body = await response.json();
    expect(body).not.toHaveProperty("hermes");
    expect(body.clawbox).toEqual({ current: "v2.2.2", target: "v2.2.2", updateAvailable: false });
  });

  // The About screen reads the harness version from this route; it must carry
  // the hermes component through untouched rather than flattening it away.
  it("passes the Hermes component through on a hermes device", async () => {
    mockGetVersionInfo.mockResolvedValue({
      clawbox: { current: "v3.1.0", target: null },
      openclaw: { current: null, target: null },
      hermes: { current: "v0.20.5", target: null, updateAvailable: false },
      edition: "hermes", remote: { reachable: true },
    });

    const response = await getVersions(makeRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      hermes: { current: "v0.20.5", target: null, updateAvailable: false },
      edition: "hermes", remote: { reachable: true },
    });
  });

  it("force=1 invalidates the cache before reading versions", async () => {
    const response = await getVersions(makeRequest("http://localhost/setup-api/update/versions?force=1"));

    expect(response.status).toBe(200);
    expect(mockInvalidateVersionCache).toHaveBeenCalledTimes(1);
  });

  it("returns a 500 when reading versions fails", async () => {
    mockGetVersionInfo.mockRejectedValueOnce(new Error("Registry unavailable"));

    const response = await getVersions(makeRequest());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Registry unavailable" });
  });

  it("returns the generic 500 message for non-Error failures", async () => {
    mockGetVersionInfo.mockRejectedValueOnce("bad failure");

    const response = await getVersions(makeRequest());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Failed to read versions" });
  });
});
