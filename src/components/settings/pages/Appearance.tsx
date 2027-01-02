"use client";

import { useState } from "react";
import PetPicker from "@/components/PetPicker";
import { Button, Icon, Note, Pad, PageHeader, Picker, Row, Section, Segments, Slider, Switch } from "@/components/kit";
import { customWallpaperId } from "@/lib/custom-wallpapers";
import { LANGUAGES, useT, type Locale } from "@/lib/i18n";
import { newLook, THEME_NAMES, THEMES } from "@/lib/look";
import { useTheme } from "@/lib/theme";
import LiveWallpapers from "../LiveWallpapers";
import { LoginWallpaperCheck } from "../LoginScreen";
import type { PageProps } from "../SettingsPage";

const FITS = ["fill", "fit", "center"] as const;
const sentence = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** Dark or white first, then the language a new owner looks for, the picture and the crab. */
export default function Appearance({ titleId, ui, state, block, sessionUser }: PageProps) {
  const { t } = state;
  const { locale, setLocale } = useT();
  const [theme, setTheme, themeUnsaved] = useTheme();
  // A picture was chosen on this very page, so the sign-in screen gets this browser's. Counted: each click is a choice,
  // also of the one that is chosen already, whose number another browser's may have by now.
  const [picked, setPicked] = useState<number | boolean>(false);
  // What was chosen when Upload was pressed: a closed file chooser is no choice.
  const [asked, setAsked] = useState<{ id: string; image?: string } | null>(null);
  const pictures = [
    ...ui.wallpapers.map((one) => ({ id: one.id, name: one.name, image: one.image, own: -1 })),
    ...ui.customWallpapers.map((image, i) => ({ id: customWallpaperId(i), name: t("settings.customWallpaper", { n: i + 1 }), image, own: i })),
  ];
  const [removed, setRemoved] = useState<{ picture: string } | null>(null);
  const now = { id: ui.wallpaperId, image: pictures.find((one) => one.id === ui.wallpaperId)?.image };
  const changed = asked !== null && (asked.id !== now.id || asked.image !== now.image);
  const remove = (index: number) => {
    const picture = ui.customWallpapers[index];
    // Still there, so the sign-in screen keeps it too.
    if (ui.onCustomWallpaperDelete(index) === false) return;
    // Removing one chooses none, also of what was chosen here before: somebody may have chosen another since, in another browser.
    setPicked(false);
    setAsked(null);
    setRemoved({ picture });
  };
  return (
    <>
      <PageHeader id={titleId} title={t("set.look")} about={t("set.look.about")} />
      {/* The shipped look has one theme. */}
      {newLook && (
        <Section id="set-theme">
          <Row label={t("settings.theme.label")} icon="contrast" stack>
            <Segments label={t("settings.theme.label")} value={theme} onPick={setTheme} options={THEMES.map((id) => ({ id, label: THEME_NAMES[id], testId: `theme-${id}` }))} />
          </Row>
          {themeUnsaved && <Pad><Note tone="bad" title={t("browser.settings.saveFailed")} testId="theme-unsaved" action={<Button small icon="refresh" onClick={() => setTheme(theme)}>{t("set.tryAgain")}</Button>} /></Pad>}
        </Section>
      )}
      <Section id="set-language">
        <Row label={t("settings.language")} labelId="settings-language-label" icon="translate" stack>
          <Picker key={block === "set-language" ? "asked" : "shut"} startOpen={block === "set-language"} id="settings-language-button" labelId="settings-language-label" value={locale} onPick={(code) => setLocale(code as Locale)} options={LANGUAGES.map((one) => ({ id: one.code, label: one.label, mark: one.flag }))} />
        </Row>
      </Section>

      <Section id="set-picture" title={t("set.look.picture")} about={t("set.look.pictureAbout")}>
        <div className="k-pad">
          <div className="set-pictures">
            {pictures.map((one) => {
              const chosen = ui.wallpaperId === one.id;
              return (
                <div key={one.id}>
                  <button type="button" data-testid={one.own < 0 ? "wallpaper-tile" : undefined} data-wallpaper-id={one.id} aria-pressed={chosen} aria-label={one.name} onClick={() => { setPicked((n) => Number(n) + 1); ui.onWallpaperChange(one.id); }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    {one.image ? <img src={one.image} alt="" /> : <i />}
                    {chosen && <Icon name="check" />}
                  </button>
                  <span className="k-small">{one.name}</span>
                  {one.own >= 0 && <button type="button" className="set-picture-off" aria-label={t("settings.removeCustomWallpaper", { n: one.own + 1 })} onClick={() => remove(one.own)}><Icon name="close" /></button>}
                </div>
              );
            })}
            <div><button type="button" className="set-picture-add" onClick={() => { setAsked((first) => first ?? now); ui.onWallpaperUpload(); }}><Icon name="add_photo_alternate" /><span className="k-sr">{t("settings.upload")}</span></button><span className="k-small" aria-hidden="true">{t("settings.upload")}</span></div>
          </div>
        </div>
        <LoginWallpaperCheck who={sessionUser} wallpaperId={ui.wallpaperId} look={{ wp_fit: ui.wpFit, wp_opacity: ui.wpOpacityUnset ? undefined : ui.wpOpacity, wp_bg_color: ui.wpBgColor, wp_live: ui.liveWallpaperId }} pictures={ui.customWallpapers} picked={picked || changed} removed={removed} />
        <Row label={t("set.look.fit")} stack><Segments label={t("settings.fitMode")} value={ui.wpFit} onPick={ui.onWpFitChange} options={FITS.map((id) => ({ id, label: sentence(t(`settings.${id}`)) }))} /></Row>
        <Row label={t("set.look.strength")} help={t("set.look.strengthHelp")} stack><Slider min={0} max={100} value={ui.wpOpacity} aria-label={t("settings.opacity")} onChange={(e) => ui.onWpOpacityChange(parseInt(e.target.value, 10))} /><span className="k-row-value" style={{ flex: "none", width: 44 }}>{ui.wpOpacity}%</span></Row>
        <Row label={t("set.look.colour")}><span className="k-mono">{ui.wpBgColor}</span><input type="color" className="set-colour" value={ui.wpBgColor} aria-label={t("settings.bgColor")} onChange={(e) => ui.onWpBgColorChange(e.target.value)} /></Row>
        {ui.onLiveWallpaperChange && <LiveWallpapers chosen={ui.liveWallpaperId ?? ""} onPick={ui.onLiveWallpaperChange} />}
      </Section>

      <Section id="set-mascot" title={t("set.look.companion")}>
        <Row label={t("set.look.mascot")} help={t("set.look.mascotHelp")}>
          <Switch on={!ui.mascotHidden} label={t("settings.showMascot")} onChange={(on) => { ui.onMascotToggle(!on); window.dispatchEvent(new Event(on ? "clawbox-show-mascot" : "clawbox-hide-mascot")); }} />
        </Row>
        {/* Every edition; draws nothing only when the route cannot be reached. */}
        <div className="k-host set-inside"><PetPicker /></div>
      </Section>
    </>
  );
}
