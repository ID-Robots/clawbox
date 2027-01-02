"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Check, Note, Pad, Picker, Row, Section } from "@/components/kit";
import { customWallpaperIndex } from "@/lib/custom-wallpapers";
import { useT } from "@/lib/i18n";
import { SESSION_SECONDS, type LoginScreenSettings, type SeenWallpaper } from "@/lib/login-screen";
import { wallpaperCopy } from "@/lib/wallpaper-image";
import type { SettledSessionUser } from "./page-props";

/**
 * What the owner decides about the sign-in screen (TASK-4249): the wallpaper on
 * it, in Look and language, and how long a new sign-in lasts, in Health. Nobody
 * else is shown either, and the box refuses everybody else
 * (/setup-api/login-screen).
 */
/**
 * What this browser calls a picture, for the box's copy of it: the same each
 * time, and in every browser. Against a mix-up, not against anybody:
 * `crypto.subtle` is not there over plain http.
 */
function printOf(picture: string): string {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < picture.length; i++) {
    const at = picture.charCodeAt(i);
    a = Math.imul(a ^ at, 2654435761);
    b = Math.imul(b ^ at, 1597334677);
  }
  return [a, b, picture.length].map((one) => (one >>> 0).toString(16)).join("x");
}

/** Not removed in another window meanwhile: they all keep the one list of the desktop (src/app/page.tsx). */
function stillHere(picture: string): boolean {
  try {
    const list: unknown = JSON.parse(localStorage.getItem("clawbox-custom-wallpapers") ?? "null");
    return !Array.isArray(list) || list.includes(picture);
  } catch {
    return true;
  }
}

function useLoginScreen(who: SettledSessionUser) {
  const owner = who !== undefined && who?.isOwner !== false;
  // Null until the box has answered, and for good when it refuses.
  const [saved, setSaved] = useState<LoginScreenSettings | null>(null);
  // The box did not answer, which is not the same as refusing.
  const [unread, setUnread] = useState(false);
  // What the box did not take, for "Try again".
  const [unsaved, setUnsaved] = useState<object | null>(null);
  // The removals among those: the picture is public until the box has each, so a later save does not hide one.
  const lost = useRef(new Set<object>());
  const [saving, setSaving] = useState(false);
  // One after the other: the last choice is the one the box keeps, and its answer the one shown.
  const last = useRef<Promise<unknown>>(Promise.resolve());
  const next = useCallback(<T,>(step: () => Promise<T>): Promise<T> => { const done = last.current.then(step); last.current = done; return done; }, []);
  /** What the box has now, or null when it does not say. */
  const refresh = useCallback(() => next(async () => {
    try {
      const res = await fetch("/setup-api/login-screen", { cache: "no-store" });
      const said: LoginScreenSettings | null = res.ok ? await res.json() : null;
      setUnread(typeof said?.seconds !== "number" && res.status !== 401 && res.status !== 403);
      if (typeof said?.seconds !== "number") return null;
      setSaved(said);
      return said;
    } catch {
      setUnread(true);
      return null;
    }
  }), [next]);
  useEffect(() => { if (owner) void refresh(); }, [owner, refresh]);
  const save = useCallback((change: object) => next(async () => {
    setSaving(true);
    setUnsaved(null);
    let ok = false;
    try {
      const res = await fetch("/setup-api/login-screen", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) });
      if (!res.ok) throw new Error();
      setSaved(await res.json());
      ok = true;
      lost.current.delete(change);
      // A tick or untick took the copy off the box anyway.
      if ("wallpaper" in change) lost.current.clear();
    } catch {
      if ("removed" in change) lost.current.add(change);
    }
    setUnsaved(ok ? [...lost.current][0] ?? null : change);
    setSaving(false);
    return ok;
  }), [next]);
  return { owner, saved, unread, unsaved, saving, save, refresh };
}

function NotRead({ again }: { again: () => unknown }) {
  const { t } = useT();
  return <Pad><Note tone="bad" title={t("set.noAnswer")} testId="login-screen-unread" action={<Button small icon="refresh" onClick={() => void again()}>{t("set.tryAgain")}</Button>} /></Pad>;
}

function NotSaved({ unsaved, save }: { unsaved: object | null; save: (change: object) => unknown }) {
  const { t } = useT();
  if (!unsaved) return null;
  return <Pad><Note tone="bad" title={t("browser.settings.saveFailed")} testId="login-screen-unsaved" action={<Button small icon="refresh" onClick={() => void save(unsaved)}>{t("set.tryAgain")}</Button>} /></Pad>;
}

/**
 * The checkbox beside the wallpaper choice. An uploaded picture is in this
 * browser only, so while the box is ticked the chosen one is sent to the
 * ClawBox: when it is ticked here, and when one is picked here (`picked`).
 * Once for each of those, and for nothing else: not because this page is open,
 * and not when a picture is removed or the box answers something new later.
 * What this page knows of the box may be old, so a pick asks it first.
 */
export function LoginWallpaperCheck({ who, wallpaperId, look, pictures, picked, removed }: { who: SettledSessionUser; wallpaperId: string; look: Omit<SeenWallpaper, "wp_id">; pictures: readonly string[]; picked: number | boolean; removed?: { picture: string } | null }) {
  const { t } = useT();
  const { owner, saved, unread, unsaved, saving, save, refresh } = useLoginScreen(who);
  const on = saved?.wallpaper === true;
  const [ticked, setTicked] = useState(false);
  const index = customWallpaperIndex(wallpaperId);
  const picture = index === null ? undefined : pictures[index];
  // The one that is sent, or was: only while it is this one does a copy still go.
  const sent = useRef<{ id: string; picture: string } | null>(null);
  // One after the other, so the last one picked is the one the box keeps.
  const sending = useRef<Promise<void>>(Promise.resolve());
  const send = useCallback((one: { id: string; picture: string }) => {
    sent.current = one;
    sending.current = sending.current.then(async () => {
      const now = sent.current === one ? await refresh() : null;
      // Not on the sign-in screen: the picture stays in this browser. No answer: the box refuses it itself, and that is said.
      if (sent.current !== one || now?.wallpaper === false || !stillHere(one.picture)) return;
      // Another picture takes the same number: the one before it is not shown until this one is there.
      if (now?.picture === one.id) await save({ id: one.id, picture: null, print: printOf(one.picture), count: now.count });
      const copy = sent.current === one ? await wallpaperCopy(one.picture).catch(() => null) : null;
      // Another one was picked meanwhile, or the box was unticked.
      if (sent.current !== one) return;
      await save({ id: one.id, picture: copy ?? "", print: printOf(one.picture), count: now?.count });
      // Another kind of wallpaper was picked while it was on its way: the box has no use for it.
      if (sent.current === null) await save({ id: one.id, picture: null, print: printOf(one.picture), count: now?.count });
    });
  }, [refresh, save]);
  // One of this browser's pictures was removed. Whether the sign-in screen shows it is the box's to say: what this page knows may be old.
  const told = useRef(removed);
  useEffect(() => {
    if (!owner || !removed || told.current === removed) return;
    told.current = removed;
    // On its way, it is not sent any more. Another one is, under the number it was picked by, which is the one the box has as chosen.
    if (sent.current?.picture === removed.picture) sent.current = null;
    void save({ removed: printOf(removed.picture) });
  }, [owner, removed, save]);
  const lastPick = useRef<number | boolean>(false);
  useEffect(() => {
    // Picked once more: it is sent once more, in the place of what another browser may have sent meanwhile.
    // Another kind of wallpaper was picked: the box lets go of the copy, so the same picture is sent again when it is picked again.
    const again = picked && lastPick.current !== picked;
    if (again || (picked && index === null)) sent.current = null;
    lastPick.current = picked;
    if (!saved && again) void refresh();
    if (!saved || !picked || !picture) return;
    if (sent.current?.id === wallpaperId && sent.current.picture === picture) return;
    send({ id: wallpaperId, picture });
  }, [saved, wallpaperId, index, picture, picked, send, refresh]);
  const mark = (next: boolean) => {
    setTicked(next);
    // Unticked counts as sent, so a picture that was about to go stays here. Ticked, it goes once the box has the tick.
    const one = picture ? { id: wallpaperId, picture } : null;
    sent.current = one;
    void save(next ? { wallpaper: true, look: { ...look, wp_id: wallpaperId } } : { wallpaper: false }).then((ok) => { if (next && ok && one && sent.current === one) send(one); });
  };
  // This page has the chosen one, and it is on its way.
  const coming = picked || (ticked && picture !== undefined && saved?.chosen === wallpaperId);
  if (!saved) return unread ? <NotRead again={refresh} /> : null;
  return (
    <div id="set-login-wallpaper">
      <Check on={on} disabled={saving} testId="login-wallpaper-check" label={t("set.login.wallpaper")} help={t("set.login.wallpaperHelp")} onChange={mark} />
      {on && saved.missing && customWallpaperIndex(saved.chosen ?? "") !== null && !coming && <Pad><Note tone="warn" testId="login-wallpaper-elsewhere">{t("set.login.elsewhere")}</Note></Pad>}
      <NotSaved unsaved={unsaved} save={(change) => ("look" in change ? mark(true) : "id" in change && sent.current ? send(sent.current) : save(change))} />
    </div>
  );
}

const WORDS: Record<(typeof SESSION_SECONDS)[number], string> = { 1200: "login.20min", 21600: "login.6h", 43200: "login.12h", 86400: "login.24h" };

/** How long a new sign-in lasts: the choice that stood under the sign-in form. */
export function SessionTime({ who }: { who: SettledSessionUser }) {
  const { t } = useT();
  const { saved, unread, unsaved, save, refresh } = useLoginScreen(who);
  if (!saved) return unread ? <Section id="set-session-time" title={t("set.login.title")}><NotRead again={refresh} /></Section> : null;
  return (
    <Section id="set-session-time" title={t("set.login.title")}>
      <Row label={t("login.duration")} labelId="session-time-label" help={t("set.login.timeHelp")} icon="schedule" stack>
        <Picker id="session-time" labelId="session-time-label" value={String(saved.seconds)} onPick={(id) => void save({ seconds: Number(id) })} options={SESSION_SECONDS.map((one) => ({ id: String(one), label: t(WORDS[one]) }))} />
      </Row>
      <NotSaved unsaved={unsaved} save={save} />
    </Section>
  );
}
