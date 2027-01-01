import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CallCard from "@/components/CallCard";
import CallScreen from "@/components/CallScreen";
import type { CallControls } from "@/hooks/useCall";
import { IDLE_CALL } from "@/lib/call/call-state";
import { browserCallMedia } from "@/lib/call/engine-simple";
import { createLiveWords } from "@/lib/call/live-words";

/** The Louder button of a call (TASK-4178): what is heard with it on and off, in both kinds of call. */

class FakeNode {
  to = new Set<FakeNode>();
  gain = { value: 1 };
  threshold = { value: 0 }; knee = { value: 0 }; ratio = { value: 0 }; attack = { value: 0 }; release = { value: 0 };
  constructor(readonly name: string, readonly plays?: unknown) {}
  connect(next: FakeNode) { this.to.add(next); return next; }
  disconnect() { this.to.clear(); }
}
let contexts: FakeContext[];
let startsAs: string;
class FakeContext extends EventTarget {
  state = startsAs;
  destination = new FakeNode("out");
  nodes: FakeNode[] = [];
  constructor() { super(); contexts.push(this); }
  private node(name: string, plays?: unknown) { const node = new FakeNode(name, plays); this.nodes.push(node); return node; }
  createGain() { return this.node("gain"); }
  createDynamicsCompressor() { return this.node("limiter"); }
  createMediaElementSource(element: unknown) { return this.node("clip", element); }
  createMediaStreamSource(stream: unknown) { return this.node("stream", stream); }
  async resume() {}
  async close() { this.state = "closed"; }
  become(state: string) { this.state = state; this.dispatchEvent(new Event("statechange")); }
}

let playing: WeakSet<HTMLMediaElement>;
let output: HTMLAudioElement;

/** The contexts that are open: the one a call tries out is closed again at once. */
const open = () => contexts.filter((context) => context.state !== "closed");

/** Everything that reaches the ear now, and by which way. */
function heard(): string[] {
  const ways = !output.paused && !output.muted ? ["as before"] : [];
  for (const context of contexts) {
    if (context.state !== "running") continue;
    const follow = (node: FakeNode, way: string[]): void => node.to.forEach((next) => (next === context.destination ? void ways.push(way.join(" > ")) : follow(next, [...way, next.name])));
    for (const node of context.nodes) {
      if (node.name === "stream" || (node.name === "clip" && !(node.plays as HTMLAudioElement).paused)) follow(node, [node.name]);
    }
  }
  return ways;
}

beforeEach(() => {
  localStorage.clear();
  contexts = [];
  startsAs = "running";
  playing = new WeakSet();
  output = new Audio();
  vi.stubGlobal("AudioContext", FakeContext);
  vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(function (this: HTMLMediaElement) { return !playing.has(this); });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
    if (playing.has(this)) return;
    playing.add(this);
    this.dispatchEvent(new Event("play"));
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    if (playing.delete(this)) this.dispatchEvent(new Event("pause"));
  });
  URL.createObjectURL = () => "blob:clip";
  URL.revokeObjectURL = () => {};
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function view(View: typeof CallCard = CallCard, phase: CallControls["state"]["phase"] = "listening") {
  const call: CallControls = {
    state: { ...IDLE_CALL, phase }, engine: "simple", fullDuplex: false, sayHello: false, pausesSoon: false, about: null, secondsLeft: null, failure: null, words: createLiveWords(),
    dismissFailure() {}, start() {}, hangUp() {}, hangUpIn() {}, toggleMute() {}, pause() {}, resume() {}, setMinimised() {}, interrupt() {}, outputLevel: () => 0, output: () => output,
    sharing: false, shareScreen() {}, stopSharing() {},
  };
  return <View call={call} name="Nova" />;
}
const show = (...of: Parameters<typeof view>) => render(view(...of));
const button = () => screen.getByTestId("call-speaker");
const press = () => { fireEvent.click(button()); };

/** The two kinds of sound a call's element is given. */
const line = { getAudioTracks: () => [] } as unknown as MediaStream;
const KINDS = [
  ["a live call", "stream", () => { output.srcObject = line; void output.play(); return () => {}; }],
  ["a simple call", "clip", () => {
    const stop = new AbortController();
    void browserCallMedia.play(output, new Blob(["voice"]), stop.signal);
    return () => stop.abort();
  }],
] as const;

describe.each(KINDS)("in %s", (_which, source, speak) => {
  const LOUD = [`${source} > limiter > gain`];

  it("raises the volume through a limiter, and off is exactly what was there before", () => {
    speak();
    show();
    expect(button().getAttribute("aria-label")).toBe("Louder");
    expect([button().getAttribute("aria-pressed"), heard(), open().length]).toEqual(["false", ["as before"], 0]);
    press();
    expect([button().getAttribute("aria-pressed"), heard()]).toEqual(["true", LOUD]);
    expect(contexts.at(-1)!.nodes.find((node) => node.name === "gain")!.gain.value).toBeGreaterThan(1);
    press();
    expect([button().getAttribute("aria-pressed"), heard(), contexts.at(-1)!.state]).toEqual(["false", ["as before"], "closed"]);
  });

  it("goes on with whatever is said next, and is silent at once when it is cut short", () => {
    show();
    press();
    const cut = speak();
    expect(heard()).toEqual(LOUD);
    act(() => { cut(); output.pause(); });
    expect(heard()).toEqual([]);
    speak();
    expect(heard()).toEqual(LOUD);
  });

  it("is heard as before for as long as the browser holds the louder way back", () => {
    startsAs = "suspended";
    speak();
    show();
    press();
    expect(heard()).toEqual(["as before"]);
    contexts.at(-1)!.become("running");
    expect(heard()).toEqual(LOUD);
    contexts.at(-1)!.become("interrupted");
    expect(heard()).toEqual(["as before"]);
  });

  it("is as before once the call's view has gone", () => {
    speak();
    const view = show();
    press();
    view.unmount();
    expect(heard()).toEqual(["as before"]);
  });
});

it("plays a clip on from where it is, and as before where the browser refuses the second player", async () => {
  output.src = "blob:clip";
  void output.play();
  output.currentTime = 1.5;
  show();
  press();
  const clip = contexts.at(-1)!.nodes.find((node) => node.name === "clip")!.plays as HTMLAudioElement;
  expect([clip.src, clip.currentTime]).toEqual([output.src, 1.5]);
  press();
  vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
  press();
  await waitFor(() => expect(heard()).toEqual(["as before"]));
});

it("takes the choice where the browser's storage is full, and keeps it for as long as the page is there", () => {
  void output.play();
  output.srcObject = line;
  show();
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
  for (const [pressed, sound] of [["true", ["stream > limiter > gain"]], ["false", ["as before"]], ["true", ["stream > limiter > gain"]]]) {
    press();
    expect([button().getAttribute("aria-pressed"), heard()]).toEqual([pressed, sound]);
  }
  cleanup();
  show();
  expect(button().getAttribute("aria-pressed")).toBe("true");
  full.mockRestore();
  press();
  expect([button().getAttribute("aria-pressed"), localStorage.getItem("clawbox-call-louder")]).toEqual(["false", "0"]);
});

const refusing = class { constructor() { throw new DOMException("no", "NotSupportedError"); } };

it("goes, and the call sounds as before, when the browser refuses the louder way only at the press", () => {
  void output.play();
  show();
  vi.stubGlobal("AudioContext", refusing);
  press();
  expect(screen.getByTestId("call-end")).toBeTruthy();
  expect(screen.queryByTestId("call-speaker")).toBeNull();
  expect(heard()).toEqual(["as before"]);
});

it.each([["the desktop", CallCard], ["a phone", CallScreen]])("is remembered on this device, on %s", (_where, View) => {
  show(View);
  press();
  cleanup();
  show(View);
  expect(button().getAttribute("aria-pressed")).toBe("true");
  void output.play();
  press();
  cleanup();
  show(View);
  expect(button().getAttribute("aria-pressed")).toBe("false");
});

const outputs = (...labels: string[]) => {
  const setSinkId = vi.fn(async () => {});
  Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", { value: setSinkId, configurable: true });
  Object.defineProperty(navigator, "mediaDevices", { value: { enumerateDevices: async () => labels.map((label) => ({ kind: "audiooutput", deviceId: label, label })) }, configurable: true });
  return setSinkId;
};
const noOutputs = () => { delete (HTMLMediaElement.prototype as { setSinkId?: unknown }).setSinkId; Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true }); };

describe("where the browser lets a page choose the output", () => {
  afterEach(noOutputs);

  it("sends the sound to the loudspeaker beside an earpiece, and raises the volume when that is refused", async () => {
    const setSinkId = outputs("Headset earpiece", "Speakerphone");
    output.srcObject = line;
    void output.play();
    show();
    await act(async () => {});
    press();
    await waitFor(() => expect(setSinkId).toHaveBeenLastCalledWith("Speakerphone"));
    expect([heard(), open().length]).toEqual([["as before"], 0]);
    press();
    await waitFor(() => expect(setSinkId).toHaveBeenLastCalledWith(""));
    setSinkId.mockRejectedValueOnce(new Error("unplugged"));
    press();
    await waitFor(() => expect(heard()).toEqual(["stream > limiter > gain"]));
  });

  it("ends on the loudspeaker when it is pressed on, off and on again faster than the browser changes over", async () => {
    const setSinkId = outputs("Headset earpiece", "Speakerphone");
    const landed: string[] = [];
    let wait = 30;
    setSinkId.mockImplementation((async (id: string) => { await new Promise((done) => { setTimeout(done, (wait -= 10)); }); landed.push(id); }) as never);
    show();
    await act(async () => {});
    press(); press(); press();
    await waitFor(() => expect(landed).toEqual(["Speakerphone", "", "Speakerphone"]));
  });

  it("never moves it from headphones to a loudspeaker", async () => {
    const setSinkId = outputs("Headphones", "Speakers");
    show();
    await act(async () => {});
    press();
    expect(setSinkId).not.toHaveBeenCalled();
    expect(open()).toHaveLength(1);
  });

  it.each(["Headphones", "Bluetooth headset", "Earbuds speaker", "USB audio"])("raises the volume instead where \"%s\" is listed beside the earpiece and the loudspeaker", async (other) => {
    localStorage.setItem("clawbox-call-louder", "1");
    const setSinkId = outputs("Headset earpiece", "Speakerphone", other);
    show();
    await act(async () => {});
    expect(setSinkId).not.toHaveBeenCalled();
    expect(open()).toHaveLength(1);
  });

  it("leaves the loudspeaker when headphones are put in during the call", async () => {
    const setSinkId = outputs("Headset earpiece", "Speakerphone");
    const listed = navigator.mediaDevices;
    const devices = Object.assign(new EventTarget(), { enumerateDevices: listed.enumerateDevices });
    Object.defineProperty(navigator, "mediaDevices", { value: devices, configurable: true });
    show();
    await act(async () => {});
    press();
    await waitFor(() => expect(setSinkId).toHaveBeenLastCalledWith("Speakerphone"));
    const before = await listed.enumerateDevices();
    devices.enumerateDevices = async () => [...before, { kind: "audiooutput", deviceId: "h", label: "Wired headphones" } as MediaDeviceInfo];
    await act(async () => { devices.dispatchEvent(new Event("devicechange")); });
    await waitFor(() => expect(setSinkId).toHaveBeenLastCalledWith(""));
    expect(open()).toHaveLength(1);
  });

  it("leaves the loudspeaker when the outputs cannot be read again, unless a newer look found it", async () => {
    const setSinkId = outputs("Headset earpiece", "Speakerphone");
    const list = navigator.mediaDevices.enumerateDevices;
    const devices = Object.assign(new EventTarget(), { enumerateDevices: list });
    Object.defineProperty(navigator, "mediaDevices", { value: devices, configurable: true });
    const changed = () => act(async () => { devices.dispatchEvent(new Event("devicechange")); });
    show();
    await act(async () => {});
    press();
    await waitFor(() => expect(setSinkId).toHaveBeenLastCalledWith("Speakerphone"));
    let refuse: (why: Error) => void = () => {};
    devices.enumerateDevices = () => new Promise((_, reject) => { refuse = reject; });
    await changed();
    devices.enumerateDevices = list;
    await changed();
    await act(async () => { refuse(new Error("too late")); });
    expect(setSinkId).toHaveBeenLastCalledWith("Speakerphone");
    devices.enumerateDevices = async () => { throw new Error("no list"); };
    await changed();
    await waitFor(() => expect(setSinkId).toHaveBeenLastCalledWith(""));
    expect(open()).toHaveLength(1);
  });

  it.each([["the desktop", CallCard], ["a phone", CallScreen]])("does not start the next call on the loudspeaker on %s when headphones were put in between the calls", async (_where, View) => {
    localStorage.setItem("clawbox-call-louder", "1");
    const first = outputs("Headset earpiece", "Speakerphone");
    const { rerender } = show(View);
    await waitFor(() => expect(first).toHaveBeenLastCalledWith("Speakerphone"));
    rerender(view(View, "idle"));
    await waitFor(() => expect(first).toHaveBeenLastCalledWith(""));
    const next = outputs("Headset earpiece", "Speakerphone", "Wired headphones");
    rerender(view(View, "connecting"));
    await act(async () => {});
    rerender(view(View));
    await act(async () => {});
    expect(next).not.toHaveBeenCalledWith("Speakerphone");
    expect(open()).toHaveLength(1);
  });
});

it.each([
  ["the desktop, without the API", CallCard, undefined], ["a phone, without the API", CallScreen, undefined],
  ["the desktop, where the browser refuses it", CallCard, refusing], ["a phone, where the browser refuses it", CallScreen, refusing],
])("is not there on %s, also when it was left on", async (_where, View, api) => {
  localStorage.setItem("clawbox-call-louder", "1");
  vi.stubGlobal("AudioContext", api);
  show(View);
  await act(async () => {});
  expect(screen.getByTestId("call-mute")).toBeTruthy();
  expect(screen.queryByTestId("call-speaker")).toBeNull();
});
