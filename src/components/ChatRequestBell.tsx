'use client'

import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useT } from '@/lib/i18n'
import { boxNowMs } from '@/lib/box-clock'
import { CHAT_MOBILE_BACK, useMobileBack, usePhoneLayout } from '@/lib/mobile-back'
import { formatTimeLeft, isTimeSensitive, requestText, useRequestSound, type ChatRequest, type OwnRequest } from '@/lib/chat-requests'

/**
 * The bell in the chat header (TASK-3972): how many requests wait on the person
 * in any of their chats, and the list of them. Shared by both chat surfaces.
 * Nothing is answered here — a row opens its chat at the card, which is where
 * the answer belongs.
 */

const LIST_WIDTH = 340
const MARGIN = 8

/** The id each card carries, by what kind of request it draws. */
const CARD_ID = { question: 'data-question-id', approval: 'data-approval-id', clarify: 'data-request-id' } as const

/** What stays free above a card brought into view, in CSS pixels. */
const CARD_MARGIN = 12

/**
 * Bring a request's card into view, on whichever chat surface draws it, and
 * hand it the focus. The conversation may still be loading: waits for `opened`,
 * then a few seconds, and gives up as soon as the reader does something else or
 * the returned function is called.
 */
function scrollToRequest(request: Pick<ChatRequest, 'id' | 'kind'>, opened?: Promise<unknown>): () => void {
  const attribute = CARD_ID[request.kind]
  const reader = new AbortController()
  for (const hand of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    window.addEventListener(hand, () => reader.abort(), { capture: true, passive: true, signal: reader.signal })
  }
  let tries = 100
  // A chat that opens goes to its newest line and puts the focus in its composer,
  // either of which may be after the card is there: the card keeps both for two
  // seconds, or until the reader does something.
  let looks = 20
  const look = () => {
    if (reader.signal.aborted) return
    const card = [...document.querySelectorAll<HTMLElement>(`.chat-transcript [${attribute}]`)].find(el => el.getAttribute(attribute) === request.id)
    if (!card) {
      tries -= 1
      if (tries > 0) window.setTimeout(look, 100)
      else reader.abort()
      return
    }
    if (card.tabIndex < 0) card.tabIndex = -1
    if (!card.contains(document.activeElement)) card.focus({ preventScroll: true })
    const view = card.closest('.chat-transcript')
    if (view) view.scrollTop += card.getBoundingClientRect().top - view.getBoundingClientRect().top - CARD_MARGIN
    looks -= 1
    if (looks > 0) window.setTimeout(look, 100)
    else reader.abort()
  }
  if (opened) void opened.then(look, () => reader.abort())
  else look()
  return () => reader.abort()
}

/** `scrollToRequest` for one chat surface: a look still under way ends with the surface. */
export function useScrollToRequest(): (...args: Parameters<typeof scrollToRequest>) => void {
  const stopRef = useRef<(() => void) | null>(null)
  useEffect(() => () => stopRef.current?.(), [])
  return useCallback((...args) => {
    stopRef.current?.()
    stopRef.current = scrollToRequest(...args)
  }, [])
}

interface ChatRequestBellProps {
  requests: readonly OwnRequest[]
  /** A chat's name, as the tab strip says it. */
  chatName: (chatKey: string) => string
  /** Open the request's chat at its card. */
  onOpen: (request: OwnRequest) => void
  size?: number
  /** Keeps a press on the bell from dragging the chat's header. */
  onPointerDown?: (event: React.PointerEvent<HTMLElement>) => void
}

export function ChatRequestBell({ requests, chatName, onOpen, size = 28, onPointerDown }: ChatRequestBellProps) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const [place, setPlace] = useState<React.CSSProperties | null>(null)
  const [now, setNow] = useState(() => boxNowMs())
  const [soundOn, setSoundOn] = useRequestSound()
  const bellRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const count = requests.length
  const label = count > 0 ? t('chat.requests.count', { count }) : t('chat.requests.none')

  const close = useCallback((refocus = false) => {
    setOpen(false)
    setPlace(null)
    if (refocus) bellRef.current?.focus()
  }, [])

  // On a phone, Back closes the list and not the chat behind it.
  const phoneLayout = usePhoneLayout()
  useMobileBack(open && phoneLayout, () => close(true), 1, CHAT_MOBILE_BACK)

  // The time left runs only while the list is there to be read.
  useEffect(() => {
    if (!open) return
    const tick = window.setInterval(() => setNow(boxNowMs()), 1000)
    return () => window.clearInterval(tick)
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const measure = () => {
      const bell = bellRef.current?.getBoundingClientRect()
      if (!bell) return
      const width = Math.min(LIST_WIDTH, window.innerWidth - 2 * MARGIN)
      const left = Math.max(MARGIN, Math.min(bell.right - width, window.innerWidth - width - MARGIN))
      const below = window.innerHeight - bell.bottom - 6 - MARGIN
      const above = bell.top - 6 - MARGIN
      // Below the bell; over it only where the chat stands at the screen's bottom edge.
      setPlace(below >= 200 || below >= above
        ? { left, width, top: bell.bottom + 6, maxHeight: Math.min(420, below) }
        : { left, width, bottom: window.innerHeight - bell.top + 6, maxHeight: Math.min(420, above) })
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
    // Again on every tick: the bell moves while the chat is still sliding in.
  }, [open, now])

  // Into the list as it opens: its first row, or the sound switch when it is empty.
  const placed = place !== null
  useEffect(() => {
    if (open && placed) listRef.current?.querySelector<HTMLElement>('button')?.focus()
  }, [open, placed])
  // A row that goes while it has the focus hands it on, instead of dropping it out of the list.
  useEffect(() => {
    if (open && document.activeElement === document.body) listRef.current?.querySelector<HTMLElement>('button')?.focus()
  }, [open, requests])

  useEffect(() => {
    if (!open) return
    const inside = (target: EventTarget | null) => target instanceof Node && Boolean(listRef.current?.contains(target) || bellRef.current?.contains(target))
    const onPress = (event: PointerEvent) => { if (!inside(event.target)) close() }
    // Ahead of the chat's own Escape, which would close the chat with it.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close(true)
    }
    window.addEventListener('pointerdown', onPress, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onPress, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open, close])

  const moveFocus = (event: React.KeyboardEvent) => {
    const all = [...(listRef.current?.querySelectorAll<HTMLElement>('button') ?? [])]
    const at = all.indexOf(document.activeElement as HTMLElement)
    // Tab past either end leaves the list, back to the bell it hangs from.
    if (event.key === 'Tab' && at === (event.shiftKey ? 0 : all.length - 1)) {
      event.preventDefault()
      close(true)
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    if (at < 0) return
    event.preventDefault()
    all[(at + (event.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length].focus()
  }

  // The list is drawn on <body> but stays the header's child to React: its
  // presses must not drag the chat, fold the strip or maximize the window.
  const stop = (event: React.SyntheticEvent) => event.stopPropagation()

  return (
    <>
      <button
        ref={bellRef}
        type="button"
        className="chat-icon-button chat-request-bell"
        style={{ width: size, height: size }}
        data-testid="chat-request-bell"
        data-count={count}
        title={label}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onPointerDown={onPointerDown}
        onClick={() => { if (open) close(); else { setNow(boxNowMs()); setOpen(true) } }}
      >
        <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: size > 40 ? 22 : 17 }}>notifications</span>
        {count > 0 && (
          <span aria-hidden="true" className="chat-request-count" data-urgent={requests.some(isTimeSensitive) || undefined}>
            {count > 99 ? '99+' : count}
          </span>
        )}
      </button>
      {/* Said once when it changes, wherever the focus is. */}
      <span className="sr-only" aria-live="polite">{count > 0 ? label : ''}</span>
      {open && place && createPortal(
        <div
          ref={listRef}
          id={listId}
          role="dialog"
          aria-label={t('chat.requests.title')}
          data-testid="chat-request-list"
          className="chat-surface chat-requests"
          style={place}
          onPointerDown={stop}
          onPointerUp={stop}
          onDoubleClick={stop}
          onKeyDown={moveFocus}
        >
          <div className="chat-requests-title" aria-hidden="true">{t('chat.requests.title')}</div>
          {count === 0 ? <p className="chat-requests-none">{t('chat.requests.none')}</p> : (
            <ul>
              {requests.map(request => {
                const { picture, text } = requestText(request.text)
                const urgent = isTimeSensitive(request)
                return (
                  <li key={request.id}>
                    <button
                      type="button"
                      className="chat-request-row"
                      data-testid="chat-request-row"
                      data-urgent={urgent || undefined}
                      onClick={() => { close(); onOpen(request) }}
                    >
                      <span className="chat-request-text">{picture ? [t('chat.requests.picture'), text].filter(Boolean).join(' · ') : text}</span>
                      <span className="chat-request-meta">
                        {urgent && <span className="chat-request-urgent">{t('chat.requests.urgent')}</span>}
                        <span className="chat-request-chat">{chatName(request.chatKey)}</span>
                        {Number.isFinite(request.expiresAtMs) && (
                          <span className="chat-request-time">{t('chat.requests.timeLeft', { time: formatTimeLeft(request.expiresAtMs - now) })}</span>
                        )}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          <button
            type="button"
            role="switch"
            aria-checked={soundOn}
            className="chat-requests-sound"
            data-testid="chat-request-sound"
            onClick={() => setSoundOn(!soundOn)}
          >
            <span className="material-symbols-rounded" aria-hidden="true">{soundOn ? 'volume_up' : 'volume_off'}</span>
            <span>{t('chat.requests.sound')}</span>
            <span aria-hidden="true" className="chat-requests-switch" data-on={soundOn || undefined} />
          </button>
        </div>,
        document.body,
      )}
    </>
  )
}
