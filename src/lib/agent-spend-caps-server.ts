/**
 * Server side of the per-agent caps (TASK-3706); the rules are in
 * agent-spend-caps.ts.
 *
 *   - Caps, sweep and the card are the ACTIVE runtime's (activeSpendRuntime:
 *     the harness switch's persisted choice on a dual box), never "Hermes
 *     because it is installed". The gate decides for the runtime whose plugin
 *     asks, which names itself: on a dual box the harness that is starting
 *     can take calls before the switch's choice is written, and the plugin
 *     chose to ask from its own runtime's caps.
 *   - data/agent-spend-caps.json holds the caps, written atomically. The
 *     runtimes' spend-cap plugins read it themselves: an agent with no entry is
 *     never asked about, so no cap means no change at all.
 *   - {@link checkSpendGate} is what those plugins ask before a model call of
 *     a capped agent (POST /setup-api/ai-models/spend-caps/gate, with the MCP
 *     bearer): the spend comes from readAgentSpend, the one reader the card
 *     shows too. It also owes the owner the 80% notice.
 *   - data/agent-spend-notices.json remembers which 80% notices were sent, per
 *     agent, cap, period and cap amount, written only AFTER the notice was
 *     handed to the owner-notice ring: one that could not be published is
 *     offered again by the next sweep; a crash between the two can repeat it
 *     once. A raised cap warns again at its own 80%. The ring is read by the
 *     desktops of the box's other users too and by the MCP bearer, so the
 *     notice names no agent and no amount: it sends the owner to the card,
 *     which shows them.
 *     The desktop notice itself is BEST-EFFORT: the ring keeps it for a minute
 *     and nothing acknowledges that a desktop showed it, so an owner with no
 *     desktop open in that minute never sees it, and the sweep does not reissue
 *     it (the key is recorded). What lasts is the cap's amber 80% state on the
 *     Settings card, read from the spend each time it is opened, and the
 *     journal line. A notice that waits for the owner needs an acknowledged
 *     inbox, which the ring is not.
 *   - {@link startSpendCapSweep}: every five minutes, while any cap is set, the
 *     capped agents are checked for the 80% notice, so an agent that went
 *     quiet just past 80% still gets its owner told.
 *
 * SERVER ONLY.
 */

import { promises as fs } from "fs";
import path from "./runtime-path";
import { classifySpend, type SpendClassifier, type SpendKind, type SpendReport, type SpendRuntime } from "@/lib/agent-spend";
import {
  blockingCap,
  capsOf,
  evaluateCaps,
  noticeKey,
  noticeKeyCurrent,
  noticeText,
  readCapsFile,
  refusalText,
  withAgentCaps,
  type AgentCaps,
  type CapCheck,
  type CapsFile,
  type Translate,
} from "@/lib/agent-spend-caps";
import { activeSpendRuntime, clawaiUrls, openclawClassifier, readAgentSpend, type ReadAgentSpendOptions } from "@/lib/agent-spend-server";
import { DATA_DIR, get as configGet } from "@/lib/config-store";
import { agentSpendEn } from "@/lib/edition-translations/en-agent-spend";
import type { NotifyAction } from "@/lib/notify-action";

export const CAPS_FILE = path.join(DATA_DIR, "agent-spend-caps.json");
const NOTICES_FILE = path.join(DATA_DIR, "agent-spend-notices.json");

/** Where the notice's button goes: Settings → AI Providers, where the card is. */
const OPEN_SPEND_SETTINGS: NotifyAction = { open: "settings", section: "ai" };

/** The gate waits this long for a spend refresh before it answers from the last reading of the day. */
const GATE_WAIT_MS = 2_500;
/** The gate's spend may be this old. */
const GATE_MAX_AGE_MS = 10_000;
const SWEEP_EVERY_MS = 5 * 60_000;
const SWEEP_FIRST_MS = 60_000;

function interpolate(template: string, params: Record<string, string | number> = {}): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => (Object.hasOwn(params, key) ? String(params[key]) : whole));
}

/** The box's language (the owner's `pref:ui_language`), English where unset or unreadable. */
async function boxTranslator(): Promise<Translate> {
  let table: Record<string, string> = agentSpendEn;
  try {
    const [{ PREFERENCE_KEY_PREFIX, isPreferenceLanguage }, { loadLocaleTable }] = await Promise.all([
      import("@/lib/preference-schema"),
      import("@/lib/translation-chunks"),
    ]);
    const lang = await configGet(`${PREFERENCE_KEY_PREFIX}ui_language`);
    table = await loadLocaleTable(isPreferenceLanguage(lang) ? lang : "en");
  } catch {
    // English, below.
  }
  return (key, params) => interpolate((Object.hasOwn(table, key) ? table[key] : undefined) ?? agentSpendEn[key] ?? key, params);
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, "utf-8"));
  } catch {
    return null;
  }
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  // 0644: the runtimes' plugins (the same account) read it; it holds no secret.
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
  await fs.rename(tmp, file);
}

export interface SpendCapDeps {
  runtime(): SpendRuntime | Promise<SpendRuntime>;
  readCaps(): Promise<CapsFile>;
  /** The caps for a save: a file that exists and cannot be parsed throws, so a save never writes the other agents' caps away. */
  readCapsForWrite(): Promise<CapsFile>;
  writeCaps(file: CapsFile): Promise<void>;
  readSpend(opts: ReadAgentSpendOptions): Promise<SpendReport>;
  classifier(runtime: SpendRuntime): Promise<SpendClassifier>;
  readNotices(): Promise<Record<string, number>>;
  writeNotices(sent: Record<string, number>): Promise<void>;
  notify(text: string): Promise<void>;
  translator(): Promise<Translate>;
  now(): number;
}

const DEFAULT_DEPS: SpendCapDeps = {
  runtime: activeSpendRuntime,
  readCaps: async () => readCapsFile(await readJson(CAPS_FILE)),
  readCapsForWrite: async () => {
    let text: string;
    try {
      text = await fs.readFile(CAPS_FILE, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return readCapsFile(null);
      throw err;
    }
    try {
      return readCapsFile(JSON.parse(text));
    } catch {
      throw new Error(`${CAPS_FILE} is not JSON; it was left as it is`);
    }
  },
  writeCaps: (file) => writeJsonAtomic(CAPS_FILE, file),
  readSpend: (opts) => readAgentSpend(opts),
  classifier: async (runtime) => {
    if (runtime === "hermes") return { clawaiProviders: new Set(), clawaiUrls: clawaiUrls() };
    const { readConfig } = await import("@/lib/openclaw-config");
    return openclawClassifier(await readConfig());
  },
  readNotices: async () => {
    const raw = await readJson(NOTICES_FILE);
    const sent = raw && typeof raw === "object" ? (raw as { sent?: unknown }).sent : null;
    return sent && typeof sent === "object" ? (sent as Record<string, number>) : {};
  },
  writeNotices: (sent) => writeJsonAtomic(NOTICES_FILE, { version: 1, sent }),
  notify: async (text) => {
    const { notifyOwner } = await import("@/lib/email-notify");
    await notifyOwner(text, OPEN_SPEND_SETTINGS);
  },
  translator: boxTranslator,
  now: () => Date.now(),
};

export interface GateRequest {
  agentId: string;
  /** The runtime whose plugin asks: its caps, spend and notice decide. Unset: the active runtime. */
  runtime?: SpendRuntime;
  /** The provider the call goes to (OpenClaw's provider id, Hermes' `model.provider`). */
  provider: string;
  model?: string;
  /** The endpoint, where the runtime names it (Hermes). */
  baseUrl?: string;
}

export interface GateAnswer {
  allowed: boolean;
  /** Set when refused: the sentence the agent's chat shows. */
  reason?: string;
  /** False when the agent has no cap at all. */
  capped: boolean;
  kind?: SpendKind;
  checks?: CapCheck[];
}

export function createSpendCaps(deps: SpendCapDeps = DEFAULT_DEPS) {
  // One write of each file at a time, so two saves (or two gate checks crossing
  // 80% together) never interleave: the second sees what the first wrote.
  let capsChain: Promise<unknown> = Promise.resolve();
  let noticeChain: Promise<unknown> = Promise.resolve();
  // Notices handed to the ring whose record is not on disk yet (the write
  // failed): never published again, written with the next notice run.
  let unwritten: Record<string, number> = {};

  /** Replace one agent's caps; answers the active runtime's caps after the save. */
  async function saveAgentCaps(agentId: string, caps: AgentCaps): Promise<{ runtime: SpendRuntime; caps: Record<string, AgentCaps> }> {
    const run = capsChain.then(async () => {
      const runtime = await deps.runtime();
      const next = withAgentCaps(await deps.readCapsForWrite(), runtime, agentId, caps);
      await deps.writeCaps(next);
      return { runtime, caps: next.runtimes[runtime] ?? {} };
    });
    capsChain = run.catch(() => undefined);
    return run;
  }

  /** Send each 80% notice the checks owe and has not been sent this period. */
  function sendNotices(runtime: SpendRuntime, agentId: string, checks: readonly CapCheck[], report: SpendReport): Promise<void> {
    const due = checks.filter((c) => c.warn);
    if (due.length === 0) return Promise.resolve();
    const run = noticeChain.then(async () => {
      const sent = { ...(await deps.readNotices()), ...unwritten };
      const kept = Object.fromEntries(Object.entries(sent).filter(([key]) => noticeKeyCurrent(key, report)));
      const fresh = due.filter((c) => !Object.hasOwn(kept, noticeKey(runtime, agentId, c, report)));
      if (fresh.length === 0) {
        if (Object.keys(unwritten).length) {
          await deps.writeNotices(kept);
          unwritten = {};
        }
        return;
      }
      const t = await deps.translator();
      // Recorded only once published: a notice that could not be handed over
      // is offered again by the next sweep. Delivery to a desktop stays
      // best-effort (see the header).
      for (const c of fresh) {
        // The ring gets a prompt to open the card; which agent and how much
        // stay with the owner's card and this journal line.
        const text = noticeText(c, t);
        console.log(`[agent-spend] 80% notice for ${runtime} agent ${agentId}: ${c.field} ${c.used} of ${c.cap}`);
        try {
          await deps.notify(text);
          const key = noticeKey(runtime, agentId, c, report);
          kept[key] = deps.now();
          unwritten[key] = kept[key];
        } catch (err) {
          console.error("[agent-spend] desktop notice failed:", err instanceof Error ? err.message : err);
        }
      }
      await deps.writeNotices(kept);
      unwritten = {};
    });
    noticeChain = run.catch(() => undefined);
    return run;
  }

  /**
   * May `agentId`'s next model call to `provider` go? An agent with no cap is
   * answered at once without reading any spend; a call no cap applies to (a
   * local model, an unattributed one) always goes.
   */
  async function checkSpendGate(req: GateRequest): Promise<GateAnswer> {
    // The calling runtime's, not the switch's: one answer per runtime, which
    // its plugin may keep a few seconds.
    const runtime = req.runtime ?? (await deps.runtime());
    const caps = capsOf(await deps.readCaps(), runtime, req.agentId);
    if (!caps) return { allowed: true, capped: false };
    const kind = classifySpend(req.provider, req.baseUrl, await deps.classifier(runtime));
    const report = await deps.readSpend({ runtime, maxAgeMs: GATE_MAX_AGE_MS, waitMs: GATE_WAIT_MS });
    const checks = evaluateCaps(caps, report.agents.find((a) => a.agentId === req.agentId));
    void sendNotices(runtime, req.agentId, checks, report).catch((err: unknown) => {
      console.error("[agent-spend] could not record the 80% notice:", err instanceof Error ? err.message : err);
    });
    const blocking = blockingCap(checks, kind);
    if (!blocking) return { allowed: true, capped: true, kind, checks };
    const reason = refusalText(blocking, await deps.translator());
    console.log(`[agent-spend] refused a ${kind} call of agent ${req.agentId}: ${blocking.field} ${blocking.used} of ${blocking.cap}`);
    return { allowed: false, reason, capped: true, kind, checks };
  }

  /** The 80% notices of every capped agent of the active runtime. Nothing is read while no cap is set. */
  async function sweepSpendCaps(): Promise<void> {
    const runtime = await deps.runtime();
    const agents = (await deps.readCaps()).runtimes[runtime] ?? {};
    const ids = Object.keys(agents);
    if (ids.length === 0) return;
    const report = await deps.readSpend({ runtime, maxAgeMs: 60_000 });
    for (const agentId of ids) {
      const checks = evaluateCaps(agents[agentId], report.agents.find((a) => a.agentId === agentId));
      await sendNotices(runtime, agentId, checks, report);
    }
  }

  /** The caps of the active runtime's agents with each one's state now, for the card. */
  async function capsWithState(): Promise<{ runtime: SpendRuntime; caps: Record<string, AgentCaps>; checks: Record<string, CapCheck[]> }> {
    const runtime = await deps.runtime();
    const caps = (await deps.readCaps()).runtimes[runtime] ?? {};
    const checks: Record<string, CapCheck[]> = {};
    if (Object.keys(caps).length) {
      const report = await deps.readSpend({ runtime, maxAgeMs: 15_000 });
      for (const [agentId, c] of Object.entries(caps)) checks[agentId] = evaluateCaps(c, report.agents.find((a) => a.agentId === agentId));
    }
    return { runtime, caps, checks };
  }

  return { saveAgentCaps, checkSpendGate, sweepSpendCaps, capsWithState, sendNotices };
}

const caps = createSpendCaps();
export const { saveAgentCaps, checkSpendGate, sweepSpendCaps, capsWithState } = caps;

let sweepTimer: ReturnType<typeof setInterval> | null = null;

/** Arm the five-minute 80% sweep (instrumentation.ts). Idempotent. */
export function startSpendCapSweep(): void {
  if (sweepTimer) return;
  const run = () => {
    void sweepSpendCaps().catch((err: unknown) => {
      console.error("[agent-spend] cap sweep failed:", err instanceof Error ? err.message : err);
    });
  };
  const first = setTimeout(run, SWEEP_FIRST_MS);
  first.unref?.();
  sweepTimer = setInterval(run, SWEEP_EVERY_MS);
  sweepTimer.unref?.();
}
