"use client";

import PetPicker from "@/components/PetPicker";
import { SCREENSAVER_MAX_MINUTES, SCREENSAVER_MIN_MINUTES } from "@/components/Screensaver";
import { Button, Icon, Note, Pad, PageHeader, Picker, Row, Section, Segments, Select, Slider, Switch } from "@/components/kit";
import { customWallpaperId } from "@/lib/custom-wallpapers";
import { LANGUAGES, useT, type Locale } from "@/lib/i18n";
import { newLook, THEMES } from "@/lib/look";
import { useTheme } from "@/lib/theme";
import type { PageProps } from "../SettingsPage";

const FITS = ["fill", "fit", "center"] as const;
const sentence = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** Dark or white first, then the language a new owner looks for, the picture, the screensaver and the crab. */
export default function Appearance({ titleId, ui, state, block }: PageProps) {
  const { t } = state;
  const { locale, setLocale } = useT();
  const [theme, setTheme, themeUnsaved] = useTheme();
  const saver = ui.screensaver;
  const pictures = [
    ...ui.wallpapers.map((one) => ({ id: one.id, name: one.name, image: one.image, own: -1 })),
    ...ui.customWallpapers.map((image, i) => ({ id: customWallpaperId(i), name: t("settings.customWallpaper", { n: i + 1 }), image, own: i })),
  ];
  return (
    <>
      <PageHeader id={titleId} title={t("set.look")} about={t("set.look.about")} />
      {/* The shipped look has one theme. */}
      {newLook && (
        <Section id="set-theme">
          <Row label={t("settings.theme.label")} icon="contrast" stack>
            <Segments label={t("settings.theme.label")} value={theme} onPick={setTheme} options={THEMES.map((id) => ({ id, label: t(`settings.theme.${id}`), testId: `theme-${id}` }))} />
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
                  <button type="button" data-testid={one.own < 0 ? "wallpaper-tile" : undefined} data-wallpaper-id={one.id} aria-pressed={chosen} aria-label={one.name} onClick={() => ui.onWallpaperChange(one.id)}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    {one.image ? <img src={one.image} alt="" /> : <i />}
                    {chosen && <Icon name="check" />}
                  </button>
                  <span className="k-small">{one.name}</span>
                  {one.own >= 0 && <button type="button" className="set-picture-off" aria-label={t("settings.removeCustomWallpaper", { n: one.own + 1 })} onClick={() => ui.onCustomWallpaperDelete(one.own)}><Icon name="close" /></button>}
                </div>
              );
            })}
            <div><button type="button" className="set-picture-add" onClick={() => ui.onWallpaperUpload()}><Icon name="add_photo_alternate" /><span className="k-sr">{t("settings.upload")}</span></button><span className="k-small" aria-hidden="true">{t("settings.upload")}</span></div>
          </div>
        </div>
        <Row label={t("set.look.fit")} stack><Segments label={t("settings.fitMode")} value={ui.wpFit} onPick={ui.onWpFitChange} options={FITS.map((id) => ({ id, label: sentence(t(`settings.${id}`)) }))} /></Row>
        <Row label={t("set.look.strength")} help={t("set.look.strengthHelp")} stack><Slider min={0} max={100} value={ui.wpOpacity} aria-label={t("settings.opacity")} onChange={(e) => ui.onWpOpacityChange(parseInt(e.target.value, 10))} /><span className="k-row-value" style={{ flex: "none", width: 44 }}>{ui.wpOpacity}%</span></Row>
        <Row label={t("set.look.colour")}><span className="k-mono">{ui.wpBgColor}</span><input type="color" className="set-colour" value={ui.wpBgColor} aria-label={t("settings.bgColor")} onChange={(e) => ui.onWpBgColorChange(e.target.value)} /></Row>
        {ui.onLiveWallpaperChange && (
          <Row label={t("settings.liveWallpaper")} help={t("settings.liveWallpaperHint")} stack>
            <Select testId="live-wallpaper-select" aria-label={t("settings.liveWallpaper")} value={ui.liveWallpaperId ?? ""} onChange={(e) => ui.onLiveWallpaperChange?.(e.target.value)}>
              <option value="">{t("settings.liveWallpaperOff")}</option>
              {ui.liveWallpaperApps?.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
            </Select>
          </Row>
        )}
      </Section>

      {/* The desktop's own (TASK-3677); see UISettings. */}
      {saver && (
        <Section id="set-screensaver" title={t("settings.screensaver")}>
          <Row label={t("settings.screensaverApp")} help={t(saver.apps.length === 0 ? "settings.screensaverNoApps" : "settings.screensaverHint")} stack>
            <Select id="screensaver-app" testId="screensaver-app" aria-label={t("settings.screensaverApp")} value={saver.appId ?? ""} onChange={(e) => saver.onAppChange(e.target.value || null)}>
              <option value="">{t("settings.screensaverOff")}</option>
              {saver.apps.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
            </Select>
          </Row>
          {(saver.appId !== null || saver.apps.length > 0) && (
            <Row label={t("settings.screensaverIdle")} stack>
              <Slider id="screensaver-minutes" testId="screensaver-minutes" aria-label={t("settings.screensaverIdle")} min={SCREENSAVER_MIN_MINUTES} max={SCREENSAVER_MAX_MINUTES} step={1} value={saver.minutes} disabled={saver.appId === null} onChange={(e) => saver.onMinutesChange(parseInt(e.target.value, 10))} />
              <span className="k-row-value" style={{ flex: "none" }}>{t("settings.screensaverMinutes", { n: saver.minutes })}</span>
            </Row>
          )}
        </Section>
      )}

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
