"use client";

import { useRef, useState } from "react";
import AgentRolesSection from "@/components/AgentRolesSection";
import { AppFrame } from "@/components/kit";
import { useT } from "@/lib/i18n";
import { CLAWBOX_APPS_CATEGORY } from "@/lib/store-categories";
import { useSessionUser } from "@/lib/use-session-user";
import Browse from "./store/Browse";
import Detail from "./store/Detail";
import { AGENT_ROLES_PAGE, MY_SKILLS_PAGE, type StoreApp } from "./store/model";
import MySkills from "./store/MySkills";
import { useInstall } from "./store/use-install";
import { useStore } from "./store/use-store";

interface AppStoreProps {
  installedAppIds: string[];
  onInstall: (app: StoreApp) => void;
  onUninstall: (appId: string) => void;
}

/** A picture for each of ClawHub's own categories; one it adds later gets the plain one. */
const PICTURES: Record<string, string> = {
  [CLAWBOX_APPS_CATEGORY]: "deployed_code", "ai-automation": "smart_toy", "social-media": "forum", communication: "forum", productivity: "task_alt", "developer-tools": "code", development: "code",
  utilities: "construction", finance: "payments", "smart-home": "home_iot_device", media: "movie", music: "music_note", education: "school", health: "favorite", travel: "flight", shopping: "shopping_bag", security: "shield", data: "database", weather: "partly_cloudy_day", games: "sports_esports", writing: "edit_note", research: "travel_explore",
};

/** What can be added to the box: found by what it does, and once it is here, where it is switched off, told things and removed. */
export default function AppStore({ installedAppIds, onInstall, onUninstall }: AppStoreProps) {
  const { t } = useT();
  const isOwner = useSessionUser()?.isOwner === true;
  const [open, setOpen] = useState<StoreApp | null>(null);
  const cameFrom = useRef<string | null>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const store = useStore(installedAppIds, open !== null, sentinelRef);
  const install = useInstall(installedAppIds, onInstall);
  const leave = () => setOpen(null);
  return (
    <AppFrame
      label={t("app.store")} testId="app-store" page={store.category} onPage={(page) => { leave(); store.setCategory(page); }}
      groups={[
        { id: "main", items: [{ id: "All", label: t("st.browse"), icon: "storefront" }, { id: "Installed", label: t("store.installed"), icon: "check_circle", note: installedAppIds.length ? String(installedAppIds.length) : null }, { id: AGENT_ROLES_PAGE, label: t("agentRoles.tab"), icon: "groups" }, ...(isOwner ? [{ id: MY_SKILLS_PAGE, label: t("st.own.title"), icon: "lightbulb" }] : [])] },
        ...(store.categories.length ? [{ id: "kinds", label: t("st.kinds"), items: store.categories.map((c) => ({ id: c.id, label: c.name, icon: PICTURES[c.id.toLowerCase()] ?? "category" })) }] : []),
      ]}
      back={open ? { label: t("store.back"), onBack: leave } : null}
    >
      {open
        ? <Detail app={open} installed={installedAppIds.includes(open.id)} install={install} onUninstall={onUninstall} category={store.categoryLabel(open.category)} />
        : store.category === AGENT_ROLES_PAGE ? <AgentRolesSection />
        : store.category === MY_SKILLS_PAGE ? <MySkills />
        : <Browse store={store} install={install} installedAppIds={installedAppIds} onUninstall={onUninstall} cameFromRef={cameFrom} sentinelRef={sentinelRef} onOpen={(app) => { cameFrom.current = app.id; setOpen(app); }} />}
    </AppFrame>
  );
}

export type { StoreApp };
