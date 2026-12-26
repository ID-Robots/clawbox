// The two facts a model change the BOX makes needs, and the one way it makes it.
//
// Shared by the follow-newest pass (src/lib/provider-follow-newest.ts) and the
// fallback off a model the account cannot run (src/lib/provider-model-fallback.ts):
// both move the chat for the owner, and both must move it exactly the way the
// header picker does — plugin gate, primary, session sweep, catalogue notice —
// rather than through a second, thinner write that skips half of that.

import { isLocalAiModelRef } from "@/lib/ai-cloud-lock";
import { getAll } from "@/lib/config-store";
import { readConfig } from "@/lib/openclaw-config";
import { DISABLED_PROVIDERS_KEY, parseDisabledProviders } from "@/lib/provider-status";

/** `agents.defaults.model.primary` as written, or null when there is none to read. */
export async function readPrimaryModelRef(): Promise<string | null> {
  const config = await readConfig();
  const model = config.agents?.defaults?.model as unknown;
  if (typeof model === "string") return model;
  const primary = (model as { primary?: unknown } | undefined)?.primary;
  return typeof primary === "string" ? primary : null;
}

/**
 * Switch the chat to `ref` through `/setup-api/chat/model`, flagged `automatic`
 * because the box chose it, not the owner — so no explicit pick is recorded
 * (TASK-713; `/setup-api/providers/default` posts the same way). Imported when
 * it is needed: that route's module graph is large and this is asked rarely.
 * True when the switch landed.
 */
export async function switchChatModelAutomatically(ref: string): Promise<boolean> {
  const { POST } = await import("@/app/setup-api/chat/model/route");
  const res = await POST(new Request("http://localhost/setup-api/chat/model", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: ref, automatic: true }),
  }));
  if (res.ok) return true;
  // A 502 carrying a warning is a switch that landed while the gateway settles
  // (`/setup-api/providers/default` reads the same answer the same way).
  const data = await res.json().catch(() => ({})) as { warning?: unknown };
  return res.status === 502 && typeof data.warning === "string" && data.warning !== "";
}

/** One row of `/setup-api/chat/model`'s picker, as much of it as a switch needs. */
interface PickerRow {
  label?: unknown;
  model?: unknown;
  provider?: unknown;
  available?: unknown;
  isLocal?: unknown;
}

/** The picker's rows of every provider but `provider` that are set up and have a model; none when the route cannot answer. */
async function readOtherPickerRows(provider: string): Promise<PickerRow[]> {
  const failed = provider.trim().toLowerCase();
  try {
    const { GET } = await import("@/app/setup-api/chat/model/route");
    const res = await GET();
    if (!res.ok) return [];
    const data = await res.json() as { options?: unknown };
    const rows = Array.isArray(data.options) ? data.options as PickerRow[] : [];
    return rows.filter((row) => {
      if (row?.available !== true || typeof row.model !== "string" || !row.model) return false;
      const rowProvider = typeof row.provider === "string" ? row.provider.toLowerCase() : "";
      const refProvider = row.model.includes("/") ? row.model.slice(0, row.model.indexOf("/")).toLowerCase() : "";
      return rowProvider !== failed && refProvider !== failed;
    });
  } catch {
    return [];
  }
}

/**
 * Another provider the chat's own picker can switch to right now — any row but
 * `provider`'s that is set up and has a model — for the one-click switch when
 * `provider` has no model left on this account (src/lib/provider-model-fallback.ts).
 * A cloud provider first, then the box's local model. Read through the same
 * route the header picker reads, so the row it names is one the picker offers;
 * null when there is none, or the route cannot answer.
 */
export async function readAlternativeChatProvider(provider: string): Promise<{ model: string; label: string; provider: string | null } | null> {
  const usable = await readOtherPickerRows(provider);
  const pick = usable.find((row) => row.isLocal !== true) ?? usable[0];
  if (!pick || typeof pick.model !== "string") return null;
  return {
    model: pick.model,
    label: typeof pick.label === "string" && pick.label ? pick.label : pick.model,
    provider: typeof pick.provider === "string" && pick.provider ? pick.provider : null,
  };
}

/**
 * The models that back up a cloud `primary`: the box's own model alone when
 * Local AI is on, for a cloud one listed beside it would back that model up as
 * soon as the owner picks it; else every other connected cloud provider's,
 * ClawBox AI first. The core tries only the configured fallbacks, minus the
 * primary, so a list that is empty or names just the primary ends a turn on a
 * spent limit (`next=none`) beside a provider that could answer it; and one
 * backup with a dead key would do the same.
 */
export async function readBackupChatModels(primary: string): Promise<string[]> {
  const provider = primary.split("/")[0];
  if (isLocalAiModelRef(primary)) return [];
  const rows = await readOtherPickerRows(provider);
  const local = rows.find((row) => isLocalAiModelRef(row.model));
  if (local) {
    // The picker can still list a model the owner turned off: OpenClaw keeps its entry.
    const store = await getAll();
    const off = store.local_ai_configured === false
      || parseDisabledProviders(store[DISABLED_PROVIDERS_KEY]).has(String(local.model).split("/")[0]);
    if (!off) return [String(local.model)];
  }
  const cloud = rows.filter((row) => !isLocalAiModelRef(row.model));
  const clawaiFirst = [...cloud.filter((row) => row.provider === "clawai"), ...cloud.filter((row) => row.provider !== "clawai")];
  return [...new Set(clawaiFirst.map((row) => String(row.model)))];
}
