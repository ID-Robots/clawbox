"use client";

/**
 * The Terminal's settings, as a sheet over the right of the Terminal window
 * (the gear in its title bar, or "Terminal settings…" in the right-click
 * menu). Everything applies to every open terminal the moment it changes and
 * is saved to the owner's preferences (src/lib/terminal-settings.ts); the
 * shell and the starting folder apply to tabs opened afterwards, because a
 * running shell cannot be swapped under what it is doing.
 *
 * Drawn with the desktop's own controls (components/kit) in the desktop's
 * theme; the terminal's own look is what is chosen in it.
 */

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { useTr } from "@/lib/i18n-floor";
import { Button, Field, Fold, Icon, Row, Section, Segments, Select, Slider, Switch } from "./kit";
import "./terminal-settings.css";
import {
  DEFAULT_TERMINAL_SETTINGS,
  TERMINAL_FONTS,
  TERMINAL_FONT_IDS,
  TERMINAL_FONT_SIZE,
  TERMINAL_LINE_HEIGHT,
  TERMINAL_SCROLLBACK_CHOICES,
  terminalThemeFor,
  TERMINAL_THEME_IDS,
  resetTerminalSettings,
  updateTerminalSettings,
  useTerminalSettings,
  type TerminalCursorStyle,
  type TerminalSettings,
} from "@/lib/terminal-settings";
import { isMacPlatform, shortcutFallbackLabel, shortcutLabel } from "@/lib/terminal-keys";

interface ShellsAnswer { shells: string[]; defaultShell: string }

export default function TerminalSettingsSheet({ onClose }: { onClose: () => void }) {
  const { locale } = useT();
  const tr = useTr();
  const { settings, saveFailed } = useTerminalSettings();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const [mac] = useState(() => isMacPlatform());
  const [shells, setShells] = useState<ShellsAnswer | null>(null);
  // The folder as typed; null until it is, so the saved one shows (and stays).
  const [cwdDraft, setCwdDraft] = useState<string | null>(null);
  const set = useCallback((patch: Partial<TerminalSettings>) => updateTerminalSettings(patch), []);

  // The keyboard comes into the sheet when it opens.
  useEffect(() => { panelRef.current?.querySelector<HTMLElement>("button")?.focus(); }, []);

  // The shells this box has, for the default-shell list.
  useEffect(() => {
    let cancelled = false;
    fetch("/setup-api/terminal/shells")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: ShellsAnswer | null) => {
        if (cancelled || !data || !Array.isArray(data.shells)) return;
        setShells({ shells: data.shells.filter((s) => typeof s === "string"), defaultShell: typeof data.defaultShell === "string" ? data.defaultShell : "/bin/bash" });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const commitCwd = useCallback(() => {
    if (cwdDraft === null) return;
    if (cwdDraft.trim() !== settings.cwd) set({ cwd: cwdDraft.trim() });
    setCwdDraft(null);
  }, [cwdDraft, settings.cwd, set]);

  // A folder typed and not yet left is kept too: closing the sheet is leaving it.
  const leave = useCallback(() => {
    commitCwd();
    onClose();
  }, [commitCwd, onClose]);

  // Escape closes; Tab stays inside the sheet while it is open.
  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      leave();
      return;
    }
    if (e.key !== "Tab") return;
    const focusable = Array.from(panelRef.current?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ) ?? []);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }, [leave]);

  const number = (n: number) => n.toLocaleString(locale || undefined);
  const defaultShell = shells?.defaultShell ?? "/bin/bash";
  const shellOptions = shells?.shells ?? [];
  // A chosen shell the list does not carry (the list failed to load, or the
  // shell was uninstalled) is still shown, so the select never lies about it.
  const listedShells = settings.shell && !shellOptions.includes(settings.shell) ? [...shellOptions, settings.shell] : shellOptions;

  // A stored length the list does not offer (set through the agent's
  // preferences_set) is shown as itself rather than as a different choice.
  const scrollbackChoices: number[] = (TERMINAL_SCROLLBACK_CHOICES as readonly number[]).includes(settings.scrollback)
    ? [...TERMINAL_SCROLLBACK_CHOICES]
    : [...TERMINAL_SCROLLBACK_CHOICES, settings.scrollback].sort((a, b) => a - b);

  const cursorChoices: Array<{ id: TerminalCursorStyle; label: string; testId: string }> = [
    { id: "block", label: `█ ${tr("terminal.settings.cursorBlock", "Block")}`, testId: "terminal-cursor-block" },
    { id: "bar", label: `▏ ${tr("terminal.settings.cursorBar", "Bar")}`, testId: "terminal-cursor-bar" },
    { id: "underline", label: `▁ ${tr("terminal.settings.cursorUnderline", "Underline")}`, testId: "terminal-cursor-underline" },
  ];

  const shortcutRows: Array<{ label: string; keys: string[] }> = [
    { label: tr("terminal.newTab", "New tab"), keys: [shortcutLabel("newTab", mac), shortcutFallbackLabel("newTab")] },
    { label: tr("terminal.closeTab", "Close tab"), keys: [shortcutLabel("closeTab", mac), shortcutFallbackLabel("closeTab")] },
    { label: tr("terminal.nextTab", "Next tab"), keys: [shortcutLabel("nextTab", mac), shortcutFallbackLabel("nextTab")] },
    { label: tr("terminal.prevTab", "Previous tab"), keys: [shortcutLabel("prevTab", mac), shortcutFallbackLabel("prevTab")] },
    { label: tr("terminal.copy", "Copy"), keys: [shortcutLabel("copy", mac)] },
    { label: tr("terminal.paste", "Paste"), keys: [shortcutLabel("paste", mac)] },
    // Not the Screenshot app's capture keys: they stand aside while a terminal
    // has the focus (TASK-1491), so the shell gets every key typed into it.
  ];

  const isDefault = JSON.stringify({ ...settings, ...(settings.themePicked ? {} : { theme: DEFAULT_TERMINAL_SETTINGS.theme }) }) === JSON.stringify(DEFAULT_TERMINAL_SETTINGS);

  const words = {
    theme: tr("terminal.settings.theme", "Theme"), font: tr("terminal.settings.font", "Font"), size: tr("terminal.settings.fontSize", "Font size"), line: tr("terminal.settings.lineHeight", "Line height"),
    cursor: tr("terminal.settings.cursor", "Cursor"), blink: tr("terminal.settings.cursorBlink", "Blinking cursor"), scrollback: tr("terminal.settings.scrollback", "Scrollback"), copy: tr("terminal.settings.copyOnSelect", "Copy on select"),
    bell: tr("terminal.settings.bell", "Bell"), shell: tr("terminal.settings.shell", "Default shell"), cwd: tr("terminal.settings.cwd", "Starting folder"), close: tr("terminal.settings.close", "Close settings"),
    smaller: tr("terminal.settings.smaller", "Smaller"), larger: tr("terminal.settings.larger", "Larger"),
  };

  return (
    <div className="ts-over" data-testid="terminal-settings">
      {/* The terminal stays visible, dimmed, so a theme change is seen as it is made. */}
      <div className="ts-scrim" onMouseDown={leave} aria-hidden="true" />
      <div ref={panelRef} role="dialog" aria-modal="true" aria-labelledby={titleId} data-testid="terminal-settings-sheet" onKeyDown={onKeyDown} className="k-app ts-sheet"><div className="k ts">
        <div className="ts-top">
          <h2 id={titleId}>{tr("terminal.settings.title", "Terminal settings")}</h2>
          <Button kind="quiet" small only icon="close" onClick={leave} aria-label={words.close} title={words.close} testId="terminal-settings-close" />
        </div>

        <div className="ts-all">
          <Section title={words.theme}>
            <div className="ts-themes" role="radiogroup" aria-label={words.theme}>
              {TERMINAL_THEME_IDS.map((id) => {
                const def = terminalThemeFor(id);
                const c = def.colors;
                return (
                  <button key={id} type="button" role="radio" aria-checked={settings.theme === id} data-testid={`terminal-theme-${id}`} onClick={() => set({ theme: id })} className="ts-theme">
                    <span className="ts-shell" data-no-measure="" aria-hidden="true" style={{ background: c.background, color: c.foreground }}>
                      <span style={{ color: c.green }}>~</span> <span style={{ color: c.blue }}>ls</span> -l<br />
                      <span style={{ color: c.blue }}>src</span> <span style={{ color: c.green }}>run.sh</span> <span style={{ color: c.red }}>x</span>
                      <span className="ts-swatches">
                        {[c.red, c.green, c.yellow, c.blue, c.magenta, c.cyan, c.cursor].map((swatch, i) => <i key={i} style={{ background: swatch }} />)}
                      </span>
                    </span>
                    <span className="ts-name">{def.labelKey ? tr(def.labelKey, def.name) : def.name}</span>
                  </button>
                );
              })}
            </div>
          </Section>

          <Section title={tr("terminal.settings.appearance", "Appearance")}>
            <div role="radiogroup" aria-label={words.font}>
              {TERMINAL_FONT_IDS.map((id) => {
                const def = TERMINAL_FONTS[id];
                return (
                  <button key={id} type="button" role="radio" aria-checked={settings.font === id} data-testid={`terminal-font-${id}`} onClick={() => set({ font: id })} className="ts-font">
                    <span style={{ fontFamily: def.family }}>{def.labelKey ? tr(def.labelKey, def.name) : def.name}</span>
                    <span className="ts-sample" style={{ fontFamily: def.family }} aria-hidden="true">{"{ 0O 1lI }"}</span>
                    <Icon name={settings.font === id ? "check" : ""} />
                  </button>
                );
              })}
            </div>
            <Row label={words.size} value={`${settings.fontSize} px`} stack>
              <div className="ts-size">
                <Button small only icon="remove" aria-label={words.smaller} title={words.smaller} disabled={settings.fontSize <= TERMINAL_FONT_SIZE.min} onClick={() => set({ fontSize: settings.fontSize - 1 })} />
                <Slider min={TERMINAL_FONT_SIZE.min} max={TERMINAL_FONT_SIZE.max} step={1} value={settings.fontSize} onChange={(e) => set({ fontSize: Number(e.target.value) })} aria-label={words.size} testId="terminal-font-size" />
                <Button small only icon="add" aria-label={words.larger} title={words.larger} disabled={settings.fontSize >= TERMINAL_FONT_SIZE.max} onClick={() => set({ fontSize: settings.fontSize + 1 })} />
              </div>
            </Row>
            <Row label={words.line} value={settings.lineHeight.toFixed(2)} stack>
              <Slider min={TERMINAL_LINE_HEIGHT.min} max={TERMINAL_LINE_HEIGHT.max} step={TERMINAL_LINE_HEIGHT.step} value={settings.lineHeight} onChange={(e) => set({ lineHeight: Number(e.target.value) })} aria-label={words.line} testId="terminal-line-height" />
            </Row>
            <Row label={words.cursor} stack>
              <Segments<TerminalCursorStyle> label={words.cursor} options={cursorChoices} value={settings.cursorStyle} onPick={(id) => set({ cursorStyle: id })} />
            </Row>
            <Row label={words.blink}><Switch on={settings.cursorBlink} label={words.blink} onChange={(on) => set({ cursorBlink: on })} testId="terminal-cursor-blink" /></Row>
          </Section>

          <Section title={tr("terminal.settings.behaviour", "Behaviour")}>
            <Row label={words.scrollback} wrap>
              <Select aria-label={words.scrollback} value={String(settings.scrollback)} onChange={(e) => set({ scrollback: Number(e.target.value) })} testId="terminal-scrollback">
                {scrollbackChoices.map((n) => <option key={n} value={n}>{tr("terminal.settings.scrollbackLines", "{n} lines", { n: number(n) })}</option>)}
              </Select>
            </Row>
            <Row label={words.copy} help={tr("terminal.settings.copyOnSelectHint", "Selected text goes straight to the clipboard")}>
              <Switch on={settings.copyOnSelect} label={words.copy} onChange={(on) => set({ copyOnSelect: on })} testId="terminal-copy-on-select" />
            </Row>
            <Row label={words.bell} wrap>
              <Segments<TerminalSettings["bell"]>
                label={words.bell} value={settings.bell} onPick={(id) => set({ bell: id })}
                options={[{ id: "off", label: tr("terminal.settings.bellOff", "Off"), testId: "terminal-bell-off" }, { id: "visual", label: tr("terminal.settings.bellVisual", "Visual"), testId: "terminal-bell-visual" }]}
              />
            </Row>
          </Section>

          <Section title={tr("terminal.settings.shellSection", "Shell")} about={tr("terminal.settings.newTabsOnly", "Applies to tabs opened from now on")}>
            <Row label={words.shell} stack>
              <Select aria-label={words.shell} value={settings.shell} onChange={(e) => set({ shell: e.target.value })} testId="terminal-shell">
                <option value="">{tr("terminal.settings.shellDefault", "Box default ({shell})", { shell: defaultShell })}</option>
                {listedShells.filter((s) => s !== defaultShell).map((s) => <option key={s} value={s}>{s}</option>)}
              </Select>
            </Row>
            <Row label={words.cwd} stack>
              <Field
                label={words.cwd} quiet type="text" value={cwdDraft ?? settings.cwd} placeholder={tr("terminal.settings.cwdPlaceholder", "~ (home folder)")} spellCheck={false} autoCapitalize="off" autoCorrect="off" testId="terminal-cwd"
                onChange={(e) => setCwdDraft(e.target.value)} onBlur={commitCwd} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commitCwd(); } }}
              />
            </Row>
          </Section>

          <Fold title={tr("terminal.settings.shortcuts", "Keyboard shortcuts")} icon="keyboard" buttonTestId="terminal-settings-shortcuts">
            {shortcutRows.map((row) => <Row key={row.label} label={row.label}><span className="ts-keys">{row.keys.map((keys) => <kbd key={keys}>{keys}</kbd>)}</span></Row>)}
            <p className="k-help k-pad">{tr("terminal.settings.shortcutsNote", "In a browser tab the browser keeps Ctrl+Shift+T, Ctrl+Shift+W and Ctrl+Tab for itself; the Alt+Shift keys work everywhere.")}</p>
          </Fold>
        </div>

        <div className="ts-foot">
          {saveFailed
            ? <span role="status">{tr("terminal.settings.saveFailed", "Not saved to this box — the change lasts until the page reloads")}</span>
            : <span>{tr("terminal.settings.savedPerUser", "Saved to your ClawBox preferences")}</span>}
          <Button small disabled={isDefault} onClick={() => { resetTerminalSettings(); setCwdDraft(null); }} testId="terminal-settings-reset">{tr("terminal.settings.reset", "Reset to defaults")}</Button>
        </div>
      </div></div>
    </div>
  );
}
