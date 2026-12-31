'use client'

import { useClawaiUsageSnapshot } from "@/hooks/useClawaiUsageSnapshot"
import type { ChatFailureWords } from "@/lib/chat-error-text"
import React, { Fragment, useState, useEffect, useRef, useCallback, useMemo, memo } from 'react'
import Link from 'next/link'
import { buildDeviceConnectParams } from '@/lib/gateway-device-identity'
import * as kv from '@/lib/client-kv'
import { useSettledSessionUser } from '@/lib/use-session-user'
import { CallButton, mayCallFrom, useChatCall } from '@/components/ChatCall'
import { chatFailureNote, describeChatFailure, describeFallbackReply, EMPTY_RUN_TEXT, TRIAL_CLAWAI_NOT_READY_TEXT } from '@/lib/chat-error-text'
import { TrialClawaiNotReadyError, waitForTrialClawai } from '@/lib/trial-client'
import {
  SESSION_EXPIRED_CHAT_MESSAGE,
  SESSION_EXPIRED_EVENT,
  confirmSessionStillValid,
  isSessionExpiredClose,
  isSessionExpiredResponse,
} from '@/lib/session-expiry'
import { RunFailureLedger } from '@/lib/chat-run-failure'
import { readChatFirstEnvironment, shouldAutoFocusChatInput } from '@/lib/mobile-chat-first'
import { noteBoxClock } from '@/lib/box-clock'
import { describeChatSwap, reportAnthropicChatFailure, TurnLedger } from '@/lib/anthropic-chat-swap'
import { modelAvailabilityText, modelFallbackNotice, ModelFallbackWatch, openProvidersSettings, reportModelFallback, switchChatToProvider, type ModelFallbackSignal } from '@/lib/model-fallback-chat'
import { useClawboxLogin } from '@/lib/use-clawbox-login'
import { PORTAL_LOGIN_URL } from '@/lib/max-subscription'
import {
  type ChatMessage,
  uuid,
} from '@/lib/chat-history-cache'
import { useStickToBottom } from '@/lib/use-stick-to-bottom'
import { samePlainData } from '@/lib/same-plain-data'

import { PROGRESS_CARD_CHANGED_EVENT, useGatewayProgressCard } from '@/lib/chat-progress-card'
import { ChatConnectionLine } from '@/components/ChatConnectionLine'
import { ChatProgressCard } from '@/components/ChatProgressCard'
// One message row, one preview and one set of states for both chats.
import { ChatMessageRow, NO_AUDIO_NOTES, StreamingReplyBubble } from '@/components/ChatMessageRow'
import { ChatAttachedPicture, ChatImagePreview } from '@/components/ChatImagePreview'
import { useKeptMessage } from '@/lib/use-kept-message'
import { ChatConnectingState, ChatEmptyState, ChatReadingState, ChatRestoreRunsChip, ChatSpinner, ChatStatusLine } from '@/components/ChatStates'
import { OwnTurnClock } from '@/components/ChatStatusClocks'
import { stopSpokenReply } from '@/lib/spoken-reply-playback'
import { extractImageFilesFromClipboard } from '@/lib/clipboard'
import { useT } from '@/lib/i18n'
import { useChatToolCalls, ToolCallPills, toolCallRecord } from '@/lib/chat-tool-events'
import { isCodingAgentTool, isCodingStartTool } from '@/lib/use-coding-agent-activity'
import { isClawdleTool } from '@/lib/clawdle/use-clawdle-chat-cards'
import { cardsForChat, CodingChatCards, NewAppCardSlot, NewAppToggleButton, useCodingChatCards, useNewAppCard } from '@/components/CodingChatCards'
import { CHAT_ATTACH_EVENT, CHAT_MESSAGE_EVENT, onProvidersChanged, onStandaloneAppPage, takeAskedInChat, type ChatAttachDetail, type ChatMessageDetail } from '@/lib/ui-events'
import { LocalAiLeanNote, chatOnLocalAi } from '@/components/LocalAiChatBanner'
import { HERMES_LOCAL_REASONING_PROVIDER } from '@/lib/hermes-reasoning'
import { useChatFullscreen, useChatTextScale, usePhoneViewport } from '@/lib/use-chat-phone-layout'
import { ChatFullscreenButton, ChatHeaderStrip, ChatTextSizeBar, ChatTextSizeButton } from '@/components/ChatPhoneChrome'
import { prettifyAssistantText, isSentinel, isInterSessionEnvelope } from '@/lib/chat-sentinels'
// The card and the viewer come from the mascot chat's own modules: this surface
// rendered `EMAIL:<uid>` as text because only one of the two chats had learned
// to lift the directive out, and sharing the pieces is what stops them drifting
// apart again.
import { splitEmailRefs, streamingEmailRefsText, dropUnfinishedDirective, parseEmailUid, CONTROL_UI_EMAIL_PARAM } from '@/lib/chat-email-refs'
import { EmailCard, EmailFullView } from '@/lib/chat-email'
import { draftWithSuggestion, endSuggestions } from '@/lib/chat-suggestions'
import { splitDraftRefs, streamingDraftRefsText } from '@/lib/chat-email-draft-refs'
// Same reason, one convention over: a generated picture and a spoken reply are
// named by a `MEDIA:` line inside the reply text rather than delivered as
// attachments (see lib/chat-media.ts), and only the mascot chat had learned to
// lift them — so this surface printed an absolute path under ~/.openclaw/media
// into the customer's transcript. TASK-698.
import {
  splitMediaDirectives,
  splitAssistantMedia,
  boundedAudio,
  ownAudio,
  boundedFiles,
  isAudioMedia,
  isImageMedia,
  mediaUrl,
} from '@/lib/chat-media'
// A file the agent sends reaches the live `final` stripped and the stored
// transcript intact, so this surface learns of the append from the gateway's
// `session.message` push and re-reads — the mascot chat's own handling, from the
// module both chats share (TASK-1372).
import {
  beginHistoryRead,
  cancelTranscriptReconcile,
  claimHistoryRead,
  isAckOnlyReply,
  isEmptyReply,
  mergeRestoredTranscript,
  pushedSpokenReply,
  readLiveReply,
  scheduleTranscriptReconcile,
  sessionMessagePush,
  withAssistantReply,
  withEmptyRunNote,
  withMissedTurnEnd,
  withPushedSpokenReply,
  type HistoryReadOrder,
  type ReconcileTimer,
} from '@/lib/chat-transcript-reconcile'
import { APPROVAL_SESSION_EVENT, readApproval, subscribeSessionMessages } from '@/lib/gateway-approvals'
import { AskUserPrompt } from '@/lib/chat-ask-user'
import { ChatNextReplies } from '@/components/ChatReplySuggestions'
import { useReplySuggestions, type FinishedTurn, type ReplySuggestion, type ReplySuggestionSource } from '@/lib/chat-reply-suggestions'
import { useDraftWaiting } from '@/lib/chat-email-draft'
import { ChatRequestBell, useScrollToRequest } from '@/components/ChatRequestBell'
import { answerHeldClarify, dropHeldClarifies, holdClarify, leaveChatHandoff, useChatApprovals, useChatRequests, type OwnRequest } from '@/lib/chat-requests'
import { ClarifyPrompt, expireClarifyCard, upsertClarifyCard, type ClarifyCardState } from '@/lib/chat-clarify'
import {
  loadPendingQuestions,
  markQuestionBusy,
  mergeQuestionCard,
  questionBelongsToSession,
  questionsAfterReplay,
  questionsAfterResolution,
  questionsAfterResolve,
  readQuestionCard,
  readQuestionResolution,
  withdrawQuestion,
  QUESTION_REQUESTED_EVENT,
  QUESTION_RESOLVED_EVENT,
  type QuestionCard,
} from '@/lib/gateway-questions'
// WHICH HARNESS ANSWERS, resolved the one way this product resolves it.
//
// This surface is `/app/clawbox` — the page behind "Open in new tab", and the
// one a phone lands on (src/lib/ui-events.ts). It used to fetch the gateway's
// ws-config and open an OpenClaw websocket whatever the box ran, so on the
// Hermes edition the composer sat disabled behind "Could not connect to
// gateway" for ever, while the mascot chat — which asks — worked on the same
// device seconds earlier. The fix is not a second Hermes path in here: it is the
// adapter ChatPopup already resolves, because a chat feature is written ONCE and
// both editions get it (see harness/transport.ts).
import { useHarnessAdapter } from '@/lib/harness/use-harness-adapter'
// `extractText` too, and from here rather than a private copy: this one strips
// the gateway's own `<final>`/`<thinking>` wrapper tags. The local copy did not,
// so a wrapped reply showed its tags live and lost them after a reload — the
// replayed path goes through this module's projection.
import { extractText, helloScopes, type GatewayLink } from '@/lib/harness/openclaw-gateway-adapter'
import { advanceChatStream, createChatStreamCursor } from '@/lib/chat-stream-message'
import { useSlashCommands } from '@/lib/use-slash-commands'
import SlashCommandMenu from '@/components/SlashCommandMenu'
import {
  HarnessError,
  type HarnessAdapter,
  type HarnessStatus,
  type TurnEvent,
  type TurnResult,
} from '@/lib/harness/transport'
import { chatKeyUser, defaultTranscriptKeyFor } from '@/lib/chat-scope'
// Staging, its refusals and its thumbnails, from the module both chats share.
// The adapter names an attachment by its absolute path on the box, so this
// surface stages through the same edition-neutral route the mascot chat uses
// instead of holding the bytes as base64 — which is also the shape the shared
// history projection reads back (`[Attached file: …]`), so a picture sent here
// survives a reload rather than vanishing from the replayed transcript.
import {
  attachmentAcceptAttribute,
  classifyStagingFailure,
  createPreviewUrl,
  partitionAttachments, refusalReason,
  revokePreviews,
  type ChatAttachment,
  type StagingFailure,
} from '@/lib/chat-attachments'
import { useChatFileDrop, useChatUploads } from '@/lib/use-chat-drop'
import { ChatDropOverlay, ChatUploadChips } from './ChatDropUploads'
import {
  canResendUnacknowledged,
  gatewayFrameError,
  isGatewayStartingRefusal,
  isInputCancelledRefusal,
  isRestartTwin,
  isSessionPreparationRefusal,
  retryWhileAgentStarting,
  SERVICE_RESTART_CLOSE_CODE,
  STARTING_MAX_RETRIES,
  STARTING_RETRY_DELAY_MS,
} from '@/lib/chat-gateway-starting'
// Bringing the conversation back, with an end — the rules the mascot chat runs
// too, so the two surfaces cannot drift on when a restore gives up (TASK-1158).
import {
  GATEWAY_REQUEST_TIMEOUT_MS,
  HISTORY_ATTEMPT_TIMEOUT_MS,
  HISTORY_RESTORE_DEADLINE_MS,
  HISTORY_RETRY_DELAYS_MS,
  RESTORE_HANDSHAKE_TIMEOUT_MS,
  TRANSCRIPT_REFRESH_MS,
  nextTranscriptRefreshMs,
  classifyRestoreFailure,
  isRestoreAborted,
  restoreWithRetry,
  type RestoreFailureKind,
} from '@/lib/chat-session-restore'
import { AUTH_BACKOFF_DELAY, CUT_OFF_REPLY, heldAfter, isRefusedSignInClose, MAX_RESENDS, reconnectDelayMs, RESTART_WAIT_MS, undeliveredText, watchForReturn, type CutOffRun } from '@/lib/chat-reconnect'
import { CHAT_TABS_ROUTE, MAIN_CHAT_ORIGIN, parseTabList, type ChatTabRecord } from '@/lib/chat-tabs'
import { useTr } from '@/lib/i18n-floor'


interface ChatAppProps {
  /**
   * The ClawBox user this chat belongs to when it is not the owner's: their
   * main transcript on a harness with no handshake (src/lib/chat-scope.ts).
   * The gateway's hello names theirs itself, through the user-chat relay.
   */
  chatUser?: string | null
  onThinkingChange?: (thinking: boolean) => void
  hideHeader?: boolean
  /**
   * Told whether the page around this chat should fold its own title bar away:
   * true while a phone shows the chat fullscreen (TASK-1157). A host that
   * listens gets its "back to the desktop" link drawn in this chat's header
   * instead, one tap behind the strip; one that does not keeps its bar.
   */
  onPhoneChromeHiddenChange?: (hidden: boolean) => void
  /** Where suggested replies come from (chat-reply-suggestions.ts). None: the chat offers none. */
  replySuggestions?: ReplySuggestionSource
}

// What the phone's fullscreen strip and its text size button open (TASK-1157).
const HEADER_REGION_ID = 'chatapp-header-region'
const TEXT_SIZE_BAR_ID = 'chatapp-text-size-bar'
const COMPOSER_OPTIONS_ID = 'chatapp-composer-options'
/** How often the page reads the box's chat list again, for the bell. */
const BOX_TABS_POLL_MS = 60_000

/** The coding cards' poll here: no desktop ring tells this page of a run, so it keeps the slow idle beat (TASK-3060). */
const CHAT_APP_CARD_OPTIONS = { idlePoll: true } as const
/** The assistant's call is answered in this chat, which is the page itself: there is nothing to open. */
const alreadyOpen = () => {}

function ChatApp({ chatUser = null, onThinkingChange, hideHeader = false, onPhoneChromeHiddenChange, replySuggestions }: ChatAppProps) {
  const { t, locale } = useT()
  const tr = useTr()
  // The phone layout (TASK-1157), the same view settings the mascot chat uses
  // (lib/chat-phone-layout.ts): fullscreen chat folds the header into a strip
  // and the composer down to the text box and Send, and the conversation's
  // text size can be stepped. At or above the desktop breakpoint none of it
  // applies and this page draws exactly what it always has.
  const phone = usePhoneViewport()
  const [fullscreenPref, setFullscreenPref] = useChatFullscreen()
  const fullscreenChat = phone && fullscreenPref && !hideHeader
  const [textScalePref, setTextScalePref] = useChatTextScale()
  const textScale = phone ? textScalePref : 1
  const [textSizeOpen, setTextSizeOpen] = useState(false)
  const [headerPeek, setHeaderPeek] = useState(false)
  const [composerOptionsOpen, setComposerOptionsOpen] = useState(!fullscreenChat)
  // Switching fullscreen puts both regions where the mode says they belong —
  // adjusted while rendering, React's pattern for state that follows a value,
  // so no frame is drawn with the old mode's regions.
  const [layoutMode, setLayoutMode] = useState(fullscreenChat)
  if (layoutMode !== fullscreenChat) {
    setLayoutMode(fullscreenChat)
    setHeaderPeek(false)
    setComposerOptionsOpen(!fullscreenChat)
  }
  useEffect(() => {
    onPhoneChromeHiddenChange?.(fullscreenChat)
  }, [fullscreenChat, onPhoneChromeHiddenChange])
  const headerHidden = fullscreenChat && !headerPeek
  // Who is looking, once the box has said. A trial ClawBox (TASK-3377) holds a
  // message while the claim sets up ClawBox AI and never offers its sign-in;
  // not answered yet is not a trial.
  const viewer = useSettledSessionUser()
  const trial = viewer?.trial === true
  const trialRef = useRef(trial)
  // The words a failed turn is said in — a ref, for the handlers that
  // outlive the render that created them.
  const clawaiUsageSnapshot = useClawaiUsageSnapshot()
  const failureWordsRef = useRef<ChatFailureWords>({ t, locale })
  useEffect(() => {
    trialRef.current = trial
    failureWordsRef.current = { t, locale, clawaiUsage: clawaiUsageSnapshot.usage, timeZone: clawaiUsageSnapshot.timeZone, ...(trial ? { trial } : {}) }
  }, [t, locale, clawaiUsageSnapshot, trial])
  const [status, setStatus] = useState<'connecting' | 'connected' | 'error'>('connecting')
  // Was connected, is not now, and is coming back by itself (TASK-3965).
  const [everConnected, setEverConnected] = useState(false)
  const away = everConnected && status === 'connecting'
  // What the composer and its files go by.
  const canWrite = status === 'connected' || away
  const connectionLine = away || status === 'error'
  // Welcome-to-portal banner: show in the chat empty state when the user
  // hasn't signed in to a ClawBox account yet. Dismissible, persisted in
  // client-kv so the nudge isn't repeated after the user explicitly closes
  // it. The login state itself flips out of the gate as soon as the user
  // signs in on the portal in another tab — no manual refresh needed.
  const clawboxLogin = useClawboxLogin()
  // Never on an organisation box (src/lib/org-mode.ts): the ClawBox AI offers
  // are hidden for everyone there — and not before the box has said who is
  // looking, which is the only way to know it is not one. Nor on a trial box,
  // as `desktopNoticePolicy` (src/lib/org-mode.ts) has it for the desktop.
  const offerAllowed = viewer != null && viewer.orgMode !== true && !trial
  const [welcomeDismissed, setWelcomeDismissed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false
    return kv.get('clawbox-portal-welcome-dismissed') === '1'
  })
  const dismissWelcome = useCallback(() => {
    setWelcomeDismissed(true)
    kv.set('clawbox-portal-welcome-dismissed', '1')
  }, [])
  // Gateway is canonical for chat history; we render an empty list until
  // chat.history arrives over the WS (matches the OpenClaw Control UI).
  const [messages, setMessages] = useState<ChatMessage[]>([])
  // The uid of the message a card is showing in full, or none. Only the uid:
  // the mail is fetched from the mailbox when the owner opens a card, so none
  // of it lands in the transcript or in this state.
  //
  // Seeded from `?email=<uid>` in the INITIALISER rather than from an effect, so
  // the panel is open on the first paint instead of on a second render the
  // compiler rightly calls a cascade. Pure — it only reads the address — which
  // is what lets it run here; taking the parameter back OUT of the address is a
  // side effect and stays in the effect below. Same shape as `welcomeDismissed`
  // above.
  const [openEmailUid, setOpenEmailUid] = useState<number | null>(() => {
    if (typeof window === 'undefined') return null
    const named = new URL(window.location.href).searchParams.get(CONTROL_UI_EMAIL_PARAM)
    // The id is read by the directive's own rule rather than a second one, so a
    // link that names nothing usable opens nothing rather than asking the
    // mailbox about it.
    return named === null ? null : parseEmailUid(named)
  })
  const closeEmail = useCallback(() => setOpenEmailUid(null), [])
  const [preview, setPreview] = useState<{ src: string; alt: string; name?: string } | null>(null)
  const closePreview = useCallback(() => setPreview(null), [])
  // A long paste folds, and the owner unfolds it — as in the mascot chat.
  const [expandedLong, setExpandedLong] = useState<Set<string>>(() => new Set())
  const toggleLongMessage = useCallback((longKey: string) => {
    setExpandedLong(prev => {
      const next = new Set(prev)
      if (!next.delete(longKey)) next.add(longKey)
      return next
    })
  }, [])
  const [input, setInput] = useState('')
  const [streaming, setStreamingState] = useState('')
  // The streaming buffer, mirrored in a ref, and the ONLY way it is written.
  //
  // A state updater is a pure function of the previous state and React is
  // entitled to call it twice — Strict Mode does, and so does any render it has
  // to redo. The interrupted-turn append used to happen INSIDE
  // `setStreaming(prev => …)`, so the owner's half-finished answer could land in
  // the transcript twice. The ref lets the abort path READ the buffer without an
  // updater at all, and the string-only signature makes putting an updater back
  // impossible rather than merely discouraged — and the raw setter is renamed
  // out of the way so a bare `setStreaming('')` added elsewhere in the file
  // cannot bypass the ref and leave it holding a dead run's text. TASK-703.
  const streamingRef = useRef('')
  const applyStreaming = useCallback((next: string) => {
    streamingRef.current = next
    setStreamingState(next)
  }, [])
  // The live message the gateway's delta frames add up to: after its first
  // frame of a run it sends only the characters added (lib/chat-stream-message).
  const liveStreamRef = useRef(createChatStreamCursor())
  const [sending, setSending] = useState(false)
  const [finishedTurn, setFinishedTurn] = useState<FinishedTurn | null>(null)
  // The agent's own questions, drawn with the mascot chat's cards (TASK-2943):
  // OpenClaw's `ask_user` from the gateway socket (the gateway owns the queue,
  // and `question.list` replays what is still open), Hermes' clarify from the
  // turn it parks (it dies with that turn). See ChatPopup for the long form.
  const [questions, setQuestions] = useState<QuestionCard[]>([])
  // Whether this connection has said what is still open in the conversation on screen, or failed to:
  // until then a message nobody pressed Send on could go out as the answer to a question not drawn yet.
  const [questionsRead, setQuestionsRead] = useState(false)
  const [clarifies, setClarifies] = useState<ClarifyCardState[]>([])
  // One timeout at the earliest expiry still ahead, never a ticker — as ChatPopup.
  const [questionNow, setQuestionNow] = useState(() => Date.now())
  useEffect(() => {
    const soonest = questions.reduce(
      (min, card) => (card.status === 'pending' && card.expiresAtMs > questionNow
        ? Math.min(min, card.expiresAtMs)
        : min),
      Number.POSITIVE_INFINITY,
    )
    if (!Number.isFinite(soonest)) return
    const timer = window.setTimeout(() => setQuestionNow(Date.now()), Math.max(0, soonest - Date.now()))
    return () => window.clearTimeout(timer)
  }, [questions, questionNow])
  // Where the answered cards stand. At the end of the transcript while anything
  // waits, and there still when it is answered (the outcome is announced where
  // the person is); above the reply once that reply has landed after them.
  const asksOpen = clarifies.length > 0 || questions.some(card => card.status === 'pending')
  const [asksSettledAt, setAsksSettledAt] = useState<number | null>(null)
  if (asksOpen ? asksSettledAt !== null : asksSettledAt === null && questions.length > 0) setAsksSettledAt(asksOpen ? null : messages.length)
  const asksBeforeLast = asksSettledAt !== null && !sending && messages.length > asksSettledAt
    && messages[messages.length - 1]?.role === 'assistant'
  // The question the agent is parked on: a message sent now takes it back
  // (TASK-3977), as ChatPopup's.
  const openQuestion = questions.find(card => card.status === 'pending')
  const withdrawingRef = useRef(false)
  // The same, drawn: the composer is held until the message has gone.
  const [withdrawing, setWithdrawing] = useState(false)
  // A message another surface put in the composer, still to be sent.
  const handoffPendingRef = useRef(false)
  // The send is waiting out a gateway that is still starting (dispatchSend).
  const [startingUp, setStartingUp] = useState(false)
  // The send is held while a trial's claim sets up ClawBox AI (dispatchSend).
  const [clawaiGettingReady, setClawaiGettingReady] = useState(false)
  const { toolCalls, toolCallsRef, applyToolEvent, clearToolCalls } = useChatToolCalls()
  // The coding cards — one per run of its own, one per team, live then
  // settled — and the Create card over the composer, the SAME host the mascot
  // chat renders (src/components/CodingChatCards.tsx). This page is the
  // owner's chat on a phone and behind "Open in new tab"; it used to show
  // none of them. Only for the owner's own transcript: another user's chat
  // (`chatUser`) has no coding agent to watch, and the team route is the
  // owner's.
  // This page is the owner's main conversation: its cards are the runs and
  // teams asked for from it (TASK-3059), not every one on the box.
  // No ring of desktop notices reaches this page, so it keeps the slow idle beat.
  const codingCards = cardsForChat(useCodingChatCards(chatUser === null, undefined, CHAT_APP_CARD_OPTIONS), MAIN_CHAT_ORIGIN)
  const nudgeCodingCards = codingCards.nudge
  const refreshCodingCards = codingCards.refresh
  const nudgeClawdleCards = codingCards.clawdle.nudge
  // This page draws one app and no desktop, so "open this and get out of the
  // way" is just "open this": the desktop around /app/<id> is a plain link.
  const openFromChat = useCallback((open: () => void) => { open() }, [])
  const newApp = useNewAppCard(openFromChat)
  const [errorMsg, setErrorMsg] = useState('')
  /**
   * The conversation being brought back, or one that could not be (TASK-1158).
   *
   * `retrying` once a read has failed with a "not yet" and another is
   * scheduled; `failed` when the restore ran out of attempts or time — the
   * state that puts the reason and Try again on screen instead of an empty
   * conversation that looks like a new one.
   */
  const [restoreState, setRestoreState] = useState<
    | { phase: 'retrying' }
    | { phase: 'failed'; kind: RestoreFailureKind }
    | null
  >(null)
  // Staged ON THE BOX, never held as base64 in the page — see the import note.
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([])
  const [attachmentError, setAttachmentError] = useState<(StagingFailure & { file: string }) | null>(null)
  // What is still on its way to the box: a chip per file or dropped folder.
  const uploadTracker = useChatUploads()
  const beginUpload = uploadTracker.begin
  const fileInputRef = useRef<HTMLInputElement>(null)
  const cameraInputRef = useRef<HTMLInputElement>(null)

  const wsRef = useRef<WebSocket | null>(null)
  const pendingRef = useRef<Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>>(new Map())
  const sessionKeyRef = useRef<string>('')
  /** What the hello of `ws` granted; it says nothing about the socket after it. */
  const grantedRef = useRef<{ ws: WebSocket | null; scopes?: string[] } | null>(null)
  // The same key as state, for what renders from it: the progress card.
  const [boundSessionKey, setBoundSessionKey] = useState('')
  // The bell's calls (useChatRequests below), for the socket's handlers.
  const bellRef = useRef<ReturnType<typeof useChatRequests> | null>(null)
  const runIdRef = useRef<string | null>(null)
  // The wait for a starting gateway a send is in (dispatchSend); Stop ends it.
  const startingWaitRef = useRef<AbortController | null>(null)
  // Nor does a send outlive the chat that made it.
  useEffect(() => () => { startingWaitRef.current?.abort() }, [])
  // The runs a restart cut, for the line under them (ChatPopup has the reasons).
  const restartedRunsRef = useRef(new Set<string>())
  const endedRunNote = useCallback((runId: string): ChatMessage & { failedRun: string } => ({
    role: 'system',
    text: restartedRunsRef.current.has(runId) ? failureWordsRef.current.t('chat.interruptedByRestart') : EMPTY_RUN_TEXT,
    timestamp: Date.now(),
    failedRun: runId,
    variant: 'notice',
  }), [])
  // Timer for the ack-only `chat.history` refetch — see ChatPopup.tsx for
  // the deferred-reply rationale. Single-flight + cleared on unmount so
  // a burst of acked turns doesn't pile up overlapping fetches.
  const ackOnlyHistoryTimerRef = useRef<number | null>(null)
  /**
   * A push-driven read that arrived while this page was in a background tab,
   * and that ONE read will therefore be owed when it comes back.
   *
   * A hidden tab is pushed exactly as much as a visible one, and each append
   * used to cost a full `chat.history` — the same 50 messages, and the same
   * synchronous scan behind them — to repaint a page nobody was looking at. So
   * the read waits: one flag, not one per push, paid off by the catch-up effect
   * below. ChatPopup.tsx carries the long form of the argument; this page has no
   * open/closed state of its own, so the tab being visible IS "someone is
   * looking".
   */
  const historyCatchUpOwedRef = useRef(false)
  /**
   * Whether a push-driven history read has to wait: this page is a background
   * tab, so anything it reads is for nobody.
   */
  const historyReadMustWait = useCallback((): boolean =>
    // Nothing here runs on the server, but the guard keeps a shallow render
    // from throwing rather than silently reading the transcript.
    typeof document !== 'undefined' && document.visibilityState !== 'visible', [])
  // The coalesced re-read a `session.message` push schedules: one read per
  // burst of appends, the same 400 ms the mascot chat waits (TASK-1364,
  // TASK-1372). Cleared on unmount.
  const transcriptReconcileTimerRef = useRef<ReconcileTimer['current']>(null)
  // Which history read was asked for last, and which was painted last — so an
  // answer that arrives after a later one's is dropped (`claimHistoryRead`).
  const historyReadOrderRef = useRef<HistoryReadOrder>({ issued: 0, applied: 0 })
  const inputRef = useRef<HTMLTextAreaElement>(null)
  // onInput sizes the box while it is typed in; a send or a suggestion sets
  // the text without that event — see the mascot chat's note.
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    if (input && el.scrollHeight > 0) el.style.height = Math.min(el.scrollHeight, 160) + 'px'
  }, [input])
  const connectedOnceRef = useRef(false)
  // The turn the gateway had taken when the connection dropped, and the ones
  // Stop was pressed on while away — see ChatPopup.
  const ackedRunRef = useRef<string | null>(null)
  const cutOffRunRef = useRef<CutOffRun | null>(null)
  const endMissedRunRef = useRef<(run: CutOffRun, last?: ChatMessage['role']) => void>(() => {})
  const stoppedAwayRef = useRef(new Map<string, string | null>())
  // The provider's own refusal rides on the lifecycle frames; see lib/chat-run-failure.ts.
  const runFailureRef = useRef(new RunFailureLedger())
  // The turns sent, by idempotency key, for the Anthropic account swap
  // (TASK-1260): a turn that died on the Claude account's limit is sent again,
  // as it was, on the next account — only when the failed run IS that turn,
  // and only for words, never for attachments.
  const turnsRef = useRef(new TurnLedger())
  // Runs stuck on a model this account cannot run, reported to the box once
  // each (lib/model-fallback-chat.ts) — and the "Stopped." a box-made stop owes.
  const fallbackWatchRef = useRef(new ModelFallbackWatch())
  // Everything that grows the transcript — the streaming reply, a new
  // message, pills, cards, pictures that load late — followed only while the
  // reader is at the bottom; a reader who scrolled up to read is left there
  // until they are back down (TASK-2222). The full page is always on screen,
  // so the observers are always attached. `scrollToBottom` is for the owner's
  // own actions — a send, a click — which land them on the answer wherever
  // they were.
  const transcriptRef = useRef<HTMLDivElement>(null)
  const scrollToBottom = useStickToBottom(transcriptRef, true)

  // A calm notice's one-click move to another provider the box has set up:
  // this page has no header picker, so the picker's request is sent here, and
  // the line under it says whether it landed. Stable for the memoised rows.
  const switchFromNotice = useCallback((target: { model: string; label: string; provider: string | null }) => {
    void switchChatToProvider(target).then((result) => {
      const words = failureWordsRef.current
      setMessages(prev => [...prev, result.ok
        ? { role: 'system', variant: 'notice', timestamp: Date.now(), text: modelAvailabilityText(words.t, 'chat.modelUnavailableSwitchedTo', { provider: target.label }) }
        : { role: 'system', timestamp: Date.now(), text: modelAvailabilityText(words.t, 'chat.modelUnavailableSwitchFailed', { provider: target.label }) }])
      scrollToBottom()
    })
  }, [scrollToBottom])
  // A connect the gateway refused only because it is still booting, and every
  // reconnect of a page that was connected, is retried on this ladder; reset
  // once a connect lands.
  const startingRetriesRef = useRef(0)
  const startingRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // One socket attempt's own clock, from `new WebSocket` to the hello
  // (TASK-1158). A socket the gateway accepts and never answers fires no close
  // event, so without it this page said "Connecting…" for as long as it stayed
  // open.
  const handshakeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The conversation read a restore is running, so a newer socket or the page
  // going away can call it off.
  const restoreAbortRef = useRef<AbortController | null>(null)
  // Set once the box has said this page's session is over: nothing reconnects
  // while the page leaves for /login (src/lib/session-expiry.ts).
  const signedOutRef = useRef(false)
  // …and drawn: a signed-out chat offers no Retry or Reconnect, which could only do nothing.
  const [signedOut, setSignedOut] = useState(false)
  // Has this component gone? The starting-retry timer is the one deferred piece
  // of work here that OPENS A SOCKET rather than touching state, so a pending
  // one on an unmounted component is up to two minutes of sockets and ws-config
  // fetches (STARTING_MAX_RETRIES × STARTING_RETRY_DELAY_MS) for a window the
  // owner has already closed. ChatPopup gates every branch of its own ladder
  // the same way, with `isCurrent()`.
  const unmountedRef = useRef(false)
  // One attempt at a time: an answer for an older one is dropped.
  const attemptRef = useRef(0)
  // Sends queued while status is 'connecting', and one the connection dropped
  // under, held to go out again. Drained by a useEffect when
  // we transition to 'connected'. The optimistic user message is added to
  // `messages` immediately so the UI feels responsive even though the
  // gateway hasn't accepted the request yet.
  const pendingSendsRef = useRef<Array<{
    text: string
    attachments: ChatAttachment[]
    idempotencyKey: string
    /** It went out once already, and may have arrived. */
    sent?: boolean
    /** How often it went out again already (`MAX_RESENDS`). */
    tries?: number
    /** The socket of the gateway that refused it on its way down: the next one takes it. */
    refusedOn?: WebSocket | null
  }>>([])
  // Bumped by each send held, for the drain effect: the page may be back already.
  const [heldSends, setHeldSends] = useState(0)
  // An error the page tries again from by itself: what is held stays held.
  const [retryAhead, setRetryAhead] = useState(false)

  // `?email=<uid>` opens that message on arrival — the other end of a card on
  // the gateway's own Control UI chat (TASK-700). That page is a third `webchat`
  // surface ClawBox serves but does not build, so its card can only be a link,
  // and this is where the link lands: in the panel a card in this chat opens,
  // through the same fetch. WHICH uid is read in the state initialiser above;
  // this effect only takes the parameter back out of the address.
  //
  // Once, on mount. Left in, a reload, a Back, or any remount reopens the panel
  // the owner just closed — and the id sits in history and in anything they
  // bookmark or paste.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    if (url.searchParams.get(CONTROL_UI_EMAIL_PARAM) === null) return
    url.searchParams.delete(CONTROL_UI_EMAIL_PARAM)
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`)
  }, [])

  const wsRequest = useCallback((method: string, params: unknown): Promise<unknown> => {
    return new Promise((resolve, reject) => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        reject(new Error('Not connected'))
        return
      }
      const id = uuid()
      pendingRef.current.set(id, { resolve, reject })
      ws.send(JSON.stringify({ type: 'req', id, method, params }))
      // 120s, not 30s: the gateway's main loop blocks for tens of seconds
      // during agent startup (core-plugin-tools / system-prompt / stream-setup
      // run synchronously). chat.send is documented as non-blocking but the
      // ack still has to traverse that loop, so the client must be patient
      // enough to outlast the worst observed stall (~81s on this device).
      setTimeout(() => {
        if (pendingRef.current.has(id)) {
          pendingRef.current.delete(id)
          reject(new Error('Request timeout'))
        }
      }, GATEWAY_REQUEST_TIMEOUT_MS)
    })
  }, [])

  // The owner's answer to an `ask_user` card: `question.resolve`, first answer
  // wins, and a refusal leaves the card pending with the gateway's words — as
  // ChatPopup's `answerQuestion`.
  const answerQuestion = useCallback(async (card: QuestionCard, answers: Record<string, string[]>) => {
    setQuestions(prev => markQuestionBusy(prev, card.id))
    try {
      const result = await wsRequest('question.resolve', { id: card.id, answers: { answers } })
      setQuestions(prev => questionsAfterResolve(prev, card.id, result))
      if (questionsAfterResolve([card], card.id, result)[0].status !== 'pending') bellRef.current?.drop(card.id)
    } catch (err) {
      setQuestions(prev => questionsAfterResolve(prev, card.id, err instanceof Error ? err : new Error('failed')))
    }
  }, [wsRequest])

  // The owner's answer to one question of a Hermes clarify card, one POST per
  // question — as ChatPopup's `answerClarify`: locked at once, put back on a
  // failure, quiet on an expiry.
  const answerClarify = useCallback(async (requestId: string, qid: string, answer: string) => {
    setClarifies(prev => prev.map(card => (card.requestId === requestId
      ? { ...card, answered: { ...card.answered, [qid]: answer }, failed: false }
      : card)))
    try {
      const res = await fetch('/setup-api/hermes/chat/clarify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, answer, ...(qid ? { questionId: qid } : {}) }),
      })
      if (!res.ok) throw new Error(`clarify answer refused with ${res.status}`)
      const body = await res.json().catch(() => ({})) as { status?: unknown }
      if (body.status === 'expired') setClarifies(prev => expireClarifyCard(prev, requestId))
      if (body.status === 'expired') dropHeldClarifies({ requestId })
      else answerHeldClarify(requestId, qid, answer)
    } catch {
      setClarifies(prev => prev.map(card => {
        if (card.requestId !== requestId) return card
        const answered = { ...card.answered }
        delete answered[qid]
        return { ...card, answered, failed: true }
      }))
    }
  }, [])

  // Reject everything still waiting on the socket. `connect` clears the map
  // outright; the transport's `close` has to TELL its callers, or a history read
  // or a send in flight when the link goes away never settles at all.
  const failPending = useCallback((reason: string) => {
    const waiting = [...pendingRef.current.values()]
    pendingRef.current.clear()
    for (const entry of waiting) entry.reject(new Error(reason))
  }, [])

  // ── The one transport ───────────────────────────────────────────────────
  //
  // The same seam the mascot chat uses: the socket lifecycle — handshake, retry,
  // event stream — stays in this component and reaches the adapter through
  // `GatewayLink`, so the RPC vocabulary is shared while the event handling below
  // is untouched. `connect` is defined further down and re-created when its own
  // inputs change, so the link reaches it through a ref.
  const connectRef = useRef<() => Promise<void> | void>(() => {})
  const statusListenersRef = useRef(new Set<(s: HarnessStatus, detail?: string) => void>())
  const gatewayLink = useMemo<GatewayLink>(() => ({
    request: (method, params) => wsRequest(method, params),
    sessionKey: () => sessionKeyRef.current,
    grantedScopes: () => (wsRef.current && grantedRef.current?.ws === wsRef.current ? grantedRef.current.scopes : undefined),
    open: async () => { await connectRef.current() },
    close: () => { wsRef.current?.close(); wsRef.current = null; failPending('Not connected') },
    onStatus: (cb) => {
      statusListenersRef.current.add(cb)
      return () => { statusListenersRef.current.delete(cb) }
    },
  }), [wsRequest, failPending])
  // This surface carries no provider, model or reasoning picker, so a turn goes
  // out on the box's own configured pairing and the adapter's mid-switch guard —
  // the only reader of the first two fields — is unreachable from here. The
  // session key is the one that matters: it names the transcript on the box.
  const hermesContext = useCallback((key: string = sessionKeyRef.current) => ({
    devicePairing: { provider: '', model: '' },
    modelsReady: true,
    sessionKey: key,
  }), [])
  // Stable by construction — see `HarnessWiring`. Everything that moves is read
  // through a ref inside these callbacks, so the object itself never changes and
  // the adapter keeps one identity for the life of the resolved harness.
  const harnessWiring = useMemo(
    () => ({ gateway: gatewayLink, hermesContext }),
    [gatewayLink, hermesContext],
  )
  // `harnessId` is taken only so the portaled slash menu can carry the Hermes
  // skin marker: it mounts on <body>, outside this surface's ancestor, so it
  // cannot inherit the theme. Every other branch here is on `caps.*`, and
  // deliberately stays that way.
  const { adapter, capabilities: caps, harnessId, resolved: harnessLoaded, refreshFacts } = useHarnessAdapter(harnessWiring)
  // Read by the callbacks that must stay stable: `connect` and `loadHistory` are
  // closed over by long-lived socket handlers, so neither may capture whichever
  // adapter was current on the first render — before the box had answered.
  const adapterRef = useRef<HarnessAdapter>(adapter)
  useEffect(() => { adapterRef.current = adapter }, [adapter])
  // The line about the on-device model's short tool set (LocalAiLeanNote), on
  // the chat window's rule (ChatPopup's `localAiLean`): on OpenClaw an active
  // model on the `llamacpp` provider; on Hermes `clawlocal` for the model this
  // conversation answers with. This page has no picker, so a Hermes turn here
  // goes out on the box's configured provider, and that is what stands in until
  // a turn has told the adapter what the conversation holds. Read from the
  // routes the chat window reads: on load, whenever this tab comes back into
  // view (a switch made in the desktop's chat or in Settings), on a provider
  // signal, and after every turn.
  const [leanModel, setLeanModel] = useState<string | null>(null)
  const readLeanModelRef = useRef<() => void>(() => {})
  useEffect(() => {
    if (!harnessLoaded) return
    const hermes = harnessId === 'hermes'
    let latest = 0
    let stopped = false
    const read = async () => {
      const mine = ++latest
      try {
        const res = await fetch(hermes ? '/setup-api/hermes/models' : '/setup-api/chat/model', { cache: 'no-store' })
        if (!res.ok) return
        const data = await res.json() as { provider?: unknown; activeModel?: unknown }
        let value = hermes ? data.provider : data.activeModel
        const held = hermes ? adapterRef.current.conversationModel?.(sessionKeyRef.current) : null
        if (held?.provider) {
          value = held.provider
        } else if (held?.model) {
          // A turn sent from here names no provider, and the box then answers
          // with the model alone. A resumed conversation keeps that model
          // whatever the box moves to, so the box's own provider is asked
          // whether the model is one of its own.
          const own = await fetch(`/setup-api/hermes/models?provider=${HERMES_LOCAL_REASONING_PROVIDER}`, { cache: 'no-store' })
          if (!own.ok) return
          const { models } = await own.json() as { models?: { id?: unknown }[] }
          value = (models ?? []).some(m => m.id === held.model) ? HERMES_LOCAL_REASONING_PROVIDER : ''
        }
        if (!stopped && mine === latest) setLeanModel(typeof value === 'string' ? value : null)
      } catch {
        // Keep what is on screen; the next view or turn reads again.
      }
    }
    readLeanModelRef.current = () => { void read() }
    void read()
    const onView = () => { if (document.visibilityState === 'visible') void read() }
    document.addEventListener('visibilitychange', onView)
    window.addEventListener('focus', onView)
    const offProviders = onProvidersChanged(() => { void read() })
    return () => {
      stopped = true
      readLeanModelRef.current = () => {}
      document.removeEventListener('visibilitychange', onView)
      window.removeEventListener('focus', onView)
      offProviders()
    }
  }, [harnessLoaded, harnessId])
  // After every turn: the model it was answered on is held now, and a switch
  // made elsewhere while it ran shows from here.
  const wasSendingRef = useRef(false)
  useEffect(() => {
    if (wasSendingRef.current && !sending) readLeanModelRef.current()
    wasSendingRef.current = sending
  }, [sending])
  // ── The bell (TASK-3972) ── What waits on the person in any of their chats.
  // This page shows the main conversation alone, so the box says which others
  // there are; one of theirs opens in the mascot chat, on the desktop page.
  const requestMainKey = !harnessLoaded ? '' : caps.hasLiveConnection
    ? boundSessionKey
    : defaultTranscriptKeyFor(chatUser ? { username: chatUser, isOwner: false } : null)
  const [boxTabs, setBoxTabs] = useState<ChatTabRecord[]>([])
  // Reads overlap: one that was sent before the list on screen must not replace it.
  const boxTabsRead = useRef({ sent: 0, shown: 0 })
  const readBoxTabs = useCallback(async () => {
    const read = ++boxTabsRead.current.sent
    try {
      const sentAt = Date.now()
      const res = await fetch(CHAT_TABS_ROUTE, { signal: AbortSignal.timeout(10_000) })
      noteBoxClock(res, sentAt)
      if (!res.ok) return
      const answer = await res.json() as { tabs?: unknown }
      if (read < boxTabsRead.current.shown) return
      boxTabsRead.current.shown = read
      setBoxTabs(parseTabList(answer.tabs).filter(tab => chatKeyUser(tab.key) === chatKeyUser(requestMainKey)))
    } catch { /* offline, or an older box: the main conversation's requests still show */ }
  }, [requestMainKey])
  useEffect(() => {
    if (!requestMainKey || status !== 'connected') return
    const read = () => { if (document.visibilityState === 'visible') void readBoxTabs() }
    const timer = window.setTimeout(() => { void readBoxTabs() }, 0)
    // And while the page stays open, as the mascot chat does: an approval of a
    // chat opened on another device is only sent to who subscribed to that chat.
    const tick = window.setInterval(read, BOX_TABS_POLL_MS)
    document.addEventListener('visibilitychange', read)
    window.addEventListener('focus', read)
    return () => {
      window.clearTimeout(timer)
      window.clearInterval(tick)
      document.removeEventListener('visibilitychange', read)
      window.removeEventListener('focus', read)
    }
  }, [requestMainKey, status, readBoxTabs])
  const boxTabKeyList = boxTabs.map(tab => tab.key).join('\n')
  const boxTabKeys = useMemo(() => boxTabKeyList ? boxTabKeyList.split('\n') : [], [boxTabKeyList])
  const bell = useChatRequests({ mainKey: requestMainKey, tabKeys: boxTabKeys, refreshTabs: readBoxTabs })
  const { approvalsReplayed } = bell
  useEffect(() => { bellRef.current = bell }, [bell])
  const ownKeys = useMemo(() => requestMainKey ? [requestMainKey, ...boxTabKeys] : [], [requestMainKey, boxTabKeys])
  useChatApprovals({ connected: status === 'connected' && caps.hasLiveConnection, sessionKeys: ownKeys, request: wsRequest, replayed: approvalsReplayed })
  const scrollToRequest = useScrollToRequest()
  const openRequest = useCallback((request: OwnRequest) => {
    if (request.chatKey === requestMainKey && request.kind !== 'approval') {
      scrollToRequest(request)
      return
    }
    leaveChatHandoff(request)
    window.location.assign('/')
  }, [requestMainKey, scrollToRequest])
  const renderBell = (size: number) => (
    <ChatRequestBell
      requests={bell.requests}
      chatName={(key) => {
        const tab = boxTabs.find(tb => tb.key === key)
        if (!tab) return 'ClawBox'
        return tab.autoLabel && (tab.seq !== undefined || !tab.label) ? t('chat.tabUntitled', { n: tab.seq ?? 2 }) : tab.label
      }}
      onOpen={openRequest}
      size={size}
    />
  )
  const localAiLean = harnessLoaded && (harnessId === 'hermes'
    ? chatOnLocalAi(harnessId, leanModel, null)
    : (leanModel ?? '').startsWith('llamacpp/'))
  // The gateway's status is produced by the socket handlers below; publish it so
  // the adapter's subscribers see one stream whichever harness is running.
  useEffect(() => {
    for (const cb of statusListenersRef.current) cb(status, errorMsg || undefined)
  }, [status, errorMsg])
  // …and take it back, which is how a harness with no socket reports itself
  // connected without this component claiming a wire that does not exist. For
  // the gateway this is the value it has just published, so React bails out of
  // the set and nothing re-renders.
  useEffect(() => adapter.onStatus((next) => {
    if (next === 'connected') setEverConnected(true)
    setStatus(next === 'idle' ? 'connecting' : next)
  }), [adapter])
  // Whether this box has a socket to open at all, through a ref because
  // `connect` is memoised with no dependencies and is reached from the Retry
  // button too: a value captured in its closure would let a Hermes box open a
  // gateway socket from a later render.
  const hasLiveConnectionRef = useRef(true)
  useEffect(() => { hasLiveConnectionRef.current = caps.hasLiveConnection }, [caps])
  // The agent's "Task progress" card for this session — see ChatPopup, which
  // reads it the same way (TASK-896), with the same trash and refresh (TASK-2147).
  const {
    card: progressCard,
    onChanged: onProgressCardChanged,
    clear: clearProgressCard,
    refresh: refreshProgressCard,
    refreshState: progressCardRefreshState,
  } = useGatewayProgressCard({
    request: wsRequest,
    sessionKey: boundSessionKey,
    enabled: caps.hasLiveConnection && status === 'connected',
  })
  const progressCardChangedRef = useRef(onProgressCardChanged)
  useEffect(() => { progressCardChangedRef.current = onProgressCardChanged }, [onProgressCardChanged])

  /**
   * One place where a finished reply becomes a bubble, whatever produced it.
   *
   * Two things now do: the gateway's `final` event, and an adapter turn that
   * resolves with the whole answer because its harness has no event stream. The
   * spoken half of a reply arrives as a SECOND message repeating the text it
   * belongs to, so the fold lives here rather than on one of the two paths —
   * written twice it would show the answer once silently and once playable on
   * whichever path was missed, which is the divergence this whole change is
   * about.
   *
   * The fold, and the refusal to append a text-only copy of a reply the
   * transcript re-read has already painted with its file, are the mascot
   * chat's own rules (`withAssistantReply`), asked of the latest state.
   */
  const appendAssistantReply = useCallback((
    text: string,
    images: string[],
    audio: string[],
    // What the harness reported BESIDE the answer. Kept on the message rather
    // than dropped: the transcript this surface replays carries all four, so
    // discarding them here would make the live bubble and the reloaded one
    // disagree the moment anything renders them.
    extra?: Pick<ChatMessage, 'reasoning' | 'toolCalls' | 'model' | 'provider' | 'files' | 'unconfirmed' | 'idempotencyKey'>,
  ) => {
    const reply: ChatMessage = {
      role: 'assistant',
      text: prettifyAssistantText(text),
      timestamp: Date.now(),
      images,
      audio,
      ...extra,
    }
    setMessages(prev => withAssistantReply(prev, reply))
  }, [])

  // Follow a turn the box is still running (set below, once `dispatchSend` exists).
  const attachTurnRef = useRef<() => void>(() => {})
  // The transcript as the re-read's back-off compares it: a merge that found
  // nothing new hands back the same array (mergeRestoredTranscript).
  const messagesRef = useRef(messages)
  useEffect(() => { messagesRef.current = messages }, [messages])
  // Until the conversation has been read, an empty list is not an empty
  // conversation — see ChatPopup's.
  const [transcriptRead, setTranscriptRead] = useState(false)
  const loadHistory = useCallback(async (opts?: { restore?: boolean; change?: { moved: boolean } }) => {
    const transport = adapterRef.current
    // A harness with no replay has nothing to read, and asking would be a call
    // the adapter's own contract answers `unsupported`.
    if (!transport.capabilities.canListHistory) return
    // This read's place in line (see `claimHistoryRead` below).
    const seq = beginHistoryRead(historyReadOrderRef.current)
    const overtaken = () => historyReadOrderRef.current.applied > seq
    // A RESTORE — the read on the hello, the replay, Try again — is bounded and
    // retried only while the gateway says "not yet" or does not answer; the
    // ack-only refetch stays the single best-effort read it always was
    // (TASK-1158; the rules are in lib/chat-session-restore.ts).
    let restoreCtl: AbortController | null = null
    if (opts?.restore === true) {
      restoreAbortRef.current?.abort()
      restoreCtl = new AbortController()
      restoreAbortRef.current = restoreCtl
    }
    try {
      // Through the ADAPTER, which is what makes one call serve both editions:
      // the gateway's `chat.history` plus the durable spoken-reply backstop, or
      // Hermes' own transcript store. It runs the SHARED projection this surface
      // used to call directly — dropping sentinels and inter-session envelopes,
      // lifting `MEDIA:` into images and audio, splitting the composer's
      // `[Attached file: …]` lines back into pictures and names, folding the
      // spoken reply into the bubble it belongs to — and it also folds
      // `/setup-api/chat/spoken-history`, which this page passed `null` for and
      // therefore lost on any gateway that omits the supplement.
      //
      // It used to be this single read with its failure sent to the console: a
      // conversation the gateway was still rebuilding came back empty, looking
      // exactly like a new one, with nothing to press.
      const read = () => transport.loadHistory({ failureWords: failureWordsRef.current })
      const cutOff = cutOffRunRef.current
      const { messages: chatMsgs, liveTurn, activeRun } = restoreCtl
        ? await restoreWithRetry(read, {
          signal: restoreCtl.signal,
          attemptTimeoutMs: HISTORY_ATTEMPT_TIMEOUT_MS,
          deadlineMs: HISTORY_RESTORE_DEADLINE_MS,
          delaysMs: HISTORY_RETRY_DELAYS_MS,
          // Not over a conversation a later read has already painted.
          onRetry: () => { if (!overtaken()) setRestoreState({ phase: 'retrying' }) },
        })
        : await read()
      setTranscriptRead(true)
      // Any read that answers ends a restore's wait or failure.
      setRestoreState(null)
      // Three things read now — the restore, the re-read each pushed append
      // schedules, the ack-only refetch — and they can overlap. An answer that
      // lost the race to a later read's must not paint the older transcript
      // over it: that took the stored reply and its card back off the screen.
      if (!claimHistoryRead(historyReadOrderRef.current, seq)) return
      // Server is canonical for everything it knows about, but a user turn
      // typed between connect-ack and history-arrival ("optimistic local")
      // hasn't reached the server yet. The mascot chat's merge, shared: such a
      // turn is recognised by its run's idempotency key rather than by comparing
      // the browser's clock with the box's — every push re-reads the
      // conversation (TASK-1364), so a browser running ahead of the box would
      // otherwise show each of its turns twice. Two things the box may not hold
      // yet are kept as well: a reply this page painted live (until the box has
      // a reply for that turn), and this page's own notes (a failed turn, a
      // fallback model).
      const keep = { keepLocalNotes: true, keepUnconfirmedReplies: true }
      // Whether this read moves what is on screen, for the refresh beat's
      // back-off: asked here, because the updater runs at the next render.
      if (opts?.change) {
        const shown = messagesRef.current
        opts.change.moved = mergeRestoredTranscript(shown, chatMsgs, keep) !== shown
      }
      setMessages(prev => mergeRestoredTranscript(prev, chatMsgs, keep))
      // The turn the drop cut this page off from ended meanwhile, its last
      // event with it: stop waiting for it.
      if (cutOff && cutOffRunRef.current === cutOff && (cutOff.ended || activeRun !== undefined)) {
        cutOffRunRef.current = null
        if (cutOff.ended || !activeRun) endMissedRunRef.current(liveTurn ? { ...cutOff, ended: false } : cutOff, chatMsgs[chatMsgs.length - 1]?.role)
      }
      // Hermes is still answering here: the page was reloaded or opened while a
      // turn ran, perhaps parked on a question (TASK-2117, as ChatPopup). Follow
      // it, so its text, Stop and its question card come back.
      if (liveTurn) attachTurnRef.current()
    } catch (err) {
      // Called off: a newer socket, Try again or the page going away owns the
      // conversation now. Nothing to report.
      if (restoreCtl && isRestoreAborted(err)) return
      console.error('Failed to load history:', err)
      // Only a restore ends in the panel: an ordinary refetch failing leaves
      // the transcript that is already painted, exactly as before. Nor does a
      // restore a later read has already answered for.
      if (restoreCtl && !overtaken()) setRestoreState({ phase: 'failed', kind: classifyRestoreFailure(err) })
    } finally {
      if (restoreCtl && restoreAbortRef.current === restoreCtl) restoreAbortRef.current = null
    }
    // No dependencies on purpose: the socket's hello handler closes over this
    // callback for the life of the connection, so it has to keep one identity
    // and read the adapter through the ref above.
  }, [])

  // The session is over: end the socket and the timer that would open a new
  // one. Same reasons and same three triggers as ChatPopup's.
  const stopForSignedOut = useCallback(() => {
    signedOutRef.current = true
    setSignedOut(true)
    for (const timer of [startingRetryTimerRef, handshakeTimerRef]) {
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
    }
    restoreAbortRef.current?.abort()
    const socket = wsRef.current
    wsRef.current = null
    if (socket) {
      socket.onclose = null
      socket.onmessage = null
      try { socket.close() } catch { /* already closing */ }
    }
    failPending('Signed out')
    setRetryAhead(false)
    setStatus('error')
    setErrorMsg(SESSION_EXPIRED_CHAT_MESSAGE)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    window.addEventListener(SESSION_EXPIRED_EVENT, stopForSignedOut)
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, stopForSignedOut)
  }, [stopForSignedOut])

  // The live socket went away and the page may still be signed in — the box
  // closes a socket when the cookie it was OPENED on ends, which a password
  // changed in this browser does while handing the page a new one. Ask: a
  // lapsed session signs the page out (SESSION_EXPIRED_EVENT stops this chat),
  // a live one gets a new socket after a pause, again and again until the
  // gateway is back. On the starting-retry timer, which unmount and sign-out
  // already cancel.
  const reconnectIfStillSignedIn = useCallback(() => {
    setStatus('connecting')
    const attempt = attemptRef.current
    void confirmSessionStillValid().then((live) => {
      if (!live || signedOutRef.current || unmountedRef.current || attempt !== attemptRef.current) return
      if (startingRetryTimerRef.current) clearTimeout(startingRetryTimerRef.current)
      startingRetryTimerRef.current = setTimeout(() => {
        startingRetryTimerRef.current = null
        if (!signedOutRef.current && !unmountedRef.current) void connectRef.current()
      }, reconnectDelayMs(startingRetriesRef.current++))
    })
  }, [])

  const connect = useCallback(async () => {
    // A signed-out page opens nothing: the next stop is /login.
    if (signedOutRef.current) return
    // A box with no socket has nothing to open. The adapter reports such a
    // harness connected by itself; this guard is for the Retry button and the
    // mount effect, which reach `connect` directly and must never open a gateway
    // socket on an edition that runs none.
    if (!hasLiveConnectionRef.current) return
    // ALREADY OPEN IS ALREADY CONNECTED. `transport.ts` calls `connect()` "safe
    // to call repeatedly", and this link maps `open()` straight onto this
    // function — which tears the socket down and re-handshakes. The mount effect
    // used to carry this test itself (`readyState !== OPEN`); now that the
    // adapter effect re-runs whenever the capabilities object changes — a
    // provider linked in Settings, a pending fact the box answers a minute later
    // — without it a healthy socket carrying a streaming reply would be closed
    // under the run. Safe for the Retry button, which only renders in the error
    // state, where there is no open socket. Same guard, same place, as ChatPopup.
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) return
    // A new attempt owns the handshake and the conversation from here: the old
    // attempt's clock must not end this one, and a history read still retrying
    // for the old socket would only report the old socket's failure.
    const attempt = ++attemptRef.current
    if (startingRetryTimerRef.current) clearTimeout(startingRetryTimerRef.current)
    startingRetryTimerRef.current = null
    if (handshakeTimerRef.current) clearTimeout(handshakeTimerRef.current)
    handshakeTimerRef.current = null
    restoreAbortRef.current?.abort()
    setRestoreState(null)
    if (wsRef.current) {
      wsRef.current.close()
      wsRef.current = null
    }
    // REJECTED, not dropped. A bare `clear()` leaves every in-flight RPC pending
    // for ever — the 120 s timeout above only fires for an id still IN the map —
    // so a `chat.send` ack in flight when a reconnect starts never settles, and
    // `dispatchSend` never reaches `setSending(false)`: the composer keeps the
    // Stop button for the life of the page with nothing said. ChatPopup rejects
    // here for exactly that reason.
    failPending('Not connected')
    setRetryAhead(false)
    setStatus('connecting')
    setErrorMsg('')

    let token: string
    let wsUrl: string
    try {
      // `no-store`: the gateway token is regenerated on a per-device reseed, a
      // settings change and an update, and a cached answer replays a stale one
      // on every reconnect — which the gateway refuses for ever. Newly reachable
      // now that the adapter effect can ask for a connect as well as mount.
      // Bounded: a request the network swallowed is one failed try.
      const res = await fetch('/setup-api/gateway/ws-config', { cache: 'no-store', signal: AbortSignal.timeout(RESTORE_HANDSHAKE_TIMEOUT_MS) })
      // The session gate refused it. Not on this answer alone — it may predate
      // a sign-in in another tab — so ask about the current session: a lapsed
      // one signs the page out (SESSION_EXPIRED_EVENT stops this chat), a live
      // one is an ordinary failure below, with its Reconnect.
      if (isSessionExpiredResponse(res)) {
        if (!(await confirmSessionStillValid())) return
        throw new Error('ws-config was refused for a session the box still accepts')
      }
      const config = await res.json()
      if (attempt !== attemptRef.current || unmountedRef.current) return
      token = config.token
      wsUrl = config.wsUrl
    } catch {
      if (attempt !== attemptRef.current || unmountedRef.current) return
      if (connectedOnceRef.current) { reconnectIfStillSignedIn(); return }
      setStatus('error')
      setErrorMsg('Failed to get gateway config')
      return
    }

    let connectSent = false
    // The connect frame's request id, so an attempt its handshake clock ends
    // can take the frame out of the pending map before the socket goes.
    let connectRequestId: string | null = null
    let ws: WebSocket
    const clearHandshakeTimer = () => {
      if (handshakeTimerRef.current) clearTimeout(handshakeTimerRef.current)
      handshakeTimerRef.current = null
    }

    const sendConnect = (challenge?: Record<string, unknown>) => {
      if (connectSent || !ws || ws.readyState !== WebSocket.OPEN) return
      connectSent = true

      const id = uuid()
      connectRequestId = id
      pendingRef.current.set(id, {
        resolve: (hello: unknown) => {
          clearHandshakeTimer()
          setStatus('connected')
          setQuestionsRead(false)
          // The first one too: a gateway start can change the picture models after this page asked.
          refreshFacts()
          connectedOnceRef.current = true
          startingRetriesRef.current = 0
          grantedRef.current = { ws, scopes: helloScopes(hello) }
          const h = hello as Record<string, unknown>
          const snapshot = h.snapshot as Record<string, unknown> | undefined
          const sessionDefaults = snapshot?.sessionDefaults as Record<string, unknown> | undefined
          const mainSessionKey = (sessionDefaults?.mainSessionKey as string) || 'main'
          sessionKeyRef.current = mainSessionKey
          setBoundSessionKey(mainSessionKey)
          // Every append to this conversation, pushed. Without it this page saw
          // the replies the gateway streams but never a turn the owner typed on
          // another device or a reply that lands from a channel (TASK-1364) —
          // nor the file or picture the agent sent, which the live `final` often
          // lacks and the stored append carries (TASK-1372) — until a reload.
          // The plain frame: this surface draws no approval cards. Per socket,
          // so every hello asks again; a gateway without the RPC still streams.
          void subscribeSessionMessages(wsRequest, mainSessionKey)
          // The restore itself: bounded, and ended with the reason and Try
          // again rather than an empty conversation when it cannot be done.
          void loadHistory({ restore: true })
          // And any `ask_user` question the agent is already parked on — after
          // the history read, as ChatPopup asks it.
          void loadPendingQuestions(wsRequest, mainSessionKey, (pending, forKey) => {
            if (forKey !== sessionKeyRef.current) return
            setQuestions(prev => questionsAfterReplay(prev, pending))
          }, { all: bellRef.current?.questionsReplayed }).finally(() => { if (wsRef.current === ws) setQuestionsRead(true) })
        },
        reject: (err: Error) => {
          clearHandshakeTimer()
          // A gateway that is still booting refuses the connect frame with the
          // core's own retryable startup-sidecars shape — every restart does,
          // for ten to twenty seconds. Not a refusal to park on: stay in the
          // connecting state and try again — bounded, on a first connect — and
          // keep the error for refusals that will not change on their own.
          //
          // THIS socket, not whatever `wsRef` happens to hold: a newer
          // connect may already own the ref, and closing it here would tear
          // down the attempt that is about to succeed. Its handlers come off
          // FIRST: the browser fires `close` for the close below, and this
          // socket's onClose would retry a refusal that is final — and null a
          // `wsRef` a newer socket owns.
          ws.onclose = null
          ws.onmessage = null
          try { ws.close() } catch { /* already closing */ }
          if (wsRef.current === ws) wsRef.current = null
          if (attempt !== attemptRef.current) return
          if (isGatewayStartingRefusal(err) && connectedOnceRef.current) {
            reconnectIfStillSignedIn()
            return
          }
          if (isGatewayStartingRefusal(err) && startingRetriesRef.current < STARTING_MAX_RETRIES) {
            startingRetriesRef.current++
            if (startingRetryTimerRef.current) clearTimeout(startingRetryTimerRef.current)
            startingRetryTimerRef.current = setTimeout(() => {
              startingRetryTimerRef.current = null
              // The component may have gone in the three seconds this waited,
              // and a newer connect may have taken the socket over; either way
              // this attempt is stale and must not open another one.
              if (unmountedRef.current || wsRef.current) return
              void connectRef.current()
            }, STARTING_RETRY_DELAY_MS)
            return
          }
          setStatus('error')
          setErrorMsg(err.message || 'Auth failed')
        },
      })
      // OpenClaw 2 device identity — see gateway-device-identity.ts. Null
      // against an older gateway (no challenge ts) and simply omitted then.
      const clientPlatform = navigator.platform || 'web'
      const scopes = ['operator.admin', 'operator.approvals', 'operator.pairing']
      const device = buildDeviceConnectParams({
        nonce: challenge?.nonce,
        ts: challenge?.ts,
        token,
        role: 'operator',
        scopes,
        clientId: 'openclaw-control-ui',
        clientMode: 'webchat',
        platform: clientPlatform,
      })
      ws.send(JSON.stringify({
        type: 'req', id, method: 'connect',
        params: {
          minProtocol: 4,
          maxProtocol: 4,
          client: {
            id: 'openclaw-control-ui',
            version: 'clawbox-chat',
            platform: clientPlatform,
            mode: 'webchat',
            instanceId: uuid(),
          },
          role: 'operator',
          scopes,
          caps: ['tool-events'],
          auth: { token },
          userAgent: navigator.userAgent,
          locale: navigator.language,
          ...(device ? { device } : {}),
        },
      }))
    }

    // A turn stuck on a model this account cannot run — a 429 stating a limit
    // of zero, retried for a minute by the core, or a model the provider no
    // longer offers: the box confirms it, moves the chat to the next newest
    // model and sends the turn again; the chat says what happened, once.
    const reportModelFallbackFor = (signal: ModelFallbackSignal) => {
      const forKey = sessionKeyRef.current
      fallbackWatchRef.current.begin(signal.runId)
      void reportModelFallback({ ...signal, sessionKey: forKey || null, message: turnsRef.current.resendable(signal.runId) })
        .then((answer) => {
          const owesStop = fallbackWatchRef.current.settle(signal.runId, answer)
          if (sessionKeyRef.current !== forKey) return
          const notice = modelFallbackNotice(answer, failureWordsRef.current)
          if (notice) setMessages(prev => [...prev, { role: 'system', timestamp: Date.now(), ...notice }])
          else if (owesStop) setMessages(prev => [...prev, { role: 'system', text: 'Stopped.', timestamp: Date.now(), variant: 'stopped' }])
        })
    }

    const onMessage = (event: MessageEvent) => {
      let data: Record<string, unknown>
      try { data = JSON.parse(String(event.data)) } catch { return }

      if (data.type === 'res') {
        const id = data.id as string
        const pending = pendingRef.current.get(id)
        if (pending) {
          pendingRef.current.delete(id)
          if (data.ok) {
            pending.resolve(data.payload)
          } else {
            pending.reject(gatewayFrameError(data.error as Record<string, unknown> | undefined))
          }
        }
        return
      }

      if (data.type === 'event') {
        const eventName = data.event as string

        if (eventName === 'connect.challenge') {
          sendConnect(data.payload as Record<string, unknown> | undefined)
          return
        }

        // The agent stopped on an `ask_user` question (the payload is the
        // record; matched to this conversation loosely, as ChatPopup does), and
        // that question's end, which carries no key: the id is the filter.
        if (eventName === QUESTION_REQUESTED_EVENT) {
          const card = readQuestionCard(data.payload)
          if (card) bellRef.current?.questionAsked(card)
          if (!card || !questionBelongsToSession(card.sessionKey, sessionKeyRef.current)) return
          setQuestions(prev => mergeQuestionCard(prev, card))
          return
        }
        if (eventName === QUESTION_RESOLVED_EVENT) {
          const resolution = readQuestionResolution(data.payload)
          bellRef.current?.questionEnded(resolution)
          if (resolution) setQuestions(prev => questionsAfterResolution(prev, resolution))
          return
        }
        // An approval, for the bell alone: its card is the mascot chat's.
        if (eventName === APPROVAL_SESSION_EVENT) {
          const envelope = data.payload as { sessionKey?: unknown; sourceSessionKey?: unknown; approval?: unknown } | undefined
          const card = readApproval(envelope?.approval)
          if (card) bellRef.current?.approvalChanged(card, [envelope?.sessionKey, envelope?.sourceSessionKey].filter((key): key is string => typeof key === 'string'))
          return
        }

        // A session's progress card changed; the hook re-reads it when it is ours.
        if (eventName === PROGRESS_CARD_CHANGED_EVENT) {
          progressCardChangedRef.current(data.payload)
          return
        }

        // Tool-call lifecycle: surface a small inline pill above the
        // streaming bubble so the user can see when the agent is invoking
        // tools (bash, file ops, etc.). Mirrors ChatPopup.
        if (eventName === 'agent') {
          const payload = data.payload as Record<string, unknown> | undefined
          if (!payload) return
          runFailureRef.current.observe(payload)
          const sk = payload.sessionKey as string | undefined
          if (sk && sk !== sessionKeyRef.current) return
          if (payload.stream === 'tool') {
            const toolData = payload.data as Record<string, unknown> | undefined
            applyToolEvent(toolData)
            // A coding tool went past: the cards re-ask the box at once.
            if (typeof toolData?.name === 'string' && isCodingAgentTool(toolData.name)) (isCodingStartTool(toolData.name) ? nudgeCodingCards : refreshCodingCards)()
            if (typeof toolData?.name === 'string' && isClawdleTool(toolData.name)) nudgeClawdleCards()
          }
          const stuck = fallbackWatchRef.current.fromAgentFrame(payload, runFailureRef.current.peek(payload.runId))
          if (stuck) reportModelFallbackFor(stuck)
          return
        }

        // The conversation gained a message — the owner's turn from the phone
        // (TASK-1364), the agent's reply with its file intact (TASK-1372), a
        // channel's. A signal to re-read rather than a message to merge, exactly
        // as the mascot chat treats it: the live `final` may have painted the
        // same reply without its card, and the re-read replaces it with the
        // stored one instead of adding a second bubble.
        if (eventName === 'session.message') {
          const push = sessionMessagePush(data.payload, sessionKeyRef.current)
          if (!push) return
          // A spoken supplement older gateways push here but leave out of
          // `chat.history` is shown from the push itself.
          const spoken = pushedSpokenReply(push.message)
          if (spoken) setMessages(prev => withPushedSpokenReply(prev, spoken))
          // A push only means the stored transcript moved: reading it for a
          // background tab is pure cost, so the append is owed ONCE and paid
          // when the tab comes forward (see `historyCatchUpOwedRef`).
          if (historyReadMustWait()) {
            historyCatchUpOwedRef.current = true
            return
          }
          // Coalesce the burst an agent turn produces into one read — and
          // re-check the gate when it fires, because the tab can go hidden
          // inside the delay: the read would then be for an empty room, so it
          // joins the one owed read instead.
          scheduleTranscriptReconcile(transcriptReconcileTimerRef, () => {
            if (historyReadMustWait()) {
              historyCatchUpOwedRef.current = true
              return
            }
            void loadHistory()
          })
          return
        }

        if (eventName === 'chat') {
          const payload = data.payload as Record<string, unknown>
          if (!payload) return
          const sk = payload.sessionKey as string
          // Every run's frames, shown or not: the gateway sends this socket only
          // what it added since the last frame, so one skipped while another
          // conversation was open would leave a gap once this one is back.
          const live = payload.state === 'delta' ? advanceChatStream(liveStreamRef.current, payload) : undefined
          if (sk !== sessionKeyRef.current) return
          // Stopped while the connection was away: said on screen already.
          if (typeof payload.runId === 'string' && stoppedAwayRef.current.has(payload.runId)) return

          const state = payload.state as string
          // A send refused because its session's preparation changed is asked
          // again under the same key (TASK-3510): its broadcast twin ends nothing.
          // One the gateway took and failed later ends here (TASK-4012).
          if (state === 'error' && payload.runId === runIdRef.current && startingWaitRef.current && isSessionPreparationRefusal(payload.errorMessage)) return
          // The same for a restart's refusal, or its cancel of a send not answered
          // yet: that answer decides, and one held for the next hello goes out again.
          if (isRestartTwin(payload)) {
            if (state === 'aborted' && typeof payload.runId === 'string') restartedRunsRef.current.add(payload.runId)
            if (pendingSendsRef.current.some(q => q.idempotencyKey === payload.runId)) return
            if (startingWaitRef.current && payload.runId === runIdRef.current) return
          }
          // Nor does the error of a turn that already ended here with the restart's line.
          if (state === 'error' && payload.runId !== runIdRef.current && restartedRunsRef.current.has(String(payload.runId))) return
          const msg = payload.message
          // The gateway reports a failed run TWICE (lib/chat-run-failure.ts):
          // the ledger settles it once, and says when this frame is the repeat.
          const settledError = state === 'error' ? runFailureRef.current.settleError(payload) : undefined

          if (state === 'delta') {
            const text = extractText(live)
            if (text && !isInterSessionEnvelope(text, live)) applyStreaming(text)
          } else if (state === 'final') {
            // Split on the way INTO state, as the mascot chat does and through
            // the same reader: a generated picture arrives as a `MEDIA:` line
            // inside the reply text, a spoken reply as a structured attachment
            // part, and any other file the agent sent by either — each becomes
            // a picture, a player or a download card. Storing the caption alone
            // is what put an absolute media path in the transcript.
            //
            // The live frame often carries NONE of the media, though: the file
            // is in the stored append, and the `session.message` push above
            // re-reads it. Whichever lands first, the reply is shown once — the
            // re-read replaces a bubble this branch painted without its card,
            // and this branch adds nothing over a bubble the re-read already
            // painted with it (`withAssistantReply`).
            const { raw, text, images, audio, files } = readLiveReply(msg)
            // Suppress protocol sentinels and "Sent." (delivery-mirror ack)
            // from the rendered transcript — the former are markers users
            // shouldn't see, the latter is just a server-side ack that the
            // real reply will follow via the chat.history refetch scheduled
            // below. The same shared check ChatPopup uses, so the two
            // components can't drift on which finals count as ack-only.
            const isAckOnly = isAckOnlyReply({ text, images, audio, files })
            // A run that ended with nothing at all — see the re-read below.
            const endedEmpty = isEmptyReply({ text, images, audio, files })
            // This chat's own turn only: a run something else started in the
            // conversation (a scheduled turn, a channel) ending empty is not a
            // question this page asked.
            const endedRun = runIdRef.current && (payload.runId === undefined || payload.runId === runIdRef.current) ? runIdRef.current : null
            const endedKey = sessionKeyRef.current
            // Same suppression as the history path, so the bubble cannot
            // appear in real time either — only the append is skipped, the
            // ack-only refetch below still runs. Asked of the ORIGINAL text: a
            // routing envelope carrying a MEDIA: line must be dropped whole,
            // not split into a picture plus its own machinery.
            //
            // Appended through the SHARED renderer, so this bubble and the one
            // an adapter turn resolves with cannot drift.
            if (!isAckOnly && !isInterSessionEnvelope(raw, msg)) {
              // `unconfirmed` until a history read shows the box holds a reply
              // for this turn: a read answered just before the box stored it
              // must not take the bubble back off the screen.
              // Its run rides along, as in the mascot chat: a history read finds the
              // same reply by it, and its steps stay with it.
              const finalRun = typeof payload.runId === 'string' && payload.runId ? payload.runId : undefined
              appendAssistantReply(text, images, audio, {
                ...(files.length ? { files } : {}), unconfirmed: true,
                ...(finalRun ? { idempotencyKey: finalRun } : {}),
                ...toolCallRecord(finalRun, toolCallsRef.current),
              })
            }
            applyStreaming('')
            // A reply another model wrote — the picked one failed and the
            // gateway's configured fallback answered. The `final` frame does
            // not say so; the run's lifecycle frames did. One honest line
            // under the reply, or the owner reads "I'm deepseek" under a
            // header that says otherwise (a box, 2026-09-17).
            const fallbackNote = describeFallbackReply(runFailureRef.current.settle(payload))
            if (fallbackNote) setMessages(prev => [...prev, { role: 'system', text: fallbackNote, timestamp: Date.now(), variant: 'notice' }])
            clearToolCalls()
            runIdRef.current = null
            setSending(false)
            if (!isAckOnly && !isInterSessionEnvelope(raw, msg)) setFinishedTurn({ sessionKey: sk, answerId: typeof payload.runId === 'string' ? payload.runId : '' })
            // Mirror the ChatPopup fallback: OpenClaw can ack a turn with
            // "Sent." while the real reply is generated server-side a
            // moment later (delivery-mirror persona pipeline). That reply
            // is persisted but never streamed via WS — re-pull chat.history
            // a few seconds later so the deferred message surfaces without
            // a page refresh. Only fires on the ack-only case so normal
            // streamed replies don't pay an extra round-trip.
            if (isAckOnly) {
              // Same rule as the pushed append above: a hidden tab owes the read
              // rather than spending it, inside the delay as well as before it.
              if (historyReadMustWait()) {
                historyCatchUpOwedRef.current = true
                return
              }
              if (ackOnlyHistoryTimerRef.current !== null) {
                window.clearTimeout(ackOnlyHistoryTimerRef.current)
              }
              ackOnlyHistoryTimerRef.current = window.setTimeout(() => {
                ackOnlyHistoryTimerRef.current = null
                if (historyReadMustWait()) {
                  historyCatchUpOwedRef.current = true
                  return
                }
                // A run that ended empty gets its line once this read is in
                // and still holds nothing under the question: a question with
                // nothing under it reads as a box still thinking.
                void loadHistory().then(() => {
                  if (!endedEmpty || !endedRun || sessionKeyRef.current !== endedKey) return
                  setMessages(prev => withEmptyRunNote(prev, { role: 'system', text: EMPTY_RUN_TEXT, timestamp: Date.now(), failedRun: endedRun, variant: 'notice' }))
                })
              }, 3_000)
            }
          } else if (settledError?.repeat) {
            // The second `error` frame for a run the first one already ended,
            // some seven seconds on. The owner may have sent the next message
            // by now: nothing of the turn in flight is touched, and nothing is
            // reported to the account swap again. Nor is anything owed the
            // transcript: the sentence is still on screen, because this chat's
            // history reads carry its notes (`keepLocalNotes`) and nothing
            // else here takes one away. The mascot chat, whose re-read drops
            // them, is the one that puts it back.
          } else if (state === 'aborted' || state === 'error') {
            // Read, clear, THEN append — all three outside any updater. This
            // append used to sit inside `setStreaming(prev => …)`, where React
            // may run it twice and the owner's interrupted answer lands in the
            // transcript twice with it.
            //
            // Stop landing between `EMAIL` and its digits used to store the
            // half-written line, and the render keeps an unusable directive
            // as text — so a bare `EMAIL:` stayed in the transcript for good.
            // The bubble was already hiding it and it can never become a
            // card, so what is stored is what the owner was looking at.
            const kept = dropUnfinishedDirective(streamingRef.current)
            applyStreaming('')
            // The same lift the final path does, because the directives are
            // taken out on the way into state now: an interrupted turn that
            // already received a complete `MEDIA:` line keeps its picture, and
            // one interrupted mid-path stores no path — which is what the
            // bubble was showing, since the streaming render strips the line
            // whatever its payload.
            const keptMedia = splitAssistantMedia(kept)
            // `streamingEmailRefsText` first: `SENTINEL_RE` anchors the whole
            // string, so a Stop landing between `NO_REPLY` and an `EMAIL:` line
            // the reply had begun leaves a value that no longer looks like a
            // sentinel and would be appended verbatim. The same question the
            // bubble asks, and the same one the popup's two branches now ask.
            if ((keptMedia.text.trim() || keptMedia.images.length > 0 || keptMedia.audio.length > 0 || keptMedia.files.length > 0)
                && !isSentinel(streamingEmailRefsText(keptMedia.text))) {
              setMessages(msgs => [...msgs, {
                role: 'assistant',
                text: prettifyAssistantText(keptMedia.text),
                timestamp: Date.now(),
                images: keptMedia.images,
                audio: boundedAudio(keptMedia.audio),
                ...(keptMedia.files.length ? { files: boundedFiles(keptMedia.files) } : {}),
                // The box may never store a partial answer, and the next turn's
                // history read would then drop it; kept until the box holds a
                // reply for this turn, which then stands in for it.
                unconfirmed: true,
              }])
            }
            // Say that the reply was stopped: a question with nothing under
            // it read as an answer that got lost (2026-10-13 smoke test).
            // Not for a run the BOX stopped to move it off a model this account
            // cannot run: the fallback's own line says what happened instead.
            // Nor for one that ended because the owner wrote instead of answering its question.
            if (state === 'aborted' && !fallbackWatchRef.current.holdStop(payload.runId) && !withdrawingRef.current) {
              const ended: ChatMessage = payload.stopReason === 'restart' && typeof payload.runId === 'string'
                ? endedRunNote(payload.runId)
                : { role: 'system', text: 'Stopped.', timestamp: Date.now(), variant: 'stopped' }
              setMessages(msgs => [...msgs, ended])
            }
            clearToolCalls()
            runIdRef.current = null
            setSending(false)
            if (state === 'error') {
              // Never render the gateway's own error text. It is written for
              // an operator reading a log and has carried an absolute device
              // path, a session UUID and a `openclaw logs --follow` line into
              // the customer's transcript (TASK-440).
              const failureContext = settledError?.context
              // The sentence, its tone — no API quota on the owner's account is
              // a fact, not a fault: calm, not red — and the button that fixes
              // it (a ClawBox AI sign-in the box can no longer use). Tagged with
              // its run: the box records the failure too, and the history read
              // restores that record as this same line, never beside it.
              const note = chatFailureNote(payload.errorMessage, failureContext, failureWordsRef.current)
              const failedRun = settledError?.runId ?? (typeof payload.runId === 'string' ? payload.runId : undefined)
              setMessages(prev => [...prev, {
                role: 'system',
                text: note.text,
                timestamp: Date.now(),
                ...(failedRun ? { failedRun } : {}),
                ...(note.variant ? { variant: note.variant } : {}),
                ...(note.actions ? { actions: note.actions } : {}),
              }])
              // A Claude account at its limit, or refused (TASK-1260): the box
              // moves every Claude consumer to the next account and sends the
              // turn again; the chat says which of those happened.
              const forKey = sessionKeyRef.current
              void reportAnthropicChatFailure({
                errorMessage: payload.errorMessage,
                context: failureContext,
                sessionKey: forKey || null,
                message: turnsRef.current.resendable(payload.runId),
              }).then((answer) => {
                const line = describeChatSwap(answer, failureWordsRef.current)
                // Said in the conversation it happened in, or not at all.
                if (line && sessionKeyRef.current === forKey) setMessages(prev => [...prev, { role: 'system', text: line, timestamp: Date.now(), variant: 'notice' }])
              })
              // A model the provider no longer offers to this account: the box
              // moves the chat to the next newest one and sends the turn again.
              const notOffered = fallbackWatchRef.current.fromChatError(settledError?.runId ?? payload.runId, failureContext, payload.errorMessage)
              if (notOffered) reportModelFallbackFor(notOffered)
            }
          }
        }
      }
    }

    const onClose = (event?: CloseEvent) => {
      // Only the socket that is CURRENTLY installed may tear anything down or
      // reconnect, the rule ChatPopup keeps: a late close from one a newer
      // connect or the link's own close already let go of describes a
      // connection nobody is using.
      if (wsRef.current !== ws) return
      clearHandshakeTimer()
      wsRef.current = null
      if (ackedRunRef.current !== null && ackedRunRef.current === runIdRef.current) cutOffRunRef.current = { runId: ackedRunRef.current, key: sessionKeyRef.current }
      if (event?.code === SERVICE_RESTART_CLOSE_CODE && runIdRef.current) restartedRunsRef.current.add(runIdRef.current)
      setStatus('connecting')
      // Same reason as the reconnect path: a request still waiting on a socket
      // that has gone away has to be told, or it never settles.
      failPending('Not connected')
      // A socket that never got as far as a hello is a failed connect — unless
      // the box closed it for its session (4401, scripts/upgrade-session-watch.js).
      // Or refused it for one: the session gate answers an upgrade with a plain
      // 401, which a browser reports as a bare close, so a session that ran out
      // after ws-config was read reached the error panel and its Reconnect
      // instead of /login. Ask first; only a live session is a failed connect.
      // A sign-in the gateway refuses is said there too. A page that had been
      // connected tries again, but only after the long wait, as in ChatPopup.
      const refused = isRefusedSignInClose(event)
      // A page opened while the gateway starts keeps trying for some minutes, as ChatPopup does.
      if (!refused && !connectedOnceRef.current && startingRetriesRef.current < STARTING_MAX_RETRIES) {
        reconnectIfStillSignedIn()
        return
      }
      if ((refused || !connectedOnceRef.current) && !isSessionExpiredClose(event)) {
        void confirmSessionStillValid().then((live) => {
          if (!live || signedOutRef.current || unmountedRef.current || wsRef.current) return
          setStatus('error')
          setErrorMsg((refused && event?.reason) || 'Could not connect to gateway')
          if (!connectedOnceRef.current) return
          setRetryAhead(true)
          if (startingRetryTimerRef.current) clearTimeout(startingRetryTimerRef.current)
          startingRetryTimerRef.current = setTimeout(() => { void connectRef.current() }, AUTH_BACKOFF_DELAY)
        })
        return
      }
      // A live chat dropped, or a reconnect did not get through: with 4401, or over plain HTTP — where the box cuts
      // a lapsed session's socket — with no code at all. This page has no poll
      // of its own to hear the 401s the desktop hears, so it asks.
      reconnectIfStillSignedIn()
    }

    try {
      ws = new WebSocket(wsUrl)
    } catch {
      setStatus('error')
      setErrorMsg('WebSocket creation failed')
      return
    }
    wsRef.current = ws
    ws.onmessage = onMessage
    ws.onclose = onClose
    ws.onerror = () => {}
    // This attempt's own clock (TASK-1158). A gateway that is up answers the
    // connect frame at once — with a hello, or with the retryable boot refusal
    // handled above — so a handshake still open after this long is a socket
    // nobody is answering. It ends the way a refused first attempt ends: the
    // error and its Retry, instead of a spinner with no end. A page that was
    // connected tries again.
    handshakeTimerRef.current = setTimeout(() => {
      handshakeTimerRef.current = null
      if (unmountedRef.current || wsRef.current !== ws) return
      if (connectRequestId) pendingRef.current.delete(connectRequestId)
      ws.onclose = null
      ws.onmessage = null
      try { ws.close() } catch { /* already closing */ }
      wsRef.current = null
      failPending('Not connected')
      if (connectedOnceRef.current) { reconnectIfStillSignedIn(); return }
      setStatus('error')
      setErrorMsg('Could not connect to gateway')
    }, RESTORE_HANDSHAKE_TIMEOUT_MS)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Handed to the transport so `GatewayLink.open()` reaches the CURRENT connect.
  useEffect(() => { connectRef.current = connect }, [connect])

  // Looking at the page again, or the network coming back, ends the wait for
  // the next try — as in ChatPopup.
  useEffect(() => {
    if (!away || !caps.hasLiveConnection) return
    return watchForReturn((networkBack) => {
      if (!networkBack && !startingRetryTimerRef.current) return
      startingRetriesRef.current = 0
      const stale = wsRef.current
      wsRef.current = null
      stale?.close()
      void connect()
    })
  }, [away, caps.hasLiveConnection, connect])

  /**
   * Stage the picked or pasted files ON THE BOX and keep only what a turn can
   * name.
   *
   * Deliberately not the Files API: the turn puts the returned absolute path in
   * the message, and each harness only reads media from its own allowlist of
   * roots — `/setup-api/chat/attachments` writes under the one both of them
   * read (harness/media-root.ts). The refusals, the classification and the
   * thumbnails are the mascot chat's own module, so the two surfaces cannot
   * disagree about what this box will accept.
   */
  const uploadGenerationRef = useRef(0)
  const stageFiles = useCallback((files: File[]) => {
    if (files.length === 0) return
    // A new attempt clears the previous complaint: a stale error above a strip
    // that now holds a good attachment reads as "this one failed too".
    setAttachmentError(null)
    // What this box can actually pass to the model, decided BEFORE the upload.
    // A document staged on a harness with no way to show it to the model would
    // sit on the customer's disk and be named in a turn nobody could read it
    // from.
    const { accepted, refused } = partitionAttachments(files, caps)
    if (refused.length > 0) {
      setAttachmentError({ reason: refusalReason(refused[0]), detail: null, file: refused[0].name || '' })
    }
    if (accepted.length === 0) return
    const stampBase = Date.now()
    // Which composer these uploads belong to. Unmounting bumps it, so a request
    // that resolves afterwards releases its thumbnail and drops instead of
    // pushing state into a tree that is gone.
    const generation = uploadGenerationRef.current
    const isCurrent = () => uploadGenerationRef.current === generation
    void Promise.all(accepted.map(async (file, idx) => {
      // Clipboard images arrive as the generic "image.png"; stamp them so a
      // burst of pastes in the same millisecond cannot collide on disk.
      const isGeneric = !file.name || file.name === 'image.png' || file.name === 'image.jpeg'
      const filename = isGeneric
        ? `paste-${stampBase}-${idx}.${file.type.split('/')[1] || 'png'}`
        : file.name
      const formData = new FormData()
      formData.append('file', file, filename)
      // Minted before the request so the thumbnail is ready the moment the box
      // answers, and released on every path that does not hand it to the strip —
      // an object URL created and dropped pins the whole Blob for the life of
      // the document.
      const previewUrl = createPreviewUrl(file)
      const fail = (status: number | undefined, payload: unknown) => {
        revokePreviews([{ previewUrl }])
        if (!isCurrent()) return
        setAttachmentError({ ...classifyStagingFailure(status, payload), file: filename })
      }
      const chip = beginUpload(filename, 'file')
      try {
        const res = await fetch('/setup-api/chat/attachments', { method: 'POST', body: formData })
        const json = await res.json().catch(() => ({} as { name?: string; path?: string }))
        if (!res.ok) {
          fail(res.status, json)
          return
        }
        // Only a non-empty string is a path. The route is ours, but a 200
        // carrying `{ path: {} }` would otherwise reach the strip and send
        // `[object Object]` as the file the agent should open.
        const absPath = typeof json.path === 'string' ? json.path.trim() : ''
        if (!absPath) {
          // A 200 with no path is the box misbehaving, not the file: staging
          // "succeeded" and produced nothing for the agent to open.
          fail(500, json)
          return
        }
        if (!isCurrent()) {
          // Landed after this composer went away: the staged copy stays on the
          // box, but nothing is resurrected and no Blob is left pinned.
          revokePreviews([{ previewUrl }])
          return
        }
        const name = typeof json.name === 'string' && json.name.trim() ? json.name : filename
        setPendingAttachments(prev => [...prev, { name, path: absPath, type: file.type, previewUrl }])
      } catch (err) {
        console.error('[chat] upload failed:', err)
        // No status: the request never completed, which is the box's problem
        // rather than the file's. The thrown error itself is never shown — it
        // can carry the request URL.
        fail(undefined, null)
      } finally {
        chip.end()
      }
    }))
  }, [caps, beginUpload])

  // Files and whole folders dragged onto the chat — the mascot chat's own
  // drop, shared through use-chat-drop so the two surfaces take the same drop.
  const addFolderAttachment = useCallback((folder: ChatAttachment) => {
    setPendingAttachments(prev => [...prev, folder])
  }, [])
  const drop = useChatFileDrop({
    enabled: canWrite && (caps.canAttachImages || caps.canAttachDocuments),
    caps,
    stageFiles,
    onFolderStaged: addFolderAttachment,
    onError: setAttachmentError,
    generationRef: uploadGenerationRef,
    tracker: uploadTracker,
  })

  // <input type=file> change handler.
  const handleFileSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (!files || files.length === 0) return
    stageFiles(Array.from(files))
    e.target.value = ''
  }, [stageFiles])

  const handlePaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    // The SAME gate the attach button carries, and it has to be here too: with
    // only the button hidden, Ctrl+V was still a way in — and a box that cannot
    // pass the picture to the model would draw the screenshot into the
    // customer's own bubble and then answer without ever having looked at it.
    //
    // Only the IMAGE is refused; nothing is preventDefault-ed on that path, so a
    // paste that also carries text still pastes its text as usual.
    if (!caps.canAttachImages) return
    const imageFiles = extractImageFilesFromClipboard(e)
    if (imageFiles.length === 0) return
    e.preventDefault()
    stageFiles(imageFiles)
  }, [caps.canAttachImages, stageFiles])

  // Takes the ATTACHMENT, not its index, and revokes OUTSIDE the updater.
  //
  // React may invoke an updater more than once or abandon an invocation, so a
  // revoke inside one can release a thumbnail whose attachment stays committed —
  // and the strip renders `previewUrl` directly, so that is a dead picture beside
  // a file that is still attached. `revokePreviews` being idempotent does not
  // help: the hazard is revoking too EARLY, not twice. Identity rather than
  // position for the same reason `key` uses it — the staging route stamps a
  // unique name per file — so two quick removals cannot take each other's entry.
  const removePendingAttachment = useCallback((gone: ChatAttachment) => {
    revokePreviews([gone])
    setPendingAttachments(prev => prev.filter(a => a.path !== gone.path))
  }, [])

  // Release every thumbnail when the surface goes away: an object URL pins the
  // whole Blob until it is revoked, and on an 8 GB box that is the budget. The
  // ref mirrors the state because an unmount effect with `[]` deps closes over
  // the first render's empty array.
  const pendingAttachmentsRef = useRef<ChatAttachment[]>([])
  useEffect(() => { pendingAttachmentsRef.current = pendingAttachments }, [pendingAttachments])
  useEffect(() => () => {
    // Bumped as well as revoked: an upload still in flight is not in the ref
    // yet, so revoking the list alone would let the late completion keep its
    // object URL and hand it to a setState on a component that is gone.
    uploadGenerationRef.current += 1
    revokePreviews(pendingAttachmentsRef.current)
  }, [])

  /**
   * Send one turn, and put whatever comes back on screen.
   *
   * Through the ADAPTER rather than `wsRequest('chat.send', …)`, which is the
   * whole point of this change: the gateway ACKNOWLEDGES a turn and answers it
   * on its event stream, while a harness with no socket resolves here with the
   * finished reply. `acknowledgedOnly` says which, so neither edition has to be
   * named.
   */
  const dispatchSend = useCallback(async (
    text: string,
    attachments: readonly ChatAttachment[],
    idempotencyKey: string,
    // Follow the turn the box is already running instead of sending one.
    attach = false,
    /** A held turn that goes out again. */
    heldFor?: { sent?: boolean; tries?: number },
  ) => {
    const transport = adapterRef.current
    if (!attach) turnsRef.current.remember(idempotencyKey, text, attachments.length > 0)
    // The owner is in the main conversation now, on this page: the phone (or
    // the desktop) they pick up next opens it (TASK-1364). Best effort.
    if (!attach) void fetch(CHAT_TABS_ROUTE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activity: { key: null } }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => { /* an older box, or offline: nothing changes here */ })
    let result: TurnResult | null
    try {
      // A gateway that is still starting (every restart, a network switch's
      // included) refuses `chat.send` with its retryable startup refusal: wait
      // it out under "Starting up, one moment…" and send again, under the same
      // idempotency key, rather than show the owner that refusal.
      const startingWait = new AbortController()
      startingWaitRef.current = startingWait
      const onEvent = (event: TurnEvent) => {
        // A run that has already ended — Stop, or a late frame after the final —
        // must not reopen the caret, so a delta only paints while this run is
        // still the live one.
        if (event.kind === 'delta' && runIdRef.current === idempotencyKey) {
          applyStreaming(event.text)
        } else if (event.kind === 'tool' && runIdRef.current === idempotencyKey) {
          // The same pills the gateway's own `agent` events already feed.
          // `applyToolEvent` reads `toolCallId`, so the transport's stable `id`
          // is handed over under that name, and `detail` (a shell step's
          // command) is what names the app the step reached.
          applyToolEvent({ toolCallId: event.id, name: event.name, phase: event.phase, detail: event.detail, status: event.status })
          if (isCodingAgentTool(event.name)) (isCodingStartTool(event.name) ? nudgeCodingCards : refreshCodingCards)()
          if (isClawdleTool(event.name)) nudgeClawdleCards()
        } else if (event.kind === 'clarify' && runIdRef.current === idempotencyKey) {
          // Hermes parked on a question: one card per request id, so a replay
          // folds into the card on screen.
          setClarifies(prev => upsertClarifyCard(prev, event))
          holdClarify(sessionKeyRef.current, idempotencyKey, event)
        } else if (event.kind === 'clarifyExpire') {
          // Not gated on the run: an expiry may arrive after everything else.
          setClarifies(prev => expireClarifyCard(prev, event.requestId))
          dropHeldClarifies({ requestId: event.requestId })
        }
      }
      // A trial ClawBox's claim may still be setting up ClawBox AI (TASK-3377):
      // hold the message under "Getting ClawBox AI ready…" and send it once,
      // when that is done; a wait that runs out says so instead. Stop ends it.
      if (!attach && trialRef.current) {
        try {
          await waitForTrialClawai(true, {
            signal: startingWait.signal,
            onWaiting: () => { if (runIdRef.current === idempotencyKey) setClawaiGettingReady(true) },
          })
        } catch (err) {
          if (startingWaitRef.current === startingWait) startingWaitRef.current = null
          throw err instanceof Error && err.name === 'AbortError' ? new HarnessError('aborted', 'Stopped.') : err
        } finally {
          setClawaiGettingReady(false)
        }
      }
      result = await (attach
        ? (transport.attachLiveTurn?.(onEvent) ?? Promise.resolve(null))
        : retryWhileAgentStarting(() => transport.sendTurn({
        // The owner's words, verbatim. The adapter owns the empty-text case —
        // the gateway's is "(file attached)" — and an English sentence invented
        // here would be stored as the owner's own message on both editions, read
        // back into their bubble after a refresh, and asked about a PDF as
        // though it were a picture.
        text,
        attachments,
        idempotencyKey,
      }, onEvent), {
        signal: startingWait.signal,
        onWaiting: () => { if (runIdRef.current === idempotencyKey) setStartingUp(true) },
        admissionEnded: transport.capabilities.hasLiveConnection && canResendUnacknowledged(text, attachments),
      }).catch((err: unknown) => {
        // Stop during the wait: the turn was never taken, and must not be sent later.
        throw err instanceof Error && err.name === 'AbortError' ? new HarnessError('aborted', 'Stopped.') : err
      })).finally(() => {
        // A clarify is a question the turn was parked on: it ends with it.
        setClarifies(prev => (prev.length === 0 ? prev : []))
        dropHeldClarifies({ runId: idempotencyKey })
        setStartingUp(false)
        if (startingWaitRef.current === startingWait) startingWaitRef.current = null
      })
    } catch (err) {
      // The connection went away under the send: it goes out again under the
      // SAME key once the page is back, and a key starts one turn. So does one
      // the gateway refused on its way down for a restart.
      const again = attach ? null : heldAfter(err, text, transport.capabilities.hasLiveConnection, attachments)
      const tries = heldFor?.tries ?? 0
      if (again && tries < MAX_RESENDS) {
        const held: (typeof pendingSendsRef.current)[number] = {
          text, attachments: [...attachments], idempotencyKey,
          sent: again === 'drop' || heldFor?.sent, tries: tries + 1,
          ...(again === 'refused' ? { refusedOn: wsRef.current } : {}),
        }
        pendingSendsRef.current.push(held)
        if (again === 'refused') {
          if (runIdRef.current === idempotencyKey) setStartingUp(true)
          setTimeout(() => { held.refusedOn = undefined; setHeldSends(n => n + 1) }, RESTART_WAIT_MS)
        }
        setHeldSends(n => n + 1)
        return
      }
      // The box took it and the restart cancelled it, or it is a command whose
      // answer the restart cut off: it may have run, so it is not sent again.
      if (isInputCancelledRefusal(err)) restartedRunsRef.current.add(idempotencyKey)
      // Nor is any other answer to a send a restart is known to have cut.
      const interrupted = !again && restartedRunsRef.current.has(idempotencyKey)
      // A Stop is not a failure and must never become a red bubble. Never render
      // a harness's own error text either: it is written for an operator reading
      // a log and has carried an absolute device path and a session UUID into
      // the customer's transcript (TASK-440).
      const failure = err instanceof HarnessError && err.code === 'aborted'
        ? undefined
        : err instanceof TrialClawaiNotReadyError
          ? TRIAL_CLAWAI_NOT_READY_TEXT
          : again
          ? undeliveredText(1)
          : describeChatFailure(err instanceof Error ? err.message : undefined, undefined, {
              ...failureWordsRef.current,
              // What the Hermes route says the turn ran on.
              ...(err instanceof HarnessError && err.cause ? { failedOn: err.cause } : {}),
            })
      // What the box managed to write is the OWNER'S. Read, clear, THEN append,
      // all outside any updater, and before the failure line so the answer stays
      // above it. Only a harness that streams on this promise ever arrives here
      // with a non-empty buffer — on the gateway the socket's own terminal event
      // owns it — which is how the same Stop used to keep the partial reply on
      // one edition and lose it on the other (TASK-721).
      const kept = dropUnfinishedDirective(streamingRef.current)
      applyStreaming('')
      // A follow that failed (the turn ended, the box would not say) is not a
      // turn this page sent: end it quietly, the next read shows the answer.
      if (attach && failure) {
        clearToolCalls()
        setSending(false)
        runIdRef.current = null
        return
      }
      if (kept.trim() && !isSentinel(streamingEmailRefsText(kept))) {
        setMessages(prev => [...prev, { role: 'assistant', text: kept, timestamp: Date.now() }])
      }
      clearToolCalls()
      setSending(false)
      runIdRef.current = null
      if (!failure) {
        // The owner pressed Stop; the Hermes route records the same marker.
        setMessages(prev => [...prev, { role: 'system', text: 'Stopped.', timestamp: Date.now(), variant: 'stopped' }])
        return
      }
      setMessages(prev => [...prev, interrupted ? endedRunNote(idempotencyKey) : { role: 'system', text: failure, timestamp: Date.now() }])
      return
    }
    // Nothing was running after all (the follow found no turn): end quietly;
    // the transcript shows the answer on its next read.
    if (!result) {
      applyStreaming('')
      clearToolCalls()
      setSending(false)
      runIdRef.current = null
      return
    }
    // The gateway answers on its event stream; that handler paints the reply and
    // ends the run, exactly as it always did.
    if (result.acknowledgedOnly) {
      if (runIdRef.current === idempotencyKey) ackedRunRef.current = idempotencyKey
      // It runs now: whatever the restart cut was an earlier try.
      if (!result.settled) restartedRunsRef.current.delete(idempotencyKey)
      // Sent again after a drop, and it had ended already: no event is coming,
      // and the conversation says how it ended.
      if (result.settled) {
        const run = { runId: idempotencyKey, key: sessionKeyRef.current, ended: true }
        cutOffRunRef.current = run
        void loadHistory().then(() => endMissedRunRef.current(run))
      }
      return
    }
    const images = [...(result.media ?? [])]
    const audio = boundedAudio([...(result.audio ?? [])])
    // A protocol sentinel is machinery, never an answer — the same check the
    // gateway's `final` branch makes on the way into state. Its OTHER
    // suppression, a bare "Sent.", is deliberately NOT made here: that is the
    // gateway's delivery-mirror ack, and on a harness that answers on this
    // promise the same word is just as likely to be the agent telling the owner
    // their mail went out.
    if (!isSentinel(result.text)) {
      // A reply that is nothing BUT a picture or a clip is still a real answer;
      // one that is nothing at all says so, in the mascot chat's own words.
      const hasMedia = images.length > 0 || audio.length > 0
      appendAssistantReply(result.text || (hasMedia ? '' : '(no response)'), images, audio, {
        ...(result.reasoning ? { reasoning: result.reasoning } : {}),
        ...(result.toolCalls?.length ? { toolCalls: [...result.toolCalls] } : {}),
        ...(result.model ? { model: result.model } : {}),
        ...(result.provider ? { provider: result.provider } : {}),
      })
      if (result.text) setFinishedTurn({ sessionKey: sessionKeyRef.current, answerId: String(result.answeredAt ?? '') })
      // Hermes settles the turn here, so its fallback is said here too (TASK-2522).
      const fallbackNote = describeFallbackReply(result.fallback ?? {})
      if (fallbackNote) setMessages(prev => [...prev, { role: 'system', text: fallbackNote, timestamp: Date.now() }])
    }
    applyStreaming('')
    clearToolCalls()
    setSending(false)
    runIdRef.current = null
  }, [applyStreaming, applyToolEvent, clearToolCalls, appendAssistantReply, nudgeCodingCards, refreshCodingCards, nudgeClawdleCards, loadHistory, endedRunNote])

  // End a run whose last event this page missed: its answer is in the
  // transcript, or what had already been streamed stays — see ChatPopup.
  const endMissedRun = useCallback((run: CutOffRun, last?: ChatMessage['role']) => {
    if (runIdRef.current !== run.runId) return
    const kept = dropUnfinishedDirective(streamingRef.current)
    const media = splitAssistantMedia(kept)
    const partial: ChatMessage | null = (media.text.trim() || media.images.length > 0 || media.audio.length > 0 || media.files.length > 0) && !isSentinel(streamingEmailRefsText(media.text))
      ? {
          role: 'assistant',
          text: prettifyAssistantText(media.text),
          timestamp: Date.now(),
          images: media.images,
          audio: boundedAudio(media.audio),
          ...(media.files.length ? { files: boundedFiles(media.files) } : {}),
          unconfirmed: true,
        }
      : null
    // A gateway keeps no line of a turn that ended without an answer: this page says it.
    if (caps.hasLiveConnection && (last || run.ended)) {
      setMessages(prev => withMissedTurnEnd<ChatMessage>(prev, partial, endedRunNote(run.runId), restartedRunsRef.current.has(run.runId)))
    } else if (last !== 'assistant' && partial) setMessages(prev => [...prev, partial])
    if (last === 'user' && run.ended && !caps.hasLiveConnection) {
      setMessages(prev => [...prev, { role: 'system', text: describeChatFailure(CUT_OFF_REPLY, undefined, failureWordsRef.current), timestamp: Date.now(), failedRun: run.runId }])
    }
    applyStreaming('')
    clearToolCalls()
    setSending(false)
    runIdRef.current = null
  }, [caps.hasLiveConnection, applyStreaming, clearToolCalls, endedRunNote])
  useEffect(() => { endMissedRunRef.current = endMissedRun }, [endMissedRun])

  // Only while this page has no run of its own: a second follower would paint
  // the answer twice.
  useEffect(() => {
    attachTurnRef.current = () => {
      if (!adapterRef.current.attachLiveTurn || runIdRef.current) return
      const runKey = uuid()
      runIdRef.current = runKey
      setSending(true)
      applyStreaming('')
      void dispatchSend('', [], runKey, true)
    }
  }, [dispatchSend, applyStreaming])

  const sendTurn = useCallback(async (text: string, staged: ChatAttachment[]) => {
    // A new prompt: the reply still speaking stops; its bubble keeps the clip.
    stopSpokenReply()

    // Pictures and sound render in the bubble; everything else keeps a 📎 line, because a
    // document has nothing to show and a caption alone would refer to nothing.
    //
    // Tested on the STAGED PATH rather than on the browser's MIME type, so the
    // bubble drawn now and the one rebuilt from history after a refresh make the
    // same decision — and through `mediaUrl`, the same session-gated ref the
    // shared projection produces, so the picture survives the reload that an
    // object URL would not.
    const images = staged.filter(a => isImageMedia(a.path)).map(a => mediaUrl(a.path))
    const audio = ownAudio(staged.map(a => a.path))
    const fileNames = staged
      .filter(a => !isImageMedia(a.path) && !isAudioMedia(a.path))
      .map(a => `📎 ${a.name}`)
      .join('\n')
    // No caption invented for a picture-only turn: the bubble draws the picture,
    // which is the message, and the mascot chat says nothing there either.
    const displayText = [fileNames, text].filter(Boolean).join('\n')
    // Stamped onto the bubble as well as the request: it is how a history
    // read recognises the server's copy of this exact turn.
    const idempotencyKey = uuid()
    setMessages(prev => [...prev, {
      role: 'user',
      text: displayText,
      timestamp: Date.now(),
      images,
      ...(audio.length ? { audio } : {}),
      idempotencyKey,
    }])
    // The owner's own words: shown, and the reply to them followed, wherever
    // they had scrolled to.
    scrollToBottom()
    setSending(true)
    applyStreaming('')

    runIdRef.current = idempotencyKey

    // Queue ONLY where there is a connection that can be down. The user's
    // message is already in `messages`, so the chat looks responsive while the
    // handshake finishes. A harness with no socket is never "not connected yet",
    // so parking its turns here would hold them for ever waiting on a status
    // change that has already happened — unless it lost the box itself.
    if ((caps.hasLiveConnection && status !== 'connected') || away) {
      pendingSendsRef.current.push({ text, attachments: staged, idempotencyKey })
      return
    }

    await dispatchSend(text, staged, idempotencyKey)
  }, [caps.hasLiveConnection, status, away, dispatchSend, applyStreaming, scrollToBottom])

  const sendMessage = useCallback(async ({ textOnly = false } = {}) => {
    const text = input.trim()
    // A message another app handed over leaves the owner's files on the strip, as in the mascot chat.
    const staged = textOnly ? [] : [...pendingAttachments]
    if (!text && staged.length === 0) return
    // Parked on a question, the turn would hold this message for its whole
    // window: take the question back first, then send (TASK-3977). Refused, the
    // card stays answerable and the words stay in the composer.
    if (openQuestion) {
      if (openQuestion.busy || withdrawingRef.current) return
      const { id } = openQuestion
      withdrawingRef.current = true
      setWithdrawing(true)
      // A message handed over meanwhile took the composer: these words go back in front of it, and neither goes by itself.
      const keepWords = () => {
        if (!handoffPendingRef.current) return
        handoffPendingRef.current = false
        setInput(prev => [text, prev].filter(Boolean).join('\n\n'))
      }
      setQuestions(prev => markQuestionBusy(prev, id))
      try {
        await withdrawQuestion(wsRequest, openQuestion, sessionKeyRef.current)
        setQuestions(prev => prev.filter(card => card.id !== id))
      } catch (err) {
        setQuestions(prev => questionsAfterResolve(prev, id, err instanceof Error ? err : new Error('failed')))
        keepWords()
        return
      } finally {
        withdrawingRef.current = false
        setWithdrawing(false)
      }
      // Its turn could not be stopped: it holds the composer, as any other does.
      if (runIdRef.current) return keepWords()
    } else if (sending || withdrawingRef.current) return
    // Only what is sent: more may have been added while a question was taken
    // back, and a message handed over meanwhile has replaced it whole.
    const handedOver = handoffPendingRef.current
    setInput(prev => (!handedOver && prev.startsWith(input) ? prev.slice(input.length) : prev))
    setPendingAttachments(prev => prev.filter(a => !staged.includes(a)))
    setAttachmentError(null)
    // Safe here and not later: a thumbnail is only ever rendered by the composer
    // strip, which this send has just emptied — the bubble draws the box's own
    // media ref.
    revokePreviews(staged)
    await sendTurn(text, staged)
  }, [input, sending, openQuestion, wsRequest, pendingAttachments, sendTurn])

  const keepMessage = useKeptMessage({
    ready: status === 'connected' && !sending && !openQuestion && !withdrawing && (questionsRead || !caps.hasLiveConnection),
    opening: (!everConnected && status === 'connecting') || (status === 'connected' && !questionsRead && caps.hasLiveConnection),
    input,
    setInput,
    send: useCallback((text: string) => { void sendTurn(text, []) }, [sendTurn]),
  })
  // What Settings on its own page asked for (askInChat).
  useEffect(() => {
    const asked = takeAskedInChat()
    if (asked) keepMessage(asked)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The Create card — and the Coding Agent app's hand-off buttons — send
  // their one message through CHAT_MESSAGE_EVENT, the way the mascot chat
  // takes it: into the composer, then sent on the render that sees it there
  // (sendMessage reads the composer). This page had no listener, so a card
  // here composed a message nobody sent.
  useEffect(() => {
    const onMessage = (e: Event) => {
      const { text, keep } = (e as CustomEvent<ChatMessageDetail>).detail ?? {}
      if (typeof text !== 'string' || !text.trim()) return
      if (keep) return keepMessage(text.trim())
      handoffPendingRef.current = true
      setInput(text)
    }
    window.addEventListener(CHAT_MESSAGE_EVENT, onMessage)
    return () => window.removeEventListener(CHAT_MESSAGE_EVENT, onMessage)
  }, [keepMessage])

  // A file handed over already staged (Clawdle's Ask in chat, CHAT_ATTACH_EVENT):
  // into this composer's attachments, unsent, the composer focused — or the
  // composer's refusal line where this harness cannot take it.
  useEffect(() => {
    const onAttach = (e: Event) => {
      const file = (e as CustomEvent<ChatAttachDetail>).detail
      if (!file || typeof file.path !== 'string' || !file.path) return
      const picture = file.type.startsWith('image/')
      if (picture ? !caps.canAttachImages : !caps.canAttachDocuments) {
        setAttachmentError({ reason: picture ? 'noPictures' : 'imagesOnly', detail: null, file: file.name })
      } else {
        setAttachmentError(null)
        // Made outside the updater: React may run that twice, and a URL from the discarded run is never revoked.
        const previewUrl = file.preview ? createPreviewUrl(file.preview) : undefined
        setPendingAttachments(prev => [...prev, { name: file.name, path: file.path, type: file.type, previewUrl }])
      }
      setTimeout(() => inputRef.current?.focus(), 50)
    }
    window.addEventListener(CHAT_ATTACH_EVENT, onAttach)
    return () => window.removeEventListener(CHAT_ATTACH_EVENT, onAttach)
  }, [caps.canAttachImages, caps.canAttachDocuments])
  useEffect(() => {
    // One that came while a question is being taken back waits for that send.
    if (!handoffPendingRef.current || !input.trim() || withdrawing) return
    handoffPendingRef.current = false
    void sendMessage({ textOnly: true })
  }, [input, withdrawing, sendMessage])

  // Drain queued sends on connect; flush them as system errors on error.
  // Sequential dispatch preserves user-typed order — chat.send acks fast
  // (per OpenClaw docs the response streams asynchronously), but firing
  // in parallel risks the gateway processing them out of order or
  // collapsing distinct turns.
  useEffect(() => {
    if (status === 'connected') {
      // A socket on its way out would only drop them again; the next hello comes back here.
      if (caps.hasLiveConnection && wsRef.current?.readyState !== WebSocket.OPEN) return
      for (const [turnId, sessionKey] of stoppedAwayRef.current) {
        if (sessionKey === null) continue
        // Owed until the box has it: a drop under this one is followed by another hello.
        void adapter.abortTurn({ sessionKey, turnId }).then(() => { stoppedAwayRef.current.set(turnId, null) }, () => {})
      }
      // One this gateway refused on its way down waits for the next hello.
      const queue = pendingSendsRef.current.filter(q => !q.refusedOn || q.refusedOn !== wsRef.current)
      pendingSendsRef.current = pendingSendsRef.current.filter(q => !queue.includes(q))
      void (async () => {
        for (const q of queue) {
          await dispatchSend(q.text, q.attachments, q.idempotencyKey, false, q)
        }
      })()
    } else if (status === 'error' && !retryAhead && pendingSendsRef.current.length > 0) {
      const dropped = pendingSendsRef.current.length
      // The one on screen is waiting for no answer any more.
      if (pendingSendsRef.current.some(q => q.idempotencyKey === runIdRef.current)) {
        setSending(false)
        setStartingUp(false)
        runIdRef.current = null
      }
      pendingSendsRef.current = []
      setMessages(msgs => [...msgs, {
        role: 'system',
        text: undeliveredText(dropped),
        timestamp: Date.now(),
      }])
    }
  }, [status, retryAhead, heldSends, dispatchSend, adapter, caps.hasLiveConnection])

  const abort = useCallback(async () => {
    // Best effort, as it has always been: a Stop that cannot be delivered leaves
    // the run to finish on its own. Through the adapter so Stop reaches the turn
    // whichever harness is running it — on the gateway a `chat.abort`, on a
    // harness that answers on a promise the fetch that carries it.
    // A send still waiting for the gateway to finish starting is not sent at all.
    startingWaitRef.current?.abort()
    // Nor is one held for the connection. A turn the box may be running already
    // is stopped here now, and there once it can be told.
    const runId = runIdRef.current
    const held = pendingSendsRef.current.find(q => q.idempotencyKey === runId)
    if (runId && (held || ((away || retryAhead) && ackedRunRef.current === runId))) {
      pendingSendsRef.current = pendingSendsRef.current.filter(q => q !== held)
      if (!held || held.sent) stoppedAwayRef.current.set(runId, sessionKeyRef.current)
      setStartingUp(false)
      endMissedRunRef.current({ runId, key: sessionKeyRef.current })
      setMessages(prev => [...prev, { role: 'system', text: 'Stopped.', timestamp: Date.now(), variant: 'stopped' }])
      return
    }
    if (!adapterRef.current.capabilities.canAbortTurn) return
    await adapterRef.current.abortTurn()
  }, [away, retryAhead])

  // "Call your assistant" (ChatCall.tsx), as the desktop's chat has it. Without
  // a live connection this page is always on the person's own main thread.
  const chatCall = useChatCall({
    mayCall: mayCallFrom(viewer, chatUser),
    isOwner: viewer?.isOwner === true && chatUser === null,
    ready: harnessLoaded && status === 'connected',
    activeKey: caps.hasLiveConnection ? boundSessionKey : defaultTranscriptKeyFor(chatUser ? { username: chatUser, isOwner: false } : null),
    messages,
    adapter,
    sessionKey: () => sessionKeyRef.current,
    // This page shows no other.
    isMain: () => true,
    socket: () => wsRef.current,
    request: wsRequest,
    reload: () => { void loadHistory() },
    scrollToBottom,
    openToAnswer: alreadyOpen,
  })

  // Bring the transport up, GATED ON THE HARNESS RESOLVING. Connecting before
  // that is exactly what opened a gateway socket on a box that runs no gateway.
  useEffect(() => {
    if (!harnessLoaded) return
    // No hello will name a main session on a harness with no live connection:
    // the box's own transcript store is the thread. Bound before the replay
    // below reads it, and to the SAME key the mascot chat binds, so the two
    // surfaces show one conversation the way they already do on the gateway's
    // `mainSessionKey`.
    if (!caps.hasLiveConnection) sessionKeyRef.current = defaultTranscriptKeyFor(chatUser ? { username: chatUser, isOwner: false } : null)
    void adapter.connect()
  }, [adapter, harnessLoaded, caps.hasLiveConnection, chatUser])

  // Replay the stored conversation on a harness that has no handshake to hang it
  // on. The gateway path bootstraps its history the moment auth resolves — there
  // IS a moment there, and the socket handler owns it; a harness whose
  // `connect()` resolves immediately has none, so the only thing left that means
  // "the customer is looking at this" is this page being mounted with a harness
  // resolved. Once per resolved harness.
  const replayedRef = useRef(false)
  useEffect(() => {
    if (!harnessLoaded) return
    if (caps.hasLiveConnection || !caps.canListHistory) return
    if (replayedRef.current) return
    replayedRef.current = true
    // The same bounded restore the socket runs on its hello.
    void loadHistory({ restore: true })
  }, [harnessLoaded, caps.hasLiveConnection, caps.canListHistory, loadHistory])
  // …again when the box is back after it was away, which no hello says here.
  const wasAwayRef = useRef(false)
  useEffect(() => {
    if (away) { wasAwayRef.current = true; return }
    if (!wasAwayRef.current || status !== 'connected') return
    wasAwayRef.current = false
    if (caps.hasLiveConnection || !caps.canListHistory) return
    setRestoreState(null)
    void loadHistory({ restore: true })
  }, [away, status, caps.hasLiveConnection, caps.canListHistory, loadHistory])

  // A harness with no live connection pushes nothing, so a turn sent from the
  // phone stayed off this page until a reload. Re-read when the owner comes
  // back to the window and on a short tick while it is visible — never under a
  // turn of this page's own or a restore (TASK-1364; the mascot chat does the
  // same). The gateway pushes `session.message` instead (above).
  const sendingRef = useRef(false)
  useEffect(() => { sendingRef.current = sending }, [sending])
  useEffect(() => {
    if (!harnessLoaded || caps.hasLiveConnection || !caps.canListHistory) return
    // One read at a time: on a slow box the tick, a focus and a visibility
    // change can all land inside one read, and an older answer settling last
    // would paint over a newer transcript.
    let inFlight = false
    const read = (change?: { moved: boolean }) => {
      if (inFlight || document.visibilityState !== 'visible' || !replayedRef.current) return
      if (sendingRef.current || restoreAbortRef.current) return
      inFlight = true
      return loadHistory({ change }).finally(() => { inFlight = false })
    }
    const refresh = () => { void read() }
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    // Slower while the transcript stands still, back to the base the moment
    // it moves (nextTranscriptRefreshMs, TASK-3060) — decided once the beat's
    // own read has answered, as the mascot chat does.
    let wait = TRANSCRIPT_REFRESH_MS
    let seen = messagesRef.current
    let tick: ReturnType<typeof setTimeout> | null = null
    let stopped = false
    const beat = async () => {
      tick = null
      const change = { moved: false }
      try { await read(change) } catch { /* loadHistory reports its own failures */ }
      if (stopped) return
      wait = nextTranscriptRefreshMs(wait, change.moved || messagesRef.current !== seen)
      seen = messagesRef.current
      tick = setTimeout(() => { void beat() }, wait)
    }
    tick = setTimeout(() => { void beat() }, TRANSCRIPT_REFRESH_MS)
    return () => {
      stopped = true
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('focus', refresh)
      if (tick) clearTimeout(tick)
    }
  }, [harnessLoaded, caps.hasLiveConnection, caps.canListHistory, loadHistory])

  // The read the suppressed pushes owe, paid once.
  //
  // Coming back to this tab is the first moment the appends that landed while
  // it was hidden can be seen, so ONE read carries all of them — a
  // `chat.history` per push, for a page in the background, was the cost this
  // replaces. The effect above serves a harness with no socket at all; this one
  // serves the gateway's pushes, and the two cannot both be owed on one box
  // (`isAckOnly` and `session.message` are socket events).
  useEffect(() => {
    if (!caps.canListHistory) return
    const catchUp = () => {
      if (!historyCatchUpOwedRef.current) return
      // Re-owed, not lost: a hidden tab is temporary.
      if (document.visibilityState !== 'visible') return
      historyCatchUpOwedRef.current = false
      void loadHistory()
    }
    catchUp()
    document.addEventListener('visibilitychange', catchUp)
    window.addEventListener('focus', catchUp)
    return () => {
      document.removeEventListener('visibilitychange', catchUp)
      window.removeEventListener('focus', catchUp)
    }
  }, [caps.canListHistory, loadHistory])

  // Tear down on unmount, and only on unmount: `connect` is memoised with no
  // dependencies, so this is where the socket and the deferred refetch were
  // always released.
  useEffect(() => {
    // Set on every mount, not only declared once: React 19's StrictMode mounts,
    // unmounts and mounts again, and a flag only ever set to true would leave
    // the remounted component believing it was gone.
    unmountedRef.current = false
    return () => {
      // The adapter's own teardown — the gateway's closes the socket and rejects
      // what was waiting on it; a harness that answers on a promise aborts the
      // turn it was running. The direct close stays beside it because the socket
      // is this component's to own whatever the adapter turns out to be.
      unmountedRef.current = true
      // Before the disconnect below rejects the read it is waiting on.
      restoreAbortRef.current?.abort()
      if (handshakeTimerRef.current) clearTimeout(handshakeTimerRef.current)
      handshakeTimerRef.current = null
      adapterRef.current.disconnect()
      wsRef.current?.close()
      wsRef.current = null
      if (ackOnlyHistoryTimerRef.current !== null) {
        window.clearTimeout(ackOnlyHistoryTimerRef.current)
        ackOnlyHistoryTimerRef.current = null
      }
      cancelTranscriptReconcile(transcriptReconcileTimerRef)
      // The starting-retry ladder: cleared only by the NEXT retry until now, so
      // a window closed inside the three-second wait went on reconnecting.
      if (startingRetryTimerRef.current !== null) {
        clearTimeout(startingRetryTimerRef.current)
        startingRetryTimerRef.current = null
      }
    }
  }, [])

  // Focus input when connected — on a big screen with a mouse only. On a phone
  // or a touch screen a focused input is an open soft keyboard, and the chat
  // jumped up under one before the owner had touched anything (and again on
  // every reconnect); there the keyboard waits for a tap on the input.
  useEffect(() => {
    if (status !== 'connected') return
    if (!shouldAutoFocusChatInput(readChatFirstEnvironment(window))) return
    setTimeout(() => inputRef.current?.focus(), 100)
  }, [status])



  // Notify parent of thinking state
  useEffect(() => { onThinkingChange?.(sending) }, [sending, onThinkingChange])

  // A picture IS a message: the bubble draws it and no caption is invented for
  // it, so the Send button has to agree or the camera button leads nowhere on the
  // one client this page documents as its own — a phone, whose soft keyboard
  // Enter often inserts a newline instead of sending. ChatPopup's predicate.
  const sendable = input.trim().length > 0 || pendingAttachments.length > 0

  // ── Slash-command autocomplete ──────────────────────────────────────────
  //
  // The same hook the mascot chat uses, over the same adapter: the list is the
  // HARNESS'S (`commands.list` on the gateway, `commands.catalog` on Hermes'
  // dashboard), and so is the behaviour. This surface's whole share of the
  // feature is this call, the guard below and the menu at the composer.
  const slash = useSlashCommands({
    adapter: harnessLoaded ? adapter : null,
    status,
    value: input,
    setValue: setInput,
    inputRef,
    // A pick would rewrite a message that is already on its way.
    enabled: canWrite && !withdrawing,
  })

  // The HANDLER, not the object it comes on: `useSlashCommands` returns a
  // fresh literal every render, so a callback that depended on `slash` was
  // rebuilt on every keystroke and its memo did nothing at all.
  const slashKeyDown = slash.handleKeyDown
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    // An IME candidate window owns Enter while it is up — before the menu,
    // which would otherwise accept a command on the keystroke that was
    // committing a half-composed word.
    if ((e.nativeEvent as { isComposing?: boolean }).isComposing) return
    // The menu gets first refusal: with it open Enter and Tab accept the
    // highlighted command instead of sending. Closed, this is unchanged.
    if (slashKeyDown(e)) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      sendMessage()
    }
  }, [sendMessage, slashKeyDown])

  // Attachment buttons — offered only where a staged file can actually
  // reach the model. A chip on screen says "this went with your message",
  // and on a box that cannot carry it that chip is a lie the customer
  // only discovers from an answer that never looked at the picture.
  const attachControls = caps.canAttachImages || caps.canAttachDocuments ? (
    <div style={{ display: 'flex', gap: 2, flexShrink: 0, alignItems: 'flex-end' }}>
      <button
        onClick={() => fileInputRef.current?.click()}
        title={t(caps.canAttachImages ? "chat.attachImage" : "chat.attachFile")}
        className="chat-tool"
      >
        {caps.canAttachImages ? <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
          <circle cx="8.5" cy="8.5" r="1.5" />
          <path d="M21 15l-5-5L5 21" />
        </svg> : <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 20 }}>attach_file</span>}
      </button>
      {caps.canAttachImages && <button
        onClick={() => cameraInputRef.current?.click()}
        title={t("chat.takePhoto")}
        className="chat-tool"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z" />
          <circle cx="12" cy="13" r="4" />
        </svg>
      </button>}
    </div>
  ) : null
  // A phone folds them behind one control (TASK-1157) — where there is
  // anything to fold; with nothing to attach the row is already minimal.
  const tuckable = phone && attachControls !== null
  // Parked on a question, a written message is what Send is for: it takes the
  // question back first (sendMessage).
  const sendButton = sending && !withdrawing && !(openQuestion && sendable) ? (
    <button type="button" onClick={abort} title={t("chat.stop")} aria-label={t("chat.stop")} className="chat-send" data-stop="true">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <rect x="6" y="6" width="12" height="12" rx="2" />
      </svg>
    </button>
  ) : (
    <button
      type="button"
      onClick={() => void sendMessage()}
      disabled={!sendable || !canWrite || withdrawing}
      title={t("chat.send")}
      aria-label={t("chat.send")}
      className="chat-send"
      data-ready={(sendable && canWrite && !withdrawing) || undefined}
    >
      <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 21 }}>arrow_upward</span>
    </button>
  )

  // Suggested replies under the newest answer, as in the mascot chat.
  const draftWaiting = useDraftWaiting(replySuggestions && messages)
  const replies = useReplySuggestions({
    source: replySuggestions,
    chat: MAIN_CHAT_ORIGIN,
    sessionKey: sessionKeyRef,
    messages,
    finished: finishedTurn,
    busy: sending || !!streaming,
    aside: status === 'error' || restoreState !== null || clarifies.length > 0 || questions.some(card => card.status === 'pending' && card.expiresAtMs > questionNow)
      || draftWaiting || input.trim() !== '' || pendingAttachments.length > 0 || uploadTracker.uploads.length > 0,
  })
  const sendReply = (reply: ReplySuggestion, keyboard: boolean) => {
    if (!replies.take()) return
    void sendTurn(reply.send, [])
    if (keyboard) inputRef.current?.focus()
  }
  const editReply = (reply: ReplySuggestion) => {
    setInput(reply.send)
    const el = inputRef.current
    // In the press itself: a phone opens its keyboard for nothing else.
    el?.focus()
    requestAnimationFrame(() => el?.setSelectionRange(reply.send.length, reply.send.length))
  }

  // A press on an idea of the empty chat: a message of its own, as a suggested
  // reply is. The words and files in the composer stay there (TASK-4116).
  const sendSuggestion = (text: string, keyboard: boolean) => {
    // Over an open question it takes the way of a message handed over: the question back first, then this.
    if (openQuestion && !openQuestion.busy && !withdrawing && !input.trim()) {
      handoffPendingRef.current = true
      setInput(text)
      return
    }
    if (sending || openQuestion || withdrawing) {
      setInput(prev => draftWithSuggestion(prev, text))
      inputRef.current?.focus()
      return
    }
    // The second press of a double one: the first is on its way.
    if (runIdRef.current) return
    void sendTurn(text, [])
    if (keyboard) inputRef.current?.focus()
  }
  const conversationBegun = messages.length > 0
  useEffect(() => { if (conversationBegun) endSuggestions(MAIN_CHAT_ORIGIN) }, [conversationBegun])

  // One row of the transcript, keyed by position.
  const renderRow = (msg: ChatMessage, i: number) => {
          const longKey = `${i}:${msg.timestamp}`
          return (
            <Fragment key={i}>
            <ChatMessageRow
              msg={msg}
              longKey={longKey}
              expanded={expandedLong.has(longKey)}
              onToggleExpand={toggleLongMessage}
              served={msg.role === 'assistant' && msg.model ? `${msg.provider ? `${msg.provider} · ` : ''}${msg.model}` : null}
              t={t}
              onPreview={setPreview}
              onOpenEmail={setOpenEmailUid}
              cloudSpoken={NO_AUDIO_NOTES}
              autoplayBlocked={NO_AUDIO_NOTES}
              onOpenProviders={openProvidersSettings}
              onSwitchTo={switchFromNotice}
              terminal={!onStandaloneAppPage()}
            />
            {chatCall.cardsAfter(i)}
            </Fragment>
          )
  }
  const asks = <>
        {/* The agent's own question — Hermes' clarify, OpenClaw's `ask_user` —
            after the pills: the turn STOPPING to ask (TASK-2943). */}
        {clarifies.map(card => (
          <ClarifyPrompt key={card.requestId} card={card} onAnswer={answerClarify} />
        ))}
        {questions.map(card => (
          <AskUserPrompt key={card.id} card={card} nowMs={questionNow} onAnswer={answerQuestion} />
        ))}
  </>

  return (
    <div
      data-testid="chatapp"
      className="chat-surface"
      data-chat-page={!phone || undefined}
      data-chat-mobile={phone || undefined}
      {...drop.dropHandlers}
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--chat-ground)',
        overflow: 'hidden',
        // The drop target is drawn over the whole chat.
        position: 'relative',
      }}
    >
      <ChatDropOverlay active={drop.dragActive} t={t} />
      {/* Fullscreen chat on a phone: the header folds into this strip, whose
          toggle opens it again underneath — see ChatPhoneChrome. */}
      {fullscreenChat && (
        <ChatHeaderStrip
          headerId={HEADER_REGION_ID}
          headerOpen={headerPeek}
          onToggleHeader={setHeaderPeek}
          label={t("chat.title")}
        >
          {renderBell(32)}
          <ChatTextSizeButton open={textSizeOpen} onToggle={() => setTextSizeOpen(open => !open)} controls={TEXT_SIZE_BAR_ID} size={32} />
          <ChatFullscreenButton fullscreen onToggle={() => setFullscreenPref(false)} size={32} />
        </ChatHeaderStrip>
      )}
      {/* Connection status bar — hidden when parent provides its own header */}
      {!hideHeader && (
        <div
          id={HEADER_REGION_ID}
          className="chat-header"
          data-testid="chatapp-header"
          hidden={headerHidden || undefined}
          style={{
          display: headerHidden ? 'none' : 'flex',
          alignItems: 'center',
          gap: 8,
          minHeight: 46, boxSizing: 'border-box',
          padding: '6px 14px',
          flexShrink: 0,
        }}>
          <img src={harnessId === 'hermes' ? '/hermes-agent.png' : '/clawbox-crab.png'} alt="" style={{ width: 20, height: 20, objectFit: 'contain' }} />
          <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--chat-ink)', flex: 1 }}>{t("chat.title")}</span>
          {/* A connection indicator is honest only where there IS a connection
              that can be down. On a harness with no socket the adapter reports
              itself connected so the composer works, and a green dot beside that
              would be describing a wire that does not exist. */}
          {caps.hasLiveConnection && status === 'connecting' && (
            <ChatSpinner />
          )}
          {caps.hasLiveConnection && status === 'connected' && (
            <div style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--chat-ok)' }} />
          )}
          {caps.hasLiveConnection && status === 'error' && !signedOut && (
            <button
              onClick={() => { startingRetriesRef.current = 0; void connect() }}
              className="chat-button"
              style={{ minHeight: 28, padding: '2px 10px' }}
            >{t("chat.reconnect")}</button>
          )}
          {!fullscreenChat && renderBell(phone ? 32 : 28)}
          {/* A phone outside fullscreen: the text size and the way in. */}
          {phone && !fullscreenChat && (
            <>
              <ChatTextSizeButton open={textSizeOpen} onToggle={() => setTextSizeOpen(open => !open)} controls={TEXT_SIZE_BAR_ID} size={32} />
              <ChatFullscreenButton fullscreen={false} onToggle={() => setFullscreenPref(true)} size={32} />
            </>
          )}
          {/* The page's own title bar is folded away in fullscreen, and with it
              its link back to the desktop — so the link comes along here. */}
          {fullscreenChat && onPhoneChromeHiddenChange && (
            <Link
              href="/"
              data-testid="chatapp-desktop-link"
              aria-label={t("chat.showDesktop")}
              style={{
                display: 'flex', alignItems: 'center', gap: 6, minHeight: 32, padding: '0 10px',
                borderRadius: 10, background: 'var(--chat-fill-2)', color: 'var(--chat-ink-2)',
                fontSize: 12.5, textDecoration: 'none', flexShrink: 0,
              }}
            >
              <span aria-hidden="true" className="material-symbols-rounded" style={{ fontSize: 18 }}>apps</span>
              <span>{t("chat.desktop")}</span>
            </Link>
          )}
        </div>
      )}

      {phone && textSizeOpen && (
        <ChatTextSizeBar id={TEXT_SIZE_BAR_ID} scale={textScalePref} onChange={setTextScalePref} />
      )}

      {localAiLean && <LocalAiLeanNote />}

      {/* Messages area */}
      <div ref={transcriptRef} data-testid="chatapp-transcript" data-chat-text-scale={textScale !== 1 ? textScale : undefined} className="chat-transcript" style={textScale !== 1 ? { '--chat-text-scale': String(textScale) } as React.CSSProperties : undefined}>
        {status === 'connecting' && !away && messages.length === 0 && (
          // The label names the GATEWAY only on a box that runs one — elsewhere
          // the wait is the harness resolving.
          <ChatConnectingState>
            {caps.hasLiveConnection ? t("chat.connectingGateway") : t("chat.connectingPlaceholder")}
          </ChatConnectingState>
        )}

        {canWrite && messages.length === 0 && !streaming && !restoreState && !transcriptRead && caps.canListHistory && (
          <ChatReadingState testId="chatapp-transcript-loading" label={t("chat.connectingPlaceholder")} />
        )}

        {canWrite && messages.length === 0 && !chatCall.hasWords && !streaming && !restoreState && (transcriptRead || !caps.canListHistory) && (
          <ChatEmptyState
            hermes={harnessId === 'hermes'}
            chat={MAIN_CHAT_ORIGIN}
            user={chatUser ?? (viewer && !viewer.isOwner ? viewer.username : null)}
            owner={viewer?.isOwner === true && chatUser === null}
            onSuggest={viewer === undefined ? undefined : sendSuggestion}
          >
            {offerAllowed && !clawboxLogin.loading && !clawboxLogin.loggedIn && !welcomeDismissed && (
              <div className="chat-notice" style={{ maxWidth: 460, marginTop: 6, textAlign: 'left' }}>
                <span className="material-symbols-rounded" aria-hidden="true" style={{ color: 'var(--chat-accent-ink)' }}>cloud</span>
                <div className="chat-notice-body">
                <div style={{ fontWeight: 600, color: 'var(--chat-ink)', marginBottom: 2 }}>{t('chat.portalWelcomeTitle')}</div>
                <div style={{ marginBottom: 10, color: 'var(--chat-ink-2)' }}>
                  {t('chat.portalWelcomeBody')}
                </div>
                <a
                  href={PORTAL_LOGIN_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="chat-button"
                >
                  {t('chat.portalWelcomeCta')}
                </a>
                </div>
                <button type="button" aria-label={t('chat.portalWelcomeDismiss')} onClick={dismissWelcome} className="chat-icon-button" style={{ margin: '-4px -6px 0 0' }}>
                  <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 17 }}>close</span>
                </button>
              </div>
            )}
          </ChatEmptyState>
        )}

        {/* One memoised row per message, the mascot chat's own (ChatMessageRow):
            a render of this page no longer parses the conversation. On
            `/app/<id>` no desktop listens for a Terminal, so Copy alone there. */}
        {chatCall.cardsAfter(-1)}
        {messages.slice(0, asksBeforeLast ? -1 : undefined).map(renderRow)}
        {asksBeforeLast && asks}
        {asksBeforeLast && messages.slice(-1).map((msg) => renderRow(msg, messages.length - 1))}

        <ToolCallPills toolCalls={toolCalls} runningLabel={t("chat.running")} />

        {!asksBeforeLast && asks}

        {/* The coding cards, after the pills and before the reply in flight:
            a team's card, then each run's — they stay once the work ends and
            report the outcome (CodingChatCards.tsx). */}
        {chatUser === null && <CodingChatCards cards={codingCards} openFromChat={openFromChat} canControl />}
        {chatUser === null && codingCards.autoHiddenCount > 0 && (
          <ChatRestoreRunsChip label={t("codingAgent.chatRestore")} onClick={codingCards.restore} />
        )}

        {/* Media directives come out at RENDER, not on the way into state: an
            abort keeps the raw buffer, so the turn it leaves behind can still
            become cards and pictures. */}
        {streaming && <StreamingReplyBubble text={splitMediaDirectives(streaming).text} t={t} terminal={!onStandaloneAppPage()} />}

        {/* The turn's own line, for the whole of it — under the stream too: a
            moving second is the cheapest proof a long turn is alive. */}
        <ChatNextReplies enabled={!!replySuggestions && messages.length > 0} suggestions={replies.suggestions} onSend={sendReply} onEdit={editReply}>
        {sending && (
          <ChatStatusLine testId="chatapp-turn-status" clock={<OwnTurnClock />}>
            {t(startingUp ? 'chat.startingUp' : status === 'connecting' ? 'chat.connectingPlaceholder' : clawaiGettingReady ? 'chat.clawaiGettingReady' : 'chat.working')}
          </ChatStatusLine>
        )}
        </ChatNextReplies>

        {/* The conversation being brought back, or one that could not be
            (TASK-1158). While a "not yet" is being waited out, one quiet line;
            once the restore has run out of attempts or time, the reason and Try
            again — which reads the conversation again, or reconnects first when
            the socket has gone. Nothing is reset or deleted. */}
        {restoreState && status === 'connected' && (
          restoreState.phase === 'retrying' ? (
            <ChatStatusLine testId="chatapp-restore-status">{tr('chat.restore.restoring', 'Restoring this conversation…')}</ChatStatusLine>
          ) : (
            <div
              data-testid="chatapp-restore-failed"
              role="alert"
              className="chat-ask"
            >
              <span>
                {restoreState.kind === 'busy'
                  ? tr('chat.restore.busy', 'This conversation is still busy on the box — it did not answer in time.')
                  : restoreState.kind === 'timeout'
                    ? tr('chat.restore.timeout', 'The box did not answer while this conversation was being restored.')
                    : tr('chat.restore.failed', 'This conversation could not be restored.')}
              </span>
              <span className="chat-ask-note">
                {tr('chat.restore.hintRetry', 'Try again in a moment. Nothing in this conversation is deleted.')}
              </span>
              <div className="chat-ask-actions">
                <button
                  type="button"
                  onClick={() => {
                    // A socket that went away under a connected page is not
                    // reopened by anything else here; the hello restores.
                    if (caps.hasLiveConnection && wsRef.current?.readyState !== WebSocket.OPEN) {
                      void connect()
                      return
                    }
                    setRestoreState({ phase: 'retrying' })
                    void loadHistory({ restore: true })
                  }}
                  className="chat-button"
                  data-kind="primary"
                >{tr('chat.restore.retry', 'Try again')}</button>
              </div>
            </div>
          )
        )}

      </div>

      {/* The agent's progress card, over the composer and in the column —
          never over the messages or the text box. */}
      {progressCard && (
        <ChatProgressCard
          card={progressCard}
          onClear={clearProgressCard}
          onRefresh={refreshProgressCard}
          refreshState={progressCardRefreshState}
        />
      )}

      {/* Hidden file inputs. The filter follows the capability, so a box that can
          look at pictures but not documents never offers one. */}
      <input ref={fileInputRef} type="file" accept={attachmentAcceptAttribute(caps)} multiple style={{ display: 'none' }} onChange={handleFileSelect} />
      <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={handleFileSelect} />

      {/* What could not be staged, and why — the route's own reason, in the
          desktop's language. Above the strip, because it is about the file the
          customer just picked. */}
      {attachmentError && (
        <div
          role="status"
          aria-live="polite"
          className="chat-strip"
          data-tone="bad"
        >
          <span className="material-symbols-rounded" aria-hidden="true">error</span>
          <span style={{ flex: 1 }}>
          {t(`chat.attachment.error.${attachmentError.reason}`, { ...attachmentError.params, name: attachmentError.file })}
          {attachmentError.detail ? ` ${attachmentError.detail}` : ''}
          </span>
        </div>
      )}

      {/* Still on its way to the box. */}
      <ChatUploadChips uploads={uploadTracker.uploads} onCancel={uploadTracker.cancel} t={t} />

      {/* Staged attachments */}
      {pendingAttachments.length > 0 && (
        <div className="chat-strip" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          {pendingAttachments.map((item) => (
            <div key={item.path} className="chat-chip" title={item.name} style={item.previewUrl ? { paddingLeft: 4 } : undefined}>
              {/* Named, not `alt=""`: a thumbnail is what says WHICH file is
                  attached, and a decorative image tells a screen reader nothing. */}
              {item.previewUrl
                ? <ChatAttachedPicture src={item.previewUrl} alt={t('chat.attachment.previewAlt', { name: item.name })} name={item.name} onOpen={setPreview} />
                : <span className="material-symbols-rounded" aria-hidden="true">{item.kind === 'folder' ? 'folder' : 'attach_file'}</span>}
              <span className="chat-chip-name">{item.name}</span>
              {item.kind === 'folder' && typeof item.fileCount === 'number' && (
                <span style={{ color: 'var(--chat-ink-3)', whiteSpace: 'nowrap' }}>{t('chat.attachment.folderFiles', { count: item.fileCount })}</span>
              )}
              <button
                onClick={() => removePendingAttachment(item)}
                // Already on its way with the message being sent, as the words are.
                disabled={withdrawing}
                aria-label={t('chat.attachment.remove', { name: item.name })}
                className="chat-icon-button"
                style={{ minWidth: 24, minHeight: 24 }}
              >
                <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 16 }}>close</span>
              </button>
            </div>
          ))}
        </div>
      )}

      {/* The Create card, over the composer (the mascot chat's place for it). */}
      {chatUser === null && <NewAppCardSlot card={newApp} />}

      {connectionLine && (
        <ChatConnectionLine
          away={away}
          error={status === 'error' ? errorMsg || t("chat.connectionFailed") : null}
          onRetry={signedOut ? undefined : () => { startingRetriesRef.current = 0; void connect() }}
          t={t}
        />
      )}

      {/* Input area */}
      <div
        className="chat-composer"
        data-framed={!phone || undefined}
        style={{
          padding: '10px 14px 12px',
          display: 'flex', gap: 8, alignItems: 'flex-end',
          // A phone's unfolded attachment buttons take a line of their own.
          flexWrap: tuckable ? 'wrap' : undefined,
        }}
      >
        <div className={phone ? undefined : 'chat-composer-frame'} style={phone ? { display: 'contents' } : undefined}>
        {/* Create: the Coding Agent's New app card, right here — the chat is
            where the request lands, so it is where it starts. */}
        {phone && !tuckable && chatUser === null && <NewAppToggleButton card={newApp} />}
        {/* A phone: the fold control leads the row, so the button just
            pressed never moves; the attachment buttons it folds away sit
            on a line of their own after Send when unfolded (below). */}
        {tuckable && (
          <button
            type="button"
            onClick={() => setComposerOptionsOpen(open => !open)}
            title={t("chat.composer.options")}
            aria-label={t("chat.composer.options")}
            aria-expanded={composerOptionsOpen}
            aria-controls={composerOptionsOpen ? COMPOSER_OPTIONS_ID : undefined}
            data-testid="chatapp-composer-options-toggle"
            style={{
              width: 36, height: 36, borderRadius: 10, border: 'none', flexShrink: 0,
              background: composerOptionsOpen ? 'var(--chat-accent-tint)' : 'var(--chat-fill-2)',
              color: composerOptionsOpen ? 'var(--chat-accent-ink)' : 'var(--chat-ink-3)',
              cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h10M18 18h2" />
              <circle cx="16" cy="6" r="2" />
              <circle cx="10" cy="12" r="2" />
              <circle cx="16" cy="18" r="2" />
            </svg>
          </button>
        )}
        <textarea
          ref={inputRef}
          value={input}
          // The draft and the caret move together — see the mascot chat's note.
          onChange={slash.handleChange}
          onSelect={slash.handleSelect}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          // Focus never leaves this textarea: the menu is a listbox it owns and
          // announces from here. The role stays `textbox` on purpose — see the
          // note on the mascot chat's composer.
          aria-haspopup="listbox"
          aria-label={t("chat.messagePlaceholder")}
          aria-controls={slash.open ? slash.listboxId : undefined}
          aria-activedescendant={slash.activeOptionId}
          aria-autocomplete="list"
          placeholder={canWrite ? t("chat.messagePlaceholder") : t("chat.connectingPlaceholder")}
          disabled={!canWrite}
          readOnly={withdrawing}
          rows={1}
          style={{
            ...(phone
              ? { flex: 1, background: 'var(--chat-raised)', border: '1px solid var(--chat-line-2)' }
              : { width: '100%', background: 'transparent', border: 'none' }),
            borderRadius: 12, padding: '9px 10px 7px', fontSize: 'var(--chat-fs)',
            resize: 'none', outline: 'none', maxHeight: 160, lineHeight: 1.45,
            fontFamily: 'inherit',
            // A phone's row can wrap (see the container), so the field must be
            // allowed to give ground rather than push Send off the line.
            ...(tuckable ? { minWidth: 0 } : {}),
          }}
          onInput={(e) => {
            const el = e.currentTarget
            el.style.height = 'auto'
            el.style.height = Math.min(el.scrollHeight, 160) + 'px'
          }}
        />
        {slash.open && (
          <SlashCommandMenu
            anchorRef={inputRef}
            commands={slash.items}
            activeIndex={slash.activeIndex}
            listboxId={slash.listboxId}
            optionId={slash.optionId}
            onPick={slash.accept}
            onHover={slash.setActiveIndex}
            ariaLabel={t("chat.slash.menuLabel")}
            emptyLabel={t("chat.slash.noMatches")}
            hermes={harnessId === 'hermes'}
          />
        )}
        {phone && <CallButton call={chatCall} large />}
        {phone ? sendButton : (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {attachControls}
            <CallButton call={chatCall} />
            {chatUser === null && <NewAppToggleButton card={newApp} />}
            <span style={{ flex: 1 }} />
            {sendButton}
          </div>
        )}
        {tuckable && composerOptionsOpen && (
          <div
            id={COMPOSER_OPTIONS_ID}
            data-testid="chatapp-composer-options"
            style={{ flexBasis: '100%', display: 'flex', gap: 8, alignItems: 'center' }}
          >
            {attachControls}
            {chatUser === null && <NewAppToggleButton card={newApp} />}
          </div>
        )}
        </div>
      </div>

      <ChatImagePreview preview={preview} onClose={closePreview} t={t} />

      {/* Keyed by uid so opening a second card starts a fresh load rather than
          showing the first message under the second one's header. */}
      {openEmailUid !== null && (
        <EmailFullView key={openEmailUid} uid={openEmailUid} onClose={closeEmail} t={t} />
      )}
      {chatCall.view}
    </div>
  )
}

export default memo(ChatApp)
