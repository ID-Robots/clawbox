"use client";

import type { SettledSessionUser } from "./page-props";
import type { UISettings } from "@/components/SettingsApp";
import type { PageId } from "./map";
import type { SettingsState } from "./state";
import type { DeepLinks } from "./state/use-deep-links";
import type { Versions } from "./state/use-versions";
import About from "./pages/About";
import Ai from "./pages/Ai";
import Appearance from "./pages/Appearance";
import Channels from "./pages/Channels";
import Connections from "./pages/Connections";
import Discord from "./pages/Discord";
import Email from "./pages/Email";
import { ClusterPage, HarnessPage, JobsPage, LinkedBoxesPage, PerformancePage } from "./pages/Advanced";
import Health from "./pages/Health";
import Home from "./pages/Home";
import MonitorsPage from "./pages/Monitors";
import Network from "./pages/Network";
import Password from "./pages/Password";
import People from "./pages/People";
import Power from "./pages/Power";
import Remote from "./pages/Remote";
import Telegram from "./pages/Telegram";
import Update from "./pages/Update";
import Voice from "./pages/Voice";
import Whatsapp from "./pages/Whatsapp";

/** What every page is given. */
export interface PageProps {
  page: PageId;
  /** The page's own title carries this id: it names the region it stands in. */
  titleId: string;
  ui: UISettings;
  state: SettingsState;
  /** To another page, and there to a block (`id` of an element) when one is named. */
  go: (page: PageId, at?: string) => void;
  canGo: (page: PageId) => boolean;
  versions: Versions;
  links: DeepLinks;
  sessionUser: SettledSessionUser;
  /** The block a search or a link asked for: what is folded opens for it. */
  block: string | null;
  /** Which asking for `block` this is: the same one asked for again is another. */
  turn: number;
  narrow: boolean;
  onSignIn: () => void;
  onClusterGone: () => void;
}

const PAGES: Record<PageId, (props: PageProps) => React.ReactNode> = {
  home: Home, ai: Ai, localAi: Ai, channels: Channels, telegram: Telegram, email: Email, whatsapp: Whatsapp, discord: Discord, connections: Connections, voice: Voice, appearance: Appearance, monitors: MonitorsPage,
  wifi: Network, remote: Remote, people: People, password: Password, update: Update, system: Health, power: Power, about: About,
  harness: HarnessPage, jobs: JobsPage, performance: PerformancePage, cluster: ClusterPage, linkedBoxes: LinkedBoxesPage,
};

export default function SettingsPage(props: PageProps) {
  const Page = PAGES[props.page];
  return <Page {...props} />;
}
