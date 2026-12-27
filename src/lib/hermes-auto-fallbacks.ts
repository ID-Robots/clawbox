/**
 * The `fallback_providers` list ClawBox itself wrote into Hermes (TASK-2522).
 * Hermes applies the list to every conversation, one on the box's own model
 * included, so on a box with Local AI it names that model and no cloud one.
 * The entries written are remembered: a list the owner made is never touched.
 */

import fsp from "fs/promises";
import yaml from "js-yaml";
import { get, set } from "@/lib/config-store";
import { runHermesCli } from "@/lib/hermes-cli";
import { hermesConfigPath } from "@/lib/hermes-config-yaml";

const AUTO_FALLBACKS_KEY = "hermes_auto_fallbacks";

export interface AutoFallback { provider: string; model: string }

const idOf = (entry: unknown): string => {
  const { provider, model } = (entry ?? {}) as { provider?: unknown; model?: unknown };
  return `${String(provider)}/${String(model)}`;
};

export async function writeAutoFallbacks(chain: AutoFallback[]): Promise<void> {
  // Remembered first: a list written and not remembered could never be taken back.
  await set(AUTO_FALLBACKS_KEY, chain);
  const r = await runHermesCli(["config", "set", "fallback_providers", JSON.stringify(chain)]);
  if (r.code !== 0) console.warn("[hermes fallbacks] fallback_providers not set:", r.code, r.stderr);
}

/** Put `next` in the list's place when every entry in it is one ClawBox wrote. Best effort. */
export async function replaceAutoFallbacks(next: AutoFallback[] = []): Promise<void> {
  try {
    const written = await get(AUTO_FALLBACKS_KEY);
    if (!Array.isArray(written) || written.length === 0) return;
    // Local-only mode holds the list and Hermes may have dropped it from the file: the switch-off replaces it.
    if ((await get("local_only_mode")) && (await (await import("@/lib/hermes-local-only")).hermesLocalOnlyModel())) return;
    const ours = new Set(written.map(idOf));
    const config = yaml.load(await fsp.readFile(hermesConfigPath(), "utf-8")) as { fallback_providers?: unknown } | null;
    const listed: unknown[] = Array.isArray(config?.fallback_providers) ? config.fallback_providers : [];
    const replaced = listed.length > 0 && listed.every((entry) => ours.has(idOf(entry)));
    if (replaced && listed.map(idOf).join() !== next.map(idOf).join()) {
      const r = await runHermesCli(["config", "set", "fallback_providers", JSON.stringify(next)]);
      if (r.code !== 0) throw new Error(r.stderr);
    }
    await set(AUTO_FALLBACKS_KEY, replaced && next.length > 0 ? next : undefined);
  } catch (err) {
    console.warn("[hermes fallbacks] could not take the automatic list back:", err instanceof Error ? err.message : err);
  }
}
