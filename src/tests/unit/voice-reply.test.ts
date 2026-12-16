import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The spoken-replies switch (src/lib/voice-reply.ts): OFF by default — only a
 * stored `true` speaks (the owner's ruling, 2026-09-15) — and the boot repair
 * that seeds the gateway's `tts.auto` for a box that predates the switch —
 * written when the key is absent, into whichever home holds the providers,
 * and once over the previous build's own `inbound` seed beside no stored
 * answer; a hand-set "always" or "tagged" is never overwritten.
 */

const getMock = vi.fn();
const setMock = vi.fn();
const knownMock = vi.fn();
const readConfigMock = vi.fn();
const writeConfigMock = vi.fn();
const readLiveConfigMock = vi.fn();
const configSetMock = vi.fn();

vi.mock("@/lib/config-store", () => ({
  get: (...a: unknown[]) => getMock(...a),
  getKnown: (...a: unknown[]) => knownMock(...a),
  set: (...a: unknown[]) => setMock(...a),
}));
let absent = false;
vi.mock("@/lib/openclaw-config", () => ({
  openclawIsAbsent: () => absent,
  readConfigForWrite: (...a: unknown[]) => readConfigMock(...a),
  writeConfig: (...a: unknown[]) => writeConfigMock(...a),
  readConfig: (...a: unknown[]) => readLiveConfigMock(...a),
  runOpenclawConfigSet: (...a: unknown[]) => configSetMock(...a),
}));

async function lib() {
  return await import("@/lib/voice-reply");
}

beforeEach(() => {
  vi.resetModules();
  absent = false;
  getMock.mockReset().mockResolvedValue(undefined);
  setMock.mockReset().mockResolvedValue(undefined);
  // The real shape: `known` is whether the store was READ; an absent key in a
  // readable store is `{ value: undefined, known: true }`.
  knownMock.mockReset().mockResolvedValue({ value: undefined, known: true });
  readConfigMock.mockReset();
  writeConfigMock.mockReset().mockResolvedValue(undefined);
  readLiveConfigMock.mockReset().mockResolvedValue({ tts: { providers: { openai: {} } } });
  configSetMock.mockReset().mockResolvedValue(undefined);
});

describe("the switch", () => {
  it("is off until the owner turns it on", async () => {
    const { getVoiceAutoReply, ttsAutoModeFor } = await lib();
    // A fresh box: nothing stored.
    expect(await getVoiceAutoReply()).toBe(false);
    getMock.mockResolvedValue(true);
    expect(await getVoiceAutoReply()).toBe(true);
    getMock.mockResolvedValue(false);
    expect(await getVoiceAutoReply()).toBe(false);
    expect(ttsAutoModeFor(true)).toBe("inbound");
    expect(ttsAutoModeFor(false)).toBe("off");
  });

  it("reads anything but a stored `true` as off", async () => {
    // A hand edit or an older writer: "on" as a string, 1, null. None of them
    // is the owner's own switch write, and a box speaking on a guess is the
    // worse mistake.
    const { getVoiceAutoReply } = await lib();
    for (const stored of ["true", "on", 1, null, {}]) {
      getMock.mockResolvedValue(stored);
      expect(await getVoiceAutoReply()).toBe(false);
    }
  });
});

describe("the auto-play switch", () => {
  it("is off on a box that has never stored it", async () => {
    // A box that predates the switch, or one whose owner never touched it:
    // nothing stored, and a typed question's reply keeps waiting to be pressed.
    const { getVoiceAutoPlayAll, VOICE_AUTO_PLAY_ALL_KEY } = await lib();
    expect(await getVoiceAutoPlayAll()).toBe(false);
    expect(getMock).toHaveBeenCalledWith(VOICE_AUTO_PLAY_ALL_KEY);
  });

  it("reads anything but a stored `true` as off", async () => {
    const { getVoiceAutoPlayAll } = await lib();
    for (const stored of ["true", "on", 1, null, {}, false]) {
      getMock.mockResolvedValue(stored);
      expect(await getVoiceAutoPlayAll()).toBe(false);
    }
  });

  it("round-trips the owner's answer under its own key, beside spoken replies", async () => {
    const store = new Map<string, unknown>();
    getMock.mockImplementation(async (key: string) => store.get(key));
    setMock.mockImplementation(async (key: string, value: unknown) => { store.set(key, value); });
    const {
      getVoiceAutoPlayAll, setVoiceAutoPlayAll, getVoiceAutoReply,
      VOICE_AUTO_PLAY_ALL_KEY, VOICE_AUTO_REPLY_KEY,
    } = await lib();
    expect(VOICE_AUTO_PLAY_ALL_KEY).not.toBe(VOICE_AUTO_REPLY_KEY);

    await setVoiceAutoPlayAll(true);
    expect(setMock).toHaveBeenCalledWith(VOICE_AUTO_PLAY_ALL_KEY, true);
    expect(await getVoiceAutoPlayAll()).toBe(true);
    // Its own key: spoken replies did not move with it.
    expect(await getVoiceAutoReply()).toBe(false);

    await setVoiceAutoPlayAll(false);
    expect(store.get(VOICE_AUTO_PLAY_ALL_KEY)).toBe(false);
    expect(await getVoiceAutoPlayAll()).toBe(false);
  });
});

describe("ensureVoiceAutoReplyMode", () => {
  it("seeds off into the v2 home on a fresh box — no stored switch, no mode", async () => {
    // The default is off, so a box that has never been asked is seeded the
    // mode that speaks nothing on a channel.
    readConfigMock.mockResolvedValue({ tts: { provider: "openai", providers: { openai: {} } } });
    const { ensureVoiceAutoReplyMode } = await lib();
    expect(await ensureVoiceAutoReplyMode()).toBe(true);
    expect(writeConfigMock.mock.calls[0][0].tts).toEqual({ provider: "openai", providers: { openai: {} }, auto: "off" });
  });

  it("seeds inbound when the owner's switch is on", async () => {
    getMock.mockResolvedValue(true);
    readConfigMock.mockResolvedValue({ tts: { provider: "openai", providers: { openai: {} } } });
    const { ensureVoiceAutoReplyMode } = await lib();
    expect(await ensureVoiceAutoReplyMode()).toBe(true);
    expect(writeConfigMock.mock.calls[0][0].tts).toEqual({ provider: "openai", providers: { openai: {} }, auto: "inbound" });
  });

  it("seeds off when the owner's switch is off", async () => {
    getMock.mockResolvedValue(false);
    readConfigMock.mockResolvedValue({ tts: { providers: {} } });
    const { ensureVoiceAutoReplyMode } = await lib();
    expect(await ensureVoiceAutoReplyMode()).toBe(true);
    expect(writeConfigMock.mock.calls[0][0].tts.auto).toBe("off");
  });

  it("writes into the legacy home while the providers still live there", async () => {
    getMock.mockResolvedValue(true);
    readConfigMock.mockResolvedValue({ messages: { tts: { provider: "x", providers: { x: {} } } } });
    const { ensureVoiceAutoReplyMode } = await lib();
    expect(await ensureVoiceAutoReplyMode()).toBe(true);
    const written = writeConfigMock.mock.calls[0][0];
    expect(written.messages.tts.auto).toBe("inbound");
    expect(written.tts).toBeUndefined();
  });

  it("never overwrites a mode that is already there", async () => {
    readConfigMock.mockResolvedValue({ tts: { providers: {}, auto: "always" } });
    const { ensureVoiceAutoReplyMode } = await lib();
    expect(await ensureVoiceAutoReplyMode()).toBe(false);
    expect(writeConfigMock).not.toHaveBeenCalled();
  });

  it("flips the previous build's own seed — inbound beside no stored answer — to off, once, and records it", async () => {
    // The build before 2026-09-15 defaulted the switch ON and its first boot
    // wrote `inbound`; left alone, channel voice notes would go on being
    // answered aloud under a switch that now reads Off.
    readConfigMock.mockResolvedValue({ tts: { providers: { openai: {} }, auto: "inbound" } });
    const { ensureVoiceAutoReplyMode } = await lib();
    expect(await ensureVoiceAutoReplyMode()).toBe(true);
    expect(writeConfigMock.mock.calls[0][0].tts).toEqual({ providers: { openai: {} }, auto: "off" });
    // Recorded, so the next boot sees a known key and never judges it again.
    expect(setMock).toHaveBeenCalledWith("voice_auto_reply", false);
  });

  it("flips the seed in the legacy home too", async () => {
    readConfigMock.mockResolvedValue({ messages: { tts: { providers: { x: {} }, auto: "inbound" } } });
    const { ensureVoiceAutoReplyMode } = await lib();
    expect(await ensureVoiceAutoReplyMode()).toBe(true);
    const written = writeConfigMock.mock.calls[0][0];
    expect(written.messages.tts.auto).toBe("off");
    expect(written.tts).toBeUndefined();
  });

  it("leaves inbound alone when the owner's answer is stored — either way", async () => {
    readConfigMock.mockResolvedValue({ tts: { providers: {}, auto: "inbound" } });
    for (const value of [true, false]) {
      knownMock.mockResolvedValue({ value, known: true });
      const { ensureVoiceAutoReplyMode } = await lib();
      expect(await ensureVoiceAutoReplyMode()).toBe(false);
    }
    expect(writeConfigMock).not.toHaveBeenCalled();
    expect(setMock).not.toHaveBeenCalled();
  });

  it("writes nothing when the store cannot say whether the owner answered", async () => {
    readConfigMock.mockResolvedValue({ tts: { providers: {}, auto: "inbound" } });
    for (const unreadable of [() => knownMock.mockResolvedValue({ value: undefined, known: false }), () => knownMock.mockRejectedValue(new Error("EACCES"))]) {
      unreadable();
      const { ensureVoiceAutoReplyMode } = await lib();
      expect(await ensureVoiceAutoReplyMode()).toBe(false);
    }
    expect(writeConfigMock).not.toHaveBeenCalled();
    expect(setMock).not.toHaveBeenCalled();
  });

  it("creates the v2 block on a box with no speech config at all", async () => {
    readConfigMock.mockResolvedValue({ agents: { defaults: {} } });
    const { ensureVoiceAutoReplyMode } = await lib();
    expect(await ensureVoiceAutoReplyMode()).toBe(true);
    const written = writeConfigMock.mock.calls[0][0];
    expect(written.tts).toEqual({ auto: "off" });
    expect(written.agents).toEqual({ defaults: {} });
  });

  it("never writes a config it could not read, or one that is not there yet", async () => {
    // readConfig answers {} to every failure; writing that back would leave
    // openclaw.json holding one key. The writer's reader throws instead.
    readConfigMock.mockRejectedValue(new Error("openclaw.json could not be read"));
    const { ensureVoiceAutoReplyMode } = await lib();
    await expect(ensureVoiceAutoReplyMode()).rejects.toThrow();
    expect(writeConfigMock).not.toHaveBeenCalled();
    // ENOENT reads as {}: nothing to seed into — onboarding creates the file.
    readConfigMock.mockResolvedValue({});
    expect(await ensureVoiceAutoReplyMode()).toBe(false);
    expect(writeConfigMock).not.toHaveBeenCalled();
  });

  it("does nothing on the Hermes edition", async () => {
    absent = true;
    const { ensureVoiceAutoReplyMode } = await lib();
    expect(await ensureVoiceAutoReplyMode()).toBe(false);
    expect(readConfigMock).not.toHaveBeenCalled();
  });
});


describe("enableVoiceAutoReplyIfUnset (a trial ClawBox's claim, TASK-3380)", () => {
  it("switches spoken replies on where nothing is stored: the gateway's mode first, then the store", async () => {
    const { enableVoiceAutoReplyIfUnset } = await lib();
    const order: string[] = [];
    configSetMock.mockImplementation(async () => { order.push("mode"); });
    setMock.mockImplementation(async () => { order.push("store"); });
    expect(await enableVoiceAutoReplyIfUnset("openclaw")).toBe(true);
    expect(configSetMock).toHaveBeenCalledWith(["tts.auto", "inbound"], { gatewayApplyWaitMs: 3_000 });
    expect(setMock).toHaveBeenCalledWith("voice_auto_reply", true);
    expect(order).toEqual(["mode", "store"]);
    // A hot write: the boot repair's whole-file write is never used for it.
    expect(writeConfigMock).not.toHaveBeenCalled();
  });

  it("writes the mode into the legacy home while the providers still live there", async () => {
    readLiveConfigMock.mockResolvedValue({ messages: { tts: { providers: { openai: {} } } } });
    const { enableVoiceAutoReplyIfUnset } = await lib();
    await enableVoiceAutoReplyIfUnset("openclaw");
    expect(configSetMock).toHaveBeenCalledWith(["messages.tts.auto", "inbound"], { gatewayApplyWaitMs: 3_000 });
  });

  it("never overwrites an answer the owner stored, either way, nor writes on a store it cannot read", async () => {
    const { enableVoiceAutoReplyIfUnset } = await lib();
    for (const stored of [{ value: false, known: true }, { value: true, known: true }, { value: undefined, known: false }]) {
      knownMock.mockResolvedValueOnce(stored);
      expect(await enableVoiceAutoReplyIfUnset("openclaw")).toBe(false);
    }
    knownMock.mockRejectedValueOnce(new Error("EACCES"));
    expect(await enableVoiceAutoReplyIfUnset("openclaw")).toBe(false);
    expect(configSetMock).not.toHaveBeenCalled();
    expect(setMock).not.toHaveBeenCalled();
  });

  it("keeps an owner's off saved while the claim was writing: the owner's setter waits, and the claim never writes over it", async () => {
    const { enableVoiceAutoReplyIfUnset, setVoiceAutoReply, withVoiceAutoReplyLock } = await lib();
    const store = new Map<string, unknown>();
    knownMock.mockImplementation(async (key: string) => ({ value: store.get(key), known: true }));
    setMock.mockImplementation(async (key: string, value: unknown) => { store.set(key, value); });
    let release!: () => void;
    configSetMock.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const claim = enableVoiceAutoReplyIfUnset("openclaw");
    await vi.waitFor(() => expect(configSetMock).toHaveBeenCalledTimes(1));
    // The owner switches spoken replies off while the claim's mode write runs.
    const owner = withVoiceAutoReplyLock(() => setVoiceAutoReply(false));
    release();
    await Promise.all([claim, owner]);
    expect(store.get("voice_auto_reply")).toBe(false);
    // And a claim that comes after the owner's answer writes nothing.
    configSetMock.mockClear();
    await expect(enableVoiceAutoReplyIfUnset("openclaw")).resolves.toBe(false);
    expect(configSetMock).not.toHaveBeenCalled();
  });

  it("writes the store alone on Hermes, which has no gateway mode", async () => {
    const { enableVoiceAutoReplyIfUnset } = await lib();
    expect(await enableVoiceAutoReplyIfUnset("hermes")).toBe(true);
    absent = true;
    expect(await enableVoiceAutoReplyIfUnset("openclaw")).toBe(true);
    expect(configSetMock).not.toHaveBeenCalled();
    expect(setMock).toHaveBeenCalledTimes(2);
  });
});
