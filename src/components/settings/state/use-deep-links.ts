"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { cachedEdition, fetchHarness } from "@/lib/client-harness";
import { OPEN_CLAWAI_OFFER_EVENT } from "@/lib/ui-events";
import { toPage, type PageId } from "../map";

type Handoff = Window & {
  __clawboxPendingSettingsSection?: unknown;
  __clawboxPendingSettingsFocus?: unknown;
  __clawboxPendingClawAiOffer?: unknown;
  __clawboxPendingAiProvider?: unknown;
};
/**
 * The page a cold open was asked for, read BEFORE the first render so the
 * start page never mounts — and starts its fetches — only to be swapped out
 * a tick later. A peek, not a take: the mount effect still deletes the slot,
 * because React may run a state initializer twice.
 */
function peek(): PageId | null {
  if (typeof window === "undefined") return null;
  const w = window as Handoff;
  return toPage(w.__clawboxPendingSettingsSection, w.__clawboxPendingSettingsFocus);
}

/**
 * Every way another app, a notice or the assistant opens a page of Settings:
 * the value left on `window` for a cold open, and the events for a window that
 * is already up. Moved from SettingsApp (TASK-3907); the names they use did not change.
 */
export function useDeepLinks() {
  const [initial] = useState(peek);
  // A deep link to Monitors waits until the box has said that it has any:
  // on a box without a monitor session it is ignored.
  const [page, setPage] = useState<PageId>(initial && initial !== "monitors" ? initial : "home");
  const [monitorsAsked, setMonitorsAsked] = useState(initial === "monitors");
  /** Narrow only: the list is on screen, not a page. */
  const [atList, setAtList] = useState(!initial || initial === "monitors");
  const [offerRequest, setOfferRequest] = useState(0);
  const [requestedProvider, setRequestedProvider] = useState<string | null>(null);
  const [providerRequest, setProviderRequest] = useState(0);
  /** Which of the two was asked for last: only that one is still to be done. */
  const [lastRequest, setLastRequest] = useState<"offer" | "provider" | null>(null);
  // The last of the two requests above the cloud-provider fold acted on, so a
  // later visit does not open it again (CloudProvidersSettings).
  const [requestSeen, setRequestSeen] = useState(0);
  // A deep link asked for the Anthropic accounts, open and in view (the
  // usage-limit notices). Held until the list says it showed them, then
  // cleared, so a later visit is not the same ask again.
  const [showAccounts, setShowAccounts] = useState(false);
  const accountsShown = useCallback(() => setShowAccounts(false), []);
  // The same ask for the Scheduled job alerts.
  const [showJobAlerts, setShowJobAlerts] = useState(false);
  const jobAlertsShown = useCallback(() => setShowJobAlerts(false), []);

  // Device EDITION (openclaw | hermes | dual), seeded from the immutable cache,
  // then confirmed once.
  const [edition, setEdition] = useState<string | null>(() => cachedEdition());
  const editionRef = useRef(edition);
  useEffect(() => { editionRef.current = edition; }, [edition]);
  useEffect(() => {
    if (edition !== null) return;
    let alive = true;
    void fetchHarness().then((d) => { if (alive) setEdition(d?.edition || "openclaw"); });
    return () => { alive = false; };
  }, [edition]);

  const selectProvider = useCallback((id: string) => {
    setRequestedProvider(id);
    setProviderRequest((n) => n + 1);
    setLastRequest("provider");
  }, []);
  /** Start the ClawBox AI sign-in, where this edition has it. */
  const offerClawai = useCallback(() => {
    // Two panels answer this page, and only one of them acts on the offer
    // counter. A Hermes box draws its own ClawBox AI sign-in once the provider
    // is SELECTED; the counter there is read by an AIModelsStep that renders
    // nothing — it would start a device login with no card on screen to show the code.
    if (editionRef.current === "hermes") { selectProvider("clawai"); return; }
    setOfferRequest((n) => n + 1);
    setLastRequest("offer");
  }, [selectProvider]);

  useEffect(() => {
    const open = (next: PageId) => { setMonitorsAsked(false); setPage(next); setAtList(false); };
    const apply = (section: unknown, focus?: unknown) => {
      const next = toPage(section, focus);
      if (!next) return;
      // Monitors only once the box has said it has a monitor session; a later link to anywhere else wins over one still waiting.
      if (next === "monitors") { setMonitorsAsked(true); return; }
      open(next);
      // The one block inside a page a link may also ask for
      // (`NOTIFY_ACTION_FOCUS`, src/lib/notify-action.ts); every link replaces the last one's ask.
      setShowAccounts(next === "ai" && focus === "anthropicAccounts");
      setShowJobAlerts(next === "jobs" && focus === "jobAlerts");
    };
    const offer = () => { open("ai"); offerClawai(); };
    const provider = (id: unknown) => {
      if (typeof id !== "string" || !id.trim()) return;
      open("ai");
      selectProvider(id);
    };
    const w = window as Handoff;
    if (w.__clawboxPendingSettingsSection !== undefined) {
      apply(w.__clawboxPendingSettingsSection, w.__clawboxPendingSettingsFocus);
      delete w.__clawboxPendingSettingsSection;
    }
    delete w.__clawboxPendingSettingsFocus;
    if (w.__clawboxPendingAiProvider !== undefined) {
      provider(w.__clawboxPendingAiProvider);
      delete w.__clawboxPendingAiProvider;
    }
    if (w.__clawboxPendingClawAiOffer) {
      offer();
      delete w.__clawboxPendingClawAiOffer;
    }
    const onSection = (event: Event) => {
      const detail = (event as CustomEvent<{ section?: string; focus?: string }>).detail;
      apply(detail?.section, detail?.focus);
      // The dispatcher sets the cold-open handoff AND fires this event, not
      // knowing whether Settings is up. When it is, this path is what applies
      // it — so the handoff has to be taken here too, or it sits on `window`
      // until the NEXT cold open of Settings, which then lands on whatever
      // page some earlier deep link asked for.
      delete w.__clawboxPendingSettingsSection;
      delete w.__clawboxPendingSettingsFocus;
    };
    const onProvider = (event: Event) => provider((event as CustomEvent<{ providerId?: string }>).detail?.providerId);
    const onOffer = () => {
      offer();
      // Taken here as well as on mount, like the section's handoff above.
      delete w.__clawboxPendingClawAiOffer;
    };
    window.addEventListener("clawbox:open-settings-section", onSection);
    window.addEventListener("clawbox:select-ai-provider", onProvider);
    window.addEventListener(OPEN_CLAWAI_OFFER_EVENT, onOffer);
    return () => {
      window.removeEventListener("clawbox:open-settings-section", onSection);
      window.removeEventListener("clawbox:select-ai-provider", onProvider);
      window.removeEventListener(OPEN_CLAWAI_OFFER_EVENT, onOffer);
    };
  }, [offerClawai, selectProvider]);

  /** The owner went somewhere by hand: what a link still waited for is dropped. */
  const forget = useCallback(() => {
    setMonitorsAsked(false);
    setShowAccounts(false);
    setShowJobAlerts(false);
  }, []);
  return {
    page, setPage, atList, setAtList, monitorsAsked, setMonitorsAsked, forget, edition,
    offerRequest, requestedProvider, providerRequest, lastRequest, requestSeen, setRequestSeen, offerClawai, selectProvider, showAccounts, accountsShown, showJobAlerts, jobAlertsShown,
  };
}
export type DeepLinks = ReturnType<typeof useDeepLinks>;
