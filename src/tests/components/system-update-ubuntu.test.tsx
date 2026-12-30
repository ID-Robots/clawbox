import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import SystemUpdateApp from "@/components/SystemUpdateApp";

/** The Ubuntu card of Settings → System Update (TASK-2756): list, confirm, progress, restart, and the refusals. */
const pkg = (name: string, security = false) => ({ name, from: "1.0", to: "1.1", security });
const idle = { supported: true, running: null, check: null, apply: null, rebootRequired: false };
const listed = { ...idle, check: { ok: true, code: "", error: "", at: Date.now(), packages: [pkg("curl", true), pkg("tzdata")] } };

describe("SystemUpdateApp — Ubuntu updates", () => {
  let ubuntu: Record<string, unknown> = idle;
  let answer: () => Response = () => new Response('{"started":true}');
  const posts: { url: string; body: unknown }[] = [];

  beforeEach(() => {
    ubuntu = idle;
    answer = () => new Response('{"started":true}');
    posts.length = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        posts.push({ url, body: JSON.parse(String(init.body)) });
        return answer();
      }
      if (url.includes("/setup-api/update/ubuntu")) return new Response(JSON.stringify(ubuntu));
      if (url.includes("/setup-api/update/versions")) {
        return new Response(JSON.stringify({ clawbox: { current: "4.4.0", target: null }, openclaw: { current: null, target: null }, remote: { reachable: true } }));
      }
      return new Response('{"phase":"idle","steps":[]}');
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("lists what waits and installs only after the confirmation", async () => {
    ubuntu = listed;
    render(<SystemUpdateApp />);
    expect(await screen.findByTestId("ubuntu-update-summary")).toHaveTextContent("Ubuntu updates waiting: 2 (1 security)");
    expect(within(screen.getByTestId("ubuntu-update-packages")).getByText("curl")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Update Ubuntu" }));
    const dialog = screen.getByRole("dialog", { name: "Update Ubuntu now?" });
    expect(dialog).toHaveTextContent("the waiting Ubuntu packages: 2");
    expect(posts).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Install updates" }));
    await waitFor(() => expect(posts).toEqual([{ url: "/setup-api/update/ubuntu", body: { action: "apply" } }]));
  });

  it("shows a running install as steps with the line it is on", async () => {
    ubuntu = { ...listed, running: { action: "apply", step: "install", detail: "Setting up curl (1.1) ...", packages: [] } };
    render(<SystemUpdateApp />);
    const progress = await screen.findByTestId("ubuntu-update-progress");
    expect(within(progress).getByRole("progressbar", { name: "Update Ubuntu" })).toHaveAttribute("aria-valuenow", "2");
    expect(progress).toHaveTextContent("Setting up curl (1.1) ...");
    expect(screen.queryByRole("button", { name: "Update Ubuntu" })).toBeNull();
    expect(screen.getByRole("button", { name: "Full update log" })).toBeInTheDocument();
  });

  it("says a restart is needed and restarts after a confirmation", async () => {
    ubuntu = { ...idle, apply: { ok: true, code: "", error: "", at: Date.now(), packages: [pkg("curl")] }, rebootRequired: true };
    render(<SystemUpdateApp />);
    const note = await screen.findByTestId("ubuntu-update-restart");
    expect(note).toHaveTextContent("Restart needed");
    fireEvent.click(within(note).getByRole("button", { name: "Restart now" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Restart now" }));
    await waitFor(() => expect(posts).toEqual([{ url: "/setup-api/system/power", body: { action: "restart" } }]));
  });

  it("offers the restart again when the request never reached the box", async () => {
    ubuntu = { ...idle, rebootRequired: true };
    answer = () => { throw new TypeError("fetch failed"); };
    render(<SystemUpdateApp />);
    fireEvent.click(await screen.findByRole("button", { name: "Restart now" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Restart now" }));
    expect(await screen.findByRole("button", { name: "Restarting…" })).toBeDisabled();
    const reads = () => vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url) === "/setup-api/update/ubuntu" && !init?.method).length;
    const before = reads();
    await waitFor(() => expect(reads()).toBeGreaterThan(before), { timeout: 4_000 });
    expect(screen.getByRole("button", { name: "Restarting…" })).toBeDisabled();
    const later = Date.now() + 121_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => later);
    try {
      expect(await screen.findByRole("button", { name: "Restart now" }, { timeout: 4_000 })).toBeEnabled();
      expect(screen.getByTestId("ubuntu-update-error")).toHaveTextContent("The box could not be restarted. Try again.");
    } finally {
      clock.mockRestore();
    }
  });

  it("explains an apt lock and a ClawBox update in the way", async () => {
    ubuntu = { ...idle, apply: { ok: false, code: "apt_locked", error: "raw", at: Date.now(), packages: [] } };
    render(<SystemUpdateApp />);
    expect(await screen.findByTestId("ubuntu-update-error")).toHaveTextContent("Another update is installing packages right now");
    answer = () => new Response('{"code":"clawbox_update","error":"raw"}', { status: 409 });
    fireEvent.click(screen.getByRole("button", { name: "Check for Ubuntu updates" }));
    await waitFor(() => expect(screen.getByTestId("ubuntu-update-error")).toHaveTextContent("A ClawBox update is running."));
  });

  it("asks again when the first read, or the one after a start, gets no answer", async () => {
    const real = vi.mocked(fetch).getMockImplementation()!;
    let down = true;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (down && !init?.method && String(input).includes("/setup-api/update/ubuntu")) throw new TypeError("fetch failed");
      return real(input, init);
    });
    ubuntu = listed;
    render(<SystemUpdateApp />);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/setup-api/update/ubuntu", { cache: "no-store" }));
    down = false;
    fireEvent.click(await screen.findByRole("button", { name: "Update Ubuntu" }, { timeout: 4_000 }));
    answer = () => { down = true; return new Response('{"started":true}'); };
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Install updates" }));
    await waitFor(() => expect(posts).toHaveLength(1));
    ubuntu = { ...listed, running: { action: "apply", step: "download", detail: "", packages: [] } };
    down = false;
    expect(await screen.findByTestId("ubuntu-update-progress", {}, { timeout: 4_000 })).toBeInTheDocument();
  });

  it("follows an install whose start reached the box but whose answer was lost", async () => {
    ubuntu = listed;
    render(<SystemUpdateApp />);
    fireEvent.click(await screen.findByRole("button", { name: "Update Ubuntu" }));
    answer = () => {
      ubuntu = { ...listed, running: { action: "apply", step: "download", detail: "", packages: [] } };
      throw new TypeError("fetch failed");
    };
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Install updates" }));
    expect(await screen.findByTestId("ubuntu-update-error")).toHaveTextContent("Ubuntu could not be updated. Try again.");
    expect(await screen.findByTestId("ubuntu-update-progress", {}, { timeout: 4_000 })).toBeInTheDocument();
    ubuntu = { ...idle, apply: { ok: true, code: "", error: "", at: Date.now(), packages: [pkg("curl")] } };
    await waitFor(() => expect(screen.queryByTestId("ubuntu-update-progress")).toBeNull(), { timeout: 4_000 });
    expect(screen.queryByTestId("ubuntu-update-error")).toBeNull();
  });

  it("shows how the other run ended after a start refused because of it", async () => {
    ubuntu = listed;
    render(<SystemUpdateApp />);
    fireEvent.click(await screen.findByRole("button", { name: "Update Ubuntu" }));
    answer = () => {
      ubuntu = { ...listed, running: { action: "apply", step: "install", detail: "", packages: [] } };
      return new Response('{"code":"running","error":"raw"}', { status: 409 });
    };
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Install updates" }));
    expect(await screen.findByTestId("ubuntu-update-progress")).toBeInTheDocument();
    ubuntu = { ...idle, apply: { ok: false, code: "install", error: "raw", at: Date.now(), packages: [] } };
    await waitFor(() => expect(screen.getByTestId("ubuntu-update-error")).toHaveTextContent("Not every update was installed."), { timeout: 4_000 });
  });

  it("draws nothing on a PC whose install has no such step", async () => {
    ubuntu = { ...idle, supported: false };
    render(<SystemUpdateApp />);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/setup-api/update/ubuntu", { cache: "no-store" }));
    expect(screen.queryByTestId("ubuntu-update")).toBeNull();
  });
});
