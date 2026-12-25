/**
 * The `fallback_providers` list ClawBox itself wrote into Hermes (TASK-2522).
 * Hermes applies the list to every conversation, one on the box's own model
 * included, so it is taken back when Local AI is set up. The entries written
 * are remembered: a list the owner made is never touched.
 */

import fsp from "fs/promises";
import yaml from "js-yaml";
import { get, set } from "@/lib/config-store";
import { runHermesCli } from "@/lib/hermes-cli";
import { hermesConfigPath } from "@/lib/hermes-config-yaml";

const AUTO_FALLBACKS_KEY = "hermes_auto_fallbacks";

const idOf = (entry: unknown): string => {
  const { provider, model } = (entry ?? {}) as { provider?: unknown; model?: unknown };
  return `${String(provider)}/${String(model)}`;
};

export async function writeAutoFallbacks(chain: { provider: string; model: string }[]): Promise<void> {
  // Remembered first: a list written and not remembered could never be taken back.
  await set(AUTO_FALLBACKS_KEY, chain);
  const r = await runHermesCli(["config", "set", "fallback_providers", JSON.stringify(chain)]);
  if (r.code !== 0) console.warn("[hermes fallbacks] fallback_providers not set:", r.code, r.stderr);
}

/** Empty the list when every entry in it is one ClawBox wrote. Best effort. */
export async function clearAutoFallbacks(): Promise<void> {
  try {
    const written = await get(AUTO_FALLBACKS_KEY);
    if (!Array.isArray(written) || written.length === 0) return;
    const ours = new Set(written.map(idOf));
    const config = yaml.load(await fsp.readFile(hermesConfigPath(), "utf-8")) as { fallback_providers?: unknown } | null;
    const listed: unknown[] = Array.isArray(config?.fallback_providers) ? config.fallback_providers : [];
    if (listed.length > 0 && listed.every((entry) => ours.has(idOf(entry)))) {
      const r = await runHermesCli(["config", "set", "fallback_providers", "[]"]);
      if (r.code !== 0) throw new Error(r.stderr);
    }
    await set(AUTO_FALLBACKS_KEY, undefined);
  } catch (err) {
    console.warn("[hermes fallbacks] could not take the automatic list back:", err instanceof Error ? err.message : err);
  }
}
