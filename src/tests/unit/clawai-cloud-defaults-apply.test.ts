/**
 * The applier behind the owner's decision of 2026-09-14.
 *
 * Two properties are the whole of its safety and both are pinned here, because
 * both are about not taking something away from the person who owns the box:
 * it only ever PROMOTES to the cloud, and it never overrides a choice the owner
 * made — including one made on a box that predates the key that records it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, unknown>();
vi.mock("@/lib/config-store", () => ({
  get: async (key: string) => store.get(key),
  set: async (key: string, value: unknown) => { store.set(key, value); },
  // The local-only AI lock (`cloudAiLockOn`) reads the store failing closed:
  // a reader that is not there reads as LOCKED, so the mock answers it.
  getKnown: async (key: string) => ({ value: store.get(key), known: true }),
  setMany: async (entries: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) store.delete(key);
      else store.set(key, value);
    }
  },
}));

const entitlement = vi.fn(async () => "pro" as string | null);
vi.mock("@/lib/clawai-plan-tier", () => ({ readClawaiEntitlementTier: () => entitlement() }));

const token = vi.fn(async () => "claw_test" as string | null);
/** The account's credential, which the local-only AI lock never withholds (TASK-2501). */
const account = vi.fn(async (): Promise<string | null> => token());
vi.mock("@/lib/harness/credentials", () => ({
  CLAWBOX_AI_PROXY_URL: "https://clawbox.test/api/ai",
  resolveClawaiToken: () => token(),
  // "Linked" reads the account's credential; with the lock off it is the same token.
  resolveClawaiEntitlementToken: () => account(),
}));

const routeReady = vi.fn(async () => true);
const forgetProbe = vi.fn(() => {});
vi.mock("@/lib/clawai-cloud-embeddings", () => ({
  cloudEmbeddingsUrl: () => "https://clawbox.test/api/ai/embeddings",
  forgetCloudEmbeddingsProbe: () => forgetProbe(),
  probeCloudEmbeddings: () => routeReady(),
}));

const startIndex = vi.fn(async () => ({ accepted: true }));
const invalidateStatus = vi.fn(() => {});
vi.mock("@/lib/clawkeep-memory", () => ({
  invalidateMemoryStatusCache: () => invalidateStatus(),
  startMemoryIndex: (...a: unknown[]) => startIndex(...(a as [])),
}));

vi.mock("@/lib/harness", () => ({ getActiveHarness: async () => "openclaw" }));

const openclawAbsent = vi.fn(() => false);
vi.mock("@/lib/openclaw-config", () => ({ openclawIsAbsent: () => openclawAbsent() }));

const switchToCloud = vi.fn(async () => {});
/**
 * Where the index is embedded, and whether that is WRITTEN DOWN.
 *
 * The second half is what a box nobody has pinned turns on: there the answer is
 * the default rule — the cloud wherever the subscription covers it — and the
 * applier still owes it the one write that records it, plus the rebuild.
 */
const placement = vi.fn(async (_fallback?: unknown) => ({ source: "local" as string, recorded: false }));
/**
 * THE PIN, on the edition where ClawBox is the indexer: the one thing on such a
 * box that records a choice about the embedder. The legacy
 * `memory_embeddings_choice_source: "owner"` mark does not, because the wizard
 * that wrote it could only ever post one answer.
 */
const embedderPin = vi.fn(async () => null as string | null);
vi.mock("@/lib/memory-embedder", () => ({ readEmbedderPin: () => embedderPin() }));

const shardEnabled = vi.fn(async () => true);
/** Whether `memory.search` held a stale ClawBox AI key that was rewritten. */
const refreshKey = vi.fn(async (_token: string) => false);
vi.mock("@/lib/memory-shard", () => ({
  getMemoryShardEnabled: () => shardEnabled(),
  refreshCloudEmbeddingsKey: (token: string) => refreshKey(token),
  readEmbeddingPlacement: (...a: unknown[]) => placement(...(a as [])),
  switchToCloudEmbeddings: (...a: unknown[]) => switchToCloud(...(a as [])),
}));

const syncChannel = vi.fn(async () => true);
vi.mock("@/lib/stt-channel", () => ({ syncChannelAudio: (...a: unknown[]) => syncChannel(...(a as [])) }));
vi.mock("@/lib/stt-local", () => ({ localSttInstalled: async () => ({ installed: true, detail: "" }) }));

const writeProvider = vi.fn(async () => {});
const voiceProbe = vi.fn(async () => ({
  config: {
    tts: {
      provider: "tts-local-cli",
      providers: {
        "tts-local-cli": { command: "/opt/clawbox-tts.sh" },
        openai: { apiKey: "claw_test", baseUrl: "https://clawbox.test/api/ai", model: "gpt-4o-mini-tts" },
      },
    },
  },
  probe: { providerConfigured: true, commandPresent: true, engineInstalled: true, engineNames: ["Kokoro"] },
}));
vi.mock("@/lib/voice-box", () => ({
  probeBox: () => voiceProbe(),
  writeActiveVoiceProvider: (...a: unknown[]) => writeProvider(...(a as [])),
}));

const voiceState = vi.fn(async () => ({ choice: "auto" as string }));
vi.mock("@/lib/voice-output-store", () => ({ readVoiceState: () => voiceState() }));

/** `/etc/clawbox/trial.env` (TASK-3374): absent, as on every physical ClawBox, unless a case says so. */
const trialBox = vi.fn(async () => false);
vi.mock("@/lib/trial", () => ({ isTrialBox: () => trialBox() }));

import { applyClawaiCloudDefaults, readCloudDefaultsFacts, readCloudDefaultsStatus } from "@/lib/clawai-cloud-defaults";
import { CHOICE_SOURCE_KEYS } from "@/lib/clawai-cloud-defaults-state";

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
  entitlement.mockResolvedValue("pro");
  token.mockResolvedValue("claw_test");
  routeReady.mockResolvedValue(true);
  openclawAbsent.mockReturnValue(false);
  shardEnabled.mockResolvedValue(true);
  syncChannel.mockResolvedValue(true);
  startIndex.mockResolvedValue({ accepted: true });
  voiceState.mockResolvedValue({ choice: "auto" });
  placement.mockResolvedValue({ source: "local", recorded: false });
  embedderPin.mockResolvedValue(null);
  refreshKey.mockResolvedValue(false);
  trialBox.mockResolvedValue(false);
});

describe("applyClawaiCloudDefaults", () => {
  it("puts an entitled box on all three cloud engines", async () => {
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved.sort()).toEqual(["embeddings", "stt", "tts"]);
    expect(applied.failed).toEqual([]);
    expect(writeProvider).toHaveBeenCalledWith(expect.anything(), expect.anything(), "openai");
    expect(switchToCloud).toHaveBeenCalledWith("https://clawbox.test/api/ai/embeddings", "claw_test");
    // Moving the index invalidates its fingerprint, so the rebuild goes with it.
    expect(startIndex).toHaveBeenCalledWith("full", "manual", { embedderChanged: true });
  });

  it("never moves transcription to the cloud under the local-only AI lock (TASK-2501), so no boot loops on it", async () => {
    store.set("ai_cloud_lock", true);
    try {
      const applied = await applyClawaiCloudDefaults();
      expect(applied.moved).not.toContain("stt");
      expect(syncChannel).not.toHaveBeenCalled();
      expect(store.get("stt_primary")).toBeUndefined();
    } finally {
      store.delete("ai_cloud_lock");
    }
  });

  it("touches nothing on a box with no subscription", async () => {
    token.mockResolvedValue(null);
    entitlement.mockResolvedValue(null);
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).toEqual([]);
    expect(writeProvider).not.toHaveBeenCalled();
    expect(switchToCloud).not.toHaveBeenCalled();
    expect(syncChannel).not.toHaveBeenCalled();
  });

  it("leaves the voice alone on a plan that does not include it", async () => {
    entitlement.mockResolvedValue("flash");
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).not.toContain("tts");
    expect(writeProvider).not.toHaveBeenCalled();
    // The other two still move: the three gates are separate.
    expect(applied.moved.sort()).toEqual(["embeddings", "stt"]);
  });

  it("never overrides an owner who pinned the engine on the box", async () => {
    for (const capability of ["tts", "stt", "embeddings"] as const) {
      store.set(CHOICE_SOURCE_KEYS[capability], "owner");
    }
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).toEqual([]);
    expect(writeProvider).not.toHaveBeenCalled();
    expect(switchToCloud).not.toHaveBeenCalled();
    expect(syncChannel).not.toHaveBeenCalled();
  });

  it("reads a box that predates the key by what only a person could have written", async () => {
    // No source key anywhere, and the two settings only a click ever produced.
    store.set("stt_primary", "local");
    voiceState.mockResolvedValue({ choice: "local" });
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).toEqual(["embeddings"]);
    expect(writeProvider).not.toHaveBeenCalled();
    expect(syncChannel).not.toHaveBeenCalled();
  });

  it("never demotes: a capability already in the cloud is left exactly as it is", async () => {
    entitlement.mockResolvedValue("free");
    store.set("stt_primary", "cloud");
    // Both halves of transcription already say cloud, so the channel sync has
    // nothing to write — see the loop's note on why it is still asked.
    syncChannel.mockResolvedValue(false);
    placement.mockResolvedValue({ source: "cloud", recorded: true });
    voiceProbe.mockResolvedValueOnce({
      config: { tts: { provider: "openai", providers: { openai: { apiKey: "claw_test", baseUrl: "https://clawbox.test/api/ai" } } } },
      probe: { providerConfigured: false, commandPresent: false, engineInstalled: false, engineNames: [] },
    } as never);
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).toEqual([]);
    expect(writeProvider).not.toHaveBeenCalled();
    expect(switchToCloud).not.toHaveBeenCalled();
  });

  it("does not point the voice at a cloud engine this box has no endpoint for", async () => {
    // gateway-pre-start.sh writes the provider entry on an entitled box; until
    // it has, a pick here would answer every utterance with a 401.
    voiceProbe.mockResolvedValue({
      config: { tts: { provider: "tts-local-cli", providers: { "tts-local-cli": { command: "/opt/clawbox-tts.sh" } } } },
      probe: { providerConfigured: true, commandPresent: true, engineInstalled: true, engineNames: ["Kokoro"] },
    } as never);
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).not.toContain("tts");
    expect(writeProvider).not.toHaveBeenCalled();
  });

  /**
   * The Memory Shard switch is ClawBox's consent to run index PASSES over the
   * owner's folders. It has never governed WHICH embedder the agent searches
   * with: `ensure-local-embeddings.sh` writes the on-device one into
   * `memory.search` at every gateway start with no regard for it. Gating the
   * cloud half on it meant a freshly onboarded box — the switch is off on a new
   * box — kept the local embedder for good while the Settings card said the
   * target was the cloud, with no reason beside it and nothing that would ever
   * move it. That was every box on the rig after onboarding and linking.
   */
  it("moves the index onto the cloud on a box that has not switched memory search on yet", async () => {
    shardEnabled.mockResolvedValue(false);
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).toContain("embeddings");
    expect(switchToCloud).toHaveBeenCalledWith("https://clawbox.test/api/ai/embeddings", "claw_test");
  });

  it("keeps the switch when only the rebuild could not start", async () => {
    startIndex.mockResolvedValue({ accepted: false, declined: "running" } as never);
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).toContain("embeddings");
    expect(applied.failed).toEqual([]);
  });

  /**
   * The rebuild is asked for as the EMBEDDER's, not as a Memory Shard pass: on
   * an OpenClaw box the core indexes the agent's own memory files whatever the
   * switch says, the first-boot rebuild built that index before any embedder
   * was set (keyword-only), and with the switch off the rebuild used to decline
   * — leaving the agent's memory search matching words only until somebody
   * turned Memory Shard on.
   */
  it("asks for the rebuild as the embedder's, so the switch being off does not stop it", async () => {
    shardEnabled.mockResolvedValue(false);
    await applyClawaiCloudDefaults();
    expect(startIndex).toHaveBeenCalledWith("full", "manual", { embedderChanged: true });
  });

  /**
   * Where ClawBox is the indexer the rebuild still declines with the switch
   * off — that index holds only the owner's folders — and that is no failure:
   * the switch itself has landed, so the first pass the owner ever runs builds
   * under the cloud identity.
   */
  it("treats a rebuild declined for the switch being off as a completed move", async () => {
    shardEnabled.mockResolvedValue(false);
    startIndex.mockResolvedValue({ accepted: false, declined: "disabled" } as never);
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).toContain("embeddings");
    expect(applied.failed).toEqual([]);
  });

  it("reports one capability's refusal without costing the other two", async () => {
    switchToCloud.mockRejectedValue(new Error("the CLI said no") as never);
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved.sort()).toEqual(["stt", "tts"]);
    expect(applied.failed).toEqual([{ capability: "embeddings", error: "the CLI said no" }]);
  });

  /**
   * `probeBox` is not a cheap read — the Kokoro stamp, the user service state,
   * possibly process memory, and up to two executable checks. The status read
   * and the voice promotion each used to do their own, so every eligible boot
   * and every credential link paid for the walk twice.
   */
  it("reads the box's voice once per run, not once per decision", async () => {
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).toContain("tts");
    expect(voiceProbe).toHaveBeenCalledTimes(1);
    // `readVoiceState` is still read a second time, by `readOwnerChoices` — a
    // JSON file, asked for concurrently, and for a different question (the
    // legacy stored `local` pick). It is the PROBE that was worth not repeating.
    //
    // The snapshot the move was written from is the one the decision was made
    // from, so the two cannot disagree about what is installed.
    expect(writeProvider).toHaveBeenCalledWith(expect.anything(), expect.anything(), "openai");
  });

  /**
   * The probe cache is cleared INSIDE the lock.
   *
   * Cleared before taking it, a run already holding the lock could still have an
   * `askCloudEmbedder` call in flight — and that call writes its answer into the
   * cache when it lands, AFTER the clear. The credential-change run then read a
   * verdict about the credential it had just replaced and skipped its own probe;
   * when that stale answer was `false`, embeddings stayed on the box for the
   * whole failure TTL after the owner linked a subscription.
   */
  it("clears the probe cache inside the lock, where an in-flight run cannot repopulate it", async () => {
    let release = () => {};
    const inFlight = new Promise<void>((resolve) => { release = resolve; });
    routeReady.mockImplementationOnce(async () => { await inFlight; return true; });

    const first = applyClawaiCloudDefaults();
    // Wait until that run is genuinely inside its probe, holding the lock.
    await vi.waitFor(() => expect(routeReady).toHaveBeenCalledTimes(1));

    const second = applyClawaiCloudDefaults({ credentialChanged: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(forgetProbe).not.toHaveBeenCalled();

    release();
    await Promise.all([first, second]);
    // And it does still happen, once the lock is actually held.
    expect(forgetProbe).toHaveBeenCalledTimes(1);
  });

  it("does not touch the probe cache when the credential is the same one", async () => {
    await applyClawaiCloudDefaults({ trigger: "boot" });
    expect(forgetProbe).not.toHaveBeenCalled();
  });

  /**
   * A box that re-linked kept the OLD key in `memory.search`: the move to the
   * cloud is the only write that put it there, and a box already recorded on
   * the cloud is never moved again. The core could not start the embedder with
   * it and reported `provider: "none"`. The key is brought up to date on every
   * run, before and whatever the decisions below — an owner's own cloud pick
   * included, which no promotion ever reaches.
   */
  it("hands an embedder already on ClawBox AI the credential the box holds now", async () => {
    token.mockResolvedValue("claw_relinked");
    placement.mockResolvedValue({ source: "cloud", recorded: true });
    store.set(CHOICE_SOURCE_KEYS.embeddings, "owner");
    refreshKey.mockResolvedValue(true);
    const applied = await applyClawaiCloudDefaults({ trigger: "link", credentialChanged: true });
    expect(refreshKey).toHaveBeenCalledWith("claw_relinked");
    // The card's next read asks the core again instead of serving the old "none".
    expect(invalidateStatus).toHaveBeenCalled();
    // Not a move: provider, model and endpoint are where they were.
    expect(applied.moved).not.toContain("embeddings");
    expect(switchToCloud).not.toHaveBeenCalled();
  });

  it("asks nothing of memory search on a box with no credential", async () => {
    token.mockResolvedValue(null);
    await applyClawaiCloudDefaults();
    expect(refreshKey).not.toHaveBeenCalled();
  });

  it("goes on to the other capabilities when the key could not be written", async () => {
    refreshKey.mockRejectedValue(new Error("config set failed"));
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).toContain("embeddings");
    expect(applied.failed).toEqual([]);
  });
});

describe("readCloudDefaultsStatus", () => {
  it("says where each capability runs, where it should, and why not", async () => {
    entitlement.mockResolvedValue("flash");
    store.set("stt_primary", "cloud");
    const status = await readCloudDefaultsStatus();
    expect(status).toMatchObject({
      linked: true,
      plan: "flash",
      capabilities: {
        tts: { source: "local", target: "local", ownerChoice: false, reason: "plan" },
        stt: { source: "cloud", target: "cloud", ownerChoice: false, reason: null },
        embeddings: { source: "local", target: "cloud", ownerChoice: false, reason: null },
      },
    });
  });

  it("makes an owner's pin its own target, so nothing reads as drifted", async () => {
    store.set(CHOICE_SOURCE_KEYS.stt, "owner");
    store.set("stt_primary", "local");
    const status = await readCloudDefaultsStatus();
    expect(status.capabilities.stt).toEqual({ source: "local", target: "local", ownerChoice: true, reason: "owner" });
  });

  /**
   * TASK-860. `source` is what the box IS doing and `target` what the rule says
   * it should — so the two disagreeing is the card's way of saying "this will
   * move". On an unlinked box nothing will ever move transcription to the
   * cloud, and reporting `source: "cloud"` there put a permanent, unactionable
   * drift on the card over a box that was answering every recording on its own
   * engine.
   */
  it("says an unlinked box hears on its own engine, agreeing with the target", async () => {
    token.mockResolvedValue(null);
    entitlement.mockResolvedValue(null);
    const status = await readCloudDefaultsStatus();
    expect(status.linked).toBe(false);
    expect(status.capabilities.stt).toEqual({
      source: "local",
      target: "local",
      ownerChoice: false,
      reason: "not_linked",
    });
  });

  it("reports a linked box with Whisper and no stored pick as hearing on the box until the default moves it", async () => {
    // Nothing stored puts the box's own engine first (stt-preference.ts), so
    // the card says so — and the move the default is about to make is a real
    // one, recorded as such.
    const status = await readCloudDefaultsStatus();
    expect(status.capabilities.stt).toMatchObject({ source: "local", target: "cloud", ownerChoice: false });

    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).toContain("stt");
    expect(store.get("stt_primary")).toBe("cloud");
  });

  it("puts the edition that indexes on the box on the cloud too, where it used to say 'edition'", async () => {
    // Until 2026-09-18 this answered `{ source: local, target: local, reason:
    // "edition" }` and never even probed: ClawBox's own index accepted a
    // loopback endpoint and nothing else. It now accepts this box's ClawBox AI
    // account as well, so the SKU is no longer a reason to keep a subscriber
    // off what they pay for.
    openclawAbsent.mockReturnValue(true);
    placement.mockResolvedValue({ source: "cloud", recorded: false });
    const status = await readCloudDefaultsStatus();
    expect(status.capabilities.embeddings).toEqual({ source: "cloud", target: "cloud", ownerChoice: false, reason: null });
  });

  it("records the cloud, and rebuilds, on an unpinned box that is already embedding there", async () => {
    // WHO THAT BOX IS: one whose owner has never been asked, whose default
    // resolves to the cloud, and whose index — if it has one — was built by the
    // model on the box. The pin is what stops this happening again at every
    // boot, and the rebuild is what the move needs. A box that finished the
    // wizard on the cloud AFTER 2026-09-18 is not in this population: the
    // wizard posts, so its choice is recorded and the guard below holds.
    openclawAbsent.mockReturnValue(true);
    placement.mockResolvedValue({ source: "cloud", recorded: false });
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).toContain("embeddings");
    expect(switchToCloud).toHaveBeenCalledWith("https://clawbox.test/api/ai/embeddings", "claw_test");
    expect(startIndex).toHaveBeenCalledWith("full", "manual", { embedderChanged: true });
  });

  it("promotes a Hermes box carrying the LEGACY owner mark, pin and rebuild and all", async () => {
    // THE POPULATION THIS UPDATE LANDS ON. Every Hermes box that finished the
    // Memory Shard wizard before 2026-09-18 carries
    // `memory_embeddings_choice_source: "owner"` and no pin — the wizard's last
    // step POSTed the model on this box because it was the only thing the route
    // could offer there, and the route marks every pick as the owner's.
    //
    // Honouring that mark left those boxes in the worst of the three states:
    // `resolveMemoryEmbedder` ignores it and started sending their documents to
    // the cloud, while this applier honoured it and so never wrote the pin or
    // asked for the rebuild — the stored identity stayed the 1,024-dimension
    // local one, the card read `mismatched`, and memory search answered nothing
    // at all until some later pass happened to rebuild.
    openclawAbsent.mockReturnValue(true);
    store.set("memory_embeddings_choice_source", "owner");
    embedderPin.mockResolvedValue(null);
    placement.mockResolvedValue({ source: "cloud", recorded: false });

    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).toContain("embeddings");
    expect(switchToCloud).toHaveBeenCalledWith("https://clawbox.test/api/ai/embeddings", "claw_test");
    expect(startIndex).toHaveBeenCalledWith("full", "manual", { embedderChanged: true });
    // …and the stale mark is handed back to the applier, so the card stops
    // reporting an owner choice for a move the owner never made.
    expect(store.get("memory_embeddings_choice_source")).toBe("auto");
  });

  it("leaves a box whose owner really picked the model ON THIS BOX exactly where it is", async () => {
    // The other half of the same rule. A pick made through the settings card
    // writes the mark AND the pin, and a pin is the thing on this edition that
    // records a choice. Nothing here may move it.
    openclawAbsent.mockReturnValue(true);
    store.set("memory_embeddings_choice_source", "owner");
    embedderPin.mockResolvedValue("local");
    placement.mockResolvedValue({ source: "local", recorded: true });

    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).not.toContain("embeddings");
    expect(switchToCloud).not.toHaveBeenCalled();
    expect(startIndex).not.toHaveBeenCalled();
    expect(store.get("memory_embeddings_choice_source")).toBe("owner");
  });

  it("still honours the mark on OpenClaw, where the wizard could offer both", async () => {
    // The edition-specific twist is exactly that: specific. Where OpenClaw is
    // the embedding client there is no pin, the mark is the whole answer, and a
    // box whose owner chose the model on it stays on it.
    openclawAbsent.mockReturnValue(false);
    store.set("memory_embeddings_choice_source", "owner");
    placement.mockResolvedValue({ source: "local", recorded: true });

    const status = await readCloudDefaultsStatus();
    expect(status.capabilities.embeddings).toEqual({
      source: "local", target: "local", ownerChoice: true, reason: "owner",
    });
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).not.toContain("embeddings");
    expect(switchToCloud).not.toHaveBeenCalled();
  });

  it("leaves a box whose cloud embedder is already recorded alone", async () => {
    openclawAbsent.mockReturnValue(true);
    placement.mockResolvedValue({ source: "cloud", recorded: true });
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).not.toContain("embeddings");
    expect(switchToCloud).not.toHaveBeenCalled();
    expect(startIndex).not.toHaveBeenCalled();
  });
});

describe("readCloudDefaultsFacts under the local-only AI lock (TASK-2501)", () => {
  it("keeps the box linked, offers no cloud embedder and asks the proxy nothing", async () => {
    // The lock withholds the credential from AI use only.
    token.mockResolvedValue(null);
    account.mockResolvedValueOnce("claw_test");
    routeReady.mockClear();
    const facts = await readCloudDefaultsFacts();
    expect(facts.linked).toBe(true);
    expect(facts.embeddingsRouteReady).toBe(false);
    expect(routeReady).not.toHaveBeenCalled();
  });
});

describe("a trial ClawBox (TASK-3380)", () => {
  it("speaks in the cloud on the Pro tier its claim carries, and a physical box on that tier does not", async () => {
    entitlement.mockResolvedValue("flash");
    const physical = await applyClawaiCloudDefaults();
    expect(physical.moved).not.toContain("tts");
    expect(writeProvider).not.toHaveBeenCalled();

    trialBox.mockResolvedValue(true);
    const trial = await applyClawaiCloudDefaults();
    expect(trial.moved).toContain("tts");
    expect(writeProvider).toHaveBeenCalledWith("openclaw", expect.anything(), "openai");
  });

  it("never selects the cloud voice over an owner's pick, trial or not", async () => {
    trialBox.mockResolvedValue(true);
    entitlement.mockResolvedValue("flash");
    store.set(CHOICE_SOURCE_KEYS.tts, "owner");
    const applied = await applyClawaiCloudDefaults();
    expect(applied.moved).not.toContain("tts");
    expect(writeProvider).not.toHaveBeenCalled();
  });

  it("asks the embeddings route on an unpaid tier word only on a trial box (TASK-3378)", async () => {
    entitlement.mockResolvedValue("free");
    expect((await readCloudDefaultsFacts()).embeddingsRouteReady).toBe(false);
    expect(routeReady).not.toHaveBeenCalled();
    trialBox.mockResolvedValue(true);
    expect((await readCloudDefaultsFacts()).embeddingsRouteReady).toBe(true);
    expect(routeReady).toHaveBeenCalledTimes(1);
  });

  it("makes no move and no full pass for an embedder the pool step already put on the cloud, where a physical paid link stops the gateway for one (TASK-3378)", async () => {
    // What a paid link does today: the embedder moves and a FULL pass is asked
    // for, which on OpenClaw runs with the gateway stopped.
    await applyClawaiCloudDefaults({ trigger: "link" });
    expect(switchToCloud).toHaveBeenCalledTimes(1);
    expect(startIndex).toHaveBeenCalledWith("full", "manual", { embedderChanged: true });

    // A trial claim after the pool step: the cloud placement is recorded, the
    // key is handed over, and nothing is moved or rebuilt.
    vi.clearAllMocks();
    trialBox.mockResolvedValue(true);
    entitlement.mockResolvedValue("flash");
    placement.mockResolvedValue({ source: "cloud", recorded: true });
    refreshKey.mockResolvedValue(true);
    const applied = await applyClawaiCloudDefaults({ trigger: "link" });
    expect(applied.moved).not.toContain("embeddings");
    expect(refreshKey).toHaveBeenCalledWith("claw_test");
    expect(switchToCloud).not.toHaveBeenCalled();
    expect(startIndex).not.toHaveBeenCalled();
  });

  it("says trial in the facts only on a trial box", async () => {
    expect(await readCloudDefaultsFacts()).not.toHaveProperty("trial");
    trialBox.mockResolvedValue(true);
    expect(await readCloudDefaultsFacts()).toMatchObject({ trial: true });
  });
});
