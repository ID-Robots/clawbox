'use client'

import React from 'react'
import { createPortal } from 'react-dom'

import { mediaFileName } from '@/lib/chat-media'
import { useModalDialog } from '@/hooks/useModalDialog'

type Translate = (key: string, params?: Record<string, string | number>) => string

// Over the picture and its scrim, so the same on either chat appearance.
const CONTROL: React.CSSProperties = {
  width: 40, height: 40, borderRadius: 11, border: 'none', cursor: 'pointer',
  background: 'rgba(5,8,14,0.72)', color: '#fff',
  display: 'flex', alignItems: 'center', justifyContent: 'center', textDecoration: 'none',
}

/** A picture waiting in the message box: small, and one press shows it whole. It never sends. */
export function ChatAttachedPicture({ src, alt, name, onOpen }: {
  src: string
  alt: string
  /** The file's own name: a `blob:` URL has none to download it under. */
  name: string
  onOpen: (preview: { src: string; alt: string; name: string }) => void
}) {
  return (
    <button type="button" className="chat-chip-shot" title={alt} onClick={() => onOpen({ src, alt, name })}>
      {/* Raw <img>: a `blob:` URL for bytes the browser already holds, which next/image cannot fetch. */}
      <img src={src} alt={alt} />
    </button>
  )
}

/**
 * A chat's full-size picture, for both chat surfaces.
 *
 * Portalled to <body>: the popup's root carries a `transform`, which makes it
 * the containing block for fixed-position descendants — an overlay rendered
 * inside it would be clipped to the popup instead of covering the screen.
 *
 * No backdrop blur. A blur under a full-viewport scrim is a re-blur of the WHOLE
 * screen on every frame anything behind it moves, and the crab behind it always
 * moves; the flat 0.9 keeps the desktop just as far back.
 */
export function ChatImagePreview({ preview, onClose, t }: {
  preview: { src: string; alt: string; name?: string } | null
  onClose: () => void
  t: Translate
}) {
  const panelRef = useModalDialog<HTMLDivElement>({ open: preview !== null, onClose })
  if (!preview) return null
  return createPortal(
    // Backdrop: dismissal only. The dialog role belongs on the panel — on the
    // backdrop its name would swallow every bit of text behind the scrim.
    <div
      data-testid="chat-image-preview-scrim"
      className="main-screen-scrim chat-surface"
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 10020, background: 'rgba(0,0,0,0.9)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24,
      }}
    >
      {/* Clicking the picture or its controls must not dismiss, or the image is
          impossible to inspect without losing it. */}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("chat.imagePreview")}
        onClick={(e) => e.stopPropagation()}
        style={{ position: 'relative', display: 'flex', maxWidth: '100%', maxHeight: '100%' }}
      >
        <img src={preview.src} alt={preview.alt} style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', borderRadius: 14 }} />
        <div style={{ position: 'absolute', top: 14, right: 14, display: 'flex', gap: 8 }}>
          <a href={preview.src} download={preview.name ?? mediaFileName(preview.src)} title={t("chat.downloadImage")} aria-label={t("chat.downloadImage")} style={CONTROL}>
            <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 20 }}>download</span>
          </a>
          <button type="button" onClick={onClose} title={t("chat.closePreview")} aria-label={t("chat.closePreview")} style={CONTROL}>
            <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 20 }}>close</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
