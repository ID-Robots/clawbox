export const dynamic = "force-dynamic";

import { withProviderChangeLock } from "@/lib/provider-change-lock";
import { cloudAiLockedResponse, isCloudAiLocked, LOCAL_AI_PROVIDER_IDS } from "@/lib/ai-cloud-lock";
import { NextResponse } from "next/server";
import fsp from "fs/promises";
import yaml from "js-yaml";
import { hermesConfigPath } from "@/lib/hermes-config-yaml";
import { runHermesCli } from "@/lib/hermes-cli";
import { safeHermesFailureMessage } from "@/lib/hermes-cli-message";
import { recordExplicitModelPick } from "@/lib/explicit-model-pick";
import { getActiveHarness } from "@/lib/harness";
import { requireSession } from "@/lib/route-auth";
import { reconcileClawaiModelsWithHermes } from "@/lib/hermes-clawai";
import { reconcileLocalAiWithHermes } from "@/lib/hermes-local-ai";
import { reconcileExternalEngineWithHermes } from "@/lib/external-engine-hermes";
import { withLocalAiTransitionLock } from "@/lib/local-ai-transition-lock";
import {
  catalogStaleness,
  getModelOptions,
  invalidateModelOptions,
  isAllowedProvider,
  isPairAllowed,
  isSafeModelId,
  readCatalogRefreshMark,
  shouldEnforcePairing,
  scopeFromPayload,
  type HermesModelOption,
  type ModelOptionsPayload,
  type ScopedModelsReply,
} from "@/lib/hermes-model-options";
import { get } from "@/lib/config-store";
import { readProviderVerified } from "@/lib/provider-verified";
import { readCloudProvidersHidden } from "@/lib/cloud-providers-server";
import { getDisabledProviders } from "@/lib/provider-enablement";
import { replaceAutoFallbacks, writeAutoFallbacks } from "@/lib/hermes-auto-fallbacks";

/** Why a cloud provider is refused under the local-only AI lock (TASK-2501). */
const HERMES_MODELS_LOCKED_MESSAGE = "Local-only AI is on: Hermes can only use a model on this box or your External engine.";

// Hermes' provider/model configuration.
//
// GET  (unscoped)        → legacy { models, current } + the live per-provider
//                          catalogue, the configured provider, and reasoning.
// GET  ?provider=<slug>  → that provider's models ONLY, with an in-scope
//                          default. This is the REQ 1 contract: `current` is
//                          "" whenever the saved model belongs to a different
//                          provider, so a foreign vendor's id can never even
//                          reach the browser.
// GET  ?refresh=1        → bust Hermes' per-provider disk cache and re-fetch
//                          every provider's live /v1/models list.
// POST { provider?, model? } → persist via `hermes config set`, rejecting any
//                          pairing whose model is not in that provider's live
//                          list.
//
// The catalogue itself is LIVE (see src/lib/hermes-model-options.ts); nothing
// here hardcodes a model id.

function flag(value: string | null): boolean {
  return value === "1" || value === "true";
}

/** Union of every authenticated provider's models — the shape the desktop chat
 *  and the panel's initial paint have always consumed. */
function unionModels(payload: ModelOptionsPayload): HermesModelOption[] {
  const seen = new Set<string>();
  const models: HermesModelOption[] = [];
  for (const row of payload.providers) {
    // `null` = source can't tell (disk catalog / cold start); include those, but
    // never a row Hermes explicitly reports as having no credentials.
    if (row.authenticated === false) continue;
    for (const m of row.models) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      models.push(m);
    }
  }
  return models;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const provider = (url.searchParams.get("provider") || "").trim();

  // `?refresh=1` is not a read: it busts Hermes' per-provider disk cache and
  // fans out into a live /v1/models call per provider. An unauthenticated
  // caller could therefore drive real upstream traffic and — before the
  // downgrade guard in hermes-model-options.ts — swap a healthy 47-provider
  // catalogue for the 2-provider disk fallback by timing it against a slow
  // dashboard. The plain GET stays reachable for the wizard; the cache bust
  // needs a session. Degrading to a read (rather than 401ing) keeps the panel
  // rendering for a caller whose session expired mid-page. TASK-446.
  let refresh = flag(url.searchParams.get("refresh"));
  let refreshDenied = false;
  if (refresh && (await requireSession(request))) {
    refresh = false;
    refreshDenied = true;
  }

  // A device whose local model was enabled before Hermes knew how to host it
  // repairs itself here — once per process, and a no-op on every other device —
  // and the same for the ClawBox AI catalogue, which a box linked before Hermes
  // was told what the proxy serves does not have. Both write the `providers:`
  // block Hermes' OWN pickers read, so a box fixes its Telegram `/model`
  // keyboard by being asked this question once.
  //
  // GATED ON THE HARNESS, once, in front of both. Their first act is a `hermes`
  // spawn, and on an OpenClaw box there is no binary to spawn and no
  // `providers:` block to repair: `runHermesCli` would reject, the catch would
  // log a failure, and the repair would unlatch and do it again on the next
  // request. Today this route is unreachable there (`ChatPopup` passes no
  // Hermes provider), which is exactly why the guard belongs at the call site
  // rather than in two modules that each assume their own edition.
  if ((await getActiveHarness()) === "hermes") {
    // Under the lock below too: with Local-only mode on it writes that mode's
    // layer, and one written behind a switch-off would outlive the mode.
    await withLocalAiTransitionLock(() => reconcileLocalAiWithHermes());
    await reconcileClawaiModelsWithHermes();
    // A dual box that switched here after the external engine was saved on
    // OpenClaw (TASK-2376): register the provider, leave the selection alone.
    //
    // Under the Local AI transition lock the save and remove routes take: the
    // reconcile reads the engine record and then patches `providers.clawext.*`
    // from it, so a save landing between the two would be overwritten by the
    // older record while the latch still says "in place". The record is read
    // inside the boundary because the whole call is wrapped (TASK-2694 review).
    await withLocalAiTransitionLock(() => reconcileExternalEngineWithHermes());
  }

  // When this box last got the harness to re-read its providers' lists, as
  // opposed to how old this process's copy of the answer is. `fetchedAt`/
  // `stale` below answer only the second question — they are this server's
  // 60-second L1 cache — so a list Hermes has been carrying forward for a week
  // reports `fetchedAt` two seconds ago and `stale: false`. TASK-781.
  //
  // READ AFTER `getModelOptions`, never beside it. `?refresh=1` performs the
  // check inside that call, so a mark read up here would be the PRE-refresh one
  // and the one action that fixes staleness would answer `catalogStale: true`
  // — a false failure over an operation that had just succeeded.
  //
  // Read per request rather than baked into the cached payload, for the other
  // direction: a payload built at 23 h old would otherwise still call itself
  // fresh two hours later, from the L1 cache.
  const catalogAge = async () => {
    const mark = await readCatalogRefreshMark();
    return { catalogCheckedAt: mark.checkedAt, catalogStale: catalogStaleness(mark) };
  };

  try {
    if (provider) {
      const scoped = await getModelOptions({ refresh });
      if (!isAllowedProvider(scoped, provider)) {
        return NextResponse.json({ error: "Unknown provider" }, { status: 400 });
      }
      // `reasoning` and `savedPair` ride along: both are device-wide, not per
      // provider, and a reader of the scoped form (ai_list_models before a
      // switch) otherwise reports them as unknown with the values one field
      // away. The shape is `ScopedModelsReply`, declared beside the scope it
      // extends so the MCP server's reader cannot drift from it.
      const reply: ScopedModelsReply = {
        ...(await scopeFromPayload(scoped, provider)),
        reasoning: scoped.reasoning,
        savedPair: scoped.current,
        ...(await catalogAge()),
      };
      return NextResponse.json(reply);
    }

    const payload = await getModelOptions({ refresh });
    // What has actually ANSWERED on this box, from ClawBox's own store: a read
    // of data/config.json plus one stat of Hermes' pooled credential store, per
    // request on a polled route — and no provider traffic at all, which is the
    // whole point. See src/lib/provider-verified.ts for why a completed turn is
    // the evidence, a probe is not, and what this does and does not cover.
    const verifiedAt = await readProviderVerified();
    const models = unionModels(payload);
    const current = payload.current.model;
    // Keep the saved model present in the unscoped list even when its provider
    // row is missing (dashboard down), so the panel doesn't blank the select.
    if (current && !models.some((m) => m.id === current)) {
      models.unshift({ id: current, description: "current" });
    }
    return NextResponse.json({
      models,
      current,
      provider: payload.current.provider,
      reasoning: payload.reasoning,
      providers: payload.providers.map((row) => ({
        id: row.id,
        name: row.name,
        authenticated: row.authenticated,
        // Same value, honestly named. `authenticated` means Hermes found an API
        // key or a user-defined endpoint — presence, never a working
        // credential. `verified` is the one that would mean it works, and is
        // null until something actually probes the provider. A consumer that
        // reads `authenticated` as "this will answer" is the reason a bogus
        // provider looked healthy right up until the first turn 403'd.
        credentialPresent: row.authenticated,
        // Hermes' own verdict still wins where it ever reports one — it comes
        // from the harness and would be a real probe result, while ours is
        // inference from a turn. In practice Hermes has never populated this
        // field on any box measured (it is null on all 48 rows), so the
        // precedence has never actually been exercised; if it starts reporting
        // `false` transiently, that ordering is the first thing to revisit,
        // because a working credential painted broken is the failure this field
        // exists to prevent. Otherwise a turn this provider served is the
        // answer, and having served one can only mean true — a provider that
        // never answered stays NULL, "not checked", never `false`: an offline
        // box and a rate-limited subscription must not be painted as a broken
        // credential.
        verified: row.verified ?? (verifiedAt[row.id] ? true : null),
        ...(row.verified === null && verifiedAt[row.id] ? { verifiedAt: verifiedAt[row.id] } : {}),
        isUserDefined: row.isUserDefined,
        source: row.source,
        total: row.total,
        ...(row.warning ? { warning: row.warning } : {}),
      })),
      source: payload.source,
      stale: payload.stale,
      fetchedAt: payload.fetchedAt,
      // "Hide cloud AI providers" (src/lib/cloud-providers.ts): the chat
      // header offers only the box's own AI while it is on. A flag, not a
      // filter — the panels and the sign-out code read this list too.
      cloudProvidersHidden: await readCloudProvidersHidden(),
      ...(await catalogAge()),
      ...(payload.degraded ? { degraded: payload.degraded } : {}),
      ...(refreshDenied ? { refreshDenied: true } : {}),
    });
  } catch {
    // Never surface the dashboard origin, its password, or the hermes binary
    // path — a model listing failure is not worth leaking topology over.
    return NextResponse.json({ error: "Couldn't load models" }, { status: 502 });
  }
}

// Set the Hermes default model and/or inference provider. Persists via
// `hermes config set` (the same store the GET above reads back), so the change
// survives restarts and applies to `hermes -z` chats.
/**
 * One write of the default at a time with the provider sign-out
 * (src/lib/provider-change-lock.ts): a sign-out checks that its provider is
 * not the default and removes the credential under the same lock, so a pick
 * made in between waits, and then reads the box as the sign-out left it.
 */
export async function POST(request: Request) {
  // Settings' ask (TASK-2148): the provider's whole save — its key, when one
  // was pasted, then this pick — as a background task of the box
  // (src/lib/provider-auth-tasks.ts), answered 202 at once and followed by the
  // panel and the desktop's corner card. The task ends with this route's own
  // answer, `keySaved` beside it; a failure keeps the failing write's `error`
  // (its code: `provider_unauthenticated`, `catalog_unavailable`, …).
  const tasks = await import("@/lib/provider-auth-tasks");
  const background = await tasks.backgroundAskOf(request);
  if (background) return saveInBackground(background, tasks);
  return withProviderChangeLock(() => postHermesModels(request));
}

async function saveInBackground(
  body: Record<string, unknown>,
  tasks: typeof import("@/lib/provider-auth-tasks"),
): Promise<Response> {
  const provider = typeof body.provider === "string" ? body.provider.trim() : "";
  if (!provider) return NextResponse.json({ error: "provider is required" }, { status: 400 });
  // Refused before a sign-in task is started for a save that cannot land
  // (TASK-2501); `postHermesModels` says the same for the direct path.
  if (!LOCAL_AI_PROVIDER_IDS.includes(provider) && (await isCloudAiLocked())) {
    return cloudAiLockedResponse(HERMES_MODELS_LOCKED_MESSAGE);
  }
  const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  const model = typeof body.model === "string" ? body.model.trim() : "";
  const { canonicalProviderId, providerRowLabel } = await import("@/lib/provider-status");
  const row = canonicalProviderId("hermes", provider) ?? provider;
  const label = providerRowLabel("hermes", row);
  // The codes this route answers with, said for the card (the panel says
  // them in the owner's language from the code itself).
  const sentence = (code: unknown): string | undefined =>
    code === "provider_unauthenticated"
      ? (apiKey
        ? `The ${label} key was saved, but Hermes has not listed its models yet. Pick a model once it has.`
        : `${label} has no sign-in on this box yet. Add its key first.`)
      : code === "catalog_unavailable"
        ? `Hermes could not list the ${label} models right now. Try again in a moment.`
        : undefined;
  return tasks.providerAuthStartResponse(tasks.startProviderSignInTask({
    provider: row,
    label,
    ask: { provider, apiKey, model },
    save: async () => {
      // CREDENTIAL FIRST, as the panel always did: `hermes auth add` is what
      // unlocks the provider's model list the pick below is checked against.
      if (apiKey) {
        const { POST: saveKey } = await import("@/app/setup-api/hermes/provider-key/route");
        const key = await tasks.saveOutcomeOf(await saveKey(tasks.saveRequest("/setup-api/hermes/provider-key", { provider, apiKey })));
        if (!key.ok) return key;
      }
      const picked = await tasks.saveOutcomeOf(await withProviderChangeLock(() => postHermesModels(
        tasks.saveRequest("/setup-api/hermes/models", { provider, ...(model ? { model } : {}) }),
      )));
      return {
        ...picked,
        body: { ...picked.body, keySaved: Boolean(apiKey) },
        ...(picked.ok ? {} : { message: sentence(picked.body.error) }),
      };
    },
  }));
}

async function postHermesModels(request: Request) {
  let body: { model?: string; provider?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const model = typeof body.model === "string" ? body.model.trim() : "";
  const provider = typeof body.provider === "string" ? body.provider.trim() : "";

  if (!model && !provider) {
    return NextResponse.json({ error: "model or provider is required" }, { status: 400 });
  }
  // Reject flag-smuggling (a value starting with "-") and any charset the
  // config store shouldn't see. `runHermesCli` never uses a shell, but a
  // leading "-" could still be parsed by hermes as an option.
  if (model && !isSafeModelId(model)) {
    return NextResponse.json({ error: "Invalid model id" }, { status: 400 });
  }

  let payload: ModelOptionsPayload;
  try {
    payload = await getModelOptions();
  } catch {
    return NextResponse.json({ error: "Couldn't load models" }, { status: 502 });
  }

  if (provider && !isAllowedProvider(payload, provider)) {
    return NextResponse.json({ error: "Unknown provider" }, { status: 400 });
  }

  const previousProvider = payload.current.provider;
  const targetProvider = provider || previousProvider;
  if (!targetProvider) {
    return NextResponse.json({ error: "No provider configured" }, { status: 409 });
  }
  // The local-only AI lock (TASK-2501): Hermes chats on the on-device model or
  // the owner's External engine only.
  if (!LOCAL_AI_PROVIDER_IDS.includes(targetProvider) && (await isCloudAiLocked())) {
    return cloudAiLockedResponse(HERMES_MODELS_LOCKED_MESSAGE);
  }

  // Resolve the model we will actually write. A provider switch NEVER carries
  // the old provider's model across — that is precisely the reported bug
  // (pick Anthropic, keep saving deepseek). When the caller didn't name a
  // model we take that provider's own recommended default.
  let targetModel = model;
  // Did the CALLER name it, or did we resolve one for them? Only the first is a
  // choice worth remembering (TASK-713).
  const namedModel = Boolean(model);
  if (!targetModel) {
    if (targetProvider === previousProvider) {
      targetModel = payload.current.model;
    } else {
      targetModel = (await scopeFromPayload(payload, targetProvider)).defaultModel;
    }
  }

  if (!targetModel) {
    // Empty scope = we have no model to pair with this provider. Writing
    // model.provider on its own would strand the config in exactly the
    // mismatched state this route exists to prevent (and `hermes config set`
    // cannot atomically clear model.default), so refuse.
    //
    // A STALE payload is a different failure from "no credentials": the
    // fallback manifest only ever carries openrouter+nous, so it cannot see a
    // provider's credentials at all. Saying "has no credentials yet" there is
    // simply false, so it gets its own code and its own copy.
    return NextResponse.json(
      {
        error: payload.stale ? "catalog_unavailable" : "provider_unauthenticated",
        provider: targetProvider,
      },
      { status: 409 },
    );
  }

  // A stale payload, or a CREDENTIALED provider whose row could not be
  // enumerated, is NOT evidence that the pairing is wrong — without that
  // tolerance a dashboard outage made even a no-op re-save of the device's own
  // current pairing fail with a 400. An UNAUTHENTICATED provider is different:
  // it serves nothing, so any model paired with it must be rejected (that is
  // REQ 1's server-side defence). shouldEnforcePairing draws exactly that line.
  if (
    shouldEnforcePairing(payload, targetProvider)
    && !isPairAllowed(payload, targetProvider, targetModel)
  ) {
    return NextResponse.json(
      { error: `Model "${targetModel}" is not available from provider "${targetProvider}"` },
      { status: 400 },
    );
  }

  // Only text WE produced is safe to echo back — a raw spawn rejection can
  // carry the hermes binary path.
  //
  // `r.stderr` is not that text. It is the CLI's, and when `hermes config set`
  // CRASHES it is a CPython traceback: frames naming /home/clawbox/.hermes and
  // the `raise` line above the summary, all of it landing verbatim in the
  // Settings save banner through `saveErrorMessage`. That is the same input PR
  // #515 cleaned out of the chat bubble, arriving through the panel instead —
  // so it goes through the same parser. The raw stream still reaches the
  // journal, which is where a path is a diagnosis rather than a disclosure.
  class ConfigSetError extends Error {}
  const setKey = async (key: string, value: string) => {
    const r = await runHermesCli(["config", "set", key, value]);
    if (r.code !== 0) {
      console.error("[hermes models] config set exit", r.code, r.stderr);
      throw new ConfigSetError(
        safeHermesFailureMessage(r.stdout, r.stderr) || `Failed to set ${key}`,
      );
    }
  };

  try {
    // Provider first, then model. If the model write fails afterwards we roll
    // the provider back, so a partial failure can never leave the device on
    // provider A with provider B's model.
    const providerChanged = targetProvider !== previousProvider;
    if (providerChanged) await setKey("model.provider", targetProvider);
    try {
      // After a provider switch the model is written UNCONDITIONALLY. The
      // "already equal, skip it" shortcut compares against `payload.current`,
      // which comes from a cache that can be up to FRESH_MS old (or that a
      // concurrent writer has since moved past); a wrong "equal" there left
      // provider=new with the old provider's model on disk — precisely the
      // state this route exists to prevent.
      if (providerChanged || targetModel !== payload.current.model) {
        await setKey("model.default", targetModel);
      }
      // The owner chose this model here, so the ClawBox AI tier badge may not
      // fill one in over it on the next link or re-pair (TASK-713). Recorded
      // after the write landed, and on the no-op path too: "already on the model
      // I want" is the same choice.
      //
      // Only when the REQUEST named a model. A provider-only switch — which is
      // what `/setup-api/providers/default` and the MCP `ai_set_provider` tool
      // send, both deliberately — resolves that provider's own recommended
      // default, and recording another default as a choice is the very
      // confusion this marker exists to end.
      if (namedModel) await recordExplicitModelPick(targetModel);
    } catch (err) {
      if (providerChanged && previousProvider) {
        // runHermesCli RESOLVES with a non-zero `code` on a failed command and
        // only rejects on spawn failure, so the exit code has to be inspected —
        // a `.catch(() => {})` alone would report a rollback that never happened.
        const rolledBack = await runHermesCli(["config", "set", "model.provider", previousProvider])
          .then((r) => r.code === 0)
          .catch(() => false);
        if (!rolledBack) {
          throw new ConfigSetError(
            `Couldn't set the model, and the provider could not be restored — this device is now set to "${targetProvider}" without a matching model. Pick a model for it and save again.`,
          );
        }
      }
      throw err;
    }
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof ConfigSetError ? err.message : "hermes config failed" },
      { status: 502 },
    );
  } finally {
    // The device's selection changed (or attempted to) — never serve the old
    // `current` from cache.
    //
    // THE ONE `invalidateModelOptions()` SITE WITH NO MCP REFRESH BESIDE IT, and
    // deliberately. Its five siblings move CREDENTIALS, which is what changes the
    // set `mcp/lib/context.ts` builds `ai_set_provider`'s enum from; this one
    // moves only the SELECTION, and every provider it will accept had to be in
    // that set already (`isAllowedProvider` above). More to the point, this route
    // is what `ai_set_provider` itself POSTs to — asking for a global
    // `reload.mcp` here would shut down the very MCP child that is mid-call.
    invalidateModelOptions();
  }

  // Back on a model on the box from a cloud one: it keeps its ordinary standby again (TASK-3614).
  // Loaded on this path only, after the write landed; best effort, never the save's failure.
  if (LOCAL_AI_PROVIDER_IDS.includes(targetProvider) && !LOCAL_AI_PROVIDER_IDS.includes(previousProvider)) {
    await import("@/lib/local-ai-runtime").then((runtime) => runtime.endMakeRoomWindow()).catch((err: unknown) => {
      console.warn("[hermes models] could not end the make-room window:", err instanceof Error ? err.message : err);
    });
  }

  await backUpHermesPick(payload, targetProvider, targetModel);

  return NextResponse.json({ ok: true, model: targetModel, provider: targetProvider });
}

/**
 * Fill Hermes' `fallback_providers` when it names nothing beside the pick: an
 * empty list ends a turn on a spent limit beside a provider that could answer
 * it (TASK-2522). Every connected cloud provider goes in, ClawBox AI first and
 * the pick included — Hermes skips whichever just failed, and the chat's pills
 * change the model without a save. A provider the owner switched off never goes
 * in, and a list the owner made is left alone. A box with Local AI is backed up
 * by that model alone, as on OpenClaw: Hermes would send a conversation on the
 * box's own model to a cloud entry as well. Best effort: the pick has landed.
 */
async function backUpHermesPick(payload: ModelOptionsPayload, provider: string, model: string): Promise<void> {
  const connected = payload.providers.filter((row) => row.authenticated === true && row.models.length > 0);
  if (LOCAL_AI_PROVIDER_IDS.includes(provider)) return replaceAutoFallbacks([{ provider, model }]);
  try {
    const disabled = await getDisabledProviders();
    const on = connected.filter((row) => row.id === provider || !disabled.has(row.id));
    const local = on.filter((row) => LOCAL_AI_PROVIDER_IDS.includes(row.id));
    // Turned off while the box ran OpenClaw, Hermes still lists it: nothing answers
    // there, and a cloud list would still stand when it is turned on again.
    if (local.length > 0 && (await get("local_ai_configured")) === false) return await replaceAutoFallbacks();
    const rows = local.length > 0 ? local : on;
    if (local.length > 0) {
      await replaceAutoFallbacks(await Promise.all(
        rows.map(async (row) => ({ provider: row.id, model: (await scopeFromPayload(payload, row.id)).defaultModel })),
      ));
    }
    if (payload.stale || !rows.some((row) => row.id !== provider)) return;
    if (await readCloudProvidersHidden()) return;
    const config = yaml.load(await fsp.readFile(hermesConfigPath(), "utf-8")) as Record<string, unknown> | null;
    const listed = [config?.fallback_providers, config?.fallback_model].flat() as ({ provider?: unknown } | null | undefined)[];
    if (listed.some((entry) => entry?.provider && entry.provider !== provider)) return;
    const chain = await Promise.all(
      [...rows.filter((row) => row.id === "clawai"), ...rows.filter((row) => row.id !== "clawai")].map(async (row) => ({
        provider: row.id,
        model: row.id === provider ? model : (await scopeFromPayload(payload, row.id)).defaultModel,
      })),
    );
    await writeAutoFallbacks(chain);
  } catch (err) {
    console.warn("[hermes models] could not back the pick up:", err instanceof Error ? err.message : err);
  }
}
