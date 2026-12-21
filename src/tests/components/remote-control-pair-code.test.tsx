/**
 * Settings → Remote Control → Pair a phone (TASK-3703): a code still being
 * made when Remote Access changes its address is dropped, so no QR for the old
 * address appears; a code made with no change in between is shown. A code on
 * screen goes for good when Remote Access goes off or moves: it does not come
 * back with the same address.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import RemoteControlPanel from "@/components/RemoteControlPanel";

// One `t` for every render: the panel's status poll restarts whenever `t`
// changes, and a new one per render would poll without pause.
vi.mock("@/lib/i18n", () => {
  const t = (key: string) => key;
  return { useT: () => ({ t }) };
});

vi.mock("@/lib/clipboard", () => ({ copyToClipboard: vi.fn(async () => true) }));

const ADDRESS_A = "https://first-address-words.trycloudflare.com";
const ADDRESS_B = "https://second-address-words.trycloudflare.com";

let address = ADDRESS_A;
/** The Remote Access service the status poll reports. */
let service = "active";
/** The device-list answer makeCode waits for, released by the test. */
let releaseDevices: (() => void) | null = null;
let holdDevices = false;
/** The device list, and the answer of GET /login-api/pair/push (TASK-3704): 403 is a member's. */
let deviceList: unknown[] = [];
let pushAnswer: { status: number; body: unknown; after?: () => void } = { status: 403, body: { error: "owner_only" } };
/** The answer of POST /login-api/pair/push. */
let postAnswer: { status: number; body: unknown } = { status: 200, body: { ok: true, enabled: true } };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  // The status poll runs every 15 s once an address shows; the test steps it.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  address = ADDRESS_A;
  service = "active";
  holdDevices = false;
  releaseDevices = null;
  deviceList = [];
  pushAnswer = { status: 403, body: { error: "owner_only" } };
  postAnswer = { status: 200, body: { ok: true, enabled: true } };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/login-api/pair/devices")) {
      if (holdDevices) {
        await new Promise<void>((resolve) => { releaseDevices = resolve; });
      }
      return json({ devices: deviceList });
    }
    if (url.startsWith("/login-api/pair/push")) {
      const method = init?.method ?? "GET";
      if (method === "GET") pushAnswer.after?.();
      return method === "GET" ? json(pushAnswer.body, pushAnswer.status)
        : method === "POST" ? json(postAnswer.body, postAnswer.status) : json({ ok: true });
    }
    if (url === "/login-api/pair" && init?.method === "POST") {
      return json({ url: `${address}/login-api/pair?t=${"a".repeat(64)}`, id: "0123456789abcdef", expiresAt: Date.now() + 300_000 });
    }
    return json({
      tunnel: { installed: true, service, url: service === "active" ? address : null, history: [] },
      portalAddDeviceUrl: "https://clawbox.com/addDevice",
      portalWeb: "https://clawbox.com",
    });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function showCode() {
  render(<RemoteControlPanel />);
  const button = await screen.findByRole("button", { name: "remoteControl.pair.show" });
  holdDevices = true;
  fireEvent.click(button);
  await waitFor(() => expect(releaseDevices).not.toBeNull());
}

describe("Pair a phone — a code made across an address change", () => {
  it("is dropped: no QR for the old address once Remote Access moved", async () => {
    await showCode();
    // The tunnel comes back on another address while the code is being made.
    address = ADDRESS_B;
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(await screen.findByText(ADDRESS_B)).toBeInTheDocument();
    await act(async () => { releaseDevices!(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.queryByTestId("pair-phone-qr")).toBeNull();
  });

  it("is shown when nothing changed while it was made", async () => {
    await showCode();
    await act(async () => { releaseDevices!(); });
    expect(await screen.findByTestId("pair-phone-qr")).toBeInTheDocument();
  });
});

describe("Pair a phone — a code on screen", () => {
  /** Let the status poll see the next answer. */
  const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(15_000); });

  async function qrOnScreen() {
    await showCode();
    await act(async () => { releaseDevices!(); });
    holdDevices = false;
    expect(await screen.findByTestId("pair-phone-qr")).toBeInTheDocument();
  }

  it("goes for good when the address changes, also once the address comes back", async () => {
    await qrOnScreen();
    address = ADDRESS_B;
    await poll();
    expect(await screen.findByText(ADDRESS_B)).toBeInTheDocument();
    expect(screen.queryByTestId("pair-phone-qr")).toBeNull();

    address = ADDRESS_A;
    await poll();
    expect(await screen.findByText(ADDRESS_A)).toBeInTheDocument();
    expect(screen.queryByTestId("pair-phone-qr")).toBeNull();
    expect(screen.getByRole("button", { name: "remoteControl.pair.show" })).toBeInTheDocument();
  });

  it("goes for good when Remote Access turns off, also once it is back on the same address", async () => {
    await qrOnScreen();
    service = "inactive";
    await poll();
    await waitFor(() => expect(screen.queryByText(ADDRESS_A)).toBeNull());
    expect(screen.queryByTestId("pair-phone-qr")).toBeNull();

    service = "active";
    await poll();
    expect(await screen.findByText(ADDRESS_A)).toBeInTheDocument();
    expect(screen.queryByTestId("pair-phone-qr")).toBeNull();
    expect(screen.getByRole("button", { name: "remoteControl.pair.show" })).toBeInTheDocument();
  });
});

describe("Pair a phone — notifications (TASK-3704)", () => {
  const at = "2026-12-18T10:00:00.000Z";
  const THIS_PHONE = { id: "a".repeat(32), username: "owner", name: "Android · Chrome", pairedAt: at, lastSeen: at, push: false, current: true };
  const PHONE_ON = { ...THIS_PHONE, id: "b".repeat(32), name: "iPhone · Safari", push: true, current: false };
  const PHONE_OFF = { ...THIS_PHONE, id: "c".repeat(32), name: "Android · Firefox", push: false, current: false };
  const SUB_JSON = { endpoint: "https://fcm.googleapis.com/fcm/send/test", keys: { p256dh: "BPlaceholder", auth: "APlaceholder" } };
  const calls = () => (fetch as unknown as { mock: { calls: [RequestInfo | URL, RequestInit | undefined][] } }).mock.calls
    .map(([url, init]) => ({ url: String(url), method: init?.method ?? "GET", body: init?.body }));

  /** A browser that can have push: a secure context with the Notification, PushManager and service worker APIs, recorded. */
  function pushBrowser(secure = true) {
    const order: string[] = [];
    const subscription = { toJSON: () => SUB_JSON, unsubscribe: vi.fn(async () => true) };
    const pushManager = {
      getSubscription: vi.fn(async () => null),
      subscribe: vi.fn(async (_opts: PushSubscriptionOptionsInit) => { order.push("subscribe"); return subscription; }),
    };
    const register = vi.fn(async (_url: string, _opts: RegistrationOptions) => { order.push("register"); return { active: {}, pushManager }; });
    const requestPermission = vi.fn(async () => { order.push("permission"); return "granted"; });
    Object.defineProperty(window, "isSecureContext", { value: secure, configurable: true });
    vi.stubGlobal("PushManager", function PushManager() {});
    vi.stubGlobal("Notification", Object.assign(function Notification() {}, { permission: "default", requestPermission }));
    Object.defineProperty(navigator, "serviceWorker", { value: { register, getRegistration: vi.fn(async () => undefined) }, configurable: true });
    return { order, register, pushManager, requestPermission, subscription };
  }

  afterEach(() => {
    delete (window as { isSecureContext?: boolean }).isSecureContext;
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  });

  it("the owner's phone gets the switch on its own row; other rows say on or off, and one that is on can be switched off", async () => {
    pushBrowser();
    deviceList = [THIS_PHONE, PHONE_ON, PHONE_OFF];
    pushAnswer = { status: 200, body: { publicKey: "BPlaceholderKey", enabled: false } };
    render(<RemoteControlPanel />);
    const toggle = await screen.findByRole("switch", { name: "remoteControl.pair.pushLabel" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    expect(screen.getByText("remoteControl.pair.pushOn")).toBeInTheDocument();
    expect(screen.getByText("remoteControl.pair.pushOff")).toBeInTheDocument();
    expect(screen.queryByTestId("push-blocked")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "remoteControl.pair.pushTurnOff" }));
    await waitFor(() => expect(calls()).toContainEqual(expect.objectContaining({ url: `/login-api/pair/push?id=${PHONE_ON.id}`, method: "DELETE" })));
  });

  it("switching on asks for permission inside the tap, then registers the push worker under its narrow scope, subscribes and tells the box", async () => {
    const browser = pushBrowser();
    deviceList = [THIS_PHONE];
    pushAnswer = { status: 200, body: { publicKey: "BPlaceholderKey", enabled: false } };
    render(<RemoteControlPanel />);
    fireEvent.click(await screen.findByRole("switch", { name: "remoteControl.pair.pushLabel" }));
    await waitFor(() => expect(calls()).toContainEqual(expect.objectContaining({ url: "/login-api/pair/push", method: "POST" })));
    expect(browser.order).toEqual(["permission", "register", "subscribe"]);
    expect(browser.register).toHaveBeenCalledWith("/push-sw.js", { scope: "/push-sw/" });
    const opts = browser.pushManager.subscribe.mock.calls[0][0];
    expect(opts.userVisibleOnly).toBe(true);
    expect(opts.applicationServerKey).toBeInstanceOf(Uint8Array);
    // With the key it subscribed with, so the box can refuse one it no longer has.
    expect(JSON.parse(String(calls().find((c) => c.method === "POST" && c.url === "/login-api/pair/push")?.body))).toEqual({ ...SUB_JSON, publicKey: "BPlaceholderKey" });
  });

  it("a key the box no longer has (409 stale_key): the new subscription goes again and the switch says it failed", async () => {
    const browser = pushBrowser();
    deviceList = [THIS_PHONE];
    pushAnswer = { status: 200, body: { publicKey: "BPlaceholderKey", enabled: false } };
    postAnswer = { status: 409, body: { error: "This phone subscribed with a key the box no longer has.", code: "stale_key" } };
    render(<RemoteControlPanel />);
    fireEvent.click(await screen.findByRole("switch", { name: "remoteControl.pair.pushLabel" }));
    expect(await screen.findByText("remoteControl.pair.pushFailed")).toBeInTheDocument();
    expect(JSON.parse(String(calls().find((c) => c.method === "POST" && c.url === "/login-api/pair/push")?.body))).toEqual({ ...SUB_JSON, publicKey: "BPlaceholderKey" });
    expect(browser.subscription.unsubscribe).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("switch", { name: "remoteControl.pair.pushLabel" })).toHaveAttribute("aria-checked", "false");
  });

  /** The box's key, one per GET of /login-api/pair/push in turn (the last one stays), each read recorded in `order`. */
  function keysInTurn(order: string[], keys: string[]) {
    let gets = 0;
    pushAnswer = { status: 200, body: null, after: () => {
      const key = keys[Math.min(gets++, keys.length - 1)];
      pushAnswer.body = { publicKey: key, enabled: false };
      order.push(`key:${key}`);
    } };
  }

  /** POST /login-api/pair/push answered in turn by `answers` (the last one stays). */
  function postsInTurn(answers: { status: number; body: unknown }[]) {
    let n = 0;
    const answer = fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/login-api/pair/push" && init?.method === "POST") {
        const { status, body } = answers[Math.min(n++, answers.length - 1)];
        return json(body, status);
      }
      return answer(input, init);
    }));
  }

  const posted = () => calls().filter((c) => c.method === "POST" && c.url === "/login-api/pair/push").map((c) => JSON.parse(String(c.body)).publicKey);
  const keyBytes = (key: string) => Array.from(Buffer.from(key, "base64"));
  const STALE = { status: 409, body: { error: "x", code: "stale_key" } };

  it("a page holding an old key reads the box's key before any subscription goes, takes the new one and subscribes with it", async () => {
    const browser = pushBrowser();
    // The phone's working subscription, made with the box's key now.
    const working = { unsubscribe: vi.fn(async () => { browser.order.push("unsubscribe"); return true; }) };
    browser.pushManager.getSubscription.mockImplementation(async () => working as never);
    deviceList = [THIS_PHONE];
    keysInTurn(browser.order, ["BOldKey", "BNewKey"]);
    render(<RemoteControlPanel />);
    fireEvent.click(await screen.findByRole("switch", { name: "remoteControl.pair.pushLabel" }));
    await waitFor(() => expect(posted()).toEqual(["BNewKey"]), { timeout: 2000 });
    expect(browser.order.indexOf("key:BNewKey")).toBeLessThan(browser.order.indexOf("unsubscribe"));
    expect(keyBytes("BNewKey")).toEqual(Array.from(browser.pushManager.subscribe.mock.calls[0][0].applicationServerKey as Uint8Array));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByText("remoteControl.pair.pushFailed")).toBeNull();
  });

  it("a key read that fails on the tap leaves the phone's working subscription alone and says it failed", async () => {
    const browser = pushBrowser();
    const working = { unsubscribe: vi.fn(async () => true) };
    browser.pushManager.getSubscription.mockImplementation(async () => working as never);
    deviceList = [THIS_PHONE];
    let gets = 0;
    pushAnswer = { status: 200, body: { publicKey: "BOldKey", enabled: false }, after: () => {
      if (++gets > 1) pushAnswer = { status: 503, body: { error: "x" } };
    } };
    render(<RemoteControlPanel />);
    fireEvent.click(await screen.findByRole("switch", { name: "remoteControl.pair.pushLabel" }));
    expect(await screen.findByText("remoteControl.pair.pushFailed", {}, { timeout: 2000 })).toBeInTheDocument();
    expect(working.unsubscribe).not.toHaveBeenCalled();
    expect(browser.pushManager.subscribe).not.toHaveBeenCalled();
    expect(posted()).toEqual([]);
  });

  it("a 409 stale_key reads the key again, takes it, and tries once more with it", async () => {
    const browser = pushBrowser();
    deviceList = [THIS_PHONE];
    // Mount, the tap's read, then the read after the 409: a reset in between.
    keysInTurn(browser.order, ["BOldKey", "BOldKey", "BNewKey"]);
    postsInTurn([STALE, { status: 200, body: { ok: true, enabled: true } }]);
    render(<RemoteControlPanel />);
    fireEvent.click(await screen.findByRole("switch", { name: "remoteControl.pair.pushLabel" }));
    await waitFor(() => expect(posted()).toEqual(["BOldKey", "BNewKey"]), { timeout: 2000 });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByText("remoteControl.pair.pushFailed")).toBeNull();
    expect(browser.subscription.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("tries once more at most: a key that changes on every read ends in failure after two posts", async () => {
    const browser = pushBrowser();
    deviceList = [THIS_PHONE];
    keysInTurn(browser.order, ["BKeyAAA", "BKeyBBB", "BKeyCCC", "BKeyDDD"]);
    postsInTurn([STALE]);
    render(<RemoteControlPanel />);
    fireEvent.click(await screen.findByRole("switch", { name: "remoteControl.pair.pushLabel" }));
    expect(await screen.findByText("remoteControl.pair.pushFailed")).toBeInTheDocument();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(posted()).toEqual(["BKeyBBB", "BKeyCCC"]);
    expect(browser.order.filter((o) => o.startsWith("key:"))).toEqual(["key:BKeyAAA", "key:BKeyBBB", "key:BKeyCCC"]);
    expect(browser.subscription.unsubscribe).toHaveBeenCalledTimes(2);
  });

  it("reads the list again once the box answered the key, so a row a key reset dropped does not keep its switch on", async () => {
    pushBrowser();
    // The list is read before the reset, the key after it (the reset dropped every subscription).
    deviceList = [{ ...THIS_PHONE, push: true }];
    pushAnswer = { status: 200, body: { publicKey: "BPlaceholderKey", enabled: false }, after: () => { deviceList = [THIS_PHONE]; } };
    render(<RemoteControlPanel />);
    const toggle = await screen.findByRole("switch", { name: "remoteControl.pair.pushLabel" });
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    expect(calls().filter((c) => c.url.startsWith("/login-api/pair/devices"))).toHaveLength(2);
  });

  it("keeps the newer list when the read sent first answers last", async () => {
    pushBrowser();
    deviceList = [THIS_PHONE];
    pushAnswer = { status: 200, body: { publicKey: "BPlaceholderKey", enabled: false } };
    // The mount read, from before a key reset, is slow: it answers after the refresh.
    const answer = fetch;
    let releaseFirst: (() => void) | null = null;
    let first = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (first && String(input).startsWith("/login-api/pair/devices")) {
        first = false;
        const stale = json({ devices: [{ ...THIS_PHONE, push: true }] });
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
        return stale;
      }
      return answer(input, init);
    }));
    render(<RemoteControlPanel />);
    const toggle = await screen.findByRole("switch", { name: "remoteControl.pair.pushLabel" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    await act(async () => { releaseFirst?.(); await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.getByRole("switch", { name: "remoteControl.pair.pushLabel" })).toHaveAttribute("aria-checked", "false");
  });

  /**
   * Device-list GETs answered in turn by `answers` (a promise holds one back);
   * the rest by the suite's stub. `keyAfterMount`: the key's GET answers only
   * once the mount read has.
   */
  function listReads(answers: Record<number, () => Promise<Response> | Response>, keyAfterMount = false) {
    const answer = fetch;
    let n = 0;
    let mountAnswered = () => {};
    const mount = new Promise<void>((r) => { mountAnswered = r; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const get = (init?.method ?? "GET") === "GET";
      if (url.startsWith("/login-api/pair/devices") && get) {
        n += 1;
        const res = answers[n] ? await answers[n]() : await answer(input, init);
        if (n === 1) mountAnswered();
        return res;
      }
      if (keyAfterMount && url.startsWith("/login-api/pair/push") && get) await mount;
      return answer(input, init);
    }));
    return () => n;
  }

  it("a failed newer read never discards an older read's list: the mount read answering after a failed refresh is shown", async () => {
    pushBrowser();
    deviceList = [THIS_PHONE];
    pushAnswer = { status: 200, body: { publicKey: "BPlaceholderKey", enabled: false } };
    let releaseFirst: (() => void) | null = null;
    const reads = listReads({
      1: async () => { const list = json({ devices: [THIS_PHONE] }); await new Promise<void>((r) => { releaseFirst = r; }); return list; },
      2: () => json({ error: "x" }, 500),
    });
    render(<RemoteControlPanel />);
    await waitFor(() => expect(reads()).toBe(2));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    await act(async () => { releaseFirst?.(); await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.getByRole("switch", { name: "remoteControl.pair.pushLabel" })).toHaveAttribute("aria-checked", "false");
  });

  it("a failed newer read never discards an older read's list: a refresh answering after a failed one is shown", async () => {
    pushBrowser();
    deviceList = [THIS_PHONE, PHONE_ON];
    pushAnswer = { status: 200, body: { publicKey: "BPlaceholderKey", enabled: false } };
    let releaseSecond: (() => void) | null = null;
    const reads = listReads({
      // The refresh after the key: it says the other phone is off now, and answers late.
      2: async () => { const list = json({ devices: [THIS_PHONE, { ...PHONE_ON, push: false }] }); await new Promise<void>((r) => { releaseSecond = r; }); return list; },
      // The read after a Revoke fails.
      3: () => json({ error: "x" }, 500),
    }, true);
    render(<RemoteControlPanel />);
    expect(await screen.findByText("remoteControl.pair.pushOn")).toBeInTheDocument();
    await waitFor(() => expect(reads()).toBe(2));
    fireEvent.click(screen.getAllByRole("button", { name: "remoteControl.pair.revoke" })[0]);
    await waitFor(() => expect(reads()).toBe(3));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    await act(async () => { releaseSecond?.(); await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByText("remoteControl.pair.pushOn")).toBeNull();
    expect(screen.getAllByText("remoteControl.pair.pushOff")).toHaveLength(1);
  });

  it.each([404, 409, 503])("reads the list again on the owner's %i too: another phone a key reset dropped reads off", async (status) => {
    pushBrowser();
    deviceList = [{ ...THIS_PHONE, current: false }, PHONE_ON];
    pushAnswer = { status, body: { error: "x" }, after: () => { deviceList = [{ ...THIS_PHONE, current: false }, { ...PHONE_ON, push: false }]; } };
    render(<RemoteControlPanel />);
    await waitFor(() => expect(screen.getAllByText("remoteControl.pair.pushOff")).toHaveLength(2));
    expect(screen.queryByText("remoteControl.pair.pushOn")).toBeNull();
    expect(calls().filter((c) => c.url.startsWith("/login-api/pair/devices"))).toHaveLength(2);
  });

  it("says plainly when push cannot work here, and sends nothing: not a secure context", async () => {
    const browser = pushBrowser(false);
    deviceList = [THIS_PHONE];
    pushAnswer = { status: 200, body: { publicKey: "BPlaceholderKey", enabled: false } };
    render(<RemoteControlPanel />);
    expect(await screen.findByTestId("push-blocked")).toHaveTextContent("remoteControl.pair.pushInsecure");
    fireEvent.click(screen.getByRole("switch", { name: "remoteControl.pair.pushLabel" }));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(browser.requestPermission).not.toHaveBeenCalled();
    expect(calls().some((c) => c.method === "POST" && c.url === "/login-api/pair/push")).toBe(false);
  });

  it.each([
    [404, { error: "No such device." }],
    [503, { error: "Notifications are not available on this box." }],
  ])("the owner's phone answered %i still sees the other phones' on/off and can switch one off, with no switch of its own", async (status, body) => {
    pushBrowser();
    deviceList = [THIS_PHONE, PHONE_ON, PHONE_OFF];
    pushAnswer = { status, body };
    render(<RemoteControlPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "remoteControl.pair.pushTurnOff" }));
    expect(screen.getAllByText("remoteControl.pair.pushOn")).toHaveLength(1);
    expect(screen.getAllByText("remoteControl.pair.pushOff")).toHaveLength(2);
    expect(screen.queryByRole("switch")).toBeNull();
    if (status === 503) expect(screen.getByTestId("push-unavailable")).toHaveTextContent("remoteControl.pair.pushFailed");
    else expect(screen.queryByTestId("push-unavailable")).toBeNull();
    await waitFor(() => expect(calls()).toContainEqual(expect.objectContaining({ url: `/login-api/pair/push?id=${PHONE_ON.id}`, method: "DELETE" })));
  });

  it("a member sees no switch and no on/off", async () => {
    deviceList = [{ ...THIS_PHONE, username: "alice" }];
    render(<RemoteControlPanel />);
    expect(await screen.findByTestId("paired-devices")).toBeInTheDocument();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByText("remoteControl.pair.pushOff")).toBeNull();
    // A member's 403 leaves the list as it was read: nothing to refresh for.
    expect(calls().filter((c) => c.url.startsWith("/login-api/pair/devices"))).toHaveLength(1);
  });
});
