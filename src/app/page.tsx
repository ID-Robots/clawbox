"use client";

import { memo, useState, useEffect, useCallback, useId, useLayoutEffect, useMemo, useRef } from "react";
import { flushSync } from "react-dom";
import dynamic from "next/dynamic";
import * as kv from "@/lib/client-kv";
import { useModalDialog } from "@/hooks/useModalDialog";
import { useClawkeepShieldStatus } from "@/hooks/useClawkeepShieldStatus";
import { attachWebappKvBridge } from "@/lib/webapp-kv-bridge";
import { attachWebappAiBridge } from "@/lib/webapp-ai-bridge";
import TierUpgradeCelebration from "@/components/TierUpgradeCelebration";
import WhatsNewCard from "@/components/WhatsNewCard";
import { UPDATES_APP_ID, UPDATES_SECTION, updatesIntoSettings } from "@/lib/updates-in-settings";
import { OPEN_APP_EVENT, FIX_ERROR_EVENT, CHAT_MESSAGE_EVENT, OPEN_CHAT_EVENT, CHAT_ATTACH_EVENT, CALL_REQUEST_EVENT, notifyCodingRunStarted, handoffCodingRun, type OpenAppDetail, type ChatMessageDetail, notifyCodingTeamChanged, handoffCodingTeam, openNewAppCard, dispatchOpenApp, dispatchOpenChat, handoffSettingsSection, handoffCodingDecision, notifyCodingDecisionChanged } from "@/lib/ui-events";
import { OPEN_AGENT_ROLE_CHAT_EVENT } from "@/lib/agent-roles";
import { readWorkName } from "@/lib/task-title";
import { CodingDecisionNotice, DECISIONS_ROUTE, readDecisionNotice, type DecisionNoticeView } from "@/components/CodingDecisionInbox";
// Not split off: the desktop reads its count for the icon's badge from the
// same module, which draws with the decision inbox the desktop already loads.
import ApprovalsApp, { ApprovalsBadge, useApprovalsCount } from "@/components/ApprovalsApp";
import { OPEN_SYSTEM_SETTINGS, toastDetailForNotice } from "@/lib/notify-action";
import { boxNowMs, noteBoxClock } from "@/lib/box-clock";
import { MASCOT_ANSWER, MASCOT_MOVE_EVENT, MASCOT_MOVE_FRESH_MS, type MascotMove, type MascotMoveDetail } from "@/lib/mascot-move";
import { useAutoHide } from "@/lib/use-auto-hide";
import { useDesktopFileDrag } from "@/lib/use-desktop-file-drag";
import { useWhatsNew } from "@/lib/use-whats-new";
import { DESKTOP_GAP, DESKTOP_LAYERS, dockedChatWidth, shelfHeight, type SnapZone, edgeGap } from "@/lib/window-snap";
import { desktopLayoutKey, restoreDesktopWindows, snapshotDesktop, type SavedRect, type SavedTerminalTabs } from "@/lib/desktop-state";
import { commandRunnable } from "@/lib/chat-markdown";
import { createDesktopStateSaver, loadDesktopState, type DesktopStateSaver } from "@/lib/desktop-state-client";
import { endTerminalSession } from "@/lib/terminal-sessions";
import { purgeLegacyChatCaches } from "@/lib/chat-history-cache";
import type { ReplySuggestionSource } from "@/lib/chat-reply-suggestions";
import { useBoxReplySuggestions } from "@/lib/box-reply-suggestions";
import ChromeShelf from "@/components/ChromeShelf";
import ChromeLauncher from "@/components/ChromeLauncher";
import ChromeWindow, { type WindowAsk, type WindowMode, type WindowRect } from "@/components/ChromeWindow";
import SystemTray from "@/components/SystemTray";
import type { UISettings } from "@/components/SettingsApp";
import ScreenshotOverlay from "@/components/ScreenshotOverlay";
import { useClawboxLogin } from "@/lib/use-clawbox-login";
import TimezoneAdopter from "@/components/TimezoneAdopter";
import type { StoreApp } from "@/components/AppStore";
import WebappFrame from "@/components/WebappFrame";
import ChatPopup, { type ChatControl, type RoleTabInstall } from "@/components/ChatPopup";
import { runDesktopCommand, type DeskControls } from "@/lib/desktop-hands";
import { useDesktopLine } from "@/hooks/useDesktopLine";
import { DockedChatInsets, onPopoutPress } from "@/components/PopoutWindow";
import { noticeLayerZIndex, PHONE_WINDOW_LAYER } from "@/lib/notice-layer";

/** How long a coding run's finish card stays on the desktop before it hides itself. */
import ToastHost from "@/components/ToastHost";
import BackgroundTaskCards, { useBackgroundTasks } from "@/components/BackgroundTaskCards";
import PowerApprovalPrompt, { POWER_APPROVAL_EVENT } from "@/components/PowerApprovalPrompt";
import InstalledAppIcon from "@/components/InstalledAppIcon";
import { ChangeIconDialog, ChangeIconMenuItems } from "@/components/ChangeIcon";
import { loadCustomIcons, useCustomIcon, useLoadCustomIcons } from "@/lib/custom-icon-client";
import GoogleChromeIcon from "@/components/GoogleChromeIcon";
import PrimeRadiantIcon from "@/components/PrimeRadiantIcon";
import { I18nProvider, useT } from "@/lib/i18n";
import { cleanVersion, updateNoticeComponents } from "@/lib/version-utils";
import { resolveHarnessProbe } from "@/lib/harness-probe";
import { samePairingToken } from "@/lib/telegram-pairing-token";
import { webappRegistrationFlags, webappWindowLaunch, type InstalledMeta } from "@/lib/store-categories";
import { SKILL_CHANGE_EVENT, announceSkillChange, installedAppRemovedDetail } from "@/lib/skill-change-message";
import { APP_GLYPHS, apps, type AppDef } from "@/lib/desktop-apps";
import { hiddenAppIdsForHarness, isInstalledAppVisible } from "@/lib/desktop-app-editions";
import DeskGlyph, { DeskKeys, useDeskMenu } from "@/components/DeskGlyph";
import MascotStage from "@/components/MascotStage";
import { newLook } from "@/lib/look";
import { fetchSessionUser, mayUseOwnerApis, useMayUseOwnerApis, useSettledSessionUser } from "@/lib/use-session-user";
import { useFollowSessionSwitch } from "@/lib/session-switch";
import { KIOSK_PAGES_APP_ID, kioskPageTabs, openInKiosk, useKioskTabs } from "@/lib/kiosk-tabs-client";
import { useKioskBarInset } from "@/lib/kiosk-bar-inset";
import { useTrialBannerInset } from "@/lib/trial-banner";
import { mainInsets, mainScreen } from "@/lib/desktop-screens";
import { useDeskScreens } from "@/lib/use-desk-screens";
import { DESKTOP_CHROME_APP_ID, onBoxScreen, openDesktopChrome, useDesktopChrome } from "@/lib/desktop-chrome-client";
import { useMonitorLayoutSync } from "@/lib/use-monitor-layout";
import MonitorIdentifyOverlay from "@/components/MonitorIdentifyOverlay";
import { INSTALLED_VAULT_APP_ID, OWNER_ONLY_NOTICE, ownerOnlyAppIds } from "@/lib/non-owner-scope";
import { desktopNoticePolicy, isOrgMember, orgHiddenAppIds } from "@/lib/org-mode";
import { customWallpaperId, customWallpaperIndex, wallpaperIdAfterDelete } from "@/lib/custom-wallpapers";
import { isShowableCustomWallpaper, readWallpaperFile, useUndecodableImage } from "@/lib/wallpaper-image";
import LiveWallpaper, { coveredByMaximized } from "@/components/LiveWallpaper";
import { liveWallpaperUrl } from "@/lib/live-wallpapers";
import {
  brandingHarness,
  brandWallpaperId,
  builtinWallpapers,
  defaultWallpaperId,
  paintedWallpaperOpacity,
  renderedWallpaperId as resolveRenderedWallpaperId,
} from "@/lib/builtin-wallpapers";
import { TOAST_EVENT } from "@/components/ToastHost";
import { claimTrialPasswordPrompt, trialDesktopFirstRender } from "@/lib/trial-client";
import { UPDATE_LOCK_HEADER, UPDATING_PAGE } from "@/lib/update-constants";
import { chooseDeviceLayout, keptDesktopDockWidth, readChatFirstEnvironment, rememberPhoneChatClosed, shouldOpenChatFirst, tabletChatPanelWidth, type DeviceLayout } from "@/lib/mobile-chat-first";
import { CHAT_MOBILE_BACK, MobileBackSuspended, runMobileBack, useMobileBackDepth } from "@/lib/mobile-back";
import PhoneGestureLayer, { useConsumedTouchMoves } from "@/components/PhoneGestureLayer";
import PhoneFolderView, { PhoneFolderTile, type PhoneFolderApp } from "@/components/PhoneFolder";
import PhoneRecents, { phoneWindowRef } from "@/components/PhoneRecents";
import { PHONE_HANDLE_PX, panelSwipeOpens, type Sample } from "@/lib/phone-gestures";
import { isBoxOwnScreen, setVisibleInterval } from "@/lib/visible-interval";
import { pairingPollCadence } from "@/lib/pairing-poll-cadence";
import { confirmSessionStillValid } from "@/lib/session-expiry";
import { useSessionExpiryGuard } from "@/hooks/useSessionExpiryGuard";
import { samePairingRequests, sameSelection, type PairingRequestCard } from "@/lib/desktop-shell-equality";
import { mergeDesktopApps, knownSetChanged } from "@/lib/desktop-app-merge";
import { PublicLinkBadge, PublicLinkDialog, PublicLinkMenuItems, usePublicAppLinks } from "@/components/PublicAppLink";
import BoxSwitcherIndicator from "@/components/BoxSwitcherIndicator";
import TrialBanner from "@/components/TrialBanner";
import { useBoxSwitcher, useLinkedBoxesFlag } from "@/lib/use-box-switcher";
import {
  keepWithheldIcons,
  layoutIcons,
  layoutsEqual,
  moveIcon,
  slotIndex,
  slotAt,
  storageGeometry,
  type IconLayout,
  type LayoutGeometry,
} from "@/lib/desktop-icon-layout";
import {
  PHONE_LIFT_MS,
  PHONE_LIFT_SCALE,
  PHONE_LIFT_SLOP_PX,
  forgetPhoneCells,
  isPhoneFolderId,
  phoneCellAt,
  phoneGridRows,
  phoneTileCell,
  readPhoneCells,
  writePhoneCells,
  type PhoneIconCells,
} from "@/lib/phone-icon-grid";
import {
  dropFolderedCells,
  dropOnPhoneHome,
  joinPhoneFolder,
  leavePhoneFolder,
  onPhoneCellMiddle,
  phoneCellsOf,
  phoneDropAt,
  phoneFolderOf,
  placePhoneHome,
  pruneFolders,
  renameFolder,
  type PhoneDrop,
  type PhoneHome,
} from "@/lib/phone-folders";
import {
  PAGE_EDGE_HOLD_MS,
  PAGE_SWIPE_SLOP_PX,
  PHONE_DOCK_APP_IDS,
  PHONE_DOCK_PX,
  PHONE_PAGE_DOTS_PX,
  easeOutCubic,
  edgeTurn,
  isPhonePortrait,
  landscapeCellsToStore,
  phonePageCellBox,
  phonePageCount,
  phonePageOf,
  phonePageRows,
  phonePagedCellAt,
  rebasePhoneCells,
  rubberBand,
  snapDuration,
  snapPhonePage,
  swipeSpeed,
  type PageSample,
} from "@/lib/phone-home-pages";


const WakeWord = dynamic(() => import("@/components/WakeWord"), { ssr: false });
const Mascot = dynamic(() => import("@/components/Mascot"), { ssr: false });

/**
 * What a window shows while its app's code is on the way (a few hundred ms
 * the first time on a Jetson, nothing after). Deliberately plain: the window
 * chrome is already there, and the app replaces this the moment it lands.
 */
function WindowLoading() {
  return (
    <div className="h-full flex items-center justify-center text-white/40" aria-busy="true">
      <DeskGlyph><span className="material-symbols-rounded animate-spin" style={{ fontSize: 28 }}>progress_activity</span></DeskGlyph>
    </div>
  );
}

// The apps a window can hold are loaded when a window first opens them, not
// with the desktop (2026-10-27): statically imported, Settings, Files,
// ClawKeep, the Coding Agent and the rest put ~1 MB of JavaScript in front of
// the shelf on every load, for windows most loads never open. The shelf, the
// launcher, the mascot, the chat popup and the notices stay eager — they ARE
// the desktop. `ssr: false` as for the mascot: the page is a client component
// and these read the window and the box on mount. The options are spelled out
// on every line because next/dynamic takes only an object LITERAL there.
const SettingsApp = dynamic(() => import("@/components/SettingsApp"), { ssr: false, loading: WindowLoading });
const AppStore = dynamic(() => import("@/components/AppStore"), { ssr: false, loading: WindowLoading });
const HermesSkillsStore = dynamic(() => import("@/components/HermesSkillsStore"), { ssr: false, loading: WindowLoading });
const FilesApp = dynamic(() => import("@/components/FilesApp"), { ssr: false, loading: WindowLoading });
const ClawKeepApp = dynamic(() => import("@/components/ClawKeepApp"), { ssr: false, loading: WindowLoading });
const MemoryShardApp = dynamic(() => import("@/components/MemoryShardApp"), { ssr: false, loading: WindowLoading });
const PrimeRadiantApp = dynamic(() => import("@/components/PrimeRadiantApp"), { ssr: false, loading: WindowLoading });
const ScreenshotApp = dynamic(() => import("@/components/ScreenshotApp"), { ssr: false, loading: WindowLoading });
const ClawdleApp = dynamic(() => import("@/components/ClawdleApp"), { ssr: false, loading: WindowLoading });
const LiveActivityApp = dynamic(() => import("@/components/LiveActivityApp"), { ssr: false, loading: WindowLoading });
const VaultApp = dynamic(() => import("@/components/VaultApp"), { ssr: false, loading: WindowLoading });
const TerminalTabs = dynamic(() => import("@/components/TerminalTabs"), { ssr: false, loading: WindowLoading });
const CodingAgentApp = dynamic(() => import("@/components/CodingAgentApp"), { ssr: false, loading: WindowLoading });
const InstalledAppSettings = dynamic(() => import("@/components/InstalledAppSettings"), { ssr: false, loading: WindowLoading });
const BrowserApp = dynamic(() => import("@/components/BrowserApp"), { ssr: false, loading: WindowLoading });
const VNCApp = dynamic(() => import("@/components/VNCApp"), { ssr: false, loading: WindowLoading });
const SetupWizard = dynamic(() => import("@/components/SetupWizard"), { ssr: false, loading: WindowLoading });

// Every built-in id. This is the VALIDITY filter for a saved desktop list —
// an id naming no built-in reserves an empty grid slot — and it is deliberately
// wider than the default set below, so an icon the owner added from the
// launcher survives a reload.
const BUILT_IN_APP_IDS = apps.map(a => a.id);

// Built-ins that ship OFF the desktop. They stay in the launcher, and "Add to
// desktop" puts them back permanently; a fresh box just doesn't spend a grid
// slot on them out of the box.
//
// Remote Desktop (`vnc`) shows the box's own X session, which is a diagnostic
// tool on a headless appliance, and it was the least-opened icon on the default
// grid. System Update (`system_update`) is a page the owner visits twice a year
// and reaches from Settings → System Update, from the About tile and from the
// desktop's own "new version" notice, so it does not need to hold a grid slot
// of its own either.
const OFF_DESKTOP_BY_DEFAULT = new Set(["vnc", "system_update"]);

const DEFAULT_DESKTOP_APPS = BUILT_IN_APP_IDS.filter(id => !OFF_DESKTOP_BY_DEFAULT.has(id));

// Built-ins that moved OFF the desktop after boxes had already saved a
// `desktop_apps` list containing them.
//
// `OFF_DESKTOP_BY_DEFAULT` only shapes the DEFAULT grid, and the loader below
// restores a saved list verbatim — deliberately, so an owner's own additions
// survive. The consequence is that moving an app off the desktop reached fresh
// boxes only: every box that had ever saved a list kept the icon for good, with
// no way to the new layout short of a factory reset.
//
// Shed ONCE per version, because "the owner never asked for this icon" and "the
// owner put this icon back" are different states and only a persisted mark can
// tell them apart — after the shed, Add to desktop is permanent again.
//
// Keyed BY VERSION rather than as one flat set, and that is what makes a bump
// safe: only entries ABOVE the box's stored version are applied, so adding a
// third id later cannot take back an icon this version already shed and the
// owner has since restored. A flat set would re-shed the lot on every bump,
// which is the very case the version exists to prevent.
//
// Deliberately NOT `OFF_DESKTOP_BY_DEFAULT`, which happens to hold the same two
// ids today: that one is the live default set and will change, this is frozen
// history. Both ids stay in the App Launcher — this is about the default grid,
// not about removing the app. System Update moved into Settings → System Update
// (still reached from About and the new-version notice) and Remote Desktop is a
// diagnostic on a headless appliance: the owner's call, 2026-09-09, on a box
// where both icons had survived the upgrade to v4.0.0.
const DESKTOP_APPS_SHED_BY_VERSION: Record<number, readonly string[]> = {
  1: ["system_update", "vnc"],
  // Nothing shed: the version that offers Google Chrome again (below).
  2: [],
};

// Built-ins offered AGAIN, once, at a shed version: a box that counted them as
// offered while it could not show them gets them on its grid after all
// (`reoffer` in src/lib/desktop-app-merge.ts). Google Chrome (TASK-2896) was
// hidden on every desktop but the ClawBox Desktop session's own screen, and a
// list saved before 4.3 counted it as offered on its first 4.3 load, so on
// those boxes it never reached the grid. Removed after this, it stays removed.
const DESKTOP_APPS_REOFFER_BY_VERSION: Record<number, readonly string[]> = {
  2: ["chrome"],
};

/** The newest shed a box can have applied — the highest key above. */
const DESKTOP_APPS_SHED_VERSION = Math.max(
  ...Object.keys(DESKTOP_APPS_SHED_BY_VERSION).map(Number),
);

/** The ids a box stored at `from` has not been shed yet. */
function desktopAppsToShed(from: number): Set<string> {
  return new Set(
    Object.entries(DESKTOP_APPS_SHED_BY_VERSION)
      .filter(([version]) => Number(version) > from)
      .flatMap(([, ids]) => ids),
  );
}

// How old an owner-notice may be and still be acted on — `PENDING_ACTION_TTL_MS`
// in src/lib/pending-actions.ts, which is the WRITER's pruning window. Copied
// rather than imported: that module reaches for node:crypto and the KV file, and
// this one is the desktop bundle. A desktop that was not open within the minute
// has nothing to act on, and the ring is only pruned when something is pushed,
// so the reader has to apply the same rule or a stale entry replays for ever.
const PENDING_ACTION_MAX_AGE_MS = 60_000;

// How often the owner-notice ring is read while the page is on screen.
const RING_POLL_MS = 2_000;
// How often the owner-notice ring is still read while the page is HIDDEN (a
// phone or a laptop tab in the background). Not paused like the other polls:
// the ring delivers EVENTS — `register_webapp` is the only way a new web app's
// icon reaches a desktop that is already open — and an entry older than
// PENDING_ACTION_MAX_AGE_MS is dropped, so a desktop that stopped reading for
// longer would miss it for good. A third of that lifetime keeps every entry
// readable at least twice; the page reads at once when it is shown again.
const RING_HIDDEN_POLL_MS = 20_000;

/**
 * The ring's cadence while the page is hidden — RING_POLL_MS on the box's own
 * screen, RING_HIDDEN_POLL_MS everywhere else. On the box's screen a hidden
 * desktop is still the page that acts on what the owner sees: in the kiosk it
 * is hidden whenever the owner is on another of the kiosk's tabs, and its
 * entries open pages there (an `open_app` for an external app, a
 * `launch: "window"` web app — each a new kiosk tab) or take the screen to
 * /updating. Slowed to 20 s they arrived up to 20 s after the agent said "I've
 * opened it". The 2 s holds past five hidden minutes there too: both of the
 * box's launchers (install-kiosk-tabs.sh, clawbox-desktop-browser) switch off
 * Chrome's IntensiveWakeUpThrottling, which would otherwise wake this poll
 * once a MINUTE — about as rarely as a ring entry lives — leaving only the
 * ordinary one-wake-up-a-second throttling, which a 2 s beat never feels. A
 * kiosk whose launcher predates that flag still throttles until
 * install-kiosk-tabs.sh is run again. Asked at every tick (`isBoxOwnScreen()`
 * is not cached) because both of its answers arrive after this page has
 * mounted: the kiosk bar announces itself, and the monitor session's window
 * is known only once /setup-api/monitors has answered
 * (`isMonitorSessionWindow()`).
 */
function ringHiddenPollMs(): number {
  return isBoxOwnScreen() ? RING_POLL_MS : RING_HIDDEN_POLL_MS;
}

// How often the desktop asks for Telegram access requests while a bot can
// receive them: this poll is the only road a new request takes to the screen,
// and the route is a direct read of the pairing store (about 12 ms on a Nano),
// so a request is on screen within 3 s of the gateway recording it rather than
// up to 20 s later.
const PAIRING_POLL_MS = 3_000;
// The same poll on a box with no bot, whose every answer is an empty list: the
// old 20 s, so the fast beat costs nothing there (`pairing-poll-cadence.ts`).
const PAIRING_NO_BOT_POLL_MS = 20_000;

// Desktop icon grid metrics. Module-level so the resize listener can derive
// `rowsPerColumn` without reaching into the component.
const CELL_H = 110; // px — one icon cell, label included
const TASKBAR_RESERVE = 72; // px kept clear at the bottom for the taskbar
const HOME_SETTLE_MS = 450; // after the phone's home screen is uncovered: a keyboard on its way down has given the height back
const PHONE_HOME_TOP_PX = 24; // px — the icon surface's top padding (`desktop-surface`)
// The top-right notice column's distance from the screen's corner, on both
// sides. Fixed: the column is never placed against the chat — it stands in the
// corner and takes its turn in the stacking order (src/lib/notice-layer.ts).
const NOTICE_MARGIN = 16;
// On a phone, what the column leaves free under it: the full-screen chat's
// composer — a grown draft and its options row open — and the shelf. A column
// taller than the rest scrolls instead of reaching down over the chat's input.
const PHONE_NOTICE_BOTTOM_RESERVE = 240;
/** The phone chat's card in Recents, beside the window ids. */
const PHONE_CHAT_CARD = "chat";

/**
 * Declared order for icons that have no saved slot yet.
 *
 * Built-ins follow the order they are declared in `apps` above; store-installed
 * apps follow the persisted install order and lead, which is where a freshly
 * installed app has always appeared. The point is that this is DECLARED — the
 * previous code fell back to whatever order the arrays happened to be in when
 * the layout ran, and since the harness resolves asynchronously that order
 * differed from load to load.
 */
function canonicalIconOrder(installedAppIds: readonly string[]): string[] {
  return [...installedAppIds, ...BUILT_IN_APP_IDS.map((id) => `desktop-${id}`)];
}

// `isInstalledAppVisible` lives in src/lib/desktop-app-editions.ts beside the
// built-in harness gate, so the desktop and the two agent-facing gates answer
// it from one copy. It filters what is RENDERED only: the persisted
// installedApps list is never mutated, so a dual box that switches back finds
// its layout intact.

// LAN port of the auth-gated Hermes dashboard proxy (scripts/hermes-dashboard-proxy.js).
const HERMES_DASH_PROXY_PORT = 8090;

/**
 * One debounced POST per preference key, sent only when THAT key's state
 * changes.
 *
 * The desktop used to persist a snapshot of every key it holds 500 ms after
 * any of them changed. A desktop loaded before the agent (or the CLI, or a
 * second tab) installed or uninstalled an app still held the old
 * `installed_apps`, and wrote it back over the route's server-side write the
 * next time a window opened — the skill's files were gone but its icon came
 * back on every desktop, or a fresh install vanished from the desktop while
 * its files stayed. The same last-writer-wins race existed for every other
 * key between two open desktops, or a desktop and the agent's preferences_set.
 * So `installed_apps` and `installed_meta` are not written from here at all
 * any more — apps/install, apps/uninstall and webapp-registry.ts own them —
 * and each remaining key is its own write, keyed on its own state.
 */
function usePreferenceWriter(loadedRef: { current: boolean }) {
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  // A write still pending when the desktop unmounts must not fire from the
  // torn-down tree.
  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const t of map.values()) clearTimeout(t);
      map.clear();
    };
  }, []);
  return useCallback((body: Record<string, unknown>, slotKey?: string) => {
    // Nothing is written before the saved preferences have been read: until
    // then the state is the defaults, and writing them would erase the device's.
    if (!loadedRef.current) return;
    // The key set names the slot, so a body whose SHAPE changes over the life
    // of the page would debounce against itself: the appearance write drops
    // `wp_id` until something has chosen one, and without an explicit slot the
    // pending short write and the long one that replaced it would both fire.
    const slot = slotKey ?? Object.keys(body).join(",");
    const pending = timers.current.get(slot);
    if (pending) clearTimeout(pending);
    timers.current.set(slot, setTimeout(() => {
      timers.current.delete(slot);
      fetch("/setup-api/preferences", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).catch(() => {});
    }, 500));
  }, [loadedRef]);
}

/** A desktop icon's wrapper (`data-desktop-icon-id`) inside the icon grid. */
function desktopIconElement(grid: HTMLElement | null, iconId: string): HTMLElement | null {
  if (!grid) return null;
  for (const el of grid.querySelectorAll<HTMLElement>("[data-desktop-icon-id]")) {
    if (el.getAttribute("data-desktop-icon-id") === iconId) return el;
  }
  return null;
}

// Inline SVG icons for each app
function MIcon({ name, className = "", size = 24 }: { name: string; className?: string; size?: number }) {
  return <DeskGlyph><span className={`material-symbols-rounded ${className}`} style={{ fontSize: size }}>{name}</span></DeskGlyph>;
}

function AppIcon({ id, size = "w-6 h-6" }: { id: string; size?: string }) {
  const px = size.includes("w-6") ? 24 : size.includes("w-5") ? 20 : size.includes("w-4") ? 16 : 24;

  // The owner's own picture ("Change icon") fills the tile, as an installed
  // app's does. One that is gone was restored elsewhere: ask for the list.
  // Until then, and for one that did not load, the original is drawn.
  const custom = useCustomIcon(id);
  const [failedIcon, setFailedIcon] = useState<string>();
  if (custom && custom !== failedIcon) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={custom} alt="" draggable={false} className="w-full h-full object-cover rounded-[inherit]" onError={() => { setFailedIcon(custom); void loadCustomIcons(); }} />;
  }

  // The two pictures below are never drag sources, for the reason
  // InstalledAppIcon's is not: a held touch on a draggable image is where iOS
  // starts its own image drag, which cancels the desktop icon's long press.
  if (id === "hermes") {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src="/hermes-agent.png" alt="Hermes" width={px} height={px} draggable={false} style={{ objectFit: "contain", borderRadius: 6 }} />;
  }

  if (id === "coding") {
    // The friendly robot's head, cut out on a transparent background so it
    // sits on the app's dark blue tile.
    const scaled = Math.round(px * 1.2);
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src="/coding-agent.png"
        alt=""
        draggable={false}
        style={{ width: scaled, height: scaled, objectFit: "contain", maxWidth: "none", maxHeight: "none" }}
      />
    );
  }

  if (id === "vault") {
    // The Vault artwork is its own orange rounded tile (password dots and a
    // claw), drawn a touch larger than the app's matching orange tile.
    const scaled = Math.round(px * 1.35);
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src="/vault-app.png"
        alt=""
        draggable={false}
        style={{ width: scaled, height: scaled, objectFit: "contain", maxWidth: "none", maxHeight: "none" }}
      />
    );
  }

  if (id === "browser") {
    // A flat colour-block globe made for ClawBox, on the app's light tile.
    const scaled = Math.round(px * 1.85);
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src="/agent-browser-flat-globe.png"
        alt=""
        draggable={false}
        style={{ width: scaled, height: scaled, objectFit: "contain", maxWidth: "none", maxHeight: "none" }}
      />
    );
  }

  if (id === DESKTOP_CHROME_APP_ID) {
    return <GoogleChromeIcon className={size} />;
  }

  if (id === "prime-radiant") {
    // The tesseract wireframe (PrimeRadiantIcon), drawn as vector art on the
    // app's dark blue tile — a glyph from the icon font could not carry it.
    return <PrimeRadiantIcon className={size} />;
  }

  if (id === "clawbox") {
    // The crab fills its square except for a little headroom above the
    // claws, so a 1.3× render is exactly tile-high and overhangs the sides a
    // touch; the flex parent centres the overflow.
    const scaled = Math.round(px * 1.3);
    return (
      <img
        src="/clawbox-crab.png"
        alt=""
        draggable={false}
        style={{ width: scaled, height: scaled, objectFit: "contain", maxWidth: "none", maxHeight: "none" }}
      />
    );
  }

  if (id === "openclaw") {
    return (
      <svg className={`${size} text-white`} viewBox="0 0 120 120" fill="none">
        <defs>
          <linearGradient id="oc-grad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#ff4d4d"/>
            <stop offset="100%" stopColor="#991b1b"/>
          </linearGradient>
        </defs>
        <path d="M60 10C30 10 15 35 15 55C15 75 30 95 45 100L45 110L55 110L55 100C55 100 60 102 65 100L65 110L75 110L75 100C90 95 105 75 105 55C105 35 90 10 60 10Z" fill="url(#oc-grad)"/>
        <path d="M20 45C5 40 0 50 5 60C10 70 20 65 25 55C28 48 25 45 20 45Z" fill="url(#oc-grad)"/>
        <path d="M100 45C115 40 120 50 115 60C110 70 100 65 95 55C92 48 95 45 100 45Z" fill="url(#oc-grad)"/>
        <path d="M45 15Q35 5 30 8" stroke="#ff4d4d" strokeWidth="3" strokeLinecap="round"/>
        <path d="M75 15Q85 5 90 8" stroke="#ff4d4d" strokeWidth="3" strokeLinecap="round"/>
        <circle cx="45" cy="35" r="6" fill="#050810"/>
        <circle cx="75" cy="35" r="6" fill="#050810"/>
        <circle cx="46" cy="34" r="2.5" fill="#00e5cc"/>
        <circle cx="76" cy="34" r="2.5" fill="#00e5cc"/>
      </svg>
    );
  }

  // Every other app is a glyph, from the table the chat's step marks read too.
  const iconName = Object.prototype.hasOwnProperty.call(APP_GLYPHS, id) ? APP_GLYPHS[id] : undefined;
  if (!iconName) return null;
  return <MIcon name={iconName} className="text-white" size={px} />;
}

interface OpenWindow {
  id: string;
  appId: string;
  zIndex: number;
  minimized: boolean;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  meta?: Record<string, string>;
  /** Bumped when something asks for this window maximized (a chat's View); ChromeWindow acts on the change. */
  maximizeNonce?: number;
  // How ChromeWindow last reported the window (TASK-1306), so a refresh
  // brings it back the same way: maximized or snapped, and where it goes back to.
  maximized?: boolean;
  snapped?: SnapZone;
  restore?: SavedRect;
  /** Where the assistant asked for it (TASK-4062), until ChromeWindow has put it there; then that ask's number. */
  ask?: WindowAsk;
  askDone?: number;
  /** A Terminal's tabs and the device session each one's shell runs in. */
  terminal?: SavedTerminalTabs;
}

/**
 * What a window needs from the desktop beyond its own record. Every member is
 * a callback that keeps one identity for the page's life (see `windowActions`).
 */
interface WindowActions {
  openApp: (appId: string, forceNew?: boolean, meta?: Record<string, string>) => void;
  installApp: (app: StoreApp) => void;
  requestUninstall: (appId: string) => void;
  setupComplete: () => void;
  terminalState: (windowId: string, terminal: SavedTerminalTabs) => void;
  close: (windowId: string) => void;
  focus: (windowId: string) => void;
  minimize: (windowId: string) => void;
  geometry: (windowId: string, geo: WindowRect) => void;
  mode: (windowId: string, mode: WindowMode) => void;
}

/** Store windows without the list (never drawn: the desktop hands every Store window its own). */
const NO_APP_IDS: string[] = [];

/** Clawdle's mini mode: a small floating window on the same canvas. */
const CLAWDLE_MINI_SIZE = { width: 420, height: 340 };

interface WindowContentProps {
  app: AppDef;
  meta?: Record<string, string>;
  windowId: string;
  /** A Terminal's tabs and their device sessions, from the window's record. */
  terminal?: SavedTerminalTabs;
  /** Settings windows only. */
  settingsUi?: UISettings;
  /** App Store windows only. */
  installedApps?: string[];
  /** Clawdle windows on a desktop only: no other window is in front. */
  front?: boolean;
  actions: WindowActions;
}

/**
 * The app inside a window — on the desktop in a ChromeWindow, on a phone full
 * screen. Memoized, and given only what its own app reads, so it re-renders
 * when that changes and not with every render of the desktop: Settings,
 * Files, the Coding Agent and every Terminal used to re-render whole whenever
 * the clock turned, a poll answered or an icon was dragged.
 */
const WindowContent = memo(function WindowContent({ app, meta, windowId, terminal, settingsUi, installedApps, front, actions }: WindowContentProps) {
  const { t } = useT();
  const resolveAppName = (a: AppDef) => t(a.name) || a.name;
  const onTerminalState = useCallback(
    (state: SavedTerminalTabs) => actions.terminalState(windowId, state),
    [actions, windowId],
  );

  switch (app.type) {
    case "settings":
      return settingsUi ? (
        <div className="h-full overflow-y-auto">
          <SettingsApp ui={settingsUi} />
        </div>
      ) : null;
    case "terminal":
      // Its tabs and their device sessions ride with the window's record, so
      // a refresh — or a phone bringing the window back to the front —
      // reattaches every tab to the shell it had.
      return (
        <TerminalTabs
          initialCommand={meta?.command}
          pasteCommand={meta?.paste}
          runCommand={meta?.run}
          persisted={terminal}
          onStateChange={onTerminalState}
        />
      );
    case "coding":
      // The window's `meta` names what the app should open on — a run, a
      // team or a project (`ui_open_app coding` with a target, page.tsx's
      // ring handler) — strings only, the way a Terminal's command rides.
      return <CodingAgentApp meta={meta} />;
    case "store":
      return (
        <AppStore
          installedAppIds={installedApps ?? NO_APP_IDS}
          onInstall={actions.installApp}
          onUninstall={actions.requestUninstall}
        />
      );
    case "hermes_skills":
      return <HermesSkillsStore />;
    case "installed":
      return app.storeApp ? (
        <InstalledAppSettings
          appId={app.storeApp.id}
          storeApp={app.storeApp}
          icon={<InstalledAppIcon appId={app.storeApp.id} iconUrl={app.storeApp.iconUrl} name={app.storeApp.name} size="w-12 h-12" />}
          onUninstall={actions.requestUninstall}
        />
      ) : null;
    case "files":
      // A window record that names a folder (`meta.path`) opens there.
      return <FilesApp initialPath={meta?.path} />;
    case "clawkeep":
      return <ClawKeepApp />;
    case "memory_shard":
      return <MemoryShardApp />;
    case "prime_radiant":
      return <PrimeRadiantApp windowId={windowId} />;
    case "vault":
      return <VaultApp />;
    case "browser":
      return <BrowserApp onOpenApp={actions.openApp} />;
    case "vnc":
      return <VNCApp />;
    case "screenshot":
      return <ScreenshotApp />;
    case "live_activity":
      return <LiveActivityApp />;
    case "approvals":
      return <ApprovalsApp />;
    case "clawdle":
      // `meta` names the canvas (`canvasId`) and `mode: "mini"` the small
      // live view, whose expand control closes it for a full window;
      // `present` (and `point`) is the assistant's present mode.
      return <ClawdleApp meta={meta} front={front} onClose={() => actions.close(windowId)} />;
    case "webapp": {
      let webappSrc = "about:blank";
      try { const u = new URL(app.url || "", window.location.origin); if (["http:", "https:"].includes(u.protocol)) webappSrc = u.href; } catch {}
      // Sandboxed to an opaque origin, the same as /app/[id]: the app is HTML
      // the agent wrote, and with allow-same-origin it ran in the desktop's
      // origin with the owner's session. Its persistence goes through the KV
      // bridge (data-webapp-id is how the bridge knows whose keys to serve);
      // WebappFrame is the one frame both pages draw, the proxied /apps/<id>/
      // exception and the pre-v4.0 storage import included.
      return <WebappFrame appId={app.storeApp?.id} src={webappSrc} title={resolveAppName(app)} />;
    }
    case "setup":
      return (
        <div className="h-full overflow-y-auto bg-[var(--bg-deep)]">
          <SetupWizard onComplete={actions.setupComplete} />
        </div>
      );
    case "placeholder":
      return (
        <div className="h-full flex flex-col items-center justify-center gap-4 text-white/60">
          <div
            className="w-20 h-20 rounded-full flex items-center justify-center"
            style={{ backgroundColor: app.color }}
          >
            <AppIcon id={app.id} size="w-10 h-10" />
          </div>
          <div className="text-center">
            <h2 className="text-xl font-medium text-white/80 mb-1">
              {resolveAppName(app)}
            </h2>
            <p className="text-sm">Coming Soon</p>
          </div>
        </div>
      );
    default:
      return null;
  }
});

/** A window's title-bar icon. */
function WindowIcon({ app }: { app: AppDef }) {
  if (app.storeApp) {
    return (
      <div
        className="w-5 h-5 rounded flex items-center justify-center"
        style={{ backgroundColor: app.color }}
      >
        <InstalledAppIcon appId={app.storeApp.id} iconUrl={app.storeApp.iconUrl} name={app.storeApp.name} size="w-3 h-3" />
      </div>
    );
  }
  return (
    <div
      className="w-5 h-5 rounded flex items-center justify-center"
      style={{ backgroundColor: app.color }}
    >
      <AppIcon id={app.id} size="w-3 h-3" />
    </div>
  );
}

interface DesktopWindowProps {
  win: OpenWindow;
  app: AppDef;
  title: string;
  isActive: boolean;
  /** Clawdle windows only: a chat stands in front of it. */
  chatInFront?: boolean;
  rightInset: number;
  leftInset: number;
  settingsUi?: UISettings;
  installedApps?: string[];
  actions: WindowActions;
}

/**
 * One desktop window: a ChromeWindow with its app. Memoized, and everything it
 * hands ChromeWindow keeps its identity until it means something new — the
 * callbacks are bound to this window once, the icon and the initial geometry
 * are kept, and the app is the same element — so ChromeWindow's own memo holds
 * too. Before, each window got fresh closures, a fresh icon and fresh children
 * on every desktop render, and every ChromeWindow removed and re-added its
 * window listeners for each one.
 */
const DesktopWindow = memo(function DesktopWindow({ win, app, title, isActive, chatInFront, rightInset, leftInset, settingsUi, installedApps, actions }: DesktopWindowProps) {
  const id = win.id;
  const onClose = useCallback(() => actions.close(id), [actions, id]);
  const onFocus = useCallback(() => actions.focus(id), [actions, id]);
  const onMinimize = useCallback(() => actions.minimize(id), [actions, id]);
  const onGeometryChange = useCallback((geo: WindowRect) => actions.geometry(id, geo), [actions, id]);
  const onModeChange = useCallback((mode: WindowMode) => actions.mode(id, mode), [actions, id]);
  const icon = useMemo(() => <WindowIcon app={app} />, [app]);
  const { x, y, width, height, meta, terminal } = win;
  // Clawdle's mini mode is a small window of its own size, remembered apart
  // from the full window's (ChromeWindow keeps a size per `appId`).
  const clawdleMini = app.type === "clawdle" && meta?.mode === "mini";
  // Its present mode covers the desktop, so it ends when another window or a chat comes in front.
  const clawdleFront = app.type === "clawdle" ? isActive && !chatInFront : undefined;
  const initialPosition = useMemo(() => (x !== undefined && y !== undefined ? { x, y } : undefined), [x, y]);
  const initialSize = useMemo(() => (width !== undefined && height !== undefined ? { width, height } : undefined), [width, height]);
  const content = useMemo(
    () => (
      <WindowContent
        app={app}
        meta={meta}
        windowId={id}
        terminal={terminal}
        settingsUi={settingsUi}
        installedApps={installedApps}
        front={clawdleFront}
        actions={actions}
      />
    ),
    [app, meta, id, terminal, settingsUi, installedApps, clawdleFront, actions],
  );
  return (
    <ChromeWindow
      title={title}
      icon={icon}
      appId={clawdleMini ? `${win.appId}-mini` : win.appId}
      defaultWidth={clawdleMini ? CLAWDLE_MINI_SIZE.width : app.defaultWidth}
      defaultHeight={clawdleMini ? CLAWDLE_MINI_SIZE.height : app.defaultHeight}
      initialPosition={initialPosition}
      initialSize={initialSize}
      isActive={isActive}
      zIndex={win.zIndex}
      onClose={onClose}
      onFocus={onFocus}
      onMinimize={onMinimize}
      onGeometryChange={onGeometryChange}
      minimized={win.minimized}
      rightInset={rightInset}
      leftInset={leftInset}
      maximizeSignal={win.maximizeNonce}
      ask={win.ask}
      windowId={id}
      initialMaximized={win.maximized}
      initialSnapped={win.snapped}
      initialRestore={win.restore}
      onModeChange={onModeChange}
    >
      {content}
    </ChromeWindow>
  );
});

/** A chat tab opened in a window of its own (TASK-3648). */
interface ChatTabWindowEntry {
  session: string;
  title: string;
  at: { x: number; y: number } | null;
  /** A role's tab: the install it was opened on, as the chat knew it. */
  install?: RoleTabInstall;
  zIndex: number;
}

/**
 * One chat tab in a window of its own: the chat itself, bound to that tab's
 * session (ChatPopup's `windowSession`). Memoized with its callbacks bound to
 * the session once, the way DesktopWindow is, so a desktop render does not
 * re-render every conversation on screen.
 */
const ChatTabWindow = memo(function ChatTabWindow({ entry, controls, chatUser, orgMember, terminal, replySuggestions, onOpenSettingsSection, onRaise, onClose, onBackToMain, rightInset, leftInset }: {
  entry: ChatTabWindowEntry;
  /** Where each of these windows leaves its own hold, by session. */
  controls: Map<string, React.RefObject<ChatControl | null>>;
  chatUser: string | null;
  orgMember: boolean;
  terminal: boolean;
  replySuggestions: ReplySuggestionSource | undefined;
  onOpenSettingsSection: (section: "ai" | "localAi") => void;
  onRaise: (session: string) => void;
  onClose: (session: string) => void;
  /** The window's way back: its tab is shown in the main chat and the window goes. */
  onBackToMain: (session: string) => void;
  /** The docked chat's strip, which a window snapped to an edge stays clear of. */
  rightInset: number;
  leftInset: number;
}) {
  const { session } = entry;
  const focus = useCallback(() => onRaise(session), [onRaise, session]);
  const close = useCallback(() => onClose(session), [onClose, session]);
  const back = useCallback((key: string) => onBackToMain(key), [onBackToMain]);
  const controlRef = useRef<ChatControl | null>(null);
  useEffect(() => {
    controls.set(session, controlRef);
    return () => { controls.delete(session); };
  }, [controls, session]);
  return (
    <ChatPopup
      isOpen
      controlRef={controlRef}
      onClose={close}
      onFocus={focus}
      chatUser={chatUser}
      orgMember={orgMember}
      terminal={terminal}
      replySuggestions={replySuggestions}
      onOpenSettingsSection={onOpenSettingsSection}
      floatingZIndex={entry.zIndex}
      windowSession={session}
      windowTitle={entry.title}
      windowAt={entry.at}
      onBackToMain={back}
      windowInstall={entry.install}
      rightInset={rightInset}
      leftInset={leftInset}
    />
  );
});

function ChromeDesktopInner() {
  const { t, locale, localeResolved, tableLocale } = useT();
  // English is the floor for a key the locale packs do not carry yet (the trial
  // password prompt, TASK-3117): the caller's English, not the raw key.
  const tr = useCallback((key: string, english: string) => {
    const value = t(key);
    return value === key ? english : value;
  }, [t]);
  const resolveAppName = (app: AppDef) => t(app.name) || app.name;
  const [setupChecked, setSetupChecked] = useState(false);
  const [setupRequired, setSetupRequired] = useState(false);
  const [showClawAiOfferNotification, setShowClawAiOfferNotification] = useState(false);
  // Multi-user ClawBox OS: `null` until /users/me answers, then `true` for the
  // page's life — every signed-in ClawBox user gets the owner's desktop. The
  // desktop's first reads, polls and widgets below still wait for it, so they
  // go out once the box has said who is signed in. (`isOwner` further down is
  // the OPTIMISTIC reading used for what is drawn, so a single-user box never
  // flickers.)
  const ownerApiAccess = useMayUseOwnerApis();
  const ownerApis = ownerApiAccess === true;
  // Who is signed in: `undefined` until /users/me answers (see below, where
  // the desktop draws from it).
  const settledSessionUser = useSettledSessionUser();
  const viewerKnown = settledSessionUser !== undefined;
  // An organisation box (src/lib/org-mode.ts): a member of staff's desktop is
  // Chat, Files and their own Settings, and asks the box for nothing else —
  // every other route answers them 403. `boxApis` is "may this desktop ask the
  // box's own routes beyond those three": everyone's on a home box, the
  // owner's alone on an organisation box, and nobody's until it is known who
  // is signed in.
  const orgMember = isOrgMember(settledSessionUser);
  const boxApis = ownerApis && viewerKnown && !orgMember;
  useLoadCustomIcons(boxApis);
  // Which notice cards this person may be shown: "Update available" and
  // What's new are the owner's on every box; the ClawBox AI offer is nobody's
  // on an organisation box. Held (`noticesHeld`) until it is known who this is.
  const noticePolicy = desktopNoticePolicy(settledSessionUser);
  // A session that runs out takes the whole desktop to /login — every app's
  // request, not only the polls below, and the chat's socket with it.
  useSessionExpiryGuard();
  // Account-level "is ClawBox AI configured on this device?" — drives
  // the shelf shield (colour + click target) and the offer-notification
  // visibility. Sourced from useClawboxLogin (which now polls
  // /setup-api/ai-models/status and exposes `clawaiConfigured` via its
  // `loggedIn` field), not from /setup-api/setup/status's
  // `ai_model_provider` — that's the *active chat provider* and would
  // falsely flip to false the moment a Max subscriber switches the
  // chat header dropdown to OpenAI, leaving them with a red shield
  // that opens AI Settings instead of ClawKeep.
  const clawboxLogin = useClawboxLogin(undefined, ownerApis);
  const clawAiAuthenticated = clawboxLogin.loggedIn;
  // "What's new in 4.6" (TASK-1059, TASK-1195): a dialog shown after the box
  // lands on 4.6 until the owner dismisses it, which the box records for every
  // browser. Asked again when the ClawBox AI tier changes, so an upgrade made
  // in the portal drops the plan section without a reload.
  const whatsNew = useWhatsNew(clawboxLogin.tier, ownerApis && viewerKnown && noticePolicy.whatsNew);
  // The top-right notice cards — the ClawBox AI offer, an update, a Telegram
  // request, a finished coding run — wait while the dialog is up, and until
  // the box has said whether it will be: drawn beside it they ran under it on
  // a short screen, and the offer was drawn a moment before the dialog came
  // up over it. Their auto-hide clocks wait too, so each still gets its full
  // time on screen once the dialog is closed.
  const noticesHeld = ownerApiAccess === null || !viewerKnown || !whatsNew.settled || whatsNew.visible;
  // The kiosk bar's height while the x64 laptop's kiosk extension draws it
  // over this page, 0 on every other browser: top-anchored surfaces start
  // under it, and it is how this page knows it IS the kiosk.
  const kioskBarInset = useKioskBarInset();
  const onKiosk = kioskBarInset > 0;
  // A trial box's banner (TASK-3231, `TrialBanner.tsx`): its own strip at the
  // top, 0 on every other box. Never part of the kiosk bar's number above,
  // which says whether this page is the kiosk.
  const trialBannerInset = useTrialBannerInset();
  // Monitor mode: the desktop spread over a row of monitors (null with one
  // screen — every other desktop). The shelf, the chat, the icons and the
  // notices live on the MAIN monitor; windows maximize on the one they are on.
  // Every signed-in user's desktop, once it is known who is signed in: the
  // route answers another user a positions-only view.
  // Not a member of staff's on an organisation box: the monitors are the box's.
  useMonitorLayoutSync(ownerApiAccess !== null && viewerKnown && !orgMember);
  const deskScreens = useDeskScreens();
  const mainRect = deskScreens ? mainScreen() : null;
  const mainIns = deskScreens ? mainInsets() : { left: 0, top: 0, right: 0, bottom: 0 };
  // The tabs of the kiosk Chrome on the laptop's own display, for the shelf
  // (src/lib/kiosk-tabs.ts). Owner-gated like every other poll here, and
  // polled only on the kiosk itself: every other box — every Jetson — sends
  // nothing.
  const kiosk = useKioskTabs(boxApis && onKiosk);
  // Linked ClawBoxes (TASK-2519): Ctrl+Shift+1 … 9 shows box 1 … 9, this box
  // first, like workspaces (src/lib/box-switcher.ts). The owner's alone — the
  // list is — and only once it is known who is signed in. In the kiosk Chrome
  // the extension takes the keys instead and keeps each box in its own tab.
  // An experiment, off until the owner switches it on (System update → Advanced
  // options): off, the keys are left alone and the list is never asked for.
  const linkedBoxes = useLinkedBoxesFlag(boxApis && settledSessionUser?.isOwner !== false);
  const boxSwitcher = useBoxSwitcher(linkedBoxes === true);
  // The Google Chrome icon (src/lib/desktop-chrome-client.ts). On the ClawBox
  // Desktop session's own screen a native window — `missing` when the box has
  // no Chrome to start, and a click then says how to install it. Everywhere
  // else (`link`) a plain link to Google in a new tab. Hidden while a page
  // loaded from the box waits for the server's answer — for good where it may
  // not ask (a member of staff, whose desktop has no Chrome app anyway).
  const desktopChrome = useDesktopChrome(boxApis);
  // Read by the notice-ring poll, whose handler outlives a render.
  const desktopChromeRef = useRef(desktopChrome);
  useLayoutEffect(() => {
    desktopChromeRef.current = desktopChrome;
  }, [desktopChrome]);
  // A stable callback on its own, so the shelf's click handler can depend on
  // it rather than on the whole `kiosk` object, a new one every render.
  const activateKioskTab = kiosk.activate;
  // The pages the desktop opened in the kiosk, most recently used first. The
  // shelf shows them as ONE app — Web — like any other open app; the kiosk
  // bar across the top is where each of them is named and switched to.
  const kioskPages = useMemo(() => kioskPageTabs(kiosk.tabs), [kiosk.tabs]);

  const syncSetupStatus = useCallback(async () => {
    const data = await fetch("/setup-api/setup/status").then((r) => r.json());
    setSetupRequired(!data.setup_complete);
    return data;
  }, []);

  // The "Free backup with ClawBox AI" offer-notification asks the user
  // to add ClawBox AI as a *desktop backup provider* — that's an
  // account-level question, not "is clawai the active chat provider
  // right now?". Source it from useClawboxLogin so a Max subscriber
  // chatting via OpenAI doesn't get nagged to add an account they
  // already have. Only show after setup is complete, the hook has
  // settled (avoid a transient pop on refresh), and no clawai
  // profile is configured.
  // Never on an organisation box, for anyone (src/lib/org-mode.ts): a
  // company's staff are not the ones to sell a plan to, and its owner chose
  // the box's providers already.
  useEffect(() => {
    if (setupRequired || !noticePolicy.clawAiOffer) { setShowClawAiOfferNotification(false); return; }
    if (clawboxLogin.loading) return;
    setShowClawAiOfferNotification(!clawboxLogin.loggedIn);
  }, [setupRequired, noticePolicy.clawAiOffer, clawboxLogin.loading, clawboxLogin.loggedIn]);

  // Queued behind the What's new dialog (see `noticesHeld`).
  const offerNoticeUp = showClawAiOfferNotification && !noticesHeld;
  const offerNoticeKeys = useMemo(() => (offerNoticeUp ? ["offer"] : []), [offerNoticeUp]);
  const hideOfferNotice = useCallback(() => setShowClawAiOfferNotification(false), []);
  useAutoHide(offerNoticeKeys, hideOfferNotice);

  // One-shot cleanup of stale chat localStorage from older builds.
  useEffect(() => { purgeLegacyChatCaches() }, []);

  // A trial VM's first desktop after its sign-in link (TASK-3117): the portal
  // hears "desktop" once, and an owner with no password of their own yet is
  // asked for one. Nothing at all in a browser the trial link never signed in.
  // Waits for the desktop to be drawn: ToastHost mounts with it, and a toast
  // dispatched before that is lost (and the prompt is spent for the session).
  const trialTrRef = useRef(tr);
  useEffect(() => { trialTrRef.current = tr; }, [tr]);
  const trialFirstRenderDone = useRef(false);
  const desktopMountedRef = useRef(true);
  useEffect(() => {
    desktopMountedRef.current = true;
    return () => { desktopMountedRef.current = false; };
  }, []);
  // The prompt is said in the owner's language: it waits for that table (the
  // toast keeps the text it was given, and the prompt is once per session),
  // and after a few seconds goes in what is loaded, for a table that fails.
  const [trialPromptDue, setTrialPromptDue] = useState(false);
  const trialTableReady = localeResolved && (tableLocale ?? "en") === locale;
  const [trialTableWaitOver, setTrialTableWaitOver] = useState(false);
  useEffect(() => {
    if (!trialPromptDue || trialTableReady) return;
    const timer = setTimeout(() => setTrialTableWaitOver(true), 4_000);
    return () => clearTimeout(timer);
  }, [trialPromptDue, trialTableReady]);
  useEffect(() => {
    if (trialFirstRenderDone.current || !setupChecked || setupRequired) return;
    trialFirstRenderDone.current = true;
    void trialDesktopFirstRender().then((prompt) => {
      if (desktopMountedRef.current && prompt) setTrialPromptDue(true);
    });
  }, [setupChecked, setupRequired]);
  useEffect(() => {
    if (!trialPromptDue || !(trialTableReady || trialTableWaitOver)) return;
    setTrialPromptDue(false);
    if (!desktopMountedRef.current || !claimTrialPasswordPrompt()) return;
    window.dispatchEvent(new CustomEvent(TOAST_EVENT, {
      detail: {
        message: trialTrRef.current("settings.security.trialPasswordPrompt", "Set a password for your ClawBox so you can sign in again later."),
        action: OPEN_SYSTEM_SETTINGS,
      },
    }));
  }, [trialPromptDue, trialTableReady, trialTableWaitOver]);

  // Check if setup is complete. The desktop boots either way; incomplete
  // setups get the wizard opened as a window after the UI loads.
  useEffect(() => {
    Promise.all([
      syncSetupStatus(),
      // The box's KV store is the owner's on an organisation box: a member of
      // staff's desktop keeps its cache in memory rather than be refused it.
      fetchSessionUser().then((who) => {
        if (isOrgMember(who)) {
          kv.keepLocal();
          return undefined;
        }
        return mayUseOwnerApis().then((may) => (may ? kv.init() : undefined));
      }),
    ])
      .then(() => setSetupChecked(true))
      .catch(() => setSetupChecked(true)); // If API fails, show desktop anyway
  }, [syncSetupStatus]);

  // ─── Haptic feedback helper ───
  const vibrate = useCallback((ms: number = 10) => {
    try { navigator.vibrate?.(ms); } catch {}
  }, []);

  const [launcherOpen, setLauncherOpen] = useState(false);
  const [trayOpen, setTrayOpen] = useState(false);
  const [openWindows, setOpenWindows] = useState<OpenWindow[]>([]);
  const [nextZIndex, setNextZIndex] = useState(100);
  const nextZIndexRef = useRef(100);
  const [installedApps, setInstalledApps] = useState<string[]>([]);
  const [recentlyInstalled, setRecentlyInstalled] = useState<string | null>(null);
  const [installedMeta, setInstalledMeta] = useState<Record<string, InstalledMeta>>({});

  // ─── Active agent harness (openclaw | hermes) ───
  // On a Hermes device the OpenClaw gateway isn't installed, so hide the
  // OpenClaw-only Control UI app rather than surface a broken window.
  // Starts UNRESOLVED, never "openclaw": defaulting to a harness painted the
  // OpenClaw App Store on a Hermes device for one round-trip (and forever if
  // the fetch failed), which is exactly the surface that must not be reachable.
  // A few retries first — this is a same-origin call to our own server, so if
  // it keeps failing the desktop has bigger problems than two missing icons.
  // True once a wallpaper has been settled — either restored from the
  // device's saved preference or defaulted from the harness. Whichever of
  // those two requests answers first wins, and the other must not
  // overwrite it.
  const wallpaperChosen = useRef(false);
  const [activeHarness, setActiveHarness] = useState<string | null>(null);
  // The harness whose BRANDING this device wears, null until the device has
  // actually named an edition. A separate value from `activeHarness` because
  // the two questions fail closed in different directions: "which agent runs
  // here" may take the route's word and hide both harnesses' apps on a doubt,
  // which is safe either way, while a BRAND shown on a doubt is the other
  // product's artwork on the customer's screen half the time.
  const [wallpaperHarness, setWallpaperHarness] = useState<string | null>(null);
  useEffect(() => {
    // The harness route is the owner's. A non-owner's desktop draws no harness
    // app and wears the neutral wallpaper, so it has nothing to ask it.
    if (!ownerApis) return;
    const probe = new AbortController();
    // Backing off and asking again — `install.sh` truncates and rewrites the
    // edition lock on EVERY update and the desktop reloads right after it, so a
    // mount inside that window would otherwise wear no branding, and write no
    // `wp_id`, for the life of the tab: the probe-once class. The rule lives in
    // `resolveHarnessProbe` because `/app/<id>` needs exactly the same one and
    // had none; `onAnswer` fires for every answer, settled or not, so the honest
    // one paints at once and a later one improves it.
    void resolveHarnessProbe({
      signal: probe.signal,
      onAnswer: (d) => {
        // An attempt that answered NOTHING leaves the desktop unresolved, which
        // hides both harnesses' apps — safe either way, and what it did before.
        if (!d) return;
        setActiveHarness(d.active);
        const branding = brandingHarness(d);
        setWallpaperHarness(branding);
        // A device that has never picked a wallpaper opens on its OWN
        // edition's art — and on a device that has named no edition it opens
        // on neither, since `brandWallpaperId` answers null there and no
        // wallpaper is chosen at all. Guarded on wallpaperChosen because the
        // preferences request and this one race, and a saved choice must
        // survive whichever order they land in.
        const brand = brandWallpaperId(branding);
        if (brand && !wallpaperChosen.current) {
          wallpaperChosen.current = true;
          setWallpaperId(brand);
        }
      },
    });
    return () => { probe.abort(); };
  }, [ownerApis]);

  // The harness-specific apps hidden on this edition (OpenClaw Control-UI +
  // App Store on Hermes; the Hermes dashboard + Hermes Skills Store on
  // OpenClaw). The policy lives in src/lib/desktop-app-editions.ts, which the
  // standalone /app/<id> window and the MCP server read too — so a hidden app
  // can never be visible in one surface and hidden in another. Until the
  // harness is known BOTH sets are hidden — fail closed.
  //
  // Multi-user ClawBox OS: every signed-in ClawBox user gets the owner's
  // desktop — every built-in and installed app, and Settings — with a chat of
  // their own. The one thing folded in here for them is the harnesses' own
  // consoles (OWNER_ONLY_APP_IDS), which list every conversation on the box,
  // the owner's included; every surface that honours this list — icons,
  // launcher, shelf, openApp — hides those two, or Hermes alone while the
  // owner shares OpenClaw with every user (`openclawShared`). Until /users/me
  // answers the desktop draws as the owner's, so a single-user box never
  // flickers.
  const sessionUser = settledSessionUser ?? null;
  const isOwner = sessionUser?.isOwner !== false;
  const openclawShared = sessionUser?.openclawShared === true;
  // The chat is the signed-in person's own (src/lib/chat-scope.ts): null for
  // the owner, the username for anyone else.
  const chatUser = sessionUser && !sessionUser.isOwner ? sessionUser.username : null;
  const harnessHiddenAppIds = useMemo<string[]>(
    () => [
      ...hiddenAppIdsForHarness(activeHarness),
      // A kiosk-only app (Web) exists on the laptop's kiosk desktop alone.
      ...(onKiosk ? [] : apps.filter((a) => a.kioskOnly).map((a) => a.id)),
      // No icon where Chrome cannot open natively: a mere link to Google is no app.
      ...(desktopChrome === "hidden" || desktopChrome === "link" ? [DESKTOP_CHROME_APP_ID] : []),
      ...(isOwner ? [] : ownerOnlyAppIds(openclawShared)),
      // An organisation box: a member of staff sees Chat, Files and Settings.
      ...(orgMember ? orgHiddenAppIds(BUILT_IN_APP_IDS) : []),
    ],
    [activeHarness, isOwner, openclawShared, orgMember, onKiosk, desktopChrome],
  );

  // ─── Desktop shortcuts for built-in apps ───
  const [desktopApps, setDesktopApps] = useState<string[]>(DEFAULT_DESKTOP_APPS);
  // Desktop shortcuts minus the hidden harness app — the icon-layout logic must
  // use THIS (not the raw list), otherwise the hidden app reserves an empty
  // grid slot and leaves a gap.
  const visibleDesktopApps = useMemo(
    () => desktopApps.filter((id) => !harnessHiddenAppIds.includes(id)),
    [desktopApps, harnessHiddenAppIds],
  );
  const [hiddenInstalledApps, setHiddenInstalledApps] = useState<string[]>([]);
  // `icon_grid` as the box had it, for the icons this person is not shown.
  const [loadedIconGrid, setLoadedIconGrid] = useState<IconLayout>({});
  // The installed apps this person's desktop may show at all. An organisation
  // box's are the owner's: none for a member of staff. The older installed
  // Vault is the owner's everywhere.
  const permittedInstalledApps = useMemo(
    () => (orgMember ? [] : isOwner ? installedApps : installedApps.filter((id) => id !== INSTALLED_VAULT_APP_ID)),
    [orgMember, isOwner, installedApps],
  );
  // Store-installed apps that should actually be drawn. Computed ONCE here
  // because four different layout paths need the same answer — when they
  // diverge, a hidden app keeps its grid slot and leaves a gap.
  const visibleInstalledAppIds = useMemo(
    () =>
      permittedInstalledApps.filter(
        (id) => !hiddenInstalledApps.includes(id) && isInstalledAppVisible(installedMeta[id], activeHarness),
      ),
    [permittedInstalledApps, hiddenInstalledApps, installedMeta, activeHarness],
  );
  const handleAddToDesktop = useCallback((appId: string) => {
    // The launcher hands over its own ids, which for an installed app carry
    // the `installed-` prefix; "Remove from desktop" stores the RAW id in
    // hidden_installed, and installed apps are drawn from installed_apps minus
    // that list — never from desktop_apps, which holds built-in ids only. The
    // two lists must not cross: this used to filter for `installed-x` (and
    // `installed-installed-x`), un-hiding nothing, while pushing the prefixed
    // id into desktop_apps, where it drew an empty grid slot forever.
    if (appId.startsWith("installed-")) {
      const rawId = appId.slice("installed-".length);
      setHiddenInstalledApps(prev => prev.filter(id => id !== rawId));
      return;
    }
    setDesktopApps(prev => prev.includes(appId) ? prev : [...prev, appId]);
  }, []);
  /** Takes an ICON off the desktop, by its grid id; the app stays installed. */
  // ─── Dynamic pin state ───
  const [pinnedOverrides, setPinnedOverrides] = useState<Record<string, boolean>>({});
  const isAppPinned = useCallback((appId: string) => {
    if (appId in pinnedOverrides) return pinnedOverrides[appId];
    const app = apps.find(a => a.id === appId);
    return app?.pinned ?? false;
  }, [pinnedOverrides]);
  const handlePinApp = useCallback((appId: string) => {
    setPinnedOverrides(prev => ({ ...prev, [appId]: true }));

  }, []);
  const handleUnpinApp = useCallback((appId: string) => {
    setPinnedOverrides(prev => ({ ...prev, [appId]: false }));

  }, []);

  // ─── Wallpapers ───
  // Edition-scoped: this box's own brand plus the neutral one, and only the
  // neutral one while the edition is unknown (src/lib/builtin-wallpapers.ts).
  // The other product's art is not offered, not painted and not fetched.
  const wallpapers = builtinWallpapers(wallpaperHarness);
  // Null until something has CHOSEN one — the box's saved `wp_id`, this
  // device's own edition once the probe answers, or the owner. What is painted
  // meanwhile is `renderedWallpaperId` below, and nothing is written: seeding a
  // brand here would persist it box-wide on a box whose edition never resolved.
  const [wallpaperId, setWallpaperId] = useState<string | null>(null);
  type WpFit = "fill" | "fit" | "center";
  const [wpFit, setWpFit] = useState<WpFit>("fill");
  const [wpBgColor, setWpBgColor] = useState("#000000");
  // Null while the box holds no `wp_opacity`: what is PAINTED then is the
  // wallpaper's own default (`wallpaperOpacity`), and nothing is written —
  // the appearance write below leaves the key out, so the default never
  // becomes the owner's saved value.
  const [wpOpacity, setWpOpacity] = useState<number | null>(null);
  // The live wallpaper (`wp_live`, src/lib/live-wallpapers.ts); "" is off.
  // Null while the box holds none, or the app it could be before 4.6 — off, and
  // never written, so such a box stays off until the owner picks one.
  const [liveWallpaper, setLiveWallpaper] = useState<string | null>(null);
  // ─── Unified SQLite load on mount ───
  const prefsLoaded = useRef(false);
  // The load named the installed apps: one missing from the list is gone.
  const installedAppsKnown = useRef(false);
  // The same, for what must wait to be drawn until the saved layout is known.
  const [prefsRead, setPrefsRead] = useState(false);
  // The ids a shed removed from the saved list during this load, or null when
  // there was nothing to shed. Read by the icon-grid load below, which has to
  // drop their cells, and by the `desktop_apps` write, which records the version
  // so it happens exactly once.
  const shedNeeded = useRef<Set<string> | null>(null);
  // Bumped by the load when a shed is owed or the known set changed, purely to
  // run the write effect below on a box whose `desktopApps` the load did not
  // change.
  const [listWriteTick, setListWriteTick] = useState(0);
  // The default built-ins this box has been offered, settled by the load and
  // carried on every `desktop_apps` write for the life of the page — null until
  // the load has answered. See `mergeDesktopApps`.
  const knownApps = useRef<string[] | null>(null);
  // Set once this page has shed, and never cleared: every `desktop_apps` write
  // from then on carries the version, so no debounce replacement can drop it.
  const shedRecorded = useRef(false);
  // The docked chat's width as the DEVICE remembers it — see the write below.
  // Seeded from the stored value even on a phone, which never restores the
  // panel, so opening the desktop on a phone cannot erase the layout.
  const dockWidthRef = useRef(0);
  // A layout effect, so the counter is current before the browser can deliver
  // the next event: `focusWindow` reads it to tell whether a window is on top.
  useLayoutEffect(() => {
    nextZIndexRef.current = nextZIndex;
  }, [nextZIndex]);

  useEffect(() => {
    // Preferences are box-wide and the owner's to read and write. A non-owner's
    // desktop never loads them, so `prefsLoaded` stays false and the writer
    // above never sends one either: it draws the defaults and keeps them.
    if (!ownerApis) return;
    fetch("/setup-api/preferences?all=1")
      .then(r => r.json())
      .then((data: Record<string, unknown>) => {
        prefsLoaded.current = true;
        setPrefsRead(true);
        // Wallpaper. A saved choice always wins; wallpaperChosen records that
        // one exists, so the harness default below can't overwrite it later —
        // the two answers arrive from different requests and either can land
        // first.
        if (data.wp_id) {
          setWallpaperId(String(data.wp_id));
          wallpaperChosen.current = true;
        }
        if (data.wp_fit) setWpFit(data.wp_fit as WpFit);
        if (data.wp_bg_color) setWpBgColor(String(data.wp_bg_color));
        if (data.wp_opacity !== undefined && data.wp_opacity !== null) {
          const opacity = parseInt(String(data.wp_opacity), 10);
          if (Number.isFinite(opacity)) setWpOpacity(opacity);
        }
        if (typeof data.wp_live === "string" && liveWallpaperUrl(data.wp_live)) setLiveWallpaper(data.wp_live);
        // Installed apps
        if (Array.isArray(data.installed_apps)) {
          installedAppsKnown.current = true;
          setInstalledApps(data.installed_apps as string[]);
        }
        if (data.installed_meta && typeof data.installed_meta === "object") setInstalledMeta(data.installed_meta as Record<string, InstalledMeta>);
        // Evaluated for EVERY box, not only one with a saved list. A fresh box
        // has nothing to shed, but it still has to record the version: without
        // that, its first saved list carries no marker, and the moment the owner
        // adds one of these apps from the launcher the next load sheds it right
        // back out. The owner's own addition would be undone by a migration that
        // had nothing to migrate.
        const shedFrom = Number(data.desktop_apps_shed ?? 0);
        if (shedFrom < DESKTOP_APPS_SHED_VERSION) {
          shedNeeded.current = desktopAppsToShed(shedFrom);
          // The write effect keys on `desktopApps`, which does not change on a
          // box that had no saved list — so nothing would carry the marker to
          // disk. This is the one-shot that makes it run.
          setListWriteTick((n) => n + 1);
        }
        // Merge new built-ins into the saved list so they appear without a
        // factory reset — but only built-ins this box has never been offered
        // (`desktop_apps_known`), so one the owner removed stays removed. The
        // validation, the shed and the migration of a box with no known set
        // are all in `mergeDesktopApps`.
        //
        // The state set here is what reaches the disk: the effect that mirrors
        // `desktopApps` into preferences does the writing, and carries the
        // known set and the shed version on the same write. The decisions
        // travel out on refs because this load effect has empty deps and
        // cannot see `savePreferences`.
        const merged = mergeDesktopApps({
          saved: data.desktop_apps,
          known: data.desktop_apps_known,
          builtIns: BUILT_IN_APP_IDS,
          defaults: DEFAULT_DESKTOP_APPS,
          shed: shedNeeded.current,
          reoffer: new Set(Object.entries(DESKTOP_APPS_REOFFER_BY_VERSION).filter(([version]) => Number(version) > shedFrom).flatMap(([, ids]) => ids)),
        });
        knownApps.current = merged.known;
        if (merged.apps) setDesktopApps(merged.apps);
        // Same one-shot as the shed's: a box whose list the load did not
        // change must still get its known set on disk.
        if (knownSetChanged(data.desktop_apps_known, merged.known)) setListWriteTick((n) => n + 1);
        if (Array.isArray(data.hidden_installed)) setHiddenInstalledApps(data.hidden_installed as string[]);
        if (data.pinned_apps && typeof data.pinned_apps === "object") setPinnedOverrides(data.pinned_apps as Record<string, boolean>);
        if (data.icon_grid && typeof data.icon_grid === "object") {
          const grid = { ...(data.icon_grid as Record<string, { row: number; col: number }>) };
          // A shed app's reserved cell goes with it. This is applied HERE rather
          // than beside the shed above because this assignment runs after it and
          // would otherwise put the empty slot straight back.
          for (const id of shedNeeded.current ?? []) delete grid[`desktop-${id}`];
          setIconPositions(grid);
          setLoadedIconGrid(grid);
        }
        // Open windows are not a preference any more: they are the user's
        // own desktop state, restored by the effect below (TASK-1306). The
        // route brings a box's old `desktop_open_windows` back once.
        // Mascot
        if (data.ui_mascot_hidden) setMascotHidden(true);
        // Chat panel dock state — a docked side panel is a deliberate layout so
        // we still restore it. The FLOATING chat popup, however, must never
        // auto-open on load: it should appear only when the user taps the crab.
        // (We intentionally ignore a persisted `ui_chat_open` here.)
        //
        // Never on a PHONE, though: the panel's geometry is a desktop one
        // (765px anchored to the right edge), so a phone drew it at x=-381 over
        // the whole home screen, with its header — title, new chat, dock, and
        // every way back — off the left edge. The viewport is read here rather
        // than from `isMobile`, whose resize effect may not have run yet when
        // this answer lands.
        if (data.ui_chat_dock_side === "left") setChatDockSide("left");
        const phone = typeof window !== "undefined" && window.innerWidth < 768;
        dockWidthRef.current = Number(data.ui_chat_panel_width) || 0;
        if (!phone && data.ui_chat_panel_width && Number(data.ui_chat_panel_width) > 0) {
          setChatPanelWidth(Number(data.ui_chat_panel_width));
          setChatOpen(true);
        }
        // Auto-open chat once after fresh install (no saved preferences yet)
        if (!data.desktop_apps && !data.wp_id && !kv.get('clawbox-chat-greeted')) {
          kv.set('clawbox-chat-greeted', '1');
          setChatOpen(true);
        }
      })
      .catch(() => { prefsLoaded.current = true; setPrefsRead(true); });
  }, [ownerApis]);

  // ─── Open windows, per user (TASK-1306) ───
  // What was on this user's desktop comes back as it was left: which apps,
  // where and how big, in what order, minimized/maximized/snapped, which one
  // had the focus, and every Terminal tab reattached to the shell it runs on
  // the box. The device keeps it per user (src/lib/desktop-state-client.ts),
  // so every ClawBox user gets their own — owner or not. Read once; nothing is
  // saved until it has been, or an empty desktop would be written over it.
  const desktopSaverRef = useRef<DesktopStateSaver | null>(null);
  const lastSavedAtRef = useRef(0);
  // What is saved already — the desktop as it was just restored. A picture
  // equal to it is not sent: a load changes nothing, and a desktop that came
  // up empty because the device could not be reached must not write that
  // emptiness over the layout the device still holds.
  const lastSavedLayoutRef = useRef<string | null>(null);
  const [desktopRestored, setDesktopRestored] = useState(false);
  useEffect(() => {
    let live = true;
    void loadDesktopState({ whoAmI: () => fetchSessionUser().then((u) => u?.username ?? null) }).then(({ user, state, resend }) => {
      if (!live) return;
      desktopSaverRef.current = createDesktopStateSaver({ user });
      const saved: OpenWindow[] = state
        ? restoreDesktopWindows(state, {
          viewport: { width: window.innerWidth, height: window.innerHeight, shelf: shelfHeight() },
          // A phone shows one window at a time, full screen: the desktop's
          // layout is left as it was saved rather than squeezed onto it.
          clamp: window.innerWidth >= 768,
        })
        : [];
      const { windows: restored, opened: updates } = updatesIntoSettings(saved);
      if (updates) handoffSettingsSection(UPDATES_SECTION);
      lastSavedLayoutRef.current = resend ? null : desktopLayoutKey(snapshotDesktop(restored, { savedAt: 0 }));
      if (restored.length > 0) {
        const n = restored.length;
        const ids = new Set(restored.map((w) => w.id));
        // Anything opened while the state was on its way (a link, the chat)
        // stays, above the restored windows.
        setOpenWindows((prev) => [...restored, ...prev.filter((w) => !ids.has(w.id)).map((w) => ({ ...w, zIndex: w.zIndex + n }))]);
        setNextZIndex((z) => z + n);
        // The top-right bubbles and the chat move up with them: a bubble that
        // arrived first stays over the restored windows, and the order
        // between the bubbles and a chat pressed meanwhile is kept.
        if (noticeSlotRef.current >= DESKTOP_LAYERS.window) {
          noticeSlotRef.current += n;
          setNoticeSlot(noticeSlotRef.current);
        }
        if (chatZIndexRef.current !== null) {
          chatZIndexRef.current += n;
          setChatZIndex(chatZIndexRef.current);
        }
      }
      setDesktopRestored(true);
    });
    return () => { live = false; };
  }, []);
  useEffect(() => {
    const saver = desktopSaverRef.current;
    if (!desktopRestored || !saver) return;
    const savedAt = Math.max(Date.now(), lastSavedAtRef.current + 1);
    const snapshot = snapshotDesktop(openWindows, { savedAt, viewport: { width: window.innerWidth, height: window.innerHeight } });
    const layout = desktopLayoutKey(snapshot);
    if (layout === lastSavedLayoutRef.current) return;
    lastSavedLayoutRef.current = layout;
    lastSavedAtRef.current = savedAt;
    saver.save(snapshot);
  }, [openWindows, desktopRestored]);
  // A save still settling when the page goes away (F5, a closed tab, a phone
  // putting the browser away) is sent at once, as a request that outlives it.
  useEffect(() => {
    const flush = () => desktopSaverRef.current?.flush();
    const onVisibility = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
      flush();
    };
  }, []);

  // The desktop shelf's ClawKeep shield: one verdict, shared with the ClawKeep
  // card and the `backup_status` tool, and re-judged on a clock of its own so
  // it keeps ageing when the box stops answering. See the hook.
  const {
    protection: clawkeepProtection,
    unconfigured: clawkeepUnconfigured,
    busy: clawkeepBusy,
    restoring: clawkeepRestoring,
    refusal: clawkeepRefusal,
    repairRunning: clawkeepRepairRunning,
  } = useClawkeepShieldStatus(boxApis);

  // Memoized with the wallpaper layers below, which take it as a dependency.
  const wpFitStyle = useMemo<React.CSSProperties>(() => (wpFit === "fill"
    ? { backgroundSize: "cover", backgroundPosition: "center", backgroundRepeat: "no-repeat" }
    : wpFit === "fit"
    ? { backgroundSize: "contain", backgroundPosition: "center", backgroundRepeat: "no-repeat" }
    : { backgroundSize: "auto", backgroundPosition: "center", backgroundRepeat: "no-repeat" }), [wpFit]);
  const CUSTOM_WPS_KEY = "clawbox-custom-wallpapers";
  const [customWallpapers, setCustomWallpapersState] = useState<string[]>([]);
  // Mirrored so the writers below can compute the next list without a
  // functional updater. The upload and the delete used to do their localStorage
  // write and their sibling `setWallpaperId` from INSIDE one, which React may
  // run twice.
  //
  // EVERY writer advances the ref itself, before its state update — including
  // the loader below, which is why there is no mirroring effect. An effect
  // would have left a window one paint wide between the load committing and the
  // ref catching up, and a delete dispatched inside it would compute
  // `[].filter(…)` and write an empty list over every saved wallpaper.
  //
  // The raw setter is renamed out of reach and all three writers go through
  // `applyCustomWallpapers` — the two that CHANGE the list by way of
  // `storeCustomWallpapers`, which stores it first — so a fourth cannot advance
  // the state while leaving the mirror behind. A mirror kept in step by convention is an invisible LOST
  // write, and the purity rule cannot see one: it reports side effects INSIDE
  // an updater, never a missing ref advance outside one.
  // What a box with nothing showable selected PAINTS — this edition's own art,
  // or the neutral one while the edition is unknown — against what it may
  // WRITE, which is null until the device has named an edition. Both rules live
  // in one module now; see the note on `persistableDefaultWallpaperId` there.
  const persistableFallbackWallpaperId = brandWallpaperId(wallpaperHarness);
  // The fallback below has to be able to tell "no custom wallpapers" from "not
  // read yet": an empty initial state puts every `custom-<n>` out of range, so
  // without this a perfectly good selection flashes the default on every load.
  const [customWallpapersLoaded, setCustomWallpapersLoaded] = useState(false);
  const customWallpapersRef = useRef<string[]>([]);
  const applyCustomWallpapers = useCallback((next: string[]) => {
    customWallpapersRef.current = next;
    setCustomWallpapersState(next);
  }, []);
  // The STORED list is the OUTCOME of an upload or a delete, so it is written
  // first and its failure is the whole operation's.
  //
  // It is what the next load paints, and `wp_id` — box-wide, in SQLite — is a
  // position into it. Moving the state and the id over a list that never
  // actually changed (site data blocked, a locked-down profile, quota) leaves
  // the three disagreeing and a DIFFERENT picture on screen after a reload,
  // with nothing said. So the operation simply does not happen and the owner
  // is told why. The same rule is in src/app/app/[id]/page.tsx.
  const storeCustomWallpapers = useCallback((next: string[], failure: string) => {
    try {
      localStorage.setItem(CUSTOM_WPS_KEY, JSON.stringify(next));
    } catch {
      window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { message: failure } }));
      return false;
    }
    applyCustomWallpapers(next);
    return true;
  }, [applyCustomWallpapers]);
  // Wallpapers are large base64 blobs — keep in localStorage to avoid
  // bloating the KV JSON file that gets read/written on every state save.
  useEffect(() => {
    try {
      const saved = localStorage.getItem(CUSTOM_WPS_KEY);
      if (saved) {
        // Whatever is under this key is not necessarily a list: another tab,
        // an older build, a hand-edited profile. A non-array reached the grid
        // as `.map is not a function` — the standalone route already checks,
        // and the two read the same key.
        const parsed: unknown = JSON.parse(saved);
        if (Array.isArray(parsed)) applyCustomWallpapers(parsed as string[]);
      }
    } catch {}
    setCustomWallpapersLoaded(true);
  }, [applyCustomWallpapers]);
  // What is PAINTED, which is not always what the box holds.
  //
  // `wp_id` is box-wide (SQLite, read by every browser that opens the desktop)
  // while the pictures are per-browser `localStorage`. So a `custom-<n>` this
  // browser cannot answer is not a wrong selection to be repaired — it is
  // almost always ANOTHER browser's, still resolving perfectly on the laptop
  // that chose it. This browser has no standing to overwrite it: healing it
  // box-wide would mean the box's own screen, or a phone, silently destroying
  // the owner's wallpaper by being opened.
  //
  // So the fallback lives here, in the render, and nowhere else. `wallpaperId`
  // — the value the debounced write sends — only ever changes on an explicit
  // choice: picking a tile, uploading, or deleting the picture in use.
  //
  // A third unshowable case sits beside the two the resolver knows: a slot
  // that EXISTS but does not hold a picture — a text file an older build let
  // through the Upload tile, or one that does not decode. It painted a black
  // desktop; it paints the default instead, and like the others it is healed
  // in the render and never written (src/lib/wallpaper-image.ts).
  const savedCustomIdx = wallpaperId === null ? null : customWallpaperIndex(wallpaperId);
  const savedCustomWp = savedCustomIdx === null ? undefined : customWallpapers[savedCustomIdx];
  const savedCustomUndecodable = useUndecodableImage(savedCustomWp);
  const renderedWallpaperId = savedCustomWp !== undefined && !isShowableCustomWallpaper(savedCustomWp, savedCustomUndecodable)
    ? defaultWallpaperId(wallpaperHarness)
    : resolveRenderedWallpaperId(
      wallpaperId,
      wallpaperHarness,
      customWallpapersLoaded ? customWallpapers.length : null,
    );
  const currentWallpaper = wallpapers.find(w => w.id === renderedWallpaperId) || wallpapers[0];
  // The strength the picture is painted at and the slider shows: the saved
  // value, else the wallpaper's own default (an uploaded picture has none —
  // `currentWallpaper` is only the list's first entry then, not the picture
  // on screen, which is why the id is resolved again rather than reused).
  const paintedWpOpacity = paintedWallpaperOpacity(wpOpacity, renderedWallpaperId, wallpapers);
  // The desktop wallpaper — once per monitor over a row of monitors, so each
  // shows the whole picture rather than a slice — built only when what it
  // draws changes. An uploaded picture is a data URL of up to several MB, and
  // rebuilt inline on every desktop render React compared its `url(…)` with
  // the previous render's equal copy character by character, once per screen.
  const wallpaperLayers = useMemo(() => {
    const customIdx = customWallpaperIndex(renderedWallpaperId);
    const customWp = customIdx === null ? undefined : customWallpapers[customIdx];
    const layers = customWp ? (
      <>
        <div className="absolute inset-0 z-0 pointer-events-none" style={{ backgroundColor: wpBgColor }} />
        <div className="absolute inset-0 z-0 pointer-events-none" style={{ backgroundImage: `url(${customWp})`, ...wpFitStyle, opacity: paintedWpOpacity / 100 }} />
      </>
    ) : currentWallpaper.image ? (
      <>
        <div className="absolute inset-0 z-0 pointer-events-none" style={{ backgroundColor: wpBgColor }} />
        <div className="absolute inset-0 z-0 pointer-events-none" style={{ backgroundImage: `url(${currentWallpaper.image})`, ...wpFitStyle, opacity: paintedWpOpacity / 100 }} />
      </>
    ) : (
      <>
        <div className={`absolute inset-0 ${currentWallpaper.gradient} z-0 pointer-events-none`} />
        {currentWallpaper.stars && <div className="absolute inset-0 bg-stars z-0 pointer-events-none" />}
        {currentWallpaper.nebula && <div className="absolute inset-0 bg-nebula z-0 pointer-events-none" />}
      </>
    );
    return deskScreens
      ? deskScreens.map((sc) => (
        <div key={sc.id} data-testid="desktop-wallpaper-screen" className="absolute z-0 overflow-hidden pointer-events-none" style={{ left: sc.x, top: sc.y, width: sc.width, height: sc.height }}>
          {layers}
        </div>
      ))
      : layers;
  }, [renderedWallpaperId, customWallpapers, currentWallpaper, wpBgColor, wpFitStyle, paintedWpOpacity, deskScreens]);
  const wallpaperInputRef = useRef<HTMLInputElement>(null);
  const handleWallpaperUpload = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = "";
    // `accept="image/*"` is a hint the picker's "All files" filter walks past,
    // so the file is checked here: declared as an image AND decoded by the
    // browser. A text file used to be stored and selected, and the desktop
    // went black (src/lib/wallpaper-image.ts).
    void readWallpaperFile(file).then((dataUrl) => {
      if (dataUrl === null) {
        window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { message: t("settings.wallpaperNotImage") } }));
        return;
      }
      // Computed from the ref, not from inside a `setCustomWallpapers` updater.
      // React may run an updater twice, and this one wrote localStorage and
      // called two other setters from inside it — the side-effect-in-an-updater
      // shape TASK-703 removes from the chat surfaces. Idempotent today, which
      // is exactly why it would go unnoticed.
      const next = [...customWallpapersRef.current, dataUrl];
      // `applyCustomWallpapers` advances the ref synchronously with the write,
      // rather than a mirroring effect doing it after the commit: two uploads
      // (or an upload and a delete) can both run before React commits, and both
      // would otherwise read the same list and the second would discard the
      // first — from the state AND from localStorage.
      // Nothing was stored, so there is no picture to select: showing it and
      // pointing the box-wide `wp_id` at it would put a slot on the card that
      // the next load cannot paint.
      if (!storeCustomWallpapers(next, "Could not save that wallpaper — this browser is not letting the page store them.")) return;
      setWallpaperId(customWallpaperId(next.length - 1));
      setWpOpacity(100);
    });
  }, [storeCustomWallpapers, t]);

  // ─── Chat (mascot click toggles chat popup) ───
  const [chatOpen, setChatOpen] = useState(false);
  // The shelf's voice button, as the chat says it stands (ChatPopup's onVoiceState).
  const [chatVoice, setChatVoice] = useState<"ready" | "recording" | null>(null);
  const [recentsOpen, setRecentsOpen] = useState(false);
  const [chatPanelWidth, setChatPanelWidth] = useState(0);
  // The docked chat is split in two, as ChatPopup draws it now (TASK-4007).
  const [chatSplitShown, setChatSplitShown] = useState(false);
  // The edge the chat docks to (TASK-3648), remembered as `ui_chat_dock_side`.
  const [chatDockSide, setChatDockSide] = useState<"left" | "right">("right");
  const [mascotX, setMascotX] = useState(85);
  const handleChatPanelModeChange = useCallback((panelWidth: number) => setChatPanelWidth(panelWidth), []);
  // Stable, so the memo() on ChatPopup and on the Mascot holds: written inline
  // in the JSX they were new functions on every desktop render, and both
  // re-rendered with it — the chat with its whole transcript.
  const closeChat = useCallback(() => setChatOpen(false), []);
  const handleMascotTap = useCallback((x?: number) => {
    if (x !== undefined) setMascotX(x);
    setChatOpen((prev) => !prev);
  }, []);

  // ─── Where the floating chat stands among the windows ───
  //
  // It used to stand above all of them, always (a constant 10010 against a
  // window's 100-and-up): a window opened while the chat was up had its
  // minimize, maximize and close buttons underneath the popup, and the only way
  // to reach them was to close the chat. So the floating chat draws from the
  // SAME focus counter the windows do — open it or click in it and it comes to
  // the front, focus a window and that window does. The docked panel is not
  // part of this: windows reserve its strip instead of overlapping it, and it
  // keeps DESKTOP_LAYERS.chat (see ChatPopup's `floatingZIndex`).
  const [chatZIndex, setChatZIndex] = useState<number>(DESKTOP_LAYERS.window);
  // null until the chat has taken a layer of its own: a chat that has never
  // been raised must not be mistaken for one sitting on the counter's last
  // value, or it would open UNDER the window that took that value.
  const chatZIndexRef = useRef<number | null>(null);
  const raiseChat = useCallback(() => {
    const next = nextZIndexRef.current;
    // Already the top surface. Without this, every pointer press inside the
    // chat — every keystroke's click, every scroll grab — would spin the
    // counter and re-render the whole desktop.
    if (chatZIndexRef.current === next - 1) return;
    // Advanced on the ref as well as in state, the way the wallpaper list is:
    // two raises in one tick would otherwise both read the pre-commit value and
    // the second would land on the same layer as the first.
    chatZIndexRef.current = next;
    nextZIndexRef.current = next + 1;
    setChatZIndex(next);
    setNextZIndex(next + 1);
  }, []);

  // ─── Chat tabs in windows of their own (TASK-3648) ───
  //
  // Each is the chat again, bound to one tab's session, and floats among the
  // windows on the same focus counter as the chat. Closing one closes only the
  // window: the tab stays on the chat's strip, which is also what a reload
  // brings back. The list is mirrored in a ref, the way the chat's own layer
  // is, so a press inside a window that is already on top does not spin the
  // counter and re-render the desktop.
  const [chatWindows, setChatWindows] = useState<ChatTabWindowEntry[]>([]);
  const replySuggestions = useBoxReplySuggestions(chatOpen, chatWindows.length);
  const chatWindowsRef = useRef<ChatTabWindowEntry[]>([]);
  const raiseChatWindow = useCallback((session: string) => {
    const next = nextZIndexRef.current;
    if (!chatWindowsRef.current.some((w) => w.session === session && w.zIndex !== next - 1)) return;
    nextZIndexRef.current = next + 1;
    setNextZIndex(next + 1);
    chatWindowsRef.current = chatWindowsRef.current.map((w) => (w.session === session ? { ...w, zIndex: next } : w));
    setChatWindows(chatWindowsRef.current);
  }, []);
  const openChatWindow = useCallback((session: string, title: string, at: { x: number; y: number } | null, install?: RoleTabInstall) => {
    // A tab that already has its window gets that window to the front.
    if (chatWindowsRef.current.some((w) => w.session === session)) {
      raiseChatWindow(session);
      return;
    }
    // Cascaded off a window the chat already opened at the same spot, so the
    // new one does not land exactly over it.
    let place = at;
    while (place && chatWindowsRef.current.some((w) => w.at?.x === place?.x && w.at?.y === place?.y)) {
      place = { x: place.x + 32, y: place.y + 32 };
    }
    const next = nextZIndexRef.current;
    nextZIndexRef.current = next + 1;
    setNextZIndex(next + 1);
    chatWindowsRef.current = [...chatWindowsRef.current, { session, title, at: place, install, zIndex: next }];
    setChatWindows(chatWindowsRef.current);
  }, [raiseChatWindow]);
  const closeChatWindow = useCallback((session: string) => {
    chatWindowsRef.current = chatWindowsRef.current.filter((w) => w.session !== session);
    setChatWindows(chatWindowsRef.current);
  }, []);
  // The tabs that have a window: the chat's strip marks them and takes the owner there.
  // A window handed back (its "Back to main chat", or its header dropped on the
  // chat's strip): the window goes, and the chat opens on that tab with the
  // composer the window had. `seq` makes the same tab asked twice two requests.
  const [chatOpenTab, setChatOpenTab] = useState<{ key: string; seq: number } | null>(null);
  const backToMainChat = useCallback((session: string) => {
    closeChatWindow(session);
    setChatOpen(true);
    raiseChat();
    setChatOpenTab((prev) => ({ key: session, seq: (prev?.seq ?? 0) + 1 }));
  }, [closeChatWindow, raiseChat]);
  const chatWindowKey = chatWindows.map((w) => w.session).join("\n");
  const chatWindowSessions = useMemo(() => (chatWindowKey ? chatWindowKey.split("\n") : []), [chatWindowKey]);

  // ─── Where the top-right notice column stands among them ───
  //
  // The column is pinned to the corner, where the chat — docked, floating or
  // full-screen on a phone — overlaps it; it used to step aside instead, and
  // jumped about every time the chat was opened, docked, resized or moved. Now
  // it is a peer in the same focus order (src/lib/notice-layer.ts): a new
  // bubble, or a press or hover on one, takes a slot from the counter above;
  // a press on the chat, a window or a pop-out takes a later one and stands in
  // front of the bubbles until they are raised again.
  // Starts below the counter: the column takes a slot of its own with its
  // first bubble (a window restored after that moves up past it).
  const [noticeSlot, setNoticeSlot] = useState<number>(DESKTOP_LAYERS.window - 1);
  const noticeSlotRef = useRef<number>(DESKTOP_LAYERS.window - 1);
  // Pop-outs stand in a band of their own, outside the counter.
  const [popoutOverNotices, setPopoutOverNotices] = useState(false);
  const popoutOverNoticesRef = useRef(false);
  const noticesOnTop = useCallback(
    () => !popoutOverNoticesRef.current
      && noticeSlotRef.current >= DESKTOP_LAYERS.window
      && noticeSlotRef.current === nextZIndexRef.current - 1,
    [],
  );
  const raiseNotices = useCallback(() => {
    // Already in front: every hover over a bubble lands here, and must not
    // spin the counter and re-render the desktop.
    if (noticesOnTop()) return;
    const next = nextZIndexRef.current;
    noticeSlotRef.current = next;
    nextZIndexRef.current = next + 1;
    popoutOverNoticesRef.current = false;
    setNoticeSlot(next);
    setPopoutOverNotices(false);
    setNextZIndex(next + 1);
  }, [noticesOnTop]);
  useEffect(() => onPopoutPress(() => {
    if (popoutOverNoticesRef.current) return;
    popoutOverNoticesRef.current = true;
    setPopoutOverNotices(true);
  }), []);

  // The column's element: whether a bubble is drawn in it at all.
  const noticeColumnRef = useRef<HTMLDivElement>(null);

  // Opening the chat puts it in front of whatever was focused before it — but
  // not of the bubbles: they stay over the chat until the owner presses it
  // (on a phone, until the full-screen chat is tapped). An empty column takes
  // no slot: it would only leave the window in front one press short of it.
  useEffect(() => {
    if (!chatOpen) return;
    const bubblesWereOnTop = noticesOnTop() && Boolean(noticeColumnRef.current?.firstElementChild);
    raiseChat();
    if (bubblesWereOnTop) raiseNotices();
  }, [chatOpen, raiseChat, noticesOnTop, raiseNotices]);

  // Open chat on skill-install, fix-error or handed-over-message events so
  // the user can watch the agent's response.
  useEffect(() => {
    const handler = (e: Event) => {
      setChatOpen(true);
      setRecentsOpen(false);
      // Settings' Fix: an open chat may stand behind the window it was clicked in.
      if ((e as CustomEvent<Partial<ChatMessageDetail> | undefined>).detail?.keep) raiseChat();
    };
    window.addEventListener(SKILL_CHANGE_EVENT, handler);
    window.addEventListener(FIX_ERROR_EVENT, handler);
    window.addEventListener(CHAT_MESSAGE_EVENT, handler);
    // NOT on NEW_APP_EVENT: the Create planner is a window of its own
    // (ChatPopup draws it with the conversation closed), and the chat opens
    // when the planner hands it the message (CHAT_MESSAGE_EVENT, above).
    // "Message in chat" on a run's page: the popup opens and ChatPopup puts
    // the draft in the composer, unsent.
    window.addEventListener(OPEN_CHAT_EVENT, handler);
    return () => {
      window.removeEventListener(SKILL_CHANGE_EVENT, handler);
      window.removeEventListener(FIX_ERROR_EVENT, handler);
      window.removeEventListener(CHAT_MESSAGE_EVENT, handler);
      window.removeEventListener(OPEN_CHAT_EVENT, handler);
    };
  }, [raiseChat]);
  // Clawdle's Ask in chat: the popup opens ON TOP of the window the picture
  // came from (an open chat stayed behind it), and ChatPopup attaches it, unsent.
  useEffect(() => {
    const handler = () => { setChatOpen(true); setRecentsOpen(false); raiseChat(); };
    window.addEventListener(CHAT_ATTACH_EVENT, handler);
    // The wake phrase: the call belongs to a chat, so that one opens and starts it.
    window.addEventListener(CALL_REQUEST_EVENT, handler);
    return () => {
      window.removeEventListener(CHAT_ATTACH_EVENT, handler);
      window.removeEventListener(CALL_REQUEST_EVENT, handler);
    };
  }, [raiseChat]);
  // An agent role's "Chat with" in the store (TASK-3711): the chat opens on top
  // of the store, and ChatPopup opens the role's tab with its first task in
  // the composer, unsent. Taken (preventDefault), so the store knows a chat
  // answered — the standalone store page has none. Only while ChatPopup is
  // mounted (the condition it is drawn under below): before that nothing
  // takes the request, and the store shows its hint instead.
  const roleChatMounted = ownerApis && settledSessionUser !== undefined;
  useEffect(() => {
    if (!roleChatMounted) return;
    const handler = (event: Event) => { event.preventDefault(); setChatOpen(true); setRecentsOpen(false); raiseChat(); };
    window.addEventListener(OPEN_AGENT_ROLE_CHAT_EVENT, handler);
    return () => window.removeEventListener(OPEN_AGENT_ROLE_CHAT_EVENT, handler);
  }, [raiseChat, roleChatMounted]);

  // Chat-first on a phone and in the installed home-screen app: the page lands
  // in the chat, with the desktop one tap behind it (the chat's Desktop button,
  // the Android back gesture). Once per page load, so closing the chat to reach
  // the desktop sticks until the next launch. The desktop on a big screen with
  // a mouse is unchanged — see src/lib/mobile-chat-first.ts.
  useEffect(() => {
    if (shouldOpenChatFirst(readChatFirstEnvironment(window))) setChatOpen(true);
  }, []);

  // A non-owner who opened one of the owner's pages was sent here by the
  // middleware with `?notice=owner-only` (src/lib/non-owner-scope.ts): say why,
  // once, and take the notice out of the address so a reload does not repeat
  // it. Waits for the desktop to be drawn (ToastHost mounts with it) and for
  // the locale's copy (`t` answers the key itself until translations load).
  const ownerOnlyNoticeShown = useRef(false);
  useEffect(() => {
    if (ownerOnlyNoticeShown.current || !setupChecked || setupRequired) return;
    const url = new URL(window.location.href);
    // `?notice=paired`: a phone just paired by QR code (TASK-3703) is invited
    // to add the box to its home screen.
    const notice = url.searchParams.get("notice");
    const key = notice === OWNER_ONLY_NOTICE ? "users.ownerOnlyPage" : notice === "paired" ? "remoteControl.pair.addToHomeScreen" : null;
    if (!key) return;
    const message = t(key);
    if (message === key) return;
    ownerOnlyNoticeShown.current = true;
    url.searchParams.delete("notice");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { message } }));
  }, [t, setupChecked, setupRequired]);

  // ─── Mascot visibility ───
  const [mascotHidden, setMascotHidden] = useState(false);
  useEffect(() => {
    const onShow = () => setMascotHidden(false);
    const onHide = () => setMascotHidden(true);
    window.addEventListener("clawbox-show-mascot", onShow);
    window.addEventListener("clawbox-hide-mascot", onHide);
    return () => { window.removeEventListener("clawbox-show-mascot", onShow); window.removeEventListener("clawbox-hide-mascot", onHide); };
  }, []);

  // ─── Desktop icon grid + mobile detection (single resize listener) ───
  // `rowsPerColumn` lives in this state — not read ad hoc inside the layout
  // function — so that a change in viewport HEIGHT reflows the icons too. It
  // used to be sampled from window.innerHeight at arrange time while only the
  // column count (a width derivative) could trigger an arrange, so shrinking a
  // window vertically left the icons laid out for the old height.
  // `portrait` and `pageRows`: the phone held upright draws its home screen as
  // pages of `pageRows` rows (TASK-3386, src/lib/phone-home-pages.ts).
  // `tabletChat`: the tablet layout's docked chat width (TASK-3705,
  // `chooseDeviceLayout`), 0 on the phone and the desktop.
  const [gridDims, setGridDims] = useState({ cols: 10, cellW: 100, mobile: false, rowsPerColumn: 6, portrait: false, pageRows: 6, tabletChat: 0 });
  // The kiosk bar's room above the icons, and a trial box's banner's (0 without either).
  const kioskIconReserve = kioskBarInset + trialBannerInset;
  // While the phone's home screen is behind the full-screen chat or an app
  // (`homeCovered`, below) a new height is the keyboard's or the address
  // bar's, and must not lay the icons out again under them.
  const homeCoveredRef = useRef(false);
  const measureGridRef = useRef<() => void>(() => {});
  // On a phone icons travel to their cells only once one has been picked up:
  // a grid laid out anew (the page loading, the phone turned) is just there.
  const [iconsTravel, setIconsTravel] = useState(false);
  useEffect(() => {
    let laidOutFor = 0;
    // The pointer is half of the tablet's rule: a convertible that loses its
    // keyboard becomes one without a resize.
    const coarse = typeof window.matchMedia === "function" ? window.matchMedia("(pointer: coarse)") : null;
    const update = () => {
      // The icons live on the main monitor (the viewport with one screen).
      const area = mainScreen();
      const w = area.width;
      if (homeCoveredRef.current && w === laidOutFor) return;
      laidOutFor = w;
      const cellW = w < 500 ? 85 : 100;
      const cols = Math.max(3, Math.floor(w / cellW));
      // On the laptop's kiosk the rows fit under the kiosk bar.
      const rowsPerColumn = Math.max(1, Math.floor((area.height - TASKBAR_RESERVE - kioskIconReserve) / CELL_H));
      const portrait = isPhonePortrait(w, area.height);
      const pageRows = phonePageRows(area.height, PHONE_HOME_TOP_PX + kioskIconReserve, CELL_H);
      const tabletChat = chooseDeviceLayout({ width: w, coarsePointer: coarse?.matches === true }) === "tablet" ? tabletChatPanelWidth(w) : 0;
      setGridDims((prev) =>
        prev.cols === cols && prev.cellW === cellW && prev.mobile === w < 768 && prev.rowsPerColumn === rowsPerColumn && prev.portrait === portrait && prev.pageRows === pageRows && prev.tabletChat === tabletChat
          ? prev
          : { cols, cellW, mobile: w < 768, rowsPerColumn, portrait, pageRows, tabletChat },
      );
    };
    update();
    measureGridRef.current = update;
    window.addEventListener("resize", update);
    coarse?.addEventListener?.("change", update);
    return () => {
      window.removeEventListener("resize", update);
      coarse?.removeEventListener?.("change", update);
    };
  }, [kioskIconReserve, deskScreens]);
  const GRID_COLS = gridDims.cols;
  const isMobile = gridDims.mobile;
  // The tablet (TASK-3705): this desktop, with the chat docked beside it at
  // `tabletChatWidth` while it is open, and finger-sized targets (globals.css).
  // On the windows' lattice, like the desktop's own dock (`dockedChatWidth`).
  const tabletChatWidth = dockedChatWidth(gridDims.tabletChat, false);
  const isTablet = tabletChatWidth > 0;
  // Read by the dock-width write, which a layout change alone must not run.
  const deviceLayout: DeviceLayout = isMobile ? "phone" : isTablet ? "tablet" : "desktop";
  const deviceLayoutRef = useRef(deviceLayout);
  useLayoutEffect(() => {
    deviceLayoutRef.current = deviceLayout;
  }, [deviceLayout]);
  // The phone held upright (TASK-3386): its home screen is every app, on pages.
  const phonePortrait = isMobile && gridDims.portrait;
  const phonePageRowCount = gridDims.pageRows;
  // …and no launcher: one left open in landscape closes as the phone turns.
  useEffect(() => {
    if (phonePortrait) setLauncherOpen(false);
  }, [phonePortrait]);
  // Upright on a phone the chat's last state is where the next upright load
  // lands (TASK-3386, src/lib/mobile-chat-first.ts): closed, the home screen;
  // open, the chat. Changes only — the first render's closed chat is nobody's
  // choice — and upright only: a landscape load that opens the chat by itself
  // does not undo a choice made upright.
  const chatOpenSeen = useRef<boolean | null>(null);
  useEffect(() => {
    const was = chatOpenSeen.current;
    chatOpenSeen.current = chatOpen;
    if (was === null || was === chatOpen || !phonePortrait) return;
    rememberPhoneChatClosed(!chatOpen);
  }, [chatOpen, phonePortrait]);
  const GRID_ROWS = 6;
  const CELL_W = gridDims.cellW;

  // What the docked chat actually occupies: its width, flush at full height
  // (TASK-4007), PLUS the gap it floats in while it is split in two, so a
  // maximized window meets the panel instead of sliding under it and showing
  // through it. Derived rather than folded into `chatPanelWidth`, because that
  // value is persisted and handed straight back to the chat as
  // `initialPanelWidth` — adding the gap there would widen the panel by one gap
  // on every reload.
  //
  // Zero on a PHONE, whatever the stored width says: the panel is a desktop
  // layout and a phone draws the chat full-screen instead (see `panelMode` in
  // ChatPopup), so reserving a 771px strip on a 390px screen would push the
  // notice column off the left edge and inset a mascot that is not drawn. It
  // is only the reservation that is dropped — the width itself is kept, so
  // widening the window back docks the chat where it was. Read from `isMobile`
  // rather than measured here, so the whole desktop changes its mind at one
  // width.
  // Over a row of monitors the strip is the width the chat is DRAWN at, held to
  // the main monitor (`dockedChatWidth`); the owner's width is what persists.
  // A TABLET's strip is its layout's: the chat's width while it is open,
  // whatever the owner's own dock says (ChatPopup's `tabletPanelWidth`).
  const chatPanelGap = chatSplitShown ? DESKTOP_GAP : edgeGap();
  const chatPanelInset = isTablet
    ? (chatOpen ? tabletChatWidth + chatPanelGap : 0)
    : !isMobile && chatPanelWidth > 0 ? dockedChatWidth(chatPanelWidth, deskScreens !== null) + chatPanelGap : 0;
  // Reserved on the side the chat is docked to (TASK-3648).
  const chatRightInset = chatDockSide === "left" ? 0 : chatPanelInset;
  const chatLeftInset = chatDockSide === "left" ? chatPanelInset : 0;
  // The pop-out windows' share of the same: they are opened by the chat and the apps, not from here.
  const popoutInsets = useMemo(() => ({ left: chatLeftInset, right: chatRightInset }), [chatLeftInset, chatRightInset]);
  // The new look (TASK-3907) leaves the desktop to a docked chat: the mascot is away while the chat stands in
  // its strip, and until the saved layout says whether it does. A docked chat that is closed holds no strip.
  const mascotAway = newLook && (!prefsRead || (chatOpen && chatPanelInset > 0));
  const [iconPositions, setIconPositions] = useState<IconLayout>({});
  const [draggingIcon, setDraggingIcon] = useState<string | null>(null);
  const [dragPos, setDragPos] = useState<{ x: number; y: number } | null>(null);
  // `folder`: letting go puts the icon in a folder with who stands there.
  const [dragGhost, setDragGhost] = useState<{ row: number; col: number; folder?: boolean } | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  // The phone's own cells (TASK-3302): this browser's, per user, never
  // `icon_grid` — see src/lib/phone-icon-grid.ts. Null draws the dense layout.
  // Read from storage until a drop or "Arrange icons" sets them for that user.
  const phoneCellsUser = settledSessionUser?.username ?? null;
  const [phoneCellsSet, setPhoneCellsSet] = useState<{ user: string | null; cells: PhoneIconCells | null } | null>(null);
  const phoneCells = useMemo(
    () => (phoneCellsSet && phoneCellsSet.user === phoneCellsUser ? phoneCellsSet.cells : phoneCellsUser ? readPhoneCells(phoneCellsUser) : null),
    [phoneCellsSet, phoneCellsUser],
  );
  const setPhoneCells = useCallback((cells: PhoneIconCells | null) => setPhoneCellsSet({ user: phoneCellsUser, cells }), [phoneCellsUser]);
  const keepPhoneCells = useCallback((cells: PhoneIconCells) => {
    setPhoneCells(cells);
    if (phoneCellsUser) writePhoneCells(phoneCellsUser, cells);
  }, [phoneCellsUser, setPhoneCells]);
  // The folder open over the phone's home screen (TASK-3950): `out` while a
  // finger carries an app out of it, `rename` with its name ready to be typed.
  const [folderOpen, setFolderOpen] = useState<{ id: string; out?: boolean; rename?: boolean } | null>(null);
  const folderPanelRef = useRef<HTMLDivElement>(null);

  // ─── Preference writes (per key, debounced, after all state is declared) ───
  // See usePreferenceWriter for why these are separate and why installed_apps
  // and installed_meta are not among them.
  const savePreferences = usePreferenceWriter(prefsLoaded);
  useEffect(() => {
    // `wp_id` is left OUT while nothing has chosen one. The rest of the card is
    // still the owner's to change: a box whose edition never resolved must be
    // able to set its fit and opacity, and must not have a wallpaper picked for
    // it box-wide by the browser that happened to open first. One slot for both
    // shapes, so the transition does not cost a second POST. `wp_opacity` is
    // left out the same way while the box holds none: the wallpaper's own
    // default is painted, never persisted.
    const appearance = {
      wp_fit: wpFit,
      wp_bg_color: wpBgColor,
      ...(wpOpacity === null ? {} : { wp_opacity: wpOpacity }),
    };
    savePreferences(
      wallpaperId === null ? appearance : { ...appearance, wp_id: wallpaperId },
      "appearance",
    );
  }, [wallpaperId, wpFit, wpBgColor, wpOpacity, savePreferences]);
  // `wp_live` on its own, only when it changes: inside the appearance write a
  // tab holding a stale choice would send it back with an unrelated change
  // (opacity) and turn a wallpaper another tab switched Off on again.
  useEffect(() => {
    if (liveWallpaper !== null) savePreferences({ wp_live: liveWallpaper });
  }, [liveWallpaper, savePreferences]);
  useEffect(() => {
    // The shed's version rides along with the list it changed, in ONE write:
    // a second effect on the same dependency would cost a second POST on every
    // first load that sheds, and the two must not be able to land apart — a box
    // that shed its icons without recording the version would shed them again.
    // STICKY, not consumed. The write is debounced by 500 ms and shares one slot
    // with every later `desktop_apps` write, so a replacement queued inside that
    // window cancels the pending one — and if the marker had been consumed by
    // then, the payload that actually reaches the disk carries no version and
    // the next load sheds the app the owner just restored. Carrying it on every
    // write for the life of the page is idempotent (same value each time) and
    // cannot lose the race.
    if (shedNeeded.current !== null) {
      shedRecorded.current = true;
      shedNeeded.current = null;
    }
    // The known set rides along for the same reason: written apart, a list
    // that dropped a removed icon could land without the set that says the
    // icon was already offered.
    const known = knownApps.current ? { desktop_apps_known: knownApps.current } : {};
    savePreferences(
      shedRecorded.current
        ? { desktop_apps: desktopApps, desktop_apps_shed: DESKTOP_APPS_SHED_VERSION, ...known }
        : { desktop_apps: desktopApps, ...known },
      // An EXPLICIT slot, because this body has two shapes: without one the slot
      // key is the field names, so the shed write and every later plain write
      // would debounce in separate slots and could both be in flight. The
      // appearance write above carries an explicit slot for the same reason.
      "desktop_apps",
    );
  }, [desktopApps, listWriteTick, savePreferences]);
  useEffect(() => { savePreferences({ hidden_installed: hiddenInstalledApps }); }, [hiddenInstalledApps, savePreferences]);
  useEffect(() => { savePreferences({ pinned_apps: pinnedOverrides }); }, [pinnedOverrides, savePreferences]);
  useEffect(() => { savePreferences({ ui_mascot_hidden: mascotHidden ? 1 : 0 }); }, [mascotHidden, savePreferences]);
  // The dock width the desktop restores is the last one the chat had while it
  // was OPEN. ChatPopup leaves panel mode whenever it closes — the X, Escape, a
  // tap on the crab — and reports a width of 0 on the way out; persisting that
  // zero threw the docked layout away, so the panel came back on one reload and
  // was gone on the next. Closing a docked chat is not undocking it. A 0 while
  // the chat is OPEN is the dock button, and that one is saved.
  // Not on a TABLET or a PHONE (TASK-3705, `keptDesktopDockWidth`): a chat
  // opened there — after a desktop dock was closed, `chatPanelWidth` 0 —
  // keeps the owner's desktop width as it was. The layout is read through a
  // ref, so a layout change alone (a rotation, a resize) writes nothing.
  useEffect(() => {
    dockWidthRef.current = keptDesktopDockWidth(dockWidthRef.current, { chatOpen, layout: deviceLayoutRef.current, panelWidth: chatPanelWidth });
    savePreferences({ ui_chat_panel_width: dockWidthRef.current, ui_chat_open: chatOpen ? 1 : 0 });
  }, [chatPanelWidth, chatOpen, savePreferences]);
  useEffect(() => { savePreferences({ ui_chat_dock_side: chatDockSide }); }, [chatDockSide, savePreferences]);

  // ─── Marquee selection ───
  // Lazy, so a render does not build a Set only to throw it away.
  const [selectedIcons, setSelectedIcons] = useState<Set<string>>(() => new Set());
  // Whether the rubber band is on screen — its rect is NOT state. It changes on
  // every pointer move, and as state of this component each move rebuilt the
  // whole desktop (every window and its app, the chat) to move one outline.
  // The box is drawn by writing its style straight onto the element instead
  // (`paintMarquee`), the way a dragged window moves.
  const [marqueeShown, setMarqueeShown] = useState(false);
  const marqueeBoxRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null);
  const marqueeElRef = useRef<HTMLDivElement | null>(null);
  const paintMarquee = useCallback((el: HTMLDivElement) => {
    const box = marqueeBoxRef.current;
    if (!box) return;
    el.style.left = `${box.left}px`;
    el.style.top = `${box.top}px`;
    el.style.width = `${box.width}px`;
    el.style.height = `${box.height}px`;
  }, []);
  // The element mounts a commit after the first move asked for it: it takes
  // the newest rect the moment it exists.
  const marqueeElCallback = useCallback((el: HTMLDivElement | null) => {
    marqueeElRef.current = el;
    if (el) paintMarquee(el);
  }, [paintMarquee]);
  const marqueeRef = useRef<{ active: boolean; startX: number; startY: number }>({ active: false, startX: 0, startY: 0 });

  const getMarqueeRect = useCallback((m: { startX: number; startY: number; endX: number; endY: number }) => ({
    left: Math.min(m.startX, m.endX),
    top: Math.min(m.startY, m.endY),
    right: Math.max(m.startX, m.endX),
    bottom: Math.max(m.startY, m.endY),
  }), []);

  const getIconRect = useCallback((iconId: string, index: number) => {
    if (!gridRef.current) return null;
    const rect = gridRef.current.getBoundingClientRect();
    const pos = iconPositions[iconId] || (() => {
      const col = index % GRID_COLS;
      const row = Math.floor(index / GRID_COLS) % GRID_ROWS;
      return { row, col };
    })();
    return {
      left: rect.left + pos.col * CELL_W,
      top: rect.top + pos.row * CELL_H,
      right: rect.left + pos.col * CELL_W + CELL_W,
      bottom: rect.top + pos.row * CELL_H + CELL_H,
    };
  }, [iconPositions]);

  const handleGridPointerDown = useCallback((e: React.PointerEvent) => {
    if (isMobile) return;
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    // Kept when nothing is selected: a new empty Set is still a change to
    // React, and every click on bare wallpaper re-rendered the whole desktop.
    setSelectedIcons((prev) => (prev.size ? new Set() : prev));
    // Long-press on touch → open desktop context menu
    if (isTouchDevice) {
      longPressFired.current = false;
      const x = e.clientX, y = e.clientY;
      longPressTimer.current = setTimeout(() => {
        longPressFired.current = true;
        ctxMenuOpenedAt.current = Date.now();
        setCtxMenu({ x, y });
      }, 500);
    }
    marqueeRef.current = { active: true, startX: e.clientX, startY: e.clientY };
    marqueeBoxRef.current = null;
    setMarqueeShown(false);
    // Where every icon is, measured once per gesture at the first move that
    // draws: nothing moves an icon while the band is out, and measuring them
    // on every move came right after the previous move's commit, so each one
    // forced a synchronous layout of the page.
    let iconRects: Array<{ id: string; rect: DOMRect }> | null = null;

    const onMove = (ev: PointerEvent) => {
      if (!marqueeRef.current.active) return;
      const dx = ev.clientX - marqueeRef.current.startX;
      const dy = ev.clientY - marqueeRef.current.startY;
      // Cancel long-press on movement
      if (Math.abs(dx) + Math.abs(dy) >= 5 && longPressTimer.current) {
        clearTimeout(longPressTimer.current);
        longPressTimer.current = undefined;
      }
      // Only start drawing after small threshold
      if (Math.abs(dx) + Math.abs(dy) < 5) return;
      const m = {
        startX: marqueeRef.current.startX,
        startY: marqueeRef.current.startY,
        endX: ev.clientX,
        endY: ev.clientY,
      };
      // Real-time selection during drag
      const mRect = {
        left: Math.min(m.startX, m.endX),
        top: Math.min(m.startY, m.endY),
        right: Math.max(m.startX, m.endX),
        bottom: Math.max(m.startY, m.endY),
      };
      marqueeBoxRef.current = { left: mRect.left, top: mRect.top, width: mRect.right - mRect.left, height: mRect.bottom - mRect.top };
      if (marqueeElRef.current) paintMarquee(marqueeElRef.current);
      else setMarqueeShown(true);
      if (!iconRects) {
        iconRects = [];
        document.querySelectorAll("[data-desktop-icon-id]").forEach((el) => {
          const iconId = el.getAttribute("data-desktop-icon-id");
          if (iconId) iconRects!.push({ id: iconId, rect: el.getBoundingClientRect() });
        });
      }
      const selected = new Set<string>();
      for (const { id: iconId, rect: r } of iconRects) {
        if (r.left < mRect.right && r.right > mRect.left && r.top < mRect.bottom && r.bottom > mRect.top) {
          selected.add(iconId);
        }
      }
      // Set only when the selection changed: most moves select what the last
      // one did, and a new Set re-rendered the desktop for each of them.
      setSelectedIcons((prev) => (sameSelection(prev, selected) ? prev : selected));
    };

    // The release, and a pointer the system CANCELLED (a touch screen whose
    // browser took the swipe for itself) ends the band the same way: the
    // selection is live — made on the moves — so there is nothing to commit,
    // only the band to take down. Unhandled, a cancel left it drawn over the
    // desktop and these listeners armed, stretching it to the next touch.
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      if (longPressTimer.current) { clearTimeout(longPressTimer.current); longPressTimer.current = undefined; }
      marqueeRef.current.active = false;
      marqueeBoxRef.current = null;
      setMarqueeShown(false);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }, [paintMarquee]);

  // ─── Context menu ───
  // `folder`: the icon menu's "Move to folder" (the folders, then the apps a new one starts with).
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; appId?: string; isGroup?: boolean; folder?: "choose" | "new" } | null>(null);

  const ctxMenuOpenedAt = useRef(0);
  // When a long press let go opened the icon menu: the click some browsers
  // still send for that press lands on the menu, which is under the finger
  // near the screen's right and bottom edge, and must pick nothing there.
  const pressMenuAt = useRef(0);
  const ctxMenuRef = useDeskMenu(ctxMenu);
  // Public app links (TASK-1478): the owner's only, and only for webapps.
  // `ownerApis`, the strict owner signal: a second user's desktop must not ask
  // for a route that answers them 403, nor be offered a link it cannot make.
  const publicAppLinks = usePublicAppLinks(boxApis);
  const [publicLinkDialogApp, setPublicLinkDialogApp] = useState<string | null>(null);
  // The app "Change icon" is open for, by its desktop id.
  const [changeIconFor, setChangeIconFor] = useState<string | null>(null);
  const refreshPublicAppLinks = publicAppLinks.refresh;
  const ctxMenuAppId = ctxMenu?.appId;
  // The menu shows a link's state, so it asks again each time it opens on an icon.
  useEffect(() => {
    if (ctxMenuAppId) void refreshPublicAppLinks();
  }, [ctxMenuAppId, refreshPublicAppLinks]);
  const longPressTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const longPressFired = useRef(false);
  // A finger is down on an icon of the phone grid: it lifts the icon itself,
  // so the browser's own long-press `contextmenu` is not the icon menu.
  const phoneTouchRef = useRef(false);
  const isTouchDevice = typeof window !== "undefined" && "ontouchstart" in window;



  useEffect(() => {
    if (!ctxMenu) return;
    const close = (e: Event) => {
      // Ignore events that happen within 100ms of opening (same interaction)
      if (Date.now() - ctxMenuOpenedAt.current < 100) return;
      e.preventDefault();
      setCtxMenu(null);
    };
    // Escape closes it, the way it closes the launcher. The menu takes no
    // focus, so nothing on the page was listening for the key and a click
    // somewhere harmless was the only way out of it.
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setCtxMenu(null); };
    window.addEventListener("click", close);
    window.addEventListener("contextmenu", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("contextmenu", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [ctxMenu]);

  // The system tray — the power menu — is the desktop's other focus-less popup,
  // and it stayed open on Escape too. (The launcher closes itself, with its
  // animation; closing it from here would cut that short.)
  useEffect(() => {
    if (!trayOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setTrayOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [trayOpen]);

  const handleDesktopContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    ctxMenuOpenedAt.current = Date.now();
    setCtxMenu({ x: e.clientX, y: e.clientY });
  }, []);

  const handleIconContextMenu = useCallback((e: React.MouseEvent, appId: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (phoneTouchRef.current) return;
    ctxMenuOpenedAt.current = Date.now();
    // If right-clicking a selected icon in a multi-selection, show group menu
    if (selectedIcons.size > 1 && selectedIcons.has(appId)) {
      setCtxMenu({ x: e.clientX, y: e.clientY, appId, isGroup: true });
    } else {
      setSelectedIcons((prev) => (prev.size ? new Set() : prev));
      setCtxMenu({ x: e.clientX, y: e.clientY, appId });
    }
  }, [selectedIcons]);
  // The same menu, for an icon in the phone's dock.
  const handleDockMenu = useCallback((id: string, x: number, y: number) => {
    ctxMenuOpenedAt.current = Date.now();
    setSelectedIcons((prev) => (prev.size ? new Set() : prev));
    setCtxMenu({ x, y, appId: `desktop-${id}` });
  }, []);



  // ─── Desktop icon layout ───
  // Every icon drawn on the desktop, in one place. Four code paths used to
  // rebuild this list independently; when they disagreed a hidden app kept its
  // grid slot and left a gap.
  const allIconIds = useMemo(
    () => [...visibleInstalledAppIds, ...visibleDesktopApps.map((id) => `desktop-${id}`)],
    [visibleInstalledAppIds, visibleDesktopApps],
  );

  const iconCanonicalOrder = useMemo(() => canonicalIconOrder(installedApps), [installedApps]);

  // Narrow viewports fill row-by-row like a phone home screen; wide ones fill
  // column-by-column like a desktop. Both flows are DENSE and idempotent — see
  // src/lib/desktop-icon-layout.ts.
  const iconGeometry = useMemo<LayoutGeometry>(
    () => ({
      flow: isMobile ? "row" : "column",
      cols: Math.max(1, GRID_COLS),
      rowsPerColumn: gridDims.rowsPerColumn,
    }),
    [isMobile, GRID_COLS, gridDims.rowsPerColumn],
  );

  // The layout actually drawn. Derived — never stale — so a hole, a slot left
  // behind by a hidden app, a newly installed icon, or a viewport change is
  // repaired in the same render it appears, before anything is painted.
  const iconLayout = useMemo(
    () => layoutIcons(allIconIds, iconPositions, iconGeometry, iconCanonicalOrder),
    [allIconIds, iconPositions, iconGeometry, iconCanonicalOrder],
  );

  // The phone held upright draws EVERY app on its home pages (TASK-3386), as
  // an iPhone does — the launcher is gone there: the desktop's icons first,
  // then installed apps removed from the desktop and the other built-in apps,
  // under the ids the desktop gives them. Never saved in `icon_grid`.
  const phoneHomeInstalledIds = useMemo(
    () => (!phonePortrait ? visibleInstalledAppIds : [
      ...visibleInstalledAppIds,
      ...permittedInstalledApps.filter((id) => !visibleInstalledAppIds.includes(id) && isInstalledAppVisible(installedMeta[id], activeHarness)),
    ]),
    [phonePortrait, visibleInstalledAppIds, permittedInstalledApps, installedMeta, activeHarness],
  );
  const phoneHomeBuiltinIds = useMemo(
    () => (!phonePortrait ? visibleDesktopApps : [
      ...visibleDesktopApps,
      ...apps.filter((a) => !harnessHiddenAppIds.includes(a.id) && !visibleDesktopApps.includes(a.id)).map((a) => a.id),
    ].filter((id) => !PHONE_DOCK_APP_IDS.includes(id))),
    [phonePortrait, visibleDesktopApps, harnessHiddenAppIds],
  );
  // The dock's apps: the same built-in apps, less any this person does not have.
  const phoneDockApps = phonePortrait
    ? PHONE_DOCK_APP_IDS.filter((id) => !harnessHiddenAppIds.includes(id)).map((id) => apps.find((a) => a.id === id)).filter((a): a is AppDef => !!a)
    : [];
  // What waits on the owner, counted on the Approvals icon (TASK-3701) — on
  // the desktop and the phone's home screen alike, while the icon is there.
  const approvalsCount = useApprovalsCount(isOwner && setupChecked && !setupRequired && phoneHomeBuiltinIds.includes("approvals"));
  const phoneHomeIds = useMemo(
    () => (!phonePortrait ? allIconIds : [...phoneHomeInstalledIds, ...phoneHomeBuiltinIds.map((id) => `desktop-${id}`)]),
    [phonePortrait, allIconIds, phoneHomeInstalledIds, phoneHomeBuiltinIds],
  );

  // The phone draws its own free cells over that dense row layout (TASK-3302);
  // null on a wider screen, which draws `iconLayout` as before. Upright, the
  // cells are read for pages of `phonePageRowCount` rows (TASK-3386).
  const phoneHome = useMemo(
    () => (isMobile ? placePhoneHome(phoneHomeIds, phonePortrait ? rebasePhoneCells(phoneCells, phonePageRowCount) : phoneCells, GRID_COLS, iconLayout) : null),
    [isMobile, phoneHomeIds, phonePortrait, phoneCells, phonePageRowCount, GRID_COLS, iconLayout],
  );
  const phoneIconLayout = phoneHome?.layout ?? null;
  // What a drop keeps: upright, the rows of a page too, so each icon stays on
  // its page; on its side, also the stored rows and the upright-only cells.
  // Upright the dock's apps are not on the pages: their own cells, which the
  // phone on its side still draws them in, are kept as landscape keeps those of
  // the pages' apps. One an icon is dropped on takes the cell that icon stood
  // in, or the first free one where that is held: it never loses its own.
  // Folders are kept whole either way, one with no app drawn here included.
  const phoneCellsToStore = useCallback(
    (home: PhoneHome, icon: string): PhoneIconCells => {
      const cells = phoneCellsOf(home);
      const dropped = phoneFolderOf(home.folders, icon) ?? icon;
      const folders = Object.keys(home.folders).length ? { folders: home.folders } : {};
      const stored = phoneCells && { cols: phoneCells.cols, ...(phoneCells.rows !== undefined ? { rows: phoneCells.rows } : {}), cells: dropFolderedCells(phoneCells.cells, home.folders) };
      if (!phonePortrait) {
        // A folder just made has no stored cell to swap: the one its app came from is free now.
        const from = phoneCells?.cells[icon];
        const before = stored && from && !(dropped in stored.cells) ? { ...stored, cells: { ...stored.cells, [dropped]: from } } : stored;
        return { ...landscapeCellsToStore(before, cells, GRID_COLS, dropped), ...folders };
      }
      const kept = Object.entries(rebasePhoneCells(stored, phonePageRowCount)?.cells ?? {})
        .filter(([id]) => id in cells || isPhoneFolderId(id) || PHONE_DOCK_APP_IDS.some((app) => id === `desktop-${app}`));
      // An app out of a folder stood in no cell: the first free one, then.
      const from = phoneIconLayout?.[icon] ?? { row: 0, col: 0 };
      if (dropped in cells) {
        const held = new Set([...Object.values(cells), ...kept.filter(([id]) => !(id in cells)).map(([, cell]) => cell)].map((cell) => `${cell.row}:${cell.col}`));
        let free = from;
        for (let i = 0; held.has(`${free.row}:${free.col}`); i++) free = { row: Math.floor(i / GRID_COLS), col: i % GRID_COLS };
        kept.push([dropped, free]);
      }
      return { ...landscapeCellsToStore({ cols: GRID_COLS, rows: phonePageRowCount, cells: Object.fromEntries(kept) }, cells, GRID_COLS, dropped), ...folders };
    },
    [phonePortrait, GRID_COLS, phonePageRowCount, phoneCells, phoneIconLayout],
  );
  // The home screen as it is NOW: a drag and an open folder outlive the render
  // they began in, and must not put back what changed since.
  const phoneNow = useRef({ cells: phoneCells, home: phoneHome, toStore: phoneCellsToStore });
  useLayoutEffect(() => {
    phoneNow.current = { cells: phoneCells, home: phoneHome, toStore: phoneCellsToStore };
  });
  const changePhoneHome = useCallback((icon: string, change: (home: PhoneHome) => PhoneHome) => {
    const { home, toStore } = phoneNow.current;
    const next = home && change(home);
    if (next && next !== home) keepPhoneCells(toStore(next, icon));
  }, [keepPhoneCells]);
  // For good, unlike an app only not drawn here: back again, it is a new app.
  const takeFromPhoneFolders = useCallback((gone: (id: string) => boolean) => {
    const { cells } = phoneNow.current;
    const next = cells && pruneFolders(cells, gone);
    if (next && next !== cells) keepPhoneCells(next);
  }, [keepPhoneCells]);
  const handleRemoveFromDesktop = useCallback((iconId: string) => {
    if (isMobile) takeFromPhoneFolders((app) => app === iconId);
    if (iconId.startsWith("desktop-")) {
      // Remove built-in app desktop shortcut
      const appId = iconId.replace("desktop-", "");
      setDesktopApps(prev => prev.filter(a => a !== appId));
    } else {
      // Hide installed app from desktop (not uninstall)
      setHiddenInstalledApps(prev => prev.includes(iconId) ? prev : [...prev, iconId]);
    }
  }, [isMobile, takeFromPhoneFolders]);
  // An app uninstalled in another browser or by the assistant leaves its folder
  // (here: `confirmUninstallApp`).
  useEffect(() => {
    if (isMobile && installedAppsKnown.current) takeFromPhoneFolders((id) => !id.startsWith("desktop-") && !installedApps.includes(id));
  }, [isMobile, installedApps, phoneCells, takeFromPhoneFolders]);

  // What gets SAVED. Always the column encoding, even while a phone draws the
  // same icons row-by-row, so one encoding round-trips at every viewport and a
  // rotation reflows the desktop without reordering it.
  const storedIconLayout = useMemo(
    () => layoutIcons(allIconIds, iconPositions, storageGeometry(iconGeometry), iconCanonicalOrder),
    [allIconIds, iconPositions, iconGeometry, iconCanonicalOrder],
  );

  // Persist the repaired layout. `layoutIcons` is idempotent, so this settles
  // after one pass instead of looping — and the saved `icon_grid` converges on
  // exactly the order the user sees.
  useEffect(() => {
    if (allIconIds.length === 0) return;
    // Only the order it was made from: an icon moved since keeps its new place.
    setIconPositions((prev) => (prev !== iconPositions || layoutsEqual(prev, storedIconLayout) ? prev : storedIconLayout));
  }, [storedIconLayout, iconPositions, allIconIds.length]);

  // `icon_grid` is the box's, shared with the owner: another person's desktop
  // saves the owner-only icons it does not draw back where they were. On an
  // organisation box each person saves their own.
  const savedIconGrid = useMemo(
    () => (isOwner || orgMember ? iconPositions : keepWithheldIcons(
      iconPositions,
      loadedIconGrid,
      [INSTALLED_VAULT_APP_ID, ...ownerOnlyAppIds(openclawShared).map((id) => `desktop-${id}`)],
      iconGeometry,
      iconCanonicalOrder,
    )),
    [isOwner, orgMember, iconPositions, loadedIconGrid, openclawShared, iconGeometry, iconCanonicalOrder],
  );
  useEffect(() => { savePreferences({ icon_grid: savedIconGrid }); }, [savedIconGrid, savePreferences]);

  // The "+" tile after the last icon (create an app): the owner's desktop
  // only — the Create planner composes a message for the owner's assistant.
  const showCreateTile = boxApis;
  // On the phone: the tile's cell, after the last occupied one, and the rows
  // the grid draws — at least the screen's, more when a cell stands lower.
  const phoneTile = phoneIconLayout && showCreateTile ? phoneTileCell(phoneIconLayout, GRID_COLS) : null;
  const phoneRows = phoneIconLayout ? phoneGridRows(phoneIconLayout, gridDims.rowsPerColumn, phoneTile) : 0;
  // Upright: the home screen's pages, every one an icon or the tile stands on.
  const phonePages = phonePortrait && phoneIconLayout ? phonePageCount(phoneIconLayout, phonePageRowCount, phoneTile) : 0;
  // The tile's press: the Create planner — or, until the owner has been
  // through the Coding Agent's wizard (or while its switch is off), the
  // Coding Agent app itself, where that is the first thing on screen. The
  // same gate as the chat's `+` (useNewAppCard); a status the box cannot read
  // opens the planner, never a dead tile.
  const openCreatePlanner = useCallback(async () => {
    try {
      const res = await fetch("/setup-api/coding-agent/status", { cache: "no-store" });
      if (res.ok) {
        const status = (await res.json()) as { setupComplete?: unknown; enabled?: unknown } | null;
        if (status && (status.setupComplete === false || status.enabled === false)) {
          // Through the event, like the chat's `+`: the desktop's own
          // OPEN_APP_EVENT listener opens it.
          dispatchOpenApp("coding");
          return;
        }
      }
    } catch {
      // Unreadable: the planner opens.
    }
    openNewAppCard();
  }, []);

  const getIconPosition = useCallback(
    (appId: string) => (phoneIconLayout ?? iconLayout)[appId] ?? iconPositions[appId] ?? { row: 0, col: 0 },
    [phoneIconLayout, iconLayout, iconPositions],
  );
  // Where a cell is drawn: in px on the desktop and the phone's scrolling
  // grid; upright, as a share of its page, on that page (TASK-3386).
  const cellBox = (pos: { row: number; col: number }) => (phonePortrait
    ? phonePageCellBox(pos, GRID_COLS, phonePageRowCount)
    : { left: pos.col * CELL_W, top: pos.row * CELL_H, width: CELL_W, height: CELL_H });

  // "Arrange icons" means: forget the hand-made order and go back to the
  // declared one. Compacting is no longer something the user has to ask for —
  // the layout above is always dense — so this is now the undo for dragging.
  // On the phone it forgets this browser's cells too.
  const arrangeIcons = useCallback(() => {
    if (isMobile) {
      setPhoneCells(null);
      if (phoneCellsUser) forgetPhoneCells(phoneCellsUser);
    }
    setIconPositions(layoutIcons(allIconIds, {}, storageGeometry(iconGeometry), iconCanonicalOrder));
  }, [allIconIds, iconGeometry, iconCanonicalOrder, isMobile, phoneCellsUser, setPhoneCells]);

  // "Reset position" on the phone forgets those icons' own cells too: they
  // take the first free cells again, and keep them after a reload.
  const resetPhoneCells = useCallback((ids: Iterable<string>) => {
    if (!isMobile || !phoneCells) return;
    const cells = { ...phoneCells.cells };
    for (const id of ids) delete cells[phoneFolderOf(phoneCells.folders, id) ?? id];
    if (Object.keys(cells).length === Object.keys(phoneCells.cells).length) return;
    keepPhoneCells({ ...phoneCells, cells });
  }, [isMobile, phoneCells, keepPhoneCells]);

  // ─── The phone's home pages (TASK-3386) ───
  // Upright, the icons stand on pages side by side and the icon surface is
  // SCROLLED to the page on screen — by this code alone: it clips, so the
  // browser never scrolls it for a finger. Scrolled rather than transformed,
  // so a lifted icon (`position: fixed`) still stands under the finger while
  // the pages turn beneath it. The rubber band past the first or the last
  // page is a transform on the grid, only while a finger pulls it there.
  // Every rule (snap, flick, rubber band) is in src/lib/phone-home-pages.ts.
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [phonePage, setPhonePage] = useState(0);
  // Pages the pager spans: one more than the icons need while a lifted icon
  // was carried onto a new, empty page at the end.
  const pagerPages = Math.max(1, phonePages, phonePage + 1);
  const pagerPos = useRef(0); // where the pages stand: px from the first page
  const pagerTarget = useRef(0); // where they are going
  const pagerFrame = useRef<number | null>(null);
  const pagerWidth = useRef(0); // a page's width when they were last placed (0: no pages)
  const pagerSwiped = useRef(false); // the last press was a swipe: its click opens nothing
  const placePager = useCallback((pos: number, max: number) => {
    const surface = surfaceRef.current;
    const grid = gridRef.current;
    if (!surface || !grid) return;
    const scroll = Math.min(Math.max(0, max), Math.max(0, pos));
    surface.scrollLeft = scroll;
    grid.style.transform = pos === scroll ? "" : `translateX(${scroll - pos}px)`;
    pagerPos.current = pos;
  }, []);
  const stopPager = useCallback(() => {
    if (pagerFrame.current !== null) cancelAnimationFrame(pagerFrame.current);
    pagerFrame.current = null;
  }, []);
  // The snap: from where the pages stand to `to`, easing out from the finger's
  // `speed` (px/ms) — the momentum a flick leaves. Without motion, at once.
  const runPager = useCallback((to: number, speed: number, max: number) => {
    stopPager();
    pagerTarget.current = to;
    const from = pagerPos.current;
    const duration = snapDuration(to - from, speed);
    if (!duration || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      placePager(to, max);
      return;
    }
    const start = performance.now();
    const step = (now: number) => {
      const k = easeOutCubic((now - start) / duration);
      placePager(from + (to - from) * k, max);
      pagerFrame.current = k < 1 ? requestAnimationFrame(step) : null;
    };
    pagerFrame.current = requestAnimationFrame(step);
  }, [placePager, stopPager]);
  useEffect(() => stopPager, [stopPager]);
  // The pages follow `phonePage`: a new page glides in (unless a swipe's own
  // snap is already on its way there), a new width — a rotation, or the
  // desktop drawn at last once setup has been checked — is placed at once, and
  // leaving portrait puts the surface back as the grid had it.
  const desktopDrawn = setupChecked && !setupRequired;
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    const grid = gridRef.current;
    if (!phonePortrait || !surface || !grid) {
      if (pagerWidth.current && surface && grid) {
        stopPager();
        surface.scrollLeft = 0;
        grid.style.transform = "";
      }
      pagerWidth.current = 0;
      return;
    }
    const width = grid.offsetWidth;
    const max = (pagerPages - 1) * width;
    const target = phonePage * width;
    if (pagerWidth.current !== width) {
      pagerWidth.current = width;
      stopPager();
      pagerTarget.current = target;
      placePager(target, max);
    } else if (pagerTarget.current !== target) {
      runPager(target, 0, max);
    }
  }, [phonePortrait, phonePage, pagerPages, gridDims, desktopDrawn, placePager, runPager, stopPager]);
  // The tap after a swipe is a tap, not the end of the browser's fling.
  useConsumedTouchMoves(() => [phonePortrait ? surfaceRef.current : null], undefined, phonePortrait && desktopDrawn);
  // Fewer pages (an app gone, an icon carried back): never past the last one.
  useEffect(() => {
    if (phonePortrait && !draggingIcon && phonePage > Math.max(0, phonePages - 1)) setPhonePage(Math.max(0, phonePages - 1));
  }, [phonePortrait, draggingIcon, phonePage, phonePages]);
  // A swipe across the home screen, by finger or mouse: the pages follow it,
  // and letting go snaps to a page — the next one for a flick or past half.
  // A finger on an icon swipes until the long press lifts the icon; a mouse
  // on one drags the icon, as before (TASK-3302).
  const handlePagerPointerDown = useCallback((e: React.PointerEvent) => {
    const grid = gridRef.current;
    if (!phonePortrait || !grid || (e.pointerType === "mouse" && e.button !== 0)) return;
    pagerSwiped.current = false;
    // A new press: an earlier icon's long press is over (an icon pressed now
    // sets it again when it lifts).
    longPressFired.current = false;
    if (e.pointerType === "mouse" && (e.target as Element).closest?.("[data-desktop-icon-id]")) return;
    const width = grid.offsetWidth;
    if (!(width > 0)) return;
    const max = (pagerPages - 1) * width;
    const caught = pagerFrame.current !== null;
    stopPager();
    const startPos = pagerPos.current;
    const fromPage = Math.round(pagerTarget.current / width);
    const startX = e.clientX;
    const startY = e.clientY;
    const pointerId = e.pointerId;
    const samples: PageSample[] = [{ x: e.clientX, t: e.timeStamp }];
    // A drag down is followed to its release instead: the system panel.
    let pull: Sample[] | null = null;
    let swiping = false;
    const detach = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
    const settle = (page: number, speed: number) => {
      setPhonePage(page);
      runPager(page * width, speed, max);
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (pull) {
        pull.push({ x: ev.clientX, y: ev.clientY, t: ev.timeStamp });
        return;
      }
      if (!swiping) {
        // An icon the long press lifted is the finger's now; an upward drag
        // is nobody's, and a downward one is not a page turn.
        const lifted = longPressFired.current;
        if (!lifted && Math.abs(dx) < PAGE_SWIPE_SLOP_PX && Math.abs(dy) < PAGE_SWIPE_SLOP_PX) return;
        if (!lifted && e.isPrimary && dy > 0 && dy >= Math.abs(dx)) {
          pagerSwiped.current = true;
          pull = [{ x: startX, y: startY, t: samples[0].t }, { x: ev.clientX, y: ev.clientY, t: ev.timeStamp }];
          return;
        }
        if (lifted || Math.abs(dy) >= Math.abs(dx)) {
          detach();
          if (caught) settle(fromPage, 0);
          return;
        }
        swiping = true;
        pagerSwiped.current = true;
      }
      samples.push({ x: ev.clientX, t: ev.timeStamp });
      if (samples.length > 32) samples.shift();
      placePager(rubberBand(startPos - dx, max), max);
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      detach();
      // A tap: pages caught on their way go on to where they were going.
      if (!swiping) {
        if (caught) settle(fromPage, 0);
        if (!pull) return;
        pull.push({ x: ev.clientX, y: ev.clientY, t: ev.timeStamp });
        if (panelSwipeOpens(pull)) {
          setLauncherOpen(false);
          setTrayOpen(true);
        }
        setTimeout(() => { pagerSwiped.current = false; }, 0);
        return;
      }
      samples.push({ x: ev.clientX, t: ev.timeStamp });
      const speed = swipeSpeed(samples);
      settle(snapPhonePage(pagerPos.current, speed, width, pagerPages, fromPage), speed);
      // The click a mouse swipe ends with comes in this same task; a finger's
      // swipe has none, and a later Enter on an icon must still open it.
      setTimeout(() => { pagerSwiped.current = false; }, 0);
    };
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      detach();
      pagerSwiped.current = false;
      if (swiping || caught) settle(fromPage, 0);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  }, [phonePortrait, pagerPages, placePager, runPager, stopPager]);
  // The click that ends a swipe is no tap on the icon it ends over.
  const handlePagerClick = useCallback((e: React.MouseEvent) => {
    if (!pagerSwiped.current) return;
    pagerSwiped.current = false;
    e.preventDefault();
    e.stopPropagation();
  }, []);
  // Tab (or a screen reader) on an icon of another page turns to that page;
  // the browser's own scroll to it is put back (`handlePagerScroll`).
  const handlePagerFocus = useCallback((e: React.FocusEvent) => {
    if (!phonePortrait || !phoneIconLayout) return;
    const target = e.target as Element;
    const id = target.closest?.("[data-desktop-icon-id]")?.getAttribute("data-desktop-icon-id");
    const slot = id ? phoneIconLayout[id] : target.closest?.("[data-testid='desktop-create-app-tile']") ? phoneTile : null;
    if (slot) setPhonePage(phonePageOf(slot, phonePageRowCount).page);
  }, [phonePortrait, phoneIconLayout, phoneTile, phonePageRowCount]);
  const handlePagerScroll = useCallback(() => {
    const surface = surfaceRef.current;
    const width = pagerWidth.current;
    if (!phonePortrait || !surface || !width) return;
    const max = (pagerPages - 1) * width;
    if (Math.abs(surface.scrollLeft - Math.min(max, Math.max(0, pagerPos.current))) > 1) placePager(pagerPos.current, max);
  }, [phonePortrait, pagerPages, placePager]);

  // `measured`: the grid's rect as a drag read it when it began. Nothing moves
  // the grid while an icon is dragged, and reading it on every pointer move —
  // right after the move before it had changed the page — forced a layout each
  // time.
  const snapToGrid = useCallback((clientX: number, clientY: number, measured?: DOMRect | null): { row: number; col: number } | null => {
    if (!gridRef.current) return null;
    const rect = measured ?? gridRef.current.getBoundingClientRect();
    const col = Math.floor((clientX - rect.left) / CELL_W);
    const row = Math.floor((clientY - rect.top) / CELL_H);
    const maxCols = Math.floor(rect.width / CELL_W);
    const maxRows = Math.floor(rect.height / CELL_H);
    if (row < 0 || row >= maxRows || col < 0 || col >= maxCols) return null;
    return { row, col };
  }, []);

  const handleIconDragStart = useCallback((appId: string, e: React.PointerEvent) => {
    setIconsTravel(true);
    if (!isMobile) {
      e.preventDefault();
      e.stopPropagation();
    }
    const startX = e.clientX;
    const startY = e.clientY;
    let isDragging = false;
    const DRAG_THRESHOLD = isMobile ? 20 : 8;
    // A finger on the phone grid (TASK-3302): resting on the icon lifts it and
    // the finger then drags it; moving before the lift is no drag.
    const phoneTouch = isMobile && e.pointerType === "touch";
    let lifted = false;
    // An app of the open folder (TASK-3950): it is dragged over the folder
    // first, and is on the home screen once the finger has left the panel.
    const inFolder = !!folderPanelRef.current?.contains(e.currentTarget);
    let folderRect: DOMRect | null = null;
    // Check if this icon is part of a multi-selection
    const isGroupDrag = selectedIcons.size > 1 && selectedIcons.has(appId);
    const groupIds = isGroupDrag ? Array.from(selectedIcons) : [appId];
    // The icon follows the pointer OUTSIDE React. Its place was desktop state,
    // set on every pointer move, and each move rebuilt the whole desktop —
    // every window and its app, the chat, the shelf — to move one icon. Now
    // React lifts it out of the grid once, at `anchor`, and every move after
    // that is a transform written straight onto its wrapper, the way a dragged
    // window moves (ChromeWindow). The drop hands the last point back to React.
    let dragged: HTMLElement | null = null;
    let anchor = { x: startX, y: startY };
    // Where the last move put the icon on screen — what a cancelled drag
    // glides home from (see `onCancel`). Kept here rather than read off the
    // cancel: nothing promises a cancelled pointer still carries the point
    // the touch was at when the system took it.
    let seen = anchor;
    let gridRect: DOMRect | null = null;
    // Upright (TASK-3386): where the pages stood when `gridRect` was read, so
    // the cell under the finger follows the pages as they turn under it; and
    // the page turn a lifted icon held at the screen's side is waiting for.
    let rectPos = 0;
    let edgeTimer: ReturnType<typeof setTimeout> | undefined;
    let edgeDir: -1 | 0 | 1 = 0;
    const pagedCellAt = (x: number, y: number, rect: DOMRect | null, shift = 0) =>
      rect ? phonePagedCellAt(x, y, { left: rect.left - shift, top: rect.top, width: rect.width, height: rect.height }, GRID_COLS, phonePageRowCount) : null;
    // What letting go at a point of the phone's grid would do.
    const phoneDropUnder = (x: number, y: number, rect: DOMRect | null, shift = 0): PhoneDrop | null => {
      const layout = phoneNow.current.home?.layout;
      if (!rect || !layout) return null;
      const cell = phonePortrait ? pagedCellAt(x, y, rect, shift) : phoneCellAt(x, y, rect, CELL_W, CELL_H, GRID_COLS, phoneRows);
      if (!cell) return null;
      const across = (x - rect.left + shift) / (phonePortrait ? rect.width / GRID_COLS : CELL_W);
      const down = (y - rect.top) / (phonePortrait ? rect.height / phonePageRowCount : CELL_H);
      const row = phonePortrait ? cell.row % phonePageRowCount : cell.row;
      return phoneDropAt(layout, appId, cell, onPhoneCellMiddle(across - Math.floor(across), down - row), GRID_COLS, phonePortrait ? phonePageRowCount : undefined);
    };
    const stopEdgeTurn = () => {
      if (edgeTimer) clearTimeout(edgeTimer);
      edgeTimer = undefined;
      edgeDir = 0;
    };
    const armEdgeTurn = (x: number) => {
      const dir = edgeTurn(x, window.innerWidth);
      if (dir === edgeDir) return;
      stopEdgeTurn();
      edgeDir = dir;
      if (!dir) return;
      const turn = () => {
        const width = pagerWidth.current;
        const page = width ? Math.round(pagerTarget.current / width) : 0;
        // One page further, as far as one new page after the last.
        const next = Math.min(phonePages, Math.max(0, page + edgeDir));
        if (next !== page) {
          setDragGhost(null);
          setPhonePage(next);
        }
        edgeTimer = setTimeout(turn, PAGE_EDGE_HOLD_MS);
      };
      edgeTimer = setTimeout(turn, PAGE_EDGE_HOLD_MS);
    };
    // Every way this gesture ends takes all three listeners off: the drop, a
    // cancel, and the long press that turns it into a menu.
    const detach = () => {
      stopEdgeTurn();
      phoneTouchRef.current = false;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };

    // Long-press on touch → open icon context menu
    longPressFired.current = false;
    if (phoneTouch) {
      // On the phone the long press LIFTS the icon where it stands; let go
      // without moving, it opens the menu (see `onUp`).
      phoneTouchRef.current = true;
      longPressTimer.current = setTimeout(() => {
        longPressTimer.current = undefined;
        lifted = true;
        longPressFired.current = true;
        vibrate(15);
        gridRect = gridRef.current?.getBoundingClientRect() ?? null;
        rectPos = pagerPos.current;
        dragged = desktopIconElement(inFolder ? folderPanelRef.current : gridRef.current, appId);
        if (inFolder) folderRect = folderPanelRef.current?.getBoundingClientRect() ?? null;
        flushSync(() => {
          setDraggingIcon(appId);
          setDragPos(anchor);
        });
        if (dragged) dragged.style.transform = PHONE_LIFT_SCALE;
      }, PHONE_LIFT_MS);
    } else if (isTouchDevice) {
      longPressTimer.current = setTimeout(() => {
        longPressFired.current = true;
        ctxMenuOpenedAt.current = Date.now();
        if (selectedIcons.size > 1 && selectedIcons.has(appId)) {
          setCtxMenu({ x: startX, y: startY, appId, isGroup: true });
        } else {
          setCtxMenu({ x: startX, y: startY, appId });
        }
        // Clean up listeners since we're opening menu, not dragging
        detach();
      }, 500);
    }

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (phoneTouch && !lifted) {
        if (Math.abs(dx) + Math.abs(dy) >= PHONE_LIFT_SLOP_PX) onCancel();
        return;
      }
      if (!isDragging && Math.abs(dx) + Math.abs(dy) < (phoneTouch ? PHONE_LIFT_SLOP_PX : DRAG_THRESHOLD)) return;
      if (!isDragging && !lifted) {
        isDragging = true;
        // No mobile position sync needed any more: iconPositions is kept in the
        // storage encoding on every viewport, so a drop can be resolved against
        // it directly.
        if (longPressTimer.current) { clearTimeout(longPressTimer.current); longPressTimer.current = undefined; }
        // Measured before the commit below lifts the icon: the page has not
        // changed since the last frame, so this costs no extra layout.
        gridRect = gridRef.current?.getBoundingClientRect() ?? null;
        rectPos = pagerPos.current;
        dragged = desktopIconElement(inFolder ? folderPanelRef.current : gridRef.current, appId);
        if (inFolder) folderRect = folderPanelRef.current?.getBoundingClientRect() ?? null;
        anchor = { x: ev.clientX, y: ev.clientY };
        seen = anchor;
        // Committed now rather than at React's convenience, so the moves that
        // follow transform an icon that already stands at the anchor.
        flushSync(() => {
          setDraggingIcon(appId);
          setDragPos(anchor);
        });
      } else if (dragged) {
        isDragging = true;
        dragged.style.transform = `translate(${ev.clientX - anchor.x}px, ${ev.clientY - anchor.y}px)${lifted ? ` ${PHONE_LIFT_SCALE}` : ""}`;
        seen = { x: ev.clientX, y: ev.clientY };
      }
      if (folderRect) {
        if (ev.clientX >= folderRect.left && ev.clientX <= folderRect.right && ev.clientY >= folderRect.top && ev.clientY <= folderRect.bottom) return;
        folderRect = null;
        setFolderOpen((open) => open && { ...open, out: true });
      }
      if (phonePortrait) armEdgeTurn(ev.clientX);
      const drop = phoneIconLayout ? phoneDropUnder(ev.clientX, ev.clientY, gridRect, pagerPos.current - rectPos) : null;
      const folder = drop?.onto !== undefined;
      const s = phoneIconLayout ? drop?.cell ?? null : snapToGrid(ev.clientX, ev.clientY, gridRect);
      // A new cell is a new ghost; the same cell keeps the object it has, so
      // React has nothing to render for a move inside one cell.
      if (s) setDragGhost((prev) => (prev && prev.row === s.row && prev.col === s.col && !!prev.folder === folder ? prev : folder ? { ...s, folder } : s));
      // Off the phone grid the drop goes home: no cell is marked.
      else if (phoneIconLayout) setDragGhost(null);
    };
    const onUp = (ev: PointerEvent) => {
      detach();
      if (longPressTimer.current) { clearTimeout(longPressTimer.current); longPressTimer.current = undefined; }
      if (!isDragging) {
        if (lifted) {
          // Held still and let go: the icon menu, as the long press opened it.
          if (dragged) dragged.style.transform = "";
          setDraggingIcon(null);
          setDragPos(null);
          ctxMenuOpenedAt.current = pressMenuAt.current = Date.now();
          setCtxMenu(isGroupDrag ? { x: startX, y: startY, appId, isGroup: true } : { x: startX, y: startY, appId });
          return;
        }
        // It was a tap/click — open the app via the onClick handler (unless long-press fired)
        setDraggingIcon(null);
        return;
      } else {
        // The point it was let go at becomes React's again before the drop
        // moves it: the icon glides from where it was seen to its cell, as it
        // did when React placed it on every move. The transform comes off in
        // the same breath, and a style read (no layout) makes the browser take
        // the drop point as where that glide starts. Upright the glide runs in
        // the grid's box, a page or more from the screen's: the point is
        // handed back in it, so the glide starts under the finger.
        // (An app out of a folder is drawn on the page only now: no glide.)
        const pagesRect = phonePortrait && !inFolder ? gridRef.current?.getBoundingClientRect() ?? null : null;
        flushSync(() => setDragPos(pagesRect ? { x: ev.clientX - pagesRect.left, y: ev.clientY - pagesRect.top } : { x: ev.clientX, y: ev.clientY }));
        if (dragged) {
          dragged.style.transform = "";
          void getComputedStyle(dragged).opacity;
        }
        // The phone puts the icon IN the cell, in this browser only (TASK-3302):
        // an empty cell moves it alone, an occupied one swaps the two — or, on
        // its middle, puts both in a folder (TASK-3950) — and `icon_grid`, the
        // desktop's order, is left alone. An app that never left the open
        // folder's panel stays in it.
        const drop = phoneIconLayout && !folderRect ? phoneDropUnder(ev.clientX, ev.clientY, gridRef.current?.getBoundingClientRect() ?? null) : null;
        if (drop) changePhoneHome(appId, (home) => dropOnPhoneHome(home, appId, drop, GRID_COLS, phonePortrait ? phonePageRowCount : undefined));
        if (inFolder && !folderRect) setFolderOpen(null);
        const target = phoneIconLayout ? null : snapToGrid(ev.clientX, ev.clientY);
        if (target) {
          if (isGroupDrag) {
            // Group drag: compute delta from the dragged icon's original position and apply to all
            setIconPositions(prev => {
              const next = { ...prev };
              const originPos = prev[appId] || { row: 0, col: 0 };
              const dRow = target.row - originPos.row;
              const dCol = target.col - originPos.col;
              // Calculate new positions for all group icons
              const newPositions: Record<string, { row: number; col: number }> = {};
              let valid = true;
              for (const id of groupIds) {
                const pos = prev[id] || { row: 0, col: 0 };
                const newPos = { row: pos.row + dRow, col: pos.col + dCol };
                // Bounds check
                if (newPos.row < 0 || newPos.col < 0) { valid = false; break; }
                // Check occupied by non-group icon
                const occupied = Object.entries(prev).some(
                  ([oid, opos]) => !groupIds.includes(oid) && opos.row === newPos.row && opos.col === newPos.col
                );
                if (occupied) { valid = false; break; }
                newPositions[id] = newPos;
              }
              if (valid) {
                return { ...next, ...newPositions };
              }
              return prev;
            });
          } else {
            // Single icon drop: the icon takes the dropped slot and everything
            // else closes ranks around it. A drag therefore reorders the
            // desktop rather than pinning one icon to an absolute cell — the
            // grid has to stay dense and has to reflow when the window changes
            // shape, and an absolute cell survives neither.
            setIconPositions((prev) =>
              moveIcon(appId, target, allIconIds, prev, iconGeometry, iconCanonicalOrder),
            );
          }
        }
      }
      setDraggingIcon(null);
      setDragPos(null);
      setDragGhost(null);
    };
    // A pointer the system CANCELLED — the browser or the OS took the gesture
    // for itself (an edge swipe, a palm, a call coming in) — is not a drop,
    // and not a press still being held either: no long-press menu half a
    // second later. Unhandled, it left the icon lifted out of the grid at its
    // last offset and these listeners armed, so the next touch anywhere on the
    // screen went on dragging it and the next release dropped it there.
    //
    // It goes HOME, gliding from where it was last seen to the cell React
    // still has for it, rather than being committed where it stood: an icon
    // has no place outside its cell, so "where it stood" could only mean
    // reordering the desktop around a cell the owner never let go over — a
    // drag-and-drop called off mid-way puts the item back, everywhere. (A
    // window, which can stand anywhere, keeps its last place instead; see
    // ChromeWindow's own cancel.)
    const onCancel = () => {
      detach();
      if (longPressTimer.current) { clearTimeout(longPressTimer.current); longPressTimer.current = undefined; }
      if (!isDragging && !lifted) return;
      // The drop's own hand-back, without the drop: React takes the point it
      // was seen at, the transform comes off, and a style read makes that
      // point where the glide home starts (upright, in the grid's box).
      const pagesRect = phonePortrait && !inFolder ? gridRef.current?.getBoundingClientRect() ?? null : null;
      flushSync(() => setDragPos(pagesRect ? { x: seen.x - pagesRect.left, y: seen.y - pagesRect.top } : seen));
      if (dragged) {
        dragged.style.transform = "";
        void getComputedStyle(dragged).opacity;
      }
      // Its folder is open again, with it inside.
      if (inFolder) setFolderOpen((open) => (open?.out ? { ...open, out: false } : open));
      setDraggingIcon(null);
      setDragPos(null);
      setDragGhost(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  }, [snapToGrid, selectedIcons, isMobile, allIconIds, iconGeometry, iconCanonicalOrder, vibrate, phoneIconLayout, phoneRows, GRID_COLS, CELL_W, phonePortrait, phonePageRowCount, phonePages, changePhoneHome]);


  // The clock is not here: the shelf and the power menu read it themselves
  // (src/lib/use-desktop-clock.ts). As state of this component it rebuilt the
  // whole desktop — every window and its app, the chat, the mascot — once a
  // minute to change one label.

  // Install app handler — called after AppStore's server-side install completes
  const handleInstallApp = useCallback((app: StoreApp) => {
    setInstalledApps((prev) => prev.includes(app.id) ? prev : [...prev, app.id]);
    // A ClawBox app from the Store is a web app the install registered: its
    // `webappUrl` is what makes a click open its window rather than a skill's
    // settings (src/lib/store-install.ts).
    setInstalledMeta((prev) => ({ ...prev, [app.id]: { name: app.name, color: app.color, iconUrl: app.iconUrl, developer: app.developer, ...(app.plugin ? { kind: "plugin" as const, ref: app.ref } : {}), ...(app.webappUrl ? { webappUrl: app.webappUrl, ...webappRegistrationFlags(prev[app.id], app.launch) } : {}) } }));
    setHiddenInstalledApps((prev) => prev.filter((id) => id !== app.id));
    setRecentlyInstalled(app.id);
    setTimeout(() => setRecentlyInstalled(null), 1000);
  }, []);

  // Uninstall confirmation
  const [uninstallConfirm, setUninstallConfirm] = useState<string | null>(null);
  const dismissUninstall = useCallback(() => setUninstallConfirm(null), []);
  // The same trap the Store's install confirmation uses — dialog role, Escape,
  // focus moved in and restored — so a keyboard user is not left Tabbing
  // through the scrim into the desktop behind it. Cancel is first in DOM
  // order, so that is where focus lands rather than on the destructive button.
  const uninstallTitleId = useId();
  const uninstallPanelRef = useModalDialog<HTMLDivElement>({ open: uninstallConfirm !== null, onClose: dismissUninstall });

  const requestUninstallApp = useCallback((appId: string) => {
    setUninstallConfirm(appId);
  }, []);

  // Read through a ref inside the callback: capturing `uninstallConfirm`
  // directly made react-hooks/preserve-manual-memoization skip compiling the
  // whole component. The dialog's confirm button only renders (and is only
  // clickable) after the render that set the state, so the ref is current.
  const uninstallConfirmRef = useRef<string | null>(null);
  useEffect(() => {
    uninstallConfirmRef.current = uninstallConfirm;
  }, [uninstallConfirm]);

  // Same reason, for the same callback: it needs the removed app's meta to say
  // WHAT it removed, and taking `installedMeta` as a dependency would rebuild
  // the callback on every install. Captured before the request is issued, so
  // neither the prune below nor a preferences reload in flight can take it
  // away.
  const installedMetaRef = useRef<Record<string, InstalledMeta>>({});
  useEffect(() => {
    installedMetaRef.current = installedMeta;
  }, [installedMeta]);

  const confirmUninstallApp = useCallback(async () => {
    const appId = uninstallConfirmRef.current;
    if (!appId) return;
    const removedMeta = installedMetaRef.current[appId];
    // Remove skill files and reload gateway.
    //
    // The desktop only takes the app off itself once the route has said it
    // removed it. A refusal is the route saying it removed NOTHING — an
    // OpenClaw config it could not read, a skill folder it could not delete —
    // and a thrown fetch (a network drop, or the 10 s abort below) says
    // nothing at all about whether the removal landed. Dropping the icon on
    // either is a false success in the one place the owner can see it: the
    // tile is what they retry from, the list here is display-only (see the
    // usePreferenceWriter note above — the ROUTE owns `installed_apps`), so
    // the next reload would put the icon back with no explanation. Retrying
    // is safe: a second uninstall of an app already gone answers `ok:true`.
    const controller = new AbortController();
    // A Store plugin is drained from the running gateway first: by its id,
    // after OpenClaw refused its package as untracked, that took over a
    // minute on a Nano. The route's worst case is 8 minutes (two uninstalls
    // of 3 and two lists of 1), so the desktop waits 10 and never gives up
    // while the route is still removing it.
    const timer = setTimeout(() => controller.abort(), removedMeta?.kind === "plugin" ? 600_000 : 10_000);
    // Read inside the try, said outside it: the route reports whether a store
    // skill of the same id went with the tile, and the sentence that mentions
    // it is dispatched after the state cleanup below.
    let skillRemoved: boolean | null | undefined;
    try {
      const res = await fetch("/setup-api/apps/uninstall", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appId }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const failure = await res.json().catch(() => null);
        const message = typeof failure?.error === "string"
          ? failure.error
          : "Couldn't uninstall this app — please try again.";
        window.dispatchEvent(new CustomEvent("clawbox:toast", { detail: { message } }));
        setUninstallConfirm(null);
        return;
      }
      // A removal that landed, over a device whose OpenClaw configuration
      // could not be read: the route removed the web app and never got to look
      // for a skill of the same id (one id can be both). The app IS off the
      // desktop, so the cleanup below is right — but saying nothing would put
      // this route's own defect back in the one surface the owner watches.
      const removed = await res.json().catch(() => null);
      skillRemoved = removed?.skillRemoved;
      if (removed?.skillHalfChecked === false) {
        window.dispatchEvent(new CustomEvent("clawbox:toast", {
          detail: {
            // The remedy, not just the problem. The desktop entry has just
            // been dropped from `installed_apps`, so Settings → Apps will not
            // list this app any more and there is no route back to it in the
            // UI: the Terminal is the only way to remove the skill, and the
            // agent is told exactly that (`mcp/tools/desktop.ts`). This toast
            // auto-hides after 8 s, so the next step has to be IN it. 227 of
            // the 280 characters `ToastHost` keeps.
            message: "Removed from the desktop. OpenClaw's configuration couldn't be read, so its skills weren't checked — if this app also had a skill, it may still be installed. Remove it from the Terminal once the configuration is readable again.",
          },
        }));
      }
    } catch (err) {
      console.warn("[uninstall] Failed to uninstall skill:", err);
      // Worded as an unknown, not as a failure. The abort below is six times
      // shorter than the 60 s the MCP tool gives the same route, and a skill
      // folder with a large venv on a loaded Jetson can outrun it while the
      // removal succeeds — so "couldn't uninstall" would be a false failure in
      // the one surface the owner reads. A reload settles it, and a retry is
      // harmless either way.
      window.dispatchEvent(new CustomEvent("clawbox:toast", {
        detail: { message: "Couldn't confirm the uninstall — reload the page to see whether it went through." },
      }));
      setUninstallConfirm(null);
      return;
    } finally {
      clearTimeout(timer);
    }
    setInstalledApps((prev) => prev.filter((id) => id !== appId));
    takeFromPhoneFolders((id) => id === appId);
    void loadCustomIcons();
    // Meta and the shelf-pin override go with the app: both used to outlive
    // it, and the meta the desktop kept undid the route's own delete.
    setInstalledMeta((prev) => {
      const next = { ...prev };
      delete next[appId];
      return next;
    });
    setPinnedOverrides((prev) => {
      if (!(`installed-${appId}` in prev)) return prev;
      const next = { ...prev };
      delete next[`installed-${appId}`];
      return next;
    });
    setOpenWindows((prev) => prev.filter((w) => w.appId !== `installed-${appId}`));
    setIconPositions((prev) => {
      const next = { ...prev };
      delete next[appId];
      return next;
    });
    setUninstallConfirm(null);
    // Tell the chat what was actually removed. A webapp is not a skill — on
    // Hermes it is the ONLY installed app an owner can remove
    // (`isInstalledAppVisible` hides every other kind there) and "skill" is a
    // live separate concept with its own store, so the old wording sent the
    // agent to check a list the app was never in. `installedAppRemovedDetail`
    // reads the meta captured above, which is still the pre-prune copy.
    // `removed?.skillRemoved` is the route's own answer to "did a store skill
    // of this id go too" — one id can be both, and a line that mentions only
    // the tile hides a capability the owner has just lost. A Store plugin is
    // neither a skill nor an app the agent could check for: the Store does
    // not announce its install either.
    if (removedMeta?.kind !== "plugin") announceSkillChange(installedAppRemovedDetail(appId, removedMeta, skillRemoved));
  }, [takeFromPhoneFolders]);

  // Get all apps including installed ones
  const getAllApps = useCallback((): AppDef[] => {
    const installedAppDefs: AppDef[] = [];
    // Installed apps reach the launcher, the shelf and openApp for every
    // signed-in person, by the same rule as the icon grid.
    for (const appId of permittedInstalledApps) {
      const meta = installedMeta[appId];
      // Store-installed OpenClaw skills are unusable on Hermes (see
      // isInstalledAppVisible) — they must not reach the launcher, the shelf,
      // or any openApp(id) path either, not just the desktop grid.
      if (meta && isInstalledAppVisible(meta, activeHarness)) {
        const isWebapp = !!meta.webappUrl;
        const storeApp: StoreApp = { id: appId, name: meta.name, description: "", rating: 0, color: meta.color, category: "", iconUrl: meta.iconUrl, developer: meta.developer, ...(meta.kind === "plugin" ? { plugin: true, ref: meta.ref } : {}) };
        installedAppDefs.push({
          id: `installed-${appId}`,
          name: meta.name,
          color: meta.color,
          type: isWebapp ? "webapp" : "installed",
          url: isWebapp ? meta.webappUrl : undefined,
          launch: isWebapp ? webappWindowLaunch(meta) : undefined,
          pinned: false,
          defaultWidth: isWebapp ? 800 : 600,
          defaultHeight: isWebapp ? 600 : 400,
          storeApp,
        });
      }
    }
    // Per-harness apps come from the SAME computed list the icon layout uses,
    // so the two can never disagree — including while the harness is still
    // unresolved, when both harnesses' apps are hidden.
    const harnessApps = apps.filter((a) => !harnessHiddenAppIds.includes(a.id));
    return [
      ...harnessApps,
      ...installedAppDefs,
      {
        id: "setup",
        name: "app.setup",
        color: "#f97316",
        type: "setup",
        pinned: false,
        defaultWidth: 980,
        defaultHeight: 760,
      },
    ];
  }, [permittedInstalledApps, installedMeta, activeHarness, harnessHiddenAppIds]);
  // The same list as one value per change of what it is built from: an
  // installed app's AppDef is built fresh by every call, and a window handed a
  // new one re-renders with its app (see DesktopWindow).
  const allApps = useMemo(() => getAllApps(), [getAllApps]);
  // A chat command card offers Open in Terminal and Run only where this
  // person's desktop has a Terminal (a member of staff's has none).
  const terminalAvailable = useMemo(() => allApps.some((a) => a.id === "terminal"), [allApps]);

  const getActiveWindowId = useCallback(() => {
    // A window whose app is not on this desktop — restored from a saved state
    // after the app went (TASK-1306) — draws nothing, so it cannot be the one
    // with the focus either.
    const known = new Set(getAllApps().map((a) => a.id));
    const visibleWindows = openWindows.filter((w) => !w.minimized && known.has(w.appId));
    if (visibleWindows.length === 0) return null;
    return visibleWindows.reduce((a, b) => (a.zIndex > b.zIndex ? a : b)).id;
  }, [openWindows, getAllApps]);

  const openApp = useCallback((asked: string, forceNew = false, meta?: Record<string, string>) => {
    // `maximize` is a request, not a property of the window: the record
    // keeps a nonce ChromeWindow maximizes on, and the rest of `meta` rides
    // with the window (a Terminal's command).
    const { maximize, ...windowMeta } = meta ?? {};
    const wantMaximized = maximize === "true";
    const maxNonce = wantMaximized ? { maximizeNonce: Date.now() } : {};
    const allApps = getAllApps();
    // System Update is drawn once, in Settings: its icon, the launcher and
    // every link to it open that page — where that app is this person's at all.
    const updates = asked === UPDATES_APP_ID && allApps.some((a) => a.id === asked);
    if (updates) handoffSettingsSection(UPDATES_SECTION);
    const appId = updates ? "settings" : asked;
    const app = allApps.find((a) => a.id === appId);
    if (!app) return;

    if (app.type === "external" && app.url) {
      // The Hermes dashboard opens through its auth-gated proxy on the same
      // host (port 8090), computed at click time so it works over LAN/mDNS/cable.
      const url = app.url === "hermes-dashboard"
        ? `${window.location.protocol}//${window.location.hostname}:${HERMES_DASH_PROXY_PORT}/`
        : app.url;
      // Through the kiosk API on the laptop's kiosk Chrome (the shelf then
      // lists the tab at once); plain window.open everywhere else.
      openInKiosk(url);
      return;
    }

    if (app.type === "webapp" && app.url && app.launch === "window") {
      // The app's meta asks for a real top-level browser document (e.g.
      // pointer lock for an FPS), which the sandboxed desktop iframe blocks —
      // open in a new browser window instead. Same rule as the iframe branch
      // below: http(s) or a same-origin path only, so a `javascript:` URL in
      // an installed app's meta cannot run in the desktop's top-level window.
      // Anything else falls through to the sandboxed iframe.
      try {
        const u = new URL(app.url, window.location.origin);
        if (["http:", "https:"].includes(u.protocol)) {
          openInKiosk(u.href);
          return;
        }
      } catch {}
    }

    if (app.type === "chrome") {
      // A native window on the screen, not a desktop window — or, on a box
      // with no Chrome to start, a toast that says how to install one. Off the
      // session's screen (`link`) Google in a new tab, not a native launch.
      void openDesktopChrome({
        state: desktopChrome,
        onMissing: () => window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { message: t("desktop.chromeNotInstalled") } })),
      });
      return;
    }

    if (app.type === "chat") {
      setChatOpen(true);
      setRecentsOpen(false);
      // Also when it is ALREADY open: the chat now takes its turn in the focus
      // order like a window, so the shelf's chat button has to be able to pull
      // it out from under one — `setChatOpen(true)` on an open chat is a no-op
      // and would leave the button dead on a covered chat.
      raiseChat();
      return;
    }

    // Clawdle: a full window and a mini one are two windows, and one asked to
    // show a canvas moves to it (Screenshot's Edit, the agent's open).
    const isClawdle = app.type === "clawdle";
    const retarget = isClawdle && Object.keys(windowMeta).length ? { meta: windowMeta } : {};

    if (!forceNew) {
      // Check if app is already open
      const existingWindow = openWindows.find((w) => w.appId === appId
        && (!isClawdle || (w.meta?.mode === "mini") === (windowMeta.mode === "mini")));
      if (existingWindow) {
        // If minimized, restore it; otherwise bring to front
        if (existingWindow.minimized) {
          setOpenWindows((prev) =>
            prev.map((w) =>
              w.id === existingWindow.id
                ? { ...w, minimized: false, zIndex: nextZIndex, ...maxNonce, ...retarget }
                : w
            )
          );
          setNextZIndex((z) => z + 1);
        } else {
          // Bring to front
          setOpenWindows((prev) =>
            prev.map((w) =>
              w.id === existingWindow.id ? { ...w, zIndex: nextZIndex, ...maxNonce, ...retarget } : w
            )
          );
          setNextZIndex((z) => z + 1);
        }
        return;
      }
    }

    // Open new window
    const windowId = `${appId}-${Date.now()}`;
    setOpenWindows((prev) => [
      ...prev,
      { id: windowId, appId, zIndex: nextZIndex, minimized: false, ...(Object.keys(windowMeta).length ? { meta: windowMeta } : {}), ...maxNonce },
    ]);
    setNextZIndex((z) => z + 1);
  }, [openWindows, nextZIndex, getAllApps, raiseChat, desktopChrome, t]);

  // Closing a window BY HAND is the one thing that ends its terminals'
  // sessions (TASK-1306): a refresh, a closed browser tab or a phone switching
  // apps leaves them running for the window to reattach to.
  const openWindowsRef = useRef(openWindows);
  // Layout, not passive: `focusWindow` reads it too (see nextZIndexRef).
  useLayoutEffect(() => { openWindowsRef.current = openWindows; }, [openWindows]);
  const closeWindow = useCallback((windowId: string) => {
    const closing = openWindowsRef.current.find((w) => w.id === windowId);
    for (const tab of closing?.terminal?.tabs ?? []) endTerminalSession(tab.session);
    setOpenWindows((prev) => prev.filter((w) => w.id !== windowId));
  }, []);

  useEffect(() => {
    if (!setupChecked || !setupRequired) return;
    window.location.replace("/setup");
  }, [setupChecked, setupRequired]);

  const handleSetupComplete = useCallback(() => {
    setSetupRequired(false);
    void syncSetupStatus().catch(() => {});
    setOpenWindows((prev) => prev.filter((w) => w.appId !== "setup"));
  }, [syncSetupStatus]);

  useEffect(() => {
    const handlePrimaryAiConfigured = () => {
      void syncSetupStatus().catch(() => {});
    };
    window.addEventListener("clawbox:primary-ai-configured", handlePrimaryAiConfigured);
    return () => window.removeEventListener("clawbox:primary-ai-configured", handlePrimaryAiConfigured);
  }, [syncSetupStatus]);

  // ─── Android back button / browser back handling ───
  // One history entry per thing Back can close: the launcher, the tray, the
  // phone's full-screen chat, every open window, and every in-app level a
  // screen registered (src/lib/mobile-back.ts). Entries are pushed when the
  // count GROWS, i.e. in the commit right after the tap that opened something,
  // while that tap still counts as a user activation. The old scheme pushed a
  // single entry at mount and re-pushed it from inside `popstate`, neither
  // with an activation, and Chrome on Android skips such entries on the back
  // gesture: the first Back closed an app, the second left ClawBox.
  //
  // Each entry is an OBJECT with a marker field, a fresh one per push — never
  // a string: Next's app router patches `pushState` and, while the current
  // entry is its own, writes its fields (`__NA`, its route tree) onto whatever
  // is pushed. On a string that is a TypeError (it once replaced the desktop
  // with Next's error page and made the back gesture do nothing at all).
  const inAppBackDepth = useMobileBackDepth();
  // The phone's Recents overview (PhoneRecents) is one level of its own.
  const phoneRecentsOpen = isMobile && recentsOpen;
  // A chat opened meanwhile (the agent, a handed-over message) comes in front.
  // One already open under the overview changes nothing here, so whatever asks
  // for the chat closes the overview itself too.
  useEffect(() => { if (chatOpen) setRecentsOpen(false); }, [chatOpen]);
  const visibleWindowCount = openWindows.filter(w => !w.minimized).length;
  // One whose app is gone draws nothing (`phoneWindow`): Back still counts it, but it covers no folder.
  const windowDrawn = openWindows.some(w => !w.minimized && allApps.some(a => a.id === w.appId));
  // The open folder, one level too: over the home screen and nothing else, so
  // whatever covers that — an app, the chat — closes it, and so does the folder
  // going away (its apps moved out, the phone turned to a side that draws one).
  const openFolder = folderOpen && !(launcherOpen || trayOpen || chatOpen || recentsOpen || windowDrawn)
    ? phoneHome?.drawn.find((folder) => folder.id === folderOpen.id) ?? null
    : null;
  if (folderOpen && !openFolder) setFolderOpen(null);
  const backDepth = (launcherOpen ? 1 : 0) + (trayOpen ? 1 : 0) + (isMobile && chatOpen ? 1 : 0)
    + (phoneRecentsOpen ? 1 : 0) + visibleWindowCount + inAppBackDepth + (openFolder ? (ctxMenu ? 2 : 1) : 0);
  const historyDepthRef = useRef(0);
  const ignoredPopsRef = useRef(0);
  useEffect(() => {
    const have = historyDepthRef.current;
    if (backDepth > have) {
      for (let d = have + 1; d <= backDepth; d++) {
        window.history.pushState({ clawbox: true, clawboxDepth: d }, "");
      }
      historyDepthRef.current = backDepth;
    } else if (backDepth < have) {
      // Closed from the UI rather than by Back: drop the entries it no longer
      // needs, so the next Back closes the next thing instead of nothing.
      historyDepthRef.current = backDepth;
      ignoredPopsRef.current += 1;
      window.history.go(backDepth - have);
    }
  }, [backDepth]);

  useEffect(() => {
    const handleBack = (e: PopStateEvent) => {
      if (ignoredPopsRef.current > 0) { ignoredPopsRef.current -= 1; return; }
      const state = e.state as { clawbox?: unknown; clawboxDepth?: unknown } | null;
      const landed = state && state.clawbox === true && typeof state.clawboxDepth === "number" ? state.clawboxDepth : 0;
      if (landed > historyDepthRef.current) {
        // Forward: nothing to reopen, so step back to where the desktop is.
        ignoredPopsRef.current += 1;
        window.history.go(historyDepthRef.current - landed);
        return;
      }
      historyDepthRef.current = landed;

      // Close things in priority order
      if (phoneRecentsOpen) { setRecentsOpen(false); return; }
      if (launcherOpen) { setLauncherOpen(false); return; }
      if (trayOpen) { setTrayOpen(false); return; }
      // On a phone the chat is full-screen and above every window, so it is
      // the top thing Back can close — and closing it is how the phone gets
      // from the chat it opened in to the desktop behind it. Its own menu or
      // sheet, when one is open, closes first (CHAT_MOBILE_BACK).
      if (isMobile && chatOpen) { if (!runMobileBack(CHAT_MOBILE_BACK)) setChatOpen(false); return; }
      // A screen inside the top app with a level above it: go up one level.
      if (runMobileBack()) return;
      // The icon menu over the folder closes first.
      if (openFolder) { if (ctxMenu) setCtxMenu(null); else setFolderOpen(null); return; }

      // Close topmost non-minimized window
      const visible = openWindows.filter(w => !w.minimized);
      if (visible.length > 0) {
        const top = visible.reduce((a, b) => a.zIndex > b.zIndex ? a : b);
        closeWindow(top.id);
        return;
      }
    };

    window.addEventListener("popstate", handleBack);
    return () => window.removeEventListener("popstate", handleBack);
  }, [launcherOpen, trayOpen, openWindows, closeWindow, isMobile, chatOpen, phoneRecentsOpen, openFolder, ctxMenu]);

  // ─── Poll for MCP-triggered UI actions (open app, notify, etc.) ───
  const openAppRef = useRef(openApp);
  openAppRef.current = openApp;
  // openApp with one identity for the page's life, for the props that hand it
  // on (a window's app): openApp itself is rebuilt on every window focus, open
  // and move, and each new one broke the memo of every window it reached.
  const openAppStable = useCallback(
    (appId: string, forceNew?: boolean, meta?: Record<string, string>) => openAppRef.current(appId, forceNew, meta),
    [],
  );

  // The assistant's open, with WHERE in the app to land when it names one: a
  // run, a team or a project of the Coding Agent (mcp/tools/desktop.ts). The
  // run and the team go through the same hand-offs the chat cards use, so a
  // cold open and an open window both land there; the project rides on the
  // window's meta.
  const openInside = useCallback((appId: string, target: Record<string, unknown> | null) => {
    const meta: Record<string, string> = {};
    if (target) {
      if (typeof target.runId === "string" && target.runId) { handoffCodingRun(target.runId); meta.runId = target.runId; }
      else if (typeof target.teamId === "string" && target.teamId) { handoffCodingTeam(target.teamId); meta.teamId = target.teamId; }
      else if (typeof target.projectId === "string" && target.projectId) meta.projectId = target.projectId;
      // `clawdle_open` (TASK-2881): which canvas, in a window, the mini mode or
      // present mode, there with the part to point at and how.
      if (appId === "clawdle") {
        if (typeof target.canvasId === "string" && target.canvasId) meta.canvasId = target.canvasId;
        if (target.mode === "mini") meta.mode = "mini";
        if (target.mode === "present") {
          meta.present = target.way === "frame" ? "frame" : "dim";
          if (typeof target.point === "string" && target.point) meta.point = target.point;
        }
      }
    }
    openAppRef.current(appId, false, Object.keys(meta).length ? meta : undefined);
  }, []);

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<OpenAppDetail>).detail;
      if (!detail?.appId) return;
      const meta = { ...(detail.maximize ? { maximize: "true" } : {}), ...(detail.meta ?? {}) };
      openAppRef.current(detail.appId, detail.forceNew === true, Object.keys(meta).length ? meta : undefined);
    };
    window.addEventListener(OPEN_APP_EVENT, handler);
    return () => window.removeEventListener(OPEN_APP_EVENT, handler);
  }, []);

  // The Coding Agent app asks for a terminal on a specific run: a live tail
  // while it works, or `claude-ds --resume` once it has finished. Through
  // openAppRef like the OPEN_APP_EVENT handler above: this listener used to
  // sit in a run-once effect holding the first render's openApp, whose
  // nextZIndex was still 100, so every terminal it opened landed BEHIND the
  // Coding Agent window the owner had just clicked in — and that effect never
  // removed the listener either.
  useEffect(() => {
    const handleOpenTerminal = (e: Event) => {
      const detail = (e as CustomEvent<{ command?: string; paste?: string; run?: string }>).detail;
      // `run`: a chat command card's Run — pasted and run ONCE in the new
      // window (TerminalApp's `runCommand`), never typed again by a reconnect
      // or a new shell. A command Run is not for (commandRunnable) is only
      // put at the prompt, whoever sent it.
      const run = detail?.run;
      if (typeof run === "string" && run) {
        openAppRef.current("terminal", true, commandRunnable(run) ? { run } : { paste: run });
        return;
      }
      // `paste`: a chat command card's Open in Terminal — the command put at
      // the new window's prompt, NOT run (TerminalApp's `pasteCommand`).
      const paste = detail?.paste;
      if (typeof paste === "string" && paste) {
        openAppRef.current("terminal", true, { paste });
        return;
      }
      const command = detail?.command;
      if (typeof command !== "string" || !command) return;
      // forceNew: a second run must get its own terminal rather than typing
      // into one already busy following the first. The command rides on THAT
      // window's record — it used to sit in shared state, so every Terminal
      // opened later, a plain one from the shelf included, retyped the last
      // run's command into its shell.
      openAppRef.current("terminal", true, { command });
    };
    window.addEventListener("clawbox:open-terminal", handleOpenTerminal);
    return () => window.removeEventListener("clawbox:open-terminal", handleOpenTerminal);
  }, []);

  /**
   * Finished coding runs AND teams waiting to be seen, newest first. `id` is
   * the run's or the team's; `kind` says which, and so where Open lands (the
   * run's page, or the team — `handoffCodingRun` / `handoffCodingTeam`). A
   * team's finish used to be a plain toast (2026-10-30).
   */
  const [codingNotices, setCodingNotices] = useState<{ id: string; kind: "run" | "team"; status: string; projectId: string | null; message: string; title?: string }[]>([]);
  // A finish card leaves on its own after a while — the owner asked for every
  // top-right card to "hide after some time" — and the run is always one
  // click away in the app. Keyed by id so a card re-shown by a ring replay
  // keeps its clock and never gets two.
  const dismissCodingNotice = useCallback((id: string) => {
    setCodingNotices(prev => prev.filter(n => n.id !== id));
  }, []);
  const codingNoticeKeys = useMemo(
    () => (noticesHeld ? [] : codingNotices.map(n => n.id)),
    [codingNotices, noticesHeld],
  );
  useAutoHide(codingNoticeKeys, dismissCodingNotice);

  /**
   * Entries of the decision inbox waiting on the owner (src/lib/coding-decisions.ts),
   * one card per entry, newest first: its choices as buttons and Open. A card
   * leaves when the entry closes — here, in the app, in a chat — and on its
   * own after a while like every other card: the inbox keeps the entry.
   */
  const [decisionNotices, setDecisionNotices] = useState<DecisionNoticeView[]>([]);
  const dismissDecisionNotice = useCallback((id: string) => {
    setDecisionNotices(prev => prev.filter(n => n.decisionId !== id));
  }, []);
  const decisionNoticeKeys = useMemo(
    () => (noticesHeld ? [] : decisionNotices.map(n => n.decisionId)),
    [decisionNotices, noticesHeld],
  );
  useAutoHide(decisionNoticeKeys, dismissDecisionNotice);
  // Whether this person may answer them: the decisions route's word, asked anew
  // for each new card, and again if it could not be read; null until it answers
  // (the card then has only Open).
  const [canAnswerDecisions, setCanAnswerDecisions] = useState<boolean | null>(null);
  // A read that left before a refusal says nothing after it.
  const answerRefusals = useRef(0);
  const newestDecision = decisionNotices[0]?.decisionId ?? null;
  useEffect(() => {
    if (!newestDecision) return;
    let live = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      const refusals = answerRefusals.current;
      const r = await fetch(`${DECISIONS_ROUTE}?limit=1`, { cache: "no-store" }).catch(() => null);
      const data = r?.ok ? await r.json().catch(() => null) as { canAnswer?: unknown } | null : null;
      if (!live || refusals !== answerRefusals.current) return;
      if (typeof data?.canAnswer === "boolean") setCanAnswerDecisions(data.canAnswer);
      else retry = setTimeout(() => void ask(), 3_000);
    };
    void ask();
    return () => { live = false; clearTimeout(retry); };
  }, [newestDecision]);


  // The owner-notice ring: `ui:pending-actions` holds an array of
  // { id, ts, ...action }, newest last, written through pushPendingAction()
  // in src/lib/pending-actions.ts by every server-side notice (ui_notify,
  // `clawbox notify`, the coding agent's finish card, the webapp icon nudge,
  // a power request asked or settled).
  // Readers never delete or rewrite it — the writer prunes it. The previous
  // single-value slot was deleted by whichever desktop polled first, so with
  // a phone, a second tab or the remote-control tunnel open, every other
  // desktop missed the notice. Each desktop instead remembers what it has
  // seen: a watermark with a few seconds of replay grace, plus the ids at or
  // past it. The coding card is deduped by run id and register_webapp is
  // idempotent, so a replay is harmless. Entries are stamped by the BOX's
  // clock, which can be minutes off before NTP syncs (no RTC), so the
  // watermark is baselined against the ring's own newest stamp on first
  // sight rather than the browser's clock — comparing across the two dropped
  // every notice while the box ran behind.
  useEffect(() => {
    // Wait for /users/me: every signed-in person polls the notice ring (they
    // all get the owner's desktop). The /users/me branch is what a desktop
    // that could not be told it may use the box's routes falls back to, for
    // the one thing it needs from this poll, the update lock below.
    if (ownerApiAccess === null || !viewerKnown) return;
    // A member of staff on an organisation box may not read the box's notice
    // ring (`kv`): their desktop polls /users/me, which carries the update
    // lock's header all the same.
    const ringReadable = ownerApiAccess && !orgMember;
    const pollUrl = ringReadable ? "/setup-api/kv?key=ui:pending-actions" : "/setup-api/users/me";
    let active = true;
    let polling = false;
    let lastSeenTs = Date.now() - 5_000;
    let baselined = false;
    let seen = new Set<string>();
    const handle = (action: Record<string, unknown>) => {
      if (action.type === "open_app" && typeof action.appId === "string") {
        // The agent's Google Chrome is the session screen's native window;
        // off that screen, or where the icon is only a link, not one for a poll to pop up.
        if (action.appId === DESKTOP_CHROME_APP_ID && (!onBoxScreen() || desktopChromeRef.current === "link")) return;
        openInside(action.appId, action.target && typeof action.target === "object" ? action.target as Record<string, unknown> : null);
      } else if (action.type === "open_card" && action.card === "new_app") {
        // The assistant opens the Create card itself (`ui_open_card`): the chat
        // has to be open before the card inside it can be seen, and the card
        // takes what it should open on — a project, the team switch.
        setChatOpen(true);
        setRecentsOpen(false);
        openNewAppCard({
          ...(typeof action.project === "string" && action.project ? { project: action.project } : {}),
          ...(action.team === true ? { team: true } : {}),
        });
      } else if (action.type === "coding_run") {
        // A run began (the run route says so, whoever asked): the chat's cards
        // re-ask the box at once instead of waiting for their slow poll — on
        // their quick start beat for a start, once for a refusal.
        notifyCodingRunStarted({ phase: typeof action.phase === "string" ? action.phase : undefined, runId: typeof action.runId === "string" ? action.runId : undefined });
      } else if (action.type === "coding_team" && typeof action.teamId === "string") {
        // A team began or settled (the team route and coding-team.ts say so).
        // Settled: the same top-right FINISH CARD a run gets, with Open landing
        // on the team; a toast could hand the app nothing. Either way the
        // chat's team card re-asks the box.
        const teamId = action.teamId;
        if (action.phase === "settled") {
          setCodingNotices(prev => (
            prev.some(n => n.id === teamId)
              ? prev
              : [{ id: teamId, kind: "team" as const, status: String(action.status ?? ""), projectId: typeof action.projectId === "string" ? action.projectId : null, message: String(action.message ?? ""), title: readWorkName(action).title }, ...prev].slice(0, 3)
          ));
        }
        notifyCodingTeamChanged();
      } else if (action.type === "coding_decision" && typeof action.decisionId === "string") {
        // An entry of the decision inbox opened or closed
        // (src/lib/coding-decision-notify.ts): opened is a card with its
        // choices, deduped by entry; closed takes the card away. Either way
        // an open Coding Agent window re-reads its inbox.
        const decisionId = action.decisionId;
        const notice = action.phase === "opened" ? readDecisionNotice(action) : null;
        if (notice) {
          setDecisionNotices(prev => (
            prev.some(n => n.decisionId === notice.decisionId) ? prev : [notice, ...prev].slice(0, 3)
          ));
        } else if (action.phase === "closed") {
          setDecisionNotices(prev => prev.filter(n => n.decisionId !== decisionId));
        }
        notifyCodingDecisionChanged();
      } else if (action.type === "register_webapp" && typeof action.appId === "string" && action.name && action.url) {
        const appId = action.appId;
        setInstalledApps(prev => prev.includes(appId) ? prev : [...prev, appId]);
        setInstalledMeta(prev => ({
          ...prev,
          [appId]: {
            name: String(action.name),
            color: typeof action.color === "string" && action.color ? action.color : "#f97316",
            iconUrl: typeof action.iconUrl === "string" ? action.iconUrl : "",
            webappUrl: String(action.url),
            ...webappRegistrationFlags(prev[appId], action.manifestLaunch),
          },
        }));
        setHiddenInstalledApps(prev => prev.includes(appId) ? prev.filter(id => id !== appId) : prev);
      } else if (action.type === "coding_agent" && typeof action.runId === "string") {
        // A finished coding run is something the owner may want to act on,
        // so it becomes a top-right CARD with a button rather than a toast
        // that slides away. Newest first, deduped by run id.
        const runId = action.runId;
        setCodingNotices(prev => (
          prev.some(n => n.id === runId)
            ? prev
            : [{ id: runId, kind: "run" as const, status: String(action.status ?? ""), projectId: typeof action.projectId === "string" ? action.projectId : null, message: String(action.message ?? ""), title: readWorkName(action).title }, ...prev].slice(0, 3)
        ));
        // A notice here can be the first this browser hears of a run — one
        // started from another device, or the server-side review pass that
        // follows a finish. Nudge the activity hook (idempotent: it only
        // re-asks the runs route) so an open chat shows the run card too — and
        // its card folds to its final line at once, not at the next poll.
        notifyCodingRunStarted({ phase: "settled", runId });
      } else if (action.type === "notify") {
        // A notice may name where it takes the owner — the email-approval
        // toast opens Settings → Email. The destination is checked against the
        // allowlist here as well as where it was written: the ring is a file
        // on disk in between, and one of its writers is the agent-driven
        // `ui_notify`.
        const detail = toastDetailForNotice(action);
        if (detail) window.dispatchEvent(new CustomEvent("clawbox:toast", { detail }));
      } else if (action.type === "power_approval") {
        // A power request was raised, answered or ran out
        // (src/lib/power-approval.ts). The notice carries nothing to show —
        // the prompt asks the owner-only approval route itself — so it is only
        // the word to ask NOW rather than at its slow safety poll.
        window.dispatchEvent(new Event(POWER_APPROVAL_EVENT));
      } else if (action.type === "mascot_move" && typeof action.cmd === "string") {
        // `ui_mascot_move`: this desktop's own mascot does it and answers at
        // once; the tool is waiting for the word. Too old, and the tool has
        // already said that nobody answered.
        if (boxNowMs() - Number(action.ts) > MASCOT_MOVE_FRESH_MS) return;
        const detail: MascotMoveDetail = { to: action.to as MascotMove };
        window.dispatchEvent(new CustomEvent(MASCOT_MOVE_EVENT, { detail }));
        // Nobody answered: the owner switched it off, or it is not on the page
        // (a page narrower than 768 px, a docked chat in the new look, the egg).
        const answer = detail.answer ?? (kv.get("clawbox-mascot-hidden") === "1" ? "hidden" : "absent");
        void fetch("/setup-api/kv", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "ui:pending-action",
            value: JSON.stringify({ type: MASCOT_ANSWER, cmd: action.cmd, why: answer }),
          }),
        }).catch(() => { /* the tool then says no desktop answered */ });
      }
    };
    const poll = async () => {
      if (!active || polling) return;
      polling = true;
      try {
        const sentAt = Date.now();
        const res = await (ringReadable ? fetch(pollUrl) : fetch(pollUrl, { cache: "no-store" }));
        // The desktop's most frequent question, owner or not: its answer's
        // Date header is what every "x ago" on the desktop is held to
        // (src/lib/box-clock.ts), so a browser whose clock is off does not
        // call a backup that just finished "in the future".
        noteBoxClock(res, sentAt);
        // An update took the box while this desktop was open. The middleware
        // redirects NAVIGATIONS to the updating page, and an open page makes
        // none — so without this it stayed here, kept polling, and went blank
        // when the rebuild stopped the web server under it; only a manual
        // reload reached the screen built for this. Read off a request the
        // desktop was making anyway, so no interval or endpoint exists for it.
        //
        // `replace`, not `assign`: the desktop this leaves is a page the
        // middleware would bounce straight back, so it must not be in history.
        if (res.headers.get(UPDATE_LOCK_HEADER) === "1") {
          window.location.replace(UPDATING_PAGE);
          return;
        }
        // The session is gone — expired, or revoked by a password change on
        // another device. A page that is already open never navigates, so the
        // middleware's /login redirect never reaches it either: it sat here as
        // a frozen desktop while this poll, the shield's, the chat's and the
        // notices' kept asking eight routes every one to two seconds and were
        // refused on every one (measured on a tunnel client, 2026-10-13: a
        // third of the box's requests, for an hour). Read off the same
        // request, like the lock above; a 403 is NOT this — the session is
        // fine and the desktop is simply not the owner's (TASK-1256).
        // Confirmed against the current session first: this poll may have
        // left before a sign-in in another tab (src/lib/session-expiry.ts).
        if (res.status === 401) {
          void confirmSessionStillValid();
          return;
        }
        if (res.ok && ringReadable) {
          // How old an entry is, judged on the one clock both sides agree on:
          // the response's own Date header, which is the BOX's clock — the same
          // clock that stamped the entry — so the skew this poll works around
          // everywhere else cannot creep back in here.
          //
          // The ring is pruned by its WRITER, so an entry nothing has pushed
          // over stays in it for hours, and the baseline below makes the newest
          // entry news on every fresh desktop: a "Coding agent finished" card
          // from two hours ago reappeared on every load and after every
          // dismissal. Nothing older than the ring's own TTL is news.
          const serverNow = Date.parse(res.headers.get("date") ?? "");
          const freshFrom = Number.isFinite(serverNow) ? serverNow - PENDING_ACTION_MAX_AGE_MS : 0;
          const data = await res.json();
          const ring = typeof data.value === "string" ? JSON.parse(data.value) : data.value;
          if (Array.isArray(ring)) {
            if (!baselined && ring.length > 0) {
              const newestRing = ring.reduce((max: number, e: unknown) => {
                const ts = e && typeof e === "object" && typeof (e as { ts?: unknown }).ts === "number" ? (e as { ts: number }).ts : 0;
                return ts > max ? ts : max;
              }, 0);
              if (newestRing > 0) {
                lastSeenTs = newestRing - 5_000;
                baselined = true;
              }
            }
            const present = new Set<string>();
            let newest = lastSeenTs;
            for (const entry of ring) {
              if (!entry || typeof entry !== "object") continue;
              const action = entry as Record<string, unknown>;
              const id = typeof action.id === "string" ? action.id : "";
              const ts = typeof action.ts === "number" ? action.ts : 0;
              if (!id || ts < lastSeenTs || ts < freshFrom) continue;
              // A decision's notice is written again under the SAME id when the
              // entry closes (or opens again): each write is news once.
              const seenKey = action.type === "coding_decision" ? `${id}@${ts}` : id;
              present.add(seenKey);
              if (seen.has(seenKey)) continue;
              seen.add(seenKey);
              if (ts > newest) newest = ts;
              handle(action);
            }
            // Ids the writer has pruned can be forgotten; what is left is
            // bounded by the ring's own cap.
            seen = new Set([...seen].filter(id => present.has(id)));
            lastSeenTs = newest;
          }
        }
      } catch {}
      polling = false;
    };
    // Every 2 s on a page that is on screen; behind a hidden tab every
    // RING_HIDDEN_POLL_MS instead — not paused, because the ring carries events
    // that expire (see the constant) — and at once on the way back. The box's
    // own screen keeps the 2 s while hidden (`ringHiddenPollMs`).
    const stop = setVisibleInterval(poll, RING_POLL_MS, { hiddenMs: ringHiddenPollMs });
    return () => { active = false; stop(); };
  }, [ownerApiAccess, viewerKnown, orgMember, openInside]);

  // Answers the KV requests framed webapps post — see src/lib/webapp-kv-bridge.ts.
  useEffect(() => attachWebappKvBridge(), []);
  // Hands a framed webapp its key to the box's local AI — src/lib/webapp-ai-bridge.ts.
  useEffect(() => attachWebappAiBridge(), []);

  // Surfaces a corner card when ClawBox or OpenClaw has a newer release.
  // Dismissals persist per exact target-version pair via SQLite so the user
  // isn't pestered across browsers or after a cache wipe.
  const [updateAvailable, setUpdateAvailableState] = useState<{
    // `updateAvailable` is `boolean | null` — null is "the device could not
    // check", which this card treats as the absent field it already handled:
    // no notice, because there is nothing it can honestly offer.
    clawbox: { current: string | null; target: string | null; updateAvailable?: boolean | null };
    openclaw: { current: string | null; target: string | null; updateAvailable?: boolean | null };
    // Which OpenClaw the card may name: none on the Hermes edition (see
    // `shipsOpenclaw` in src/lib/version-utils.ts).
    edition?: string;
  } | null>(null);
  // Mirrors `updateAvailable` so the dismiss handler can read the notice it is
  // dismissing WITHOUT an updater. Every writer advances it on the line before
  // its own state write — the same rule the custom wallpapers follow in this
  // file, and the reason there is no mirroring effect: an effect leaves a
  // window in which the ref is behind the state.
  //
  // As with the custom wallpapers above, the raw setter is renamed out of reach
  // so no writer can advance the state without the mirror.
  const updateAvailableRef = useRef<typeof updateAvailable>(null);
  const applyUpdateAvailable = useCallback((next: typeof updateAvailable) => {
    updateAvailableRef.current = next;
    setUpdateAvailableState(next);
  }, []);
  const lastVersionFingerprintRef = useRef<string | null>(null);
  // Gone for THIS session once its clock runs out — never recorded as a
  // dismissal, so the card is back after a reload and in the next session,
  // and Settings → System Update shows the same fact meanwhile.
  const [updateNoticeHidden, setUpdateNoticeHidden] = useState(false);

  useEffect(() => {
    // Updating the box is the owner's call, and so is the card offering it:
    // another user's desktop never asks (the update routes answer them 403).
    if (!ownerApis || !viewerKnown || !noticePolicy.update) return;
    let active = true;
    const checkVersions = async () => {
      try {
        const versionsRes = await fetch("/setup-api/update/versions");
        if (!active || !versionsRes.ok) return;
        const data = await versionsRes.json();
        // OpenClaw only where the device has one the update keeps current: a
        // Hermes box that a swap left an old core on was offered an OpenClaw
        // update here on every start that its updater would never perform.
        const { clawbox: clawboxNeedsUpdate, openclaw: openclawNeedsUpdate } = updateNoticeComponents(data);
        // Fingerprint covers both targets *and* currents — bumping the device
        // version after an update should retire a stale "available" card even
        // if the next-target hasn't shifted yet.
        const fingerprint = `${data.clawbox?.current ?? ""}|${data.clawbox?.target ?? ""}|${data.openclaw?.current ?? ""}|${data.openclaw?.target ?? ""}`;
        if (fingerprint === lastVersionFingerprintRef.current) return;
        lastVersionFingerprintRef.current = fingerprint;

        if (!clawboxNeedsUpdate && !openclawNeedsUpdate) {
          applyUpdateAvailable(null);
          return;
        }
        // Only hit the dismissal store when we actually have something to suppress.
        const dismissalRes = await fetch("/setup-api/update/dismissal");
        let dismissed: string | null = null;
        if (dismissalRes.ok) {
          try { dismissed = (await dismissalRes.json()).fingerprint ?? null; } catch {}
        }
        const dismissalFingerprint = `${data.clawbox?.target ?? ""}|${data.openclaw?.target ?? ""}`;
        applyUpdateAvailable(dismissed === dismissalFingerprint ? null : data);
        // A different pair of versions is a different notice.
        setUpdateNoticeHidden(false);
      } catch { /* network blip — try again next interval */ }
    };
    checkVersions();
    // Not asked behind a hidden tab; a check that fell due meanwhile is made
    // the moment the page is visible again.
    const stop = setVisibleInterval(checkVersions, 30 * 60 * 1000);
    return () => { active = false; stop(); };
  }, [applyUpdateAvailable, ownerApis, viewerKnown, noticePolicy.update]);

  const updateNoticeKeys = useMemo(
    () => (updateAvailable && !updateNoticeHidden && !noticesHeld ? ["update"] : []),
    [updateAvailable, updateNoticeHidden, noticesHeld],
  );
  const hideUpdateNotice = useCallback(() => setUpdateNoticeHidden(true), []);
  useAutoHide(updateNoticeKeys, hideUpdateNotice);

  const dismissUpdateNotification = useCallback(() => {
    // The POST is OUTSIDE the updater. React is entitled to run an updater
    // twice, so this dismissal was recorded once per render attempt rather than
    // once per click — two POSTs to /setup-api/update/dismissal, two
    // `sqliteSet`s. Idempotent, which is exactly why nobody had seen it.
    const current = updateAvailableRef.current;
    if (current) {
      const fingerprint = `${current.clawbox?.target ?? ""}|${current.openclaw?.target ?? ""}`;
      fetch("/setup-api/update/dismissal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fingerprint }),
      }).catch(() => { /* will retry next dismiss */ });
    }
    applyUpdateAvailable(null);
  }, [applyUpdateAvailable]);

  // Through openAppRef — the openApp of the latest render — so this callback
  // keeps one identity for the page's life: the chat takes it as a prop, and
  // `[openApp]` (a new openApp on every window focus or move) broke the chat's
  // memo() each time.
  const openSettingsSection = useCallback((section: "ai" | "localAi" | "system" | "update" | "appearance") => {
    (window as Window & { __clawboxPendingSettingsSection?: string }).__clawboxPendingSettingsSection = section;
    window.dispatchEvent(new CustomEvent("clawbox:open-settings-section", { detail: { section } }));
    openAppRef.current("settings");
  }, []);

  // The What's new dialog leaves on its own after NOTICE_AUTO_HIDE_MS, as the
  // cards did, so a box's own screen with nobody at it is not covered for
  // good — but only while nobody has touched it: an owner paging through the
  // slides keeps it until they close it. Leaving on its own is not recorded,
  // so it is back on the next load until it is dismissed.
  const [whatsNewEngaged, setWhatsNewEngaged] = useState(false);
  const engageWhatsNew = useCallback(() => setWhatsNewEngaged(true), []);
  const whatsNewKeys = useMemo(
    () => (whatsNew.visible && !whatsNewEngaged ? ["whats-new"] : []),
    [whatsNew.visible, whatsNewEngaged],
  );
  useAutoHide(whatsNewKeys, whatsNew.hide);

  // The system update lives in Settings → System Update now; the notice's
  // button lands there rather than on the old standalone window.
  const openUpdateSettings = useCallback(() => {
    openSettingsSection("update");
    dismissUpdateNotification();
  }, [openSettingsSection, dismissUpdateNotification]);

  const openClawAiProviderSettings = useCallback(() => {
    const w = window as Window & {
      __clawboxPendingSettingsSection?: string;
      __clawboxPendingAiProvider?: string;
    };
    w.__clawboxPendingSettingsSection = "ai";
    w.__clawboxPendingAiProvider = "clawai";
    window.dispatchEvent(new CustomEvent("clawbox:open-settings-section", { detail: { section: "ai" } }));
    window.dispatchEvent(new CustomEvent("clawbox:select-ai-provider", { detail: { providerId: "clawai" } }));
    openAppRef.current("settings");
    setShowClawAiOfferNotification(false);
  }, []);

  const openClawKeepOrAiProvider = useCallback(() => {
    if (clawAiAuthenticated) {
      openApp("clawkeep");
      return;
    }
    openClawAiProviderSettings();
  }, [clawAiAuthenticated, openApp, openClawAiProviderSettings]);

  // ─── Telegram pairing: desktop popup when a new access request lands ───
  // Polls the pairing store (a fast file read) so a new request surfaces even
  // when Settings is closed. De-duped by code via localStorage so a dismissed
  // request doesn't pop again.
  const [pairingRequests, setPairingRequests] = useState<PairingRequestCard[]>([]);
  const [approvingPairCode, setApprovingPairCode] = useState<string | null>(null);
  // Codes whose Approve POST has not answered yet. `pairing approve` takes the
  // request out of the store about 5 s into a POST of about 12 s, and a poll
  // in between would take the card off screen under the owner's click; the
  // handler removes it once the POST says approved. A ref, so it re-renders nothing.
  const approvingPairCodesRef = useRef(new Set<string>());

  // Requests whose card has timed out in this session. Not the persisted
  // dismissal list: that is the owner's "no", this is only "not on screen".
  const expiredPairCodesRef = useRef(new Set<string>());

  const loadDismissedPairCodes = useCallback((): Set<string> => {
    try { return new Set(JSON.parse(localStorage.getItem("clawbox:telegram-pairing-dismissed") || "[]")); }
    catch { return new Set(); }
  }, []);

  useEffect(() => {
    // The Telegram bot is the owner's, and so is approving who may talk to it.
    if (!boxApis) return;
    let active = true;
    let polling = false;
    // 3 s with a bot, 20 s without (pairing-poll-cadence.ts).
    const cadence = pairingPollCadence(PAIRING_POLL_MS, PAIRING_NO_BOT_POLL_MS);
    const poll = async () => {
      if (!active || polling || !cadence.shouldAsk()) return;
      polling = true;
      try {
        const res = await fetch("/setup-api/telegram/pairing?poll=1", { cache: "no-store" });
        if (res.ok) {
          const data = await res.json();
          cadence.answered(data);
          // The list the cards would draw, kept as the SAME array when it is
          // what is on screen already. A new array — even an empty one on a
          // box with no bot, which is every answer there — re-rendered the
          // whole desktop on every poll for nothing that had changed.
          let next: PairingRequestCard[] = [];
          // `unknown` is not "no bot": the route could not read this device's
          // Telegram credential, and it still answers with the pairing store,
          // which is a different file. Reading that third state as an empty
          // list is what cleared a waiting access request off every screen.
          if ((data.configured || data.unknown) && Array.isArray(data.pending)) {
            const dismissed = loadDismissedPairCodes();
            const expired = expiredPairCodesRef.current;
            next = data.pending.filter((r: { code?: string }) => r.code && !dismissed.has(r.code) && !expired.has(r.code));
          }
          const approving = [...approvingPairCodesRef.current];
          setPairingRequests((prev) => {
            // A card whose Approve is on the way keeps its place until the
            // POST answers, even when the store has already let it go.
            const shown = [...next];
            prev.forEach((card, i) => {
              const inFlight = approving.some((code) => samePairingToken(card.code, code));
              if (inFlight && !shown.some((r) => samePairingToken(r.code, card.code))) shown.splice(i, 0, card);
            });
            return samePairingRequests(prev, shown) ? prev : shown;
          });
        }
      } catch {}
      polling = false;
    };
    poll();
    // Requests are state, re-read in full on every poll: behind a hidden tab
    // the poll waits, and the page asks at once when it is visible again.
    const stop = setVisibleInterval(poll, PAIRING_POLL_MS);
    return () => { active = false; stop(); };
  }, [loadDismissedPairCodes, boxApis]);

  const approvePairingRequest = useCallback(async (code: string) => {
    if (!code) return;
    setApprovingPairCode(code);
    approvingPairCodesRef.current.add(code);
    try {
      const res = await fetch("/setup-api/telegram/pairing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setPairingRequests((prev) => prev.filter((r) => !samePairingToken(r.code, code)));
        window.dispatchEvent(new CustomEvent("clawbox:telegram-approved", { detail: { code } }));
        window.dispatchEvent(new CustomEvent("clawbox:toast", { detail: { message: "Approved — the bot let them know." } }));
      } else {
        window.dispatchEvent(new CustomEvent("clawbox:toast", { detail: { message: data.error || "Couldn't approve — the code may have expired." } }));
      }
    } catch {
      window.dispatchEvent(new CustomEvent("clawbox:toast", { detail: { message: "Couldn't approve — please try again." } }));
    } finally {
      approvingPairCodesRef.current.delete(code);
      setApprovingPairCode(null);
    }
  }, []);

  const pairingNoticeKeys = useMemo(
    () => (noticesHeld ? [] : pairingRequests.map((r) => r.code).filter((code): code is string => Boolean(code))),
    [pairingRequests, noticesHeld],
  );
  const expirePairingNotice = useCallback((code: string) => {
    expiredPairCodesRef.current.add(code);
    setPairingRequests((prev) => prev.filter((r) => r.code !== code));
  }, []);
  useAutoHide(pairingNoticeKeys, expirePairingNotice);

  const dismissPairingRequest = useCallback((code: string) => {
    const dismissed = loadDismissedPairCodes();
    if (code) dismissed.add(code);
    try { localStorage.setItem("clawbox:telegram-pairing-dismissed", JSON.stringify([...dismissed])); } catch {}
    setPairingRequests((prev) => prev.filter((r) => r.code !== code));
  }, [loadDismissedPairCodes]);

  const openTelegramPairingSettings = useCallback(() => {
    (window as Window & { __clawboxPendingSettingsSection?: string }).__clawboxPendingSettingsSection = "telegram";
    window.dispatchEvent(new CustomEvent("clawbox:open-settings-section", { detail: { section: "telegram" } }));
    openApp("settings");
  }, [openApp]);

  // If an approval happens elsewhere (the Settings list), drop that request from
  // the popup so it doesn't linger.
  useEffect(() => {
    const onApproved = (e: Event) => {
      const code = (e as CustomEvent<{ code?: string }>).detail?.code;
      if (code) setPairingRequests((prev) => prev.filter((r) => !samePairingToken(r.code, code)));
    };
    window.addEventListener("clawbox:telegram-approved", onApproved);
    return () => window.removeEventListener("clawbox:telegram-approved", onApproved);
  }, []);

  const updateWindowGeometry = useCallback((windowId: string, geo: { x: number; y: number; width: number; height: number }) => {
    setOpenWindows((prev) =>
      prev.map((w) => w.id === windowId ? { ...w, x: geo.x, y: geo.y, width: geo.width, height: geo.height } : w)
    );
  }, []);

  const updateWindowMode = useCallback((windowId: string, mode: WindowMode) => {
    setOpenWindows((prev) =>
      prev.map((w) => w.id === windowId
        ? {
          ...w,
          ...mode.geometry,
          maximized: mode.maximized || undefined,
          snapped: mode.snapped ?? undefined,
          restore: mode.restore ?? undefined,
          ask: undefined,
          askDone: w.ask?.n ?? w.askDone,
        }
        : w)
    );
  }, []);

  const updateTerminalState = useCallback((windowId: string, terminal: SavedTerminalTabs) => {
    setOpenWindows((prev) => {
      const at = prev.findIndex((w) => w.id === windowId);
      if (at < 0) return prev;
      const next = prev.slice();
      next[at] = { ...prev[at], terminal };
      return next;
    });
  }, []);

  // One identity for the page's life — every window takes it, through
  // DesktopWindow's memo — so it reads the counter off its ref, the way
  // raiseChat does, and advances the ref with the state.
  const focusWindow = useCallback((windowId: string) => {
    const next = nextZIndexRef.current;
    // Already the top surface: nothing has taken a layer since it did — no
    // window and not the chat, which draw from the same counter — and nothing
    // shares its layer (the shelf restores an app's minimized windows onto one
    // value, where the DOM order decides), so a new one would change no
    // stacking order. Grabbing the title bar of the window in front (a click,
    // a drag) used to spin the counter and re-render the whole desktop for
    // nothing; ChromeWindow asks on every grab and leaves the answer to this.
    const self = openWindowsRef.current.find((w) => w.id === windowId);
    if (
      self && self.zIndex === next - 1 && chatZIndexRef.current !== self.zIndex
      && !openWindowsRef.current.some((w) => w !== self && w.zIndex >= self.zIndex)
    ) return;
    nextZIndexRef.current = next + 1;
    setOpenWindows((prev) =>
      prev.map((w) => (w.id === windowId ? { ...w, zIndex: next } : w))
    );
    setNextZIndex(next + 1);
  }, []);

  const minimizeWindow = useCallback((windowId: string) => {
    setOpenWindows((prev) =>
      prev.map((w) => (w.id === windowId ? { ...w, minimized: true } : w))
    );
  }, []);

  // ─── Phone navigation (TASK-3302) ───
  // Home: every window minimized — each stays a card in Recents — and the
  // chat, the launcher, the tray and the overview closed.
  const goPhoneHome = useCallback(() => {
    setLauncherOpen(false);
    setTrayOpen(false);
    closeChat();
    setRecentsOpen(false);
    setOpenWindows((prev) => (prev.some((w) => !w.minimized) ? prev.map((w) => (w.minimized ? w : { ...w, minimized: true })) : prev));
  }, [closeChat]);
  const togglePhoneRecents = useCallback(() => {
    setLauncherOpen(false);
    setTrayOpen(false);
    setRecentsOpen((open) => !open);
  }, []);
  // A card tapped in Recents: that window, restored and in front. The chat's
  // is open under the overview; any other window needs it out of the way.
  const switchPhoneWindow = useCallback((windowId: string) => {
    setRecentsOpen(false);
    if (windowId === PHONE_CHAT_CARD) return;
    closeChat();
    setOpenWindows((prev) => prev.map((w) => (w.id === windowId && w.minimized ? { ...w, minimized: false } : w)));
    focusWindow(windowId);
  }, [closeChat, focusWindow]);
  // Back from a gesture or the bar's button: one history step, so the
  // popstate handler closes the next thing in its order and the history
  // depth stays in step with what is open.
  const phoneBack = useCallback(() => { window.history.back(); }, []);

  const handleShelfAppClick = useCallback((appId: string) => {
    vibrate(10);
    // Web on the laptop's kiosk: back to the page the owner was last on. Only
    // with none open does it open a new one, the way the desktop icon does.
    if (appId === KIOSK_PAGES_APP_ID && kioskPages.length > 0) {
      activateKioskTab(kioskPages[0].id);
      return;
    }
    const appWindows = openWindows.filter((w) => w.appId === appId);
    if (appWindows.length === 0) {
      openApp(appId);
      return;
    }

    // Check if any are minimized — restore them all
    const anyMinimized = appWindows.some(w => w.minimized);
    if (anyMinimized) {
      setOpenWindows((prev) =>
        prev.map((w) =>
          w.appId === appId && w.minimized
            ? { ...w, minimized: false, zIndex: nextZIndex }
            : w
        )
      );
      setNextZIndex((z) => z + 1);
      return;
    }

    // If the top window of this app is active, minimize all
    const topWindow = appWindows.reduce((a, b) => (a.zIndex > b.zIndex ? a : b));
    if (getActiveWindowId() === topWindow.id) {
      appWindows.forEach(w => minimizeWindow(w.id));
    } else {
      // Bring all to front, top window on top — on the LAST of the slots they
      // take. It used to take `z + n` after the others had counted `z` up, so
      // when it came last in the list it stood on or past the counter's next
      // free slot, and the next window, chat or bubble raised tied with it.
      const z0 = nextZIndex;
      const n = appWindows.length;
      setOpenWindows((prev) => {
        let z = z0;
        return prev.map((w) => {
          if (w.appId !== appId) return w;
          return { ...w, zIndex: w.id === topWindow.id ? z0 + n - 1 : z++ };
        });
      });
      setNextZIndex((z) => z + n);
    }
  }, [openWindows, openApp, minimizeWindow, getActiveWindowId, nextZIndex, kioskPages, activateKioskTab, vibrate]);

  const pinnedApps = allApps.filter((a) => isAppPinned(a.id));

  // The desktop's appearance as Settings shows and changes it, as ONE value per
  // change of it. Handed to Settings windows only (see DesktopWindow): built
  // inline on every desktop render, it was a new object each time, and the
  // Settings app re-rendered with every render of the desktop.
  const settingsUi = useMemo<UISettings>(() => ({
    // What is on screen, not what the box holds: the panel must not
    // highlight — or name — a slot this browser cannot show.
    wallpaperId: renderedWallpaperId,
    wpFit,
    wpBgColor,
    wpOpacity: paintedWpOpacity,
    mascotHidden,
    wallpapers,
    customWallpapers,
    onWallpaperChange: setWallpaperId,
    onWpFitChange: setWpFit,
    onWpBgColorChange: setWpBgColor,
    onWpOpacityChange: setWpOpacity,
    onMascotToggle: setMascotHidden,
    liveWallpaperId: liveWallpaper ?? "",
    onLiveWallpaperChange: setLiveWallpaper,
    onWallpaperUpload: () => wallpaperInputRef.current?.click(),
    onCustomWallpaperDelete: (idx: number) => {
      // Same as the upload above: outside the updater, and off the
      // ref rather than off `prev`.
      const before = customWallpapersRef.current;
      const next = before.filter((_, i) => i !== idx);
      // Nothing was removed, so nothing is renumbered.
      if (!storeCustomWallpapers(next, "Could not remove that wallpaper — this browser is not letting the page store them.")) return;
      // `custom-<n>` is an INDEX into that list, so deleting one
      // renumbers every picture after it. Through the SHARED rule,
      // which is also what src/app/app/[id]/page.tsx's handler and
      // the background below now use — and the fallback is the
      // harness's own art, so a Hermes box does not land on the
      // ClawBox wallpaper.
      // Off the STORED id, not the rendered one: this is the write
      // that goes to the box, and it must renumber what the box
      // actually holds. `before` is the list as it stood immediately
      // ahead of THIS delete — captured before the store above, which
      // advances the ref to the shortened one — and it is what tells
      // the rule whether the saved id was an index into this
      // browser's list at all.
      //
      // Nothing chosen yet is nothing to renumber: the fallback on
      // screen is a built-in, so no `custom-<n>` can be pointing into
      // this list, and writing one now would persist a selection the
      // owner never made.
      if (wallpaperId === null) return;
      setWallpaperId(wallpaperIdAfterDelete(wallpaperId, idx, before, persistableFallbackWallpaperId));
    },
  }), [renderedWallpaperId, wpFit, wpBgColor, paintedWpOpacity, mascotHidden, wallpapers, customWallpapers, storeCustomWallpapers, wallpaperId, persistableFallbackWallpaperId, liveWallpaper]);

  // The desktop's side of every window, one value for the page's life — every
  // member is a callback with one identity — so a window's memo (DesktopWindow,
  // ChromeWindow) holds through every desktop render that does not concern it.
  const windowActions = useMemo<WindowActions>(() => ({
    openApp: openAppStable,
    installApp: handleInstallApp,
    requestUninstall: requestUninstallApp,
    setupComplete: handleSetupComplete,
    terminalState: updateTerminalState,
    close: closeWindow,
    focus: focusWindow,
    minimize: minimizeWindow,
    geometry: updateWindowGeometry,
    mode: updateWindowMode,
  }), [openAppStable, handleInstallApp, requestUninstallApp, handleSetupComplete, updateTerminalState, closeWindow, focusWindow, minimizeWindow, updateWindowGeometry, updateWindowMode]);

  const activeWindowId = getActiveWindowId();

  // ─── The assistant's hands on this desktop (TASK-4062) ───
  // What a command may do here is what the mouse does: these ARE the functions
  // of the icons, title bars, bar and menus, with the desktop as last drawn.
  // Read anew at every step of a command (src/lib/desktop-hands.ts), which
  // answers with what it then sees.
  const chatControlRef = useRef<ChatControl | null>(null);
  const [chatWindowControls] = useState(() => new Map<string, React.RefObject<ChatControl | null>>());
  const windowAskRef = useRef(0);
  const deskControls = (): DeskControls => {
    const drawn = new Map(allApps.map((app) => [app.id, app]));
    return {
      layout: isMobile ? "phone" : isTablet ? "tablet" : "desktop",
      insets: { left: chatLeftInset, right: chatRightInset },
      apps: allApps
        // Google Chrome is a native window of the box's own screen, and only an icon with a link elsewhere.
        .filter((app) => app.type !== "chrome" || (onBoxScreen() && desktopChrome !== "link"))
        .map((app) => ({
          id: app.id,
          name: resolveAppName(app),
          kind: app.type === "chat" ? "chat" : app.type === "external" || app.type === "chrome" || (app.type === "webapp" && app.launch === "window") ? "outside" : "window",
        })),
      windows: openWindows.flatMap((win) => {
        const app = drawn.get(win.appId);
        return app ? [{ ...win, title: resolveAppName(app) }] : [];
      }),
      openApp: (appId, inside, isAnother) => {
        if (isAnother) openAppRef.current(appId, true);
        else openInside(appId, inside ?? null);
        // The phone's chat stands over every app.
        if (isMobile) { closeChat(); setRecentsOpen(false); }
      },
      showWindow: (id) => {
        if (isMobile) { switchPhoneWindow(id); return; }
        setOpenWindows((prev) => (prev.some((w) => w.id === id && w.minimized) ? prev.map((w) => (w.id === id ? { ...w, minimized: false } : w)) : prev));
        focusWindow(id);
      },
      minimizeWindow,
      closeWindow,
      askWindow: (id, to, at, sized) => {
        const n = ++windowAskRef.current;
        setOpenWindows((prev) => prev.map((w) => (w.id === id ? { ...w, ask: { n, to, at, sized } } : w)));
        return n;
      },
      chat: {
        open: chatOpen,
        zIndex: chatZIndex,
        control: chatControlRef.current,
        show: () => { setChatOpen(true); setRecentsOpen(false); raiseChat(); },
        close: closeChat,
      },
      chatWindows: isMobile ? [] : chatWindows.map(({ session, title, zIndex }) => ({ session, title, zIndex, control: chatWindowControls.get(session)?.current ?? null })),
      showChatWindow: raiseChatWindow,
      closeChatWindow,
      icons: isMobile ? [] : allIconIds.map((id) => {
        const appId = id.startsWith("desktop-") ? id.slice("desktop-".length) : `installed-${id}`;
        const app = drawn.get(appId);
        return { id, appId, name: app ? resolveAppName(app) : appId, ...iconLayout[id] };
      }),
      moveIcon: (id, slot) => {
        const to = { row: Math.min(slot.row, iconGeometry.rowsPerColumn - 1), col: Math.min(slot.col, iconGeometry.cols - 1) };
        // A drop lands in FRONT of the icon it is let go over: going forward,
        // that is one cell short of the cell that was named.
        if (slotIndex(to, iconGeometry) > slotIndex(iconLayout[id], iconGeometry)) to[iconGeometry.flow === "column" ? "row" : "col"] += 1;
        const moved = (positions: IconLayout) => moveIcon(id, to, allIconIds, positions, iconGeometry, iconCanonicalOrder);
        setIconPositions(moved);
        return !layoutsEqual(iconLayout, layoutIcons(allIconIds, moved(iconPositions), iconGeometry, iconCanonicalOrder));
      },
      addIcon: handleAddToDesktop,
      removeIcon: handleRemoveFromDesktop,
      arrangeIcons,
      iconsArranged: () => layoutsEqual(iconLayout, layoutIcons(allIconIds, {}, iconGeometry, iconCanonicalOrder)),
      pinned: pinnedApps.map((app) => app.id),
      pin: handlePinApp,
      unpin: handleUnpinApp,
      menu: phonePortrait ? null : { open: launcherOpen, set: (open) => { setTrayOpen(false); setLauncherOpen(open); } },
      pages: phonePortrait ? { at: phonePage, of: Math.max(1, phonePages), show: (n) => { goPhoneHome(); setPhonePage(n); } } : null,
      backSettled: () => historyDepthRef.current === backDepth && ignoredPopsRef.current <= 0,
    };
  };
  const deskControlsRef = useRef(deskControls);
  // After the effects above, not before them: the one that settles the icons' order
  // would undo a command that acted on a state it had not seen yet.
  useEffect(() => { deskControlsRef.current = deskControls; });
  useDesktopLine({
    // Once it stands as it was left, and never a member of staff's: their assistant has no tools for it.
    on: ownerApis && viewerKnown && !orgMember && setupChecked && !setupRequired && prefsRead && desktopRestored,
    describe: () => ({
      // The box's own screen loads the box by its loopback name. `isBoxOwnScreen()` alone is true
      // too for the kiosk of ANOTHER ClawBox that shows this desktop (Ctrl+Shift+2 there).
      name: `${onBoxScreen() && isBoxOwnScreen() ? "the ClawBox's own screen" : isMobile ? "a phone" : isTablet ? "a tablet" : "a computer's browser"} (${window.innerWidth}x${window.innerHeight})`,
      phone: isMobile,
    }),
    run: (command) => runDesktopCommand(command, () => deskControlsRef.current()),
  });

  // Installed store apps drawn on the desktop. Uses the SAME visibility memo as
  // the layout maths above — if the two disagree, a hidden app keeps its slot.
  // Upright on a phone, every installed app (the home pages, TASK-3386).
  const installedAppDefs = phoneHomeInstalledIds
    .map((appId) => {
      const meta = installedMeta[appId];
      if (!meta) return null;
      return { id: appId, name: meta.name, description: "", rating: 0, color: meta.color, category: "", iconUrl: meta.iconUrl } as StoreApp;
    })
    .filter((a): a is StoreApp => a !== null);

  // Built-in apps with desktop shortcuts (hide the other harness's apps);
  // upright on a phone, every built-in app.
  const desktopBuiltinApps = phoneHomeBuiltinIds
    .map((appId) => apps.find((a) => a.id === appId))
    .filter((a): a is AppDef => !!a);

  // The phone's folders (TASK-3950): their apps are drawn in them, not on a page.
  const phoneFolders = (phoneHome?.drawn ?? []).map((folder) => ({
    ...folder,
    label: folder.name ?? t("desktop.folder.name"),
    apps: folder.apps.flatMap((id): PhoneFolderApp[] => {
      const builtin = desktopBuiltinApps.find((app) => id === `desktop-${app.id}`);
      const app = builtin ?? installedAppDefs.find((app) => app.id === id);
      return app ? [{
        id,
        name: builtin ? resolveAppName(builtin) : app.name,
        tile: (
          <span data-desk-part={builtin ? "tile" : "tile-own"} className="w-14 h-14 rounded-2xl flex items-center justify-center shadow-lg ring-1 ring-black/20" style={{ backgroundColor: app.color }}>
            {builtin ? <AppIcon id={builtin.id} size="w-7 h-7" /> : <InstalledAppIcon appId={app.id} iconUrl={(app as StoreApp).iconUrl} name={app.name} size="w-7 h-7" />}
          </span>
        ),
        linked: !builtin && !!publicAppLinks.links[id],
      }] : [];
    }),
  }));
  const inPhoneFolder = new Set((phoneHome?.drawn ?? []).flatMap((folder) => folder.apps));
  const folderView = openFolder && phoneFolders.find((folder) => folder.id === openFolder.id);
  // The icon menu's way into a folder and out of one, without dragging: the
  // folders an app can go into, and the apps on a page a new one can start with.
  const foldersFor = (id: string) => phoneFolders.filter((folder) => !folder.apps.some((app) => app.id === id));
  const folderPartners = (id: string) => [
    ...installedAppDefs.map((app) => ({ id: app.id, name: app.name })),
    ...desktopBuiltinApps.map((app) => ({ id: `desktop-${app.id}`, name: resolveAppName(app) })),
  ].filter((app) => app.id !== id && !inPhoneFolder.has(app.id));
  // In the cell of the app whose menu it is; of the other one when that app is in a folder.
  const newPhoneFolder = (id: string, partner: string) => changePhoneHome(inPhoneFolder.has(id) ? id : partner, (home) => (
    inPhoneFolder.has(id) ? joinPhoneFolder(home, id, partner) : joinPhoneFolder(home, partner, id)
  ));
  const removeFromPhoneFolder = (id: string) => changePhoneHome(id, (home) => (
    leavePhoneFolder(home, id, home.layout[phoneFolderOf(home.folders, id) ?? id], GRID_COLS, phonePortrait ? phonePageRowCount : undefined)
  ));

  // Every app for the launcher (installed ones included), as ONE value per
  // change of what it shows — the apps, their names in the desktop's language,
  // which are pinned. Built inline in the launcher's props it was a new list
  // with new icon elements on every desktop render, so the launcher's memo
  // never held and its whole grid was rebuilt for a window focus or a poll.
  const launcherApps = useMemo(() => allApps
    .filter((app) => app.id !== "setup")
    .map((app) => ({
      id: app.id,
      name: t(app.name) || app.name,
      color: app.color,
      icon: app.storeApp
        ? <InstalledAppIcon appId={app.storeApp.id} iconUrl={app.storeApp.iconUrl} name={app.storeApp.name} />
        : <AppIcon id={app.id} />,
      isPinned: isAppPinned(app.id),
    })), [allApps, t, isAppPinned]);
  // The launcher's and the tray's way out, one identity each for the page's
  // life, for the same memo.
  const closeLauncher = useCallback(() => setLauncherOpen(false), []);
  const closeTray = useCallback(() => setTrayOpen(false), []);
  // For the shelf's shield and the phone's system panel.
  const clawkeepStatus = { protection: clawkeepProtection, unconfigured: clawkeepUnconfigured, busy: clawkeepBusy, restoring: clawkeepRestoring, refusal: clawkeepRefusal, repairRunning: clawkeepRepairRunning };
  const phonePanel = phonePortrait
    ? { top: kioskIconReserve, clawkeepStatus, clawAiAuthenticated, onClawKeep: orgMember ? undefined : openClawKeepOrAiProvider }
    : undefined;

  // ─── Global drag-and-drop file upload ───
  // The overlay comes down on any drop in the page, also one an app's own
  // drop zone took, and when the drags go quiet: it never outlives a drag.
  const { dragOver: desktopDragOver, reset: resetDesktopDrag, dropHandlers: desktopDragHandlers } = useDesktopFileDrag();
  const [uploadStatus, setUploadStatus] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const formatBytes = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  };

  const uploadFileWithProgress = useCallback((file: File, dir: string, onProgress: (pct: number) => void): Promise<{ ok: boolean; error?: string }> => {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", `/setup-api/files?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(file.name)}`);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve({ ok: true });
        } else {
          try {
            const data = JSON.parse(xhr.responseText);
            resolve({ ok: false, error: data.error });
          } catch {
            resolve({ ok: false, error: `Upload failed (${xhr.status})` });
          }
        }
      };
      xhr.onerror = () => resolve({ ok: false, error: "Network error" });
      xhr.send(file);
    });
  }, []);

  const handleDesktopDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    resetDesktopDrag();
    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;
    const dir = "/home/clawbox/Downloads";
    const total = files.length;
    const totalSize = Array.from(files).reduce((sum, f) => sum + f.size, 0);

    // Check available disk space before uploading
    try {
      const res = await fetch(`/setup-api/files?dir=${encodeURIComponent(dir)}`);
      if (res.ok) {
        const data = await res.json();
        if (typeof data.availableSpace === 'number' && totalSize > data.availableSpace) {
          setUploadStatus(`Not enough disk space. Need ${formatBytes(totalSize)}, only ${formatBytes(data.availableSpace)} available.`);
          setTimeout(() => setUploadStatus(null), 5000);
          return;
        }
      }
    } catch { /* proceed anyway */ }

    let ok = 0;
    setUploadProgress(0);
    for (let i = 0; i < total; i++) {
      const file = files[i];
      setUploadStatus(`Uploading ${file.name} (${i + 1}/${total})...`);
      const result = await uploadFileWithProgress(file, dir, (pct) => {
        const overallPct = Math.round(((i + pct / 100) / total) * 100);
        setUploadProgress(overallPct);
      });
      if (result.ok) {
        ok++;
      } else if (result.error) {
        setUploadStatus(result.error);
        setUploadProgress(0);
        setTimeout(() => { setUploadStatus(null); }, 5000);
        return;
      }
    }
    setUploadStatus(`Uploaded ${ok}/${total} file(s)`);
    setUploadProgress(100);
    setTimeout(() => { setUploadStatus(null); setUploadProgress(0); }, 3000);
  }, [uploadFileWithProgress, resetDesktopDrag]);

  // Long work Settings started (an install, a model download), which runs on
  // whether or not Settings is open: one card each, with its steps, bar, time
  // left and log. Owner's routes started it, so the owner's desktop asks.
  const backgroundTasks = useBackgroundTasks(boxApis);

  // Is a top-right card on screen at all?
  //
  // Every card in that column — an update to run, a ClawBox AI offer, a
  // Telegram pairing to approve, a coding run — is every signed-in person's
  // business: they all get the owner's desktop. None of them is drawn while
  // the What's new dialog is up (see `noticesHeld`).
  const noticesUp = !noticesHeld && Boolean(
    (updateAvailable && !updateNoticeHidden)
    || offerNoticeUp
    || pairingRequests.length > 0
    || codingNotices.length > 0
    || decisionNotices.length > 0
    || backgroundTasks.tasks.length > 0,
  );
  // A bubble arriving raises the column — and so does a background task
  // ending, which is news the owner has been waiting on even if they pressed
  // the chat in front of its running card. A key per card (and per task
  // state); a key not drawn last time is an arrival. The toasts tell the
  // column themselves (ToastHost's `onArrive`).
  const noticeKeys = noticesUp
    ? [
      updateAvailable && !updateNoticeHidden ? "update" : "",
      offerNoticeUp ? "offer" : "",
      ...codingNotices.map((notice) => `coding:${notice.id}`),
      ...decisionNotices.map((notice) => `decision:${notice.decisionId}`),
      ...pairingRequests.map((req) => `pairing:${req.code || req.id}`),
      ...backgroundTasks.tasks.map((task) => `task:${task.id}:${task.state}`),
    ].filter(Boolean).join("\n")
    : "";
  const drawnNoticeKeysRef = useRef<ReadonlySet<string>>(new Set());
  // Before paint: a new card is never drawn for a frame under the chat.
  useLayoutEffect(() => {
    const keys = noticeKeys ? noticeKeys.split("\n") : [];
    const drawn = drawnNoticeKeysRef.current;
    drawnNoticeKeysRef.current = new Set(keys);
    if (keys.some((key) => !drawn.has(key))) raiseNotices();
  }, [noticeKeys, raiseNotices]);

  // The phone draws one window, full-screen: the topmost whose app is on this
  // desktop (one restored after its app went would otherwise be the "top" and
  // leave the screen empty).
  const phoneWindows = isMobile ? openWindows.filter((w) => !w.minimized && allApps.some((a) => a.id === w.appId)) : [];
  const phoneWindow = phoneWindows.length === 0 ? null : phoneWindows.reduce((a, b) => (a.zIndex > b.zIndex ? a : b));
  // The Files windows that have been on the phone's screen on this page
  // (TASK-3385): they stay mounted, hidden, while Home or another app is up,
  // so an unsaved edit is still there when they come back. Only Files: every
  // other app unmounts off screen as before (a Vault back at its PIN gate, an
  // app frame's bridge gone). A window that closes is let go.
  const phoneKeepId = phoneWindow?.appId === "files" ? phoneWindow.id : null;
  // The phone's home screen out of sight: its icons keep the layout they have
  // (`homeCoveredRef`), and under the full-screen chat the whole desktop keeps
  // its height, so a keyboard moves nothing back there. Both are given back a
  // moment after, with the keyboard gone.
  const chatCovers = isMobile && chatOpen;
  const homeCovered = isMobile && (chatOpen || phoneWindow !== null);
  const desktopRootRef = useRef<HTMLDivElement>(null);
  const homeSettleRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const rootSettleRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useLayoutEffect(() => {
    if (!homeCovered) return;
    clearTimeout(homeSettleRef.current);
    homeCoveredRef.current = true;
    return () => {
      homeSettleRef.current = setTimeout(() => { homeCoveredRef.current = false; measureGridRef.current(); }, HOME_SETTLE_MS);
    };
  }, [homeCovered]);
  useLayoutEffect(() => {
    const root = desktopRootRef.current;
    if (!chatCovers || !root) return;
    clearTimeout(rootSettleRef.current);
    const width = window.innerWidth;
    const release = () => { root.style.height = "100dvh"; root.style.flexShrink = ""; };
    const onResize = () => { if (window.innerWidth !== width) release(); };
    root.style.height = `${root.clientHeight}px`;
    root.style.flexShrink = "0"; // the body is a column as tall as the screen, and would squeeze it
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      rootSettleRef.current = setTimeout(release, HOME_SETTLE_MS);
    };
  }, [chatCovers, setupChecked, setupRequired]);
  useEffect(() => () => { clearTimeout(homeSettleRef.current); clearTimeout(rootSettleRef.current); }, []);
  const openWindowIds = openWindows.map((w) => w.id).join("\n");
  const [phoneKept, setPhoneKept] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const open = new Set(openWindowIds ? openWindowIds.split("\n") : []);
    setPhoneKept((prev) => {
      const next = new Set([...prev].filter((id) => open.has(id)));
      if (phoneKeepId) next.add(phoneKeepId);
      return next.size === prev.size && [...next].every((id) => prev.has(id)) ? prev : next;
    });
  }, [phoneKeepId, openWindowIds]);
  const noticeZIndex = noticeLayerZIndex({
    slot: noticeSlot,
    next: nextZIndex,
    popoutRaised: popoutOverNotices,
    // Docked, or full-screen on a phone: a fixed layer over the corner.
    fixedChatSlot: chatOpen && (isMobile || chatPanelInset > 0) ? chatZIndex : null,
    phoneWindowSlot: phoneWindow ? phoneWindow.zIndex : null,
  });
  const noticeTop = NOTICE_MARGIN + kioskBarInset + trialBannerInset + mainIns.top;

  if (!setupChecked || setupRequired) {
    return <div className="look-plain bg-[var(--bg-deep)]" style={{ height: '100dvh' }} />;
  }

  return (
    <DockedChatInsets value={popoutInsets}>
    <div
      ref={desktopRootRef}
      data-testid="desktop-root"
      className="relative overflow-hidden select-none"
      style={{ height: '100dvh' }}
      onContextMenu={(e) => {
        const tag = (e.target as HTMLElement).tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement).isContentEditable) return;
        e.preventDefault();
      }}
      onDragEnter={desktopDragHandlers.onDragEnter}
      onDragOver={desktopDragHandlers.onDragOver}
      onDragLeave={desktopDragHandlers.onDragLeave}
      onDrop={handleDesktopDrop}
    >
      {/* The owner's widgets mount only once the box has said this IS the
          owner (`ownerApis`): each asks an owner-only route the moment it
          mounts, and another user's session is refused every one of them. */}
      {boxApis && <TierUpgradeCelebration />}
      {/* Drop overlay. No backdrop blur under the dim: a full-screen blur is
          redone over the whole desktop — 5120x1440 over a row of monitors — on
          every frame anything beneath it moves, and the mascot always does.
          One step darker keeps the look, as on every other scrim. */}
      {desktopDragOver && (
        <div className="main-screen-scrim fixed inset-0 flex items-center justify-center bg-black/65 pointer-events-none" style={{ zIndex: DESKTOP_LAYERS.notice }}>
          {/* Dimmed everywhere — a drop lands wherever it is let go — but
              the card centred on the MAIN monitor over a row of monitors,
              not on the seam between two (`main-screen-scrim`). */}
          <div className="flex flex-col items-center gap-3 p-8 rounded-2xl border-2 border-dashed border-orange-500/60 bg-[#0d1117]/90">
            <DeskGlyph><span className="material-symbols-rounded text-orange-400" style={{ fontSize: 48 }}>upload_file</span></DeskGlyph>
            <span className="text-lg font-semibold text-white">{t("files.dropToUpload")}</span>
            <span className="text-sm text-white/50">{t("desktop.dropHint")}</span>
          </div>
        </div>
      )}
      {/* Upload status toast */}
      {uploadStatus && (
        <div className="fixed left-1/2 -translate-x-1/2 min-w-[220px] rounded-lg bg-[var(--bg-elevated)] border border-white/10 text-sm text-white shadow-lg overflow-hidden" style={{ zIndex: DESKTOP_LAYERS.notice, top: 16 + kioskBarInset + trialBannerInset + mainIns.top, ...(mainRect ? { left: mainRect.x + mainRect.width / 2 } : {}) }}>
          <div className="px-4 py-2">{uploadStatus}</div>
          {uploadProgress < 100 && (
            <div className="h-1 bg-white/5">
              <div className="h-full bg-[var(--coral-bright)] transition-all duration-300" style={{ width: `${uploadProgress}%` }} />
            </div>
          )}
        </div>
      )}
      {/* The Screenshot app's capture keys and its region overlay (TASK-1475),
          mounted with the desktop so they work with the app's window closed.
          Owner-only like the app: its saves go through an owner-only route. */}
      {boxApis && <ScreenshotOverlay />}
      {deskScreens && <MonitorIdentifyOverlay screens={deskScreens} />}
      {boxApis && <PowerApprovalPrompt />}
      <BoxSwitcherIndicator indicator={boxSwitcher.indicator} top={kioskBarInset + trialBannerInset + mainIns.top} onDone={boxSwitcher.dismiss} />
      {/* A trial box (TASK-3231): the orange strip at the very top, not
          closable. Nothing until /users/me has answered, so a physical box
          never draws it, not even for a moment. */}
      {settledSessionUser?.trial === true && <TrialBanner />}
      {/* "What's new in 4.6": a dialog over the desktop and the chat, with the
          notice column held back while it is up. */}
      {whatsNew.visible && whatsNew.state && (
        <WhatsNewCard state={whatsNew.state} onDismiss={whatsNew.dismiss} onEngage={engageWhatsNew} />
      )}
      {/* The top-right notice column: every bubble, in one place. Always
          mounted — the toasts listen from inside it — and empty, it is an
          empty box nothing can press. */}
      <div
        ref={noticeColumnRef}
        className="desktop-notice-stack pointer-events-none fixed flex w-[320px] max-w-[calc(100vw-2rem)] flex-col gap-3"
        data-testid="desktop-notice-stack"
        // In the corner, always: the chat — docked, floating or full-screen —
        // never moves it, and overlaps it instead. Which of the two is seen is
        // the stacking order's business (`noticeZIndex`). Under the kiosk bar
        // on the laptop while it is up (0 elsewhere), and in the MAIN
        // monitor's corner over a row of monitors (0 elsewhere).
        style={{
          zIndex: noticeZIndex,
          right: NOTICE_MARGIN + mainIns.right,
          top: noticeTop,
          // The phone stylesheet's own top replaces `top`; it adds this, so
          // the bubbles stay under a trial box's banner there too (0px elsewhere).
          ...({ "--trial-banner-inset": `${trialBannerInset}px` } as React.CSSProperties),
          // On a phone the bottom is bounded as well — wherever the top is:
          // the touch-phone stylesheet moves it under the app/chat header
          // (globals.css, `.desktop-notice-stack`). The box is see-through
          // and lets every press through; only the bubbles in it take any.
          ...(isMobile
            ? {
              bottom: `calc(${PHONE_NOTICE_BOTTOM_RESERVE}px + env(safe-area-inset-bottom, 0px))`,
              overflowY: "auto",
              overscrollBehavior: "contain",
            }
            : {}),
        }}
        // Pressing, hovering or tabbing into a bubble brings the column back
        // in front of the chat or the window that went over it.
        onPointerDownCapture={raiseNotices}
        onPointerOver={raiseNotices}
        onFocusCapture={raiseNotices}
      >
        {noticesUp && (<>
          {/* New version available notification */}
          {updateAvailable && !updateNoticeHidden && (() => {
            const cb = updateAvailable.clawbox;
            const oc = updateAvailable.openclaw;
            const { clawbox: cbNeeds, openclaw: ocNeeds } = updateNoticeComponents(updateAvailable);
            return (
              <div
                className="pointer-events-auto rounded-xl bg-[var(--bg-elevated)] border border-white/10 shadow-2xl overflow-hidden animate-in slide-in-from-top-2 fade-in duration-300"
                role="status"
                aria-live="polite"
              >
                <div className="flex items-start gap-3 px-4 py-3">
                  <div className="w-9 h-9 rounded-full bg-orange-500/15 border border-orange-500/30 flex items-center justify-center shrink-0">
                    <DeskGlyph><span className="material-symbols-rounded text-orange-400" style={{ fontSize: 20 }}>system_update</span></DeskGlyph>
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-semibold text-white">{t("updateNotification.title")}</div>
                    <div className="text-xs text-white/60 mt-0.5">{t("updateNotification.description")}</div>
                    <div className="mt-2 space-y-0.5">
                      {cbNeeds && (
                        <div className="text-[11px] text-white/70 font-mono truncate">
                          ClawBox {cleanVersion(cb.current) ?? "?"} → <span className="text-orange-300">{cleanVersion(cb.target) ?? "?"}</span>
                        </div>
                      )}
                      {ocNeeds && (
                        <div className="text-[11px] text-white/70 font-mono truncate">
                          OpenClaw {cleanVersion(oc.current) ?? "?"} → <span className="text-orange-300">{cleanVersion(oc.target) ?? "?"}</span>
                        </div>
                      )}
                    </div>
                  </div>
                  <button
                    onClick={dismissUpdateNotification}
                    className="pointer-events-auto w-7 h-7 flex items-center justify-center rounded-md text-white/40 hover:text-white hover:bg-white/10 transition-colors shrink-0 bg-transparent border-none cursor-pointer"
                    aria-label={t("updateNotification.dismiss")}
                  >
                    <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 18 }}>close</span></DeskGlyph>
                  </button>
                </div>
                <div className="pointer-events-auto flex items-center gap-2 px-4 pb-3">
                  <button
                    onClick={openUpdateSettings}
                    className="flex-1 px-3 py-1.5 rounded-md bg-orange-500 hover:bg-orange-600 text-white text-xs font-semibold transition-colors cursor-pointer border-none"
                  >
                    {t("updateNotification.viewUpdate")}
                  </button>
                  <button
                    onClick={dismissUpdateNotification}
                    className="px-3 py-1.5 rounded-md bg-white/5 hover:bg-white/10 text-white/70 text-xs font-medium transition-colors cursor-pointer border-none"
                  >
                    {t("updateNotification.later")}
                  </button>
                </div>
              </div>
            );
          })()}

          {offerNoticeUp && (
            <div
              className="pointer-events-auto rounded-xl bg-[var(--bg-elevated)] border border-green-400/20 shadow-2xl overflow-hidden animate-in slide-in-from-top-2 fade-in duration-300"
              role="status"
              aria-live="polite"
            >
              <div className="flex items-start gap-3 px-4 py-3">
                <div
                  className="clawbox-notification-shield-blink w-9 h-9 rounded-full bg-green-500/15 border border-green-400/30 flex items-center justify-center shrink-0"
                >
                  <DeskGlyph><span
                    className="material-symbols-rounded clawbox-notification-shield-float text-green-300"
                    style={{ fontSize: 20 }}
                  >
                    shield
                  </span></DeskGlyph>
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-semibold text-white">{t("desktop.clawAiOfferTitle")}</div>
                  <div className="text-xs leading-relaxed text-white/60 mt-0.5">
                    {t("desktop.clawAiOfferBody")}
                  </div>
                </div>
                <button
                  onClick={() => setShowClawAiOfferNotification(false)}
                  className="pointer-events-auto w-7 h-7 flex items-center justify-center rounded-md text-white/40 hover:text-white hover:bg-white/10 transition-colors shrink-0 bg-transparent border-none cursor-pointer"
                  aria-label={t("desktop.clawAiOfferDismiss")}
                >
                  <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 18 }}>close</span></DeskGlyph>
                </button>
              </div>
              <div className="px-4 pb-2">
                <div className="rounded-lg border border-green-400/15 bg-green-500/10 px-3 py-2 text-[11px] leading-relaxed text-green-50/90">
                  {t("desktop.clawAiOfferNote")}
                </div>
              </div>
              <div className="pointer-events-auto flex items-center gap-2 px-4 pb-3">
                <button
                  onClick={openClawAiProviderSettings}
                  className="flex-1 px-3 py-1.5 rounded-md bg-green-500 hover:bg-green-600 text-white text-xs font-semibold transition-colors cursor-pointer border-none"
                >
                  {t("desktop.clawAiOfferLogin")}
                </button>
                <button
                  onClick={() => setShowClawAiOfferNotification(false)}
                  className="px-3 py-1.5 rounded-md bg-white/5 hover:bg-white/10 text-white/70 text-xs font-medium transition-colors cursor-pointer border-none"
                >
                  {t("updateNotification.later")}
                </button>
              </div>
            </div>
          )}

          {/* New Telegram access request popup(s) */}
          {/* A finished coding run. Same shape as the pairing card above,
              because it is the same kind of thing: a notice the owner may want
              to act on. The button opens the Coding Agent app, where the run's
              summary and what it changed are — the card itself carries only
              ClawBox-authored text, and the short title the work goes by. */}
          {codingNotices.map((notice) => {
            const failed = notice.status === "failed";
            const stopped = notice.status === "stopped";
            const team = notice.kind === "team";
            const accent = failed ? "#f87171" : stopped ? "#cbd5e1" : "#4ade80";
            const glyph = failed ? "error" : stopped ? "stop_circle" : team ? "groups" : "task_alt";
            const title = team
              ? (failed ? t("codingAgent.chatTeam.noticeFailed") : stopped ? t("codingAgent.chatTeam.noticeStopped") : t("codingAgent.chatTeam.noticeFinished"))
              : failed
                ? t("codingAgent.chatFailed")
                : stopped ? t("codingAgent.chatStopped") : t("codingAgent.chatFinished");
            return (
              <div
                key={notice.id}
                className="pointer-events-auto rounded-xl bg-[var(--bg-elevated)] border border-white/10 shadow-2xl overflow-hidden animate-in slide-in-from-top-2 fade-in duration-300"
                role="status"
                aria-live="polite"
                data-testid="coding-agent-notice"
                data-kind={notice.kind}
              >
                <div className="flex items-start gap-3 px-4 py-3">
                  <div className="w-9 h-9 rounded-full flex items-center justify-center shrink-0" style={{ background: `${accent}26`, border: `1px solid ${accent}4d` }}>
                    <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 20, color: accent }}>{glyph}</span></DeskGlyph>
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-semibold text-white">{title}</div>
                    {notice.title && <div className="text-xs text-white/80 mt-0.5 break-words" data-testid="coding-agent-notice-name">{notice.title}</div>}
                    {notice.projectId && <div className="text-xs text-white/60 mt-0.5 truncate">{notice.projectId}</div>}
                    <div className="text-[11px] text-white/40 font-mono mt-0.5 truncate">{notice.id}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => dismissCodingNotice(notice.id)}
                    className="pointer-events-auto w-7 h-7 flex items-center justify-center rounded-md text-white/40 hover:text-white hover:bg-white/10 transition-colors shrink-0 bg-transparent border-none cursor-pointer"
                    aria-label={t("codingAgent.noticeDismiss")}
                  >
                    <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 18 }}>close</span></DeskGlyph>
                  </button>
                </div>
                <div className="pointer-events-auto flex items-center gap-2 px-4 pb-3">
                  {/* Straight to the run's own page — or the team — not the
                      app's home: the handoff names it, then the app opens on it. */}
                  <button
                    type="button"
                    onClick={() => {
                      if (team) handoffCodingTeam(notice.id); else handoffCodingRun(notice.id);
                      openApp("coding");
                      dismissCodingNotice(notice.id);
                    }}
                    data-testid="coding-agent-notice-open"
                    className="flex-1 px-3 py-1.5 rounded-md bg-white/10 hover:bg-white/15 text-white text-xs font-semibold transition-colors cursor-pointer border-none inline-flex items-center justify-center gap-1.5"
                  >
                    <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 14 }}>smart_toy</span></DeskGlyph>
                    {t(team ? "codingAgent.chatTeam.noticeOpen" : "codingAgent.noticeOpenRun")}
                  </button>
                </div>
              </div>
            );
          })}

          {/* An entry of the decision inbox: what is asked, its choices
              (answered from here) and Open, which lands on the app's inbox. */}
          {decisionNotices.map((notice) => (
            <CodingDecisionNotice
              key={notice.decisionId}
              notice={notice}
              onAnswered={(id) => { dismissDecisionNotice(id); notifyCodingDecisionChanged(); }}
              onOpen={(id) => { handoffCodingDecision(id); openApp("coding"); dismissDecisionNotice(id); }}
              onDismiss={dismissDecisionNotice}
              canAnswer={canAnswerDecisions}
              onRefused={() => { answerRefusals.current += 1; setCanAnswerDecisions(false); }}
            />
          ))}

          {pairingRequests.map((req) => {
            const label = req.name || req.id || "A Telegram user";
            const code = req.code || "";
            return (
              <div
                key={code || req.id}
                className="pointer-events-auto rounded-xl bg-[var(--bg-elevated)] border border-[#229ED9]/30 shadow-2xl overflow-hidden animate-in slide-in-from-top-2 fade-in duration-300"
                role="status"
                aria-live="polite"
              >
                <div className="flex items-start gap-3 px-4 py-3">
                  <div className="w-9 h-9 rounded-full bg-[#229ED9]/15 border border-[#229ED9]/30 flex items-center justify-center shrink-0">
                    <DeskGlyph><span className="material-symbols-rounded text-[#5eb8e6]" style={{ fontSize: 20 }}>person_add</span></DeskGlyph>
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-semibold text-white">{t("desktop.telegramRequestTitle")}</div>
                    <div className="text-xs text-white/60 mt-0.5 truncate">{t("desktop.telegramRequestBody", { name: label })}</div>
                    {req.id && <div className="text-[11px] text-white/40 font-mono mt-0.5 truncate">id {req.id}</div>}
                  </div>
                  <button
                    type="button"
                    onClick={() => dismissPairingRequest(code)}
                    className="pointer-events-auto w-7 h-7 flex items-center justify-center rounded-md text-white/40 hover:text-white hover:bg-white/10 transition-colors shrink-0 bg-transparent border-none cursor-pointer"
                    aria-label={t("desktop.toast.dismiss")}
                  >
                    <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 18 }}>close</span></DeskGlyph>
                  </button>
                </div>
                <div className="pointer-events-auto flex items-center gap-2 px-4 pb-3">
                  <button
                    type="button"
                    onClick={() => approvePairingRequest(code)}
                    disabled={!code || approvingPairCode === code}
                    className="flex-1 px-3 py-1.5 rounded-md bg-[#229ED9] hover:bg-[#1b87ba] disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold transition-colors cursor-pointer border-none inline-flex items-center justify-center gap-1.5"
                  >
                    {approvingPairCode === code && <DeskGlyph><span className="material-symbols-rounded animate-spin" style={{ fontSize: 14 }}>progress_activity</span></DeskGlyph>}
                    Approve
                  </button>
                  <button
                    type="button"
                    onClick={openTelegramPairingSettings}
                    className="px-3 py-1.5 rounded-md bg-white/5 hover:bg-white/10 text-white/70 text-xs font-medium transition-colors cursor-pointer border-none"
                  >
                    Open
                  </button>
                </div>
              </div>
            );
          })}
          <BackgroundTaskCards tasks={backgroundTasks.tasks} onDismiss={backgroundTasks.dismiss} />
        </>)}
        {/* Renders the `clawbox:toast` events the pending-action poll above and
            the pairing flow dispatch. Without it ui_notify, `clawbox notify`
            and every server-side owner notice were fired and never shown. */}
        <ToastHost onArrive={raiseNotices} budgetNotice={boxApis && settledSessionUser?.isOwner !== false} birthdayNotice={!noticesHeld && boxApis && settledSessionUser?.isOwner !== false} />
      </div>
      {/* Desktop wallpaper background (see `wallpaperLayers`). */}
      {wallpaperLayers}
      {/* The live wallpaper, over the picture and under everything else: gone
          while maximized windows (on a phone: any window, or the chat) cover
          the desktop. */}
      <LiveWallpaper
        url={liveWallpaperUrl(liveWallpaper)}
        covered={isMobile ? homeCovered : coveredByMaximized(openWindows.filter((w) => allApps.some((a) => a.id === w.appId)), deskScreens)}
        opacity={paintedWpOpacity}
        bgColor={wpBgColor}
        title={t("settings.liveWallpaper")}
      />
      {/* Hidden file input for wallpaper upload */}
      <input ref={wallpaperInputRef} type="file" accept="image/*" className="hidden" onChange={handleWallpaperUpload} />
      {/* Desktop icon grid — draggable + right-click surface */}
      {/* Upright on a phone (TASK-3386) the surface is the home screen's pager:
          the pages side by side in the grid, scrolled by `placePager` alone,
          the dots' strip and the dock kept clear below. */}
      <div ref={surfaceRef} data-testid="desktop-surface" className="absolute inset-0 z-[1] flex justify-center" style={{ paddingBottom: 56, paddingTop: PHONE_HOME_TOP_PX + kioskIconReserve, overflowY: isMobile || (showCreateTile && allIconIds.length >= GRID_COLS * gridDims.rowsPerColumn) ? "auto" : "visible", ...(mainRect ? { left: mainRect.x, top: mainRect.y, width: mainRect.width, height: mainRect.height, right: "auto", bottom: "auto" } : {}), ...(phonePortrait ? { paddingBottom: `calc(${PHONE_DOCK_PX + PHONE_PAGE_DOTS_PX}px + env(safe-area-inset-bottom))`, overflowX: "hidden", overflowY: "hidden", touchAction: "none" } : {}) }} onContextMenu={handleDesktopContextMenu} onPointerDown={handleGridPointerDown} onPointerDownCapture={phonePortrait ? handlePagerPointerDown : undefined} onClickCapture={phonePortrait ? handlePagerClick : undefined} onFocusCapture={phonePortrait ? handlePagerFocus : undefined} onScroll={phonePortrait ? handlePagerScroll : undefined}>
      <div ref={gridRef} data-testid={phonePortrait ? "phone-home-pages" : undefined} className="relative" style={phonePortrait ? { width: "100%", height: "100%" } : { width: GRID_COLS * CELL_W, maxWidth: "100%", height: isMobile ? `${phoneRows * CELL_H}px` : undefined, minHeight: isMobile ? "100%" : undefined }}>
        {/* The last page's width, so the pager can stand on it even where its icons end early. */}
        {phonePortrait && <div aria-hidden="true" className="pointer-events-none absolute top-0" style={{ left: `${(pagerPages - 1) * 100}%`, width: "100%", height: 1 }} />}
        {installedAppDefs.map((app) => {
          if (inPhoneFolder.has(app.id)) return null;
          const pos = getIconPosition(app.id);
          const isBeingDragged = draggingIcon === app.id;
          const isGroupMemberDragged = draggingIcon !== null && draggingIcon !== app.id && selectedIcons.size > 1 && selectedIcons.has(app.id) && selectedIcons.has(draggingIcon);
          const isRecent = recentlyInstalled === app.id;
          const isSelected = selectedIcons.has(app.id);
          return (
            <div
              key={app.id}
              data-desktop-icon-id={app.id}

              style={isBeingDragged && dragPos ? {
                position: "fixed",
                left: dragPos.x - 40,
                top: dragPos.y - 40,
                zIndex: 9999,
                opacity: 0.85,
                pointerEvents: "none",
                transition: "none",
              } : isGroupMemberDragged ? {
                position: "absolute",
                ...cellBox(pos),
                opacity: 0.4,
                pointerEvents: "none",
                transition: "opacity 0.15s",
              } : {
                position: "absolute",
                ...cellBox(pos),
                transition: isMobile && !iconsTravel ? "none" : "left 0.2s, top 0.2s",
              }}
              className="flex items-center justify-center pointer-events-auto"
            >
              <button
                onPointerDown={(e) => handleIconDragStart(app.id, e)}
                onClick={() => { if (!draggingIcon && !longPressFired.current) openApp(`installed-${app.id}`); }}
                onContextMenu={(e) => handleIconContextMenu(e, app.id)}
                // `-webkit-touch-callout: none` (inherited, so it reaches the
                // picture inside): a held touch here is the desktop's own
                // long press, and on iPhone and iPad it is otherwise iOS's
                // image menu too — which takes the touch with a pointercancel,
                // and a cancel ends the gesture, so the icon menu never
                // opened there. The picture is not a drag source for the same
                // reason (InstalledAppIcon, AppIcon).
                className={`group flex flex-col items-center justify-start gap-2 p-3 rounded-xl hover:bg-white/10 active:bg-white/15 transition-all duration-200 select-none touch-none [-webkit-touch-callout:none] ${
                  isRecent ? "animate-install-bounce" : ""
                } ${isSelected ? "bg-white/15 ring-2 ring-blue-400/60 rounded-xl" : ""}`}
              >
                <div
                  data-desk-part="tile-own"
                  className="w-14 h-14 rounded-2xl flex items-center justify-center shadow-lg ring-1 ring-black/20 transition-transform duration-200 group-hover:scale-105 group-active:scale-95"
                  style={{ backgroundColor: app.color, position: "relative" }}
                >
                  <InstalledAppIcon appId={app.id} iconUrl={app.iconUrl} name={app.name} size="w-7 h-7" />
                  {publicAppLinks.links[app.id] && <PublicLinkBadge appId={app.id} />}
                </div>
                <span className="text-[13px] leading-tight text-white font-semibold text-center line-clamp-2 break-words hyphens-auto max-w-[80px] min-h-[calc(2*13px*1.25)]" style={{ textShadow: "0 1px 4px rgba(0,0,0,1), 0 0 10px rgba(0,0,0,0.8), 0 0 20px rgba(0,0,0,0.4)" }}>
                  {app.name}
                </span>
              </button>
            </div>
          );
        })}

        {/* Built-in app desktop shortcuts */}
        {desktopBuiltinApps.map((app) => {
          const iconId = `desktop-${app.id}`;
          if (inPhoneFolder.has(iconId)) return null;
          const pos = getIconPosition(iconId);
          const isBeingDragged = draggingIcon === iconId;
          const isGroupMemberDragged = draggingIcon !== null && draggingIcon !== iconId && selectedIcons.size > 1 && selectedIcons.has(iconId) && selectedIcons.has(draggingIcon);
          const isSelected = selectedIcons.has(iconId);
          return (
            <div
              key={iconId}
              data-desktop-icon-id={iconId}
              style={isBeingDragged && dragPos ? {
                position: "fixed",
                left: dragPos.x - 40,
                top: dragPos.y - 40,
                zIndex: 9999,
                opacity: 0.85,
                pointerEvents: "none",
                transition: "none",
              } : isGroupMemberDragged ? {
                position: "absolute",
                ...cellBox(pos),
                opacity: 0.4,
                pointerEvents: "none",
                transition: "opacity 0.15s",
              } : {
                position: "absolute",
                ...cellBox(pos),
                transition: isMobile && !iconsTravel ? "none" : "left 0.2s, top 0.2s",
              }}
              className="flex items-center justify-center pointer-events-auto"
            >
              <button
                onPointerDown={(e) => handleIconDragStart(`desktop-${app.id}`, e)}
                onClick={() => { if (!draggingIcon && !longPressFired.current) openApp(app.id); }}
                onContextMenu={(e) => handleIconContextMenu(e, `desktop-${app.id}`)}
                // No iOS callout under the long press — see the installed
                // apps' icon above; the crab and Hermes are pictures too.
                className={`group flex flex-col items-center justify-start gap-2 p-3 rounded-xl hover:bg-white/10 active:bg-white/15 transition-all duration-200 select-none touch-none [-webkit-touch-callout:none] ${isSelected ? "bg-white/15 ring-2 ring-blue-400/60 rounded-xl" : ""}`}
              >
                <div
                  data-desk-part="tile"
                  className="w-14 h-14 rounded-2xl flex items-center justify-center shadow-lg ring-1 ring-black/20 transition-transform duration-200 group-hover:scale-105 group-active:scale-95"
                  style={{ backgroundColor: app.color, position: "relative" }}
                >
                  <AppIcon id={app.id} size="w-7 h-7" />
                  {app.id === "approvals" && <ApprovalsBadge count={approvalsCount} />}
                </div>
                <span className="text-[13px] leading-tight text-white font-semibold text-center line-clamp-2 break-words hyphens-auto max-w-[80px] min-h-[calc(2*13px*1.25)]" style={{ textShadow: "0 1px 4px rgba(0,0,0,1), 0 0 10px rgba(0,0,0,0.8), 0 0 20px rgba(0,0,0,0.4)" }}>
                  {resolveAppName(app)}
                </span>
              </button>
            </div>
          );
        })}

        {/* The phone's folders, dragged like any icon. */}
        {phoneFolders.map((folder) => {
          const linked = folder.apps.some((app) => app.linked);
          return (
            <div
              key={folder.id}
              data-desktop-icon-id={folder.id}
              style={draggingIcon === folder.id && dragPos
                ? { position: "fixed", left: dragPos.x - 40, top: dragPos.y - 40, zIndex: 9999, opacity: 0.85, pointerEvents: "none", transition: "none" }
                : { position: "absolute", ...cellBox(getIconPosition(folder.id)), transition: iconsTravel ? "left 0.2s, top 0.2s" : "none" }}
              className="flex items-center justify-center pointer-events-auto"
            >
              <button
                type="button"
                onPointerDown={(e) => handleIconDragStart(folder.id, e)}
                onClick={() => { if (!draggingIcon && !longPressFired.current) setFolderOpen({ id: folder.id }); }}
                onContextMenu={(e) => handleIconContextMenu(e, folder.id)}
                aria-haspopup="dialog"
                aria-label={[t("desktop.folder.icon", { name: folder.label, count: folder.apps.length }), linked ? t("publicLink.badge") : ""].filter(Boolean).join(", ")}
                className="group flex flex-col items-center justify-start gap-2 p-3 rounded-xl hover:bg-white/10 active:bg-white/15 transition-all duration-200 select-none touch-none [-webkit-touch-callout:none]"
              >
                <span className="relative block transition-transform duration-200 group-hover:scale-105 group-active:scale-95">
                  <PhoneFolderTile apps={folder.apps} />
                  {linked && <PublicLinkBadge appId={folder.id} />}
                </span>
                <span className="text-[13px] leading-tight text-white font-semibold text-center line-clamp-2 break-words hyphens-auto max-w-[80px] min-h-[calc(2*13px*1.25)]" style={{ textShadow: "0 1px 4px rgba(0,0,0,1), 0 0 10px rgba(0,0,0,0.8), 0 0 20px rgba(0,0,0,0.4)" }}>
                  {folder.label}
                </span>
              </button>
            </div>
          );
        })}

        {/* The "+" tile: create an app. Always the cell after the last icon
            (`slotAt`; on the phone `phoneTileCell`), never dragged, selected or saved in the layout — it is
            not an icon but the grid's own way in to the Create planner. Hidden
            while an icon is dragged, so the drop cell under it stays free. */}
        {showCreateTile && !draggingIcon && (() => {
          const pos = phoneTile ?? slotAt(allIconIds.length, iconGeometry);
          return (
            <div
              data-testid="desktop-create-app-tile"
              style={{ position: "absolute", ...cellBox(pos), transition: isMobile && !iconsTravel ? "none" : "left 0.2s, top 0.2s" }}
              className="flex items-center justify-center pointer-events-auto"
            >
              <button
                type="button"
                // Not a drag source and not the start of a marquee.
                onPointerDown={(e) => e.stopPropagation()}
                onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
                onClick={() => { void openCreatePlanner(); }}
                draggable={false}
                aria-label={t("codingAgent.planner.desktopTileLabel")}
                title={t("codingAgent.planner.desktopTileLabel")}
                className="group flex flex-col items-center justify-start gap-2 p-3 rounded-xl hover:bg-white/10 active:bg-white/15 transition-all duration-200 select-none [-webkit-touch-callout:none] cursor-pointer"
              >
                <div
                  data-desk-part="tile-add"
                  className="w-14 h-14 rounded-2xl flex items-center justify-center transition-all duration-200 group-hover:scale-105 group-active:scale-95"
                  style={{ background: "rgba(249, 115, 22, 0.16)", border: "1.5px solid rgba(249, 115, 22, 0.55)", boxShadow: "0 4px 14px rgba(0, 0, 0, 0.25)" }}
                >
                  <DeskGlyph><span className="material-symbols-rounded transition-colors" style={{ fontSize: 30, color: "#fb923c" }} aria-hidden="true">add</span></DeskGlyph>
                </div>
                <span className="text-[13px] leading-tight text-white/85 font-semibold text-center line-clamp-2 break-words hyphens-auto max-w-[80px] min-h-[calc(2*13px*1.25)]" style={{ textShadow: "0 1px 4px rgba(0,0,0,1), 0 0 10px rgba(0,0,0,0.8), 0 0 20px rgba(0,0,0,0.4)" }}>
                  {t("codingAgent.planner.desktopTile")}
                </span>
              </button>
            </div>
          );
        })()}

        {/* Ghost indicator for drop target */}
        {draggingIcon && dragGhost && (() => {
          // The phone swaps rather than inserts: a cell there is always a cell.
          const isOccupied = !phoneIconLayout && Object.entries(iconLayout).some(
            ([id, pos]) => id !== draggingIcon && pos.row === dragGhost.row && pos.col === dragGhost.col
          );
          if (isOccupied) {
            // Show insertion line on the left edge of the occupied cell
            return (
              <div
                style={{
                  position: "absolute",
                  left: dragGhost.col * CELL_W - 2,
                  top: dragGhost.row * CELL_H + 8,
                  width: 4,
                  height: CELL_H - 16,
                }}
                className="rounded-full bg-blue-400 shadow-[var(--q-glow,0_0_8px_rgba(96,165,250,0.6))] pointer-events-none"
              />
            );
          }
          return (
            <div
              style={{
                position: "absolute",
                ...cellBox(dragGhost),
              }}
              className="flex items-center justify-center pointer-events-none"
            >
              {/* A folder to be: a solid ring round who stands there. */}
              {dragGhost.folder
                ? <div data-testid="phone-drop-folder" className="h-full w-full rounded-3xl border-2 border-white/80 bg-white/25" />
                : <div data-testid="desktop-drop-cell" data-desk-part="ghost" className="w-16 h-16 rounded-2xl border-2 border-dashed border-white/30 bg-white/5" />}
            </div>
          );
        })()}

        </div>{/* end centering wrapper */}

        {/* Marquee selection rectangle — placed and sized by `paintMarquee`,
            never by a style prop, so a re-render cannot put back a stale rect. */}
        {marqueeShown && (
          <div
            ref={marqueeElCallback}
            data-testid="desktop-marquee"
            className="fixed pointer-events-none border border-blue-400/60 bg-blue-400/15 z-[2]"
          />
        )}
      </div>

      {/* The home pages' dots, above the dock (TASK-3386): where you are, and a
          tap on one turns to its page. */}
      {phonePortrait && pagerPages > 1 && (
        <div
          data-testid="phone-page-dots"
          className="absolute left-0 right-0 z-[1] flex items-center justify-center pointer-events-none"
          style={{ bottom: `calc(${PHONE_DOCK_PX}px + env(safe-area-inset-bottom))`, height: PHONE_PAGE_DOTS_PX }}
        >
          {Array.from({ length: pagerPages }, (_, i) => (
            <button
              key={i}
              type="button"
              onClick={() => setPhonePage(i)}
              aria-label={t("launcher.page", { n: i + 1 })}
              aria-current={i === phonePage ? "true" : undefined}
              data-testid="phone-page-dot"
              className="pointer-events-auto h-full px-2.5 flex items-center cursor-pointer"
            >
              <span
                aria-hidden="true"
                className={`block rounded-full shadow-[0_0_4px_rgba(0,0,0,0.45)] transition-all duration-200 ${i === phonePage ? "w-5 h-2 bg-white/85" : "w-2 h-2 bg-white/40"}`}
              />
            </button>
          ))}
        </div>
      )}

      {/* Mascot - tapping toggles chat popup. It stays on the desktop even when
          the chat is docked as a vertical panel; the Mascot slides itself clear
          of the panel (rightInset) so it isn't hidden behind it. In the new look
          it leaves instead (`mascotAway`, MascotStage).
          mascotX is captured once from onTap; we intentionally do NOT stream the
          frozen mascot's position while the chat is open — that used to nudge
          mascotX for a frame right after opening, flashing the popup to the wrong
          corner before it settled. */}
      {!isMobile && ownerApis && (
        <MascotStage away={mascotAway} fade={newLook}>
          <Mascot frozen={chatOpen} rightInset={chatRightInset} leftInset={chatLeftInset} onTap={handleMascotTap} />
        </MascotStage>
      )}
      {/* Mounted once /users/me has said who is signed in: the chat is that
          person's own — their main conversation, their tabs, their cached
          strip (src/lib/chat-scope.ts) — so it must never be drawn first as
          someone else's. Another ClawBox user's gateway socket is answered by
          the relay in production-server.js, which passes only their keys. */}
      {ownerApis && settledSessionUser !== undefined && (
        // No box of its own: only what the phone's Recents photographs for the chat's card.
        <div className="contents" ref={isMobile && chatOpen ? phoneWindowRef(PHONE_CHAT_CARD) : undefined}>
        <ChatPopup
          isOpen={chatOpen}
          controlRef={chatControlRef}
          covered={phoneRecentsOpen}
          onClose={closeChat}
          chatUser={chatUser}
          orgMember={orgMember}
          terminal={terminalAvailable}
          replySuggestions={replySuggestions}
          onOpenSettingsSection={openSettingsSection}
          onPanelModeChange={handleChatPanelModeChange}
          onSplitShown={setChatSplitShown}
          initialPanelWidth={chatPanelWidth}
          dockSide={chatDockSide}
          onDockSideChange={setChatDockSide}
          floatingZIndex={chatZIndex}
          onFocus={raiseChat}
          mascotX={mascotHidden ? 85 : mascotX}
          trayMode={mascotHidden}
          mobile={isMobile}
          tabletPanelWidth={isTablet ? tabletChatWidth : undefined}
          onOpenInWindow={openChatWindow}
          onTabGone={closeChatWindow}
          // A phone draws no windows: there every tab is the chat's own.
          windowedSessions={isMobile ? undefined : chatWindowSessions}
          openTab={chatOpenTab}
          onVoiceState={setChatVoice}
        />
        </div>
      )}
      {/* The wake phrase, once there is a chat to call from: the owner's alone, though every user may call. */}
      {ownerApis && settledSessionUser?.isOwner === true && <WakeWord />}
      {/* Chat tabs in windows of their own — a desktop's: a phone shows one screen at a time. */}
      {ownerApis && settledSessionUser !== undefined && !isMobile && chatWindows.map((entry) => (
        <ChatTabWindow
          key={entry.session}
          entry={entry}
          controls={chatWindowControls}
          chatUser={chatUser}
          orgMember={orgMember}
          terminal={terminalAvailable}
          replySuggestions={replySuggestions}
          onOpenSettingsSection={openSettingsSection}
          onRaise={raiseChatWindow}
          onClose={closeChatWindow}
          onBackToMain={backToMainChat}
          rightInset={chatRightInset}
          leftInset={chatLeftInset}
        />
      ))}

      {/* Windows — mobile: fullscreen, desktop: ChromeWindow */}
      {isMobile ? (
        // Mobile: the topmost non-minimized window (`phoneWindow`) full
        // screen. A Files window that has been on screen and is not now stays
        // mounted, hidden and inert, its in-app Back levels and modal effects
        // suspended (TASK-3385).
        openWindows.map((top) => {
          const shown = top.id === phoneWindow?.id;
          if (!shown && !phoneKept.has(top.id)) return null;
          const app = allApps.find(a => a.id === top.appId);
          if (!app) return null;
          return (
            <div
              key={top.id}
              ref={phoneWindowRef(top.id)}
              data-testid={shown ? "mobile-app-window" : undefined}
              data-phone-window={top.id}
              inert={!shown}
              className="mobile-app-window fixed inset-0 flex flex-col bg-[#0d1117] animate-slide-up"
              // Full screen (TASK-3302): no header over the app. It gives up
              // only the safe-area insets and the bar's handle strip at the
              // bottom; Back is the edge swipe, the bar's back button or the
              // system's own, and switching apps is Recents.
              style={{
                zIndex: PHONE_WINDOW_LAYER,
                paddingTop: trialBannerInset > 0 ? trialBannerInset : 'env(safe-area-inset-top)',
                paddingBottom: `calc(${PHONE_HANDLE_PX}px + env(safe-area-inset-bottom))`,
                paddingLeft: 'env(safe-area-inset-left)',
                paddingRight: 'env(safe-area-inset-right)',
                // Opacity too: a child with `transition-all` (a Files entry)
                // would otherwise stay drawn over Home while its inherited
                // visibility transitions.
                ...(shown ? {} : { visibility: 'hidden' as const, opacity: 0 }),
              }}
              // A tap in the app is a press on its window: it goes in front of
              // the bubbles, as a window does on the desktop (no-op while it
              // already is).
              onPointerDownCapture={() => focusWindow(top.id)}
            >
              {/* Mobile window content */}
              <div className="flex-1 overflow-hidden">
                <MobileBackSuspended value={!shown}>
                  <WindowContent
                    app={app}
                    meta={top.meta}
                    windowId={top.id}
                    terminal={top.terminal}
                    settingsUi={app.type === "settings" ? settingsUi : undefined}
                    installedApps={app.type === "store" ? installedApps : undefined}
                    actions={windowActions}
                  />
                </MobileBackSuspended>
              </div>
            </div>
          );
        })
      ) : (
        // Desktop: normal ChromeWindow rendering. Each window is a memoized
        // DesktopWindow given only values that keep their identity while they
        // mean the same thing — its own record, its app, stable actions, and
        // the Settings or Store inputs only where the app is that one — so a
        // desktop render that does not concern a window leaves it, and the
        // app inside it, alone.
        openWindows.map((win) => {
          const app = allApps.find((a) => a.id === win.appId);
          if (!app) return null;
          return (
            <DesktopWindow
              key={win.id}
              win={win}
              app={app}
              title={resolveAppName(app)}
              isActive={win.id === activeWindowId}
              chatInFront={app.type === "clawdle" && ((chatOpen && chatZIndex > win.zIndex) || (!isMobile && chatWindows.some((w) => w.zIndex > win.zIndex)))}
              rightInset={chatRightInset}
              leftInset={chatLeftInset}
              settingsUi={app.type === "settings" ? settingsUi : undefined}
              installedApps={app.type === "store" ? installedApps : undefined}
              actions={windowActions}
            />
          );
        })
      )}

      {/* The phone's navigation (TASK-3302): Recents over the app on screen,
          which stays mounted under it, and the edge swipe for Back while
          anything is open. Recents stays mounted on a desktop too (shut), so
          a window photographed as the phone layout widened is let go when it
          closes there. */}
      <PhoneRecents
        open={phoneRecentsOpen}
        windows={[...(isMobile && chatOpen ? [{
          id: PHONE_CHAT_CARD,
          title: t("shelf.chat"),
          icon: <img src="/clawbox-crab.png" alt="" className="w-6 h-6 object-contain" />,
        }] : []), ...openWindows
          .filter((w) => allApps.some((a) => a.id === w.appId))
          .sort((a, b) => b.zIndex - a.zIndex)
          .map((w) => {
            const app = allApps.find((a) => a.id === w.appId)!;
            return {
              id: w.id,
              title: resolveAppName(app),
              icon: (
                <span data-desk-part={app.storeApp ? "tile-own" : "tile"} className="w-6 h-6 rounded flex items-center justify-center" style={{ backgroundColor: app.color }}>
                  {app.storeApp
                    ? <InstalledAppIcon appId={app.storeApp.id} iconUrl={app.storeApp.iconUrl} name={app.storeApp.name} size="w-3.5 h-3.5" />
                    : <AppIcon id={app.id} size="w-3.5 h-3.5" />}
                </span>
              ),
            };
          })]}
        onSwitch={switchPhoneWindow}
        onClose={(id) => (id === PHONE_CHAT_CARD ? closeChat() : closeWindow(id))}
        onDismiss={() => setRecentsOpen(false)}
      />
      {isMobile && backDepth > 0 && !folderView && <PhoneGestureLayer onBack={phoneBack} />}
      {folderView && (
        <PhoneFolderView
          key={folderView.id}
          name={folderView.name ?? null}
          apps={folderView.apps}
          panelRef={folderPanelRef}
          dragged={draggingIcon && dragPos ? { id: draggingIcon, ...dragPos } : null}
          out={!!folderOpen?.out}
          lifted={() => phoneTouchRef.current && longPressFired.current}
          rename={!!folderOpen?.rename}
          onRename={(name) => {
            const { cells } = phoneNow.current;
            const next = cells && renameFolder(cells, folderView.id, name);
            if (next && next !== cells) keepPhoneCells(next);
          }}
          onOpen={(id) => {
            if (draggingIcon || longPressFired.current) return;
            setFolderOpen(null);
            openApp(id.startsWith("desktop-") ? id.replace("desktop-", "") : `installed-${id}`);
          }}
          onIconDown={handleIconDragStart}
          onIconMenu={handleIconContextMenu}
          // The icon menu over it closes first.
          onClose={() => { if (ctxMenu) setCtxMenu(null); else setFolderOpen(null); }}
        >
          <PhoneGestureLayer onBack={phoneBack} />
        </PhoneFolderView>
      )}

      {/* App Launcher */}
      {/* Every prop keeps its identity while it means the same thing (see
          `launcherApps`), so the launcher's memo holds. `openAppStable`, not
          `openApp`, which is rebuilt on every window open, focus and move —
          and it calls the CURRENT openApp, so the launcher's delayed open
          (after its closing animation) acts on the desktop as it is then. */}
      <ChromeLauncher
        apps={launcherApps}
        isOpen={launcherOpen}
        onClose={closeLauncher}
        onAppClick={openAppStable}
        onPinApp={handlePinApp}
        onUnpinApp={handleUnpinApp}
        onAddToDesktop={handleAddToDesktop}
      />

      {/* System Tray */}
      <SystemTray
        isOpen={trayOpen}
        onClose={closeTray}
        phone={phonePanel}
      />

      {/* Shelf (taskbar) */}
      <ChromeShelf
        apps={(() => {
          const pinnedIds = new Set(pinnedApps.map(a => a.id));
          // Open apps that aren't pinned
          const unpinnedOpenApps = openWindows
            .filter(w => !pinnedIds.has(w.appId))
            .map(w => allApps.find(a => a.id === w.appId))
            .filter((a): a is AppDef => !!a)
            // Deduplicate
            .filter((a, i, arr) => arr.findIndex(x => x.id === a.id) === i);
          // The kiosk's pages are "open" the way a window is: Web joins the
          // open apps while any is up, with a dot per page (up to four).
          const webApp = allApps.find(a => a.id === KIOSK_PAGES_APP_ID);
          if (webApp && kioskPages.length > 0 && !pinnedIds.has(webApp.id)) unpinnedOpenApps.push(webApp);

          const mapApp = (app: AppDef) => {
            // Web on the kiosk counts the kiosk's pages as its windows. It is
            // never the active one: the desktop is what is showing whenever
            // this shelf is.
            const kioskPageCount = app.id === KIOSK_PAGES_APP_ID && kiosk.available ? kioskPages.length : null;
            const appWindows = openWindows.filter((w) => w.appId === app.id);
            const topWin = appWindows.length > 0
              ? appWindows.reduce((a, b) => (a.zIndex > b.zIndex ? a : b))
              : null;
            const renderIcon = () => {
              if (app.storeApp) {
                return (
                  <div data-desk-part="tile-own" className="w-10 h-10 rounded-full flex items-center justify-center" style={{ backgroundColor: app.color }}>
                    <InstalledAppIcon appId={app.storeApp.id} iconUrl={app.storeApp.iconUrl} name={app.storeApp.name} />
                  </div>
                );
              }
              return (
                <div data-desk-part="tile" className="w-10 h-10 rounded-full flex items-center justify-center" style={{ backgroundColor: app.color }}>
                  <AppIcon id={app.id} />
                </div>
              );
            };
            const count = kioskPageCount ?? appWindows.length;
            return {
              id: app.id,
              name: resolveAppName(app),
              icon: renderIcon(),
              isOpen: count > 0,
              isActive: kioskPageCount === null && topWin?.id === activeWindowId && !topWin?.minimized,
              isPinned: pinnedIds.has(app.id),
              windowCount: count,
              url: app.url,
              ...(kioskPageCount !== null ? { external: true } : {}),
            };
          };

          return [
            ...pinnedApps.map(mapApp),
            ...unpinnedOpenApps.map(mapApp),
          ];
        })()}
        onAppClick={handleShelfAppClick}
        onNewWindow={(appId) => openApp(appId, true)}
        onLauncherClick={() => {
          setTrayOpen(false);
          setLauncherOpen((prev) => !prev);
        }}
        onTrayClick={() => {
          setLauncherOpen(false);
          setTrayOpen(false);
          // System is the owner's on an organisation box: a member of staff's
          // clock opens their own Settings instead.
          openSettingsSection(orgMember ? "appearance" : "system");
        }}
        // ClawKeep (backups) is the owner's on an organisation box: no shield.
        onClawKeepShieldClick={orgMember ? undefined : openClawKeepOrAiProvider}
        clawkeepStatus={clawkeepStatus}
        onPowerClick={() => {
          setLauncherOpen(false);
          setTrayOpen((prev) => !prev);
        }}
        onPinApp={handlePinApp}
        onUnpinApp={handleUnpinApp}
        onCloseApp={(appId) => {
          // Web's "Close" closes the kiosk's pages it stands for.
          if (appId === KIOSK_PAGES_APP_ID && kioskPages.length > 0) {
            for (const tab of kioskPages) kiosk.close(tab.id);
            return;
          }
          setOpenWindows(prev => prev.filter(w => w.appId !== appId));
        }}
        onShelfSettings={() => openApp("settings")}
        onChatClick={() => setChatOpen(prev => !prev)}
        showChatButton={mascotHidden || isMobile}
        voice={chatVoice}
        onVoiceClick={() => {
          // Nothing may cover a chat that is listening: the launcher and the
          // tray close, and an open chat comes up from under a window.
          setLauncherOpen(false);
          setTrayOpen(false);
          raiseChat();
          dispatchOpenChat({ listen: true });
        }}
        clawAiAuthenticated={clawAiAuthenticated}
        sessionUser={sessionUser && (sessionUser.multiUser || !sessionUser.isOwner) ? sessionUser : null}
        phoneAppOpen={!!phoneWindow || chatOpen || phoneRecentsOpen}
        phoneDock={phonePortrait ? {
          cols: GRID_COLS,
          apps: phoneDockApps.map((app) => ({
            id: app.id,
            name: resolveAppName(app),
            icon: (
              <div data-desk-part="tile" className="w-14 h-14 rounded-2xl flex items-center justify-center shadow-lg ring-1 ring-black/20" style={{ backgroundColor: app.color }}>
                <AppIcon id={app.id} size="w-7 h-7" />
              </div>
            ),
          })),
          onOpen: openAppStable,
          onMenu: handleDockMenu,
        } : undefined}
        phoneRecentsOpen={phoneRecentsOpen}
        onPhoneHome={goPhoneHome}
        onPhoneRecents={togglePhoneRecents}
        onPhoneBack={phoneBack}
      />


      {publicLinkDialogApp && (
        <PublicLinkDialog
          open
          appId={publicLinkDialogApp}
          appName={installedMeta[publicLinkDialogApp]?.name ?? publicLinkDialogApp}
          link={publicAppLinks.links[publicLinkDialogApp]}
          stableAddress={publicAppLinks.stableAddress}
          onCreate={publicAppLinks.create}
          onSetPassword={publicAppLinks.setPassword}
          onClose={() => setPublicLinkDialogApp(null)}
        />
      )}

      {/* Context menu. No backdrop blur under its fill: #2d2d2d is opaque, so
          the blur could not be seen, and it was still a render pass re-run
          whenever anything beneath it moved — the crab, a pet. */}
      {ctxMenu && (
        <div
          ref={ctxMenuRef}
          data-desk-part="menu"
          data-testid="desktop-context-menu"
          className="fixed min-w-[200px] py-1 bg-[#2d2d2d] rounded-lg shadow-2xl border border-white/10 text-sm text-white/90 overflow-y-auto"
          style={{
            zIndex: DESKTOP_LAYERS.menu,
            left: Math.min(ctxMenu.x, window.innerWidth - 220),
            // Never above the desktop's top (the kiosk bar and a trial box's
            // banner sit there), and as much shorter as that top is low.
            top: Math.max(kioskBarInset + trialBannerInset, Math.min(ctxMenu.y, window.innerHeight - 480)),
            maxHeight: `calc(100vh - ${80 + kioskBarInset + trialBannerInset}px)`,
          }}
          onPointerDownCapture={() => { pressMenuAt.current = 0; }}
          onClickCapture={(e) => { if (Date.now() - pressMenuAt.current < 500) e.stopPropagation(); }}
          onClick={() => setCtxMenu(null)}
        >
          {ctxMenu.isGroup && ctxMenu.appId ? (
            <>
              <div className="px-4 py-1.5 text-xs text-white/40 font-medium">
                {t("desktop.ctx.itemsSelected", { count: selectedIcons.size })}
              </div>
              <div className="border-t border-white/10 my-0.5" />
              <button onClick={() => {
                selectedIcons.forEach(id => {
                  if (id.startsWith("desktop-")) {
                    openApp(id.replace("desktop-", ""));
                  } else {
                    openApp(`installed-${id}`);
                  }
                });
                setSelectedIcons(new Set());
              }} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>open_in_new</span></DeskGlyph> {t("desktop.ctx.openAll")}
              </button>
              <div className="border-t border-white/10 my-1" />
              <button onClick={() => {
                setIconPositions(prev => {
                  const next = { ...prev };
                  selectedIcons.forEach(id => { delete next[id]; });
                  return next;
                });
                resetPhoneCells(selectedIcons);
                setSelectedIcons(new Set());
              }} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>grid_view</span></DeskGlyph> {t("desktop.ctx.resetPositions")}
              </button>
              <div className="border-t border-white/10 my-1" />
              <button onClick={() => {
                selectedIcons.forEach(id => {
                  if (id.startsWith("desktop-")) {
                    const appId = id.replace("desktop-", "");
                    setDesktopApps(prev => prev.filter(a => a !== appId));
                  } else {
                    setHiddenInstalledApps(prev => prev.includes(id) ? prev : [...prev, id]);
                  }
                });
                setSelectedIcons(new Set());
              }} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3 text-red-400">
                <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>visibility_off</span></DeskGlyph> {t("desktop.ctx.removeAllFromDesktop")}
              </button>
            </>
          ) : ctxMenu.appId && isPhoneFolderId(ctxMenu.appId) ? (
            <>
              <button onClick={() => setFolderOpen({ id: ctxMenu.appId! })} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>folder_open</span></DeskGlyph> {t("shelf.open")}
              </button>
              <button onClick={() => setFolderOpen({ id: ctxMenu.appId!, rename: true })} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>edit</span></DeskGlyph> {t("files.rename")}
              </button>
            </>
          ) : ctxMenu.appId && ctxMenu.folder ? (
            <>
              <div className="px-4 py-1.5 text-xs text-white/40 font-medium">
                {t(ctxMenu.folder === "new" ? "desktop.folder.newWith" : "desktop.folder.moveTo")}
              </div>
              <div className="border-t border-white/10 my-0.5" />
              {ctxMenu.folder === "new" ? folderPartners(ctxMenu.appId).map((partner) => (
                <button key={partner.id} onClick={() => newPhoneFolder(ctxMenu.appId!, partner.id)} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                  <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>add</span></DeskGlyph> {partner.name}
                </button>
              )) : (
                <>
                  {foldersFor(ctxMenu.appId).map((folder) => (
                    <button key={folder.id} onClick={() => changePhoneHome(ctxMenu.appId!, (home) => joinPhoneFolder(home, ctxMenu.appId!, folder.id))} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                      <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>folder</span></DeskGlyph> {folder.label}
                    </button>
                  ))}
                  {folderPartners(ctxMenu.appId).length > 0 && (
                    <button onClick={(e) => { e.stopPropagation(); setCtxMenu({ ...ctxMenu, folder: "new" }); }} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                      <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>create_new_folder</span></DeskGlyph> {t("desktop.folder.new")}
                    </button>
                  )}
                </>
              )}
            </>
          ) : ctxMenu.appId ? (() => {
            // Resolve the actual appId for opening
            const resolvedAppId = ctxMenu.appId!.startsWith("desktop-")
              ? ctxMenu.appId!.replace("desktop-", "")
              : `installed-${ctxMenu.appId}`;
            // A store skill's window is its settings page; a new tab of that
            // is not something anyone asks for, and it used to open a broken
            // page. Webapps and built-ins keep the entry.
            const isSkill = allApps.find((a) => a.id === resolvedAppId)?.type === "installed";
            const inPhoneDock = phoneDockApps.some((app) => app.id === resolvedAppId);
            const inFolder = inPhoneFolder.has(ctxMenu.appId!);
            return (
            <>
              <button onClick={() => openApp(resolvedAppId)} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>open_in_new</span></DeskGlyph> {t("shelf.open")}
              </button>
              {openWindows.some(w => w.appId === resolvedAppId) && (
                <button onClick={() => openApp(resolvedAppId, true)} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                  <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>tab</span></DeskGlyph> {t("shelf.newWindow")}
                </button>
              )}
              {!isSkill && (
                <button onClick={() => {
                  openInKiosk(`/app/${encodeURIComponent(resolvedAppId)}`, "");
                }} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                  <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>open_in_new</span></DeskGlyph> {t("shelf.openNewTab")}
                </button>
              )}
              <div className="border-t border-white/10 my-1" />
              {isAppPinned(resolvedAppId) ? (
                <button onClick={() => handleUnpinApp(resolvedAppId)} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                  <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>keep_off</span></DeskGlyph> {t("shelf.unpinFromShelf")}
                </button>
              ) : (
                <button onClick={() => handlePinApp(resolvedAppId)} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                  <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>keep</span></DeskGlyph> {t("shelf.pinToShelf")}
                </button>
              )}
              {/* A dock app has no position upright to reset: its menu ends here. */}
              {(!inPhoneDock || sessionUser?.isOwner) && <div className="border-t border-white/10 my-1" />}
              {/* The owner alone: a picture spends the box's daily allowance. */}
              {sessionUser?.isOwner && (
                <>
                  <ChangeIconMenuItems appId={resolvedAppId} onChange={() => setChangeIconFor(resolvedAppId)} />
                  {!inPhoneDock && <div className="border-t border-white/10 my-1" />}
                </>
              )}
              {ownerApis && !ctxMenu.appId!.startsWith("desktop-") && !!installedMeta[ctxMenu.appId!]?.webappUrl && (
                <>
                  <PublicLinkMenuItems
                    link={publicAppLinks.links[ctxMenu.appId!]}
                    onCreate={() => { setPublicLinkDialogApp(ctxMenu.appId!); void publicAppLinks.refresh(); }}
                    onDisable={() => { void publicAppLinks.disable(ctxMenu.appId!); }}
                    onPassword={() => setPublicLinkDialogApp(ctxMenu.appId!)}
                  />
                  <div className="border-t border-white/10 my-1" />
                </>
              )}
              {!ctxMenu.appId!.startsWith("desktop-") && (
                <>
                  <button onClick={() => {
                    if (ctxMenu.appId) requestUninstallApp(ctxMenu.appId);
                  }} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3 text-red-400">
                    <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>delete</span></DeskGlyph> {t("store.uninstall")}
                  </button>
                  <div className="border-t border-white/10 my-1" />
                </>
              )}
              {phoneIconLayout && !inPhoneDock && (foldersFor(ctxMenu.appId!).length > 0 || folderPartners(ctxMenu.appId!).length > 0) && (
                <button onClick={(e) => { e.stopPropagation(); setCtxMenu({ ...ctxMenu, folder: "choose" }); }} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                  <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>drive_file_move</span></DeskGlyph> {t("desktop.folder.moveTo")}
                </button>
              )}
              {inFolder && (
                <button onClick={() => removeFromPhoneFolder(ctxMenu.appId!)} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                  <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>output</span></DeskGlyph> {t("desktop.folder.removeFrom")}
                </button>
              )}
              {/* Nor has an app in a folder. */}
              {!inPhoneDock && !inFolder && (
              <button onClick={() => {
                if (ctxMenu.appId) setIconPositions(prev => {
                  const next = { ...prev };
                  delete next[ctxMenu.appId!];
                  return next;
                });
                if (ctxMenu.appId) resetPhoneCells([ctxMenu.appId]);
              }} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>grid_view</span></DeskGlyph> {t("desktop.ctx.resetPosition")}
              </button>
              )}
              {/* Upright on a phone every app is on the home pages
                  (TASK-3386): there is no desktop to remove it from. */}
              {!phonePortrait && <>
              <div className="border-t border-white/10 my-1" />
              <button onClick={() => { if (ctxMenu.appId) handleRemoveFromDesktop(ctxMenu.appId); }} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3 text-red-400">
                <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>visibility_off</span></DeskGlyph> {t("desktop.ctx.removeFromDesktop")}
              </button>
              </>}
            </>
            ); })() : (
            <>
              {/* The store entry follows the harness: on Hermes there is no App
                  Store and Hermes Skills is its equivalent. Both entries were
                  hard-coded and opened ids that no longer resolve on Hermes. */}
              {/* Driven by the same hidden-app list as every other surface, so
                  an unresolved harness offers NEITHER store rather than the
                  wrong one. */}
              {!harnessHiddenAppIds.includes("hermes-skills") && (
                <button onClick={() => openApp("hermes-skills")} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                  <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>extension</span></DeskGlyph> {t("app.skills")}
                </button>
              )}
              {!harnessHiddenAppIds.includes("store") && (
                <button onClick={() => openApp("store")} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                  <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>storefront</span></DeskGlyph> {t("store.appStore")}
                </button>
              )}
              <button onClick={() => openApp("terminal")} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>terminal</span></DeskGlyph> {t("app.terminal")}
              </button>
              <button onClick={() => openApp("coding")} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>code</span></DeskGlyph> {t("app.codingAgent")}
              </button>
              <div className="border-t border-white/10 my-1" />
              {!harnessHiddenAppIds.includes("hermes") && (
                <button onClick={() => openApp("hermes")} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                  <span className="w-4 h-4 inline-block"><AppIcon id="hermes" size="w-4 h-4" /></span> Hermes
                </button>
              )}
              {!harnessHiddenAppIds.includes("openclaw") && (
                <button onClick={() => openApp("openclaw")} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                  <span className="w-4 h-4 inline-block"><AppIcon id="openclaw" size="w-4 h-4" /></span> OpenClaw
                </button>
              )}
              <button onClick={() => arrangeIcons()} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>grid_view</span></DeskGlyph> {t("desktop.ctx.arrangeIcons")}
              </button>
              <div className="border-t border-white/10 my-1" />
              <button onClick={() => openApp("settings")} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>settings</span></DeskGlyph> {t("app.settings")}
              </button>
              <div className="border-t border-white/10 my-1" />
              <button onClick={() => window.location.reload()} className="w-full px-4 py-2 text-left hover:bg-white/10 flex items-center gap-3">
                <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 16 }}>refresh</span></DeskGlyph> {t("desktop.ctx.refresh")}
              </button>
            </>
          )}
        </div>
      )}

      {changeIconFor && (() => {
        const app = allApps.find((a) => a.id === changeIconFor);
        return app && (
          <ChangeIconDialog
            appId={app.id}
            appName={resolveAppName(app)}
            color={app.color}
            icon={app.storeApp
              ? <InstalledAppIcon appId={app.storeApp.id} iconUrl={app.storeApp.iconUrl} name={app.storeApp.name} size="w-7 h-7" />
              : <AppIcon id={app.id} size="w-7 h-7" />}
            onClose={() => setChangeIconFor(null)}
          />
        );
      })()}

      {/* Uninstall confirmation modal. The drop overlay's scrim, for its
          reason: no full-screen blur, one step darker. */}
      {uninstallConfirm && (() => {
        const meta = installedMeta[uninstallConfirm];
        const appName = meta?.name || uninstallConfirm;
        return (
          <div className="main-screen-scrim fixed inset-0 flex items-center justify-center bg-black/65" style={{ zIndex: DESKTOP_LAYERS.modal }} onClick={dismissUninstall}>
            {/* The role sits on the panel, not the scrim — see useModalDialog. */}
            <div
              ref={uninstallPanelRef}
              role="dialog" aria-modal="true" aria-labelledby={uninstallTitleId}
              data-testid="uninstall-dialog"
              className="bg-[var(--bg-elevated)] border border-white/10 rounded-2xl shadow-2xl p-6 max-w-sm w-full mx-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex flex-col items-center text-center">
                <div className="w-14 h-14 rounded-xl flex items-center justify-center mb-4" style={{ backgroundColor: meta?.color || "#6b7280" }}>
                  <InstalledAppIcon appId={uninstallConfirm} iconUrl={meta?.iconUrl} name={appName} size="w-7 h-7" />
                </div>
                <h3 id={uninstallTitleId} className="text-lg font-semibold text-white mb-1">{t("uninstall.title", { name: appName })}</h3>
                <p className="text-sm text-white/50 mb-6">{t("uninstall.message")}</p>
                <div className="flex gap-3 w-full">
                  <button
                    type="button"
                    onClick={dismissUninstall}
                    className="flex-1 px-4 py-2 rounded-lg text-sm font-medium bg-white/10 hover:bg-white/15 text-white transition-colors cursor-pointer"
                  >
                    {t("cancel")}
                  </button>
                  <button
                    type="button"
                    onClick={confirmUninstallApp}
                    className="flex-1 px-4 py-2 rounded-lg text-sm font-medium bg-red-500/20 hover:bg-red-500/30 text-red-400 transition-colors cursor-pointer"
                  >
                    {t("store.uninstall")}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

    </div>
    </DockedChatInsets>
  );
}

/**
 * The box's timezone is the owner's to set (TASK-1256): another ClawBox user's
 * browser is refused both the read and the write, so it is not asked.
 */
function OwnerTimezoneAdopter() {
  const may = useMayUseOwnerApis() === true;
  const who = useSettledSessionUser();
  // Nor a member of staff on an organisation box, whose browser's zone is not the box's.
  return may && who !== undefined && !isOrgMember(who) ? <TimezoneAdopter /> : null;
}

export default function ChromeDesktop() {
  // Another tab signed in or out (TASK-1247): reopen at "/" on that session
  // rather than keep this one's windows, role and Terminal sockets.
  useFollowSessionSwitch();
  return (
    <I18nProvider>
      {/* A box already in the field never sees the wizard again, and its
          timezone was never asked for — see the component. Renders nothing. */}
      <OwnerTimezoneAdopter />
      <DeskKeys />
      <ChromeDesktopInner />
    </I18nProvider>
  );
}
