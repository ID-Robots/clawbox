"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { LiveWallpaperFrame } from "@/components/LiveWallpaper";
import { Button, Buttons, Dialog, Field, Icon, Note, Status } from "@/components/kit";
import { MAX_ICON_PROMPT_CHARS } from "@/lib/desktop-apps";
import { useT } from "@/lib/i18n";
import { LIVE_WALLPAPERS, liveWallpaperUrl, MAX_OWN_LIVE_WALLPAPERS, OWN_LIVE_WALLPAPERS_ROUTE as ROUTE, type OwnLiveWallpaper } from "@/lib/live-wallpapers";
import { useMobileBack, usePhoneLayout } from "@/lib/mobile-back";

/** The route's codes with a sentence of their own; anything else is "could not be made". */
const REFUSED: Record<string, string> = {
  not_linked: "set.live.notLinked", local_only: "set.live.localOnly", allowance: "set.live.allowance", busy: "set.live.busy", full: "set.live.full",
};
const IDEAS = ["set.live.idea1", "set.live.idea2", "set.live.idea3"];
/** The preview looks at its own canvas for about nine seconds; one that never answers is given up a little later. */
const PREVIEW_MS = 15_000;

type Answer = { id?: string; wallpapers?: OwnLiveWallpaper[]; code?: string };
async function ask(method: "GET" | "POST" | "PUT" | "DELETE", body?: object, signal?: AbortSignal): Promise<Answer> {
  try {
    const res = await fetch(ROUTE, { method, signal, cache: "no-store", ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    const said = ((await res.json().catch(() => null)) ?? {}) as Answer;
    return res.ok ? said : { code: said.code ?? "failed" };
  } catch {
    return { code: "failed" };
  }
}

/** The live wallpaper's tiles: Off, the ten that ship with ClawBox, the owner's own, and making one. */
export default function LiveWallpapers({ chosen, onPick }: { chosen: string; onPick: (choice: string) => void }) {
  const { t } = useT();
  // Null until the box has answered, and for good for somebody who is not the owner: then there is nothing of one's own.
  const [own, setOwn] = useState<OwnLiveWallpaper[] | null>(null);
  const [making, setMaking] = useState(false);
  // What is on NOW: another one may be picked while a delete is still under way.
  const on = useRef(chosen);
  useEffect(() => { on.current = chosen; }, [chosen]);
  useEffect(() => {
    let here = true;
    void ask("GET").then(({ wallpapers }) => { if (here && wallpapers) setOwn(wallpapers); });
    return () => { here = false; };
  }, []);

  const remove = async (one: OwnLiveWallpaper) => {
    const { wallpapers } = await ask("DELETE", { id: one.id });
    if (!wallpapers) { window.dispatchEvent(new CustomEvent("clawbox:toast", { detail: { message: t("set.live.deleteFailed") } })); return; }
    // Only this one: the answers of two deletes may arrive in either order.
    setOwn((now) => now && now.filter(({ id }) => id !== one.id));
    if (on.current === `own:${one.id}`) onPick("");
  };
  const tile = (choice: string, name: string, inside: ReactNode, one?: OwnLiveWallpaper) => (
    <div key={choice}>
      <button type="button" data-testid="live-wallpaper-tile" data-live={choice} aria-pressed={chosen === choice} aria-label={name} onClick={() => onPick(choice)}>
        {inside}
        {chosen === choice && <Icon name="check" />}
      </button>
      <span className="k-small set-live-name" title={one && name}>{name}</span>
      {one && <button type="button" className="set-picture-off" aria-label={t("set.live.delete", { name })} onClick={() => void remove(one)}><Icon name="close" /></button>}
    </div>
  );
  // eslint-disable-next-line @next/next/no-img-element
  const still = (src: string) => <img src={src} alt="" loading="lazy" />;

  return (
    <div className="k-pad" role="group" aria-labelledby="set-live-label" id="set-live">
      <p className="k-row-label" id="set-live-label">{t("settings.liveWallpaper")}</p>
      <p className="k-row-help">{t("settings.liveWallpaperHint")}</p>
      <div className="set-pictures">
        {tile("", t("settings.liveWallpaperOff"), <span className="set-live-off"><Icon name="motion_photos_off" /></span>)}
        {LIVE_WALLPAPERS.map((id) => tile(`live:${id}`, t(`set.live.${id.replace(/-(.)/, (_, letter: string) => letter.toUpperCase())}`), still(`/live-wallpapers/${id}.webp`)))}
        {own?.map((one) => tile(`own:${one.id}`, one.name, still(`${ROUTE}?id=${one.id}&picture=1`), one))}
        {own && (
          <div>
            <button type="button" className="set-picture-add" data-testid="live-wallpaper-make" aria-haspopup="dialog" onClick={() => setMaking(true)}><Icon name="auto_awesome" /><span className="k-sr">{t("set.live.make")}</span></button>
            <span className="k-small set-live-name" aria-hidden="true">{t("set.live.make")}</span>
          </div>
        )}
      </div>
      {own && making && <MakeYourOwn full={own.length >= MAX_OWN_LIVE_WALLPAPERS} onClose={() => setMaking(false)} onKept={(id, wallpapers) => { setOwn(wallpapers); setMaking(false); onPick(`own:${id}`); }} />}
    </div>
  );
}

/**
 * Asks what it should look like, has the box's AI make it and shows it moving.
 * It can be used once the preview has drawn something: until then, and on any
 * failure, the present wallpaper stays.
 */
function MakeYourOwn({ full, onClose, onKept }: { full: boolean; onClose: () => void; onKept: (id: string, wallpapers: OwnLiveWallpaper[]) => void }) {
  const { t } = useT();
  const [description, setDescription] = useState("");
  const [working, setWorking] = useState<"making" | "saving" | null>(null);
  const [made, setMade] = useState<string | null>(null);
  const [picture, setPicture] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(full ? "set.live.full" : null);
  const request = useRef<AbortController | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => () => request.current?.abort(), []);
  // A save the box already has cannot be called back: until it answers, Back stays here.
  useMobileBack(usePhoneLayout(), () => { if (working !== "saving") onClose(); });

  useEffect(() => {
    if (!made || picture) return;
    const failed = () => { setMade(null); setFailure("set.live.broken"); };
    const onMessage = (event: MessageEvent) => {
      // From the preview only, whose sandbox gives it no origin of its own.
      if (event.origin !== "null" || !event.source || event.source !== frame.current?.contentWindow) return;
      const said = (event.data as { clawboxWallpaper?: { picture?: unknown; failed?: unknown } } | null)?.clawboxWallpaper;
      if (typeof said?.picture === "string") setPicture(said.picture);
      else if (said?.failed) failed();
    };
    // Only while the owner can see it: a page in a hidden tab does not draw.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = () => { clearTimeout(timer); if (!document.hidden) timer = setTimeout(failed, PREVIEW_MS); };
    wait();
    document.addEventListener("visibilitychange", wait);
    window.addEventListener("message", onMessage);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", wait); window.removeEventListener("message", onMessage); };
  }, [made, picture]);

  const stop = () => { request.current?.abort(); request.current = null; setWorking(null); };
  const create = async (event?: FormEvent) => {
    event?.preventDefault();
    if (request.current || working || (made && !picture) || full || !description.trim()) return;
    const controller = new AbortController();
    request.current = controller;
    setWorking("making"); setMade(null); setPicture(null); setFailure(null);
    const { id, code } = await ask("POST", { description }, controller.signal);
    if (controller.signal.aborted) return;
    request.current = null;
    setWorking(null);
    if (id) setMade(id); else setFailure(REFUSED[code ?? ""] ?? "set.live.failed");
  };
  const keep = async () => {
    if (!made || !picture || working) return;
    setWorking("saving"); setFailure(null);
    const { wallpapers, code } = await ask("PUT", { id: made, picture });
    if (wallpapers) return onKept(made, wallpapers);
    setWorking(null);
    setFailure(code === "full" ? "set.live.full" : "set.live.saveFailed");
  };

  const waiting = working === "making" ? t("set.live.making") : made && !picture ? t("set.live.starting") : null;
  return (
    <Dialog
      open onClose={onClose} locked={working !== null} testId="make-live-wallpaper" title={t("set.live.make")}
      actions={<>
        <Button testId="make-live-cancel" disabled={working === "saving"} onClick={working === "making" ? stop : onClose}>{t("cancel")}</Button>
        <Button kind={picture ? "key" : "main"} testId="make-live-create" disabled={full || !description.trim() || waiting !== null || working === "saving"} onClick={() => void create()}>{made || picture ? t("set.tryAgain") : t("set.live.create")}</Button>
        {picture && <Button kind="main" testId="make-live-use" busy={working === "saving"} onClick={() => void keep()}>{t("set.live.use")}</Button>}
      </>}
    >
      <form onSubmit={(event) => void create(event)}>
        <Field label={t("set.live.label")} placeholder={t("set.live.placeholder")} value={description} onChange={(event) => setDescription(event.target.value)} maxLength={MAX_ICON_PROMPT_CHARS} readOnly={working !== null} disabled={full} autoComplete="off" testId="make-live-description" />
      </form>
      {!made && !working && !full && <Buttons>{IDEAS.map((idea) => <Button key={idea} small onClick={() => setDescription(t(idea))}>{t(idea)}</Button>)}</Buttons>}
      {made && <div className="set-live-view" data-testid="make-live-preview"><LiveWallpaperFrame ref={frame} url={liveWallpaperUrl(`own:${made}`) ?? ""} title={t("set.live.preview")} /></div>}
      {waiting && <p><Status tone="busy" live testId="make-live-waiting">{waiting}</Status></p>}
      {picture && !failure && <p className="k-small" role="status">{t("set.live.ready")}</p>}
      {failure && <Note tone="bad" testId="make-live-failure">{t(failure, { n: MAX_OWN_LIVE_WALLPAPERS })}</Note>}
    </Dialog>
  );
}
