"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";
import MemoryShardArt from "./MemoryShardArt";
import MemoryShardSettingsPanel from "./MemoryShardSettingsPanel";
import MemoryShardWizard from "./MemoryShardWizard";
import { AppFrame, Button, Loading, Note } from "./kit";
import Home, { type Said } from "./memory-shard/Home";
import type { MemoryShardSettingsState } from "./memory-shard/model";
import { useShard } from "./memory-shard/use-shard";
import { useSwitch } from "./memory-shard/use-switch";
import "./memory-shard/memory-shard.css";

/** Before the first read has answered there is no switch to draw, so the settings are given the off
 *  state and their own write is what settles it — the route answers with the box's own truth. */
const NOT_KNOWN: MemoryShardSettingsState = { enabled: false, setupComplete: false };

/**
 * Memory Shard — what the box remembers, as an app: how much it knows, a
 * question to try it with, the folders it reads, when it reads them, and where
 * that text goes. Its settings are one page further in.
 *
 * NOT gated on ClawKeep pairing (the index is entirely local, and an unpaired
 * box still has one) and NOT on the harness: the server decides which index
 * answers `/setup-api/clawkeep/memory` (`src/lib/memory-index-local.ts` or
 * OpenClaw's own), so there is one face over two backends.
 *
 * What it shows is a sanitised status — paths, provider errors and raw CLI
 * output are stripped before they reach the browser. The routes kept their
 * `clawkeep/` prefix on purpose: renaming them would break nothing for the
 * browser and everything for a box mid-update, whose bundle and server can be
 * a version apart.
 */
export default function MemoryShardApp() {
  const { t } = useT();
  const { state, setState, resolved, firstStatus, firstAskedAt, setFirstStatus, loadState } = useShard();
  /** The settings page sits over whichever face was up — the wizard included. */
  const [inSettings, setInSettings] = useState(false);
  const [said, setSaid] = useState<Said | null>(null);

  const onChanged = (next: MemoryShardSettingsState) => {
    setState(next);
    // The page behind draws from `firstStatus`, both when Back brings it up and
    // while it is open — so the switch just flipped has to reach that copy now.
    // The status re-read this change also triggers is CLI-backed and can take
    // a minute; until it lands, the page would go on offering "Index now" over
    // a route that refuses it.
    setFirstStatus((prev) => (prev ? { ...prev, enabled: next.enabled } : prev));
  };
  const turn = useSwitch(state ?? NOT_KNOWN, onChanged);
  const name = t("clawkeep.memory.title");
  const settings = () => setInSettings(true);
  const told = said && <Note tone={said.tone === "bad" ? "bad" : undefined} testId="memory-shard-said" action={<Button kind="quiet" small only icon="close" aria-label={t("clawkeep.memory.dismiss")} onClick={() => setSaid(null)} />}>{said.text}</Note>;

  return (
    <AppFrame label={name} groups={[{ id: "app", items: [{ id: "home", label: name, icon: "diamond" }] }]} page="home" onPage={() => setInSettings(false)} testId="memory-shard-app"
      back={inSettings ? { label: name, id: "settings", onBack: () => setInSettings(false) } : null}>
      {inSettings ? (
        <>
          {told}
          <MemoryShardSettingsPanel state={state ?? NOT_KNOWN} onChanged={onChanged}
            // Start over lands on the front door, which for a box that has
            // just forgotten its setup is the wizard.
            onReset={() => { setInSettings(false); void loadState(); }} />
        </>
      ) : !resolved ? (
        // The window's own artwork rather than an empty column: the first read
        // shells out to the OpenClaw CLI and can take a minute and a half on a
        // cold box, and a blank body for that long reads as a broken app. The
        // art holds still for an owner who asked the OS for reduced motion.
        <div className="k-center" data-testid="memory-shard-loading">
          <div className="k-intro">
            <div className="k-art"><MemoryShardArt /></div>
            <p className="k-plain">{t("clawkeep.memory.loadingIndex")}</p>
            <Loading label={t("clawkeep.memory.loadingIndex")} rows={2} />
          </div>
        </div>
      ) : state !== null && !state.setupComplete ? (
        <MemoryShardWizard onDone={() => { void loadState(); }} onSettings={settings} />
      ) : (
        <Home initial={firstStatus} askedAt={firstAskedAt} shard={state} turn={turn} told={told} setSaid={setSaid} onSettings={settings} />
      )}
    </AppFrame>
  );
}
