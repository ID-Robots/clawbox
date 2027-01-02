import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@/tests/helpers/test-utils";
import RemoteControlPanel from "@/components/RemoteControlPanel";
import { MobileBackSuspended } from "@/lib/mobile-back";

/** What i18n says of the language: nothing in most tests. */
const language: { locale?: string; localeResolved?: boolean } = {};
vi.mock("@/lib/i18n", () => ({
  useT: (() => {
    const strings: Record<string, string> = {
      "remoteControl.loadFailed": "Failed to load status",
      "remoteControl.tunnelInstallButton": "Install Cloudflare Tunnel",
    };
    const t = (key: string) => strings[key] ?? key;
    return () => ({ t, ...language });
  })(),
}));

vi.mock("@/lib/clipboard", () => ({ copyToClipboard: vi.fn(async () => true) }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete language.locale;
  delete language.localeResolved;
});

describe("RemoteControlPanel status availability", () => {
  it("does not offer tunnel installation when status cannot be read", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => null,
    })));

    render(<RemoteControlPanel />);

    expect(await screen.findByText("Failed to load status")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Install Cloudflare Tunnel/ })).toBeNull();
  });

  it("offers tunnel installation only after status explicitly reports it absent", async () => {
    const absentStatus = {
      tunnel: { installed: false, service: "inactive", url: null },
      portalAddDeviceUrl: "https://clawbox.com/addDevice",
      portalWeb: "https://clawbox.com",
    };
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => absentStatus,
    })));

    render(<RemoteControlPanel />);

    expect(await screen.findByRole("button", { name: /Install Cloudflare Tunnel/ }))
      .toBeInTheDocument();
  });

  it("keeps the newer link when an answer from before it was minimized comes last", async () => {
    const answers: ((url: string) => void)[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      if (!String(input).includes("/portal/status")) return Response.json({ devices: [] });
      const url = await new Promise<string>((go) => { answers.push(go); });
      return Response.json({ tunnel: { installed: true, service: "active", url, history: [] }, portalAddDeviceUrl: "https://clawbox.com/addDevice", portalWeb: "https://clawbox.com" });
    }));
    const panel = (minimized: boolean) => <MobileBackSuspended value={minimized}><RemoteControlPanel /></MobileBackSuspended>;
    const { rerender } = render(panel(false));
    await waitFor(() => expect(answers).toHaveLength(1));
    rerender(panel(true));
    rerender(panel(false));
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => { answers[1]("https://new.example.com"); });
    expect(await screen.findByTestId("remote-control-tunnel-url")).toHaveTextContent("https://new.example.com");
    await act(async () => { answers[0]("https://old.example.com"); await new Promise((go) => setTimeout(go, 20)); });
    expect(screen.getByTestId("remote-control-tunnel-url")).toHaveTextContent("https://new.example.com");
  });

  it("writes no date in the language that only stands in until the owner's is known", async () => {
    const phone = { id: "p1", username: "alice", name: "Phone", pairedAt: "2026-09-30T10:00:00.000Z", lastSeen: "2026-09-30T10:00:00.000Z" };
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => Response.json(String(input).includes("/pair/devices") ? { devices: [phone] }
      : { tunnel: { installed: true, service: "active", url: "https://box.example.com", history: [] }, portalAddDeviceUrl: "https://clawbox.com/addDevice", portalWeb: "https://clawbox.com" })));
    const written = vi.spyOn(Date.prototype, "toLocaleString");
    const languages = () => written.mock.calls.filter(([, how]) => how?.dateStyle).map(([locale]) => locale);
    Object.assign(language, { locale: "en", localeResolved: false });
    const { rerender } = render(<RemoteControlPanel />);
    await screen.findByText(/alice/);
    expect(languages()).not.toContain("en");
    Object.assign(language, { locale: "de", localeResolved: true });
    rerender(<RemoteControlPanel />);
    await waitFor(() => expect(languages()).toContain("de"));
  });
});
