"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Check, Note, Pad, Picker, Row, Section } from "@/components/kit";
import { customWallpaperIndex } from "@/lib/custom-wallpapers";
import { useT } from "@/lib/i18n";
import { SESSION_SECONDS, type LoginScreenSettings, type SeenWallpaper } from "@/lib/login-screen";
import { wallpaperCopy } from "@/lib/wallpaper-image";
import type { SettledSessionUser } from "./page-props";

const BROWSER_KEY = "clawbox-browser-id";

/**
 * What the owner decides about the sign-in screen (TASK-4249): the wallpaper on
 * it, in Look and language, and how long a new sign-in lasts, in Health. Nobody
 * else is shown either, and the box refuses everybody else
 * (/setup-api/login-screen).
 */
/**
 * Which browser this is, for the box's copy of an uploaded picture: those are
 * numbered in each browser for itself. Null when this one cannot keep it, and
 * then the box lets go of the copy whichever picture was removed.
 */
function browserId(): string | null {
  try {
    const made = localStorage.getItem(BROWSER_KEY);
    if (made) return made;
    localStorage.setItem(BROWSER_KEY, Array.from(crypto.getRandomValues(new Uint8Array(16)), (one) => one.toString(16).padStart(2, "0")).join(""));
    return localStorage.getItem(BROWSER_KEY);
  } catch {
    return null;
  }
}

function useLoginScreen(who: SettledSessionUser) {
  const owner = who !== undefined && who?.isOwner !== false;
  // Null until the box has answered, and for good when it refuses.
  const [saved, setSaved] = useState<LoginScreenSettings | null>(null);
  // What the box did not take, for "Try again".
  const [unsaved, setUnsaved] = useState<object | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!owner) return;
    let here = true;
    fetch("/setup-api/login-screen", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((said: LoginScreenSettings | null) => { if (here && typeof said?.seconds === "number") setSaved(said); })
      .catch(() => {});
    return () => { here = false; };
  }, [owner]);
  // One after the other: the last choice is the one the box keeps, and its answer the one shown.
  const last = useRef<Promise<void>>(Promise.resolve());
  // The box may have missed a removal, so the numbers here and there no longer fit: the next one says no browser.
  const missed = useRef(false);
  const save = useCallback((change: object) => (last.current = last.current.then(async () => {
    setSaving(true);
    setUnsaved(null);
    const removal = "removed" in change;
    try {
      const res = await fetch("/setup-api/login-screen", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(removal && missed.current ? { ...change, browser: null } : change) });
      if (!res.ok) throw new Error();
      setSaved(await res.json());
      if (removal) missed.current = false;
    } catch {
      if (removal) missed.current = true;
      setUnsaved(change);
    }
    setSaving(false);
  })), []);
  return { owner, saved, unsaved, saving, save };
}

function NotSaved({ unsaved, save }: Pick<ReturnType<typeof useLoginScreen>, "unsaved" | "save">) {
  const { t } = useT();
  if (!unsaved) return null;
  return <Pad><Note tone="bad" title={t("browser.settings.saveFailed")} testId="login-screen-unsaved" action={<Button small icon="refresh" onClick={() => void save(unsaved)}>{t("set.tryAgain")}</Button>} /></Pad>;
}

/**
 * The checkbox beside the wallpaper choice. An uploaded picture is in this
 * browser only, so while the box is ticked the chosen one is sent to the
 * ClawBox: when it is ticked here, and when one is picked here (`picked`).
 * Never just because this page is open: a number says nothing about whose
 * picture it is, in another browser or after somebody else changed the desktop.
 */
export function LoginWallpaperCheck({ who, wallpaperId, look, pictures, picked, removed }: { who: SettledSessionUser; wallpaperId: string; look: Omit<SeenWallpaper, "wp_id">; pictures: readonly string[]; picked: number | boolean; removed?: { index: number } | null }) {
  const { t } = useT();
  const { owner, saved, unsaved, saving, save } = useLoginScreen(who);
  const on = saved?.wallpaper === true;
  const copied = saved?.picture ?? null;
  const [ticked, setTicked] = useState(false);
  const owners = picked || (ticked && (saved?.chosen ?? null) === wallpaperId);
  const index = customWallpaperIndex(wallpaperId);
  const picture = index === null || !owners ? undefined : pictures[index];
  // Once for each picture: one the box refused waits for "Try again".
  const sent = useRef<{ id: string; picture: string } | null>(null);
  // One after the other, so the last one picked is the one the box keeps.
  const sending = useRef<Promise<void>>(Promise.resolve());
  // One of this browser's pictures was removed. Whether the sign-in screen shows it is the box's to say: this page may not know what it has by now.
  const told = useRef(removed);
  useEffect(() => {
    if (!owner || !removed || told.current === removed) return;
    told.current = removed;
    // Not sent if it was about to be; one after it in the list goes under its new number.
    if (removed.index <= (customWallpaperIndex(sent.current?.id ?? "") ?? -1)) sent.current = null;
    void save({ removed: removed.index, browser: browserId() });
  }, [owner, removed, save]);
  const lastPick = useRef(picked);
  useEffect(() => {
    // Picked once more: it is sent once more, in the place of what another browser may have sent meanwhile.
    if (lastPick.current !== picked) sent.current = null;
    lastPick.current = picked;
    // Another kind of wallpaper was picked: the box lets go of the copy, so the same picture is sent again when it is picked again.
    if (on && picked && index === null) sent.current = null;
    if (!on || !picture || (copied === wallpaperId && !picked)) return;
    if (sent.current?.id === wallpaperId && sent.current.picture === picture) return;
    const one = { id: wallpaperId, picture };
    sent.current = one;
    sending.current = sending.current.then(async () => {
      // Another picture takes the same number: the one before it is not shown until this one is there.
      if (sent.current === one && copied === one.id) await save({ id: one.id, picture: null });
      const copy = sent.current === one ? await wallpaperCopy(picture).catch(() => null) : null;
      // Another one was picked meanwhile, or the box was unticked.
      if (sent.current === one) await save({ id: one.id, picture: copy ?? "", browser: browserId() });
    });
  }, [on, copied, wallpaperId, index, picture, picked, save]);
  // Unticked counts as sent, so a picture that was about to go stays here; ticked again, it goes.
  const mark = (next: boolean) => { sent.current = next || !picture ? null : { id: wallpaperId, picture }; };
  if (!saved) return null;
  return (
    <div id="set-login-wallpaper">
      <Check on={on} disabled={saving} testId="login-wallpaper-check" label={t("set.login.wallpaper")} help={t("set.login.wallpaperHelp")} onChange={(next) => { mark(next); setTicked(next); void save(next ? { wallpaper: true, look: { ...look, wp_id: wallpaperId } } : { wallpaper: false }); }} />
      {on && saved.missing && customWallpaperIndex(saved.chosen ?? "") !== null && !picture && !picked && <Pad><Note tone="warn" testId="login-wallpaper-elsewhere">{t("set.login.elsewhere")}</Note></Pad>}
      <NotSaved unsaved={unsaved} save={save} />
    </div>
  );
}

const WORDS: Record<(typeof SESSION_SECONDS)[number], string> = { 1200: "login.20min", 21600: "login.6h", 43200: "login.12h", 86400: "login.24h" };

/** How long a new sign-in lasts: the choice that stood under the sign-in form. */
export function SessionTime({ who }: { who: SettledSessionUser }) {
  const { t } = useT();
  const { saved, unsaved, save } = useLoginScreen(who);
  if (!saved) return null;
  return (
    <Section id="set-session-time" title={t("set.login.title")}>
      <Row label={t("login.duration")} labelId="session-time-label" help={t("set.login.timeHelp")} icon="schedule" stack>
        <Picker id="session-time" labelId="session-time-label" value={String(saved.seconds)} onPick={(id) => void save({ seconds: Number(id) })} options={SESSION_SECONDS.map((one) => ({ id: String(one), label: t(WORDS[one]) }))} />
      </Row>
      <NotSaved unsaved={unsaved} save={save} />
    </Section>
  );
}
