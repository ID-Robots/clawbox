"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import ClawBoxLoginModal, { type ClawBoxLoginFeature } from "./ClawBoxLoginModal";
import { useClusterAvailable } from "./ClusterPanel";
import { useRealClawBoxOnly } from "./RealClawBoxOnlyDialog";
import { Button, Frame, Icon, useNarrow, type NavItem, InKit } from "./kit";
import { CHANNEL_IDS, FINDINGS, NAV, PAGE_ICON, PAGE_IDS, PAGE_NAME, isChannel, navOf, search, type Finding, type PageId } from "./settings/map";
import SettingsPage from "./settings/SettingsPage";
import { useDeepLinks } from "./settings/state/use-deep-links";
import { useSettingsState } from "./settings/state";
import { useVersions } from "./settings/state/use-versions";
import "./settings/settings.css";
import { useT } from "@/lib/i18n";
import { useTr } from "@/lib/i18n-floor";
import { useMobileBack, usePhoneLayout } from "@/lib/mobile-back";
import { isOrgMember, ORG_USER_SETTINGS_SECTIONS } from "@/lib/org-mode";
import { useLinkedBoxesFlag } from "@/lib/use-box-switcher";
import { useSettledSessionUser } from "@/lib/use-session-user";

/* ── What the desktop hands over ── */

export interface UISettings {
  wallpaperId: string;
  wpFit: "fill" | "fit" | "center";
  wpBgColor: string;
  wpOpacity: number;
  mascotHidden: boolean;
  /** Readonly: the shared built-in list is frozen per edition and never mutated here. */
  wallpapers: readonly { id: string; name: string; image?: string }[];
  customWallpapers: string[];
  onWallpaperChange: (id: string) => void;
  onWpFitChange: (fit: "fill" | "fit" | "center") => void;
  onWpBgColorChange: (color: string) => void;
  onWpOpacityChange: (opacity: number) => void;
  onMascotToggle: (hidden: boolean) => void;
  /**
   * The live wallpaper (src/components/LiveWallpaper.tsx): the chosen app's id
   * ("" is off) and the installed webapps it can be. Only the desktop draws
   * one, so only the desktop passes these; without them there is no control.
   */
  liveWallpaperId?: string;
  liveWallpaperApps?: readonly { id: string; name: string }[];
  onLiveWallpaperChange?: (appId: string) => void;
  /**
   * The desktop's screensaver (TASK-3677). Only the desktop, where it runs,
   * hands this over; without it the block is not drawn.
   */
  screensaver?: {
    /** The installed app it shows; null is Off. */
    appId: string | null;
    minutes: number;
    /** The installed apps that have a page (`webappUrl`). */
    apps: readonly { id: string; name: string }[];
    onAppChange: (appId: string | null) => void;
    onMinutesChange: (minutes: number) => void;
  };
  onWallpaperUpload: () => void;
  onCustomWallpaperDelete: (idx: number) => void;
}

interface SettingsAppProps {
  ui: UISettings;
  /**
   * Is Settings the whole PAGE (the standalone `/app/settings` route), or one
   * window on the desktop?
   *
   * It decides which landmark the panel region may claim. The desktop mounts
   * every open window in ONE document and six of its apps draw an `h1` of their
   * own (ClawKeep, the App Store, Coding Agent, Memory Shard, the Hermes skills
   * store, System Update), so a window may claim neither the document's title
   * nor its `main`: "skip to main content" read from ClawKeep would otherwise
   * land inside the Settings window behind it. As a window the panel is a
   * REGION named after the page; as a page it is the `main` under the app's
   * `h1`. Either way the page's own title is an `h2` and its blocks are `h3`s.
   */
  asPage?: boolean;
}

/**
 * Settings: the list of pages, the search, and who may see which. What a page
 * draws is in settings/pages, what it knows in settings/state, and where
 * everything is in settings/map.ts.
 */
export default function SettingsApp({ ui, asPage = false }: SettingsAppProps) {
  const { t } = useT();
  const tr = useTr();
  const frame = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(frame);
  const links = useDeepLinks();
  const { page: asked, setPage, atList, setAtList, monitorsAsked, setMonitorsAsked } = links;

  // ── Who is looking ──
  // A lookup that failed (null) is asked again each time a page of the box itself opens.
  const sessionUser = useSettledSessionUser(asked === "system" || asked === "people");
  // A trial box (TASK-3232): WiFi and the hotspot open "Available only on the
  // real ClawBox" instead of acting; every other box acts as before.
  const realOnly = useRealClawBoxOnly();
  // Which pages this person is drawn. Until /users/me answers, the owner's
  // set (as the desktop draws). A user never gets System Update nor People —
  // both are the owner's on every box — and on an organisation box
  // (src/lib/org-mode.ts) gets only their own: Appearance and their password.
  // The routes behind every other page answer them 403 whatever is drawn.
  const owner = sessionUser?.isOwner === true;
  const nonOwner = sessionUser != null && sessionUser.isOwner === false;
  const orgMember = isOrgMember(sessionUser);
  // The box's own reads beyond a member's pages (its network, its figures,
  // its jobs) are the owner's on an organisation box (src/lib/org-mode.ts).
  // They wait for /users/me, so nobody is asked before it is known who is looking.
  const reads = sessionUser !== undefined && !orgMember;
  // Linked ClawBoxes is an experiment: its page is drawn only once the owner
  // has switched it on (Updates → Advanced options).
  const linkedBoxesOn = useLinkedBoxesFlag(!nonOwner && !orgMember);
  // The Cluster page is the OWNER's alone and only on a box with a cluster to
  // show (a Workstation with its other Sparks configured): nobody but a settled
  // owner asks the cluster route. The route refuses the others whatever is drawn.
  const [rest, setRest] = useState(false);
  const later = rest || !(asked === "home" || (narrow && atList));
  const [clusterAvailable, clusterGone, clusterKnown] = useClusterAvailable(reads && owner && later);

  // Does this box have a monitor session to arrange (monitor mode)? Asked once;
  // every box without one answers `available: false` and has no such page. A
  // deep link to it waits for the answer, and an answer that never comes is a no.
  const [monitorsAvailable, setMonitorsAvailable] = useState<boolean | null>(null);
  const askMonitors = reads && (later || monitorsAsked);
  useEffect(() => {
    if (!askMonitors) return;
    let alive = true;
    fetch("/setup-api/monitors", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { available?: boolean } | null) => { if (alive) setMonitorsAvailable(body?.available === true); })
      .catch(() => { if (alive) setMonitorsAvailable(false); });
    return () => { alive = false; };
  }, [askMonitors]);
  useEffect(() => {
    if (!monitorsAsked || monitorsAvailable === null) return;
    setMonitorsAsked(false);
    if (monitorsAvailable) { setPage("monitors"); setAtList(false); }
  }, [monitorsAsked, monitorsAvailable, setMonitorsAsked, setPage, setAtList]);

  const shown = useCallback((id: PageId): boolean => {
    if (orgMember) return id === "password" || ORG_USER_SETTINGS_SECTIONS.includes(id);
    if (id === "monitors") return monitorsAvailable === true;
    if (id === "cluster") return clusterAvailable;
    if (id === "linkedBoxes") return !nonOwner && linkedBoxesOn === true;
    // Who can sign in is asked for only once it is known that the owner is looking (no answer counts as the owner, as on the desktop).
    return !(nonOwner && (id === "home" || id === "update" || id === "people"));
  }, [nonOwner, orgMember, monitorsAvailable, clusterAvailable, linkedBoxesOn]);
  const start: PageId = nonOwner ? "appearance" : "home";
  // A deep link to Linked ClawBoxes waits for the switch's answer (`null`), one
  // to the Sparks for theirs: only an answered "no" sends it to the start page.
  const page: PageId = shown(asked) ? asked : start;
  useEffect(() => {
    if (sessionUser === undefined || shown(asked) || (asked === "linkedBoxes" && linkedBoxesOn === null) || (asked === "cluster" && owner && !clusterKnown)) return;
    setPage(start);
  }, [sessionUser, asked, shown, linkedBoxesOn, owner, clusterKnown, start, setPage]);

  // The phone's list says what Home says, so while it is up Home is what is asked for.
  const onScreen: PageId = narrow && atList ? "home" : page;
  const state = useSettingsState({ t, tr, reads, page: onScreen, list: narrow && atList, later, gate: realOnly.gate });
  // Home first says how the box is; what else Settings wants to know waits for that, at the most four seconds.
  const told = (narrow && atList) || state.figures.stats !== null || state.figures.statsFailed;
  useEffect(() => {
    if (rest || !reads) return;
    const timer = setTimeout(() => setRest(true), later ? 0 : told ? 200 : 4_000);
    return () => clearTimeout(timer);
  }, [rest, reads, later, told]);
  const versions = useVersions(sessionUser === undefined ? null : !nonOwner);

  // Remote Control needs a ClawBox account, so the tunnel can be claimed.
  const [login, setLogin] = useState<{ open: boolean; feature: ClawBoxLoginFeature }>({ open: false, feature: "remote" });

  // The box says it has no cluster after all: the page and its row go. A keyboard
  // that stood on either would be left on nothing, so it moves to Health's row.
  const leaveCluster = () => {
    const on = document.activeElement;
    const stood = !!on?.closest('[data-testid="settings-nav-cluster"], [data-testid="cluster-panel"]');
    clusterGone();
    setPage("system");
    if (stood) requestAnimationFrame(() => frame.current?.querySelector<HTMLElement>('[data-testid="settings-nav-system"]')?.focus());
  };

  // ── Going somewhere ──
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState(0);
  const [block, setBlock] = useState<{ at: string; turn: number } | null>(null);
  const { forget } = links;
  const go = useCallback((next: PageId, at?: string) => {
    // The owner went somewhere: whatever a link still waited for is not theirs any more.
    forget();
    setPage(next);
    setAtList(false);
    setBlock(at ? { at, turn: Date.now() } : null);
    setQuery("");
  }, [forget, setPage, setAtList]);
  // On a phone a page is a level below the list: Back returns to the list
  // rather than closing Settings (lib/mobile-back).
  // On a desktop Back is the window in front's, however small this one is.
  useMobileBack(usePhoneLayout() && narrow && !atList, () => setAtList(true));

  // ── The search ──
  const entries = useMemo(() => FINDINGS
    .filter((one) => shown(one.page) && (!one.owner || !nonOwner) && !(one.notOn && one.notOn === links.edition))
    .map((finding) => ({ finding, label: t(finding.label), text: `${t(finding.find)} ${t(PAGE_NAME[finding.page])}` })), [t, shown, nonOwner, links.edition]);
  const found = query.trim() ? search(query, entries) : null;
  const open = (one: Finding) => go(one.page, one.at);
  // What was looked for is brought into view and shines once.
  useEffect(() => {
    if (!block) return;
    let tries = 0;
    const timer = setInterval(() => {
      const target = document.getElementById(block.at);
      if (!target && ++tries < 20) return;
      clearInterval(timer);
      if (!target) return;
      target.scrollIntoView?.({ block: "center" });
      target.classList.add("k-flash");
      setTimeout(() => target.classList.remove("k-flash"), 1700);
    }, 60);
    return () => clearInterval(timer);
  }, [block]);

  const listId = useId();
  // The keyboard stays in the field, so the browser does not bring the lit result into view.
  const lit = found?.[picked] ? `${listId}-${found[picked].id}` : undefined;
  useEffect(() => { if (lit) document.getElementById(lit)?.scrollIntoView?.({ block: "nearest" }); }, [lit]);
  const searchBox = (
    <div className="k-search">
      <div className="k-box">
        <Icon name="search" />
        <input
          type="search" value={query} placeholder={t("set.search")} aria-label={t("set.search")} autoComplete="off" spellCheck={false}
          role="combobox" aria-expanded={!!found} aria-controls={listId} aria-activedescendant={lit}
          data-testid="settings-search"
          onChange={(e) => { setQuery(e.target.value); setPicked(0); }}
          onKeyDown={(e) => {
            // The keys of a word still being composed (Japanese, Chinese) are the input method's.
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape" && query) { e.preventDefault(); e.stopPropagation(); setQuery(""); }
            if (!found?.length) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setPicked((at) => (at + (e.key === "ArrowDown" ? 1 : found.length - 1)) % found.length); }
            if (e.key === "Enter") { e.preventDefault(); open(found[Math.min(picked, found.length - 1)]); }
          }}
        />
        {query && <Button kind="quiet" small only icon="close" aria-label={t("set.search.clear")} onClick={() => setQuery("")} />}
      </div>
    </div>
  );
  const foundList = found && (
    <div className="k-found" id={listId} role="listbox" aria-label={t("set.search.results")}>
      {found.map((one, i) => (
        <button key={one.id} type="button" role="option" id={`${listId}-${one.id}`} aria-selected={i === picked} tabIndex={-1} onClick={() => open(one)} data-testid={`settings-found-${one.id}`}>
          <b>{t(one.label)}</b><span className="k-small">{t(PAGE_NAME[one.page])}</span>
        </button>
      ))}
      {found.length === 0 && <p role="status" style={{ padding: "8px 10px" }}>{t("set.search.none", { q: query.trim() })}<span className="k-help">{t("set.search.noneHint")}</span></p>}
    </div>
  );

  // ── The list ──
  /** What a row says of its page: drawn in the phone's list, read out everywhere. Silence while anything is still being asked. */
  const note = (id: PageId): string | null => {
    switch (id) {
      case "ai": {
        const ai = state.ai.aiProvider;
        if (!ai) return null;
        if (!ai.connected) return t("settings.notConfigured");
        // A refused ClawBox AI sign-in, where it is the one that drives the chat: every turn is about to fail (TASK-419).
        if (ai.provider === "clawai" && ai.clawaiTokenRejected) return t("settings.providers.needsReauth");
        return ai.providerLabel || (ai.model?.split("/").pop() ?? null);
      }
      case "channels": {
        const all = CHANNEL_IDS.map((one) => state.channelState(one));
        const connected = all.filter((one) => one === "connected" || one === "silent").length;
        // A count is only true once every one has answered; what could not be read is never called "not set up".
        if (all.includes("unknown") || (connected === 0 && all.includes("unreachable"))) return null;
        return connected > 0 ? t("settings.channelsConnectedCount", { n: connected }) : t("settings.notConfigured");
      }
      case "wifi": return state.network.connectedSSID ?? (state.network.ethernet.connected ? t("wifi.ethernet") : state.network.networkKnown ? t("settings.notConnected") : null);
      case "system": return state.network.localUrl || null;
      case "update": return versions.ready ? `${versions.current ?? ""} → ${versions.ready}` : versions.upToDate ? t("settings.upToDate") : null;
      case "about": return versions.current;
      default: return null;
    }
  };
  const item = (id: PageId): NavItem => ({
    id, icon: PAGE_ICON[id], label: t(PAGE_NAME[id]),
    note: note(id),
    ...(id === "update" && versions.ready ? { tone: "warn" as const } : {}),
  });
  const groups = NAV
    .map((group) => ({ id: group.id, label: group.label && t(group.label), folded: group.folded, items: group.pages.filter(shown).map(item) }))
    .filter((group) => group.items.length > 0);

  const titleId = useId();
  return (
    // What Settings shares with the desktop and the first set-up is drawn in the kit here.
    <InKit value={true}>
      <Frame
        frameRef={frame} label={t("set.title")} groups={groups} current={navOf(page)} asPage={asPage} titleId={titleId} pageKey={page} tabsKey={navOf(page) === "ai" ? "ai" : undefined} testId="settings"
        onPick={(id) => { const next = PAGE_IDS.find((one) => one === id); if (next) go(next); }}
        search={searchBox} found={foundList || undefined} narrow={narrow} showList={atList} onBack={() => (isChannel(page) ? go("channels") : setAtList(true))} backLabel={isChannel(page) ? t("set.channels") : t("set.back")}
      >
        {asPage && <h1 className="k-sr">{t("set.title")}</h1>}
        <SettingsPage
          page={page} titleId={titleId} ui={ui} state={state} go={go} versions={versions} links={links} sessionUser={sessionUser} block={block?.at ?? null} turn={block?.turn ?? 0}
          onClusterGone={leaveCluster} onSignIn={() => setLogin({ open: true, feature: "remote" })} canGo={shown} narrow={narrow}
        />
      </Frame>
      <ClawBoxLoginModal open={login.open} feature={login.feature} onClose={() => setLogin((was) => ({ ...was, open: false }))} />
      {realOnly.dialog}
    </InKit>
  );
}
