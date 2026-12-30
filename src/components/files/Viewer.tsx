"use client";

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useMobileBack, usePhoneLayout } from "@/lib/mobile-back";
import { SESSION_SWITCH_EVENT } from "@/lib/session-switch";
import { useT } from "@/lib/i18n";
import { useUnsavedGuard } from "@/lib/unsaved-work";
import { languageForFile } from "@/lib/code-language";
import CodeEditor from "@/components/CodeEditor";
import { Button, Icon, Loading, State, Tag } from "@/components/kit";
import { annotateInClawdle, canAnnotate, downloadViaLink, filesUrl, looksBinary, refusalWords, resolveViewerKind, type FileEntry, type ViewerKind } from "./model";
import { Glyph } from "./Listing";

// Fills the Files window (over it, not a full-screen overlay) so
// it stays inside the window frame. Text/code is editable and saved back via the
// streaming PUT; images/pdf/audio/video preview inline; anything binary or too
// large to edit falls back to a download prompt.
export function Viewer({ relPath, entry, narrow, screenshotReady, onClose, onSaved }: {
  relPath: string;
  entry: FileEntry;
  narrow: boolean;
  screenshotReady: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useT();
  const initialKind = resolveViewerKind(entry.name, entry.size);
  const [kind, setKind] = useState<ViewerKind>(initialKind);
  const [content, setContent] = useState("");
  const [original, setOriginal] = useState("");
  const [loading, setLoading] = useState(initialKind === "text");
  /** It could not be opened: there is nothing to show. */
  const [error, setError] = useState<string | null>(null);
  /** Something about the open file did not work: it stays open, and what was typed with it. */
  const [refused, setRefused] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const questionRef = useRef<HTMLDivElement>(null);
  const [tries, setTries] = useState(0);

  // One save at a time: an older one that lands last would put its text back over the newer.
  const savingRef = useRef(false);
  /** What was on screen when Save was pressed again while one ran. Not what is typed after that: it may be discarded. */
  const nextRef = useRef<string | null>(null);
  /** What is typed now, for a save that was sent some time ago. */
  const contentRef = useRef(content);
  useEffect(() => { contentRef.current = content; }, [content]);

  const url = filesUrl(relPath);
  const dirty = kind === "text" && content !== original;
  useUnsavedGuard(rootRef, () => (dirty ? "text" : null));

  // Fetch text content; a binary sniff downgrades to the non-editable view.
  useEffect(() => {
    if (initialKind !== "text") return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .then((text) => {
        if (cancelled) return;
        if (looksBinary(text)) {
          setKind("binary");
        } else {
          setContent(text);
          setOriginal(text);
        }
      })
      .catch(() => { if (!cancelled) setError(t("files.loadError")); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, tries]);

  // Non-text kinds have no autofocusing textarea — focus the container so the
  // Escape-to-close shortcut works.
  useEffect(() => {
    if (initialKind !== "text") rootRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A save that still waits its turn goes with the editor: the file can be open again by then, or the browser be another person's.
  const leftRef = useRef(false);
  useEffect(() => {
    leftRef.current = false;
    const leave = () => { leftRef.current = true; };
    window.addEventListener(SESSION_SWITCH_EVENT, leave);
    return () => { leave(); window.removeEventListener(SESSION_SWITCH_EVENT, leave); };
  }, []);

  /** Answers whether the box took it. */
  const put = useCallback(async (content: string): Promise<boolean> => {
    setSaving(true);
    setRefused(null);
    const slash = relPath.lastIndexOf("/");
    const dir = slash === -1 ? "" : relPath.slice(0, slash);
    const fname = slash === -1 ? relPath : relPath.slice(slash + 1);
    try {
      const res = await fetch(
        `/setup-api/files?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(fname)}`,
        { method: "PUT", headers: { "Content-Type": "text/plain; charset=utf-8" }, body: content },
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: unknown; code?: unknown };
        setRefused(refusalWords(t, data) ?? (typeof data.error === "string" ? data.error : t("files.saveError")));
        return false;
      }
      setOriginal(content);
      // Asked while it was being saved: there is nothing left to lose, unless more was typed since.
      if (contentRef.current === content) setConfirmDiscard(false);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
      onSaved();
      return true;
    } catch {
      setRefused(t("files.saveError"));
      return false;
    } finally {
      setSaving(false);
    }
  }, [relPath, onSaved, t]);
  const save = useCallback(async () => {
    if (savingRef.current) { nextRef.current = contentRef.current; return; }
    savingRef.current = true;
    let sent: string;
    let took: boolean;
    let next: string | null = contentRef.current;
    do {
      sent = next;
      nextRef.current = null;
      took = await put(sent);
      next = nextRef.current;
    } while (!leftRef.current && next !== null && (next !== sent || !took));
    savingRef.current = false;
  }, [put]);

  const attemptClose = useCallback(() => {
    if (dirty) setConfirmDiscard(true);
    else onClose();
  }, [dirty, onClose]);
  // The question gives the keyboard back to the text it was asked over.
  const stay = useCallback(() => {
    setConfirmDiscard(false);
    rootRef.current?.querySelector("textarea")?.focus();
  }, []);

  // Phone Back closes the file the same way the X does; with the discard
  // prompt up, it dismisses the prompt first.
  const phoneLayout = usePhoneLayout();
  useMobileBack(phoneLayout, () => {
    if (confirmDiscard) stay();
    else attemptClose();
  });

  const handleKeyDown = (e: KeyboardEvent) => {
    // While the discard confirmation is up, keep keys scoped to it — Escape
    // dismisses it, Tab goes round its two buttons, and nothing else leaks
    // through to the editor underneath.
    if (confirmDiscard) {
      if (e.key === "Escape") {
        e.preventDefault();
        stay();
      } else if (e.key === "Tab") {
        e.preventDefault();
        const both = [...(questionRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
        both[(both.indexOf(document.activeElement as HTMLButtonElement) + 1) % both.length]?.focus();
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (dirty) void save();
    } else if (e.key === "Escape") {
      e.preventDefault();
      attemptClose();
    }
  };

  const download = () => downloadViaLink(url, entry.name);
  const cannot = (icon: string, text: string, again?: () => void) => (
    <div className="k-center fl-pad"><State icon={icon} title={text} action={<>{again && <Button icon="refresh" onClick={again}>{t("files.retry")}</Button>}<Button icon="download" onClick={download}>{t("files.downloadInstead")}</Button></>} /></div>
  );

  return (
    <div ref={rootRef} tabIndex={-1} className="fl-viewer" data-testid="files-viewer" onKeyDown={handleKeyDown}>
      <div className="fl-head">
        <Glyph entry={entry} />
        <strong className="fl-one" title={relPath}>{entry.name}</strong>
        <span className="fl-state" role="status">{kind === "text" && (dirty ? <Tag tone="warn">{t("files.notSaved")}</Tag> : saved ? <Tag tone="good">{t("files.saved")}</Tag> : null)}</span>
        {kind === "text" && !error && <Button kind="main" small only={narrow} icon="save" busy={saving} disabled={!dirty} onClick={() => void save()} title={t("files.save")} aria-label={t("files.save")}>{narrow ? null : t("files.save")}</Button>}
        {kind === "image" && canAnnotate(entry.name, entry.size, screenshotReady) && (
          <Button
            small only={narrow} icon="draw" title={t("screenshot.annotate")} aria-label={t("screenshot.annotate")} testId="files-annotate"
            onClick={() => { setRefused(null); void annotateInClawdle(relPath, entry.name).then((ok) => { if (!ok) setRefused(t("clawdle.editFailed")); }); }}
          >{narrow ? null : t("screenshot.annotate")}</Button>
        )}
        <Button kind="quiet" only icon="download" title={t("files.download")} aria-label={t("files.download")} onClick={download} />
        <Button kind="quiet" only icon="close" title={t("files.close")} aria-label={t("files.close")} onClick={attemptClose} />
      </div>
      {refused && <div className="fl-foot" data-tone="bad" role="alert"><Icon name="error" /><span>{refused}</span><Button kind="quiet" small only icon="close" aria-label={t("files.dismiss")} onClick={() => setRefused(null)} /></div>}

      <div className="fl-body">
        {loading ? <div className="fl-pad"><Loading label={t("files.loading")} rows={5} /></div>
          : error ? cannot("error", error, () => setTries((n) => n + 1))
          : kind === "text" ? (
            <CodeEditor value={content} onChange={setContent} language={languageForFile(entry.name)} onSave={() => { if (dirty) void save(); }} autoFocus ariaLabel={entry.name} testId="files-editor" />
          )
          : kind === "image" ? (
            // eslint-disable-next-line @next/next/no-img-element
            <div className="fl-stage"><img src={url} alt={entry.name} /></div>
          )
          : kind === "pdf" ? <iframe src={url} title={entry.name} className="fl-page" />
          : kind === "video" ? (
            <div className="fl-stage"><video src={url} controls /></div>
          )
          : kind === "audio" ? (
            <div className="fl-stage" data-sound=""><Glyph entry={entry} /><span className="fl-one">{entry.name}</span><audio src={url} controls /></div>
          )
          : kind === "toobig" ? cannot("visibility_off", t("files.fileTooLarge"))
          : cannot("draft", t("files.binaryFile"))}
      </div>

      {/* Asked inside the window it is about, not over the whole desktop. */}
      {confirmDiscard && (
        <div className="fl-ask">
          <div className="k-dialog" ref={questionRef} role="alertdialog" aria-modal="true" aria-labelledby="files-discard-title">
            <h3 id="files-discard-title" className="k-say">{t("files.unsavedChanges")}</h3>
            <p>{t("files.unsavedAbout", { name: entry.name })}</p>
            <div className="k-dialog-foot">
              <Button autoFocus onClick={stay}>{t("cancel")}</Button>
              <Button kind="danger" onClick={onClose}>{t("files.discard")}</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
