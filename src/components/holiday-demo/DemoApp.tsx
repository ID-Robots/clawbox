"use client";

import dynamic from "next/dynamic";
import type { ReactNode } from "react";
import type { MockWindow } from "@/lib/desktop-style";

const NONE: string[] = [];
const Files = dynamic(() => import("./today/FilesApp"), { ssr: false });
const ClawKeep = dynamic(() => import("./today/ClawKeepApp"), { ssr: false });
const MemoryShard = dynamic(() => import("./today/MemoryShardApp"), { ssr: false });
const PrimeRadiant = dynamic(() => import("./today/PrimeRadiantApp"), { ssr: false });
const Screenshot = dynamic(() => import("./today/ScreenshotApp"), { ssr: false });
const ScreenshotOverlay = dynamic(() => import("./today/ScreenshotOverlay"), { ssr: false });
const Skills = dynamic(() => import("./today/HermesSkillsStore"), { ssr: false });
const Store = dynamic(() => import("./today/AppStore"), { ssr: false });
const Installed = dynamic(() => import("./today/InstalledAppSettings"), { ssr: false });
const Coding = dynamic(() => import("./today/CodingAgentApp"), { ssr: false });
const Browser = dynamic(() => import("./today/BrowserApp"), { ssr: false });
const RemoteDesktop = dynamic(() => import("./today/VNCApp"), { ssr: false });
const LiveActivity = dynamic(() => import("./today/LiveActivityApp"), { ssr: false });
const Clawdle = dynamic(() => import("./today/ClawdleApp"), { ssr: false });
const Terminal = dynamic(() => import("./today/TerminalTabs"), { ssr: false });
const Planner = dynamic(() => import("./today/NewAppWizardCard"), { ssr: false });
const SystemUpdate = dynamic(() => import("./today/SystemUpdateApp"), { ssr: false });

/**
 * The apps the redesign changed, as they are today (`today/`, copied by a
 * script and never edited): what the demo shows while its bar says "Today".
 * Null for an app that is the same in every look.
 */
export function todayApp(type: string, { meta, installedApps, actions, icon, storeApp, terminal, onTerminalState, close, planner }: MockWindow): ReactNode | null {
  switch (type) {
    case "files": return <Files initialPath={meta?.path} />;
    case "clawkeep": return <ClawKeep />;
    case "memory_shard": return <MemoryShard />;
    case "prime_radiant": return <PrimeRadiant />;
    case "screenshot": return <Screenshot />;
    case "screenshot_overlay": return <ScreenshotOverlay />;
    case "hermes_skills": return <Skills />;
    case "coding-planner": return planner ? <Planner {...planner} /> : null;
    case "coding": return <Coding meta={meta} />;
    case "system_update": return <SystemUpdate />;
    case "browser": return actions ? <Browser onOpenApp={actions.openApp} /> : null;
    case "vnc": return <RemoteDesktop />;
    case "live_activity": return <LiveActivity />;
    case "clawdle": return <Clawdle meta={meta} onClose={close} />;
    case "terminal": return <Terminal initialCommand={meta?.command} pasteCommand={meta?.paste} runCommand={meta?.run} persisted={terminal} onStateChange={onTerminalState} />;
    case "store": return actions ? <Store installedAppIds={installedApps ?? NONE} onInstall={actions.installApp} onUninstall={actions.requestUninstall} /> : null;
    case "installed": return actions && storeApp ? <Installed appId={storeApp.id} storeApp={storeApp} icon={icon} onUninstall={actions.requestUninstall} /> : null;
    default: return null;
  }
}
