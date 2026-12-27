'use client'

import React from 'react'

import type { ChatNoticeActions as NoticeActions } from '@/lib/chat-history-cache'
import { modelAvailabilityText, signInToClawaiAgain } from '@/lib/model-fallback-chat'

// ── The buttons under a chat system row ──
//
// A notice says something about the owner's account the box cannot fix on its
// own — a provider with no API quota right now (src/lib/model-fallback-chat.ts)
// — and these are the things the owner can do about it without leaving the
// conversation: open Settings → Providers, or move the chat to another provider
// the box already has set up. A failed turn whose ClawBox AI sign-in is gone,
// refused or not covered by the plan carries the one that fixes it: sign in to
// ClawBox AI again. Shared by both chat surfaces, so the mascot chat and the
// full-page chat offer the same buttons in the same words.

type Translate = (key: string, params?: Record<string, string | number>) => string

export interface ChatNoticeActionsProps {
  actions: NoticeActions | undefined
  t: Translate
  onOpenProviders?: () => void
  onSwitchTo?: (target: NonNullable<NoticeActions['switchTo']>) => void
  /** Settings → AI with the ClawBox AI sign-in started. Defaults to `signInToClawaiAgain`. */
  onSignInClawai?: () => void
}

export default function ChatNoticeActions({ actions, t, onOpenProviders, onSwitchTo, onSignInClawai = signInToClawaiAgain }: ChatNoticeActionsProps) {
  const switchTo = actions?.switchTo
  const showSwitch = !!switchTo && !!onSwitchTo
  const showProviders = !!actions?.openProviders && !!onOpenProviders
  const showSignIn = !!actions?.signInClawai
  if (!showSwitch && !showProviders && !showSignIn) return null
  return (
    <div className="chat-notice-actions">
      {showSignIn && (
        <button type="button" data-testid="chat-notice-clawai-sign-in" className="chat-button" onClick={() => onSignInClawai()}>
          {modelAvailabilityText(t, 'chat.modelUnavailableClawaiSignIn')}
        </button>
      )}
      {showSwitch && switchTo && (
        <button type="button" data-testid="chat-notice-switch" className="chat-button" onClick={() => onSwitchTo?.(switchTo)}>
          {modelAvailabilityText(t, 'chat.modelUnavailableSwitchTo', { provider: switchTo.label })}
        </button>
      )}
      {showProviders && (
        <button type="button" data-testid="chat-notice-providers" className="chat-button" onClick={() => onOpenProviders?.()}>
          {modelAvailabilityText(t, 'chat.modelUnavailableOpenProviders')}
        </button>
      )}
    </div>
  )
}
