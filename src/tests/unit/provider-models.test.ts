import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CATALOG_PROVIDERS,
  PROVIDER_CATALOGS,
  fetchProviderCatalog,
  getProviderCatalog,
  isCatalogProvider,
  isNonChatModelId,
  isValidModelId,
  parseModelSlug,
} from "@/lib/provider-models";

describe("provider-models", () => {
  describe("PROVIDER_CATALOGS", () => {
    it("is frozen at runtime", () => {
      expect(Object.isFrozen(PROVIDER_CATALOGS)).toBe(true);
    });
  });

  describe("getProviderCatalog", () => {
    it("returns configured provider catalogs", () => {
      expect(getProviderCatalog("openai")?.defaultModelId).toBe("gpt-5.4");
      // Codex (ChatGPT auth) starts on the newest model every tier can run.
      expect(getProviderCatalog("codex")?.defaultModelId).toBe("gpt-5.5");
    });

    // The cold-start default only decides what a box lands on before it has
    // enumerated anything — `openclaw models list` tags one row `default` per
    // provider and that tag wins (catalog/route.ts) — but it is what
    // "Make default -> Anthropic" writes on a box whose Anthropic row has no
    // model of its own, and it was still the placeholder Sonnet id.
    it("lands the Anthropic cold-start default on Claude Opus 5.6", () => {
      const catalog = getProviderCatalog("anthropic");
      expect(catalog?.defaultModelId).toBe("claude-opus-5-6");
      // A default the curated list does not carry is a default the picker
      // cannot render, so the two are asserted together.
      expect(catalog?.models.map((m) => m.id)).toContain("claude-opus-5-6");
      // Exactly one row may claim the "Default." hint, and it is that one: two
      // rows hinted Default is what a hand-edited list drifts into.
      expect(
        (catalog?.models ?? []).filter((m) => m.hint?.startsWith("Default")).map((m) => m.id),
      ).toEqual(["claude-opus-5-6"]);
      // Dashes, never `claude-opus-5.5` — the dot spelling is not a
      // provider-native id and resolves nowhere.
      expect(catalog?.models.map((m) => m.id)).not.toContain("claude-opus-5.5");
    });

    // The other half of the 2026-09-22 move: only the DEFAULT moved. Opus 5 is
    // still an ordinary row the picker offers and a stored explicit pick can
    // still name, so a box holding `anthropic/claude-opus-5` keeps running it.
    it("keeps Claude Opus 5 selectable, as a non-default row", () => {
      const opus5 = getProviderCatalog("anthropic")?.models.find((m) => m.id === "claude-opus-5");
      expect(opus5).toBeDefined();
      expect(opus5?.hint?.startsWith("Default")).toBe(false);
    });

    // Fable 5.1 joined the list beside the default, not in its place: the
    // "Default." hint and `defaultModelId` above name the Opus default.
    it("offers Claude Fable 5.1 as a non-default row", () => {
      const catalog = getProviderCatalog("anthropic");
      const fable = catalog?.models.find((m) => m.id === "claude-fable-5-1");
      expect(fable).toMatchObject({ id: "claude-fable-5-1", label: "Claude Fable 5.1" });
      expect(fable?.hint?.startsWith("Default")).toBe(false);
      expect(catalog?.defaultModelId).toBe("claude-opus-5-6");
    });

    // Fable 5.2 (2026-11-09) leads the Fable rows the same way: offered, never
    // the default, and ahead of the 5.1 it replaced.
    it("offers Claude Fable 5.2 as a non-default row, ahead of Fable 5.1", () => {
      const catalog = getProviderCatalog("anthropic");
      const ids = (catalog?.models ?? []).map((m) => m.id);
      const fable = catalog?.models.find((m) => m.id === "claude-fable-5-2");
      expect(fable).toMatchObject({ id: "claude-fable-5-2", label: "Claude Fable 5.2" });
      expect(fable?.hint?.startsWith("Default")).toBe(false);
      expect(ids.indexOf("claude-fable-5-2")).toBeLessThan(ids.indexOf("claude-fable-5-1"));
      expect(catalog?.defaultModelId).toBe("claude-opus-5-6");
    });

    // xAI (Grok): the cold-start list is the three ids the core's bundled xai
    // plugin leads its manifest with, and the default is its curated default,
    // Grok 4.7 (core 2026.10.7). 4.6 and 4.5 stay: xAI still serves both.
    it("carries an xai catalogue whose default is a row it lists", () => {
      const catalog = getProviderCatalog("xai");
      expect(catalog?.provider).toBe("xai");
      expect(catalog?.defaultModelId).toBe("grok-4.7");
      expect(catalog?.models.map((m) => m.id)).toEqual(["grok-4.7", "grok-4.6", "grok-4.5"]);
      expect(catalog?.allowCustom).toBe(true);
      expect(
        (catalog?.models ?? []).filter((m) => m.hint?.startsWith("Default")).map((m) => m.id),
      ).toEqual(["grok-4.7"]);
      expect(catalog?.models[0]).toMatchObject({ id: "grok-4.7", label: "Grok 4.7" });
      // The live-catalogue gate and the curated table have to agree, or the
      // picker asks the route for a provider it then calls unknown.
      expect(isCatalogProvider("xai")).toBe(true);
      expect(CATALOG_PROVIDERS).toContain("xai");
    });

    it("does not return inherited Object prototype members", () => {
      expect(getProviderCatalog("toString")).toBeNull();
      expect(getProviderCatalog("constructor")).toBeNull();
    });

    it("returns null for empty inputs and unknown providers", () => {
      expect(getProviderCatalog(null)).toBeNull();
      expect(getProviderCatalog(undefined)).toBeNull();
      expect(getProviderCatalog("")).toBeNull();
      expect(getProviderCatalog("not-a-provider")).toBeNull();
    });
  });

  describe("parseModelSlug", () => {
    it("splits the provider from the remaining model id", () => {
      expect(parseModelSlug("openrouter/anthropic/claude-haiku-4.5")).toEqual({
        provider: "openrouter",
        modelId: "anthropic/claude-haiku-4.5",
      });
    });

    it("rejects malformed model slugs", () => {
      expect(parseModelSlug("")).toBeNull();
      expect(parseModelSlug("openai")).toBeNull();
      expect(parseModelSlug("/gpt-5")).toBeNull();
      expect(parseModelSlug("openai/")).toBeNull();
    });
  });

  describe("isValidModelId", () => {
    it("uses provider-specific validation", () => {
      expect(isValidModelId("openai", "gpt-5")).toBe(true);
      expect(isValidModelId("openai", "openai/gpt-5")).toBe(false);
      expect(isValidModelId("openrouter", "anthropic/claude-haiku-4.5")).toBe(true);
      expect(isValidModelId("openrouter", "anthropic/claude/")).toBe(false);
    });

    it("takes xai ids on the generic no-slash shape", () => {
      expect(isValidModelId("xai", "grok-4.6")).toBe(true);
      expect(isValidModelId("xai", "grok-4.20-0309-reasoning")).toBe(true);
      expect(isValidModelId("xai", "xai/grok-4.6")).toBe(false);
      expect(isValidModelId("xai", "")).toBe(false);
    });
  });

  describe("isNonChatModelId", () => {
    // Moved here from the catalog route so the second catalogue surface can
    // share it. The OpenRouter case is the one that was broken: the pattern is
    // anchored, and OpenRouter ids keep their `<org>/<model>` slug, so matching
    // it against the whole id made the exclusion silently inert for the largest
    // catalogue we serve.
    it("matches an image SKU behind an OpenRouter org slug", () => {
      expect(isNonChatModelId("openai/gpt-image-1-mini")).toBe(true);
      expect(isNonChatModelId("gpt-image-1-mini")).toBe(true);
    });

    it("matches the suffix families, wherever the suffix ends", () => {
      expect(isNonChatModelId("gpt-4o-audio-preview")).toBe(true);
      expect(isNonChatModelId("gpt-4o-transcribe")).toBe(true);
      expect(isNonChatModelId("gpt-4o-mini-tts")).toBe(true);
    });

    it("keeps every chat model, including generations we have never seen", () => {
      expect(isNonChatModelId("openai/gpt-5.6-sol")).toBe(false);
      expect(isNonChatModelId("anthropic/claude-opus-5")).toBe(false);
      // A modality exclusion must never become a generation allowlist: an id
      // this list does not recognise is a chat model until proven otherwise.
      expect(isNonChatModelId("openai/gpt-7-hypothetical")).toBe(false);
    });
  });

  describe("fetchProviderCatalog", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    /** Answer every catalog GET with `body`. */
    function mockRoute(body: unknown): void {
      vi.stubGlobal("fetch", vi.fn(async () => ({
        ok: true,
        json: async () => body,
      })));
    }

    it("carries `warming` through an empty catalogue, so the picker keeps asking", async () => {
      // Reachable on an upgraded box: the route serves a cached payload whose
      // rows its current sanitiser filters away entirely, with `warming: true`
      // because the re-enumeration it just started is genuinely in flight.
      mockRoute({ provider: "anthropic", models: [], warming: true });

      const resolved = await fetchProviderCatalog("anthropic");

      // The curated rows are rendered — a blank picker helps nobody — and they
      // say what they are.
      expect(resolved.fallback).toBe(true);
      expect(resolved.models.length).toBeGreaterThan(0);
      // And `warming` survives, because it is the only field
      // `useProviderCatalog` polls on. Dropping it stopped the retry loop on
      // exactly the box that was seconds away from a real answer.
      expect(resolved.warming).toBe(true);
    });

    it("does not invent `warming` for an empty catalogue nobody is enumerating", async () => {
      // A provider under the route's failed-refresh backoff: no fork is out
      // there, so polling it would be a request loop with no destination.
      mockRoute({ provider: "anthropic", models: [] });

      const resolved = await fetchProviderCatalog("anthropic");

      expect(resolved.fallback).toBe(true);
      expect(resolved.warming).toBeUndefined();
    });

    it("marks a payload the route did not stamp `source: \"live\"` as a fallback", async () => {
      mockRoute({
        provider: "anthropic",
        models: [{ id: "claude-opus-5", label: "Claude Opus 5", contextWindow: 1_000_000 }],
        defaultModelId: "claude-opus-5",
      });

      expect((await fetchProviderCatalog("anthropic")).fallback).toBe(true);

      mockRoute({
        provider: "anthropic",
        models: [{ id: "claude-opus-5", label: "Claude Opus 5", contextWindow: 1_000_000 }],
        defaultModelId: "claude-opus-5",
        source: "live",
      });

      expect((await fetchProviderCatalog("anthropic")).fallback).toBeUndefined();
    });
  });
});
