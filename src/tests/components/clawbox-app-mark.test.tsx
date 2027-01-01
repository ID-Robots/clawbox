/**
 * TASK-4053: inside our Android app (`ClawBoxApp/<version>` in the User-Agent)
 * the box offers nothing to buy — no portal or shop link, no price, no
 * "upgrade" — in any language. In a browser each surface is what it was.
 *
 * Every surface is drawn both ways, so a case that stopped drawing its offer at
 * all fails the browser half instead of passing the app half by accident.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import AiProviderList from "@/components/AiProviderList";
import ClawboxAiPitchCard from "@/components/ClawboxAiPitchCard";
import ClawboxAiPlanPicker from "@/components/ClawboxAiPlanPicker";
import ClawboxAiUsageCard from "@/components/ClawboxAiUsageCard";
import FreeTierUpgradeCard from "@/components/FreeTierUpgradeCard";
import HarnessPicker from "@/components/HarnessPicker";
import { InKit } from "@/components/kit";
import PaidFeatureGate, { PaidPlanNotice } from "@/components/PaidFeatureGate";
import { RealClawBoxOnlyDialog } from "@/components/RealClawBoxOnlyDialog";
import TierUpgradeCelebration from "@/components/TierUpgradeCelebration";
import TrialBanner from "@/components/TrialBanner";
import WhatsNewCard from "@/components/WhatsNewCard";
import Account from "@/components/clawkeep/pages/Account";
import type { ClawKeepPageProps } from "@/components/clawkeep/types";
import { WHATS_NEW_HIGHLIGHTS, type WhatsNewState } from "@/lib/whats-new";

const LOCALES = ["en", "bg", "de", "es", "fr", "it", "ja", "nl", "sv", "zh"] as const;
const lang = vi.hoisted(() => ({ locale: "en" }));

vi.mock("@/lib/i18n", async (importOriginal) => {
  const { translations: table } = await import("@/lib/translations");
  const t = (key: string, params?: Record<string, string | number>) => {
    let out = (table as Record<string, Record<string, string>>)[lang.locale][key] ?? key;
    for (const [name, value] of Object.entries(params ?? {})) out = out.replaceAll(`{${name}}`, String(value));
    return out;
  };
  return { ...(await importOriginal<typeof import("@/lib/i18n")>()), useT: () => ({ locale: lang.locale, localeResolved: true, setLocale: () => {}, t }) };
});
vi.mock("@/lib/client-kv", () => ({ get: () => "pro", set: () => {}, remove: () => {} }));

const PHONE = "Mozilla/5.0 (Linux; Android 15; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36";
const open = (inApp: boolean) => vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(inApp ? `${PHONE} ClawBoxApp/1.0.0` : PHONE);

/** Where the box sends an owner to pay: the portal's plan, credit and subscribe pages, and the shop. */
const SHOP_LINK = /clawbox\.com\/(portal\/(dashboard|subscribe|credits|clawkeep)|buy)/;
/** The sentences that sell, by key, so each locale is held to its own words. */
const SELLS = [
  "upgradeCard.subscribeButton", "upgradeCard.startFreeTrial", "upgradeCard.trialBannerHeadline", "upgradeCard.trialBannerSubtitle",
  "paidGate.upgradeLink", "paidGate.freePlanNeedsCard", "settings.clawaiPitch.plans", "settings.clawaiPitch.body",
  "clawaiUsage.topUp", "clawaiUsage.upgrade", "clawaiUsage.upgradeHint", "settings.harnessSwapUpgradeMax", "settings.harnessSwapSubscribe",
  "settings.harnessSwapMaxSubscribe", "ai.planChange", "ai.planStartTrial", "ai.planPeriodMonth", "tierCelebration.resubscribe", "tierCelebration.freeBody",
  "desktop.trial.bannerBuy", "desktop.trial.getClawBox", "whatsNew.seePlans", "whatsNew.planTitle",
];

/** What of all that is on screen. A button of one word ("Upgrade") has to BE the control's text, or it would be found inside others. */
function forSale(): string[] {
  const text = document.body.textContent ?? "";
  const controls = [...document.querySelectorAll("a, button, [role=radio]")].map((el) => (el.textContent ?? "").trim());
  const table = translations[lang.locale as (typeof LOCALES)[number]];
  return [
    ...[...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href") ?? "").filter((href) => SHOP_LINK.test(href)),
    ...SELLS.filter((key) => (table[key].length > 14 ? text.includes(table[key]) : controls.some((said) => said.endsWith(table[key])))),
    ...(text.match(/€\s?(9|49)\b|EUR \d+/g) ?? []),
  ];
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const answers = (byPath: Record<string, unknown>) => vi.stubGlobal("fetch", vi.fn(async (url: unknown) => json(byPath[String(url).split("?")[0].replace("/setup-api/", "")] ?? {})));

const spent = { used: 5, limit: 5, percentUsed: 100, isOverLimit: true, resetAt: null, unavailable: false };
const usage = (plan: string, more: Record<string, unknown> = {}) => ({ available: true, timeZone: "UTC", usage: { shape: "weekly", plan, tierDisplayName: plan, weekly: spent, burst: null, meters: {}, credits: null, billingInterval: null, ...more } });
const swap = (subscribed: boolean) => ({
  "harness/status": { active: "openclaw", locked: true, edition: "openclaw", harnesses: [{ id: "openclaw", label: "OpenClaw", healthy: true }] },
  "harness/swap": { edition: "openclaw", active: "openclaw", locked: true, target: "hermes", swappable: true, inProgress: false, inProgressTarget: null, plan: { tier: null, planNameKey: "ai.planNameFree" }, maxPlanRequired: true, allowed: false, subscribed },
});
const freeAccount = { loading: false, loggedIn: true, tier: null, plan: "free", allowedModels: null } as const;
const whatsNew = { show: true, release: "4.6", version: "4.6.0", edition: "openclaw", cta: { paidFeatures: true, editionSwitch: "hermes" }, freeMonthCode: null } as WhatsNewState;
const clawkeep = { ck: { busy: null, onUnpair: () => {} }, status: { server: "https://clawbox.com" } } as unknown as ClawKeepPageProps;

interface Surface { ui: ReactNode; box?: Record<string, unknown>; act?: () => Promise<unknown>; /** Still said in the app: the reason, or what stays. */ stays: string }
const openSwap = async () => fireEvent.click(await screen.findByTestId("harness-swap-button"));

const SURFACES: Record<string, Surface> = {
  FreeTierUpgradeCard: { ui: <FreeTierUpgradeCard featureName="Remote Desktop" description="It opens this box from anywhere." />, stays: "It opens this box from anywhere." },
  "FreeTierUpgradeCard in Settings": { ui: <InKit value={true}><FreeTierUpgradeCard featureName="Remote Desktop" description="It opens this box from anywhere." /></InKit>, stays: "It opens this box from anywhere." },
  "PaidFeatureGate, a Free account": { ui: <PaidFeatureGate feature="coding_agent" login={freeAccount} />, stays: "paidGate.codingAgentDescription" },
  PaidPlanNotice: { ui: <PaidPlanNotice gate={{ required: true, satisfied: false, plan: "free" }} />, stays: "paidGate.requiresPlan" },
  ClawboxAiPitchCard: { ui: <ClawboxAiPitchCard onConnect={() => {}} onLocalAi={() => {}} />, stays: "settings.clawaiPitch.connect" },
  "ClawboxAiUsageCard, Free": { ui: <ClawboxAiUsageCard />, box: { "ai-models/usage": usage("free") }, act: () => screen.findByTestId("clawai-usage-weekly"), stays: "clawaiUsage.weeklyTitle" },
  "ClawboxAiUsageCard, paid by the month": {
    ui: <ClawboxAiUsageCard />, box: { "ai-models/usage": usage("pro", { billingInterval: "month", credits: { balanceCents: 1250, usedThisWeekCents: 0, canBuy: true, currency: "EUR", unavailable: false } }) },
    act: () => screen.findByTestId("clawai-usage-credits-balance"), stays: "clawaiUsage.creditsBalance",
  },
  "ClawboxAiUsageCard, refused": { ui: <ClawboxAiUsageCard />, box: { "ai-models/usage": { available: false, reason: "refused" } }, act: () => screen.findByTestId("clawai-usage-unavailable"), stays: "clawaiUsage.refused" },
  "HarnessPicker, below Max": { ui: <HarnessPicker />, box: swap(true), act: openSwap, stays: "settings.harnessSwapRefusedPlan" },
  "HarnessPicker, no account": { ui: <HarnessPicker />, box: swap(false), act: openSwap, stays: "settings.harnessSwapRefusedPlan" },
  "ClawboxAiPlanPicker": { ui: <ClawboxAiPlanPicker tier="pro" onTierChange={() => {}} />, stays: "ai.planNameMax" },
  "ClawboxAiPlanPicker in Settings": { ui: <InKit value={true}><ClawboxAiPlanPicker tier="pro" onTierChange={() => {}} /></InKit>, stays: "ai.planNameMax" },
  "TierUpgradeCelebration, the plan ended": { ui: <TierUpgradeCelebration />, box: { "ai-models/status": { clawaiConfigured: true, clawaiPlan: "free" } }, act: () => screen.findByRole("dialog"), stays: "tierCelebration.freeHeadline" },
  TrialBanner: { ui: <TrialBanner />, stays: "desktop.trial.bannerText" },
  RealClawBoxOnlyDialog: { ui: <RealClawBoxOnlyDialog feature="localAi" onClose={() => {}} />, stays: "desktop.trial.onlyRealLocalAi" },
  "RealClawBoxOnlyDialog in Settings": { ui: <InKit value={true}><RealClawBoxOnlyDialog feature="network" onClose={() => {}} /></InKit>, stays: "desktop.trial.onlyRealNetwork" },
  WhatsNewCard: { ui: <WhatsNewCard state={whatsNew} onDismiss={() => {}} />, act: async () => fireEvent.click(screen.getAllByTestId("whats-new-dot")[WHATS_NEW_HIGHLIGHTS.length - 1]), stays: "whatsNew.readMore" },
  "ClawKeep, Account": { ui: <Account {...clawkeep} />, stays: "clawkeep.setup.paired" },
};

async function draw(surface: Surface, inApp: boolean) {
  open(inApp);
  answers(surface.box ?? {});
  render(<>{surface.ui}</>);
  await surface.act?.();
}

beforeEach(() => { lang.locale = "en"; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("in a browser every surface offers what it did", () => {
  it.each(Object.entries(SURFACES))("%s", async (_name, surface) => {
    await draw(surface, false);
    expect(forSale()).not.toEqual([]);
  });
});

describe("inside the app nothing is for sale, and the reason is still said", () => {
  it.each(Object.entries(SURFACES))("%s", async (_name, surface) => {
    for (const locale of LOCALES) {
      lang.locale = locale;
      await draw(surface, true);
      expect(forSale(), locale).toEqual([]);
      const reason = (translations[locale][surface.stays] ?? surface.stays).split("{")[0];
      expect(document.body.textContent, locale).toContain(reason);
      cleanup();
    }
  });

  it("the ClawBox AI row has no Plan button, and keeps its sign-out", async () => {
    const box = { "providers/status": { harness: "openclaw", providers: [{ id: "clawai", label: "ClawBox AI", state: "connected", isDefault: true, section: "ai", enabled: true }], defaultProvider: "clawai", unrunnable: [], degraded: false } };
    const list = { ui: <AiProviderList onPlan={() => {}} />, box, act: () => screen.findByTestId("clawai-usage-toggle"), stays: "" };
    await draw(list, false);
    expect(screen.getByTestId("clawai-plan-open")).toBeInTheDocument();
    cleanup();
    await draw(list, true);
    expect(screen.queryByTestId("clawai-plan-open")).toBeNull();
    expect(screen.getByTestId("ai-provider-sign-out-clawai")).toBeInTheDocument();
  });

  it("a sign-in the portal refused for want of a payment card names neither the card nor the portal", async () => {
    const refused = "Free ClawBox AI needs a verified payment card in your ClawBox portal. Nothing is charged.";
    const gate = (
      <PaidFeatureGate feature="memory_shard" login={{ loading: false, loggedIn: false, tier: null, plan: null, allowedModels: null }} />
    );
    const box = { "ai-models/clawai/start": { user_code: "ABCD-1234", verification_url: "https://clawbox.com/portal/connect", interval: 1 }, "ai-models/clawai/poll": { status: "error", error: refused } };
    const surface = { ui: gate, box, act: async () => { fireEvent.click(screen.getByTestId("paid-gate-connect-start")); await screen.findByTestId("paid-gate-connect-error", {}, { timeout: 4000 }); }, stays: "" };
    await draw(surface, false);
    expect(screen.getByTestId("paid-gate-connect-error")).toHaveTextContent(`${refused} https://clawbox.com/portal/dashboard`);
    cleanup();
    await draw(surface, true);
    expect(screen.getByTestId("paid-gate-connect-error")).toHaveTextContent("This ClawBox AI account is not active yet, so it cannot be used on this box.");
    expect(forSale()).toEqual([]);
  });
});
