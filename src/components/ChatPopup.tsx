'use client'

import { useClawaiUsageSnapshot } from "@/hooks/useClawaiUsageSnapshot"
import type { ChatFailureWords } from "@/lib/chat-error-text"
import React, { Fragment, useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, memo, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'

// ── Gateway WebSocket chat widget ──
// Connects directly to the OpenClaw gateway, no iframe.

import {
  uuid,
  type ChatMessage as BaseChatMessage,
} from '@/lib/chat-history-cache'
import { useChatToolCalls, ToolCallPills, isImageGenerationTool, toolCallRecord } from '@/lib/chat-tool-events'
import { isCodingAgentTool, isCodingStartTool } from '@/lib/use-coding-agent-activity'
import { isClawdleTool } from '@/lib/clawdle/use-clawdle-chat-cards'
import { cardsForChat, CodingChatCards, NewAppCardSlot, NewAppToggleButton, useCodingChatCards, useNewAppCard } from '@/components/CodingChatCards'
import { pickSpinnerVerb } from '@/lib/spinner-verbs'
import { readChatFirstEnvironment, shouldAutoFocusChatInput } from '@/lib/mobile-chat-first'
import {
  AGENT_STARTING_DEADLINE_MS,
  AGENT_STARTING_RETRY_DELAYS_MS,
  AgentStartingTimeoutError,
  canResendUnacknowledged,
  gatewayFrameError,
  isGatewayStartingRefusal,
  isInputCancelledRefusal,
  isRestartTwin,
  isSessionPreparationRefusal,
  retryWhileAgentStarting,
  SERVICE_RESTART_CLOSE_CODE,
} from '@/lib/chat-gateway-starting'
import { ClarifyPrompt, expireClarifyCard, upsertClarifyCard, type ClarifyCardState } from '@/lib/chat-clarify'
import { ApprovalPrompt } from '@/lib/chat-approvals'
import { ChatRequestBell, useScrollToRequest } from '@/components/ChatRequestBell'
import { answerHeldClarify, dropHeldClarifies, heldClarifiesOf, holdClarify, takeChatHandoff, useChatApprovals, useChatRequests, type OwnRequest } from '@/lib/chat-requests'
import { PROGRESS_CARD_CHANGED_EVENT, useGatewayProgressCard } from '@/lib/chat-progress-card'
import { ChatConnectionLine } from '@/components/ChatConnectionLine'
import { ChatProgressCard } from '@/components/ChatProgressCard'
import { AskUserPrompt } from '@/lib/chat-ask-user'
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
import {
  APPROVAL_SESSION_EVENT,
  approvalsAfterReplay,
  approvalsAfterResolve,
  markApprovalBusy,
  mergeApprovalCard,
  readApproval,
  subscribeSessionApprovals,
  approvalIsActionable,
  type ApprovalCard,
  type ApprovalDecision,
} from '@/lib/gateway-approvals'
import {
  EmailBatchCard,
  OWN_ENDING,
  batchFromPending,
  emailEnding,
  endingAsAsked,
  reconcileBatchCards,
  settleCard,
  shownDraftIds,
  updateBatchCard,
  type EmailBatchApproval,
  type EmailBatchCardState,
  type EmailBatchDraft,
  type EmailBatchOutcome,
  type EmailGesture,
} from '@/lib/chat-email-batch'
import { installPendingRefresh } from '@/lib/email-pending-refresh'
import { chatFailureNote, describeChatFailure, describeFallbackReply, describeImageFailure, EMPTY_RUN_TEXT, isUnacknowledgedTurn, TRIAL_CLAWAI_NOT_READY_TEXT, UNACKNOWLEDGED_TURN_TEXT, userChatLimitSentence } from '@/lib/chat-error-text'
import { TrialClawaiNotReadyError, waitForTrialClawai } from '@/lib/trial-client'
import { useSettledSessionUser } from '@/lib/use-session-user'
import {
  SESSION_EXPIRED_CHAT_MESSAGE,
  SESSION_EXPIRED_EVENT,
  confirmSessionStillValid,
  isSessionExpiredClose,
  isSessionExpiredResponse,
} from '@/lib/session-expiry'
import { describeChatSwap, reportAnthropicChatFailure, TurnLedger } from '@/lib/anthropic-chat-swap'
import { modelFallbackNotice, ModelFallbackWatch, openProvidersSettings, reportModelFallback, type ModelFallbackSignal } from '@/lib/model-fallback-chat'
import { RunFailureLedger, withFailureNote } from '@/lib/chat-run-failure'
import { NEW_APP_EVENT, CHAT_MESSAGE_EVENT, FIX_ERROR_EVENT, OPEN_CHAT_EVENT, CHAT_ATTACH_EVENT, VOICE_SETTINGS_CHANGED_EVENT, buildFixErrorPrompt, dispatchOpenChat, dispatchOpenSettingsSection, onProvidersChanged, type ChatAttachDetail, type ChatMessageDetail, type FixErrorContext, type OpenChatDetail } from '@/lib/ui-events'
import { speechTextFor } from '@/lib/speech-text'
import { sameSpokenWords, shortSpeechTextFor, shortSpeechTextFromStream } from '@/lib/short-speech-text'
import { SKILL_CHANGE_EVENT, buildSkillChangeMessage, type SkillChangeEvent } from '@/lib/skill-change-message'
import { isSentinel, isInterSessionEnvelope } from '@/lib/chat-sentinels'
// ── The harness transport ──
// One adapter, both editions. This surface asks `caps` what the box can do and
// `adapter` to do it; the only thing left that knows WHICH harness is running
// is the provider/model header, which renders a different vendor's catalogue
// and is product identity rather than a capability.
import { useHarnessAdapter } from '@/lib/harness/use-harness-adapter'
import { useSlashCommands } from '@/lib/use-slash-commands'
import { isSlashCommandMessage } from '@/lib/chat-slash-commands'
import { draftWithSuggestion, endSuggestions } from '@/lib/chat-suggestions'
import SlashCommandMenu from '@/components/SlashCommandMenu'
import { shouldPatchSessionDefaults } from '@/lib/harness/capabilities'
// `extractText` stays with the gateway adapter: it strips that gateway's own
// wrapper tags, which is genuinely OpenClaw-specific. `boundedAudio` is not,
// and now lives with the rest of the media helpers.
import { extractText, helloScopes, type GatewayLink } from '@/lib/harness/openclaw-gateway-adapter'
import { advanceChatStream, createChatStreamCursor } from '@/lib/chat-stream-message'
import { chatKeyUser, defaultTranscriptKeyFor, DESKTOP_OWN_TURN } from '@/lib/chat-scope'
import { CallButton, mayCallFrom, useChatCall } from '@/components/ChatCall'
import { isCallLineTaken, watchCallLine } from '@/lib/call/call-state'
import { CHAT_TABS_ROUTE, chatOriginKey, cleanTabLabel, conversationToFollow, isChatTabKey, nextTabSeq, parseActiveRecord, parseTabList, sortTabs, tabLabelFromText, tabRoleAgentId, type ChatActiveRecord, type ChatTabRecord } from '@/lib/chat-tabs'
import { isRoleAgentId, OPEN_AGENT_ROLE_CHAT_EVENT, roleAgentId, type OpenAgentRoleChatDetail } from '@/lib/agent-roles'
import { AGENT_ROLES_CHANGED_EVENT, readAgentRoles, roleChatDetail } from '@/components/AgentRolesSection'
import { HarnessError, type HarnessStatus, type TurnEvent, type TurnResult, type HarnessAdapter, type RoleTabIdentity } from '@/lib/harness/transport'
import { splitMediaDirectives, splitAssistantMedia, mediaFileName, mediaUrl, isAudioMedia, isImageMedia, boundedAudio, boundedFiles, ownAudio } from '@/lib/chat-media'
import { ChatMessageRow, NO_AUDIO_NOTES, StreamingReplyBubble } from '@/components/ChatMessageRow'
import { ChatNextReplies } from '@/components/ChatReplySuggestions'
import { useReplySuggestions, type FinishedTurn, type ReplySuggestion, type ReplySuggestionSource } from '@/lib/chat-reply-suggestions'
import { useDraftWaiting } from '@/lib/chat-email-draft'
import { samePlainData } from '@/lib/same-plain-data'
import { RecordingClock, SpeakingReplyLabel, TurnClock } from '@/components/ChatStatusClocks'
import { useKeptMessage } from '@/lib/use-kept-message'
import { ChatConnectingState, ChatEmptyState, ChatReadingState, ChatRestoreRunsChip, ChatSpinner, ChatStatusLine } from '@/components/ChatStates'
import { ChatAttachedPicture, ChatImagePreview } from '@/components/ChatImagePreview'
// The live final, the pushed append and the history merge, written once for
// this chat and the full-page one (TASK-1372).
import {
  beginHistoryRead,
  cancelTranscriptReconcile,
  claimHistoryRead,
  finalAlreadyShownWithMedia,
  finiteMessageTimestamp,
  isAckOnlyReply,
  isEmptyReply,
  mergeRestoredTranscript,
  pushedSpokenReply,
  readLiveReply,
  scheduleTranscriptReconcile,
  sessionMessagePush,
  withAssistantReply,
  withReplySteps,
  withEmptyRunNote,
  withMissedTurnEnd,
  withPushedSpokenReply,
  type HistoryReadOrder,
  type ReconcileTimer,
} from '@/lib/chat-transcript-reconcile'
import { splitEmailRefs, streamingEmailRefsText, dropUnfinishedDirective } from '@/lib/chat-email-refs'
import { EmailFullView } from '@/lib/chat-email'
import {
  IDLE_STATUS,
  LEVEL_EVERY_MS,
  LISTEN_PENDING_MS,
  MAX_RECORDING_MS,
  classifyCaptureError,
  createSpeechWatch,
  describeTranscribeFailure,
  pickRecordingMimeType,
  readCaptureAvailability,
  recordingFileName,
  type CaptureAvailability,
  type SpeechVerdict,
  type VoiceState,
  type VoiceStatus,
} from '@/lib/chat-voice-input'
import {
  HOLD_MIN_MS,
  HOLD_TO_TALK_KEY,
  isHoldToTalkKey,
  isKeyForwardingTarget,
  releasedOver,
  stepHold,
  type Hold,
  type HoldAction,
  type HoldEvent,
  type HoldSource,
} from '@/lib/chat-hold-to-talk'
import { playableReplyFormats } from '@/lib/voice-reply-format'
import {
  type ThinkingLevel,
  type ProviderReasoningConfig,
  THINKING_LEVEL_LABELS,
  SAFE_THINKING_LEVEL,
  getProviderReasoningConfig,
  readPersistedThinkingLevel,
  resolveWireThinkingLevel,
  parseUnsupportedThinkingLevelError,
  PERSIST_KEY_PREFIX,
} from '@/lib/chat-reasoning'
import {
  GATEWAY_REQUEST_TIMEOUT_MS,
  HISTORY_ATTEMPT_TIMEOUT_MS,
  HISTORY_RESTORE_DEADLINE_MS,
  HISTORY_RETRY_DELAYS_MS,
  TRANSCRIPT_REFRESH_MS,
  nextTranscriptRefreshMs,
  RESTORE_HANDSHAKE_TIMEOUT_MS,
  classifyRestoreFailure,
  isRestoreAborted,
  restoreWithRetry,
  type RestoreFailureKind,
} from '@/lib/chat-session-restore'
import { AUTH_BACKOFF_DELAY, CUT_OFF_REPLY, heldAfter, isConnectionDrop, isRefusedSignInClose, MAX_RESENDS, reconnectDelayMs, RESTART_WAIT_MS, undeliveredText, watchForReturn, type CutOffRun } from '@/lib/chat-reconnect'

// A measured Jetson cold boot takes ~175 s before its gateway listens.
// Keep the initial connection alive for five minutes, but still end a dead
// gateway's ladder. A chat that was connected once has no such end: it keeps
// trying until the gateway is back (lib/chat-reconnect.ts).
const INITIAL_CONNECT_MAX_RETRIES = 99 // initial attempt + 99 retries = 100
const INITIAL_CONNECT_TIMEOUT_MS = 5 * 60_000
const MAX_QUEUED_SENDS = 20

/**
 * What the chat says to start the agent's own introduction, on the one kind of
 * box that gets one (see `shouldOpenFirstConversation`).
 *
 * Deliberately NOT translated, and deliberately trivial. It is not a message to
 * the owner — they never see a reply to it as an answer to anything they wrote —
 * it is the minimum turn that makes OpenClaw run the ritual, which then greets
 * the owner in the box's own language and asks their name. Translating it would
 * imply the owner said it; a longer opener would put words in their mouth.
 */
const FIRST_CONVERSATION_OPENER = 'hi'

/**
 * How long a model switch waits before its one retry after a config conflict.
 *
 * Long enough to be worth taking: the writer it lost to is a gateway restart or
 * another `openclaw config set`, and on a Jetson the CLI alone costs ~10 s to
 * start, so an immediate second POST would collide with the same write. Short
 * enough that a switch the owner CLICKED still feels like one action — the
 * dropdown stays in its switching state for the whole wait.
 */
const CONFIG_BUSY_RETRY_DELAY_MS = 1_200

/** How many spoken replies' audio the chat keeps alive at once; older ones lose their player. */
const SPOKEN_REPLIES_KEPT = 12
/** The most one ask for a spoken reply may take, queue and cold start included. */
const SPEAK_REPLY_TIMEOUT_MS = 150_000
/** The longest one spoken reply holds the queue while playing (a capped reply is ~100 s of speech). */
const PLAYBACK_MAX_MS = 150_000
/**
 * How far into a streaming reply the chat keeps looking for its short spoken
 * answer (Settings → Voice → "Short spoken answers"). Three sentences of prose
 * settle in a few hundred characters; a reply still unsettled this far in is
 * code or tables, and is spoken from its final instead.
 */
const STREAM_SPEECH_SCAN_CHARS = 20_000
/**
 * The refusals of `tts/speak` that mean "not now" rather than "not this": the
 * voice did not answer (a hung cloud, a Kokoro past its deadline) or the box
 * is still busy with earlier replies. The chat says so as "try again".
 */
const SPEAK_NO_ANSWER_CODES = new Set(['cloud_no_answer', 'local_timeout', 'busy'])

/** The `code` a refused spoken reply states, when it states one. */
async function replyRefusalCode(res: Response): Promise<string | null> {
  try {
    const code = ((await res.json()) as { code?: unknown } | null)?.code
    return typeof code === 'string' ? code : null
  } catch {
    return null
  }
}

/**
 * The reply a spoken-reply failure belongs to: its words, and its bubble's
 * timestamp — or, when that bubble was not painted yet as the failure landed
 * (`timestamp: null`), `after`, the length the transcript had then. A bubble
 * not painted yet can only be appended at or past that point, so it is the
 * FIRST bubble with these words from there on, and any later one is another
 * reply.
 */
export type SpeakFailureBubble = { text: string; timestamp: number | null; after: number }

/**
 * Whether the line saying a reply could not be spoken still belongs on
 * screen: the newest bubble that is not one of the chat's own notices is the
 * very reply it failed for (see SpeakFailureBubble).
 */
export function speakFailureIsNewest(
  messages: readonly { role: string; text: string; timestamp: number }[],
  failure: SpeakFailureBubble,
): boolean {
  const theReply = (m: { role: string; text: string }) => m.role === 'assistant' && m.text === failure.text
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'system') continue
    if (!theReply(m)) return false
    if (failure.timestamp !== null) return m.timestamp === failure.timestamp
    return messages.findIndex((candidate, j) => j >= failure.after && theReply(candidate)) === i
  }
  return false
}

/**
 * A turn waiting its go: what to send, and where it came from.
 *
 * `voice` — the owner SPOKE it, so the reply is spoken back aloud. (A typed
 *   one's reply is played too when the owner switched auto-play on — see
 *   voiceReply; that rides on `asked`.)
 * `asked` — the owner's own words, typed or spoken, as opposed to a line the
 *   UI composed for them (the New App handoff, Fix-My-Error, the question
 *   after a skill change). Only the first kind is owed a clip: nobody is
 *   waiting to hear a project plan they never asked out loud for, and on a
 *   cold Kokoro that is the most expensive text on this surface to speak.
 * `background` — nobody pressed anything in the chat for it (the question after
 *   a skill change, Settings' Fix), so it never takes back a question the owner has open.
 */
// `runKey`: a send that already has its key (one handed over before the box took it), asked again under it.
type QueuedSend = { id: string; text: string; attachments: ChatAttachment[]; voice?: boolean; asked?: boolean; background?: boolean; runKey?: string }
/** Where a turn came from — see QueuedSend. */
type TurnOrigin = { voice?: boolean; asked?: boolean; background?: boolean; runKey?: string }
// The server gives its upstream two minutes. Leave enough room for the upload
// and response body, while still guaranteeing that a browser-side stall ends
// in the existing retry UI instead of spinning forever.
const VOICE_TRANSCRIBE_TIMEOUT_MS = 180_000
/**
 * How to end the recording that is open on this page, whichever chat it is in
 * (a tab's own window records too): a new one ends it first, so the page never
 * has two microphones open. It is sent as its own Stop would, unless it is held:
 * only the release sends that.
 */
let endOpenRecording: (() => void) | null = null
// How many tries the provider-switch overlay stays up for. A gateway that is
// not back by then is simply away: the overlay goes, the conversation is
// readable again and the chat goes on reconnecting.
const RELOAD_OVERLAY_MAX_RETRIES = 32
/** How often an open, visible popup re-reads which model the box runs.
 *  One a minute: the read is a route handler plus two file reads on a Jetson,
 *  per open popup per visible tab, and it is a backstop behind the
 *  `onProvidersChanged` signal rather than the primary path — the 20 s it
 *  started at was three of them a minute for a change that almost never
 *  happens between ticks. */
const MODEL_STATE_POLL_MS = 60_000
const RETRY_DELAY = 3000

/**
 * The mic button is held to talk: no page scroll, text selection or iOS
 * callout may start under the finger holding it (src/lib/chat-hold-to-talk.ts).
 */
const HOLD_SURFACE_STYLE: React.CSSProperties = { touchAction: 'none', userSelect: 'none', WebkitUserSelect: 'none', WebkitTouchCallout: 'none' }


// The chat used to clip up to two sentences out of every assistant reply into
// `clawbox-mascot-convo-lines` so the crab could quote them back. It has been
// removed: the snippets were whatever language the assistant happened to
// answer in (and whatever the user happened to be discussing), so they leaked
// into a mascot bag that must be in the UI locale. The server deletes the
// legacy KV key on first read.

/** The install a Hermes role's tab was opened on, or the read that still has to say it: see `tabInstallsRef` and `roleAsksRef`. */
export type RoleTabInstall = number | Promise<ReadonlyMap<string, number> | null>

/** What the assistant sees of a chat, and what it may do to it (TASK-4062): what the header's buttons, its drag and the tab strip do. */
export interface ChatControl {
  look: () => {
    /** The edge it is pinned to; null while it floats. */
    docked: 'left' | 'right' | null
    /** Null while it is closed, or not yet where it will stand. */
    rect: { x: number; y: number; width: number; height: number } | null
    /** The strip, main first. */
    tabs: { title: string; shown: boolean }[]
  }
  element: () => HTMLElement | null
  /** The width it would be pinned at. */
  dockWidth: () => number
  /** Returns the width it will have. */
  dock: (side: 'left' | 'right', width?: number) => number
  /** Floating, no bigger than `room`; `at` is handed the size it will have. Without `at` it stays where it is. Returns where it will stand. */
  float: (at: ((size: { width: number; height: number }) => { x: number; y: number }) | null, size: { width: number; height: number } | undefined, room: { width: number; height: number }) => { x: number; y: number; width: number; height: number }
  /** False: no session to open one with, as when the chat is not connected. */
  newTab: () => Promise<boolean>
  /** By its place in the strip, from 0. */
  showTab: (index: number) => Promise<boolean>
}

interface ChatPopupProps {
  isOpen: boolean
  /** Filled in while the chat is mounted (TASK-4062). */
  controlRef?: React.RefObject<ChatControl | null>
  /**
   * Open, but under the phone's Recents: the conversation and a running answer
   * go on, while the microphone and the unasked voice stop as on a close.
   */
  covered?: boolean
  onClose: () => void
  /**
   * The ClawBox user this chat belongs to when it is not the owner's. Every
   * user has their own conversations (src/lib/chat-scope.ts): their main
   * transcript on a harness with no handshake, their own cached tab list, and
   * never a tab of anyone else's. `null`/absent is the owner's chat, exactly
   * as it was before multi-user.
   */
  chatUser?: string | null
  /**
   * A member of staff on an organisation box (src/lib/org-mode.ts): their
   * chat is a chat and nothing more — no coding-run cards, no "create an
   * app", no owner's email drafts, whose routes answer them 403.
   */
  orgMember?: boolean
  /** Whether this person's desktop has a Terminal: without one, command cards offer Copy alone. */
  terminal?: boolean
  /** Where suggested replies come from (chat-reply-suggestions.ts). None: the chat offers none. */
  replySuggestions?: ReplySuggestionSource
  onOpenFull?: () => void
  onOpenSettingsSection?: (section: 'ai' | 'localAi') => void
  onThinkingChange?: (thinking: boolean) => void
  onPanelModeChange?: (panelWidth: number) => void
  /** Whether the docked chat is split in two now: the desktop reserves `CHAT_PANEL_GAP` with it only then. */
  onSplitShown?: (shown: boolean) => void
  initialPanelWidth?: number
  /** The screen edge the docked panel stands against (TASK-3648); the desktop remembers it. */
  dockSide?: 'left' | 'right'
  /** The owner docked the chat to this side. */
  onDockSideChange?: (side: 'left' | 'right') => void
  /**
   * The strip a docked chat takes on the right or the left, for a floating
   * chat — a tab's own window beside the docked one — to snap clear of, as
   * the app windows do (ChromeWindow's `rightInset`).
   */
  rightInset?: number
  leftInset?: number
  /**
   * Where the FLOATING popup stands in the desktop's stacking order.
   *
   * It used to be a constant 10010 — above every window, whose band starts at
   * 100 — so a window opened while the chat was up had its minimize, maximize
   * and close buttons underneath the popup, and the owner had to close the chat
   * to reach them. The desktop now hands the floating chat a value out of the
   * same focus counter the windows draw from (`raiseChat` in page.tsx), which
   * makes it their peer: whichever surface was focused last is on top. The
   * DOCKED panel is not part of that — windows reserve its strip rather than
   * overlapping it — and stays at `DESKTOP_LAYERS.chat`.
   */
  floatingZIndex?: number
  /**
   * Any pointer press inside the chat, so the desktop can put it back on top —
   * of the windows, and of the top-right bubbles, which stand in the corner
   * the chat docks to and overlap it rather than step aside
   * (src/lib/notice-layer.ts).
   */
  onFocus?: () => void
  mascotX?: number
  mobile?: boolean
  /**
   * The tablet layout (TASK-3705, `chooseDeviceLayout`): the chat is ALWAYS
   * the side panel docked beside the desktop, at this width. It is the
   * layout's, not the owner's dock — no Dock/Undock, no resize, and nothing
   * reported through `onPanelModeChange`, so the desktop's own docked width is
   * neither changed nor saved from a tablet. Unset (or 0) everywhere else.
   */
  tabletPanelWidth?: number
  trayMode?: boolean
  /**
   * A chat tab opened in a window of its own (TASK-3648): this popup IS that
   * window, bound to the one session for its whole life. The main chat keeps
   * the tab on its strip, so closing the window loses nothing. A window leaves
   * the strip, the box's "where the owner was" record and the hand-offs from
   * other apps (a fix-error prompt, an attachment, a draft) to the main chat,
   * which owns them: two chats acting on one of them would do it twice.
   */
  windowSession?: string
  /** The tab's name as it was when it was opened in this window. */
  windowTitle?: string
  /** Where this window first stands, chosen by the chat it was opened from. */
  windowAt?: { x: number; y: number } | null
  /** Whose chat a role's tab was when it was opened in this window (TASK-3935). */
  windowInstall?: RoleTabInstall
  /** The main chat's "Open in new window": the desktop opens a window for the session. */
  onOpenInWindow?: (session: string, title: string, at: { x: number; y: number } | null, install?: RoleTabInstall) => void
  /** A tab left the main chat's strip (closed here or on another device): its window, if any, closes with it. */
  onTabGone?: (session: string) => void
  /** The sessions that have a window of their own: the strip marks them, and choosing one raises its window. */
  windowedSessions?: readonly string[]
  /**
   * A window's way back (TASK-3880): its "Back to main chat" button, or its
   * header dropped on the main chat's strip. The desktop closes the window and
   * hands the main chat the tab (`openTab`); the composer goes with it.
   */
  onBackToMain?: (session: string) => void
  /** The desktop asking the main chat to show one tab; `seq` makes a repeat a new request. */
  openTab?: { key: string; seq: number } | null
  /**
   * What the desktop's voice button can do here: null while this box cannot
   * transcribe, else whether a recording is running (a press then sends it).
   */
  onVoiceState?: (state: 'ready' | 'recording' | null) => void
  /**
   * This popup is the SECOND chat of the main chat's split (TASK-3880): a
   * pinned popup, drawn in the part of the docked panel the split gives it
   * instead of floating. Its X ends the split, never the main chat.
   */
  paneBox?: { top: string; bottom: string }
}

/**
 * Whether this box has any voice to speak WITH, from the tts route's answer.
 *
 * `null` is not "no". An unreachable route, or one too old to report its
 * engines, says nothing about them — and treating silence as "no voice" would
 * leave a box that speaks perfectly well silent. Only an answer that
 * positively lists engines and finds none of them configured stops the chat
 * asking, the same way the attach and microphone buttons are gated on a
 * capability the box asserted rather than on a missing field.
 *
 * Deliberately NOT `channels.supportedOnEdition`: that is the gateway's half —
 * whether a Telegram voice note can be answered — while a spoken reply HERE is
 * made by /setup-api/tts/speak, which a Hermes box answers through its own
 * harness. Reading it would have silenced every Hermes box.
 *
 * And deliberately not `caps.canSpeakReplies` either, which answers a
 * different question: whether anything on this box CAN speak a reply, not
 * whether an engine is configured to. On OpenClaw it is a flat `true`
 * (`harness/capabilities.ts`), so asking on it would spend a request per reply
 * on a box with neither Kokoro installed nor ClawBox AI linked. The engines
 * list is the box's own assertion and is right on both editions.
 */
export function speechEngineAvailable(engines: unknown): boolean | null {
  if (!Array.isArray(engines) || engines.length === 0) return null
  // An entry that does not STATE `configured` is silence too, and the rule
  // above is about silence: going quiet needs every engine to have said no,
  // not merely no engine to have said yes. A PARTIAL list — one engine
  // reporting `false` beside one that reports nothing — is not that answer,
  // and reading it as one would silence a box that speaks on the strength of a
  // field that never arrived. The route's own type makes
  // `configured` a required boolean, so this is hardening rather than a live
  // path; it is here so the code and the rule it is written under agree.
  const configured = engines.map(engine => (engine as { configured?: unknown } | null)?.configured)
  if (configured.some(value => value === true)) return true
  return configured.every(value => value === false) ? false : null
}

// `system`-role messages render as colored pill banners; `variant` picks
// the colour (red error, green confirmation, calm blue notice). Ignored for
// user/assistant.
type ChatMessage = BaseChatMessage & { variant?: 'success' | 'error' | 'stopped' | 'notice' }

/**
 * The line left where the owner pressed Stop. `ChatMessageRow` words it from
 * the variant; the text is only the fallback a surface without one would show.
 */
export function stoppedMarker(): ChatMessage {
  return { role: 'system', text: 'Stopped.', timestamp: Date.now(), variant: 'stopped' }
}

/**
 * The status line under a running turn: when it started (the clock counts from
 * here), what the harness last said it was doing, the spinner verb picked for
 * it, and whether the model has been heard from. Kept with a tab its owner
 * leaves mid-run, so coming back shows the same turn's line (TASK-2494).
 */
type TurnLine = { startedAt: number; status: string | null; verb: string | null; heardFrom: boolean }

/**
 * Whether the latest question already has this answer under it — a followed
 * turn's reply that the history read had already brought in (see `attachTurn`).
 */
function answerAlreadyShown(messages: readonly ChatMessage[], text: string): boolean {
  const answer = text.trim()
  if (!answer) return false
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role === 'user') return false
    if (message.role === 'assistant' && message.text.trim() === answer) return true
  }
  return false
}

// One selectable entry in the Hermes provider pill, as reported by
// /setup-api/hermes/models (which reads Hermes' live dashboard). Only rows the
// device has credentials for get this far — see the seeding effect.
interface HermesChatProvider {
  id: string
  name: string
}

interface ChatModelState {
  needsFlashModelMigration?: boolean
  activeOptionId: string | null
  activeModel: string | null
  activeSource: 'primary' | 'local' | null
  activeLabel: string | null
  options: Array<{
    id: string
    label: string
    model: string | null
    provider: string | null
    available: boolean
    settingsSection: 'ai' | 'localAi'
    isLocal: boolean
    /** The ChatGPT sign-in on this box predates the installed OpenClaw: the
     * credential is intact, the core just cannot route it. Signing in again is
     * the only fix, so the row must not say "set up in Settings" — that sends
     * the owner to re-enter something they already have. Also a Claude sign-in
     * whose stored credential is a dead refresh marker (`claudeSignInFenced`). */
    reauthRequired?: boolean
    /** The reasoning-effort levels the GATEWAY published for this model, off
     * its own `models.list` (see `readGatewayThinkingLevels` in
     * setup-api/chat/model/route.ts). Optional, and ABSENT is not "none": a
     * gateway that could not be asked, or a core too old to send the field,
     * leaves the header on ClawBox's local table. */
    thinkingLevels?: string[]
  }>
  primary: { available: boolean; label: string | null; model: string | null }
  /** `contextWindow`: what OpenClaw sizes a local turn against (TASK-2127).
   *  `external`: the slot holds the owner's external AI engine (TASK-2376). */
  local: { available: boolean; label: string | null; model: string | null; contextWindow?: number | null; external?: boolean }
  /** Providers this box authenticates to by SUBSCRIPTION only. The catalogue's
   * `availableOnSubscription` stamp says what a provider's subscription
   * surface carries; this says whether that applies to this device. Optional
   * so an older/partial payload reads as "no provider is subscription-only" —
   * unknown must not invent a restriction. */
  subscriptionProviders?: string[]
}

// Left dropdown is the provider selector — always show the friendly
// provider label (e.g. "Anthropic Claude", "OpenAI GPT") so users don't
// see a raw fully-qualified model id. When the provider has multiple
// curated models a secondary dropdown appears next to this one for
// model selection (see renderProviderModelPicker).
function getChatModelOptionText(option: ChatModelState['options'][number], trial = false) {
  // A trial's ClawBox AI is the claim's to set up, never the visitor's (TASK-3377).
  if (trial && option.provider === 'clawai' && (option.reauthRequired || !option.available)) return `${option.label} - Not ready yet`
  if (option.reauthRequired) return `${option.label} - Sign in again in Settings`
  if (!option.available) return `${option.label} - Set up in Settings`
  return option.label || option.id
}

/**
 * Would the effort picker's snap (the `[headerProvider]` effect in ChatPopup,
 * which re-reads the level persisted per provider) MOVE the picker if it ran
 * now against `state`? Its own rule, read off the same active row the
 * header's memos read it from.
 */
function thinkingSnapDue(state: ChatModelState, current: ThinkingLevel): boolean {
  const active = state.options.find((option) => option.id === state.activeOptionId)
  const provider = active?.provider ?? null
  if (!provider) return false
  const cfg = getProviderReasoningConfig(provider, active?.model ?? state.activeModel ?? null, active?.thinkingLevels)
  return readPersistedThinkingLevel(provider, cfg) !== current
}

function getProviderPillText(option: ChatModelState['options'][number], trial = false): string {
  const full = getChatModelOptionText(option, trial)
  if (!option.available) return full
  return chatProviderPillLabel(option.label ?? '') ?? full
}

import { claimSpokenReply, releaseSpokenReply, spokenReplyInterruptions, stopSpokenReply } from '@/lib/spoken-reply-playback'
import { typedReplyAutoPlays } from '@/lib/spoken-reply-autoplay'
import SnapPreviewOverlay from '@/components/SnapPreviewOverlay'
import { DESKTOP_GAP, DESKTOP_LAYERS, clampFloatingRect, desktopTop, edgeGap, dockedChatMaxWidth, dockedChatWidth, getSnapRect, MIN_DOCKED_CHAT_WIDTH, getSnapZone, shelfHeight, snapTargetAt, type SnapTarget, type SnapZone } from '@/lib/window-snap'
import { PHONE_HANDLE_PX } from '@/lib/phone-gestures'
import { ChatSplitDivider, useChatTabDrag, type TabDragZones } from '@/components/ChatSplitParts'
import { DEFAULT_SPLIT_RATIO, clampSplitRatio, readStoredSplit, splitBoxes, splitFits, splitStorageKey, writeStoredSplit, type ChatSplit, type SplitSide } from '@/lib/chat-split'
import { useKioskBarInset } from '@/lib/kiosk-bar-inset'
import { useTrialBannerInset } from '@/lib/trial-banner'
import { mainInsets, mainScreen } from '@/lib/desktop-screens'
import { useDeskScreens } from '@/lib/use-desk-screens'
import { extractImageFilesFromClipboard } from '@/lib/clipboard'
import {
  attachmentAcceptAttribute,
  type ChatAttachment,
  classifyStagingFailure,
  createPreviewUrl,
  isPreviewableImage,
  partitionAttachments, refusalReason,
  revokePreviews,
  type StagingFailure,
} from '@/lib/chat-attachments'
import { useChatFileDrop, useChatUploads } from '@/lib/use-chat-drop'
import { ChatDropOverlay, ChatUploadChips } from './ChatDropUploads'
import { useStickToBottom } from '@/lib/use-stick-to-bottom'
import { useVisibleArea } from '@/lib/use-visible-area'
import { usePortrait } from '@/lib/use-portrait'
import { useChatFullscreen, useChatTextScale } from '@/lib/use-chat-phone-layout'
import {
  ChatFullscreenButton, ChatHeaderStrip, ChatModelPill, ChatPhoneBar, ChatPhoneMenu, ChatPhonePickerGroup,
  ChatPhoneSheet, ChatPhoneSheetAction, ChatTextSizeBar, ChatTextSizeButton,
  type ChatPhoneMenuChat, type ChatPhonePicker,
} from '@/components/ChatPhoneChrome'
import LocalAiChatBanner, { LocalAiLeanNote, chatOnLocalAi, useLocalAiBannerDismissed, useLocalAiLoadingLabel } from '@/components/LocalAiChatBanner'
import LocalAiLongChatOffer from '@/components/LocalAiLongChatOffer'
import { useLocalAiLongChat } from '@/lib/use-local-ai-long-chat'
import { localModelsEn } from '@/lib/edition-translations/en-local-models'
import { isConfigBusyPayload } from '@/lib/config-conflict'
import { useT } from '@/lib/i18n'
import { useTr } from '@/lib/i18n-floor'
import {
  extractProviderModelId,
  isModelUsableOnSubscription,
} from '@/lib/provider-models'
import { chatgptReferenceProvider, isLegacyChatgptProvider } from '@/lib/chatgpt-subscription'
import { useProviderCatalog } from '@/hooks/useProviderCatalog'
// Hermes chat header. Deliberately a separate namespace from the OpenClaw
// pieces above: Hermes has its own provider slugs, its own model ids and its
// own reasoning vocabulary, and the whole point of REQ 1 is that the two never
// get mixed. The MODEL list is scoped by the same server contract the Hermes
// settings panel uses (GET /setup-api/hermes/models?provider=…) — no parallel
// client-side filtering exists.
import {
  useHermesModelOptions,
  DEGRADED_RETRY_ATTEMPTS,
  degradedRetryDelayMs,
} from '@/hooks/useHermesModelOptions'
import {
  hermesProviderLabel,
  hermesProviderPillLabel,
} from '@/lib/hermes-providers'
import {
  HERMES_REASONING_DEFAULT,
  HERMES_REASONING_LABELS,
  binaryReasoningLabel,
  binaryReasoningTriggerLabel,
  clampReasoningForProvider,
  hermesReasoningLevelsFor,
  isHermesReasoningLevel,
  isThinkingOnLevel,
  providerHasBinaryReasoning,
  type HermesReasoningLevel,
} from '@/lib/hermes-reasoning'
import { readHermesChatPrefs, writeHermesChatPrefs } from '@/lib/hermes-chat-prefs'
import { CLAWBOX_AI_FLASH_MODEL_ID, CLAWBOX_AI_CHAT_MODEL, CLAWBOX_AI_CHAT_MODEL_LABEL, isClawboxAiProvider } from '@/lib/clawbox-ai-models'
import { HeaderDropdown } from '@/components/HeaderDropdown'
import { buildDeviceConnectParams } from '@/lib/gateway-device-identity'
import VoiceTunnelDialog from '@/components/VoiceTunnelDialog'
import VoiceSecureNotice from '@/components/VoiceSecureNotice'
import { chatProviderPillLabel, shortModelPillLabel, REASONING_PILL_ICON } from '@/lib/chat-header-pills'
import { isLocalAiProviderId } from '@/lib/cloud-providers'
import {
  chatKeepsEarlierModel,
  conversationModelFor,
  withConversationModel,
  type ConversationModels,
} from '@/lib/chat-model-notice'

// ── Waiting for a generated picture ─────────────────────────────────────────
//
// `image_generate` returns as soon as the job is QUEUED, so its tool pill goes
// green long before there is anything to show. The picture lands 20-40s later
// in a SEPARATE background run, and that run's reply reaches this socket with
// its MEDIA: directive already stripped — which is why the image only appeared
// after a manual refresh: `chat.history` returns the stored text, directive
// intact, and the reload was the only thing ever asking for it.
//
// So the banner stays up from the tool call until the picture actually appears.
// Finding it is push-driven: the gateway's `session.message` event fires on
// every transcript append and carries the stored text, directive intact.
// Only a backstop: `session.message` pushes the append the moment it lands, so
// this exists for a gateway too old to have the subscription (or one that
// dropped the event as slow) — not as the normal path.
const IMAGE_GEN_BACKSTOP_MS = 20_000
const IMAGE_GEN_MAX_WAIT_MS = 4 * 60_000

/** What stays on screen of a reply cut off while it streamed, its pictures and files with it; null when it had said nothing. */
function keptReply(streamed: string): ChatMessage | null {
  const { text, images, audio, files } = splitAssistantMedia(dropUnfinishedDirective(streamed))
  if ((!text.trim() && !images.length && !audio.length && !files.length) || isSentinel(streamingEmailRefsText(text))) return null
  return { role: 'assistant', text, timestamp: Date.now(), images, audio: boundedAudio(audio), ...(files.length ? { files: boundedFiles(files) } : {}), unconfirmed: true }
}

// The newest server timestamp currently on screen — the line a later message
// has to be after to belong to the wait that starts now.
function newestTimestamp(msgs: ChatMessage[]): number {
  let newest = 0
  for (const m of msgs) if (m.timestamp > newest) newest = m.timestamp
  return newest
}

function countImages(msgs: ChatMessage[]): number {
  let total = 0
  for (const m of msgs) total += m.images?.length ?? 0
  return total
}

// 420, not the old 400, because of the header. The three selector pills spend
// ~120px on their own padding, chevrons and gaps, so a 400px panel left ~154px
// for the three LABELS — and the widest shipped default pairing, "Claude" +
// "Sonnet 4.6" + "Medium", needs 158 even after every redundant word has been
// squeezed out of it (see src/lib/chat-header-pills.ts). 20px is the whole
// remaining gap; measured in the device's own Chromium, every provider/model
// default in the catalog renders un-truncated at 420 and several did not at 400.
// 520×680, up from 420×500: with the model pills under the composer and a
// real header bar the popup reads as a small window, and the owner asked for
// one they can actually work in. The viewport still caps it (maxHeight below,
// and readStoredSize clamps a remembered size to the screen it is opened on).
const DEFAULT_SIZE = { w: 520, h: 680 }
const MIN_CHAT_HEIGHT = 250
// The docked panel keeps the old default width: it sits beside the desktop,
// where every extra pixel comes out of the windows next to it.
const DEFAULT_PANEL_WIDTH = 420

/**
 * The breathing room the docked chat keeps from the screen edges while it is
 * SPLIT in two (`splitShown`), with the popup's rounded corners.
 *
 * A docked chat at FULL height keeps only the hair a maximized window does
 * (`edgeGap`), with square corners (TASK-4007, the owner's ask).
 *
 * It is the DESKTOP's gap, not the chat's own, which is why the number comes
 * from `window-snap`. Exported because the desktop reserves the strip:
 * `page.tsx` adds it to the panel's width while the split is on screen
 * (`onSplitShown`), or a maximized window slides under it and shows through.
 */
export const CHAT_PANEL_GAP = DESKTOP_GAP
/** ChromeShelf's height — what the docked chat sits above. */
const SHELF_HEIGHT_PX = 56
// The floating popup's size survives a refresh and a close. Position does
// not: it is re-anchored to the mascot on every open, which is where the
// owner looks for it. The docked panel's width is the desktop's preference
// (initialPanelWidth), persisted by page.tsx, so it is not repeated here.
const SIZE_STORAGE_KEY = 'clawbox-chat-size'

// ── Chat tabs ──
// Every tab is its own session under the same agent — a separate conversation
// with the SAME assistant, not another agent. The main tab is the harness's
// main session: on OpenClaw the gateway's (the one Telegram, the desktop and
// every other surface share), on Hermes the desktop transcript. The others are
// sessions this popup minted through the adapter, which is what makes the
// strip one thing on both editions. The transcripts live with the transport.
//
// The LIST lives on the box (`/setup-api/chat/tabs`, chat-tabs.ts), so a tab
// opened on the phone is on the desktop's strip too (TASK-1159). What this
// browser keeps in localStorage is a cache of it — painted at once on mount,
// then replaced by the box's answer — plus two things that are this browser's
// own: which tab it has open, and the closes the box has not confirmed yet.
type ChatTab = ChatTabRecord
/**
 * What a tab was left with: its composer, its run and its transcript, put back when it is shown again.
 * `held`: no read has said yet whether that run still goes on, so its queue goes on waiting for one.
 */
interface TabStash { input: string; queuedSends: QueuedSend[]; attachments: ChatAttachment[]; runId: string | null; voiceTurnKey: string | null; askedTurnKey: string | null; turn?: TurnLine | null; held?: boolean; messages?: ChatMessage[] }
const heldTurn = (from: TabStash) => ({ runId: from.runId, voiceTurnKey: from.voiceTurnKey, askedTurnKey: from.askedTurnKey, turn: from.turn, held: true })
/**
 * A tab's composer on its way from a window or the split's second chat back to
 * the main chat (TASK-3880), which shows it again from its own stash: the
 * unsent text and the staged files must not be lost to the move.
 */
const composerHandoffs = new Map<string, TabStash>()
/**
 * Which chat releases a thumbnail that moved with a composer: the one that took
 * it over, nobody while it is on its way. One that never moved has no entry.
 */
const previewOwners = new Map<string, object | null>()
const previewsOf = (stash: TabStash) => [...stash.attachments, ...stash.queuedSends.flatMap(q => q.attachments)]
const ownPreviews = (stash: TabStash, owner: object | null) => {
  for (const { previewUrl } of previewsOf(stash)) if (previewUrl) previewOwners.set(previewUrl, owner)
}
const releaseOwnPreviews = (items: readonly { previewUrl?: string }[], owner: object | null) =>
  revokePreviews(items.filter(({ previewUrl }) => !previewUrl || !previewOwners.has(previewUrl) || previewOwners.get(previewUrl) === owner))
const handOverComposer = (key: string, stash: TabStash) => {
  ownPreviews(stash, null)
  composerHandoffs.set(key, stash)
}
/** A composer on its way that no chat will take: its thumbnails are nobody else's to release. */
const dropHandoff = (key: string) => {
  const stash = composerHandoffs.get(key)
  if (!stash) return
  composerHandoffs.delete(key)
  releaseOwnPreviews(previewsOf(stash), null)
}
/** The chats on the page, for a file that lands after its tab has moved. */
interface ComposerHost { session: () => string; add: (file: ChatAttachment) => void; draft: (text: string) => void; say: (text: string) => boolean; stash: (key: string) => TabStash | undefined }
const composerHosts = new Set<ComposerHost>()
/** An uploaded file goes to the tab it was added in, wherever that tab is now; a tab that is gone takes none. */
function deliverAttachment(key: string, file: ChatAttachment): void {
  const hosts = [...composerHosts]
  const host = hosts.find(h => h.session() === key)
  if (host) { host.add(file); return }
  const kept = composerHandoffs.get(key) ?? hosts.map(h => h.stash(key)).find(Boolean)
  if (kept) kept.attachments = [...kept.attachments, file]
  else revokePreviews([file])
}
/**
 * Spoken words go to the conversation they were said in, wherever that is now: sent
 * by the chat that shows it, or in line for when its tab is opened (`waits`). A full
 * line there takes none, so no message waiting in it is lost.
 */
function deliverSpoken(key: string, text: string): 'sent' | 'waits' | 'gone' {
  const hosts = [...composerHosts]
  const host = hosts.find(h => h.session() === key)
  if (host) return host.say(text) ? 'sent' : 'gone'
  const kept = composerHandoffs.get(key) ?? hosts.map(h => h.stash(key)).find(Boolean)
  if (!kept || kept.queuedSends.length >= MAX_QUEUED_SENDS) return 'gone'
  kept.queuedSends = [...kept.queuedSends, { id: uuid(), text: text.trim(), attachments: [], voice: true, asked: true }]
  return 'waits'
}
/** Tabs deleted while the split or a window showed them: that chat leaves nothing behind. */
const endedSplitTabs = new Set<string>()
const TABS_STORAGE_KEY = 'clawbox-chat-tabs'
/** Set once the owner dismisses the insecure-origin voice notice (TASK-2058). */
const VOICE_SECURE_NOTICE_DISMISSED_KEY = 'clawbox-chat-voice-secure-notice-dismissed'
/**
 * Each person's cached strip under their own name: two people who sign in on
 * one browser must never paint each other's tab labels, which are the first
 * words of a conversation. The owner keeps the key every browser already has.
 */
function tabsStorageKeyFor(chatUser: string | null | undefined): string {
  return chatUser ? `${TABS_STORAGE_KEY}:user:${chatUser}` : TABS_STORAGE_KEY
}
/** How long one sync of the tab list may take before it is given up on. */
const TAB_SYNC_TIMEOUT_MS = 10_000
/**
 * How often an open chat asks the box for the list while it is on screen.
 * Coming back to the tab or window asks at once; this only has to catch a tab
 * opened on the phone while the desktop sat untouched in front of the owner.
 */
const TAB_SYNC_POLL_MS = 60_000

/** A ClawBox user's chat: no run or team cards to draw, so none asked for (TASK-3060); Clawdle's canvases still come. */
const USER_CHAT_CARD_OPTIONS = { runs: false } as const

/** The transcript, as the tab strip's one panel. */
const TRANSCRIPT_PANEL_ID = 'chat-transcript-panel'
// What the phone's fullscreen strip and its text size button open (TASK-1157).
const HEADER_REGION_ID = 'chat-header-region'
const TEXT_SIZE_BAR_ID = 'chat-text-size-bar'
// The portrait phone's menu and model sheet (TASK-2778). The "+" sheet is
// 'chat-composer-options', the id of the row it stands in for.
const PHONE_MENU_ID = 'chat-phone-menu'
const MODEL_SHEET_ID = 'chat-model-sheet'
/**
 * A tab's DOM id, derived from its session key so the panel can name the
 * selected tab as its label without either side holding an index. `null` is the
 * main conversation, which has no tab key of its own.
 *
 * The key's punctuation is folded to `_` — an OpenClaw session key is
 * `agent:main:clawbox-…`, and while a colon is legal in an HTML id it has to be
 * escaped in every CSS selector that looks one up. `aria-controls` and
 * `aria-labelledby` are IDREFs and would not care; a later `querySelector`
 * would, and this is the cheaper end to fix it at. The fold is lossy, which is
 * harmless here: one id per open tab, and two live keys that differ only in
 * punctuation do not exist.
 */
const tabDomId = (key: string | null) =>
  `chat-tab-${key === null ? 'main' : key.replace(/[^A-Za-z0-9_-]/g, '_')}`

/**
 * The ✕ on a tab plate — it closes a side tab, and restarts main. One control
 * in two places, so its box, its hover ladder and its glyph are written once.
 *
 * 24x24 is the WCAG 2.5.8 floor, and the spacing exception does not apply: the
 * tab beside it is itself an activation target. So the BOX is the target and
 * the 10px glyph inside it is only the ink.
 */
const TAB_CONTROL_STYLE: React.CSSProperties = { marginLeft: 2, marginRight: -4, width: 24, height: 24, minWidth: 24, minHeight: 24, borderRadius: 6 }
const TabControlGlyph = () => (
  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
    <path d="M18 6L6 18M6 6l12 12" />
  </svg>
)

interface StoredTabs {
  tabs: ChatTab[]
  active: string | null
  /** Closed here, not yet confirmed by the box: sent again with every sync. */
  closed: string[]
  /**
   * The newest of the box's "last active conversation" records this browser
   * has accounted for — its own turns, the record it last followed, the one
   * that was current when the owner picked a tab here (TASK-1364, see
   * `conversationToFollow`). The box's clock, compared only with the box's.
   */
  seenActiveAt: number
}

const NO_STORED_TABS: StoredTabs = { tabs: [], active: null, closed: [], seenActiveAt: 0 }

function readStoredTabs(storageKey: string): StoredTabs {
  if (typeof window === 'undefined') return NO_STORED_TABS
  try {
    const raw = window.localStorage?.getItem(storageKey)
    if (!raw) return NO_STORED_TABS
    const parsed = JSON.parse(raw) as { tabs?: unknown; active?: unknown; closed?: unknown; seenActiveAt?: unknown }
    const tabs = (Array.isArray(parsed.tabs) ? parsed.tabs : [])
      .filter((t): t is ChatTab =>
        !!t && typeof t === 'object'
        // Any non-empty key: which transport it belongs to is judged when the
        // main session binds (`bindMainSession`), not here.
        && typeof (t as ChatTab).key === 'string' && (t as ChatTab).key.length > 0
        && typeof (t as ChatTab).label === 'string')
      // A role tab's agent too (TASK-3711): a tab's own window never syncs, and
      // a Hermes turn sent before the first sync must still reach the role.
      .map(t => ({ key: t.key, label: t.label, createdAt: typeof t.createdAt === 'number' ? t.createdAt : 0, autoLabel: t.autoLabel === true, seq: typeof t.seq === 'number' ? t.seq : undefined, ...(isRoleAgentId(t.agent) ? { agent: t.agent } : {}) }))
    const active = typeof parsed.active === 'string' && tabs.some(t => t.key === parsed.active) ? parsed.active : null
    const closed = (Array.isArray(parsed.closed) ? parsed.closed : [])
      .filter((k): k is string => typeof k === 'string' && k.length > 0)
    const seenActiveAt = typeof parsed.seenActiveAt === 'number' && Number.isFinite(parsed.seenActiveAt) && parsed.seenActiveAt > 0
      ? parsed.seenActiveAt
      : 0
    return { tabs, active, closed, seenActiveAt }
  } catch {
    return NO_STORED_TABS
  }
}

function writeStoredTabs(storageKey: string, stored: StoredTabs): void {
  try { window.localStorage?.setItem(storageKey, JSON.stringify(stored)) } catch { /* localStorage unavailable */ }
}

/** Two lists that would paint the same strip — so a sync that changed nothing re-renders nothing. */
function sameTabList(a: readonly ChatTab[], b: readonly ChatTab[]): boolean {
  return a.length === b.length && a.every((tab, i) => {
    const other = b[i]
    return tab.key === other.key && tab.label === other.label && tab.createdAt === other.createdAt
      && !!tab.autoLabel === !!other.autoLabel && tab.seq === other.seq && tab.agent === other.agent
  })
}

// Any touch screen, not the primary pointer alone: a tablet with a mouse paired
// to it still has its camera.
const touchQuery = () => window.matchMedia?.('(any-pointer: coarse)')
const readTouch = () => touchQuery()?.matches === true
function subscribeTouch(onChange: () => void): () => void {
  const query = touchQuery()
  query?.addEventListener?.('change', onChange)
  return () => query?.removeEventListener?.('change', onChange)
}

function readStoredSize(): { w: number; h: number } {
  if (typeof window === 'undefined') return DEFAULT_SIZE
  try {
    const raw = window.localStorage?.getItem(SIZE_STORAGE_KEY)
    if (!raw) return DEFAULT_SIZE
    const parsed = JSON.parse(raw) as { w?: unknown; h?: unknown }
    const w = typeof parsed.w === 'number' && Number.isFinite(parsed.w) ? parsed.w : DEFAULT_SIZE.w
    const h = typeof parsed.h === 'number' && Number.isFinite(parsed.h) ? parsed.h : DEFAULT_SIZE.h
    // A size saved on a big screen must not land the popup off a small one.
    return {
      w: Math.round(Math.max(MIN_CHAT_WIDTH, Math.min(w, window.innerWidth - 16))),
      h: Math.round(Math.max(MIN_CHAT_HEIGHT, Math.min(h, window.innerHeight - 16))),
    }
  } catch {
    return DEFAULT_SIZE
  }
}
// Floor for the chat window width. Below this the header selector pills would
// squeeze past a readable size, so the resize handles (floating + docked panel)
// and the rendered width all clamp here — the chat simply stops getting
// narrower instead of smashing the pills.
const MIN_CHAT_WIDTH = MIN_DOCKED_CHAT_WIDTH

// The gutter the floating popup keeps from every screen edge — the same 8px
// per side `readStoredSize` already reserves when it restores a remembered
// size. Drag and resize honour it too: without it the popup could be grown or
// dragged past the right/bottom edge, taking the header's dock and close
// buttons and the composer's send button off-screen with it, and nothing on the
// desktop brings a chat in that state back.
const VIEWPORT_MARGIN = 8

// The floating popup's height budget once it has been placed (dragged,
// resized or snapped) rather than anchored above the mascot.
const PLACED_SPARE_PX = 60
const PLACED_MAX_HEIGHT = `calc(100vh - ${PLACED_SPARE_PX}px)`
/** Less of the screen covered than this is a browser's own bar, not a keyboard. */
const KEYBOARD_MIN_PX = 100

/** How long the full-screen phone chat takes to come, and to go. */
export const PHONE_SLIDE_MS = 260
const phoneSlides = () => !window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches

/**
 * Put the floating popup where a drag or a resize has got to, straight onto
 * the DOM — the styles the render gives a PLACED popup (`pos` set), so the
 * commit at the end of the gesture writes nothing the popup is not already
 * showing. The first move off the mascot's anchor is the one that matters: the
 * popup stops hanging from `bottom` and takes the placed height budget, as the
 * per-move render used to make it do.
 */
function placeFloating(el: HTMLElement, at: { x: number; y: number }, size?: { w: number; h: number }): void {
  el.style.left = `${at.x}px`
  el.style.top = `${at.y}px`
  el.style.bottom = 'auto'
  el.style.maxHeight = PLACED_MAX_HEIGHT
  if (size) {
    el.style.width = `${size.w}px`
    el.style.height = `${size.h}px`
  }
}

const subscribeViewport = (onChange: () => void) => {
  window.addEventListener('resize', onChange)
  return () => window.removeEventListener('resize', onChange)
}
const ignoreViewport = () => () => {}
const viewportWidth = () => window.innerWidth
const viewportHeight = () => window.innerHeight
// What the placement read before there was a window to ask (`typeof window`).
const serverViewportWidth = () => 1000
const serverViewportHeight = () => 800

/**
 * The viewport's size, re-rendering the popup when it changes — but only while
 * `listening`: the floating popup that hangs above the mascot is the one
 * placement worked out from the window's size in render (its `left` is a share
 * of the width), and every other placement is either CSS that follows the
 * viewport by itself or a position the owner put it at. Read fresh on every
 * render either way, so a popup that is not listening still draws the size the
 * window has the next time anything renders it.
 *
 * It used to need nothing: the desktop re-rendered the chat for every 100 px of
 * a resize, every poll and the shelf clock, so the size in render was never
 * old for long. With the chat memoised that stopped — a window narrowed from
 * 1920 to 1280 px left the popup at the old `left`, entirely off the screen,
 * until the mascot was tapped again.
 */
function useViewportSize(listening: boolean): { w: number; h: number } {
  const subscribe = listening ? subscribeViewport : ignoreViewport
  const w = useSyncExternalStore(subscribe, viewportWidth, serverViewportWidth)
  const h = useSyncExternalStore(subscribe, viewportHeight, serverViewportHeight)
  return { w, h }
}


/**
 * Is this tool call the one that queues outgoing mail?
 *
 * Matched on the SUFFIX rather than on equality because the name that reaches
 * this surface is the host's, not ours: the MCP tool is registered as
 * `email_send`, and a gateway is free to hand it over namespaced
 * (`clawbox_email_send`, `mcp__clawbox__email_send`). Anchored at the end and
 * fenced by a separator so a future `email_send_bulk` does not silently inherit
 * this behaviour — and getting it wrong is cheap in one direction only: a miss
 * means the owner approves in Settings → Email exactly as before.
 */
export function isEmailSendTool(name: string): boolean {
  return /(?:^|[^A-Za-z0-9])email_send$/.test(name)
}

/**
 * One row of an approve or a delete answer, as the card should render it.
 *
 * `gesture` is what the owner pressed, because the route says `ok: true` for
 * its own success and a send and a deletion are not the same news. The same
 * word `settleCard` and `reconcileBatchCards` take, so all three producers of
 * an outcome weigh an ending against one vocabulary.
 *
 * A row the route could not act on carries the receipt's `ending` when there is
 * one: the draft was sent, deleted or refused somewhere else while the card sat
 * on screen, and the card settles on this answer, so "no longer waiting" over
 * all of them would be a permanent shrug where the box knows the truth.
 *
 * `kind` is the receipt's word and `ok` is the GESTURE'S verdict on it, which
 * is why both travel. The card writes the words from one and the colour from
 * the other; keying the colour off the ending alone painted a draft the owner
 * was deleting a triumphant green because Telegram had sent it a minute
 * earlier. Only `changed` returns nothing at all — that draft is still waiting,
 * and giving it an outcome would take its checkbox away for good.
 */
function emailRowOutcome(row: unknown, gesture: EmailGesture): EmailBatchOutcome[] {
  if (typeof row !== 'object' || row === null) return []
  const r = row as Record<string, unknown>
  if (typeof r.id !== 'string') return []
  const at = typeof r.at === 'number' ? { at: r.at } : {}
  const error = typeof r.error === 'string' ? { error: r.error } : {}
  // This card's own request landed, so what it asked for is what happened.
  if (r.ok === true) return [{ id: r.id, ok: true, kind: OWN_ENDING[gesture], ...at }]
  const ending = emailEnding(r.ending)
  if (ending) return [{ id: r.id, ok: endingAsAsked(ending, gesture), kind: ending, ...at, ...error }]
  // A duplicate with no receipt behind it: approveBatch's own word for a twin
  // this very batch covered. Good news under either gesture, for the reason
  // `endingAsAsked` gives.
  if (r.reason === 'duplicate') return [{ id: r.id, ok: endingAsAsked('duplicate', gesture), kind: 'duplicate', ...error }]
  // Nobody knows which ending it had, so there is nothing to compare the
  // gesture against.
  if (r.reason === 'gone') return [{ id: r.id, ok: false, kind: 'gone', ...error }]
  if (r.reason === 'changed') return []
  return [{ id: r.id, ok: false, ...error }]
}

/**
 * Why a draft this gesture named is still waiting, when one is.
 *
 * `emailRowOutcome` gives a refused row NO outcome on purpose — that draft is
 * still in the queue, and an outcome would take its checkbox away for good — and
 * `settleCard` then clears `requestError` and hands the card back live. On a
 * mixed answer, one draft deleted and one refused, the card therefore said
 * nothing at all about the refused one: the silent click this whole path was
 * rewritten to remove, in a smaller place.
 *
 * BOTH handlers need it, and not symmetrically. `cancelEmailBatch` throws on an
 * empty `outcomes`, so an ALL-refused delete was already loud; `approveEmailBatch`
 * has no such throw, so an all-refused approve settled in complete silence until
 * this sentence. Each side has its own regression test, because a revert of
 * either one leaves the other's green.
 *
 * The ROUTE'S OWN sentence, never a generic one invented here: it says which
 * way the draft moved, and a line written on this side would have to claim
 * something about the drafts that did go.
 */
function emailRefusalSentence(rows: unknown[]): string {
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue
    const r = row as Record<string, unknown>
    if (r.reason === 'changed' && typeof r.error === 'string' && r.error) return r.error
  }
  return ''
}

/** One coding-run card in the transcript (CodingAgentActivityPill's root). */
const CODING_CARD_SELECTOR = '[data-testid="coding-agent-activity"]'

/** The run ids of the cards drawn in `transcript`, top to bottom. */
function shownCodingCardIds(transcript: HTMLElement | null): string[] {
  if (!transcript) return []
  return Array.from(transcript.querySelectorAll(CODING_CARD_SELECTOR), el => el.getAttribute('data-run-id') ?? '')
}

/**
 * The main chat's tab strip under a point, when the point is over its header
 * row: where a tab's own window dropped by its header goes back to the chat
 * (TASK-3880). A window's own header and the split's second chat are not it.
 */
function mainStripAt(x: number, y: number, dragged: HTMLElement): HTMLElement | null {
  // Under another window the header is not there to drop on. The dragged one is always on top.
  const under = typeof document.elementsFromPoint === 'function' ? document.elementsFromPoint(x, y) : []
  const win = under.map(el => el.closest('[data-window-id], [data-chat-window]')).find(w => w && w !== dragged)
  for (const root of document.querySelectorAll<HTMLElement>('[data-testid="chat-popup"]:not([data-chat-session])')) {
    const head = root.querySelector('[data-testid="chat-header"]')?.getBoundingClientRect()
    const strip = root.querySelector<HTMLElement>('[data-testid="chat-tabs"]')
    if (win && win !== root) continue
    if (head && strip && x >= head.left && x <= head.right && y >= head.top && y <= head.bottom) return strip
  }
  return null
}

function ChatPopup({ isOpen, controlRef, covered = false, onClose, chatUser = null, orgMember = false, terminal = true, replySuggestions, onOpenFull, onOpenSettingsSection, onThinkingChange, onPanelModeChange, onSplitShown, initialPanelWidth, dockSide = 'right', onDockSideChange, rightInset = 0, leftInset = 0, floatingZIndex, onFocus, mascotX, mobile = false, tabletPanelWidth, trayMode = false, windowSession, windowTitle, windowAt, windowInstall, onOpenInWindow, onTabGone: onTabGoneProp, windowedSessions, paneBox, onBackToMain, openTab, onVoiceState }: ChatPopupProps) {
  const { t, locale } = useT()
  // A tab opened in a window of its own (see `windowSession`). Fixed for the
  // popup's life: the desktop mounts one popup per window.
  const pinned = !!windowSession
  const tr = useTr()
  // The kiosk bar's height on the laptop, and a trial box's banner's (0
  // everywhere else): the docked panel starts under them.
  const barInset = useKioskBarInset() + useTrialBannerInset()
  // The main monitor when the desktop is spread over several (null with one
  // screen): the chat docks to ITS right edge and floats above the crab on it.
  const deskScreens = useDeskScreens()
  // The words a failed turn is said in. A ref, because the gateway's event
  // handlers outlive the render that created them and must still speak the
  // owner's current language.
  const clawaiUsageSnapshot = useClawaiUsageSnapshot()
  // A trial ClawBox (TASK-3377): its ClawBox AI is the claim's, so a message
  // waits for that setup and a refused connection is never the visitor's to
  // sign in again. Not answered yet is not a trial.
  const trial = useSettledSessionUser()?.trial === true
  const trialRef = useRef(trial)
  const failureWordsRef = useRef<ChatFailureWords>({ t, locale })
  useEffect(() => {
    trialRef.current = trial
    failureWordsRef.current = { t, locale, clawaiUsage: clawaiUsageSnapshot.usage, timeZone: clawaiUsageSnapshot.timeZone, ...(trial ? { trial } : {}) }
  }, [t, locale, clawaiUsageSnapshot, trial])
  const [panelWidth, setPanelWidth] = useState<number | null>(initialPanelWidth && initialPanelWidth > 0 ? initialPanelWidth : null)
  // A PHONE never draws the docked panel. Its geometry is a desktop one — a
  // column anchored to the right edge at a width chosen on a big screen — which
  // a 390px viewport drew at x=-381: the header, the title, the new-chat and
  // dock buttons and every other way back out were off the left edge, with the
  // panel covering the whole home screen. The width itself is kept (the desktop
  // hands it back as `initialPanelWidth`), so widening the window docks the
  // chat again instead of losing the owner's layout.
  // A TABLET always draws it, at the layout's width (`tabletPanelWidth`).
  const tablet = !mobile && (tabletPanelWidth ?? 0) > 0
  const panelMode = tablet || (panelWidth !== null && !mobile)
  // A phone held upright gets its own input row: text, microphone and Send side
  // by side (TASK-1003); landscape shares one slot between the microphone and
  // Send. Either way up, the rest of the composer folds behind one control
  // (TASK-1157, below); the desktop keeps the one-row composer with everything
  // on show.
  const portraitComposer = usePortrait(mobile) && mobile
  // The phone's on-screen keyboard lies over the page without resizing it
  // (`resizes-visual`, layout.tsx): how much of this full-screen chat's bottom
  // it covers, null while it is down.
  const [keyboardPx, setKeyboardPx] = useState<number | null>(null)
  useEffect(() => {
    const view = window.visualViewport
    if (!isOpen || !mobile || !view) return
    const measure = () => {
      // Scaled back to the page's own pixels: a pinch-zoom is not a keyboard.
      const hidden = document.documentElement.clientHeight - view.height * view.scale
      // The room to leave is in the page's pixels as they are, zoomed or not.
      const below = document.documentElement.clientHeight - view.height - view.offsetTop
      setKeyboardPx(hidden > KEYBOARD_MIN_PX ? Math.max(0, Math.round(below)) : null)
    }
    measure()
    view.addEventListener('resize', measure)
    view.addEventListener('scroll', measure)
    return () => {
      view.removeEventListener('resize', measure)
      view.removeEventListener('scroll', measure)
    }
  }, [isOpen, mobile])
  // Fullscreen chat (TASK-1157): on a phone the header folds into a slim strip
  // and the composer keeps only the text box and its send action, so the
  // conversation gets the screen. On until the owner leaves it, and remembered
  // either way (lib/chat-phone-layout.ts). A phone only — the desktop never
  // reads it.
  //
  // Upright, a phone has no fullscreen mode (TASK-2778): its slim bar is the
  // only header there is, so the stored choice is neither read nor written
  // there and landscape keeps it.
  const [fullscreenPref, setFullscreenPref] = useChatFullscreen()
  // The mode the phone's landscape layout follows; upright it waits unused.
  const fullscreenMode = mobile && fullscreenPref
  const fullscreenChat = fullscreenMode && !portraitComposer
  // The conversation's text size, on a phone only; the desktop stays at 100%.
  const [textScalePref, setTextScalePref] = useChatTextScale()
  const textScale = mobile ? textScalePref : 1
  const [textSizeOpen, setTextSizeOpen] = useState(false)
  // The full header, opened from the strip for a moment while in fullscreen.
  const [headerPeek, setHeaderPeek] = useState(false)
  // The composer's pickers, attachment and Create, behind one control on a
  // phone: folded in fullscreen chat, on show otherwise, and either way the
  // owner can flip them — on a 390px screen three pickers and Create pushed
  // the conversation up by a whole row for a choice that changes once a week.
  const [composerOptionsOpen, setComposerOptionsOpen] = useState(!fullscreenMode)
  // Closing the chat, or switching fullscreen, puts both back where the mode
  // says they belong — otherwise a peek would come back open on the next
  // visit, which is not what "folded by default" means. Adjusted while
  // rendering (React's pattern for state that follows a value), so no frame is
  // drawn with the previous mode's regions.
  const layoutKey = !isOpen ? 'closed' : fullscreenMode ? 'fullscreen' : 'standard'
  const [layoutFor, setLayoutFor] = useState(layoutKey)
  if (layoutFor !== layoutKey) {
    setLayoutFor(layoutKey)
    setHeaderPeek(false)
    setComposerOptionsOpen(!fullscreenMode)
    if (!isOpen) setTextSizeOpen(false)
  }
  // Upright only (TASK-2778): the menu that holds what the slim bar leaves
  // out, the "+" sheet (attachment, Create, a picture) and the model pill's
  // sheet. Their own state, so a turn through portrait leaves landscape's
  // fold and peek as they were; closing the chat or turning the phone shuts
  // all three.
  const [phoneMenuOpen, setPhoneMenuOpen] = useState(false)
  const [plusSheetOpen, setPlusSheetOpen] = useState(false)
  const [modelSheetOpen, setModelSheetOpen] = useState(false)
  const phoneOverlaysKey = isOpen && portraitComposer
  const [phoneOverlaysFor, setPhoneOverlaysFor] = useState(phoneOverlaysKey)
  if (phoneOverlaysFor !== phoneOverlaysKey) {
    setPhoneOverlaysFor(phoneOverlaysKey)
    setPhoneMenuOpen(false)
    setPlusSheetOpen(false)
    setModelSheetOpen(false)
  }
  // Read by the hold-to-talk key, which listens on the window: the menu and
  // the sheets are modal, so the key must not start a recording behind them.
  const phoneOverlayOpenRef = useRef(false)
  useEffect(() => { phoneOverlayOpenRef.current = phoneMenuOpen || plusSheetOpen || modelSheetOpen }, [phoneMenuOpen, plusSheetOpen, modelSheetOpen])
  const toggleFullscreenChat = useCallback(() => {
    setFullscreenPref(!fullscreenPref)
  }, [fullscreenPref, setFullscreenPref])
  const [visible, setVisible] = useState(false)
  // A phone's chat slides away as it came, so it is drawn for that long after
  // `isOpen` ends: inert, and closed to everything else in here.
  const [leaving, setLeaving] = useState(false)
  const [wasOpen, setWasOpen] = useState(isOpen)
  if (wasOpen !== isOpen) {
    setWasOpen(isOpen)
    setLeaving(!isOpen && mobile && visible && phoneSlides())
  }
  useEffect(() => {
    if (!leaving) return
    const gone = setTimeout(() => setLeaving(false), PHONE_SLIDE_MS)
    return () => clearTimeout(gone)
  }, [leaving])
  const [status, setStatus] = useState<'connecting' | 'connected' | 'error'>('connecting')
  // Gateway is canonical; render an empty list until chat.history arrives.
  const [messages, setMessages] = useState<ChatMessage[]>([])
  // Read when a wait begins, to know what "a new picture" means.
  const messagesRef = useRef<ChatMessage[]>([])
  // The spoken reply currently playing, and the object URLs handed to bubbles
  // — declared up here because clearTranscript (below) releases them.
  const replyPlayerRef = useRef<HTMLAudioElement | null>(null)
  const spokenUrlsRef = useRef<string[]>([])
  // Give a reply that is already on screen its voice — the same decision the
  // live final makes (see voiceReply). Two paths reach it through this ref:
  // the ack-only history refetch and a switch back to a tab whose turn
  // finished while the owner was elsewhere (`live: false`).
  const voiceReplyRef = useRef<(aloud: boolean, asked: boolean, text: string, audio: string[], opts?: { live?: boolean }) => Promise<void>>(async () => {})
  // Bumped whenever the spoken replies are released (the transcript cleared,
  // the panel gone): a synthesis still in flight then belongs to a
  // conversation that no longer exists, and must create nothing.
  const speechGenerationRef = useRef(0)
  const releaseSpokenReplies = useCallback(() => {
    speechGenerationRef.current += 1
    replyPlayerRef.current?.pause()
    replyPlayerRef.current = null
    // A bubble's own player too: the conversation it was speaking is gone.
    stopSpokenReply()
    for (const url of spokenUrlsRef.current) { try { URL.revokeObjectURL(url) } catch { /* jsdom */ } }
    spokenUrlsRef.current = []
    // The notes those URLs carried go with them: a released clip has no player
    // left to say "cloud voice" or "press play" about.
    setCloudSpoken([])
    setAutoplayBlocked([])
  }, [])
  // Debounce for the pushed-append reconcile, and a stable handle on it — the
  // socket handler is built once and must not close over a stale callback.
  const transcriptReconcileTimerRef = useRef<ReconcileTimer['current']>(null)
  const reconcileTranscriptRef = useRef<() => Promise<void>>(async () => {})
  // Mirrors `generatingImage` for the socket handler and the reconcile, neither
  // of which re-subscribes when it changes.
  const generatingImageRef = useRef(false)
  // Set when a history read passes an envelope saying the image job failed.
  // A failed job produces no picture, so the count check that normally ends the
  // wait would never fire and the banner would sit there until it timed out.
  const imageFailedRef = useRef(false)
  // Timestamp the current wait started from; anything at or before it is a
  // previous generation's outcome, not this one's.
  const imageWaitFromRef = useRef(0)
  // Which agent harness backs this chat is resolved by `useHarnessAdapter`
  // below, together with what this box can actually do. Nothing here keeps its
  // own copy: a second source of truth for the harness is what let the
  // capability answer and the transport answer drift apart in the first place.
  // Hermes chat header — the same three controls the OpenClaw header has:
  // PROVIDER → MODEL (scoped to that provider) → THINKING EFFORT.
  //
  // All three are PER-INVOCATION overrides: `hermes -z --provider/--reasoning`
  // are documented as "for this invocation", so changing a pill never rewrites
  // config.yaml. The Hermes settings panel stays the only thing that persists a
  // device default; these choices persist in localStorage instead.
  //
  // Refs mirror the state so the send path can stay a stable useCallback([])
  // and read the values at send-time (a pill changed mid-run therefore applies
  // to the NEXT turn, never retroactively).
  const [hermesProviders, setHermesProviders] = useState<HermesChatProvider[]>([])
  const [hermesProvider, setHermesProvider] = useState('')
  const hermesProviderRef = useRef('')
  // The device's own configured pairing (config.yaml model.provider/default).
  // It is the floor: the only pairing we may assume without a live model list.
  const [hermesDevice, setHermesDevice] = useState<{ provider: string; model: string }>({ provider: '', model: '' })
  const hermesDeviceRef = useRef<{ provider: string; model: string }>({ provider: '', model: '' })
  // The user's explicit model pick, keyed BY PROVIDER — so a remembered
  // anthropic id can never leak into a ClawBox AI turn. Honoured only while the
  // pick is still in that provider's live list (see the `hermesModel` memo).
  const [hermesPicks, setHermesPicks] = useState<Record<string, string>>({})
  const hermesModelRef = useRef('')
  // The threaded session id and the provider/model the last turn ran on used to
  // live here. They describe what the TRANSPORT did, not what the header shows,
  // and holding them in the component is what forced "new chat" to reach into
  // transport state to clear them. They belong to the adapter now; resetting a
  // conversation is one call.
  const [hermesReasoning, setHermesReasoning] = useState<HermesReasoningLevel>(HERMES_REASONING_DEFAULT)
  const hermesReasoningRef = useRef<HermesReasoningLevel>(HERMES_REASONING_DEFAULT)
  // False until the level is real (from localStorage, from the device's
  // agent.reasoning_effort, or picked by the user) rather than the placeholder.
  const hermesReasoningKnownRef = useRef(false)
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
  // Queued while a run is in flight; drained one at a time on `final`.
  const [queuedSends, setQueuedSends] = useState<QueuedSend[]>([])
  // Synchronous mirrors of `sending` and the queue. A send handler can run in
  // the window between the commit that rendered `sending === false` and the
  // commit after the drain effect started the next queued run; deciding from
  // the render-time closures in that window started a SECOND run while one was
  // already in flight — which is how three accepted messages went unanswered
  // (TASK-517). The refs are written at the moment the fact changes, so a
  // stale closure cannot start a run it has no right to start.
  const sendingRef = useRef(false)
  const queuedSendsRef = useRef<QueuedSend[]>([])
  useEffect(() => { queuedSendsRef.current = queuedSends }, [queuedSends])
  // The status line under the thread while a turn runs: a ticking clock, and
  // whatever the harness last said it was doing ({kind:'status'} events — a
  // contract the popup used to ignore). Both are per-turn: armed when
  // `sending` flips true, cleared when it flips back.
  //
  // The clock TICKS in its own component (TurnClock): a once-a-second state
  // here re-rendered this whole popup for every second of every turn, even
  // with the chat closed. Only the moment the turn started lives here, and its
  // setter is also the render that puts this turn's verb on screen.
  const [turnStartedAt, setTurnStartedAt] = useState(0)
  const [turnStatus, setTurnStatus] = useState<string | null>(null)
  // The turn's spinner verb — "Percolating…", "Scuttling…" — picked once per
  // turn so the line does not flicker through the dictionary, and replaced by
  // the harness's own status text the moment one arrives.
  const turnVerbRef = useRef<string | null>(null)
  // Has this turn heard from the model yet — a token of the answer or a tool
  // step? Until it has, a turn on Local AI says the model is loading rather
  // than pick a verb (see `onLocalAi`). Latched for the turn, so a stream
  // that is cleared between tool steps does not bring the words back.
  const [turnHeardFrom, setTurnHeardFrom] = useState(false)
  // The line as it stands, for the tab switch to put down with the tab it
  // leaves (TASK-2494): a turn still running there keeps its own clock and
  // words, and coming back picks them up instead of starting a new count.
  const turnLineRef = useRef<TurnLine>({ startedAt: 0, status: null, verb: null, heardFrom: false })
  useEffect(() => {
    turnLineRef.current = { startedAt: turnStartedAt, status: turnStatus, verb: turnVerbRef.current, heardFrom: turnHeardFrom }
  }, [turnStartedAt, turnStatus, turnHeardFrom])
  // Set by `switchSession` when the tab it enters has a run still going; the
  // line is already back on screen, so the `sending` flip that comes with the
  // switch must not restart it. Read once — any later flip clears it.
  const resumedTurnRef = useRef(false)
  useEffect(() => {
    const resumed = resumedTurnRef.current
    resumedTurnRef.current = false
    if (!sending) { setTurnStatus(null); setTurnStartedAt(0); setTurnHeardFrom(false); return }
    if (resumed) return
    turnVerbRef.current = pickSpinnerVerb(turnVerbRef.current)
    setTurnStartedAt(Date.now())
  }, [sending])
  // Long pasted user messages the owner chose to unfold, keyed by position and
  // timestamp so a history reconcile cannot re-collapse a different message.
  const [expandedLong, setExpandedLong] = useState<Set<string>>(() => new Set())
  // Stable, so folding one message does not re-render every other bubble.
  const toggleLongMessage = useCallback((longKey: string) => {
    setExpandedLong(prev => {
      const next = new Set(prev);
      if (next.has(longKey)) next.delete(longKey);
      else next.add(longKey);
      return next;
    })
  }, [])
  const { toolCalls, toolCallsRef, applyToolEvent, clearToolCalls } = useChatToolCalls()
  useEffect(() => {
    if (sending && (streaming || toolCalls.length > 0)) setTurnHeardFrom(true)
  }, [sending, streaming, toolCalls])
  // The coding cards — one per run of its own and one per team, live then
  // settled — in the transcript's main tab. A delegated run outlives the tool
  // call that started it, so they are driven by the device's records rather
  // than the tool pills; the host (src/components/CodingChatCards.tsx, shared
  // with the full-page chat) owns the one poller, the owner's put-away set
  // (the × on a card, kept in the kv store for good) and the clock that lets
  // a card whose work finished cleanly leave on its own behind the 🤖 chip.
  //
  // The owner did not ask for an auto-hidden card to go, so it must not take
  // the keyboard with it: a card that holds the focus (Tab onto its Open,
  // say) hands it to the 🤖 chip, which appears in the same render and is the
  // way back to the card. Checked as the clock runs out, while the card is
  // still in the document; moved once the chip is.
  const restoreChipRef = useRef<HTMLButtonElement>(null)
  const focusRestoreChipRef = useRef(false)
  // A ClawBox user's chat draws no run card (`cardsForChat` names none for
  // it), so it asks the box for none either; its Clawdle canvases still come.
  const codingCards = useCodingChatCards(isOpen && !orgMember, (id) => {
    const focused = document.activeElement?.closest('[data-testid="coding-agent-activity"], [data-testid="coding-team-activity"]')
    if (focused?.getAttribute('data-run-id') === id || (focused?.getAttribute('data-team-id') && `team:${focused.getAttribute('data-team-id')}` === id)) focusRestoreChipRef.current = true
  }, chatUser === null ? undefined : USER_CHAT_CARD_OPTIONS)
  const nudgeCodingAgent = codingCards.nudge
  const refreshCodingAgent = codingCards.refresh
  // Clawdle's canvas cards ride in the same host; a `clawdle_*` tool nudges them.
  const nudgeClawdleCards = codingCards.clawdle.nudge
  const dismissedCodingRuns = codingCards.dismissed
  const dismissRunCard = codingCards.dismiss
  const autoHiddenCodingRuns = codingCards.hidden
  const restoreAutoHiddenCodingRuns = codingCards.restore
  const autoHiddenCodingRunCount = codingCards.autoHiddenCount
  useLayoutEffect(() => {
    if (!focusRestoreChipRef.current) return
    focusRestoreChipRef.current = false
    restoreChipRef.current?.focus()
  }, [autoHiddenCodingRuns])
  // Where the keyboard goes when the control holding it leaves with the card
  // or the chip it is on — a focused element that unmounts drops the focus to
  // <body>, out of the chat altogether.
  //
  // After ×: the NEIGHBOURING card's ×, the next one or else the one before,
  // the way closing a tab lands on the tab beside it, so the owner can put
  // several away in a row; with no card left, the 🤖 chip if there is one,
  // and otherwise the transcript itself — never the composer, which on a
  // phone would throw up the keyboard. After the 🤖 chip: the first card it
  // brought back. Only when the focus was on what is leaving (or nowhere, for
  // a browser that does not focus a pressed button), so a press never pulls
  // the keyboard out of somewhere else. Worked out from the document while
  // the card is still in it, and moved in the layout effect after the render
  // that takes it away — every render, since the ref is empty all but once.
  const transcriptRef = useRef<HTMLDivElement>(null)
  const focusAfterCardRef = useRef<
    { after: 'dismiss'; runId: string | null } | { after: 'restore'; shownBefore: ReadonlySet<string> } | null
  >(null)
  const dismissCodingRun = useCallback((id: string) => {
    if (dismissedCodingRuns.has(id)) return
    const active = document.activeElement
    const holder = active?.closest(CODING_CARD_SELECTOR)
    if (!active || active === document.body || holder?.getAttribute('data-run-id') === id) {
      const ids = shownCodingCardIds(transcriptRef.current)
      const at = ids.indexOf(id)
      focusAfterCardRef.current = { after: 'dismiss', runId: at < 0 ? null : (ids[at + 1] ?? ids[at - 1] ?? null) }
    }
    dismissRunCard(id)
  }, [dismissedCodingRuns, dismissRunCard])
  const restoreCodingRuns = useCallback(() => {
    if (autoHiddenCodingRunCount === 0) return
    if (document.activeElement === restoreChipRef.current) {
      focusAfterCardRef.current = { after: 'restore', shownBefore: new Set(shownCodingCardIds(transcriptRef.current)) }
    }
    restoreAutoHiddenCodingRuns()
  }, [autoHiddenCodingRunCount, restoreAutoHiddenCodingRuns])
  useLayoutEffect(() => {
    const target = focusAfterCardRef.current
    if (!target) return
    focusAfterCardRef.current = null
    const cards = Array.from(transcriptRef.current?.querySelectorAll<HTMLElement>(CODING_CARD_SELECTOR) ?? [])
    const card = target.after === 'dismiss'
      ? cards.find(el => target.runId !== null && el.getAttribute('data-run-id') === target.runId)
      : cards.find(el => !target.shownBefore.has(el.getAttribute('data-run-id') ?? ''))
    const control = card?.querySelector<HTMLElement>(
      target.after === 'dismiss' ? '[data-testid="coding-agent-activity-dismiss"]' : '[data-testid="coding-agent-activity-toggle"]',
    )
    if (control) control.focus()
    else if (restoreChipRef.current) restoreChipRef.current.focus()
    else transcriptRef.current?.focus({ preventScroll: true })
  })
  // Every chat control that opens an app window goes through here. On a phone
  // the chat is full screen ABOVE the one window the phone draws, so the
  // window would open out of sight and the press would look dead. Get out of
  // its way; on a desktop the chat stays beside the window. One rule for all
  // of them, not a patch per button: View on a run card was the one that
  // missed it (TASK-1065).
  const openFromChat = useCallback((open: () => void) => {
    open()
    if (mobile) onClose()
  }, [mobile, onClose])
  // The questions the agent is currently parked on, newest last.
  //
  // DELIBERATELY NOT PERSISTED. Every other thing a turn produces — the reply,
  // its pictures, its tool steps, its reasoning — is written into `ChatMessage`
  // and comes back from `chat-history-cache` after a refresh, because it is a
  // RECORD. A clarify is not: it is a control that only works while the agent
  // is still parked on that `requestId`, and the moment the page reloads that
  // wait is over. A card replayed from the cache would be an interactive-
  // looking widget inviting an answer that no route could deliver, which is
  // worse than no card at all. So it lives here, in transient state, and
  // `chat-history-cache.ts` gains no field for it.
  const [clarifies, setClarifies] = useState<ClarifyCardState[]>([])
  const clearClarifies = useCallback(() => {
    setClarifies(prev => (prev.length === 0 ? prev : []))
  }, [])
  // Outgoing mail the agent has queued and the owner has not agreed to yet.
  //
  // ONE CARD, however many drafts — see chat-email-batch.tsx for why the
  // reading is the safety mechanism and the click is only the gesture.
  //
  // NOT cleared when the turn ends, and that is the difference from
  // `clarifies` above: a clarify is a question the agent is PARKED on, so it
  // dies with the turn, while this card appears precisely BECAUSE the turn
  // finished and left mail waiting. Nothing here is lost if it goes anyway —
  // a draft still waiting is on disk and Settings → Email lists it, and one
  // that has been decided has a receipt there saying how.
  const [emailBatches, setEmailBatches] = useState<EmailBatchCardState[]>([])
  // Pending operator approvals, as the gateway reports them. Never a store of
  // our own: the harness owns the queue, its expiry and its first-answer-wins
  // resolution, and the next subscribe replays whatever is still open.
  const [approvals, setApprovals] = useState<ApprovalCard[]>([])
  // The clock the cards judge their own window against.
  //
  // A pending approval's window closes on its own, and the card has to stop
  // offering a button AT THAT MOMENT rather than at the next render that
  // happens to occur — a button that cannot work is the UI's own false
  // success, and pressing it would come back as "that did not reach the box"
  // over a gateway that answered perfectly well. One timeout at the earliest
  // expiry still ahead of this clock, never a ticker: an idle chat with a card
  // on screen must not re-render once a second on a Jetson.
  const [approvalNow, setApprovalNow] = useState(() => Date.now())
  useEffect(() => {
    const soonest = approvals.reduce(
      (min, card) => (card.status === 'pending' && card.expiresAtMs > approvalNow
        ? Math.min(min, card.expiresAtMs)
        : min),
      Number.POSITIVE_INFINITY,
    )
    if (!Number.isFinite(soonest)) return
    const timer = window.setTimeout(() => setApprovalNow(Date.now()), Math.max(0, soonest - Date.now()))
    return () => window.clearTimeout(timer)
  }, [approvals, approvalNow])
  // The `ask_user` questions the agent is parked on, as the gateway reports
  // them. Never a store of our own, for the reason the approvals above are
  // not: the gateway owns the queue, the ids, the expiry and the
  // first-answer-wins resolution, and `question.list` replays whatever is
  // still open — which is why, unlike a Hermes clarify, one of these survives
  // a reload.
  const [questions, setQuestions] = useState<QuestionCard[]>([])
  // Whether this connection has said what is still open in the conversation on screen, or failed to:
  // until then a message nobody pressed Send on could go out as the answer to a question not drawn yet.
  const [questionsRead, setQuestionsRead] = useState(false)
  /** The newest asking: one from before a switch away and back says nothing about this one. */
  const questionsAskedRef = useRef(0)
  // The clock those cards judge their own window against. One timeout at the
  // earliest expiry still ahead of it, never a ticker — an idle chat with a
  // card on screen must not re-render once a second on a Jetson. The same
  // shape as the approval clock above, and deliberately its own: a question's
  // 15-minute default and an approval's two minutes are different deadlines,
  // and one clock woken for either would re-render both sets.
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
  // The question this conversation is parked on. While there is one, a message
  // does not wait behind the turn: it takes the question back (TASK-3977).
  // Open until the gateway says otherwise, never by this browser's clock: one
  // running ahead would send the message into a question still being asked.
  const openQuestion = questions.find(card => card.status === 'pending')
  // The conversations whose question is being taken back right now. Several:
  // the owner may switch tabs before the first one is done.
  const withdrawingKeysRef = useRef(new Set<string>())
  // The last question + message tried: a refusal is not repeated until there
  // is another message, or another connection.
  const withdrawTriedRef = useRef('')
  /**
   * Which read of the approval queue is the current one.
   *
   * The reads overlap: the turn-end collect and a focus or timer tick can be in
   * flight together, and nothing makes two fetches of the same URL come back in
   * the order they were sent. That was harmless while an old answer could only
   * fail to ADD a card. It is not harmless now that an answer also decides what
   * has LEFT the queue: an older read, arriving second, would find the draft a
   * newer one had just reported as waiting missing from its own list and settle
   * the card as "decided somewhere else" — over a draft that is still waiting,
   * on a card the reconcile then skips for ever. So a superseded answer is
   * dropped; the read that superseded it is already on its way.
   */
  const emailQueueReadSeq = useRef(0)
  // Did this turn ask to send mail? Set from the tool stream and read once the
  // turn is over, so the approval queue is only consulted when there is a
  // reason to think something landed in it — rather than on every turn the box
  // ever answers.
  const emailSendSeenRef = useRef(false)
  const [isBootstrappingHistory, setIsBootstrappingHistory] = useState(false)

  // Where the answered cards stand. At the end of the transcript while anything
  // waits, and there still when it is answered (the outcome is announced where
  // the person is); from the reply that lands after them on, where they were
  // answered, whatever is said later.
  const asksOpen = clarifies.length > 0
    || questions.some(card => card.status === 'pending')
    || approvals.some(card => card.status === 'pending')
  const [asksSettled, setAsksSettled] = useState<{ at: number; after?: ChatMessage } | null>(null)
  if (asksOpen ? asksSettled !== null : asksSettled === null && questions.length + approvals.length > 0) setAsksSettled(asksOpen ? null : { at: messages.length, after: messages[messages.length - 1] })
  // A read keeps the newest messages only: the place moves up with the message it is after.
  let asksSettledAt = asksSettled?.at ?? null
  if (asksSettled?.after) {
    const { at, after } = asksSettled
    let i = Math.min(at, messages.length) - 1
    while (i >= 0 && !(messages[i].role === after.role && messages[i].text === after.text)) i--
    if (i >= 0) asksSettledAt = i + 1
  }
  const asksAt = asksSettledAt !== null
    && messages.slice(asksSettledAt).some(msg => msg.role === 'user' || (!sending && msg.role === 'assistant')) ? asksSettledAt : null
  const [errorMsg, setErrorMsg] = useState('')
  // Was connected, is not now, and is coming back by itself (TASK-3965).
  const [everConnected, setEverConnected] = useState(false)
  const away = everConnected && status === 'connecting'
  const [chatModelState, setChatModelState] = useState<ChatModelState | null>(null)
  const [switchingModel, setSwitchingModel] = useState(false)
  // Initialised to the always-safe level, not a speculative `high`: the real
  // value is snapped to the active provider's persisted choice (or that
  // provider's default) by the [headerProvider] effect below as soon as
  // chatModelState resolves. Starting at `off` means that if the socket
  // connects before the catalog does, the first wire push can't offer a
  // reasoning level a local (off-only) model would reject.
  const [thinkingLevel, setThinkingLevelState] = useState<ThinkingLevel>(SAFE_THINKING_LEVEL)
  // Mirrored and written through one helper, for the reason `applyStreaming`
  // is: the "Switched effort to …" confirmation was appended from INSIDE the
  // `setThinkingLevel` updater, so one click could add two lines to the
  // transcript. The ref is what lets the "did it actually change?" question be
  // answered without one. TASK-703.
  const thinkingLevelRef = useRef<ThinkingLevel>(SAFE_THINKING_LEVEL)
  const applyThinkingLevel = useCallback((next: ThinkingLevel) => {
    thinkingLevelRef.current = next
    setThinkingLevelState(next)
  }, [])
  const fileInputRef = useRef<HTMLInputElement>(null)
  const cameraInputRef = useRef<HTMLInputElement>(null)
  const touch = useSyncExternalStore(subscribeTouch, readTouch, () => false)
  const [attachments, setAttachments] = useState<ChatAttachment[]>([])
  // This chat, as the holder of its thumbnails (`previewOwners`).
  const [previewOwner] = useState(() => ({}))
  // Queued sends that came with a turn still running wait for the first read
  // of the conversation, which says whether it still is. `handedRunRef` is that
  // turn, for a chat that has not followed it itself.
  const [queueHeld, setQueueHeld] = useState(false)
  const handedRunRef = useRef<TabStash | null>(null)
  // A window or the split's second chat opens with the composer its tab had in
  // the main chat (TASK-3880): the draft is not left behind the move.
  useLayoutEffect(() => {
    const handed = windowSession ? composerHandoffs.get(windowSession) : undefined
    if (!windowSession || !handed) return
    composerHandoffs.delete(windowSession)
    ownPreviews(handed, previewOwner)
    if (handed.turn) {
      handedRunRef.current = handed
      setQueueHeld(true)
    }
    setInput(handed.input)
    setQueuedSends(handed.queuedSends)
    setAttachments(handed.attachments)
  }, [windowSession, previewOwner])
  // Bumped whenever the composer's attachments are abandoned (currently: on
  // close). An upload captures it at start and checks it before touching
  // state, so a slow request cannot repopulate a strip the user has left.
  const uploadGenerationRef = useRef(0)
  // This half or window went away and its tab did not: a late upload still has a composer to go to.
  const handedOverRef = useRef(false)
  // Why a staged upload failed, or null. Rendered next to the attachment
  // strip: the previous behaviour was to return early on a non-OK response,
  // which is indistinguishable to the user from a paste that never fired.
  const [attachmentError, setAttachmentError] = useState<(StagingFailure & { file: string }) | null>(null)
  // What is still on its way to the box — a chip per file or dropped folder,
  // so a big upload is not a composer that looks like nothing happened.
  const uploadTracker = useChatUploads()
  const beginUpload = uploadTracker.begin
  // The image the full-size preview is showing, or null when it is closed.
  // It carries the picture's accessible name as well as its URL: a screen
  // reader must not be told "generated image" after opening one the customer
  // sent, and the src alone cannot tell the two apart.
  const [preview, setPreview] = useState<{ src: string; alt: string; name?: string } | null>(null)
  // A run card's screenshot into that same preview: one function for the
  // chat's life, so the coding cards (memoized) are not redrawn for a new one.
  const previewRunShot = useCallback((src: string, alt: string) => setPreview({ src, alt }), [])
  const closePreview = useCallback(() => setPreview(null), [])
  // The desktop's one modal-dialog behaviour: focus in, Tab trapped, focus
  // restored, the page behind inerted, and Escape closing THIS and stopping
  // there — which is why the chat's own Escape handler needs no special case.
  // The message the full-message panel is showing, or null when it is closed.
  // Only the id lives here: the panel fetches the mail itself when it opens, so
  // no message content is held in this component's state or in the transcript.
  const [openEmailUid, setOpenEmailUid] = useState<number | null>(null)
  const closeEmail = useCallback(() => setOpenEmailUid(null), [])
  // True from the image_generate tool call until the picture arrives (or the
  // wait times out). Drives the banner AND the history polling.
  const [generatingImage, setGeneratingImage] = useState(false)
  // How many images the transcript held when the wait began — the picture has
  // landed once that count goes up. A count beats a timestamp here: the browser
  // may be a phone whose clock disagrees with the device's.
  const imageBaselineRef = useRef(0)
  // The COMPOSER's own picture wait, kept apart from `generatingImage` above.
  //
  // Two waits because they end in two different ways. `generatingImage` covers
  // a picture the AGENT is drawing: nothing hands the media back, so it polls
  // the transcript until the image count goes up. This one covers a picture the
  // BOX is fetching, where the call itself resolves with the media — so it ends
  // when the promise does, and sharing the other flag would start that poll and
  // let a history read paint the same picture the promise is about to.
  //
  // Tracked PER CONVERSATION, keyed by tab (null is the main one). It was one
  // component-wide flag, so a picture asked for in one tab put "Generating
  // image…" over another tab's transcript and greyed ITS picture button until
  // the request settled — while the picture itself already followed the rule
  // `dispatchTurn` and `loadHistory` follow and landed in the tab that asked.
  const [drawingTabs, setDrawingTabs] = useState<ReadonlySet<string | null>>(() => new Set())
  // The controllers behind them. Re-entry is decided from the ref, which does
  // not lag a rapid second click on one tab — two generations would be two
  // charges against the customer's daily allowance for one intent — and it
  // carries the aborts, so closing the popup can end every wait nobody is
  // watching any more.
  const drawingRef = useRef(new Map<string | null, AbortController>())
  const syncDrawingTabs = useCallback(() => {
    setDrawingTabs(new Set(drawingRef.current.keys()))
  }, [])

  // ── The Create button's wizard ──
  // The same card the Coding Agent app opens, over the composer: name, what
  // it should do, which starter. Create hands ONE message to this very chat
  // (through the window event the popup already listens for). Its state, the
  // `+` button's gate and the app's NEW_APP_EVENT hand-off are the shared
  // host's (src/components/CodingChatCards.tsx), so the full-page chat has
  // the same card.
  const newApp = useNewAppCard(openFromChat, !pinned)

  // ── Drag + resize state ──
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null)
  const [size, setSize] = useState<{ w: number; h: number }>(DEFAULT_SIZE)
  // The window's size, kept current while the placement reads it (see the
  // render's end): the popup hanging above the mascot (or the tray), whose
  // spot is worked out from the width, and — over a row of monitors — the
  // docked panel too, whose offsets from the main monitor's edges
  // (`mainInsets`) are measured against the viewport. A change of the monitors
  // themselves already re-renders the popup through `useDeskScreens`. A popup
  // the owner dragged or resized has a place of its own, and a phone's is
  // CSS: neither listens.
  const viewport = useViewportSize(isOpen && !mobile && (panelMode ? deskScreens !== null : pos === null))
  // Drag-to-edge snapping, the same zones the app windows use — the chat is a
  // draggable surface on the same desktop, and landing it against an edge had
  // no effect at all before.
  // The zone a drop would snap the chat to, and the monitor it would land on.
  const [snapPreview, setSnapPreview] = useState<SnapTarget | null>(null)
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; origX: number; origY: number } | null>(null)
  // A drag took the entrance burst off this opening of the chat (see
  // onDragStart); cleared when the chat closes, so the next open bursts.
  const burstTakenByDragRef = useRef(false)
  const popupRef = useRef<HTMLDivElement>(null)
  // Snapped to an edge or filling the desktop (TASK-3880), and the size and
  // place it had before: what dragging it away by its header, or Restore, gives back.
  const [snapped, setSnapped] = useState(false)
  const snappedRef = useRef(false)
  const beforeSnapRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null)
  // Which part of the desktop it fills, so it goes on filling it when the screen changes.
  const snapZoneRef = useRef<SnapZone>(null)
  useVisibleArea(popupRef, mobile && (isOpen || leaving))

  // Remembered size: read once on mount; written by the resize handler when
  // the pointer goes up (see handleResizeStart). Not by an effect on `size` —
  // that ran in the same commit as this restore, saw the default the state
  // still held, and wrote it over the remembered value; with StrictMode's
  // double-run of effects the second restore then read the default back.
  useEffect(() => {
    setSize(readStoredSize())
  }, [])

  // A tab's own window opens where the chat it came from placed it, once.
  const windowAtRef = useRef(windowAt ?? null)
  // Re-anchor to the mascot when reopened. The size is deliberately kept: the
  // owner resized it once and expects it to stay that way.
  useEffect(() => {
    burstTakenByDragRef.current = false
    if (isOpen) {
      // Kept on the screen at the size this window opens at (a cascade of them could reach its edge).
      const at = windowAtRef.current
      const opening = at ? readStoredSize() : null
      setPos(at && opening ? clampFloatingRect({ ...at, width: opening.w, height: opening.h }, VIEWPORT_MARGIN) : null)
      setPreview(null)
    }
    // The Create planner is NOT closed with the chat: it is a window of its own.
    else setGeneratingImage(false)
  }, [isOpen])

  // Provider id for the header model dropdown. Memoised on the active
  // option so the catalog hook below only re-fetches when the provider
  // actually changes — `chatModelState` is replaced on every status
  // poll, so depending on the whole object would refetch the catalog
  // on every poll tick.
  const headerProvider = useMemo<string | null>(() => {
    if (!chatModelState) return null
    const activeOption = chatModelState.options.find(
      (option) => option.id === chatModelState.activeOptionId,
    )
    return activeOption?.provider ?? null
  }, [chatModelState])
  // Fully-qualified model behind the active option.
  const headerModel = useMemo<string | null>(() => {
    if (!chatModelState) return null
    const activeOption = chatModelState.options.find(
      (option) => option.id === chatModelState.activeOptionId,
    )
    return activeOption?.model ?? chatModelState.activeModel ?? null
  }, [chatModelState])
  // What the gateway itself says the ACTIVE model takes, when the box has one
  // to ask. Memoised on the row rather than on the whole state, which is
  // replaced on every poll.
  const headerThinkingLevels = useMemo<string[] | undefined>(() => {
    if (!chatModelState) return undefined
    const activeOption = chatModelState.options.find(
      (option) => option.id === chatModelState.activeOptionId,
    )
    return activeOption?.thinkingLevels
  }, [chatModelState])
  const reasoningConfig = useMemo<ProviderReasoningConfig>(
    () => getProviderReasoningConfig(headerProvider, headerModel, headerThinkingLevels),
    [headerProvider, headerModel, headerThinkingLevels],
  )
  const visibleThinkingLevels = reasoningConfig.levels
  // Snap the displayed value to a level the active provider actually
  // supports. Without this the <select> would render a value with no
  // matching <option> and show empty when the user switches from a
  // provider that has e.g. `xhigh` to one that doesnt. The setter below
  // syncs `thinkingLevel` to this value once the provider settles, so
  // the wire payload also stays in sync.
  const effectiveThinkingLevel: ThinkingLevel = visibleThinkingLevels.includes(thinkingLevel)
    ? thinkingLevel
    : reasoningConfig.default
  // Is this chat on ClawBox AI? Both spellings count — `clawai` from the UI's
  // own normalisation and `deepseek` from the gateway config — which is why the
  // test lives in clawbox-ai-models.ts rather than being re-typed per call site.
  const isClawboxAiChat = isClawboxAiProvider(headerProvider)
  const chatProviderCatalog = useProviderCatalog(isClawboxAiChat ? null : headerProvider)
  // Does the greying-out rule apply to THIS box? `chatModelState` is refetched
  // whenever the provider changes or a configure lands, so this follows the
  // device rather than being sampled once at mount — a box that swaps a Claude
  // sign-in for an API key gets its full model list back without a reload.
  const headerOnSubscription = useMemo(
    () => !!headerProvider
      && !!chatModelState?.subscriptionProviders?.includes(headerProvider),
    [headerProvider, chatModelState],
  )
  // ── Hermes header: provider-scoped model list ──
  //
  // The scoping is SERVER-side (src/lib/hermes-model-options.ts): the hook asks
  // for `?provider=<slug>` and gets back that provider's models only, with a
  // `current` that is "" whenever the device's saved model belongs to a
  // different provider. There is nothing else in the payload to render, so the
  // reported bug — select Anthropic, still see a deepseek id — is structurally
  // impossible here, exactly as in the Hermes settings panel. No second,
  // client-side filter exists to drift from it.
  //
  // A non-empty `hermesProvider` is itself the Hermes signal: the only two
  // things that ever set it are the Hermes header's own picker and the Hermes
  // seeding fetch. Asking it rather than asking which harness is running keeps
  // this above the transport, which is resolved further down.
  const { scope: hermesScope, loading: hermesModelsLoading } = useHermesModelOptions(
    hermesProvider || null,
  )
  // Whether the model pill should hold its place while the new provider's list
  // arrives. Switching provider drops `scope` to null by design — showing the
  // OLD provider's models would be the foreign-vendor bug this whole module
  // exists to prevent — but unmounting the pill made the header visibly
  // collapse to "Provider + Thinking" for a second and then reflow when the
  // models landed. Two layout shifts where none is needed.
  //
  // `hadModelPill` remembers that the pill was showing a moment ago, so a
  // provider that has one model still never grows a
  // pointless picker.
  const hadModelPill = useRef(false)
  const hermesModelCount = hermesScope?.models.length ?? 0
  useEffect(() => {
    if (!hermesModelsLoading) hadModelPill.current = hermesModelCount > 1
  }, [hermesModelsLoading, hermesModelCount])
  const showModelPill = hermesModelsLoading ? hadModelPill.current : hermesModelCount > 1

  // DERIVED, never effect-synced: a remembered pick the newly selected provider
  // doesn't serve is dropped on the spot, so the pill can never sit on a
  // foreign vendor's id — not even for a single frame.
  const hermesModel = useMemo(() => {
    if (hermesProvider === 'clawai') return CLAWBOX_AI_FLASH_MODEL_ID
    const models = hermesScope?.models ?? []
    const picked = hermesPicks[hermesProvider]
    if (picked && models.some(m => m.id === picked)) return picked
    if (models.length) return hermesScope?.current || hermesScope?.defaultModel || models[0].id
    // No live list for this provider (dashboard unreachable, or a provider that
    // exposes no enumerable /v1/models). The ONLY pairing safe to assume is the
    // device's own, because that is what it is running right now; for anything
    // else we send no -m at all and let hermes fall back to its configured
    // default rather than guess an id that provider may not serve.
    return hermesProvider && hermesProvider === hermesDevice.provider ? hermesDevice.model : ''
  }, [hermesScope, hermesPicks, hermesProvider, hermesDevice])

  // Whether the scoped list for the CURRENT provider has landed. Lets the send
  // path tell "this provider genuinely has no models" apart from "the list is
  // still in flight" — the hook nulls `scope` while a newly selected provider's
  // request is running, and those two need very different messages.
  const hermesScopeReadyRef = useRef(false)

  // Keep the send-time refs in step with what is rendered.
  useEffect(() => { hermesScopeReadyRef.current = Boolean(hermesScope) }, [hermesScope])
  useEffect(() => { hermesProviderRef.current = hermesProvider }, [hermesProvider])
  useEffect(() => { hermesModelRef.current = hermesModel }, [hermesModel])
  // Only the levels the SELECTED provider actually accepts. ClawBox AI rejects
  // `ultra` outright (HTTP 400 reasoning_effort: unknown), so offering it would
  // be offering a guaranteed failed turn.
  const hermesReasoningOptions = useMemo(
    () => hermesReasoningLevelsFor(hermesProvider),
    [hermesProvider],
  )
  // What the pill DISPLAYS and what we send: a user sitting on Ultra who
  // switches to ClawBox AI lands on the nearest supported level rather than
  // showing a value with no matching option.
  const hermesEffectiveReasoning = useMemo(
    () => clampReasoningForProvider(hermesProvider, hermesReasoning),
    [hermesProvider, hermesReasoning],
  )
  useEffect(() => { hermesReasoningRef.current = hermesEffectiveReasoning }, [hermesEffectiveReasoning])
  useEffect(() => { hermesDeviceRef.current = hermesDevice }, [hermesDevice])

  // The on-device model's dial is a thinking SWITCH, not an effort scale — its
  // backend has two states and no graded middle (see hermes-reasoning.ts). It
  // therefore borrows two levels from the shared vocabulary to stand for the
  // ends, and must not label them "Minimal"/"Max" as though the scale applied.
  //
  // Plain functions, not useMemo/useCallback: all three are called inline while
  // rendering and none is passed to a memoised child, so a hook would allocate
  // a dependency array and a closure per render and save nothing.
  const hermesBinaryReasoning = providerHasBinaryReasoning(hermesProvider)
  /* hermes-reasoning.ts is the vocabulary the CLI speaks and stays English —
     a route imports it. The words on the CONTROL are worded here, with that
     English as the floor, exactly as the effort pill below does: this dial is
     the last one on the composer that still read "Thinking off" on a German
     desktop. Two-state providers get their own pair of keys rather than the
     effort scale's, because "Thinking on" and "High" are different sentences. */
  /** Full label for the open menu. */
  const hermesReasoningLabel = (level: HermesReasoningLevel) => {
    const binary = binaryReasoningLabel(hermesProvider, level)
    if (binary !== null) {
      const on = isThinkingOnLevel(hermesProvider, level)
      return tr(on ? 'chat.thinkingOn' : 'chat.thinkingOff', binary)
    }
    return tr(`chat.effort.${level}`, HERMES_REASONING_LABELS[level])
  }
  /** Compact label for the closed pill, which shares a tight width budget. */
  const hermesReasoningTriggerLabel = (level: HermesReasoningLevel) => {
    const binary = binaryReasoningTriggerLabel(hermesProvider, level)
    if (binary !== null) {
      const on = isThinkingOnLevel(hermesProvider, level)
      return tr(on ? 'chat.thinkingPillOn' : 'chat.thinkingPillOff', binary)
    }
    return tr(`chat.effort.${level}`, HERMES_REASONING_LABELS[level])
  }

  const hermesProviderName = useCallback(
    (id: string) => hermesProviderLabel(id, hermesProviders.find(p => p.id === id)?.name),
    [hermesProviders],
  )

  // Text of the header's provider pill. Also feeds the model pill, which drops
  // whatever this already says (see shortModelPillLabel).
  const hermesProviderPill = useMemo(
    () => hermesProviderPillLabel(
      hermesProvider,
      hermesProviders.find(p => p.id === hermesProvider)?.name,
    ),
    [hermesProvider, hermesProviders],
  )

  const changeHermesProvider = useCallback((id: string) => {
    if (id === hermesProviderRef.current) return
    setHermesProvider(id)
    writeHermesChatPrefs({ provider: id })
    // The session is deliberately KEPT: switching provider mid-conversation
    // must not throw the conversation away. The turn is routed correctly on a
    // resumed session (verified — the billing record shows the new provider);
    // the only casualty was the agent's SELF-knowledge, because a resumed
    // session keeps the system prompt it was created with and the transcript
    // still contains its earlier "I am X" claims. The adapter therefore
    // tells it about the switch on the next turn instead.
    setMessages(msgs => [...msgs, {
      role: 'system',
      text: `Switched to ${hermesProviderName(id)}.`,
      timestamp: Date.now(),
      variant: 'success',
    }])
  }, [hermesProviderName])

  const changeHermesModel = useCallback((id: string) => {
    const provider = hermesProviderRef.current
    if (!provider) return
    setHermesPicks(prev => (prev[provider] === id ? prev : { ...prev, [provider]: id }))
    // Read-modify-write: `models` is a nested map, so a shallow merge of the
    // patch alone would drop every other provider's remembered pick.
    writeHermesChatPrefs({ models: { ...readHermesChatPrefs().models, [provider]: id } })
    // Session kept — see changeHermesProvider. From Hermes v0.22.4 a resumed
    // session keeps the model it started on, so the pick applies to the next
    // new chat, and the line over the composer (`chatKeepsModel`) says so for
    // as long as the header and the conversation disagree.
  }, [])

  const changeHermesReasoning = useCallback((next: string) => {
    const level: HermesReasoningLevel = isHermesReasoningLevel(next) ? next : HERMES_REASONING_DEFAULT
    if (level === hermesReasoningRef.current) return
    hermesReasoningKnownRef.current = true
    setHermesReasoning(level)
    writeHermesChatPrefs({ reasoning: level })
    // A two-state provider has no "effort" to switch — the pill and the menu
    // both say Thinking on/off, and the confirmation has to agree with them.
    // Reads the ref, not the memoised label, so this stays dependency-free
    // like the rest of the header's change handlers.
    const thinking = binaryReasoningTriggerLabel(hermesProviderRef.current, level)
    setMessages(msgs => [...msgs, {
      role: 'system',
      text: thinking
        ? `Switched thinking to ${thinking}.`
        : `Switched effort to ${HERMES_REASONING_LABELS[level]}.`,
      timestamp: Date.now(),
      variant: 'success',
    }])
  }, [])

  // Sync panel width from parent (handles async preferences load after mount)
  useEffect(() => {
    if (initialPanelWidth && initialPanelWidth > 0 && panelWidth === null) {
      setPanelWidth(initialPanelWidth)
    }
  }, [initialPanelWidth]) // eslint-disable-line react-hooks/exhaustive-deps -- panelWidth excluded: one-way sync from parent, must not re-trigger on local resize

  // Over a row of monitors the docked panel is DRAWN no wider than the main
  // monitor's own cap (`dockedChatMaxWidth`) whatever width it has: one dragged
  // wider by an older build, or kept while the main monitor changed to a
  // narrower one. Only drawn: the width stays the owner's, so a main monitor
  // that is narrow for a while (a trial layout, a monitor off) does not cut it
  // for good — the desktop reserves its strip with the same cap
  // (`dockedChatWidth`). Nothing changes with one screen.
  const drawnPanelWidth = panelWidth !== null ? dockedChatWidth(panelWidth, deskScreens !== null) : null

  // The width a CLOSED chat was docked at, or null when it was floating.
  // Closing has to hand the desktop its strip back (a window must not be
  // squeezed for a panel nobody can see), and the only way to say that is
  // `onPanelModeChange(0)` — which also drops the dock. So the layout the owner
  // chose is remembered here and put back on the next open: the X used to turn
  // a docked panel into a 520x680 floating popup.
  const dockedBeforeCloseRef = useRef<number | null>(null)

  // Give the desktop its strip back while the chat is closed, and take the
  // dock back when it opens again.
  useEffect(() => {
    // Not on a tablet: its panel is the layout's, and the desktop reserves
    // the strip from the chat being open (page.tsx), so the owner's own dock
    // is left exactly as the desktop had it.
    if (tablet) return
    if (!isOpen && panelMode) {
      dockedBeforeCloseRef.current = panelWidth
      setPanelWidth(null)
      onPanelModeChange?.(0)
      return
    }
    // Not on a phone: the dock is a desktop layout (see `panelMode`), and
    // taking it back here would hand the desktop a strip to reserve for a panel
    // this viewport does not draw. The width is held until the window is wide
    // enough again, which re-runs this effect.
    if (isOpen && !panelMode && !mobile && dockedBeforeCloseRef.current !== null) {
      const restored = dockedBeforeCloseRef.current
      dockedBeforeCloseRef.current = null
      setPanelWidth(restored)
      onPanelModeChange?.(restored)
    }
  }, [isOpen, panelMode, panelWidth, mobile, tablet, onPanelModeChange])

  // The width the panel was docked at before Undock, so Dock to right puts it
  // back rather than at the default: a brief undock used to cost a resized
  // panel its size — 858 became 420, and 420 is what was then persisted (the
  // UI sweep of 2026-09-07). The memory is this page's alone: the desktop
  // persists `ui_chat_panel_width` as 0 the moment the panel undocks (the
  // width doubles as its docked flag), so a reload while undocked still docks
  // at the default.
  const widthBeforeUndockRef = useRef<number | null>(null)

  // Docks to `side` (Dock to left / Dock to right), or undocks a docked panel.
  const togglePanelMode = useCallback((side: 'left' | 'right') => {
    if (panelMode) {
      widthBeforeUndockRef.current = panelWidth
      setPanelWidth(null)
      onPanelModeChange?.(0)
    } else {
      const width = widthBeforeUndockRef.current ?? DEFAULT_PANEL_WIDTH
      onDockSideChange?.(side)
      setPanelWidth(width)
      onPanelModeChange?.(width)
    }
    setPos(null)
  }, [panelMode, panelWidth, onPanelModeChange, onDockSideChange])

  const handlePanelResizeStart = useCallback((e: React.MouseEvent | React.TouchEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const startX = 'touches' in e ? e.touches[0].clientX : e.clientX
    const startW = popupRef.current?.getBoundingClientRect().width ?? DEFAULT_PANEL_WIDTH
    // The width the last move wrote, for a gesture that ends without a point
    // of its own to read (see `onCancel`).
    let lastW: number | null = null
    // The handle is the edge facing the desktop: dragging it toward the
    // desktop widens the panel — leftward on the right, rightward on the left.
    const toward = dockSide === 'left' ? -1 : 1
    const onMove = (ev: MouseEvent | TouchEvent) => {
      const cx = 'touches' in ev ? ev.touches[0].clientX : (ev as MouseEvent).clientX
      // At most 60% of the screen it docks on: the MAIN monitor over a row of
      // monitors, where 60% of the whole row covered the main one and more.
      const newW = Math.max(MIN_CHAT_WIDTH, Math.min(startW - toward * (cx - startX), dockedChatMaxWidth()))
      lastW = newW
      // Direct DOM update during drag — no React re-renders. The width the
      // render draws: where that is the one it drew before, it writes nothing.
      const drawnW = dockedChatWidth(newW, deskScreens !== null) + 'px'
      if (popupRef.current) popupRef.current.style.width = drawnW
      // The split's second chat and its divider stand over the same column.
      document.querySelectorAll<HTMLElement>('[data-chat-split-follower]').forEach(el => { el.style.width = drawnW })
    }
    const detach = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('touchmove', onMove)
      window.removeEventListener('touchend', onUp)
      window.removeEventListener('touchcancel', onCancel)
    }
    const onUp = (ev: MouseEvent | TouchEvent) => {
      detach()
      // Commit final width to React state + notify parent
      const cx = 'changedTouches' in ev ? ev.changedTouches[0].clientX : (ev as MouseEvent).clientX
      const finalW = Math.max(MIN_CHAT_WIDTH, Math.min(startW - toward * (cx - startX), dockedChatMaxWidth()))
      setPanelWidth(finalW)
      onPanelModeChange?.(finalW)
    }
    // A touch the system CANCELLED (the browser or the OS took the gesture)
    // ends the resize at the width on screen, the one the last move wrote:
    // the cancel carries no point the owner chose. Unhandled, the panel kept
    // that width while the state — and the strip the desktop reserves beside
    // it — kept the old one, and the next touch anywhere went on resizing.
    const onCancel = () => {
      detach()
      if (lastW === null) return
      setPanelWidth(lastW)
      onPanelModeChange?.(lastW)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('touchmove', onMove)
    window.addEventListener('touchend', onUp)
    window.addEventListener('touchcancel', onCancel)
  }, [onPanelModeChange, dockSide, deskScreens])

  // A window's way back to the main chat, for the header drag below (set once `composerRef` is).
  const backToMainRef = useRef<(() => void) | null>(null)
  // The header drag in progress, so a window that goes away mid-drag takes it down.
  const dragEndRef = useRef<(() => void) | null>(null)
  useEffect(() => () => {
    dragEndRef.current?.()
    backToMainRef.current = null
  }, [])
  const onDragStart = useCallback((e: React.PointerEvent) => {
    e.preventDefault()
    const el = popupRef.current
    // One pointer owns the drag: another finger neither restarts, moves nor ends it.
    const { pointerId } = e
    if (!el || (dragRef.current && dragRef.current.pointerId !== pointerId)) return
    dragEndRef.current?.()
    const rect = el.getBoundingClientRect()
    dragRef.current = { pointerId, startX: e.clientX, startY: e.clientY, origX: rect.left, origY: rect.top }
    // The size being dragged: a snapped window takes its old one back on the first move.
    let box = { w: rect.width, h: rect.height }
    // Where it stood before any snap: kept across a drag out and a snap back in.
    const free = snappedRef.current ? beforeSnapRef.current : { x: rect.left, y: rect.top, w: rect.width, h: rect.height }
    // Where the last move put the popup, committed to state once on the drop.
    // The moves themselves write the DOM (`placeFloating`) the way the docked
    // panel's resize does: a `setPos` per pointer event re-rendered this whole
    // popup about sixty times a second for as long as the drag lasted.
    let moved: { x: number; y: number } | null = null
    // The snap plate this drag has put up, so a move that keeps it (or keeps
    // none) asks nothing of React. Handing the setter an unchanged value is
    // not free: after a commit React may still run this whole component once
    // before it notices the state did not move.
    let shownTarget: SnapTarget | null = null
    // The main chat's strip under the pointer, when this is a window that can go back to it.
    let shownStrip: HTMLElement | null = null
    const onMove = (ev: PointerEvent) => {
      const d = dragRef.current
      if (!d || ev.pointerId !== pointerId) return
      // A snapped or filled window dragged away by its header gets its old size
      // back under the pointer, as an app window does (ChromeWindow). A press
      // that barely moves — a click, half a double-click — leaves it as it is.
      if (snappedRef.current) {
        if (Math.hypot(ev.clientX - d.startX, ev.clientY - d.startY) < 4) return
        snappedRef.current = false
        setSnapped(false)
        if (free) {
          box = { w: free.w, h: free.h }
          const at = clampFloatingRect({ x: ev.clientX - free.w / 2, y: ev.clientY - 18, width: free.w, height: free.h }, VIEWPORT_MARGIN)
          d.origX = at.x
          d.origY = at.y
          d.startX = ev.clientX
          d.startY = ev.clientY
          placeFloating(el, at, box)
          setSize(box)
        }
      }
      // Clamped to the screen the popup is being dragged on: dropped below the
      // bottom edge its composer is unreachable, and dropped past the right one
      // its close button is. A popup taller or wider than the viewport lands at
      // the top-left gutter, where its header is at least on screen.
      const x = d.origX + (ev.clientX - d.startX)
      const y = d.origY + (ev.clientY - d.startY)
      // The top gutter starts under the kiosk bar on the laptop (0 elsewhere):
      // a header dropped under it could not be grabbed again. Over a row of
      // monitors the bottom is the bottom of the monitor the chat is on.
      const next = clampFloatingRect({ x, y, width: box.w, height: box.h }, VIEWPORT_MARGIN)
      if (!moved) {
        // What the first move's render did to the entrance burst: a drag pins
        // the popup to its resting state (see `animation` on the popup), so a
        // burst still playing stops where it would have ended. And it stays
        // off until the chat is next opened — the render after a drop used to
        // put the burst back and replay it, at whatever moment that render
        // happened to come.
        burstTakenByDragRef.current = true
        el.style.animation = ''
      }
      moved = { x: next.x, y: next.y }
      placeFloating(el, moved)
      const strip = backToMainRef.current ? mainStripAt(ev.clientX, ev.clientY, el) : null
      if (strip !== shownStrip) {
        shownStrip?.removeAttribute('data-drop-target')
        strip?.setAttribute('data-drop-target', '')
        shownStrip = strip
      }
      // Over the strip the drop is "back to the chat", not a snap.
      const target = strip ? null : snapTargetAt(ev.clientX, ev.clientY, rightInset, shownTarget, leftInset)
      if (target !== shownTarget) {
        shownTarget = target
        setSnapPreview(target)
      }
    }
    // Both ends of the drag — the drop and a cancel — take the gesture down
    // the same way: its listeners and the snap plate.
    const detach = () => {
      dragRef.current = null
      dragEndRef.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      shownStrip?.removeAttribute('data-drop-target')
      if (shownTarget) setSnapPreview(null)
    }
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      detach()
      // Let go over the main chat's strip: the tab goes back to it. A click on a
      // header that lies over the strip is no drag.
      if (Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) >= 4 && backToMainRef.current && mainStripAt(ev.clientX, ev.clientY, el)) {
        backToMainRef.current()
        return
      }
      // Read the zone from the RELEASE point, not from the preview state: a
      // pointerup can arrive without a preceding pointermove (a click that
      // barely moved), and reusing a stale preview would snap on a drag that
      // never reached an edge.
      const zone = getSnapZone(ev.clientX, ev.clientY, rightInset, leftInset)
      // On the monitor the chat was dropped on.
      const rect = getSnapRect(zone, rightInset, { x: ev.clientX, y: ev.clientY }, leftInset)
      if (!rect) {
        if (moved) setPos(moved)
        return
      }
      // Honour the chat's own floor. `getSnapRect` divides the screen, and half
      // of a narrow window is narrower than the chat can render.
      const snappedPos = { x: rect.x, y: rect.y }
      const snappedSize = { w: Math.max(MIN_CHAT_WIDTH, rect.width), h: Math.max(MIN_CHAT_HEIGHT, rect.height) }
      // Written here as well as committed: React only writes a style that
      // differs from what it LAST rendered, and a snap that lands where the
      // popup was before the drag would leave the moved DOM where the drag
      // left it.
      placeFloating(el, snappedPos, snappedSize)
      setPos(snappedPos)
      setSize(snappedSize)
      beforeSnapRef.current = free
      snapZoneRef.current = zone
      snappedRef.current = true
      setSnapped(true)
    }
    // A pointer the system CANCELLED — the browser or the OS took the gesture
    // for itself — ends the drag where the chat stands, as a release there
    // would, but snaps nothing: the owner never let go, so a plate the drag
    // happened to be showing is no answer (ChromeWindow's cancel, for the
    // same reason). Unhandled, the popup stayed where the moves had written it
    // while `pos` still said "above the mascot", and the move listener stayed
    // armed for the next touch anywhere. That state is also what the
    // window-size listener reads: with `pos` null a resize re-rendered the
    // anchored `left` over a popup the drag had given a `top` and
    // `bottom: auto`, and the chat landed half in one place and half in the
    // other. Committing the place it stands closes both.
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      detach()
      if (moved) setPos(moved)
    }
    dragEndRef.current = detach
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }, [rightInset, leftInset])

  const handleResizeStart = useCallback((edge: string, e: React.MouseEvent | React.TouchEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const el = popupRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    // A size the owner draws is the size now: nothing is left to go back to.
    if (snappedRef.current) { snappedRef.current = false; setSnapped(false) }
    // Snap to absolute x/y positioning so all edges work correctly
    setPos({ x: rect.left, y: rect.top })
    const clientX = 'touches' in e ? e.touches[0].clientX : e.clientX
    const clientY = 'touches' in e ? e.touches[0].clientY : e.clientY
    const start = { x: clientX, y: clientY, w: rect.width, h: rect.height, left: rect.left, top: rect.top }
    // The rect the moves last wrote, committed on release. Declared before
    // the move handler that assigns it, so the closure never reaches into
    // its temporal dead zone however the handlers come to be wired.
    let last: { x: number; y: number; w: number; h: number } | null = null
    const onMove = (ev: MouseEvent | TouchEvent) => {
      const cx = 'touches' in ev ? ev.touches[0].clientX : (ev as MouseEvent).clientX
      const cy = 'touches' in ev ? ev.touches[0].clientY : (ev as MouseEvent).clientY
      const dx = cx - start.x
      const dy = cy - start.y
      let newW = start.w, newH = start.h, newX = start.left, newY = start.top
      // Each edge stops at the viewport gutter as well as at the size floor:
      // dragging the bottom-right corner past the screen used to keep growing
      // the popup, pushing the send button and the header's controls off it.
      // The floor wins on a screen too small for it — a chat clipped at the
      // edge is still usable, one narrower than MIN_CHAT_WIDTH is not.
      const vw = window.innerWidth
      const vh = window.innerHeight
      if (edge.includes('r')) newW = Math.max(MIN_CHAT_WIDTH, Math.min(start.w + dx, vw - start.left - VIEWPORT_MARGIN))
      if (edge.includes('b')) newH = Math.max(MIN_CHAT_HEIGHT, Math.min(start.h + dy, vh - start.top - VIEWPORT_MARGIN))
      // Growing leftward/upward moves the far edge, which is what has to stay
      // inside: the right edge is fixed at `start.left + start.w`.
      if (edge.includes('l')) { newW = Math.max(MIN_CHAT_WIDTH, Math.min(start.w - dx, start.left + start.w - VIEWPORT_MARGIN)); newX = start.left + (start.w - newW) }
      if (edge.includes('t')) { newH = Math.max(MIN_CHAT_HEIGHT, Math.min(start.h - dy, start.top + start.h - VIEWPORT_MARGIN - desktopTop())); newY = start.top + (start.h - newH) }
      // Straight onto the DOM, and into state once on release — the same
      // reason as the drag: a `setSize` + `setPos` per move re-rendered the
      // whole popup for every pointer event of the resize.
      last = { x: newX, y: newY, w: newW, h: newH }
      placeFloating(el, { x: newX, y: newY }, { w: newW, h: newH })
    }
    // The release, and a touch the system CANCELLED: a resize has no snap to
    // leave out, so a cancel ends it exactly as letting go there would — at
    // the size on screen, remembered. Unhandled, the popup kept the size the
    // moves wrote while the state and the remembered size kept the old one,
    // and the next touch anywhere went on resizing it.
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('touchmove', onMove)
      window.removeEventListener('touchend', onUp)
      window.removeEventListener('touchcancel', onUp)
      // The size the owner let go at is the one to remember — once per
      // resize, not once per pointer move.
      if (last) {
        setSize({ w: last.w, h: last.h })
        setPos({ x: last.x, y: last.y })
        // The remembered size is the main chat's: a tab's window is sized on its own.
        if (!pinned) try { window.localStorage?.setItem(SIZE_STORAGE_KEY, JSON.stringify({ w: last.w, h: last.h })) } catch { /* localStorage unavailable */ }
      }
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('touchmove', onMove)
    window.addEventListener('touchend', onUp)
    window.addEventListener('touchcancel', onUp)
  }, [pinned])

  // A window's Maximize and Restore (and a double-click on its header): fill the
  // desktop, or go back to the size and place from before.
  const toggleMaximize = useCallback(() => {
    const el = popupRef.current
    if (!el) return
    if (snappedRef.current) {
      const back = beforeSnapRef.current
      snappedRef.current = false
      setSnapped(false)
      if (!back) return
      const at = clampFloatingRect({ x: back.x, y: back.y, width: back.w, height: back.h }, VIEWPORT_MARGIN)
      placeFloating(el, at, { w: back.w, h: back.h })
      setPos(at)
      setSize({ w: back.w, h: back.h })
      return
    }
    const rect = el.getBoundingClientRect()
    const fill = getSnapRect('top', rightInset, { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }, leftInset)
    if (!fill) return
    const at = { x: fill.x, y: fill.y }
    const to = { w: Math.max(MIN_CHAT_WIDTH, fill.width), h: Math.max(MIN_CHAT_HEIGHT, fill.height) }
    beforeSnapRef.current = { x: rect.left, y: rect.top, w: rect.width, h: rect.height }
    placeFloating(el, at, to)
    setPos(at)
    setSize(to)
    snapZoneRef.current = 'top'
    snappedRef.current = true
    setSnapped(true)
  }, [rightInset, leftInset])

  const wsRef = useRef<WebSocket | null>(null)
  const pendingRef = useRef<Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>>(new Map())
  const sessionKeyRef = useRef<string>('')
  /** What the hello of `ws` granted; it says nothing about the socket after it. */
  const grantedRef = useRef<{ ws: WebSocket | null; scopes?: string[] } | null>(null)
  // ── Tabs ──
  // `activeTabKeyRef` is what the hello handler binds the socket to on every
  // (re)connect — a gateway bounce or a provider switch must bring the owner
  // back to the tab they were on, not to main. null = the main session.
  // Fixed for the popup's life: signing in as someone else reloads the desktop.
  const tabsStorageKeyRef = useRef(tabsStorageKeyFor(chatUser))
  const storedTabs = useRef(readStoredTabs(tabsStorageKeyRef.current)).current
  const [tabs, setTabs] = useState<ChatTab[]>(storedTabs.tabs)
  // ── The split (TASK-3880) ──
  // The second chat of the docked panel: one tab, above or below the main
  // chat. Read once; a session the strip no longer has is dropped quietly.
  const splitStorageKeyRef = useRef(splitStorageKey(chatUser))
  const [split, setSplit] = useState<ChatSplit | null>(() => {
    if (pinned || mobile) return null
    const stored = readStoredSplit(splitStorageKeyRef.current)
    if (stored && !storedTabs.tabs.some(tb => tb.key === stored.session)) writeStoredSplit(splitStorageKeyRef.current, null)
    return stored && storedTabs.tabs.some(tb => tb.key === stored.session) ? stored : null
  })
  const splitRef = useRef(split)
  // Whether two chats fit follows the window while a split is up, or can be offered.
  const splitViewport = useViewportSize(isOpen && (split !== null || (panelMode && !pinned && !mobile)))
  const commitSplit = useCallback((next: ChatSplit | null) => {
    splitRef.current = next
    setSplit(next)
    writeStoredSplit(splitStorageKeyRef.current, next)
  }, [])
  // The tab left the strip — closed here, or on another device: a window or
  // the split showing it goes with it.
  const onTabGone = useCallback((key: string) => {
    onTabGoneProp?.(key)
    dropHandoff(key)
    if (windowedRef.current?.includes(key)) endedSplitTabs.add(key)
    if (splitRef.current?.session === key) {
      endedSplitTabs.add(key)
      commitSplit(null)
    }
  }, [onTabGoneProp, commitSplit])
  // Which place a tab is on screen in besides the main chat's: the split, or a
  // window of its own. One session is never shown twice, so choosing such a tab
  // takes the owner to that place instead (`switchSession`).
  const windowedRef = useRef(windowedSessions)
  // By the render too: the strip it draws marks the tabs from this.
  windowedRef.current = windowedSessions
  // Written by the render, once the split's room is known (`splitShown`): a split
  // that does not fit, or a chat that is not docked, shows no second chat, and its
  // tab is then an ordinary one.
  const splitShownRef = useRef(false)
  const placeOf = useCallback((key: string): 'split' | 'window' | null =>
    splitRef.current?.session === key && splitShownRef.current ? 'split' : windowedRef.current?.includes(key) ? 'window' : null, [])
  // Not for the main chat to move to by itself: on screen elsewhere, or in a
  // split that only waits for room.
  const placedElsewhere = useCallback((key: string) => placeOf(key) !== null || splitRef.current?.session === key, [placeOf])
  const focusPlace = useCallback((key: string) => {
    // A window is raised by the desktop; either way its composer takes the keys.
    if (placeOf(key) === 'window') onOpenInWindow?.(key, '', null)
    window.requestAnimationFrame(() => {
      const root = [...document.querySelectorAll('[data-chat-session]')].find(el => el.getAttribute('data-chat-session') === key)
      root?.querySelector<HTMLElement>('textarea')?.focus()
    })
  }, [placeOf, onOpenInWindow])
  // A tab's own window shows its tab and no other. The tab the split shows is
  // never ALSO on screen in the main chat (a reload mid-move can leave it so).
  const restoredActive = storedTabs.active !== null && storedTabs.active === split?.session ? null : storedTabs.active
  const [activeTabKey, setActiveTabKey] = useState<string | null>(windowSession ?? restoredActive)
  const activeTabKeyRef = useRef<string | null>(windowSession ?? restoredActive)
  /** Is THIS conversation waiting on a composer picture? See `drawingTabs`. */
  const drawing = drawingTabs.has(activeTabKey)
  const [mainSessionKey, setMainSessionKey] = useState('')
  const mainSessionKeyRef = useRef('')
  // Sessions whose turn is still running while another tab is shown. The
  // popup keeps ONE set of in-flight state, so leaving a tab mid-turn puts
  // that state down and remembers the session here; the `chat` handler
  // clears the entry when the terminal event for that key arrives, and marks
  // the tab unread so the owner knows there is something to read.
  const busyKeysRef = useRef<Set<string>>(new Set())
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set())
  const [unreadKeys, setUnreadKeys] = useState<Set<string>>(() => new Set())
  // The composer a tab was left with: its draft and the turns queued behind
  // its running one. Restored when the tab is shown again, so text typed for
  // one conversation is never sent into another.
  const tabStashRef = useRef<Map<string, TabStash>>(new Map())
  // Bumped when a closed tab's stash is dropped: the queued-thumbnail sweep
  // runs again on it, since the queue on screen need not change at all.
  const [droppedStashes, setDroppedStashes] = useState(0)
  // A run that died in a background tab leaves NOTHING in the transcript to
  // explain itself — the error line is client-side only. It is kept here when
  // the terminal event goes by and handed over when the tab is next shown.
  const tabErrorsRef = useRef<Map<string, string>>(new Map())
  // Bumped on every tab switch so the sticky reasoning level is pushed to the
  // session that is now bound (the effect below cannot see a ref change).
  const [sessionEpoch, setSessionEpoch] = useState(0)
  // The adapter, for the two stable callbacks below that run inside the socket
  // handshake and cannot re-create themselves when it changes.
  const adapterRef = useRef<HarnessAdapter | null>(null)
  // ── Agent roles (TASK-3711) ──
  // The roles installed on this box, which the + offers a chat with and which
  // a role's tab needs to still be there to send. null until the box has
  // answered (or when it cannot: not the owner, an older build) — and then no
  // tab is ever said to have lost its role.
  const [installedRoles, setInstalledRoles] = useState<Array<{ id: string; agentId: string; name: string; firstTask: string; icon: string; removing?: boolean }> | null>(null)
  // Those a chat is offered with: not one whose removal was cut short, which the box refuses.
  const chatRoles = useMemo(() => installedRoles?.filter(r => !r.removing), [installedRoles])
  // The install of each role this page last read, by agent.
  const roleInstallsRef = useRef<ReadonlyMap<string, number>>(new Map())
  // The install each Hermes role tab was opened on, by tab key: what it names in
  // its reset and Stop, so the box refuses them once the role was installed
  // again. Set once: a later read of the list (the menu, a change) does not move
  // an open tab to the new install, only asking for the role's chat does. A tab's
  // own window starts with what the chat it was opened from knew.
  const tabInstallsRef = useRef<Map<string, number>>(new Map(windowSession && typeof windowInstall === 'number' ? [[windowSession, windowInstall]] : []))
  // The read a role's chat was asked for with, by tab key, until it answers with the role's install: that
  // answer is what the tab is bound to, and what its reset, Stop and close wait for.
  const roleAsksRef = useRef<Map<string, Promise<ReadonlyMap<string, number> | null>>>(new Map(windowSession && typeof windowInstall === 'object' ? [[windowSession, windowInstall]] : []))
  const bindRoleTabs = useCallback(() => {
    for (const tab of tabsRef.current) {
      const install = tab.agent ? roleInstallsRef.current.get(tab.agent) : undefined
      if (install !== undefined && !tabInstallsRef.current.has(tab.key) && !roleAsksRef.current.has(tab.key)) tabInstallsRef.current.set(tab.key, install)
    }
  }, [])
  // Reads overlap (mount, the change event, a role chat, the menu): only the newest one's answer is kept.
  const rolesReadSeqRef = useRef(0)
  // Resolves to the installs ITS read answered with, also when a newer one's is the list kept.
  const loadRoles = useCallback(async (): Promise<ReadonlyMap<string, number> | null> => {
    const seq = ++rolesReadSeqRef.current
    bindRoleTabs() // tabs that came after the last read, before a newer one
    const listed = await readAgentRoles()
    if (!listed) return null
    const installed = listed.filter(r => r.installed)
    const installs = new Map(installed.flatMap(r => typeof r.install === 'number' ? [[r.agentId, r.install] as const] : []))
    if (seq === rolesReadSeqRef.current) {
      roleInstallsRef.current = installs
      bindRoleTabs()
      setInstalledRoles(installed.map(r => ({ id: r.id, agentId: r.agentId, name: r.name, firstTask: r.firstTask, icon: r.icon, removing: r.removing })))
    }
    return installs
  }, [bindRoleTabs])
  useEffect(() => {
    void loadRoles()
    const onChanged = () => { void loadRoles() }
    window.addEventListener(AGENT_ROLES_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(AGENT_ROLES_CHANGED_EVENT, onChanged)
  }, [loadRoles])

  // ── The strip on every device (TASK-1159) ──
  // Every sync sends the whole cached list and the closes the box has not
  // confirmed — the merge on the box only ever adds, names a placeholder or
  // closes, so repeating it is harmless — and only the answer to the LATEST
  // request is applied. An older answer cannot know about a tab opened since,
  // and the newer request carries it anyway; a local change bumps the counter
  // the moment it is made, so no answer already in flight can undo it.
  const tabsRef = useRef<ChatTab[]>(storedTabs.tabs)
  const closedTabsRef = useRef<string[]>(storedTabs.closed)
  /** Ends a call placed in a conversation that is closed or cleared (useChatCall, below). */
  const hangUpInRef = useRef<(key: string, keepCards?: boolean) => boolean>(() => false)
  const dropCallRequestRef = useRef(() => {})
  const tabSyncSeqRef = useRef(0)
  // ── Where the owner left off (TASK-1364) ──
  // The strip was one list on every device, but which tab was OPEN stayed this
  // browser's own: a conversation started on the desktop sat on the phone's
  // strip while the phone opened main, so carrying on from the phone meant
  // finding the right tab by hand. The box now keeps the conversation the owner
  // last sent a turn in (`active` beside the list, chat-tabs.ts); a device
  // opens that one when the owner ARRIVES — the chat mounted or opened, its
  // window or tab come back to — and the record is newer than anything this
  // browser has accounted for. Never on the minute poll, never under a turn
  // running here, and never over a tab picked by hand after the record.
  const seenActiveAtRef = useRef(storedTabs.seenActiveAt)
  /** The box's latest record, and the tabs it listed with it — what a follow may open. */
  const boxActiveRef = useRef<ChatActiveRecord | null>(null)
  const boxListedRef = useRef<ChatTab[]>([])
  /** Has the box answered once on this mount? Until it has, an arrival waits for it. */
  const boxAnsweredRef = useRef(false)
  /** The owner arrived and the box's record has not been weighed since. */
  const followPendingRef = useRef(true)
  /** A tab was picked here by hand: the record the next answer carries predates it. */
  const absorbRecordRef = useRef(false)
  const statusRef = useRef(status)
  useEffect(() => { statusRef.current = status }, [status])
  const canWriteRef = useRef(false)
  const markActiveSeen = useCallback((at: number) => {
    if (!(at > seenActiveAtRef.current)) return
    seenActiveAtRef.current = at
    writeStoredTabs(tabsStorageKeyRef.current, { tabs: tabsRef.current, active: activeTabKeyRef.current, closed: closedTabsRef.current, seenActiveAt: at })
  }, [])
  /**
   * Weigh the box's record for a pending arrival and answer the session to
   * open instead of `current`, or null. Consumes the arrival once the box has
   * answered — a record of nothing, or one this browser has seen, is the
   * answer too. While the socket is down the arrival waits for the reconnect's
   * bind, which is the moment a phone coming back from the background is
   * actually here. While a turn of this device's own is running the arrival is
   * spent WITHOUT moving and without marking the record seen: the owner is
   * watching that reply, and a pending arrival left standing would be acted on
   * by whatever answer came next — the minute tick, long after they arrived.
   * Their next arrival asks again.
   */
  const pickFollowTarget = useCallback((current: string, binding = false): string | null => {
    // A tab's own window never moves to another conversation.
    if (pinned || !followPendingRef.current || !boxAnsweredRef.current) return null
    const main = mainSessionKeyRef.current
    if (!main) return null
    if (!binding && statusRef.current !== 'connected') return null
    followPendingRef.current = false
    // Nor while a message typed here waits for the gateway: it would be sent wherever the chat had moved to.
    if ((!binding && sendingRef.current) || pendingSendsRef.current.length > 0) return null
    const owns = (key: string) => adapterRef.current?.ownsSessionKey(key) ?? false
    const listed = (key: string) => tabsRef.current.some(tb => tb.key === key) || boxListedRef.current.some(tb => tb.key === key)
    const { follow, seenAt } = conversationToFollow({
      record: boxActiveRef.current,
      seenAt: seenActiveAtRef.current,
      current,
      main,
      // Nor does a bind go to a tab whose composer is on its way back: only a switch takes that along.
      canOpen: (key) => owns(key) && listed(key) && !placedElsewhere(key) && !(binding && composerHandoffs.has(key)),
    })
    markActiveSeen(seenAt)
    if (follow && follow !== main && !tabsRef.current.some(tb => tb.key === follow)) {
      // On the box's list but not yet this browser's — a phone opening the
      // chat for the first time. On the strip now, so the header names the
      // conversation it opened; the sync in flight brings the rest.
      const record = boxListedRef.current.find(tb => tb.key === follow)
      if (record) {
        const next = sortTabs([...tabsRef.current, record])
        tabsRef.current = next
        setTabs(next)
      }
    }
    return follow
  }, [markActiveSeen, pinned, placedElsewhere])
  /** A change made here that the box has not been sent yet: the +, a close, a naming. */
  const tabsDirtyRef = useRef(false)
  const markTabsDirty = useCallback(() => {
    tabsDirtyRef.current = true
    tabSyncSeqRef.current += 1
  }, [])
  // Declared below; a tab closed on another device while it is open here is
  // left through it, exactly as if the owner had clicked another tab.
  const switchSessionRef = useRef<(key: string, opts?: { auto?: boolean }) => Promise<void>>(async () => {})
  const dropHeldSendsRef = useRef<(key: string) => void>(() => {})
  const syncTabs = useCallback(async (opts?: { activity?: { key: string | null } }) => {
    // Before the main session is bound there is no adapter to say which keys
    // this transport owns; the bind itself syncs. The strip, its stored copy
    // and the box's record are the main chat's: a tab's own window holds one
    // tab, and its answer would write that over the main chat's list.
    if (pinned || !mainSessionKeyRef.current) return
    const seq = ++tabSyncSeqRef.current
    const close = [...closedTabsRef.current]
    const activity = opts?.activity
    let answer: unknown
    try {
      const res = await fetch(CHAT_TABS_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // `activity`: the owner just sent a turn in this conversation, which
        // makes it the one every other device opens next (TASK-1364).
        body: JSON.stringify({ upsert: tabsRef.current, close, ...(activity ? { activity } : {}) }),
        signal: AbortSignal.timeout(TAB_SYNC_TIMEOUT_MS),
      })
      if (!res.ok) return
      answer = await res.json()
    } catch {
      // Offline, signed out, or a box too old to have the route: the cached
      // list stands, and the next sync carries everything this one did.
      return
    }
    const listed = answer && typeof answer === 'object' ? (answer as { tabs?: unknown }).tabs : undefined
    if (!Array.isArray(listed) || seq !== tabSyncSeqRef.current) return
    closedTabsRef.current = closedTabsRef.current.filter(k => !close.includes(k))
    // Only tabs in the same person's space as the main key (src/lib/chat-scope.ts).
    const space = chatKeyUser(mainSessionKeyRef.current)
    const owns = (key: string) => (adapterRef.current?.ownsSessionKey(key) ?? true) && chatKeyUser(key) === space
    const before = tabsRef.current
    const next = [
      ...parseTabList(listed).filter(tb => owns(tb.key)),
      // A key no transport mints any more is not the box's to judge: it
      // stays exactly as this browser had it.
      ...before.filter(tb => !isChatTabKey(tb.key) && owns(tb.key)),
    ]
    tabsRef.current = next
    setTabs(prev => sameTabList(prev, next) ? prev : next)
    writeStoredTabs(tabsStorageKeyRef.current, { tabs: next, active: activeTabKeyRef.current, closed: closedTabsRef.current, seenActiveAt: seenActiveAtRef.current })
    // Tabs closed on another device: what this popup held for them goes too.
    const gone = before.filter(tb => !next.some(n => n.key === tb.key)).map(tb => tb.key)
    if (gone.length > 0) {
      for (const key of gone) {
        tabStashRef.current.delete(key)
        tabErrorsRef.current.delete(key)
        busyKeysRef.current.delete(key)
        dropHeldSendsRef.current(key)
        hangUpInRef.current(key)
        onTabGone?.(key)
      }
      setDroppedStashes(n => n + 1)
      setBusyKeys(new Set(busyKeysRef.current))
      setUnreadKeys(prev => gone.some(k => prev.has(k)) ? new Set([...prev].filter(k => !gone.includes(k))) : prev)
    }
    // Where the owner was last active. A box too old to say answers no
    // `active` at all, which reads as "nothing recorded" — the strip above
    // still synced, and the browser keeps the tab it had.
    const record = parseActiveRecord((answer as { active?: unknown }).active)
    boxActiveRef.current = record
    boxListedRef.current = next
    boxAnsweredRef.current = true
    // This browser's own turn, or a record that predates a tab picked here
    // by hand: neither is somewhere to move the owner to.
    if (record && ((activity && record.key === activity.key) || absorbRecordRef.current)) markActiveSeen(record.at)
    absorbRecordRef.current = false
    // The tab on screen was closed on another device: it is left for main —
    // or, when the owner has just arrived and carried on elsewhere, straight
    // for that conversation.
    const shown = activeTabKeyRef.current
    const shownGone = shown !== null && gone.includes(shown)
    const follow = pickFollowTarget(shownGone ? mainSessionKeyRef.current : sessionKeyRef.current)
    if (follow !== null) void switchSessionRef.current(follow, { auto: true })
    else if (shownGone) void switchSessionRef.current(mainSessionKeyRef.current, { auto: true })
    // The switch has just stashed the deleted tab again, as in `closeTab`.
    if (shown !== null && shownGone) tabStashRef.current.delete(shown)
  }, [markActiveSeen, pickFollowTarget, pinned, onTabGone])
  const syncTabsRef = useRef(syncTabs)
  // An answer still in flight when the popup goes away belongs to nothing: it
  // must not write a list into the localStorage whoever mounts next reads.
  useEffect(() => () => { tabSyncSeqRef.current += 1 }, [])
  useEffect(() => {
    tabsRef.current = tabs
    if (pinned) return
    writeStoredTabs(tabsStorageKeyRef.current, { tabs, active: activeTabKey, closed: closedTabsRef.current, seenActiveAt: seenActiveAtRef.current })
    if (!tabsDirtyRef.current) return
    tabsDirtyRef.current = false
    void syncTabs()
  }, [tabs, activeTabKey, syncTabs, pinned])
  /**
   * Bind the popup to its main session: the gateway's, named by the hello, or
   * the desktop transcript on a harness with no handshake to name one.
   *
   * Tabs are minted beside a main key and only mean something to their own
   * transport, and the stored list can hold the other one's — a dual box that
   * switched harness — so what the adapter does not own is dropped here. The
   * bound key is the open tab if it survived, else main. Idempotent: a re-bind
   * (a reconnect, a capability re-probe) keeps the owner where they were.
   *
   * Every bind asks the box for the list, which is how a desktop that has
   * never seen the phone's tabs gets them the moment its chat connects.
   *
   * And the first bind of an arrival opens the conversation the owner was
   * last active in on ANY device, when the box has already said which
   * (TASK-1364) — the phone lands in the conversation the desktop was in,
   * rather than painting main first and moving a moment later.
   */
  const bindMainSession = useCallback((main: string): string => {
    mainSessionKeyRef.current = main
    setMainSessionKey(main)
    // A tab is this chat's only when it is in the same person's space as the
    // main key: a cached list from someone else on this browser, or a tab of
    // the owner's under a user's main, is dropped like another transport's.
    const space = chatKeyUser(main)
    const owns = (key: string) => (adapterRef.current?.ownsSessionKey(key) ?? true) && chatKeyUser(key) === space
    setTabs(prev => prev.every(tb => owns(tb.key)) ? prev : prev.filter(tb => owns(tb.key)))
    if (activeTabKeyRef.current !== null && !owns(activeTabKeyRef.current)) {
      activeTabKeyRef.current = null
      setActiveTabKey(null)
    }
    if (splitRef.current && !owns(splitRef.current.session)) commitSplit(null)
    const followed = pickFollowTarget(activeTabKeyRef.current ?? main, true)
    if (followed !== null) {
      const nextActive = followed === main ? null : followed
      activeTabKeyRef.current = nextActive
      setActiveTabKey(nextActive)
    }
    const bound = activeTabKeyRef.current ?? main
    sessionKeyRef.current = bound
    void syncTabsRef.current()
    return bound
  }, [pickFollowTarget, commitSplit])
  // ── The bell (TASK-3972) ──
  // What waits on the person in any of their chats, not only the one on screen.
  // The main chat's: a tab's own window can open no other chat. Fed the tabs'
  // keys, not the tabs: one that only takes its name changes nothing here.
  const tabKeyList = tabs.map(tb => tb.key).join('\n')
  const tabKeys = useMemo(() => tabKeyList ? tabKeyList.split('\n') : [], [tabKeyList])
  const refreshRequestTabs = useCallback(() => { void syncTabsRef.current() }, [])
  const bell = useChatRequests({ mainKey: mainSessionKey, tabKeys, enabled: !pinned, refreshTabs: refreshRequestTabs })
  const { approvalsReplayed } = bell
  // The read of the approvals of the chat on screen that counts for the bell: the
  // last one. A chat that was left is read by `useChatApprovals` from then on, and
  // a refused read says nothing about what is pending.
  const approvalsReadRef = useRef(0)
  // `connect` keeps its first render's closure, so the socket asks through this.
  const bellRef = useRef(bell)
  useEffect(() => { bellRef.current = bell }, [bell])
  /**
   * A run on `key` has ended. Its busy mark goes — a tab the owner left
   * mid-run and came back to carries one too — and a tab they are NOT looking
   * at also turns unread and keeps the error for their return: nothing in a
   * transcript explains a run that died, so the line is client-side only.
   * A key with no mark ended in the tab they never left, or in one they have
   * since closed; nothing to mark either way.
   */
  const settleRun = useCallback((key: string, error?: string) => {
    // Put away with its split or window meanwhile: it comes back without the turn.
    const away = composerHandoffs.get(key)
    if (away) away.turn = null
    // Nor is it taken up again by a read still open here.
    if (key === sessionKeyRef.current) handedRunRef.current = null
    if (!busyKeysRef.current.delete(key)) return
    setBusyKeys(new Set(busyKeysRef.current))
    if (key === sessionKeyRef.current) return
    setUnreadKeys(prev => new Set(prev).add(key))
    if (error) tabErrorsRef.current.set(key, error)
  }, [])
  const runIdRef = useRef<string | null>(null)
  // The waits for a starting gateway sends are in (dispatchTurn), one per
  // conversation: Stop ends the one on screen, a reset its own conversation's.
  const startingWaitsRef = useRef(new Map<string, AbortController>())
  // Nor does a send outlive the chat that made it.
  useEffect(() => () => { for (const wait of startingWaitsRef.current.values()) wait.abort() }, [])
  // The send in such a wait right now, between two tries: the box has not taken it.
  const waitingSendRef = useRef<{ text: string; attachments: ChatAttachment[]; idempotencyKey: string } | null>(null)
  // The runs a restart cut: such a turn is never sent again by itself, and its
  // line says what happened. On a tab the owner left, once they are back in it.
  const restartedRunsRef = useRef(new Set<string>())
  const endedRunNote = useCallback((runId: string): ChatMessage & { failedRun: string } => ({
    role: 'system',
    text: restartedRunsRef.current.has(runId) ? failureWordsRef.current.t('chat.interruptedByRestart') : EMPTY_RUN_TEXT,
    timestamp: Date.now(),
    failedRun: runId,
    variant: 'notice',
  }), [])
  // What the gateway said about a run before it declared the turn dead — the
  // provider's own refusal rides on the lifecycle frames, never on the `chat`
  // error itself. See lib/chat-run-failure.ts.
  const runFailureRef = useRef(new RunFailureLedger())
  // The turns sent, by idempotency key, for the Anthropic account swap (TASK-1260) — see ChatApp.
  const turnsRef = useRef(new TurnLedger())
  // Runs stuck on a model this account cannot run (lib/model-fallback-chat.ts) — see ChatApp.
  const fallbackWatchRef = useRef(new ModelFallbackWatch())
  /**
   * `dispatchTurn`, reachable from `loadHistory` above it.
   *
   * The auto-greet used to call `adapter.sendTurn` directly, which is only
   * correct for a harness that answers on an event stream: the gateway ACKs,
   * its socket handler paints the reply and clears `sending`. A harness that
   * RESOLVES with the reply has no such handler, so the greeting arrived, was
   * dropped on the floor, and the composer stayed disabled forever with a Stop
   * button and nothing running. Going through `dispatchTurn` means both
   * editions end the run the same way — it already reads `acknowledgedOnly` to
   * tell the two apart.
   */
  const dispatchTurnRef = useRef<(text: string, attachments: ChatAttachment[], key: string) => Promise<void>>(
    async () => {},
  )
  /**
   * `attachTurn`, reachable from `loadHistory` — which is declared above it and
   * is the one place that learns the box is still answering (TASK-2117).
   */
  const attachTurnRef = useRef<(key: string) => void>(() => {})
  /**
   * `settleEmailDrafts`, reachable from the gateway socket handler.
   *
   * A ref for the same reason `dispatchTurnRef` is one: `connect` is a
   * `useCallback([])` on purpose, and adding a dependency to it would tear the
   * socket down and rebuild it every time this callback's identity changed.
   */
  const settleEmailDraftsRef = useRef<() => Promise<void>>(async () => {})
  // Timer for the ack-only `chat.history` refetch — single-flight so a
  // burst of "Sent."-acked turns doesn't pile up overlapping fetches, and
  // cancellable on unmount.
  const ackOnlyHistoryTimerRef = useRef<number | null>(null)
  /**
   * A push-driven read that arrived while nobody was looking at this chat, and
   * that ONE read will therefore be owed later.
   *
   * This panel stays MOUNTED behind the desktop with the popup shut, and the
   * window spends most of its life in the background — but the gateway pushes
   * every append into the session either way, and each push used to cost a
   * whole 50-message `chat.history` (the audit measured 46 reads an hour at
   * ~206 KB while the popup was closed, each one also a synchronous ~8 MiB
   * scan in the web server) to repaint a transcript nobody was reading. So the
   * read waits: a flag, not a queue, and when the panel is opened again or the
   * window comes back to the front the debt is paid ONCE however many pushes
   * were suppressed. See `historyReadMustWait` and the catch-up effect below.
   */
  const historyCatchUpOwedRef = useRef(false)
  /**
   * `isOpen`, for the socket handlers.
   *
   * `connect` is memoised with no dependencies on purpose (a new identity tears
   * the socket down and rebuilds it), so its handlers cannot close over the
   * prop: they ask this ref, kept current by the effect below.
   */
  const isOpenRef = useRef(isOpen)
  useEffect(() => { isOpenRef.current = isOpen }, [isOpen])
  /**
   * Whether a push-driven history read has to WAIT.
   *
   * Two ways nobody is looking: the panel is shut, or the window is in the
   * background. Either one makes a `chat.history` round-trip — and the box-side
   * scan behind it — pure cost.
   */
  const historyReadMustWait = useCallback((): boolean => {
    if (!isOpenRef.current) return true
    // Nothing here runs on the server, but the guard keeps a shallow render
    // from throwing rather than silently reading the transcript.
    return typeof document !== 'undefined' && document.visibilityState !== 'visible'
  }, [])
  // `transcriptRef` — the transcript itself, which follows what grows in it
  // while the reader is at its bottom (useStickToBottom, below) — is declared
  // with the run cards above, whose focus it takes.
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const hasEverConnectedRef = useRef(false)
  const pendingModelSwitchResetRef = useRef<{ model: string; label: string; automatic?: boolean } | null>(null)
  // Sends queued while the WS handshake hasn't completed yet. Drained by
  // a useEffect when status flips to 'connected' so the user can type and
  // hit Enter before the gateway is ready without seeing a hard error — and
  // held here when the connection drops under one, to go out again.
  const pendingSendsRef = useRef<Array<{
    text: string
    attachments: ChatAttachment[]
    idempotencyKey: string
    /** The conversation it was typed in; absent before the first hello, which names it. */
    sessionKey?: string
    /** Whose chat that was, for an agent role's tab. */
    role?: RoleTabIdentity
    /** It went out once already, and may have arrived. */
    sent?: boolean
    /** How often it went out again already (`MAX_RESENDS`). */
    tries?: number
    /** The socket of the gateway that refused it on its way down: the next one takes it. */
    refusedOn?: WebSocket | null
  }>>([])
  // Bumped by each send held, for the drain effect: the chat may be back already.
  const [heldSends, setHeldSends] = useState(0)
  // An error the chat tries again from by itself: what is held stays held.
  const [retryAhead, setRetryAhead] = useState(false)
  // Everything that grows the transcript — the streaming reply, a new
  // message, a queued send, pills, cards, pictures that load late — followed
  // only while the reader is at the bottom: a reader who scrolled up to read
  // is left there until they are back down (TASK-2222, see useStickToBottom).
  // `scrollToBottom` re-pins it for what the OWNER does — a send, a
  // conversation opened, switched to or cleared — never for what the bot writes.
  //
  // `isOpen && visible`, not `visible` alone: `visible` is set two frames after
  // an open and a close does not cancel that, so a close inside those frames
  // leaves it true over a transcript that is not rendered — and the hook,
  // attached to nothing, would never attach to the one the next open draws.
  const transcriptShown = isOpen && visible
  const scrollToBottom = useStickToBottom(transcriptRef, transcriptShown, undefined, mobile, sessionEpoch)
  useEffect(() => { if (transcriptShown) scrollToBottom() }, [transcriptShown, scrollToBottom])


  /**
   * Settle every in-flight RPC, then forget them.
   *
   * A teardown that merely dropped the map left each caller waiting forever:
   * the 120-second timeout below only fires while the entry is STILL THERE, so
   * `pendingRef.current.clear()` silently orphaned the promise instead of
   * ending it. A `chat.send` orphaned that way is the expensive case — the run
   * never completes, so the sending guard is never cleared, and the queue parks
   * behind a turn that can no longer arrive.
   */
  const failPending = useCallback((reason: string) => {
    const waiting = [...pendingRef.current.values()]
    pendingRef.current.clear()
    for (const entry of waiting) entry.reject(new Error(reason))
  }, [])

  // Send a request over WS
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
      // Timeout after 120s. Gateway main-loop blocks for tens of seconds
      // during agent startup; we need to outlast the worst observed stall
      // (~81s) so chat.send acks aren't dropped client-side.
      setTimeout(() => {
        if (pendingRef.current.has(id)) {
          pendingRef.current.delete(id)
          reject(new Error('Request timeout'))
        }
      }, GATEWAY_REQUEST_TIMEOUT_MS)
    })
  }, [])

  // ── The one transport ───────────────────────────────────────────────────
  //
  // The socket lifecycle (handshake, retry ladder, event stream) still lives in
  // this component and is handed to the adapter through `GatewayLink`. That is
  // the deliberate seam: the RPC vocabulary moves first, on its own, so this
  // change reads as "same frames, new home" rather than as a rewrite of 500
  // lines of event handling that every OpenClaw customer depends on.
  //
  // `connect` is defined further down and re-created when its own inputs
  // change, so the link reaches it through a ref — which is also what keeps the
  // long-lived listeners that deliberately close over the first `connect` from
  // ever holding a stale one.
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
  // Read at send time, exactly as the refs behind it always were: a header pill
  // changed mid-run therefore applies to the NEXT turn, never retroactively to
  // the one in flight.
  const roleTabIdentity = useCallback((key: string) => {
    // A Hermes key names no agent: a role's tab carries its own (TASK-3711).
    const agent = tabsRef.current.find(tb => tb.key === key)?.agent
    const pending = roleAsksRef.current.get(key)
    const install = agent && !pending ? tabInstallsRef.current.get(key) ?? roleInstallsRef.current.get(agent) : undefined
    return {
      ...(agent ? { agent } : {}),
      ...(install !== undefined ? { install } : {}),
      ...(agent && install === undefined
        ? { readInstall: async () => (pending ? await pending : await loadRoles() ?? roleInstallsRef.current)?.get(agent) }
        : {}),
    }
  }, [loadRoles])
  const hermesContext = useCallback((key: string = sessionKeyRef.current) => ({
    devicePairing: hermesDeviceRef.current,
    modelsReady: hermesScopeReadyRef.current,
    sessionKey: key,
    ...roleTabIdentity(key),
  }), [roleTabIdentity])
  // Stable by construction — see HarnessWiring. Everything that moves is read
  // through a ref inside these callbacks, so the object itself never changes
  // and the adapter keeps one identity for the life of the resolved harness.
  const harnessWiring = useMemo(
    () => ({ gateway: gatewayLink, hermesContext }),
    [gatewayLink, hermesContext],
  )
  const { adapter, capabilities: caps, harnessId, resolved: harnessLoaded, refreshFacts, cloudAiLocked } =
    useHarnessAdapter(harnessWiring)
  useEffect(() => { adapterRef.current = adapter }, [adapter])
  // Is this chat on Local AI — a model on this box itself (llama.cpp or
  // Ollama)? Such a model is read into memory on the first reply after it was
  // idle, so the chat says so: a note at the top (LocalAiChatBanner) and,
  // until the turn's first token, "Loading the local model…" in place of a
  // spinner verb.
  // An external engine in the Local AI slot is not on this box: no load note,
  // no on-device long-chat handling (TASK-2376).
  const onLocalAi = harnessLoaded
    && chatOnLocalAi(harnessId, hermesProvider, chatModelState?.activeSource, chatModelState?.local?.external === true)
  const [localAiBannerDismissed, dismissLocalAiBanner] = useLocalAiBannerDismissed()
  const localAiLoadingLabel = useLocalAiLoadingLabel()
  // A long conversation on Local AI (TASK-2127): measured between turns, held
  // on a card when it is larger than the local window (a new chat, or a summary
  // first), and the running turn's status line told what is really happening —
  // see src/lib/use-local-ai-long-chat.ts. `newTab` is defined further down and
  // reached through a ref, as `connect` is.
  const newTabRef = useRef<() => Promise<string | null>>(async () => null)
  const longChat = useLocalAiLongChat({
    adapter,
    onLocalAi,
    // Hermes' `clawlocal` is the box's llama.cpp; on OpenClaw the local row
    // can also be an Ollama model, which has no readiness probe.
    llamaCpp: harnessId === 'hermes' || (chatModelState?.local?.model ?? '').startsWith('llamacpp/'),
    localWindow: chatModelState?.local?.contextWindow ?? null,
    inferCompaction: harnessId !== 'hermes',
    activeKey: activeTabKey ?? mainSessionKey,
    connected: !caps.hasLiveConnection || status === 'connected',
    sending,
    historyMark: messages.length,
    turnHeardFrom,
    turnStartedAt,
    sessionKeyRef,
    openNewChat: () => newTabRef.current(),
    queueSend: (key, pending) => {
      // Without `previewUrl`: this turn's thumbnails were released when it
      // first went out, so its chip shows the image icon instead.
      const attachments = pending.attachments.map(a => ({ ...a, previewUrl: undefined }))
      const item: QueuedSend = { id: uuid(), text: pending.text, attachments, voice: pending.voice, asked: pending.asked, background: pending.background }
      if (sessionKeyRef.current === key) {
        setQueuedSends(prev => [...prev, item])
        return
      }
      const stash = tabStashRef.current.get(key)
      if (stash) stash.queuedSends = [...stash.queuedSends, item]
      else tabStashRef.current.set(key, { input: '', queuedSends: [item], attachments: [], runId: null, voiceTurnKey: null, askedTurnKey: null })
    },
    restoreDraft: (key, text) => {
      if (sessionKeyRef.current === key) setInput(prev => (prev.trim() ? prev : text))
    },
    noteSystem: (key, text) => {
      if (sessionKeyRef.current === key) setMessages(prev => [...prev, { role: 'system', text, timestamp: Date.now(), variant: 'success' }])
    },
    shortenedText: tr('localModels.longChat.shortened', localModelsEn['localModels.longChat.shortened']),
    abortTurn: () => adapter.abortTurn(),
  })
  const longChatRef = useRef(longChat)
  useEffect(() => { longChatRef.current = longChat })
  // The model each conversation's session is held to, by session key (the
  // adapter's `conversationModel`). Kept as state rather than read off the
  // adapter while rendering: it moves only when a turn comes back, a chat is
  // reset or a tab is closed, and each of those notes it for the key it touched.
  const [conversationModels, setConversationModels] = useState<ConversationModels<HarnessAdapter>>(
    () => ({ adapter: null, byKey: {} }),
  )
  const noteConversationModel = useCallback((key: string) => {
    const held = adapter.conversationModel?.(key) ?? null
    setConversationModels(prev => withConversationModel(prev, adapter, key, held))
  }, [adapter])
  // "This chat keeps its model; start a new chat to use the new model." Said
  // only when the header names a model other than the one the conversation on
  // screen will go on answering with — the old model keeps answering (Hermes
  // v0.22.4 freezes a session's launch) and this is the hint that it will. Not
  // while the new provider's list is still loading: the model pill has nothing
  // to name yet either.
  const chatKeepsModel = !hermesModelsLoading && chatKeepsEarlierModel(
    { provider: hermesProvider, model: hermesModel },
    conversationModelFor(conversationModels, adapter, activeTabKey ?? mainSessionKey),
  )
  // The line about the on-device model's short tool set (LocalAiLeanNote),
  // shown exactly when the local-lean plugins shape the turn: on OpenClaw an
  // active model on the `llamacpp` provider (not Ollama, not an external
  // engine); on Hermes `clawlocal` for the model this conversation answers
  // with, since a threaded conversation keeps the model it began on.
  const heldModel = conversationModelFor(conversationModels, adapter, activeTabKey ?? mainSessionKey)
  const localAiLean = harnessLoaded && (harnessId === 'hermes'
    ? chatOnLocalAi(harnessId, heldModel?.provider || hermesProvider, null)
    : (chatModelState?.activeModel ?? '').startsWith('llamacpp/'))
  // The gateway's status is produced by the socket handlers below; publish it
  // so the adapter's subscribers see one stream whichever harness is running.
  useEffect(() => {
    for (const cb of statusListenersRef.current) cb(status, errorMsg || undefined)
  }, [status, errorMsg])
  // ...and take it back, which is how a harness with no socket reports itself
  // connected. For the gateway this is the value it just published, so React
  // bails out of the set and nothing re-renders.
  useEffect(() => adapter.onStatus((next) => {
    if (next === 'connected') setEverConnected(true)
    setStatus(next === 'idle' ? 'connecting' : next)
  }), [adapter])
  // Whether this box has a socket to open at all. Read through a ref for the
  // same reason `harnessRef` was: several long-lived window listeners close
  // over the first `connect`, and a value captured in its dependency array
  // would let a Hermes box open a gateway socket after a Settings event.
  const hasLiveConnectionRef = useRef(true)
  useEffect(() => { hasLiveConnectionRef.current = caps.hasLiveConnection }, [caps])
  // Whether this box takes the sticky reasoning patch at all — read by the
  // model-state re-read, which has to know whether a failed push is still
  // owed a retry (see refreshChatModelState).
  const canPatchSessionDefaultsRef = useRef(false)
  useEffect(() => { canPatchSessionDefaultsRef.current = caps.canPatchSessionDefaults }, [caps])
  // Whether this box's chat provider and model live in the store
  // `/setup-api/chat/model` serves. On Hermes they are the harness's own
  // (`modelStore: 'harness'`) and that route answers 409 `wrong_store` by
  // design, so asking it on every open, focus and minute only put a red 409
  // in the console (2026-10-13 smoke test). Nothing is asked until the
  // harness is known: the default adapter is OpenClaw's, and a guess would ask
  // the wrong store on the first open of a Hermes box.
  const chatModelStoreHere = harnessLoaded && caps.modelStore === 'openclaw-config'
  const chatModelStoreHereRef = useRef(false)
  useEffect(() => { chatModelStoreHereRef.current = chatModelStoreHere }, [chatModelStoreHere])
  // The agent's "Task progress" card for the conversation on screen — the
  // gateway's `progressCard.get`, re-read on (re)connect, on a tab switch and
  // on every `progressCard.changed` for this session (TASK-896). Only the
  // gateway keeps one, so a box with no live connection never asks. The card's
  // trash and refresh are the gateway's too (TASK-2147).
  const {
    card: progressCard,
    onChanged: onProgressCardChanged,
    clear: clearProgressCard,
    refresh: refreshProgressCard,
    refreshState: progressCardRefreshState,
  } = useGatewayProgressCard({
    request: wsRequest,
    sessionKey: activeTabKey ?? mainSessionKey,
    enabled: caps.hasLiveConnection && status === 'connected',
  })
  // The socket handler is built once per connection; it reaches the hook through a ref.
  const progressCardChangedRef = useRef(onProgressCardChanged)
  useEffect(() => { progressCardChangedRef.current = onProgressCardChanged }, [onProgressCardChanged])
  // WHO makes a reply's audio on this box, through a ref for the same reason:
  // a reply lands in a socket callback, not in a render. See chatOwesAClip.
  const spokenReplyTriggerRef = useRef<typeof caps.spokenReplyTrigger>(null)
  useEffect(() => { spokenReplyTriggerRef.current = caps.spokenReplyTrigger }, [caps])

  // Snap thinkingLevel to the active provider's persisted choice (or its
  // default) whenever the active provider changes. Without this the
  // global state would carry e.g. an OpenAI `xhigh` choice over to a
  // DeepSeek session that doesnt support xhigh, and `effectiveThinkingLevel`
  // would silently fall back to the provider default while the actual
  // state still said xhigh — confusing and racey when the user then
  // tries to change levels.
  //
  // A persisted user choice is per provider and still wins.
  //
  // Declared BEFORE the sticky push below, which reads the level through
  // `thinkingLevelRef`: effects run in declaration order, so in the commit
  // where the provider first resolves the push already sees the owner's level.
  // Declared after it, the push sent the placeholder `off` first and the
  // persisted level a few ms later — two patches in flight on one session,
  // and when the gateway applied them out of order the session thought at Off
  // while the picker read High (nano test 69, after a page load).
  useEffect(() => {
    if (!headerProvider) return
    const cfg = getProviderReasoningConfig(headerProvider, headerModel, headerThinkingLevels)
    const persisted = readPersistedThinkingLevel(headerProvider, cfg)
    if (thinkingLevelRef.current !== persisted) applyThinkingLevel(persisted)
  }, [headerProvider, headerModel, headerThinkingLevels, applyThinkingLevel])

  // Push thinkingLevel to the gateway as a sticky session override
  // (per OpenClaw control-ui docs: model + thinking pickers patch via
  // sessions.patch and persist for every subsequent turn). 'default'
  // maps to null on the wire so the gateway falls back to its config.
  // The lastSent ref dedupes — without it, every reconnect re-pushes
  // an identical value and a user click triggers two patches (state
  // change + this effect).
  const lastSentThinkingRef = useRef<string | null | undefined>(undefined)
  // The push still waiting for the agent to finish starting (see the effect),
  // and whether the picker is showing that wait. A gateway that has just
  // restarted answers the socket before its agent is ready, and refuses this
  // patch until it is — a state every restart passes through, not a fault, so
  // it gets a quiet "Starting…" on the picker rather than a red line telling
  // the owner to run `openclaw doctor --fix`.
  const effortPushRef = useRef<AbortController | null>(null)
  const [effortWaitingForAgent, setEffortWaitingForAgent] = useState(false)
  // Set once the bounded wait has run out and said so; cleared by the next push
  // that lands, so an agent that never comes up is reported once, not per try.
  const effortStartNoticeShownRef = useRef(false)
  useEffect(() => () => { effortPushRef.current?.abort() }, [])
  useEffect(() => {
    // A sticky patch is an OpenClaw gateway call. A harness whose reasoning
    // dial is per-turn carries the level on the turn instead, so pushing here
    // could only ever reject with 'Not connected' — see the predicate for why
    // the capability is checked outright rather than left to the key guard.
    //
    // Not under a turn on its way either: on a conversation that does not exist
    // yet this patch creates it, and the gateway then fails the turn it had
    // already taken (a trial box's opener, TASK-4012). It goes when the turn
    // has ended.
    if (sending || !shouldPatchSessionDefaults({ capabilities: caps, status, sessionKey: sessionKeyRef.current })) {
      // The socket went away under a push still waiting on the agent, or a turn
      // began (here, or in the busy tab just opened, which the next try would
      // have patched): the wait goes with it, and the next hello or the turn's
      // end pushes the level again.
      if (effortPushRef.current) {
        effortPushRef.current.abort()
        effortPushRef.current = null
        lastSentThinkingRef.current = undefined
        setEffortWaitingForAgent(false)
      }
      return
    }
    // Let the model route repair a legacy Pro-only policy before asking the
    // gateway to pin this session to Flash.
    if (chatModelState?.needsFlashModelMigration) return
    // Never push a level the ACTIVE model doesn't support. `resolveWireThinkingLevel`
    // clamps to the provider's config (so a stale `high` carried over from a
    // reasoning-capable model is folded to the local model's `off`) and returns
    // null while the provider is still unknown (catalog loading) so we hold the
    // push rather than sending a speculative value the gateway would reject.
    const wireLevel = resolveWireThinkingLevel(headerProvider, thinkingLevelRef.current, headerModel, headerThinkingLevels)
    if (wireLevel === null) return
    // Reconcile legacy Pro session pins even when the device default is
    // already Flash. The gateway owns this write and preserves the transcript.
    const model = isClawboxAiChat ? CLAWBOX_AI_CHAT_MODEL : undefined
    const wireValue = `${wireLevel}:${model ?? ''}`
    if (wireValue === lastSentThinkingRef.current) return
    lastSentThinkingRef.current = wireValue
    // A newer level replaces one still waiting on the agent; only the latest is
    // ever applied.
    effortPushRef.current?.abort()
    const push = new AbortController()
    effortPushRef.current = push
    const ownsPush = () => effortPushRef.current === push
    void retryWhileAgentStarting(
      () => adapter.patchSessionDefaults({ thinkingLevel: wireLevel, ...(model ? { model } : {}) }),
      {
        signal: push.signal,
        delaysMs: AGENT_STARTING_RETRY_DELAYS_MS,
        deadlineMs: AGENT_STARTING_DEADLINE_MS,
        onWaiting: () => { if (ownsPush()) setEffortWaitingForAgent(true) },
      },
    ).then(() => {
      if (!ownsPush()) return
      effortPushRef.current = null
      effortStartNoticeShownRef.current = false
      setEffortWaitingForAgent(false)
    }, (err: unknown) => {
      // Called off — a newer level, a dropped socket or the popup going away
      // owns what happens next.
      if (!ownsPush()) return
      effortPushRef.current = null
      setEffortWaitingForAgent(false)
      // Reset so a reconnect or next user change retries.
      lastSentThinkingRef.current = undefined
      // The agent was still starting when the wait ran out. Not the core's
      // repair advice and not red: one plain note (the same treatment as the
      // unsupported-level note below), and the picker is usable again — the
      // next re-read or change pushes the level once more.
      if (err instanceof AgentStartingTimeoutError) {
        if (effortStartNoticeShownRef.current) return
        effortStartNoticeShownRef.current = true
        setMessages(msgs => [...msgs, {
          role: 'system',
          text: tr('chat.effort.agentStartingSlow', 'The assistant is still starting up. Your effort setting will be applied once it is ready.'),
          timestamp: Date.now(),
          variant: 'success',
        }])
        return
      }
      const message = err instanceof Error ? err.message : 'unknown error'
      // The socket went away under the push — a restart drops it, and the
      // status only leaves 'connected' when the reconnect starts, so a push
      // still waiting on the agent lands here. Not a failure of the change:
      // the reset above makes the next hello push it again. Matched whole —
      // these are this chat's own words for the socket (wsRequest,
      // failPending) — so a gateway refusal that merely mentions something
      // "not connected" is still reported.
      if (/^(?:not connected|connection restarted)$/i.test(message)) return
      // The gateway itself tells us the level to fall back to when a model
      // exposes no (or a narrower) reasoning control — e.g. local Gemma:
      //   thinkingLevel "high" is not supported for llamacpp/... (use off)
      // Honour that silently: snap to the suggested level and re-push it,
      // surfacing a plain note rather than a red failure banner (a residual
      // race, an external model change, or an API client can still reach here).
      const suggested = parseUnsupportedThinkingLevelError(message)
      if (suggested !== null) {
        if (headerProvider) {
          try { window.localStorage?.setItem(`${PERSIST_KEY_PREFIX}:${headerProvider}`, suggested) } catch { /* localStorage unavailable */ }
        }
        if (thinkingLevelRef.current !== suggested) applyThinkingLevel(suggested)
        setMessages(msgs => [...msgs, {
          role: 'system',
          text: `Reasoning effort isn't available for this model — using ${THINKING_LEVEL_LABELS[suggested] ?? suggested}.`,
          timestamp: Date.now(),
          variant: 'success',
        }])
        return
      }
      setMessages(msgs => [...msgs, {
        role: 'system',
        text: `Failed to change effort: ${message}`,
        timestamp: Date.now(),
        variant: 'error',
      }])
    })
  // `sessionEpoch` is bumped by switchSession so a new tab's session gets the level too.
  }, [status, headerProvider, headerModel, headerThinkingLevels, isClawboxAiChat, chatModelState?.needsFlashModelMigration, thinkingLevel, adapter, caps, sessionEpoch, sending, applyThinkingLevel, tr])

  const handleThinkingLevelChange = useCallback((next: string) => {
    const cfg = getProviderReasoningConfig(headerProvider, headerModel, headerThinkingLevels)
    const normalized: ThinkingLevel = cfg.levels.includes(next as ThinkingLevel)
      ? (next as ThinkingLevel)
      : cfg.default
    if (thinkingLevelRef.current !== normalized) {
      applyThinkingLevel(normalized)
      const label = THINKING_LEVEL_LABELS[normalized] ?? normalized
      setMessages(msgs => [...msgs, {
        role: 'system',
        text: `Switched effort to ${label}.`,
        timestamp: Date.now(),
        variant: 'success',
      }])
    }
    if (headerProvider) {
      try { window.localStorage?.setItem(`${PERSIST_KEY_PREFIX}:${headerProvider}`, normalized) } catch { /* localStorage unavailable */ }
    }
  }, [headerProvider, headerModel, headerThinkingLevels, applyThinkingLevel])

  // Connect to gateway
  const connectionGenerationRef = useRef(0)
  const connectionAbortRef = useRef<AbortController | null>(null)
  const connectionDeadlineRef = useRef<number | null>(null)
  const connectionDeadlineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // One socket attempt's own clock, from `new WebSocket` to the hello — see
  // RESTORE_HANDSHAKE_TIMEOUT_MS. Separate from the deadline above, which
  // bounds the whole ladder rather than the attempt.
  const handshakeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The conversation read a restore is running, so a newer socket, a tab
  // switch or the popup unmounting can call it off (TASK-1158). Not closing
  // it: the popup stays mounted, socket and all, behind the desktop, and no
  // hello comes to run the read again when it is reopened.
  const restoreAbortRef = useRef<AbortController | null>(null)
  // A restore that has neither answered nor given up: the first one, or one a
  // dropped socket called off. The hello after a provider switch keeps the
  // painted transcript and reads nothing, so without this an interrupted
  // restore never ran again: an empty conversation under "Restoring this
  // conversation…" with nothing behind the line.
  const restoreOwedRef = useRef(true)
  // The turns the gateway has taken, and the one on screen when the connection
  // dropped. Its last event may have come and gone meanwhile: the next read of
  // its conversation settles it (`ended`: the box said already that it is over).
  const ackedRunsRef = useRef(new Set<string>())
  const cutOffRunRef = useRef<CutOffRun | null>(null)
  const noteCutOffRun = useCallback(() => {
    const runId = runIdRef.current
    if (runId && ackedRunsRef.current.has(runId)) cutOffRunRef.current = { runId, key: sessionKeyRef.current }
  }, [])
  const endMissedRunRef = useRef<(run: CutOffRun, last?: ChatMessage['role']) => void>(() => {})
  // Runs Stop was pressed on while away: nothing more of them is shown, and the
  // conversation is kept while the box is still owed the Stop.
  const stoppedAwayRef = useRef(new Map<string, string | null>())
  const retryCountRef = useRef(0)
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Set once the box has said this page's session is over: the socket is
  // closed, nothing reconnects, and the page is on its way to /login
  // (src/lib/session-expiry.ts).
  const signedOutRef = useRef(false)
  // …and drawn: a signed-out chat offers no Retry, which could only do nothing.
  const [signedOut, setSignedOut] = useState(false)

  const refreshChatModelState = useCallback(async () => {
    if (!chatModelStoreHereRef.current) return
    try {
      const res = await fetch('/setup-api/chat/model', { cache: 'no-store' })
      if (!res.ok) return
      const data = await res.json() as ChatModelState
      // This re-read runs once a minute and on every focus — which comes back
      // each time the owner clicks out of an app's iframe — and nearly always
      // answers exactly what the header already shows. A fresh object
      // rendered the whole popup again for it, so an answer equal BY VALUE
      // keeps the object on screen.
      //
      // Except when the fresh object was doing a job. Each re-read handed the
      // two effort effects (the sticky push and the per-provider snap) a new
      // `thinkingLevels` array, which re-ran both, and two behaviours rode on
      // that: a reasoning push the gateway REFUSED is retried (its catch
      // clears `lastSentThinkingRef` and waits for the next run), and a level
      // persisted from another window of this browser is adopted by the snap.
      // While either would act on a re-run, the fresh object is handed over
      // exactly as before. Otherwise a re-run could do nothing, and skipping
      // it loses nothing — the flash-alias effect also re-runs on it, and is
      // idempotent by its own attempt ref.
      const pushOwed = canPatchSessionDefaultsRef.current && lastSentThinkingRef.current === undefined
      const rerunOwed = pushOwed || thinkingSnapDue(data, thinkingLevelRef.current)
      setChatModelState(prev => (!rerunOwed && prev && samePlainData(prev, data) ? prev : data))
    } catch {
      // Ignore toggle-state refresh failures and keep the current option list.
    }
  }, [])

  // The session is over: end the socket and every timer that would open a new
  // one, so nothing more is sent or shown while the page leaves for /login.
  // Reached from the ws-config read's 401, from the box's session-expired close
  // code, and from SESSION_EXPIRED_EVENT when anything else on the page saw it.
  const stopForSignedOut = useCallback(() => {
    signedOutRef.current = true
    setSignedOut(true)
    ++connectionGenerationRef.current
    connectionAbortRef.current?.abort()
    for (const timer of [retryTimerRef, connectionDeadlineTimerRef, handshakeTimerRef]) {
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
    tearDownReloadOverlay()
    setRetryAhead(false)
    setStatus('error')
    setErrorMsg(SESSION_EXPIRED_CHAT_MESSAGE)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    window.addEventListener(SESSION_EXPIRED_EVENT, stopForSignedOut)
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, stopForSignedOut)
  }, [stopForSignedOut])

  const connect = useCallback(async () => {
    // A box with no socket has nothing to open. The adapter reports such a
    // harness connected on its own; this guard is for the window listeners and
    // recovery paths below, which call `connect` directly and must never open a
    // gateway socket on an edition that does not run one.
    if (!hasLiveConnectionRef.current) return
    // A signed-out page opens nothing: the next stop is /login.
    if (signedOutRef.current) return
    // Cancel any pending retry / auth-backoff timer so an explicit reconnect
    // (e.g. the "Try again" button) can't race with a previously scheduled one
    // and fire a duplicate connect later.
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) return
    setRetryAhead(false)
    const generation = ++connectionGenerationRef.current
    const isCurrent = () => generation === connectionGenerationRef.current
    connectionAbortRef.current?.abort()
    const controller = new AbortController()
    connectionAbortRef.current = controller
    const clearDeadlineTimer = () => {
      if (connectionDeadlineTimerRef.current) clearTimeout(connectionDeadlineTimerRef.current)
      connectionDeadlineTimerRef.current = null
    }
    clearDeadlineTimer()
    const clearHandshakeTimer = () => {
      if (handshakeTimerRef.current) clearTimeout(handshakeTimerRef.current)
      handshakeTimerRef.current = null
    }
    clearHandshakeTimer()
    // A new socket owns the conversation from here; a history read still
    // retrying for the old one would only report the old one's failure.
    restoreAbortRef.current?.abort()
    // The FIRST connection has a deadline; a reconnect has none. It ended
    // there after five minutes too, and a gateway start can take longer: the
    // chat then waited for a click. Each of its attempts still ends by itself
    // (the clocks below), so nothing hangs on one nobody answers (TASK-1158).
    if (!hasEverConnectedRef.current) {
      if (retryCountRef.current === 0 || connectionDeadlineRef.current === null) {
        connectionDeadlineRef.current = Date.now() + INITIAL_CONNECT_TIMEOUT_MS
      }
      const expire = () => {
        if (!isCurrent()) return
        ++connectionGenerationRef.current
        controller.abort()
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
        clearHandshakeTimer()
        const socket = wsRef.current
        wsRef.current = null
        socket?.close()
        failPending('Gateway connection timed out')
        tearDownReloadOverlay()
        setStatus('error')
        setErrorMsg('Could not connect to gateway')
      }
      const remaining = connectionDeadlineRef.current - Date.now()
      if (remaining <= 0) { expire(); return }
      connectionDeadlineTimerRef.current = setTimeout(expire, remaining)
    }
    if (wsRef.current) {
      wsRef.current.close()
      wsRef.current = null
    }
    noteCutOffRun()
    failPending('Not connected')
    setStatus('connecting')
    setErrorMsg('')

    // Try again after a wait; false when this connection has no try left.
    const retryLater = (): boolean => {
      let delay = RETRY_DELAY
      if (hasEverConnectedRef.current) {
        if (skillInstalledRef.current && retryCountRef.current >= RELOAD_OVERLAY_MAX_RETRIES) tearDownReloadOverlay()
        delay = reconnectDelayMs(retryCountRef.current)
      } else if (retryCountRef.current >= INITIAL_CONNECT_MAX_RETRIES
        || Date.now() + RETRY_DELAY >= (connectionDeadlineRef.current ?? Number.POSITIVE_INFINITY)) {
        return false
      }
      retryCountRef.current++
      setStatus('connecting')
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
      retryTimerRef.current = setTimeout(() => { if (isCurrent()) void connect() }, delay)
      return true
    }

    // Fetch WS config from server (gets the token)
    let token: string
    let wsUrl: string
    // This read's own clock: a request the network swallowed is one failed try.
    handshakeTimerRef.current = setTimeout(() => controller.abort(), RESTORE_HANDSHAKE_TIMEOUT_MS)
    try {
      // no-store: the gateway token can be regenerated (per-device reseed, a
      // settings change, post-update). A cached ws-config response would replay
      // a stale token on every reconnect and the gateway would reject it with
      // "token mismatch" forever. Always fetch the current token.
      const res = await fetch('/setup-api/gateway/ws-config', { cache: 'no-store', signal: controller.signal })
      // The session gate refused it. Not on this answer alone — it may predate
      // a sign-in in another tab — so ask about the current session: a lapsed
      // one signs the page out (SESSION_EXPIRED_EVENT stops this chat and its
      // ladder), a live one is an ordinary failure for the retry below.
      if (isSessionExpiredResponse(res)) {
        const live = await confirmSessionStillValid()
        if (!isCurrent() || !live) return
        throw new Error('ws-config was refused for a session the box still accepts')
      }
      const config = await res.json()
      if (!isCurrent()) return
      token = config.token
      wsUrl = config.wsUrl
      clearHandshakeTimer()
    } catch {
      if (!isCurrent()) return
      clearHandshakeTimer()
      clearDeadlineTimer()
      if (retryLater()) return
      // Same terminal-failure teardown as the onClose exhaustion path: a reboot
      // where ws-config keeps failing exhausts here, not in onClose, so without
      // this the overlay would stay up and the safety-net effect would loop.
      tearDownReloadOverlay()
      setStatus('error')
      setErrorMsg('Failed to get gateway config')
      return
    }

    // Define handlers BEFORE creating the WebSocket so no events are missed
    let connectSent = false
    // The connect frame's request id, so an attempt abandoned by its handshake
    // clock can take the frame out of the pending map before the socket goes.
    let connectRequestId: string | null = null
    let ws: WebSocket

    const sendConnect = (challenge?: Record<string, unknown>) => {
      if (!isCurrent() || connectSent || !ws || ws.readyState !== WebSocket.OPEN) return
      connectSent = true

      const id = uuid()
      connectRequestId = id
      pendingRef.current.set(id, {
        resolve: (hello: unknown) => {
          if (!isCurrent()) return
          clearDeadlineTimer()
          clearHandshakeTimer()
          connectionDeadlineRef.current = null
          setStatus('connected')
          setQuestionsRead(false)
          // A reconnect follows every restart, and a restart follows some model
          // switches made elsewhere: what the box runs may have changed. The
          // first handshake is not a reconnect; the open effect already read it.
          if (hasEverConnectedRef.current) refreshChatModelState()
          // What it can do is asked every time: a gateway start can change the
          // picture models after this chat asked.
          refreshFacts()
          hasEverConnectedRef.current = true

          retryCountRef.current = 0
          grantedRef.current = { ws, scopes: helloScopes(hello) }
          const h = hello as Record<string, unknown>
          const snapshot = h.snapshot as Record<string, unknown> | undefined
          const sessionDefaults = snapshot?.sessionDefaults as Record<string, unknown> | undefined
          const mainSessionKey = (sessionDefaults?.mainSessionKey as string) || 'main'
          // The tab the owner is on survives the reconnect. Before tabs this
          // line bound every hello to main, so a gateway bounce mid-conversation
          // in another tab would have reloaded main's transcript over it.
          const boundKey = bindMainSession(mainSessionKey)
          // A reconnect: whatever a background tab was waiting on either died
          // with the gateway or finished while the socket was down — its
          // terminal event is gone, so a busy mark kept here could never be
          // cleared again and the tab would pulse (and wedge its composer)
          // forever. Point the owner at the tab instead; its history has the
          // truth. The bound tab is about to be reloaded, so it needs no dot.
          // One whose message is held for this moment is only starting.
          if (busyKeysRef.current.size > 0) {
            const starting = new Set([...busyKeysRef.current].filter(k => pendingSendsRef.current.some(q => q.sessionKey === k)))
            const over = [...busyKeysRef.current].filter(k => k !== boundKey && !starting.has(k))
            setUnreadKeys(prev => new Set([...prev, ...over]))
            busyKeysRef.current = starting
            setBusyKeys(new Set(starting))
          }
          // Ask the gateway to push every append to this session's transcript.
          // A generated picture is produced by a SEPARATE background run whose
          // reply reaches the `chat` stream with its MEDIA: directive stripped,
          // so that stream alone can never show it — this event is how we learn
          // the transcript gained something the live turn could not render.
          // Same projection `chat.history` uses, so the directive is intact.
          //
          // `includeApprovals: true` is the whole of TASK-704's data path: the
          // response then carries the authoritative pending `approvalReplay`
          // and the socket carries `session.approval` from here on. The opt-in
          // needs `operator.approvals` on a paired device, which this connect
          // frame already is — so an approve/deny card costs one flag on a call
          // that was being made anyway, and no poll.
          // Bound to this connection: a wait for an agent still starting ends
          // with it, and the next hello asks again.
          const read = ++approvalsReadRef.current
          void subscribeSessionApprovals(wsRequest, boundKey, (replay, forKey, refused) => {
            if (!refused && read === approvalsReadRef.current) bellRef.current.approvalsReplayed(replay, forKey)
            if (forKey !== sessionKeyRef.current) return
            setApprovals(prev => approvalsAfterReplay(prev, replay))
          }, { signal: controller.signal })
          // Only a provider change gets here. A skill change drops no socket, so
          // it never raises the overlay and is handled entirely in its own event
          // handler (search for skillHandler) — it must not be re-handled here.
          //
          // It keeps the visible history: a provider change only swapped the
          // backend session override. A plain reconnect reads it again, below:
          // replies may have finished while the chat was away — as this does
          // for a turn that was running when the switch cut the socket.
          if (skillInstalledRef.current) {
            const wasProviderChange = reloadReasonRef.current === 'provider'
            // Alias normalization may finish before the first connection.
            // Load the existing transcript just as a normal first hello does.
            // …and a restore the restart cut off is still owed: run it again,
            // bounded, so it ends in the conversation or in the panel.
            if (restoreOwedRef.current || cutOffRunRef.current) void loadHistory({ restore: true })
            else if (wasProviderChange && pendingModelSwitchResetRef.current?.automatic) loadHistory()
            skillInstalledRef.current = false
            reloadReasonRef.current = 'skill' // reset for next reload
            skillEventRef.current = null
            // Complete the progress bar
            if (reloadTimerRef.current) clearInterval(reloadTimerRef.current)
            setReloadProgress(100)
            // Small delay to show 100%, then drop the overlay. A provider
            // change additionally surfaces a green "Switched chat to X" banner
            // so the user has an explicit confirmation the new provider is
            // active.
            setTimeout(async () => {
              setReloadingSkill(false)
              // A provider change surfaces a "Switched chat to X" banner so the
              // user knows the new provider is live. Refresh chat/model state to
              // label it. Fire-and-forget — if the fetch fails the worst case is
              // we don't show the banner, not that the chat is broken.
              if (wasProviderChange) {
                const pendingModelSwitch = pendingModelSwitchResetRef.current
                pendingModelSwitchResetRef.current = null
                // The conversation CONTINUES on the new model. It used to be
                // reset here "so the previous model's transcript does not leak
                // into this model" — but the core carries a session across
                // providers on its own (its `/model` command switches in
                // place, and its transport transforms the history for the
                // provider that reads it next), and the owner asked for the
                // thread to stay (2026-09-17): a switch mid-task that wiped
                // the task was the leak.
                try {
                  const res = await fetch('/setup-api/chat/model', { cache: 'no-store' })
                  const state = await res.json() as ChatModelState
                  setChatModelState(state)
                  if (pendingModelSwitch?.automatic) return
                  const label = state.activeLabel ?? state.primary?.label ?? 'the new AI provider'
                  setMessages(prev => [...prev, {
                    role: 'system',
                    text: `Switched chat to ${label}.`,
                    timestamp: Date.now(),
                    variant: 'success',
                  }])
                } catch {
                  // Ignore — banner is best-effort confirmation only.
                }
              }
            }, 500)
          } else {
            // The restore itself: bounded, retried only while the gateway
            // says "not yet", and ended with a choice rather than an empty
            // conversation when it cannot be done (TASK-1158).
            void loadHistory({ restore: true })
          }
          // And what the agent is already parked on — asked LAST, after the
          // transcript read is under way. A question outlives this browser tab
          // (`ask_user` waits fifteen minutes by default), so a reload, a
          // reconnect after a gateway bounce, or simply opening the chat after
          // the question was asked all land here and get the card back;
          // `question.list` answers the PENDING set and nothing else, so this
          // is also what takes a card down that was answered while this socket
          // was away. Last, because the transcript is what the owner is
          // waiting for and this frame must not sit in front of it — and
          // because every frame added ahead of the history read shifts the
          // interleaving of a turn that is already in flight.
          const asked = ++questionsAskedRef.current
          void loadPendingQuestions(wsRequest, boundKey, (pending, forKey) => {
            if (forKey !== sessionKeyRef.current) return
            setQuestions(prev => questionsAfterReplay(prev, pending))
          }, { signal: controller.signal, all: bellRef.current.questionsReplayed }).finally(() => {
            if (!controller.signal.aborted && asked === questionsAskedRef.current) setQuestionsRead(true)
          })
        },
        reject: (err: Error) => {
          if (!isCurrent()) return
          clearDeadlineTimer()
          clearHandshakeTimer()
          // A gateway that is still BOOTING accepts the socket and refuses the
          // connect frame with `UNAVAILABLE` / `retryable: true` /
          // `details.reason: "startup-sidecars"` (its channels and sidecars are
          // not up yet) — the state every restart passes through for ten to
          // twenty seconds. That is not a failure to surface: it is the
          // reconnect the close path already handles, so treat it the same and
          // try again on the same ladder. The error and its Retry button are
          // for refusals that will not change on their own.
          if (isGatewayStartingRefusal(err)) {
            if (wsRef.current === ws) wsRef.current = null
            try { ws.close() } catch { /* already closing */ }
            if (retryLater()) return
          }
          // The fifth terminal-failure path, and it used to be the one that
          // forgot both halves. A gateway that REFUSES the connect frame
          // (protocol skew, a rejected device identity, a denied scope) keeps
          // the socket open, so without the close below `connect()` returns at
          // its `readyState === OPEN` guard and even the manual Try again is a
          // no-op; and without the teardown the reconnect overlay hides the
          // error panel, which is the TASK-712 spinner-that-never-comes-down
          // from a far likelier trigger than an unparsable URL.
          tearDownReloadOverlay()
          if (wsRef.current === ws) wsRef.current = null
          try { ws.close() } catch { /* already closing */ }
          setStatus('error')
          setErrorMsg(err.message || 'Auth failed')
        },
      })
      // OpenClaw 2 requires a device identity from webchat clients; the
      // challenge's nonce+ts are what it signs. Built as null against an
      // older gateway (no ts in the challenge) and the field is simply
      // omitted — the exact pre-2026.8 frame. Every signed value must match
      // this frame byte for byte, so the shared literals live in consts.
      const clientPlatform = navigator.platform || 'web'
      // `operator.questions` is what guards `question.requested` /
      // `question.resolved` and the `question.*` RPCs. `operator.admin` is a
      // superset on today's gateway, but a paired device is granted what it
      // ASKED for, and an unknown scope is filtered out rather than refused
      // (`normalizeOperatorScopeList`), so naming it costs nothing anywhere.
      const scopes = ['operator.admin', 'operator.approvals', 'operator.questions', 'operator.pairing']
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

    // A turn stuck on a model this account cannot run: reported once per run;
    // the box confirms it, moves the chat and sends the turn again — see ChatApp.
    const reportModelFallbackFor = (signal: ModelFallbackSignal) => {
      const forKey = sessionKeyRef.current
      fallbackWatchRef.current.begin(signal.runId)
      void reportModelFallback({ ...signal, sessionKey: forKey || null, message: turnsRef.current.resendable(signal.runId) })
        .then((answer) => {
          const owesStop = fallbackWatchRef.current.settle(signal.runId, answer)
          if (sessionKeyRef.current !== forKey) return
          const notice = modelFallbackNotice(answer, failureWordsRef.current)
          // Tagged with its run: the read that brings the resent turn's answer keeps it.
          if (notice) setMessages(prev => [...prev, { role: 'system', timestamp: Date.now(), failedRun: signal.runId, ...notice }])
          else if (owesStop) setMessages(prev => [...prev, stoppedMarker()])
        })
    }

    const onMessage = (event: MessageEvent) => {
      if (!isCurrent()) return
      let data: Record<string, unknown>
      try { data = JSON.parse(String(event.data)) } catch { return }

      // Handle responses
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

      // Handle events
      if (data.type === 'event') {
        const eventName = data.event as string

        if (eventName === 'connect.challenge') {
          sendConnect(data.payload as Record<string, unknown> | undefined)
          return
        }

        // The agent rewrote (or cleared) a session's progress card. A hint,
        // not the card: the hook re-reads it when the session is this one.
        if (eventName === PROGRESS_CARD_CHANGED_EVENT) {
          progressCardChangedRef.current(data.payload)
          return
        }

        // Tool-call lifecycle: surface a small inline pill in the chat so
        // the user can see "🔧 bash · running…" while the agent is acting.
        if (eventName === 'agent') {
          const payload = data.payload as Record<string, unknown> | undefined
          if (!payload) return
          // Before the session filter: `settleRun` below words a background
          // session's failure too, and it needs the same notes.
          runFailureRef.current.observe(payload)
          const sk = payload.sessionKey as string | undefined
          if (sk && sk !== sessionKeyRef.current) return
          const stuck = fallbackWatchRef.current.fromAgentFrame(payload, runFailureRef.current.peek(payload.runId))
          if (stuck) reportModelFallbackFor(stuck)
          // The core's compaction frames: what the status line of a local turn
          // names while a summary runs (TASK-2127).
          longChatRef.current.noteAgentFrame(payload)
          if (payload.stream === 'tool') {
            const toolData = payload.data as Record<string, unknown> | undefined
            applyToolEvent(toolData)
            // The moment a coding-agent tool goes by, ask the device what is
            // running. Cheaper and more certain than polling on a timer: the
            // one event that means "a run may have just started" is right here.
            // A tool that STARTS something puts the cards on their quick
            // start beat; any other coding tool (a status, a stop) is a re-read.
            if (typeof toolData?.name === 'string' && isCodingAgentTool(toolData.name)) (isCodingStartTool(toolData.name) ? nudgeCodingAgent : refreshCodingAgent)()
            if (typeof toolData?.name === 'string' && isClawdleTool(toolData.name)) nudgeClawdleCards()
            // The gateway's own tool stream is where an OpenClaw-edition turn
            // reports `email_send`; the adapter callback never sees it,
            // because that harness only ACKs the turn.
            if (typeof toolData?.name === 'string' && isEmailSendTool(toolData.name)) {
              emailSendSeenRef.current = true
            }
            // ONLY `start` opens a wait. `image_generate` reports `result`
            // ~200ms later (the job is merely queued), and that event can be
            // delivered after the picture has already landed and closed the
            // wait — which opened a second one whose baseline already counted
            // the new picture, so nothing could ever end it and the banner sat
            // there until it timed out.
            const toolName = typeof toolData?.name === 'string' ? toolData.name : ''
            const toolPhase = typeof toolData?.phase === 'string' ? toolData.phase : ''
            if (toolPhase === 'start' && isImageGenerationTool(toolName) && !generatingImageRef.current) {
              generatingImageRef.current = true
              imageFailedRef.current = false
              imageBaselineRef.current = countImages(messagesRef.current)
              imageWaitFromRef.current = newestTimestamp(messagesRef.current)
              setGeneratingImage(true)
            }
          }
          return
        }

        // The transcript gained a message. Rather than merge a pushed message
        // into the local list (and have to dedupe it against the one the `chat`
        // stream may also deliver), treat it as a signal and re-read history —
        // the same reconcile a manual page refresh used to be doing by hand.
        // The handling is shared with the full-page chat
        // (lib/chat-transcript-reconcile.ts), which had none of it and showed a
        // file the agent sent only after a reload (TASK-1372).
        if (eventName === 'session.message') {
          const push = sessionMessagePush(data.payload, sessionKeyRef.current)
          if (!push) return
          // Older gateways push the TTS supplement intact here but omit it
          // from chat.history. Render it immediately; the on-box transcript
          // supplement route below restores the same identity after refresh.
          const spoken = pushedSpokenReply(push.message)
          if (spoken) setMessages(prev => withPushedSpokenReply(prev, spoken))
          // A push is a SIGNAL that the stored transcript moved, and the read
          // it causes is only worth its cost while someone can see the result.
          // A coding run in flight appends every few seconds for as long as it
          // works, so a shut panel or a background window used to pay for every
          // one of them: the read is owed ONCE instead, and paid on open.
          if (historyReadMustWait()) {
            historyCatchUpOwedRef.current = true
            return
          }
          // Coalesce the burst an agent turn produces into one read — and
          // re-check the gate when it fires, because the panel can shut inside
          // the delay: the read would then be for an empty room, so it joins
          // the one owed read instead.
          scheduleTranscriptReconcile(transcriptReconcileTimerRef, () => {
            if (historyReadMustWait()) {
              historyCatchUpOwedRef.current = true
              return
            }
            void reconcileTranscriptRef.current()
          })
          return
        }

        if (eventName === 'chat') {
          const payload = data.payload as Record<string, unknown>
          if (!payload) return
          const sk = payload.sessionKey as string
          const state = payload.state as string
          // The broadcast twin of a send refused because its session's
          // preparation changed (TASK-3510): the send path is already asking
          // again under this run's key, so this frame ends nothing and says nothing.
          // Only while it is: a turn the gateway took and failed later has nobody
          // asking again, and this frame is its only end (TASK-4012).
          // A tab the owner has left keeps its run in the stash, not in `runIdRef`.
          if (state === 'error' && typeof payload.runId === 'string' && (payload.runId === runIdRef.current || payload.runId === tabStashRef.current.get(sk)?.runId) && startingWaitsRef.current.has(sk) && isSessionPreparationRefusal(payload.errorMessage)) return
          // The same for a restart's refusal, or its cancel of a send not answered
          // yet: that answer decides, and one held for the next hello goes out again.
          if (isRestartTwin(payload)) {
            if (state === 'aborted' && typeof payload.runId === 'string') restartedRunsRef.current.add(payload.runId)
            if (pendingSendsRef.current.some(q => q.idempotencyKey === payload.runId)) return
            if (startingWaitsRef.current.has(sk) && (payload.runId === runIdRef.current || payload.runId === tabStashRef.current.get(sk)?.runId)) return
          }
          // Nor does the error of a turn that already ended here with the restart's line.
          if (state === 'error' && sk === sessionKeyRef.current && payload.runId !== runIdRef.current && restartedRunsRef.current.has(String(payload.runId))) return
          // Every run's frames, shown or not: the gateway sends this socket only
          // what it added since the last frame, so one skipped while another
          // tab was open would leave a gap once this one is back.
          const live = state === 'delta' ? advanceChatStream(liveStreamRef.current, payload) : undefined
          // A run the owner left behind in another tab has ended: the tab is
          // no longer busy and has something new to read. Checked BEFORE the
          // session filter, which is what would otherwise drop the event. The
          // error branch below never runs for a background session, and a
          // history reload cannot recreate what was never stored.
          // One sentence per failed run, worded once: the ledger settles the
          // run here and the error branch below reuses the answer. The gateway
          // reports a failed run TWICE (see lib/chat-run-failure.ts), so the
          // ledger also says when this frame is the repeat — worded as the
          // first was, from the context and the sentence that one carried.
          const settledError = state === 'error' ? runFailureRef.current.settleError(payload) : undefined
          const failureContext = settledError?.context
          // The sentence, its tone — no API quota on the owner's account is a
          // fact, not a fault: calm, not red — and the button that fixes it (a
          // ClawBox AI sign-in the box can no longer use), worded by the same
          // helper the history read restores the box's own record with.
          const failureNote = settledError
            ? chatFailureNote(settledError.errorMessage, settledError.context, failureWordsRef.current)
            : undefined
          const failureText = failureNote?.text
          const failureTone = {
            ...(failureNote?.variant ? { variant: failureNote.variant } : {}),
            ...(failureNote?.actions ? { actions: failureNote.actions } : {}),
          }
          // Stopped while the connection was away: said on screen already,
          // and a busy mark on this key belongs to a turn sent since.
          if (typeof payload.runId === 'string' && stoppedAwayRef.current.has(payload.runId)) return
          // A repeat ends nothing: its run's busy mark went with the first
          // frame, and one on this key now belongs to a turn sent since.
          if (state === 'final' || state === 'aborted' || (state === 'error' && !settledError?.repeat)) {
            settleRun(sk, failureText)
          }
          if (sk !== sessionKeyRef.current) return

          const msg = payload.message

          if (state === 'delta') {
            // Strip MEDIA: directives while streaming, or the raw path flashes
            // in the bubble for the moment before `final` lands.
            //
            // `EMAIL:` is deliberately NOT stripped here — only in the render
            // below. An interrupted turn is appended from this buffer
            // (`aborted`, further down), so stripping into state left that
            // turn holding text with its directives already gone and the
            // messages it named unopenable for good. The bubble looks the same
            // either way; only what survives an interrupt differs.
            const raw = extractText(live)
            const text = splitMediaDirectives(raw).text
            // Sentinels would flash before the final-state filter drops them.
            // Asked of the text as the BUBBLE will show it, not of the buffer:
            // `SENTINEL_RE` anchors the whole string, so once the directives
            // stopped being stripped on the way in, `NO_REPLY\nEMAIL:4471`
            // stopped looking like a sentinel and the marker reached the
            // bubble. The buffer is still what gets STORED, so an interrupt
            // keeps the directives and their cards.
            if (text && !isSentinel(streamingEmailRefsText(text)) && !isInterSessionEnvelope(text, live)) {
              applyStreaming(text); setReloadingSkill(false)
              // What an interrupt keeps still names its pictures and files (`keptReply`).
              streamingRef.current = raw
              // Short spoken answers start from here, not from the final.
              speakFromStreamRef.current(runIdRef.current, text)
            } else if (!text && raw) {
              streamingRef.current = raw
            }
          } else if (state === 'final') {
            // A generated picture arrives as a MEDIA: line inside the reply
            // text, a spoken reply as a structured attachment part, and any
            // other file the agent sent by either — see lib/chat-media.ts. Read
            // by the reader the full-page chat uses too.
            const { raw, text, images, audio, files } = readLiveReply(msg)
            // Suppress sentinel and "Sent." (delivery-mirror ack) from the
            // rendered transcript — the latter is just a server-side
            // acknowledgement that the real reply will follow via the
            // chat.history refetch scheduled below. Skipping the append
            // avoids a brief "Sent." bubble flashing on the screen before
            // the real reply replaces it.
            // An image with no caption is a real reply, not an ack — it must
            // not be mistaken for the empty "Sent." case and refetched away.
            // Audio counts as content for the same reason a picture does: the
            // harness delivers a spoken reply as its own message whose text is
            // a repeat of the one already on screen, and treating that as an
            // empty ack threw the recording away and refetched history instead.
            const isAckOnly = isAckOnlyReply({ text, images, audio, files })
            // A run that ended with nothing at all, rather than an ack that
            // promises a reply: the re-read below is its last chance, and when
            // it finds nothing either the turn gets a line of its own.
            const endedEmpty = isEmptyReply({ text, images, audio, files })
            // The reconcile often wins the race now: `session.message` lands
            // the stored reply, media intact, before this event arrives with
            // the same text and the media stripped. Appending it again showed
            // the reply twice — once with the picture, once without. Asked
            // here as well as in the append below so a reply already on screen
            // is not spoken a second time either.
            const latestShown = messagesRef.current[messagesRef.current.length - 1]
            const alreadyShownWithMedia = finalAlreadyShownWithMedia(latestShown, { text, images, audio, files })
            // Envelope suppression (TASK-416) still applies on the live path, so
            // the bubble cannot appear in real time and an envelope can never be
            // cached as a mascot snippet. Checked on the ORIGINAL text: a routing
            // envelope carrying a MEDIA: line must be dropped whole, not split
            // into a picture plus its own machinery.
            const finalRun = typeof payload.runId === 'string' && payload.runId ? payload.runId : undefined
            const steps = toolCallRecord(finalRun, toolCallsRef.current)
            if (!isAckOnly && !alreadyShownWithMedia && !isInterSessionEnvelope(raw, msg)) {
              // The spoken half arrives as a SECOND message repeating the text
              // of the one already rendered; `withAssistantReply` folds its
              // audio into that bubble instead of showing the answer twice. A
              // clip THIS chat made for the bubble gives way to the gateway's:
              // both are the same words in the same voice, and which landed
              // first is a race — merging them put two players on one answer
              // whenever the box spoke for the chat first. The chat's clip
              // stays in its ring, which releases it.
              // Its run rides along: a read that painted this reply first — the
              // one a tab switch makes on return (TASK-2494) — has it under the
              // same run, and the append below then changes nothing.
              const reply: ChatMessage = {
                role: 'assistant',
                text,
                timestamp: finiteMessageTimestamp(msg) ?? Date.now(),
                images,
                audio,
                ...(files.length ? { files } : {}),
                ...(finalRun ? { idempotencyKey: finalRun } : {}),
                ...steps,
              }
              setMessages(prev => withAssistantReply(prev, reply, { ownClips: new Set(spokenUrlsRef.current) }))
              // The picture reached us over the socket after all — nothing
              // left to wait for, so take the banner down.
              if (images.length > 0) endImageWait()
              // Spoken back when a spoken question started this run.
              void maybeSpeakReplyRef.current(runIdRef.current, text, audio)
            } else if (alreadyShownWithMedia && steps.toolCalls) {
              // Painted by a read, which knows no steps: it gets this run's.
              setMessages(prev => withReplySteps(prev, { role: 'assistant', text, timestamp: 0, idempotencyKey: finalRun, ...steps }))
            }
            // The run this final closes, for the ack-only branch below (the
            // ref is cleared two lines down).
            const finishedRun = runIdRef.current
            // A final that was not spoken above (already on screen, an ack, an
            // envelope) still closes a run the stream may have spoken: its clip
            // joins the bubble already showing the reply, if one is.
            endStreamedSpeechRef.current(finishedRun, alreadyShownWithMedia ? text : null)
            applyStreaming('')
            // A reply another model wrote — the picked one failed and the
            // gateway's configured fallback answered. The `final` frame does
            // not say so; the run's lifecycle frames did. One honest line
            // under the reply, or the owner reads "I'm deepseek" under a
            // header that says otherwise (a box, 2026-09-17).
            const fallbackNote = describeFallbackReply(runFailureRef.current.settle(payload))
            // Tagged with its run, or the re-read a moment later drops it (`keepFailureNotes`).
            if (fallbackNote) setMessages(prev => [...prev, { role: 'system', text: fallbackNote, timestamp: Date.now(), variant: 'notice', ...(typeof payload.runId === 'string' ? { failedRun: payload.runId } : {}) }])
            clearToolCalls()
            runIdRef.current = null
            sendingRef.current = false; setSending(false)
            if (!isAckOnly && !isInterSessionEnvelope(raw, msg)) setFinishedTurn({ sessionKey: sk, answerId: typeof payload.runId === 'string' ? payload.runId : '' })
            // The turn is over on this harness too, so mail it queued is now
            // waiting and gets its one card.
            void settleEmailDraftsRef.current()
            // OpenClaw can ack a turn with "Sent." (delivery-mirror persona
            // pipeline / internal-source-reply) while the real reply is
            // generated server-side a moment later — persisted but never
            // streamed via WS. Only refetch history in that ack-only case,
            // detected by an empty / "Sent."-only `final`. Normal streamed
            // replies arrive via delta+final and don't need the extra
            // round-trip every turn.
            if (isAckOnly) {
              // The real reply arrives through the history refetch below, as
              // a stored message rather than a live final. A spoken question
              // is still owed a spoken answer: the mark is taken now and the
              // restored reply spoken once the refetch has painted it.
              const speakRestored = finishedRun !== null && voiceTurnKeyRef.current === finishedRun
              if (speakRestored) voiceTurnKeyRef.current = null
              // Read NOW, not three seconds later in the timer below: the owner
              // can send the next turn inside that window, and the mark would
              // then be that turn's.
              const clipRestored = finishedRun !== null && askedTurnKeyRef.current === finishedRun
              if (clipRestored) askedTurnKeyRef.current = null
              // The other half of the audit's idle reads. Nothing is looking at
              // this transcript while the panel is shut or the window is in the
              // background, so the refetch is owed, not spent — EXCEPT when the
              // read is not for the screen at all. Two things it may do with no
              // audience: say a spoken question's answer aloud, and paint the
              // clip a typed question was promised (the clip is part of the
              // transcript, so the read that paints it has to happen).
              if (historyReadMustWait() && !speakRestored && !clipRestored) {
                historyCatchUpOwedRef.current = true
                return
              }
              if (ackOnlyHistoryTimerRef.current !== null) {
                window.clearTimeout(ackOnlyHistoryTimerRef.current)
              }
              ackOnlyHistoryTimerRef.current = window.setTimeout(() => {
                ackOnlyHistoryTimerRef.current = null
                // The panel may have shut inside the three seconds above; the
                // read is then owed to the catch-up, not spent here.
                if (historyReadMustWait() && !speakRestored && !clipRestored) {
                  historyCatchUpOwedRef.current = true
                  return
                }
                // What loadHistory ANSWERS, not messagesRef: the ref follows
                // the state a render later, so right here it may still be
                // the transcript from before the read.
                void loadHistory().then((loaded) => {
                  if (sessionKeyRef.current !== sk) return
                  if (endedEmpty && finishedRun && loaded) {
                    setMessages(prev => withEmptyRunNote(prev, { role: 'system' as const, text: EMPTY_RUN_TEXT, timestamp: Date.now(), failedRun: finishedRun, variant: 'notice' as const }))
                  }
                  const restored = [...(loaded ?? [])].reverse().find(m => m.role === 'assistant')
                  // Both owings, exactly as the live final settles them: aloud
                  // for a spoken question, a clip to press for a typed one on
                  // a box where the chat is the one that speaks — played, when
                  // the owner switched auto-play on, because this IS the live
                  // landing of the run just closed in this conversation.
                  //
                  // ...provided the line read back IS that run's reply. A box
                  // that has not stored it yet three seconds on answers with
                  // the owner's question as its newest line, and the newest
                  // reply is then an older one, on screen since before this
                  // turn: it is not live, and must not start talking by itself.
                  const transcript = loaded ?? []
                  const restoredAt = restored ? transcript.lastIndexOf(restored) : -1
                  const answersTheQuestion = !transcript.some((m, i) => i > restoredAt && m.role === 'user')
                  if (restored) void voiceReplyRef.current(speakRestored, clipRestored, restored.text, restored.audio ?? [], { live: answersTheQuestion })
                })
              }, 3_000)
            }
          } else if (settledError?.repeat) {
            // The gateway's second `error` frame for a run the first one
            // already ended, some seven seconds on. The owner may have sent
            // the next message by now, so nothing of the turn in flight is
            // touched — no composer, no streaming buffer — and nothing is
            // reported to the account swap a second time. One thing is still
            // owed: this chat's history re-read drops its own notes
            // (`mergeRestoredTranscript`), and one usually lands between the
            // two frames — so the sentence goes back when it is gone, and only
            // then (`withFailureNote`, which also puts it under its own turn).
            const failedRun = settledError.runId
            if (failedRun && failureText) {
              const note = { role: 'system' as const, text: failureText, timestamp: Date.now(), failedRun, ...failureTone }
              setMessages(prev => withFailureNote(prev, note))
            }
          } else if (state === 'aborted' || state === 'error') {
            // Read, clear, THEN append — all three outside any updater, for the
            // same reason as the full-screen chat: React may run an updater
            // twice, and this one appended a message.
            //
            // A Stop between `EMAIL` and its digits would store the half-written
            // line, which the render keeps as text, leaving a bare `EMAIL:` in
            // the transcript for good. It can never become a card and the bubble
            // was already hiding it, so the stored turn is what the owner last
            // saw.
            const kept = keptReply(streamingRef.current)
            applyStreaming('')
            // Kept through later reads until the box holds a reply for this turn, as in ChatApp.
            if (kept) setMessages(msgs => [...msgs, kept])
            // An answer the stream already spoke stays with what was kept of it.
            endStreamedSpeechRef.current(runIdRef.current, kept ? kept.text : null)
            // A Stop used to leave the question with nothing under it — no
            // partial answer when none had arrived yet, and no sign the reply
            // was stopped rather than lost (2026-10-13 smoke test).
            // Not for a run the BOX stopped to move it off a model this account
            // cannot run: the fallback's own line says what happened instead.
            // Nor for one that ended because the owner wrote instead of answering its question.
            if (state === 'aborted' && !fallbackWatchRef.current.holdStop(payload.runId) && !withdrawingKeysRef.current.has(sk)) {
              const ended = payload.stopReason === 'restart' && typeof payload.runId === 'string' ? endedRunNote(payload.runId) : stoppedMarker()
              setMessages(msgs => [...msgs, ended])
            }
            clearToolCalls()
            runIdRef.current = null
            sendingRef.current = false; setSending(false)
            // Same as the failing adapter path: a turn that died may still
            // have left a draft on disk before it did.
            void settleEmailDraftsRef.current()
            if (state === 'error') {
              // Never render the gateway's own error text. It is written for
              // an operator reading a log and has carried an absolute device
              // path, a session UUID and a `openclaw logs --follow` line into
              // the customer's transcript (TASK-440).
              // Tagged with its run, so the gateway's repeat of this error
              // (above) can tell the sentence is already here.
              setMessages(prev => [...prev, { role: 'system', text: failureText ?? describeChatFailure(payload.errorMessage, undefined, failureWordsRef.current), timestamp: Date.now(), ...(settledError?.runId ? { failedRun: settledError.runId } : {}), ...failureTone }])
              // A Claude account at its limit, or refused (TASK-1260): see ChatApp.
              const forKey = sessionKeyRef.current
              void reportAnthropicChatFailure({
                errorMessage: payload.errorMessage,
                context: failureContext,
                sessionKey: forKey || null,
                message: turnsRef.current.resendable(payload.runId),
              }).then((answer) => {
                const line = describeChatSwap(answer, failureWordsRef.current)
                if (line && sessionKeyRef.current === forKey) setMessages(prev => [...prev, { role: 'system', text: line, timestamp: Date.now(), variant: 'notice', ...(typeof payload.runId === 'string' ? { failedRun: payload.runId } : {}) }])
              })
              // A model the provider no longer offers to this account — see ChatApp.
              const notOffered = fallbackWatchRef.current.fromChatError(settledError?.runId ?? payload.runId, failureContext, payload.errorMessage)
              if (notOffered) reportModelFallbackFor(notOffered)
            }
          }
        }

        // The approval lifecycle for the session we opted in to: pending when
        // one is raised, and the terminal truth when it is answered — by this
        // chat, by Telegram's own `/approve`, by the Control UI, or by the
        // clock. Every one of those has to reach the card, or it sits saying
        // "waiting" over something already decided.
        //
        // THE PAYLOAD IS AN ENVELOPE, not the approval:
        // `{sessionKey, sourceSessionKey?, updatedAtMs, phase, approval}`
        // (`PendingSessionApprovalEventSchema` / `TerminalSessionApprovalEventSchema`
        // in the pinned core). Reading it as the approval answers `null` for
        // every event, which looks exactly like a box with nothing waiting.
        if (eventName === APPROVAL_SESSION_EVENT) {
          const envelope = data.payload as {
            sessionKey?: unknown
            sourceSessionKey?: unknown
            approval?: unknown
          } | undefined
          // Every other session event here filters on the bound key; this one
          // has to as well, or an approval still in flight for the conversation
          // the owner has just left lands in the one they switched to.
          // `sourceSessionKey` is the raising session when the event is
          // projected into a reviewer surface, so either may name ours.
          const forKey = typeof envelope?.sessionKey === 'string' ? envelope.sessionKey : ''
          const fromKey = typeof envelope?.sourceSessionKey === 'string' ? envelope.sourceSessionKey : ''
          const card = readApproval(envelope?.approval)
          if (card) bellRef.current.approvalChanged(card, [forKey, fromKey])
          if (forKey && fromKey && forKey !== sessionKeyRef.current && fromKey !== sessionKeyRef.current) return
          if (forKey && !fromKey && forKey !== sessionKeyRef.current) return
          if (card) setApprovals(prev => mergeApprovalCard(prev, card))
          return
        }

        // The agent has STOPPED and is waiting for a person: `ask_user` put a
        // question on the gateway and is blocked on `question.waitAnswer`
        // until somebody resolves it. The payload IS the record here (unlike
        // the approval event, which is an envelope around one).
        //
        // Filtered by session, but loosely — see `questionBelongsToSession`:
        // the record carries the CANONICAL store key, which is the bound key
        // with the `agent:<id>:` namespace in front of it, so a byte-for-byte
        // comparison would drop the card for exactly the conversation the
        // question was asked in.
        if (eventName === QUESTION_REQUESTED_EVENT) {
          const card = readQuestionCard(data.payload)
          if (!card) return
          bellRef.current.questionAsked(card)
          if (!questionBelongsToSession(card.sessionKey, sessionKeyRef.current)) return
          setQuestions(prev => mergeQuestionCard(prev, card))
          return
        }

        // NOT filtered on the session, because the event carries no key: it is
        // `{id, status, answers?}` and nothing more. The id is the filter —
        // `questionsAfterResolution` leaves a card this surface never drew
        // alone. Every terminal path arrives here: an answer from another
        // surface, the agent abandoning its own question when the run is
        // aborted, and the clock.
        if (eventName === QUESTION_RESOLVED_EVENT) {
          const resolution = readQuestionResolution(data.payload)
          if (!resolution) return
          bellRef.current.questionEnded(resolution)
          setQuestions(prev => questionsAfterResolution(prev, resolution))
          return
        }
      }
    }

    const onClose = (event?: CloseEvent) => {
      // Only the socket that is CURRENTLY installed may tear anything down. A
      // close event from a socket this connect already replaced arrives late
      // and describes a connection nobody is using — acting on it would null
      // the live socket's reference, reject the requests waiting on IT, and
      // schedule a reconnect on top of a healthy connection.
      if (!isCurrent() || wsRef.current !== ws) return
      clearDeadlineTimer()
      clearHandshakeTimer()
      wsRef.current = null
      noteCutOffRun()
      if (event?.code === SERVICE_RESTART_CLOSE_CODE) {
        for (const run of [runIdRef.current, ...[...busyKeysRef.current].map(k => tabStashRef.current.get(k)?.runId)]) if (run) restartedRunsRef.current.add(run)
      }
      // The socket is gone; nothing that was waiting on it can still arrive.
      failPending('Not connected')
      // …and a conversation read retrying on it would fail against a closed
      // socket and paint "could not be restored". The next hello runs the
      // restore again.
      restoreAbortRef.current?.abort()

      // The box ended the socket because the session it was OPENED on ended
      // (scripts/upgrade-session-watch.js). That need not be this page's
      // session: a password changed in this browser revokes the old cookie
      // and hands the page a new one. So ask: a lapsed session signs the page
      // out (SESSION_EXPIRED_EVENT stops this chat and its retry), a live one
      // takes the ordinary reconnect below.
      if (isSessionExpiredClose(event)) void confirmSessionStillValid()

      // Auth rejection (gateway closes with 1008 / "unauthorized" / "rate
      // limited" — it rate-limits a client after too many failed auth
      // attempts). Do NOT fall through to the fast RETRY_DELAY loop: hammering
      // every 3s just re-trips the limiter so the lockout never clears. Tear
      // down any reconnect overlay, surface the gateway's reason, and schedule
      // a single long backoff retry so it self-heals once the cooldown expires.
      const closeReason = event?.reason || ""
      if (isRefusedSignInClose(event)) {
        tearDownReloadOverlay()
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
        setStatus('error')
        setErrorMsg(closeReason || 'Unauthorized — retrying shortly')
        setRetryAhead(true)
        retryTimerRef.current = setTimeout(() => { if (!isCurrent()) return; retryCountRef.current = 0; connect() }, AUTH_BACKOFF_DELAY)
        return
      }

      // The gateway bounced under us, or the network did. A chat that was
      // connected keeps everything on screen and tries again until it is back;
      // the first connection tries for its five minutes.
      if (retryLater()) return
      // The first connection's tries are used up. Tear the overlay down so the
      // error can render (it's hidden while reloadingSkill is true) and a
      // manual "Try again" starts from a clean state.
      tearDownReloadOverlay()
      setStatus('error')
      setErrorMsg('Could not connect to gateway')
    }

    // Create WebSocket AFTER all handlers are defined to avoid race conditions
    try {
      ws = new WebSocket(wsUrl)
    } catch (err) {
      clearDeadlineTimer()
      // The same terminal-failure teardown the other three error paths do, and
      // for the same reason. A wsUrl the browser's parser rejects throws here
      // on EVERY attempt, so leaving the overlay up left the safety-net retry
      // effect armed — and that effect resets `retryCountRef` to 0 before it
      // reconnects, which is the counter both exhaustion branches are gated
      // on. The ladder could never run out: one doomed attempt every
      // RETRY_DELAY for as long as the chat window stayed open, behind a
      // spinner that never came down (TASK-712).
      tearDownReloadOverlay()
      setStatus('error')
      // With the reason. The realistic triggers are browser-side refusals —
      // mixed content (a `ws://` url offered to an HTTPS page behind a proxy
      // that hid the scheme) and a CSP `connect-src` block — and the bare
      // message sent the owner looking at the gateway instead. Safe to show:
      // the token travels in the connect frame, not in `wsUrl`.
      const reason = err instanceof Error ? err.message : String(err)
      setErrorMsg(reason ? `WebSocket creation failed: ${reason}` : 'WebSocket creation failed')
      return
    }
    wsRef.current = ws
    ws.onmessage = onMessage
    ws.onclose = onClose
    ws.onerror = () => {}
    // This attempt's own clock. A socket the gateway never answers — never
    // opens, never sends its challenge, never answers the connect frame — fires
    // no close event, so without this nothing ever moved: no retry, no error,
    // "Restarting chat…" for good (TASK-1158). It is treated as the close it
    // should have been: the frame leaves the pending map first (so it is not
    // mistaken for a refusal), then the ordinary ladder and deadline decide.
    handshakeTimerRef.current = setTimeout(() => {
      handshakeTimerRef.current = null
      if (!isCurrent() || wsRef.current !== ws) return
      if (connectRequestId) pendingRef.current.delete(connectRequestId)
      ws.onclose = null
      ws.onmessage = null
      try { ws.close() } catch { /* already closing */ }
      onClose()
    }, RESTORE_HANDSHAKE_TIMEOUT_MS)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  // The adapter opens the socket through this, not by importing it: `connect`
  // is declared after the adapter is built, and this ref is what lets the two
  // reference each other without either being re-created for the other's sake.
  useEffect(() => { connectRef.current = connect }, [connect])

  // Looking at the page again, or the network coming back, ends the wait for
  // the next try. An attempt already open is left to its own clock, unless the
  // network it was made on is gone.
  useEffect(() => {
    if (!away || !caps.hasLiveConnection) return
    return watchForReturn((networkBack) => {
      if (!networkBack && !retryTimerRef.current) return
      retryCountRef.current = 0
      const stale = wsRef.current
      wsRef.current = null
      stale?.close()
      void connect()
    })
  }, [away, caps.hasLiveConnection, connect])

  useEffect(() => {
    if (!isOpen || !chatModelStoreHere) return
    refreshChatModelState()
  }, [isOpen, chatModelStoreHere, refreshChatModelState])

  // Re-read the provider/model list the moment anything reports a provider
  // change, so a provider connected in Settings while this popup is open is
  // offered here without a reload. Through the shared subscriber, which spans
  // both harnesses' signal names and debounces the burst a single save emits.
  useEffect(() => {
    if (!isOpen) return
    return onProvidersChanged(() => { refreshChatModelState() })
  }, [isOpen, refreshChatModelState])

  // The header names the model the BOX runs, and the box can be told to run
  // another one from outside this tab: the Settings page in a second window,
  // the same chat on the phone, an operator on the CLI, a channel command.
  // Seen on a box (2026-09-17): the model changed under an open popup and its
  // header kept the old name until a reload. The signal above only spans this
  // tab, and the gateway's heartbeat does not carry the model — so the popup
  // re-reads it whenever the owner comes back to the tab, and on a slow tick
  // while the tab is on screen. The read is two file reads on the box, and the
  // tick is one a minute (MODEL_STATE_POLL_MS) — the visibility and focus
  // handlers above are what make a change the owner is actually looking at
  // appear at once, so the tick only has to catch the case where nothing was
  // touched in this tab at all.
  useEffect(() => {
    if (!isOpen) return
    const onVisible = () => { if (document.visibilityState === 'visible') refreshChatModelState() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    const tick = setInterval(() => {
      if (document.visibilityState === 'visible') refreshChatModelState()
    }, MODEL_STATE_POLL_MS)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
      clearInterval(tick)
    }
  }, [isOpen, refreshChatModelState])

  // The tab list, by the same three triggers: the chat being opened, the owner
  // coming back to this browser tab or window, and a slow tick while it is on
  // screen. A tab opened on the phone reaches a desktop that is already open
  // this way — the connect-time sync in `bindMainSession` only covers a desktop
  // that connects after it.
  //
  // The first two are ARRIVALS (TASK-1364): the owner has just come to this
  // device, so the answer may also move them to the conversation they were
  // last active in elsewhere — a phone left open on main follows the desktop's
  // conversation when it is picked up again. The tick never moves anyone: a
  // screen the owner is reading is not changed under them from another room.
  useEffect(() => {
    if (!isOpen || pinned) return
    followPendingRef.current = true
    void syncTabs()
    const onArrive = () => {
      if (document.visibilityState !== 'visible') return
      followPendingRef.current = true
      void syncTabs()
    }
    const onTick = () => { if (document.visibilityState === 'visible') void syncTabs() }
    document.addEventListener('visibilitychange', onArrive)
    window.addEventListener('focus', onArrive)
    const tick = setInterval(onTick, TAB_SYNC_POLL_MS)
    return () => {
      document.removeEventListener('visibilitychange', onArrive)
      window.removeEventListener('focus', onArrive)
      clearInterval(tick)
    }
  }, [isOpen, syncTabs, pinned])

  // A tab's window syncs no strip, so with the main chat closed nothing would
  // tell it that its tab was closed on another device. It asks the box itself,
  // on the same arrivals and tick, and closes once the box no longer lists it.
  // Only a tab the box HAS listed to this window can be missed: one whose first
  // sync has not landed yet is not closed, and an answer that outlives the
  // window closes nothing.
  useEffect(() => {
    // The split's second chat is asked for by the main chat's own sync, which ends the split.
    if (!pinned || paneBox || !isChatTabKey(windowSession)) return
    let live = true
    let listed = false
    let asked = 0
    const check = async () => {
      if (document.visibilityState !== 'visible') return
      // Only the newest question's answer counts: an older one can arrive last.
      const mine = ++asked
      try {
        const res = await fetch(CHAT_TABS_ROUTE, { cache: 'no-store', signal: AbortSignal.timeout(TAB_SYNC_TIMEOUT_MS) })
        if (!res.ok) return
        const answer = await res.json() as { tabs?: unknown }
        if (!Array.isArray(answer?.tabs)) return
        if (!live || mine !== asked) return
        if (parseTabList(answer.tabs).some(tb => tb.key === windowSession)) listed = true
        else if (listed) onClose()
      } catch {
        // Offline, or a box too old to have the route: the window stays.
      }
    }
    const onCheck = () => { void check() }
    document.addEventListener('visibilitychange', onCheck)
    window.addEventListener('focus', onCheck)
    const tick = setInterval(onCheck, TAB_SYNC_POLL_MS)
    return () => {
      live = false
      document.removeEventListener('visibilitychange', onCheck)
      window.removeEventListener('focus', onCheck)
      clearInterval(tick)
    }
  }, [pinned, paneBox, windowSession, onClose])

  // Ask the box where the owner was before the socket names main, so the
  // first bind can open that conversation straight away instead of painting
  // main and moving a moment later (TASK-1364). A read only: the strip itself
  // is synced by the bind, which also sends what this browser holds. Whatever
  // answers later — this or the bind's sync — is weighed the same way.
  useEffect(() => {
    if (pinned) return
    let cancelled = false
    void (async () => {
      try {
        const res = await fetch(CHAT_TABS_ROUTE, { cache: 'no-store', signal: AbortSignal.timeout(TAB_SYNC_TIMEOUT_MS) })
        if (!res.ok) return
        const answer = await res.json() as { tabs?: unknown; active?: unknown }
        if (cancelled || boxAnsweredRef.current || !Array.isArray(answer?.tabs)) return
        boxActiveRef.current = parseActiveRecord(answer.active)
        boxListedRef.current = parseTabList(answer.tabs)
        boxAnsweredRef.current = true
        const follow = pickFollowTarget(sessionKeyRef.current)
        if (follow !== null) void switchSessionRef.current(follow, { auto: true })
      } catch {
        // The bind's own sync asks again.
      }
    })()
    return () => { cancelled = true }
  }, [pickFollowTarget, pinned])

  // Load chat history, and open the first conversation on a box that has an
  // introduction waiting.
  const greetedRef = useRef(false)
  // Did the last history read come back empty, on the main session? One half of
  // the first-conversation decision (see the effect that makes it).
  const firstConversationCandidateRef = useRef(false)
  // Bumped by every completed history read, purely so that decision re-runs
  // when a read lands after the capabilities did. A counter rather than a
  // boolean: the second read of a session that was cleared has to re-trigger it.
  const [transcriptReads, setTranscriptReads] = useState(0)
  /**
   * A conversation being brought back, or one that could not be (TASK-1158).
   *
   * `retrying` once the first read has failed with a "not yet" and another is
   * scheduled; `failed` when the restore ran out of attempts or time — the one
   * state that puts Try again / Start a new chat on screen. Keyed, so a tab
   * switched away from cannot leave its failure on the tab switched to.
   */
  const [restoreState, setRestoreState] = useState<
    | { key: string; phase: 'retrying' }
    | { key: string; phase: 'failed'; kind: RestoreFailureKind }
    | null
  >(null)
  // Has the conversation on screen been read yet? Until it has, an empty list
  // is not an empty conversation, and the greeting must not say it is.
  const [transcriptRead, setTranscriptRead] = useState(false)
  // A conversation shown again while its turn still runs: the run state `startRun` sets, as it was left.
  const resumeRun = useCallback((stash: TabStash | undefined) => {
    sendingRef.current = true
    setSending(true)
    runIdRef.current = stash?.runId ?? null
    voiceTurnKeyRef.current = stash?.voiceTurnKey ?? null
    askedTurnKeyRef.current = stash?.askedTurnKey ?? null
    // Its status line as it was left — the same start, the harness's own
    // words, the same verb — set here rather than by the `sending` effect,
    // which does not run at all when the tab left was busy too.
    // A run whose start this popup never saw counts from now, as before.
    const turn = stash?.turn
    resumedTurnRef.current = true
    turnVerbRef.current = turn?.verb ?? pickSpinnerVerb(turnVerbRef.current)
    setTurnStartedAt(turn?.startedAt || Date.now())
    setTurnStatus(turn?.status ?? null)
    setTurnHeardFrom(turn?.heardFrom ?? false)
  }, [])
  const historyReadOrderRef = useRef<HistoryReadOrder>({ issued: 0, applied: 0 })
  const loadHistory = useCallback(async (opts?: { restore?: boolean; change?: { moved: boolean } }) => {
    // A harness with no durable transcript has nothing to replay. Returning
    // before the bootstrap bookkeeping rather than calling and catching keeps
    // the auto-greet honest: there is no history read here that can be "empty".
    if (!caps.canListHistory) return
    const seq = beginHistoryRead(historyReadOrderRef.current)
    // A RESTORE — the read after a (re)connect, a tab switch, or Try again —
    // is bounded and retried; every other read (the ack-only refetch, the
    // picture poll) stays the single best-effort read it always was.
    const restore = opts?.restore === true
    let restoreCtl: AbortController | null = null
    if (restore) {
      restoreAbortRef.current?.abort()
      restoreCtl = new AbortController()
      restoreAbortRef.current = restoreCtl
      restoreOwedRef.current = true
    }
    // Settled — answered, or given up with the panel — rather than called off;
    // asked of the controller so a stale read cannot settle a newer one's debt.
    const settleRestore = () => {
      if (restoreCtl && restoreAbortRef.current === restoreCtl) restoreOwedRef.current = false
    }
    // Optimistically show the typing bubble if an auto-greet might still run,
    // so the user sees feedback during the history round-trip (and is locked
    // out of typing via the greetingPending gate on the input). Bootstrap is
    // tracked separately from `sending` so the stop button, sendMessage's
    // re-entry guard, and onThinkingChange aren't tripped before any
    // generation actually starts.
    const keyAtCall = sessionKeyRef.current
    // Gated on the same fact as the greet itself: the bubble is a preview of a
    // turn that is about to start, so on a box that will never greet it would be
    // a typing indicator for nothing — a phantom the owner sees on every open.
    const mightAutoGreet = caps.shouldOpenFirstConversation && !greetedRef.current
    if (mightAutoGreet) {
      setIsBootstrappingHistory(true)
      applyStreaming('')
    }
    try {
      // The whole projection — sentinels, routing messages, inter-session
      // envelopes, the image-failure window, the spoken-reply merge — moved
      // into the adapter unchanged. It encodes about six independent shipped
      // fixes with no unifying rule between them; the one thing this call must
      // never do is re-derive them.
      const read = () => adapter.loadHistory({
        limit: 50,
        imageWaitFrom: generatingImageRef.current ? imageWaitFromRef.current : null,
        failureWords: failureWordsRef.current,
      })
      // A restore retries only while the gateway says "not yet" (the history
      // is rebuilding, the gateway is restarting) or does not answer, and never
      // past its deadline. It used to be this single read with its failure
      // sent to the console: a conversation the gateway was still rebuilding
      // simply came back empty, with nothing to press.
      const cutOff = cutOffRunRef.current
      const { messages: chatMsgs, imageGenerationFailed, liveTurn, activeRun } = restoreCtl
        ? await restoreWithRetry(read, {
          signal: restoreCtl.signal,
          attemptTimeoutMs: HISTORY_ATTEMPT_TIMEOUT_MS,
          deadlineMs: HISTORY_RESTORE_DEADLINE_MS,
          delaysMs: HISTORY_RETRY_DELAYS_MS,
          onRetry: () => {
            if (sessionKeyRef.current === keyAtCall) setRestoreState({ key: keyAtCall, phase: 'retrying' })
          },
        })
        : await read()
      settleRestore()
      // The owner switched tabs while this read was in flight (the request
      // key was captured at call time): the answer belongs to the tab that
      // was left. Painting it would put one conversation inside another —
      // and the auto-label effect would then name the new tab after it.
      // The new tab runs a read of its own.
      if (sessionKeyRef.current !== keyAtCall) {
        if (mightAutoGreet) setIsBootstrappingHistory(false)
        return
      }
      // Nor over what a later read has painted, as in the full-page chat: this
      // one is older, and took the answers stored since back off the screen.
      if (!claimHistoryRead(historyReadOrderRef.current, seq)) {
        if (mightAutoGreet) setIsBootstrappingHistory(false)
        return
      }
      setTranscriptRead(true)
      // Any read of this conversation that answers ends a restore's wait or
      // failure — including a later ordinary one, once the gateway is free.
      setRestoreState(prev => (prev && prev.key === keyAtCall ? null : prev))
      if (imageGenerationFailed) imageFailedRef.current = true
      // Whether this read moves what is on screen, for the refresh beat's
      // back-off: asked here, because the updater runs at the next render.
      if (opts?.change) {
        const shown = messagesRef.current
        opts.change.moved = mergeRestoredTranscript(shown, chatMsgs, { keepUnconfirmedReplies: true, keepFailureNotes: true }) !== shown
      }
      // Preserve any optimistic user turns appended after this load was
      // dispatched but before chat.history responded — they haven't reached
      // the server yet so chatMsgs doesn't include them.
      // The merge is shared with the full-page chat
      // (lib/chat-transcript-reconcile.ts); it returns `prev` itself when
      // nothing changed, which makes React skip the render.
      // A failed turn's line is kept across the read: the box's own record of
      // the failure restores it when the box stored one, and nothing else
      // would put it back when it did not.
      setMessages(prev => mergeRestoredTranscript(prev, chatMsgs, { keepUnconfirmedReplies: true, keepFailureNotes: true }))
      // The turn the drop cut this chat off from ended meanwhile, its last
      // event with it: stop waiting for it.
      if (cutOff && cutOffRunRef.current === cutOff && cutOff.key === keyAtCall && (cutOff.ended || activeRun !== undefined)) {
        if (!cutOff.unread || !activeRun || runIdRef.current !== cutOff.runId) cutOffRunRef.current = null
        if (cutOff.ended || !activeRun) endMissedRunRef.current(liveTurn ? { ...cutOff, ended: false } : cutOff, chatMsgs[chatMsgs.length - 1]?.role)
      }
      // One a restart cut in this tab while the owner was in another.
      const cutAway = restore && !sendingRef.current ? tabStashRef.current.get(keyAtCall)?.runId : null
      if (activeRun === false && cutAway && restartedRunsRef.current.has(cutAway)) setMessages(prev => withEmptyRunNote<ChatMessage>(prev, endedRunNote(cutAway)))
      // The box is still answering this conversation: the page was reloaded,
      // or opened here, while a turn ran (TASK-2117). Follow it — thinking,
      // the text so far, Stop — rather than draw its question as unanswered.
      // Every read may find one, the 5-second refresh included, and
      // `attachTurn` ignores it while this page already has a run going.
      if (liveTurn) attachTurnRef.current(keyAtCall)
      // The turn that came with a composer handed over: still running unless
      // this read says otherwise, and only now may what is queued behind it go.
      const handedRun = handedRunRef.current
      handedRunRef.current = null
      if (handedRun && activeRun !== false && !adapter.attachLiveTurn && !sendingRef.current) {
        // The gateway took it before it came here: a drop is settled as for a run of this chat's own.
        if (handedRun.runId) ackedRunsRef.current.add(handedRun.runId)
        resumeRun(handedRun)
      }
      setQueueHeld(false)

      // Open the FIRST conversation, but only on a box that actually has an
      // introduction waiting.
      //
      // `shouldOpenFirstConversation` is the server's answer, from the presence
      // of the agent's own BOOTSTRAP.md — the ritual that asks the owner's name
      // and can only be started by the agent's first reply. An empty transcript
      // is NOT that fact and never was: a cleared conversation, a restored side
      // tab, a reset session and a box whose introduction finished months ago
      // are all empty too, and every one of them used to be answered with an
      // unasked-for "hi" that cost a model turn and put a word in the owner's
      // mouth. Off a fresh box the chat now opens silently and the first turn is
      // the owner's.
      //
      // The other three conditions stand unchanged. Main only: a restored side
      // tab the owner never typed in is ALSO an empty transcript, and on a
      // desktop reload the hello binds straight to it — greeting there would
      // resurrect a session the gateway may have deleted.
      // Half of the first-conversation decision; the effect that owns it makes
      // the call. Recorded rather than acted on here because the OTHER half —
      // whether the box has an introduction waiting — may not have arrived yet,
      // and this read must not answer for it.
      const firstConversationCandidate =
        chatMsgs.length === 0 && sessionKeyRef.current === mainSessionKeyRef.current
      firstConversationCandidateRef.current = firstConversationCandidate
      // Bumped only when the bump could CHANGE something. `loadHistory` runs on
      // every reconnect and after every ack-only turn, and the reconcile above
      // deliberately returns `prev` when the transcript is unchanged so React
      // skips that render — an unconditional counter would put the render back,
      // on a list whose every assistant message is re-scanned for email refs.
      // The effect below bails unless both of these hold, so a read that cannot
      // reach the greet has nothing to re-trigger.
      if (firstConversationCandidate && !greetedRef.current) {
        setTranscriptReads((n) => n + 1)
      }
      if (mightAutoGreet) {
        setIsBootstrappingHistory(false)
      }
      // Handed back so a caller can act on what was just loaded without waiting
      // for the state commit — the image poll below decides on this, not on a
      // ref React has not refreshed yet.
      return chatMsgs
    } catch (err) {
      if (mightAutoGreet) setIsBootstrappingHistory(false)
      // Called off: a newer socket, a tab switch or Try again owns the
      // conversation now and runs its own read. Nothing to report.
      if (restoreCtl && isRestoreAborted(err)) return
      // Nor of a chat that is away: the reconnect reads it.
      if (restoreCtl && isConnectionDrop(err)) return
      settleRestore()
      // Unread, a turn handed over is taken as still running: its end, Stop or
      // the next read lets the queue go. A harness that attaches to its live
      // turn goes on holding it until a read answers.
      // A read of a tab the owner has left since says nothing about this one's.
      if (!adapter.attachLiveTurn && sessionKeyRef.current === keyAtCall) {
        const handedRun = handedRunRef.current
        handedRunRef.current = null
        if (handedRun && !sendingRef.current) {
          resumeRun(handedRun)
          // The next read of any kind may say it has ended.
          if (handedRun.runId) cutOffRunRef.current = { runId: handedRun.runId, key: keyAtCall, unread: true }
        }
        setQueueHeld(false)
      }
      console.error('Failed to load history:', err)
      // Only a restore, and only on the conversation still on screen, ends in
      // the choice: an ordinary refetch failing leaves the transcript that is
      // already painted, exactly as before.
      if (restoreCtl && sessionKeyRef.current === keyAtCall) {
        setRestoreState({ key: keyAtCall, phase: 'failed', kind: classifyRestoreFailure(err) })
      }
    } finally {
      if (restoreCtl && restoreAbortRef.current === restoreCtl) restoreAbortRef.current = null
    }
  }, [adapter, caps, applyStreaming, resumeRun, endedRunNote])

  useEffect(() => { messagesRef.current = messages }, [messages])

  const endImageWait = useCallback(() => {
    generatingImageRef.current = false
    imageFailedRef.current = false
    setGeneratingImage(false)
  }, [])

  // Re-read the transcript and, if it gained a picture since the wait began,
  // end the wait. Used by the pushed-append handler and by the backstop below.
  const reconcileTranscript = useCallback(async () => {
    const loaded = await loadHistory()
    if (!loaded) return
    if (!generatingImageRef.current) return
    // Either the picture landed, or the job reported that it never will.
    if (imageFailedRef.current || countImages(loaded) > imageBaselineRef.current) {
      endImageWait()
    }
  }, [loadHistory, endImageWait])

  useEffect(() => { reconcileTranscriptRef.current = reconcileTranscript }, [reconcileTranscript])

  // Make the agent forget the thread, rather than the UI merely hiding it.
  // Shared with the provider switch, which needs the same reset: when the two
  // were written out separately they drifted, and the switch stopped clearing
  // the previous model's half-streamed reply off the screen. Throws on
  // failure so each caller can word its own banner.
  // Blank the visible conversation. Shared by both harnesses so the two cannot
  // drift on what "cleared" means — only the way the AGENT is made to forget
  // differs, and that difference is the adapter's business, not this one's.
  const clearTranscript = useCallback(() => {
    setMessages([])
    applyStreaming('')
    // The conversation that replaces it is read from its newest line.
    scrollToBottom()
    // The bubbles holding spoken replies are gone for good (a returned-to tab
    // repaints from the box's history, which cannot carry a browser-local
    // blob URL), so the blobs go with them. This panel never unmounts while
    // the desktop is open, so this — not the unmount cleanup — is where a
    // day of voice use is kept from retaining every reply ever spoken.
    releaseSpokenReplies()
    // The pills render from their own state, outside the transcript map, and
    // the socket only clears them on `final`/`aborted`/`error`. New chat during
    // a live turn beats all three, which left the previous turn's pills sitting
    // under an empty conversation.
    clearToolCalls()
    // And the same for a question the previous turn was parked on: the thread
    // it belonged to is gone, so answering it now would push a reply into a
    // conversation the agent has been told to forget.
    clearClarifies()
    // And the approval card, for a narrower reason: nothing is lost by taking
    // it away — every draft is still on disk and Settings → Email lists them —
    // but a card left under a blanked conversation refers to a turn that is no
    // longer on screen, which is a consent form with its context deleted.
    setEmailBatches([])
    // The approvals belong to the session that is going away. The gateway
    // still holds them; the next subscribe replays whatever is still open.
    setApprovals([])
    // Same for the agent's own questions, and the same reasoning: the gateway
    // is still holding them and the next `question.list` replays them, so
    // nothing is lost by taking a card off a conversation that is gone.
    setQuestions([])
    // The auto-greet opens a FIRST conversation; re-arming it here would drop
    // an unasked-for "hi" into the chat the moment it was cleared.
    greetedRef.current = true
  }, [clearToolCalls, clearClarifies, applyStreaming, scrollToBottom])

  // A message held for the connection goes with the conversation it was typed in.
  const dropHeldSends = useCallback((key: string) => {
    const dropped = pendingSendsRef.current.filter(q => q.sessionKey === key)
    pendingSendsRef.current = pendingSendsRef.current.filter(q => q.sessionKey !== key)
    if (!dropped.some(q => q.idempotencyKey === runIdRef.current)) return
    sendingRef.current = false
    setSending(false)
    runIdRef.current = null
  }, [])
  useEffect(() => { dropHeldSendsRef.current = dropHeldSends }, [dropHeldSends])

  const resetSession = useCallback(async () => {
    // Captured BEFORE the await, as the adapter captures its own: the owner may
    // switch tabs while the transcript delete is in flight, and the record to
    // clear is the reset conversation's, not the one on screen by then.
    const key = sessionKeyRef.current
    // A send still waiting for a starting gateway belongs to the conversation
    // being cleared: it must not land in the fresh one.
    startingWaitsRef.current.get(key)?.abort()
    // Nor may words spoken in it. They are kept until it is cleared, so a
    // refused restart loses none; Retry is offered only once that is known.
    const ended = spokenInRef.current === key ? recorderRef.current : null
    if (ended) {
      interruptedRef.current = 'transcribe'
      if (ended.state === 'recording') ended.stop()
    } else if (!recorderRef.current && lastAudioRef.current?.key === key) {
      transcribeAbortRef.current?.abort()
      setVoice(prev => (prev.state === 'transcribing' ? { state: 'error', error: 'transcribe', message: null, canRetry: true } : prev))
    }
    // Nor may what is being said in a call placed in it.
    hangUpInRef.current(key, true)
    await adapter.resetSession()
    // Its `stop` event may still be on its way: there is nothing to keep by then.
    if (ended && (recorderRef.current ?? ended) === ended) cancelledRef.current = true
    if (lastAudioRef.current?.key === key) {
      lastAudioRef.current = null
      setVoice(prev => (prev.state === 'error' ? IDLE_STATUS : prev))
    }
    dropHeldSends(key)
    // Cleared now: the cards of its calls go too.
    hangUpInRef.current(key)
    // The next turn opens a fresh session on whatever the header names.
    noteConversationModel(key)
    clearTranscript()
  }, [adapter, clearTranscript, dropHeldSends, noteConversationModel])
  const resetSessionRef = useRef(resetSession)
  useEffect(() => { resetSessionRef.current = resetSession }, [resetSession])

  // Restart the main conversation in place — the ✕ on the main tab, which
  // cannot be closed. The strip's + used to do this on the Hermes edition, on
  // the belief that one transcript was all that harness could hold; it opens
  // a tab there now, exactly as it does on OpenClaw (see newTab).
  const [startingSession, setStartingSession] = useState(false)
  const startNewSession = useCallback(async () => {
    setStartingSession(true)
    try {
      await resetSession()
    } catch (err) {
      // Blanking the view on a failed reset is the worst outcome: the agent
      // still holds the thread, but the user believes it is gone.
      setMessages(prev => [...prev, {
        role: 'system',
        text: `Could not start a new chat: ${err instanceof Error ? err.message : 'unknown error'}`,
        timestamp: Date.now(),
        variant: 'error',
      }])
      // The answer to the owner's own click: shown where they will see it.
      scrollToBottom()
    } finally {
      setStartingSession(false)
    }
  }, [resetSession, scrollToBottom])

  /**
   * Show another tab's session in this popup.
   *
   * The popup has ONE set of conversation state, so a switch is: put down
   * what belongs to the tab being left, repoint the session key, pick up what
   * belongs to the tab being entered, read its transcript. A turn still
   * running in the tab being left is NOT aborted — that is the point of a
   * second tab — the session is marked busy instead, and the `chat` handler
   * clears the mark when the run's terminal event arrives. Everything keyed
   * to the old session that could otherwise fire against the new one is
   * cancelled here: the two history-refetch timers, the picture wait, the
   * queued turns (stashed with the tab, not dropped).
   */
  const switchSession = useCallback(async (key: string, opts?: { auto?: boolean; fresh?: boolean }) => {
    if (!key) return
    if (key === sessionKeyRef.current) {
      composerHandoffs.delete(key)
      return
    }
    // A tab whose split has no room right now is the owner's to open here: the
    // split ends with it. Never by a move the owner did not make.
    if (!pinned && splitRef.current?.session === key && !splitShownRef.current) {
      if (opts?.auto) return
      commitSplit(null)
    }
    // On screen already, in the split or a window: go there, do not show it twice.
    if (!pinned && placeOf(key)) {
      if (!opts?.auto) focusPlace(key)
      return
    }
    // A phone draws no windows, but a window may be waiting for a wide screen:
    // a tab shown here is not in it any more.
    if (mobile) onTabGoneProp?.(key)
    // A composer sent back from a window or the split's second chat is the
    // tab's own again: its draft and files are shown with it.
    const handed = composerHandoffs.get(key)
    if (handed) {
      composerHandoffs.delete(key)
      tabStashRef.current.set(key, handed)
      ownPreviews(handed, previewOwner)
    }
    // A tab picked here is the owner's own answer to "where am I": an arrival
    // still waiting on the box is settled by it, and the box's record as of
    // now — the one this browser holds, and whatever the next answer carries,
    // which was written before this click — must not undo it (TASK-1364).
    // `auto` is a move the owner did not make: following the record, or
    // leaving a tab closed on another device.
    if (!opts?.auto) {
      followPendingRef.current = false
      markActiveSeen(boxActiveRef.current?.at ?? 0)
      absorbRecordRef.current = true
      void syncTabsRef.current()
      dropCallRequestRef.current()
    }
    const oldKey = sessionKeyRef.current
    // `runId` rides with the rest: the live-frame gates in `dispatchTurn` ask
    // whether the frame belongs to the run this popup is showing, and a tab
    // returned to with the id dropped would take its own reply as a stranger's
    // and stop painting it.
    // The status line of a run left going rides with it too: its clock counts
    // from when the turn started, not from when the owner came back (TASK-2494).
    const turn = sendingRef.current && turnLineRef.current.startedAt > 0 ? { ...turnLineRef.current, verb: turnVerbRef.current } : null
    if (oldKey) tabStashRef.current.set(oldKey, { input, queuedSends, attachments, runId: runIdRef.current, voiceTurnKey: voiceTurnKeyRef.current, askedTurnKey: askedTurnKeyRef.current, turn, messages: messagesRef.current, ...(!sendingRef.current && handedRunRef.current ? heldTurn(handedRunRef.current) : {}) })
    voiceTurnKeyRef.current = null
    // Rides with the tab for the same reason: a question typed in THIS tab and
    // still running is owed its clip when the owner comes back, and a single
    // slot left behind would hand the mark to whatever the next tab sends —
    // so the first tab's reply would quietly get no player at all.
    askedTurnKeyRef.current = null
    if (sendingRef.current && oldKey) {
      busyKeysRef.current.add(oldKey)
      setBusyKeys(new Set(busyKeysRef.current))
    }
    sendingRef.current = false
    setSending(false)
    runIdRef.current = null
    cancelTranscriptReconcile(transcriptReconcileTimerRef)
    if (ackOnlyHistoryTimerRef.current !== null) {
      window.clearTimeout(ackOnlyHistoryTimerRef.current)
      ackOnlyHistoryTimerRef.current = null
    }
    // The AGENT's picture wait, which belongs to the turn being left behind.
    // The COMPOSER's (`drawingTabs`) deliberately survives: it is keyed by tab
    // now, so it stays with the conversation that asked and is on screen again
    // when the owner comes back to it.
    endImageWait()
    imageWaitFromRef.current = 0
    imageBaselineRef.current = 0
    emailSendSeenRef.current = false
    setExpandedLong(new Set())
    setPreview(null)
    setOpenEmailUid(null)
    setIsBootstrappingHistory(false)
    // The tab being left takes its restore with it; the one entered runs its own.
    restoreAbortRef.current?.abort()
    setRestoreState(null)
    if (oldKey) void wsRequest('sessions.messages.unsubscribe', { key: oldKey }).catch(() => { /* best effort */ })
    // The switch itself. From here the adapter, the three event filters and
    // the sticky-reasoning guard all follow the new key.
    sessionKeyRef.current = key
    const nextActive = key === mainSessionKeyRef.current ? null : key
    activeTabKeyRef.current = nextActive
    setActiveTabKey(nextActive)
    messagesRef.current = []
    // Blanks the view and marks the greet done, so an empty new tab does not
    // greet itself with an unasked-for "hi".
    clearTranscript()
    // A tab the + has just made is empty by construction; any other one is
    // empty only once its read says so.
    setTranscriptRead(opts?.fresh === true)
    // A tab the owner comes back to shows what it held when they left, at
    // once; the read below then adds what the box has gained since. Without
    // the clips this chat made: clearTranscript has just released them.
    const held = tabStashRef.current.get(key)?.messages
    if (held?.length) {
      messagesRef.current = held.map(m => m.audio?.some(src => src.startsWith('blob:')) ? { ...m, audio: m.audio.filter(src => !src.startsWith('blob:')) } : m)
      setMessages(messagesRef.current)
    }
    const connectionSignal = connectionAbortRef.current?.signal
    const read = ++approvalsReadRef.current
    void subscribeSessionApprovals(wsRequest, key, (replay, forKey, refused) => {
      if (!refused && read === approvalsReadRef.current) bellRef.current.approvalsReplayed(replay, forKey)
      if (forKey !== sessionKeyRef.current) return
      setApprovals(prev => approvalsAfterReplay(prev, replay))
    }, { signal: connectionSignal })
    setQuestionsRead(false)
    const asked = ++questionsAskedRef.current
    void loadPendingQuestions(wsRequest, key, (pending, forKey) => {
      if (forKey !== sessionKeyRef.current) return
      setQuestions(prev => questionsAfterReplay(prev, pending))
    }, { signal: connectionSignal, all: bellRef.current.questionsReplayed }).finally(() => {
      if (!connectionSignal?.aborted && asked === questionsAskedRef.current) setQuestionsRead(true)
    })
    // A turn that went on without this tab may be parked on a clarify.
    setClarifies(heldClarifiesOf(key))
    lastSentThinkingRef.current = undefined
    setSessionEpoch(e => e + 1)
    const stash = tabStashRef.current.get(key)
    setInput(stash?.input ?? '')
    setQueuedSends(stash?.queuedSends ?? [])
    // The staged files too — a screenshot attached in one conversation must
    // not ride into another and be sent with its next message.
    setAttachments(stash?.attachments ?? [])
    setAttachmentError(null)
    // Its run is still going: Stop stays available and the composer queues,
    // exactly as if the owner had never left.
    const stillRunning = busyKeysRef.current.has(key)
    // One this chat does not follow is asked about first, in the read below.
    const waits = !stillRunning && Boolean(handed ? handed.turn : stash?.held)
    setQueueHeld(waits)
    // Kept until that read answers, for a tab that is left or moved before it does.
    handedRunRef.current = waits && stash ? stash : null
    if (stillRunning) {
      resumeRun(stash)
      // Its end may have come before the tab was this chat's again: the read below says.
      if (handed?.runId && !adapter.attachLiveTurn) cutOffRunRef.current = { runId: handed.runId, key, unread: true }
    }
    // A spoken question whose run finished while the owner was elsewhere:
    // the reply is in the history about to load, and it is still owed aloud.
    const speakOnReturn = !stillRunning && Boolean(stash?.voiceTurnKey)
    // ...and a TYPED one is owed its clip, for the same reason: its reply was
    // never painted into this popup, so nothing has spent the mark. Both marks
    // self-clear — the way OUT of a tab re-stashes the live refs, which that
    // same path empties — so a second return to the same tab finds nothing owed
    // and cannot buy a second synthesis of a reply already read. A clip to
    // PRESS even with auto-play on: that reply finished while the owner was in
    // another conversation, and only one landing live in front of them starts
    // talking by itself (`live: false` below).
    const clipOnReturn = !stillRunning && Boolean(stash?.askedTurnKey)
    setUnreadKeys(prev => {
      if (!prev.has(key)) return prev
      const next = new Set(prev)
      next.delete(key)
      return next
    })
    const loaded = await loadHistory({ restore: true })
    // The owner switched again while that read was in flight. `loadHistory`
    // protects its own paint the same way; without this the tab being left
    // would hand its error to whichever conversation is on screen now — and
    // lose it, because the entry is taken out of the map as it is read.
    if (sessionKeyRef.current !== key) return
    if (speakOnReturn || clipOnReturn) {
      const restored = [...(loaded ?? [])].reverse().find(m => m.role === 'assistant')
      if (restored) void voiceReplyRef.current(speakOnReturn, clipOnReturn, restored.text, restored.audio ?? [], { live: false })
    }
    const storedError = tabErrorsRef.current.get(key)
    if (storedError) {
      tabErrorsRef.current.delete(key)
      // …unless the replay above already carries it. This line exists for a
      // transport whose failures live only in the browser (the gateway's:
      // a run that died in a background tab leaves nothing behind). A box that
      // keeps its own transcript records the failure there itself, and the
      // history read has just painted it — appending here would report one
      // failed turn twice, in two different wordings.
      // The gateway's own record of the failure comes back as a system row
      // tagged with its run (the history projection), Hermes' as an `error` row.
      const replayed = loaded?.[loaded.length - 1]
      const replayCarriesIt = replayed?.variant === 'error' || (replayed?.role === 'system' && !!replayed.failedRun)
      if (!replayCarriesIt) {
        setMessages(prev => [...prev, { role: 'system', text: storedError, timestamp: Date.now() }])
      }
    }
  }, [input, queuedSends, attachments, clearTranscript, endImageWait, loadHistory, wsRequest, markActiveSeen, pinned, placeOf, focusPlace, commitSplit, mobile, onTabGoneProp, resumeRun, previewOwner, adapter])
  useEffect(() => { switchSessionRef.current = switchSession }, [switchSession])
  // A tab handed back while it answers goes on being busy here, as one this chat
  // left mid-run is: Stop, and a composer that queues. Marked as it arrives, so
  // the run's end clears it. A harness whose restore attaches to the live turn
  // (`attachTurn`) finds it by itself, and a mark would keep it from doing so.
  const adoptRun = useCallback((key: string) => {
    // A message still to be sent goes out when the tab is opened: its dot says so.
    const away = composerHandoffs.get(key)
    if (away?.queuedSends.length) setUnreadKeys(prev => new Set(prev).add(key))
    if (adapter.attachLiveTurn || !away?.turn) return
    // The gateway took it there: a drop here is settled as for a run of this chat's own.
    if (away.runId) ackedRunsRef.current.add(away.runId)
    busyKeysRef.current.add(key)
    setBusyKeys(new Set(busyKeysRef.current))
  }, [adapter])
  const adoptedTabRef = useRef(openTab?.seq ?? 0)
  // The desktop handing a tab back from its own window: shown here, with the
  // composer the window had. Waits for an open, connected chat; a tab the strip
  // no longer has is a request with nothing to show.
  const openedTabRef = useRef(openTab?.seq ?? 0)
  useEffect(() => {
    if (pinned || !openTab || openTab.seq === openedTabRef.current) return
    if (openTab.seq !== adoptedTabRef.current) {
      adoptedTabRef.current = openTab.seq
      adoptRun(openTab.key)
    }
    if (!isOpen || status !== 'connected') return
    openedTabRef.current = openTab.seq
    if (tabsRef.current.some(tb => tb.key === openTab.key)) void switchSession(openTab.key)
    else dropHandoff(openTab.key)
  }, [openTab, isOpen, status, pinned, switchSession, adoptRun])

  // The approvals of the chats that are not on screen; the open one's come with
  // its own subscribe above.
  const otherKeys = useMemo(
    () => mainSessionKey ? [mainSessionKey, ...tabKeys].filter(key => key !== (activeTabKey ?? mainSessionKey)) : [],
    [mainSessionKey, tabKeys, activeTabKey],
  )
  useChatApprovals({
    connected: !pinned && status === 'connected' && caps.hasLiveConnection,
    sessionKeys: otherKeys,
    request: wsRequest,
    replayed: approvalsReplayed,
  })
  const scrollToRequest = useScrollToRequest()
  /** A row of the bell's list: its chat, at its card. */
  const openRequest = useCallback((request: Pick<OwnRequest, 'id' | 'kind' | 'chatKey'>) => {
    scrollToRequest(request, request.chatKey === sessionKeyRef.current ? undefined : switchSession(request.chatKey))
  }, [scrollToRequest, switchSession])
  // One chosen in the full-page chat, which shows the main conversation alone:
  // it left the request here and came to this page.
  const handedRequestRef = useRef<ReturnType<typeof takeChatHandoff>>(null)
  useEffect(() => {
    if (pinned) return
    handedRequestRef.current ??= takeChatHandoff()
    if (!handedRequestRef.current) return
    // After the page's own effects: its listener is what opens the chat.
    const timer = window.setTimeout(() => dispatchOpenChat(), 0)
    return () => window.clearTimeout(timer)
  }, [pinned])
  useEffect(() => {
    const handed = handedRequestRef.current
    if (!handed || !isOpen) return
    const here = handed.chatKey === mainSessionKey || tabKeys.includes(handed.chatKey)
    const connected = status === 'connected' && Boolean(mainSessionKey)
    if (here && !connected) return
    if (here) {
      handedRequestRef.current = null
      openRequest(handed)
      return
    }
    // Opened on another device: it is there once this chat has the box's list.
    // One closed meanwhile never is, and a person who carries on, before the
    // chat has connected too, is not moved.
    const drop = () => { handedRequestRef.current = null }
    const timer = connected ? window.setTimeout(drop, TAB_SYNC_TIMEOUT_MS) : undefined
    window.addEventListener('pointerdown', drop, true)
    window.addEventListener('keydown', drop, true)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pointerdown', drop, true)
      window.removeEventListener('keydown', drop, true)
    }
  }, [isOpen, status, mainSessionKey, tabKeys, openRequest])

  /**
   * The + : a new tab, bound to a fresh session under the same agent. Resolves
   * with its key once it is the one on screen (the long-chat card queues the
   * owner's waiting message into it), null when there is no session to open.
   */
  const newTab = useCallback(async (): Promise<string | null> => {
    const main = mainSessionKeyRef.current
    // A tab's own window holds its one session: new tabs are the main chat's.
    if (pinned || !main) return null
    const key = adapter.newSessionKey(main)
    markTabsDirty()
    setTabs(prev => {
      const nextSeq = nextTabSeq(prev)
      return [...prev, {
        key,
        label: t('chat.tabUntitled', { n: nextSeq }),
        createdAt: Date.now(),
        autoLabel: true,
        seq: nextSeq,
      }]
    })
    await switchSession(key, { fresh: true })
    return sessionKeyRef.current === key ? key : null
  }, [adapter, switchSession, t, markTabsDirty, pinned])
  useEffect(() => { newTabRef.current = newTab }, [newTab])

  /**
   * A chat with an installed agent role (TASK-3711): its tab is opened — or
   * the one already open with it is shown — named after the role, with the
   * role's first task waiting in the composer, unsent. On OpenClaw the key
   * names the role's agent (`agent:clawbox-role-<id>:clawbox-…`), which is
   * how the gateway routes it; a Hermes key cannot, so the tab carries the
   * agent and every turn sends it (hermes-adapter.ts).
   */
  const openRoleChat = useCallback(async (detail: OpenAgentRoleChatDetail): Promise<void> => {
    const main = mainSessionKeyRef.current
    // The main chat's, and the owner's alone: only the owner talks to a role.
    if (pinned || !main || chatKeyUser(main) !== null) return
    let agentId: string
    try { agentId = roleAgentId(detail.roleId) } catch { return }
    if (detail.agentId !== agentId) return
    // Asked for from the store, so it is installed — whatever the last read said.
    setInstalledRoles(prev => prev && !prev.some(r => r.agentId === agentId)
      ? [...prev, { id: detail.roleId, agentId, name: detail.name, firstTask: detail.firstTask, icon: 'smart_toy' }]
      : prev)
    const asked = loadRoles()
    // What an older read said is not what is asked for now: no other read binds the tab to it.
    roleInstallsRef.current = new Map([...roleInstallsRef.current].filter(([agent]) => agent !== agentId))
    const onGateway = adapter.id === 'openclaw'
    let key = [...tabsRef.current].reverse().find(tb => tabRoleAgentId(tb) === agentId)?.key ?? null
    // Asked for now: the tab is the chat of the install that read answers with.
    if (key) tabInstallsRef.current.delete(key)
    if (!key) {
      key = onGateway ? adapter.newSessionKey(`agent:${agentId}:main`) : adapter.newSessionKey(main)
      const record: ChatTab = { key, label: cleanTabLabel(detail.name) || agentId, createdAt: Date.now(), ...(onGateway ? {} : { agent: agentId }) }
      markTabsDirty()
      // On the ref at once: the Hermes context reads the tab's agent from it.
      tabsRef.current = [...tabsRef.current, record]
      setTabs(prev => [...prev, record])
    }
    const boundKey = key
    roleAsksRef.current.set(boundKey, asked)
    void asked.then(installs => {
      const install = installs?.get(agentId)
      // One that failed stays: whose chat the tab is stays unknown, whatever another read says, until it is asked for again.
      if (install === undefined || roleAsksRef.current.get(boundKey) !== asked) return
      roleAsksRef.current.delete(boundKey)
      tabInstallsRef.current.set(boundKey, install)
    })
    const firstTask = detail.firstTask
    if (sessionKeyRef.current === key) {
      setInput(prev => prev.trim() ? prev : firstTask)
    } else {
      // Words the owner already left in that tab stay; an empty composer gets the task:
      // the one that shows the chat, when the split or a window has it.
      const shown = [...composerHosts].find(h => h.session() === key)
      const stash = tabStashRef.current.get(key)
      if (shown) shown.draft(firstTask)
      else if (!stash?.input.trim()) {
        tabStashRef.current.set(key, { ...(stash ?? { queuedSends: [], attachments: [], runId: null, voiceTurnKey: null, askedTurnKey: null }), input: firstTask })
      }
      await switchSession(key)
    }
    if (sessionKeyRef.current !== key) return
    setTimeout(() => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      try { el.setSelectionRange(el.value.length, el.value.length) } catch { /* a textarea mid-remount */ }
    }, 50)
  }, [adapter, pinned, switchSession, markTabsDirty, loadRoles])
  // The store's "Chat with": taken now, opened once the chat is connected
  // (page.tsx has just opened it, and it may still be binding its session).
  const pendingRoleChatRef = useRef<OpenAgentRoleChatDetail | null>(null)
  const [roleChatAsked, setRoleChatAsked] = useState(0)
  useEffect(() => {
    if (pinned) return
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<OpenAgentRoleChatDetail>).detail
      if (!detail || typeof detail.roleId !== 'string' || typeof detail.agentId !== 'string') return
      pendingRoleChatRef.current = {
        agentId: detail.agentId,
        roleId: detail.roleId,
        name: typeof detail.name === 'string' ? detail.name : '',
        firstTask: typeof detail.firstTask === 'string' ? detail.firstTask : '',
      }
      setRoleChatAsked(n => n + 1)
    }
    window.addEventListener(OPEN_AGENT_ROLE_CHAT_EVENT, handler)
    return () => window.removeEventListener(OPEN_AGENT_ROLE_CHAT_EVENT, handler)
  }, [pinned])
  useEffect(() => {
    const pending = pendingRoleChatRef.current
    if (!pending || status !== 'connected' || !mainSessionKey) return
    pendingRoleChatRef.current = null
    void openRoleChat(pending)
  }, [roleChatAsked, status, mainSessionKey, openRoleChat])
  // A role's tab whose role has since been uninstalled says so and sends
  // nothing: its agent is gone from the box, and a turn would reach no one.
  const goneRole = useMemo(() => {
    if (activeTabKey === null || installedRoles === null) return null
    const tab = tabs.find(tb => tb.key === activeTabKey)
    const agent = tabRoleAgentId(tab ?? { key: activeTabKey })
    if (!agent || installedRoles.some(r => r.agentId === agent)) return null
    return { label: tab?.label || agent }
  }, [activeTabKey, tabs, installedRoles])
  const roleGoneRef = useRef(false)
  useEffect(() => { roleGoneRef.current = goneRole !== null }, [goneRole])
  // The menu beside the + : a chat with each installed role. Closed by a pick,
  // a press outside it, or Escape (which hands focus back to its button).
  const [roleMenuOpen, setRoleMenuOpen] = useState(false)
  // Its last role left while it was open: closed with it, or its Escape listener would stay.
  if (roleMenuOpen && !chatRoles?.length) setRoleMenuOpen(false)
  const roleMenuRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!roleMenuOpen) return
    void loadRoles()
    const onDown = (e: PointerEvent) => {
      if (roleMenuRef.current && e.target instanceof Node && roleMenuRef.current.contains(e.target)) return
      setRoleMenuOpen(false)
    }
    // At the document's capture phase, and stopped there: the chat's own
    // Escape (on window) must not close the whole chat with the menu. A key
    // pressed in another chat's window (a pinned tab, TASK-3648) is that
    // window's, and passes untouched.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const inChat = e.target instanceof Element ? e.target.closest('[data-testid="chat-popup"]') : null
      if (inChat !== null && inChat !== popupRef.current) return
      e.stopPropagation()
      setRoleMenuOpen(false)
      roleMenuRef.current?.querySelector<HTMLButtonElement>('[data-testid="chat-new-tab-roles"]')?.focus()
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [roleMenuOpen, loadRoles])

  /**
   * Close a tab: the popup forgets it and the transport deletes the session
   * behind it — a closed tab cannot be reopened from here, so a session kept
   * would only clutter it. Main can never be closed.
   */
  const closeTab = useCallback((key: string) => {
    const idx = tabs.findIndex(tb => tb.key === key)
    if (idx < 0) return
    // Is a run still on the session? One left behind earlier sits in the busy
    // set — but the busy set is only written on the way OUT of a tab, so the
    // common case, closing the tab you are watching while its reply streams,
    // lives in sendingRef alone. Decide BEFORE switching away, which resets
    // both.
    // A call's turns are in neither, and hanging up does not stop them. The
    // call placed in this tab ends here: it would go on talking to it, and
    // bring it back without the role it had.
    const called = hangUpInRef.current(key)
    const running = called || busyKeysRef.current.has(key) || (sessionKeyRef.current === key && sendingRef.current)
    // Likewise whose chat it is: read while the tab is still in the list.
    const role = roleTabIdentity(key)
    const remaining = tabs.filter(tb => tb.key !== key)
    // Closed on EVERY device, not just this one: the box keeps the key as
    // closed, so no other browser's cached copy can bring the tab back.
    if (!closedTabsRef.current.includes(key)) closedTabsRef.current = [...closedTabsRef.current, key]
    markTabsDirty()
    setTabs(remaining)
    // A window still showing this tab would be left on a deleted conversation.
    onTabGone?.(key)
    tabStashRef.current.delete(key)
    tabErrorsRef.current.delete(key)
    setUnreadKeys(prev => {
      if (!prev.has(key)) return prev
      const next = new Set(prev)
      next.delete(key)
      return next
    })
    // A composer picture still being fetched for THIS tab. `deleteSession`
    // cannot reach it — it aborts the adapter's own turn controller, and only
    // when `running`, which a drawing tab never sets — and the image route
    // appends the picture to the transcript when it lands, so a generation left
    // running would re-create the file this close is about to delete, with the
    // owner's conversation back on disk and the picture billed against a
    // conversation that no longer exists.
    drawingRef.current.get(key)?.abort()
    // Likewise a send of THIS tab still waiting for a starting gateway: it
    // must not reach the conversation this close is about to delete.
    startingWaitsRef.current.get(key)?.abort()
    dropHeldSends(key)
    const dispose = async () => {
      // switchSession marks the key busy on the way out when its run is
      // live; the tab is gone now, so the mark must go too.
      if (busyKeysRef.current.delete(key)) setBusyKeys(new Set(busyKeysRef.current))
      await adapter.deleteSession(key, { running, ...role })
      noteConversationModel(key)
    }
    if (sessionKeyRef.current === key) {
      // The neighbour on the left, else the one that slid into its place, else main.
      // Not one on screen in the split or a window: that would only be focused,
      // and the deleted conversation would stay up here.
      const free = (tb: ChatTab) => !placedElsewhere(tb.key)
      const next = (remaining.slice(0, idx).reverse().find(free) ?? remaining.slice(idx).find(free))?.key ?? mainSessionKeyRef.current
      void switchSession(next).then(dispose)
      // On its way out switchSession has just stashed this tab again, queued
      // turns and all; nothing would ever take that copy back out.
      tabStashRef.current.delete(key)
    } else {
      void dispose()
    }
    setDroppedStashes(n => n + 1)
  }, [tabs, switchSession, adapter, markTabsDirty, dropHeldSends, noteConversationModel, onTabGone, placedElsewhere, roleTabIdentity])

  // A new tab is named after the first thing the owner says in it, once —
  // and everywhere: the name goes to the box with the next sync, and a tab
  // opened here from another device's list is named by its own first message
  // the moment its history is on screen.
  useEffect(() => {
    const key = activeTabKey
    if (!key) return
    const tab = tabs.find(tb => tb.key === key)
    if (!tab?.autoLabel) return
    const first = messages.find(m => m.role === 'user' && m.text.trim())
    if (!first) return
    const label = tabLabelFromText(first.text)
    if (!label) return
    markTabsDirty()
    setTabs(prev => prev.map(tb => tb.key === key ? { ...tb, label, autoLabel: false } : tb))
  }, [messages, activeTabKey, tabs, markTabsDirty])

  // While a picture is being generated, go and look for it. The background run
  // that produces it does not deliver renderable media over this socket, so a
  // history read — which returns the stored reply, directive intact — is what
  // actually finds it. Normally the pushed append triggers this within ~400ms;
  // this timer only covers a gateway that never sent the event.
  useEffect(() => {
    if (!generatingImage || status !== 'connected') return
    const startedAt = Date.now()
    let inFlight = false
    const timer = window.setInterval(() => {
      // Never stack reads on a gateway that is busy generating the picture.
      if (inFlight) return
      if (Date.now() - startedAt > IMAGE_GEN_MAX_WAIT_MS) {
        // Give up rather than wait forever on a job that failed silently.
        endImageWait()
        return
      }
      inFlight = true
      void reconcileTranscript().finally(() => { inFlight = false })
    }, IMAGE_GEN_BACKSTOP_MS)
    return () => window.clearInterval(timer)
  }, [generatingImage, status, reconcileTranscript, endImageWait])

  // Stage one or more files for the agent and add them to the chat attachment
  // list. Shared by the file-input change handler and by the textarea paste
  // handler (Ctrl+V on a clipboard image).
  //
  // Deliberately NOT the Files API. The turn puts the returned absolute
  // path in the message, and OpenClaw only reads media from a fixed allowlist
  // of roots; $HOME/uploads, where `/setup-api/files?dir=uploads` writes, is
  // not one of them, so the agent got "Local media path is not under an
  // allowed directory" and told the user it could not see the picture
  // (TASK-417). /setup-api/chat/attachments writes under <stateDir>/media,
  // which is on that allowlist. Same { name, path } response shape.
  const uploadFiles = useCallback((files: File[]) => {
    if (files.length === 0) return
    const stampBase = Date.now()
    // A new attempt clears the previous complaint. Leaving a stale error above
    // a strip that now holds a good attachment reads as "this one failed too".
    setAttachmentError(null)
    // What this box can actually pass to the model. Refused BEFORE the upload,
    // not after: a document staged on a harness that has no way to show it to
    // the model would sit on the customer's disk and be named in a turn nobody
    // could read it from. The refusal names the real limit — pictures, not
    // documents — rather than failing silently.
    const { accepted, refused } = partitionAttachments(files, caps)
    if (refused.length > 0) {
      setAttachmentError({ reason: refusalReason(refused[0]), detail: null, file: refused[0].name || '' })
    }
    if (accepted.length === 0) return
    // Which composer these uploads belong to. Closing the chat bumps it, so a
    // request that resolves afterwards releases its thumbnail and drops
    // instead of pushing an attachment nobody can see back into a strip the
    // user has already dismissed.
    const generation = uploadGenerationRef.current
    const isCurrent = () => uploadGenerationRef.current === generation
    const session = sessionKeyRef.current
    const tasks = accepted.map(async (rawFile, idx) => {
      // Clipboard images come in as the generic "image.png"; stamp them so
      // a burst of pastes in the same millisecond doesn't collide on disk.
      // FormData's third arg sets the filename without copying the Blob.
      const isGeneric = !rawFile.name || rawFile.name === 'image.png' || rawFile.name === 'image.jpeg'
      const filename = isGeneric
        ? `paste-${stampBase}-${idx}.${rawFile.type.split('/')[1] || 'png'}`
        : rawFile.name
      const formData = new FormData()
      formData.append('file', rawFile, filename)
      // Minted before the request so the thumbnail is ready the moment the box
      // answers, and released on every path that does not hand it to the strip
      // — an object URL that is created and then dropped pins the whole Blob
      // for the life of the document.
      const previewUrl = createPreviewUrl(rawFile)
      const releasePreview = () => revokePreviews([{ previewUrl }])
      // Report a failure only while this composer is still the current one.
      // After a close there is nothing on screen to attach the complaint to.
      const fail = (status: number | undefined, payload: unknown) => {
        releasePreview()
        if (!isCurrent()) return
        setAttachmentError({ ...classifyStagingFailure(status, payload), file: filename })
      }
      const chip = beginUpload(filename, 'file')
      try {
        const res = await fetch('/setup-api/chat/attachments', { method: 'POST', body: formData })
        const json = await res.json().catch(() => ({} as { name?: string; path?: string; error?: string }))
        if (!res.ok) {
          fail(res.status, json)
          return
        }
        // Only a non-empty string is a path. The route is ours, but a 200
        // carrying `{ path: {} }` would otherwise reach the strip, render a
        // name that can throw, and send `[object Object]` as the file the
        // agent should open.
        const absPath = typeof json.path === 'string' ? json.path.trim() : ''
        const name = typeof json.name === 'string' && json.name.trim() ? json.name : filename
        if (!absPath) {
          // A 200 with no path is the box misbehaving, not the file: staging
          // "succeeded" and produced nothing for the agent to open. Reporting
          // it is the difference between a visible fault and a paste that
          // silently does nothing.
          fail(500, json)
          return
        }
        if (!isCurrent() && !handedOverRef.current) {
          // Landed after the chat closed: keep the staged copy on the box (a
          // later turn may still name it) but do not resurrect the strip, and
          // never leak the Blob this thumbnail pins.
          releasePreview()
          return
        }
        // To its own tab: the owner may be in another one by now, or this half or window gone.
        deliverAttachment(session, { name, path: absPath, type: rawFile.type, previewUrl })
      } catch (err) {
        console.error('[chat] upload failed:', err)
        // No status: the request never completed. classifyStagingFailure maps
        // that to the box's problem rather than the file's, and the thrown
        // error itself is never shown — it can carry the request URL.
        fail(undefined, null)
      } finally {
        chip.end()
      }
    })
    void Promise.all(tasks)
  }, [caps, beginUpload])

  // Files and whole folders dragged onto the chat. Loose files take the path
  // above; a folder is staged as a folder and comes back as one attachment.
  // Bound to the tab on screen at the drop, as a file's upload is.
  const addFolderAttachment = useCallback((folder: ChatAttachment) => {
    deliverAttachment(activeTabKey ?? mainSessionKey, folder)
  }, [activeTabKey, mainSessionKey])
  const drop = useChatFileDrop({
    enabled: (status === 'connected' || away) && (caps.canAttachImages || caps.canAttachDocuments),
    caps,
    stageFiles: uploadFiles,
    onFolderStaged: addFolderAttachment,
    onError: setAttachmentError,
    generationRef: uploadGenerationRef,
    tracker: uploadTracker,
  })

  const handleFileSelect = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (!files || files.length === 0) return
    uploadFiles(Array.from(files))
    e.target.value = ''
  }, [uploadFiles])

  const handlePaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    // The SAME gate the attach button carries, and it has to be here too: with
    // only the button hidden, Ctrl+V was still a way in — and a box that cannot
    // pass the picture to the model drew the screenshot into the user's own
    // bubble and then answered without ever having looked at it.
    //
    // Only the IMAGE is refused. Nothing is preventDefault-ed on this path, so
    // a paste that also carries text still pastes its text as usual.
    if (!caps.canAttachImages) return
    if (status !== 'connected' && !away) return
    const imageFiles = extractImageFilesFromClipboard(e)
    if (imageFiles.length === 0) return
    e.preventDefault()
    uploadFiles(imageFiles)
  }, [caps, status, away, uploadFiles])

  const removeAttachment = useCallback((idx: number) => {
    setAttachments(prev => {
      const gone = prev[idx]
      if (gone) revokePreviews([gone])
      return prev.filter((_, i) => i !== idx)
    })
  }, [])

  // Release every thumbnail when the surface goes away. Without this, closing
  // the chat with attachments staged keeps their Blobs alive until the tab is
  // closed — on an 8 GB box, with screenshots, that is the whole budget.
  //
  // Unmount is NOT enough. page.tsx keeps this component mounted for the life
  // of the session and only toggles `isOpen`, so the render returns null while
  // React holds on to `attachments` — the previews would outlive every close.
  // Closing therefore clears the strip the same way the microphone is
  // abandoned a few lines below: the composer starts empty next time either
  // way, since the staged files are named in the turn, not in this state.
  //
  // The ref mirrors the state so the unmount cleanup can read the final list:
  // an effect with `[]` deps closes over the first render's empty array.
  const attachmentsRef = useRef<ChatAttachment[]>([])
  useEffect(() => { attachmentsRef.current = attachments }, [attachments])
  useEffect(() => () => {
    // Same bump as the close path, for the same reason: an upload still in
    // flight is not in `attachmentsRef` yet, so revoking that list alone would
    // let the late completion keep its object URL — and hand it to a
    // `setAttachments` on a component that no longer exists.
    uploadGenerationRef.current += 1
    releaseOwnPreviews(attachmentsRef.current, previewOwner)
  }, [previewOwner])
  useEffect(() => {
    if (isOpen) return
    // Bump first: an upload still in flight must see a stale generation the
    // moment it resolves, not race the state reset below.
    uploadGenerationRef.current += 1
    setAttachments(prev => {
      if (prev.length === 0) return prev
      revokePreviews(prev)
      return []
    })
    setAttachmentError(null)
  }, [isOpen])

  // ── Voice input ───────────────────────────────────────────────────────
  //
  // Record in the composer, transcribe on the box, then send the usable text
  // through the same turn path as the Send button. This is intentionally the
  // Telegram-like record -> stop -> send flow Yanko requested; Cancel remains
  // available for anything the user does not want uploaded.
  const [voice, setVoice] = useState<VoiceStatus>(IDLE_STATUS)
  // Whether this ORIGIN can capture audio at all (TASK-470). Resolved after
  // mount because the server has no `window` to ask, and it starts at "ok" so
  // the first paint on a perfectly capable box never flashes a refusal.
  const [captureAvailability, setCaptureAvailability] = useState<CaptureAvailability>('ok')
  // The popup that answers "then where DOES the mic work?" on an insecure
  // origin: it offers a live route to this box's Remote Access tunnel
  // (TASK-470). Opened only from a mic click that classified as `insecure`.
  const [tunnelDialogOpen, setTunnelDialogOpen] = useState(false)
  // The calm line that says the same before anyone clicks (TASK-2058). Starts
  // dismissed so the first paint cannot flash it; the effect below reads the
  // owner's earlier "dismiss", which holds on this browser from then on — the
  // mic click still opens the popup for anyone who tries after that.
  const [secureNoticeDismissed, setSecureNoticeDismissed] = useState(true)
  useEffect(() => {
    setCaptureAvailability(readCaptureAvailability())
    let dismissed = false
    try { dismissed = window.localStorage.getItem(VOICE_SECURE_NOTICE_DISMISSED_KEY) === '1' } catch { /* private mode: show it */ }
    setSecureNoticeDismissed(dismissed)
  }, [])
  const dismissSecureNotice = useCallback(() => {
    setSecureNoticeDismissed(true)
    try { window.localStorage.setItem(VOICE_SECURE_NOTICE_DISMISSED_KEY, '1') } catch { /* this session only */ }
  }, [])
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])
  // Set when the user cancels, so the recorder's stop handler knows to throw
  // the audio away instead of transcribing it. `MediaRecorder.stop()` is the
  // only way to end a capture, so cancel and finish arrive at the same place
  // and something has to tell them apart.
  const cancelledRef = useRef(false)
  // What the composer says once a cancelled capture has stopped: nothing, as
  // a rule, or why a held key's recording was thrown away (`short`).
  const cancelledStatusRef = useRef<VoiceStatus>(IDLE_STATUS)
  // The last recording, kept so a failed transcription can be retried without
  // making the user say it all again.
  const lastAudioRef = useRef<{ blob: Blob; name: string; key: string } | null>(null)
  // The conversation this recording is for: the one it began in, unless the
  // owner presses Send in another.
  const spokenInRef = useRef('')
  // Bumped every time the microphone is released, which is every way out of a
  // capture including the panel closing and the component unmounting.
  //
  // `getUserMedia` resolves in a later task than the click that called it, and
  // the stream it hands back does not exist until it does — so nothing the
  // cleanup can reach is holding a microphone while the permission prompt is
  // still open. Close the panel in that window and the stream arrives after
  // there is any interface left to stop it: a live recorder with no indicator,
  // which is the one outcome this feature must never produce. The resolver
  // compares this counter against the value it captured and, if it moved,
  // stops the tracks it was just handed instead of recording with them.
  const captureGenerationRef = useRef(0)
  // The generation a start already belongs to. One generation starts one
  // capture: a second press landing before React has drawn the first finds it
  // taken, instead of opening a second microphone over it.
  const giveWayRef = useRef<() => void>(() => {})
  const startedGenerationRef = useRef<number | null>(null)
  // Why a recording ended without being sent, a dropped connection, no word
  // noticed in it or a restart: the stop handler keeps the audio for Retry.
  const interruptedRef = useRef<'connection' | 'empty' | 'transcribe' | null>(null)
  // The shelf's voice button was pressed (when), and the chat is not connected
  // yet: listening starts once it is, or not at all after LISTEN_PENDING_MS.
  const [listenPending, setListenPending] = useState<number | null>(null)
  // This recording ends itself after speech and a pause (createSpeechWatch):
  // it is not held, and the browser lets the chat hear how loud it is.
  const [sendsItself, setSendsItself] = useState(false)
  const sendVoiceTranscriptRef = useRef<(text: string) => void>(() => {})
  const transcribeAbortRef = useRef<AbortController | null>(null)
  // Hold to talk (src/lib/chat-hold-to-talk.ts): the mic button or the
  // HOLD_TO_TALK_KEY held down. The hold itself lives in a ref, because the
  // window's key and pointer listeners read it between renders.
  const holdRef = useRef<Hold>(null)
  // What the composer SAYS about the hold, set only once it has lasted
  // HOLD_MIN_MS: before that, letting go is a tap (button) or a brush (key),
  // and "release to send" would be a promise the release does not keep.
  const [heldToSend, setHeldToSend] = useState<HoldSource | null>(null)
  const holdArmTimerRef = useRef<number | null>(null)
  // The pointerup/pointercancel listeners of a button hold, on the window so a
  // finger that slides off the button still ends it.
  const releasePointerListenersRef = useRef<(() => void) | null>(null)
  // Whether the press a click ends in already did that click's work: a press
  // that opened the microphone is followed by a click the browser fires at
  // whatever the button has become by then — Stop.
  const pointerStartedRef = useRef(false)
  const voiceStateRef = useRef<VoiceState>('idle')

  // ── Spoken replies ────────────────────────────────────────────────────
  //
  // Replies get a voice (Settings → Voice, off by default). The OpenClaw
  // gateway cannot do this half for THIS surface: a recording is transcribed
  // on the box and sent as text, so its own `tts.auto: "inbound"` never sees a
  // voice message here and attaches nothing to any reply in this chat. So the
  // chat asks — /setup-api/tts/speak for the words, rendered through the same
  // player a harness-attached clip gets. A SPOKEN question's reply plays as
  // soon as the sound exists (the chat remembers which run it started); by
  // default a typed one gets the player and nothing more — the owner's
  // auto-play switch (below) plays it too. Where a clip is already on the
  // reply — Hermes, whose chat route attaches it inside the turn — nothing is
  // asked for at all.
  // OFF until the box says otherwise: spoken replies are off by default
  // (src/lib/voice-reply.ts), and a reply that lands before `/setup-api/tts`
  // has answered — or after it refused — must not be synthesised on a guess.
  const [voiceAutoReply, setVoiceAutoReply] = useState(false)
  const voiceAutoReplyRef = useRef(false)
  useEffect(() => { voiceAutoReplyRef.current = voiceAutoReply }, [voiceAutoReply])
  // Settings → Voice → "Auto-play every spoken reply": a TYPED question's
  // reply plays by itself too (see voiceReply). Off until the box says
  // otherwise, by the same rule as the switch above — and only a body that
  // states it moves it, so a box that predates the switch leaves it off. A
  // ref and not state: nothing renders it, and a landing reply reads it.
  const voiceAutoPlayAllRef = useRef(false)
  // Settings → Voice → "Short spoken answers": the voice says the reply's
  // answer — a sentence or three, src/lib/short-speech-text.ts — and starts as
  // soon as the stream has settled it, while the bubble keeps every word (see
  // speakFromStream). Off until the box says otherwise, by the same rule as the
  // two switches above, so a box that predates it reads the whole reply out.
  const voiceShortSpokenRef = useRef(false)
  // Whether the owner is at the chat right now: the popup open, not under
  // Recents, and its tab the one on screen. Auto-play asks twice — when a typed question's reply
  // lands, and again the moment its sound would start — because a turn
  // outlives both: this surface stays mounted behind the desktop with its
  // socket open after the popup closes, and a hidden tab keeps receiving. A
  // reply that lands without the owner keeps its clip on the bubble to press.
  const inFront = isOpen && !covered
  const chatInFrontRef = useRef(inFront)
  useEffect(() => { chatInFrontRef.current = inFront }, [inFront])
  const ownerAtTheChat = useCallback(() => chatInFrontRef.current && document.visibilityState === 'visible', [])
  // Whether the box has a voice to speak WITH, as it last said. `null` while
  // nothing is known — see speechEngineAvailable. A ref rather than state:
  // nothing renders it, and a reply arriving reads it from a callback.
  const voiceCanSpeakRef = useRef<boolean | null>(null)
  // The run started by a spoken question, until its reply has been spoken.
  const voiceTurnKeyRef = useRef<string | null>(null)
  // The run the OWNER started from this composer, until its reply has its
  // voice. The chat's own introduction (`FIRST_CONVERSATION_OPENER`) goes
  // straight to `dispatchTurn` and is deliberately never marked: nobody is
  // waiting to hear it, and a first boot is exactly when a cold Kokoro is at
  // its slowest.
  const askedTurnKeyRef = useRef<string | null>(null)
  // Spoken replies are asked for one after another: the box speaks one at a
  // time, and two replies landing seconds apart must both be heard.
  const speakChainRef = useRef<Promise<void>>(Promise.resolve())
  // SILENT clips queue separately, and the separation is the point. A clip for
  // a typed reply is, by default, nobody's wait — it can take a cold Kokoro's
  // 20-40 s without anyone noticing — while a spoken question's answer is a
  // person holding still listening for it. One queue for both put three
  // unheard syntheses in front of the one the owner was waiting for. (With
  // auto-play on, a typed reply IS somebody's wait, and takes the queue above.)
  const clipChainRef = useRef<Promise<void>>(Promise.resolve())
  // Whether the box is making the sound right now, and for how long. A cold
  // Kokoro is 13-19 s on an Orin and the reply is already on screen by then,
  // so with nothing said the chat looked finished and simply spoke half a
  // minute later; the seconds are what tells a wait from a hang.
  // Held as the moment THIS reply's sound was asked for (null while nothing is
  // being made); the seconds themselves tick inside SpeakingReplyLabel, not
  // here: a once-a-second state in this component re-rendered the whole popup.
  // A start rather than a flag, so a reply whose wait begins in the same tick
  // the previous one's ended still counts from 0 — what resetting the counter
  // here did.
  const [speakingSince, setSpeakingSince] = useState<number | null>(null)
  // A reply that was going to be spoken aloud and could not be: the words it
  // was for, and whether the voice simply did not answer (the cloud hung, the
  // box's own deadline, the network) rather than refused. Without it the
  // "Speaking…" line just vanished and the owner, listening, heard nothing
  // and was told nothing. Shown only while that reply is still the newest in
  // the conversation (see speakFailureShown), and dropped the moment the next
  // reply starts speaking.
  // The bubble is named by its text AND its timestamp — or, when it was not
  // painted yet as the failure landed, by where the transcript ended then —
  // so a LATER reply with the same words ("Done." twice) never inherits the
  // line (see speakFailureIsNewest).
  const [speakFailure, setSpeakFailure] = useState<(SpeakFailureBubble & { noAnswer: boolean }) | null>(null)
  // Under the reply it failed for, and only while that reply is the newest
  // word in the conversation: the owner's next message, another reply, or a
  // cleared or switched conversation takes the line away without anything
  // having to remember to. The chat's own notices ('system') do not count.
  const speakFailureShown = useMemo(
    () => (speakFailure ? speakFailureIsNewest(messages, speakFailure) : false),
    [speakFailure, messages],
  )
  // The two things a player cannot say for itself, by the object URL they
  // belong to: which replies the CLOUD voice spoke (the owner picked the box's
  // own voice and is owed the fact when it could not answer), and which ones
  // the browser refused to start on its own — iOS Safari wants the gesture and
  // the sound in the same tick, which an await for the audio cannot give it.
  const [cloudSpoken, setCloudSpoken] = useState<string[]>([])
  const [autoplayBlocked, setAutoplayBlocked] = useState<string[]>([])
  useEffect(() => () => releaseSpokenReplies(), [releaseSpokenReplies])
  useEffect(() => {
    if (!isOpen) return
    let active = true
    // A settings event that lands while the read below is in flight is NEWER
    // than the read's answer: Settings -> Voice announces a change only after
    // the box has taken it. Applied in arrival order, a read that started
    // first could put back a switch the owner had just turned off — and the
    // chat would then auto-play replies against the saved choice. The event
    // carries every fact the read would set, so the read simply loses.
    let settingsMovedSinceRead = false
    // The switch, read when the panel opens — and ONLY the switch. This also
    // read a top-level `supportedOnEdition`, which the route has never sent
    // (it nests that fact under `channels`), so the test was inert; worse, it
    // named the wrong fact: channels are the gateway's half, while a spoken
    // reply HERE is made by /setup-api/tts/speak, which a Hermes box answers
    // through its own harness. `autoReply` alone decides.
    fetch('/setup-api/tts', { cache: 'no-store' })
      .then(res => (res.ok ? res.json() : null))
      .then((data: { autoReply?: unknown; autoPlayAll?: unknown; shortSpoken?: unknown; engines?: unknown } | null) => {
        if (!active || settingsMovedSinceRead) return
        // Only a body that actually STATES the switch moves it. A refusal or a
        // server error answers an error object, and `data?.autoReply !== false`
        // read that as ON — so `speakReply` went on to synthesise for a state
        // nothing confirmed. "Keep the last reading" has to mean the last real
        // one, and before there is one the switch is off, as on the box.
        if (typeof data?.autoReply === 'boolean') setVoiceAutoReply(data.autoReply)
        // The auto-play switch by the same rule: a server that predates it
        // says nothing, and nothing said is off.
        if (typeof data?.autoPlayAll === 'boolean') voiceAutoPlayAllRef.current = data.autoPlayAll
        // Short spoken answers, likewise.
        if (typeof data?.shortSpoken === 'boolean') voiceShortSpokenRef.current = data.shortSpoken
        // Only a body that LISTS engines moves this, exactly as the event path
        // below does. A refusal or an error object has no `engines` key, and
        // reading that as "nothing known" would put a box that had already
        // reported no engine back to being asked on every reply.
        if (data && 'engines' in data) voiceCanSpeakRef.current = speechEngineAvailable(data.engines)
      })
      .catch(() => { /* keep the last reading */ })
    // Both facts follow the event, not just the switch: Settings -> Voice can
    // INSTALL the box's voice or take it away while the chat is docked beside
    // it, and reading only `autoReply` left a box that had just gained a voice
    // silent until the page was reloaded — and, worse, left one that had lost
    // it asked for a clip on every single reply.
    const onChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ autoReply?: unknown; autoPlayAll?: unknown; shortSpoken?: unknown; engines?: unknown }>).detail
      settingsMovedSinceRead = true
      if (typeof detail?.autoReply === 'boolean') setVoiceAutoReply(detail.autoReply)
      if (typeof detail?.autoPlayAll === 'boolean') voiceAutoPlayAllRef.current = detail.autoPlayAll
      // Optional on the event (src/lib/ui-events.ts): a writer that does not
      // name it leaves the chat's reading alone.
      if (typeof detail?.shortSpoken === 'boolean') voiceShortSpokenRef.current = detail.shortSpoken
      if (detail && 'engines' in detail) voiceCanSpeakRef.current = speechEngineAvailable(detail.engines)
    }
    window.addEventListener(VOICE_SETTINGS_CHANGED_EVENT, onChanged)
    return () => { active = false; window.removeEventListener(VOICE_SETTINGS_CHANGED_EVENT, onChanged) }
  }, [isOpen])
  /**
   * Play a reply, and settle once it has been heard — `ended`, an `error`,
   * a refusal to start, or a release — so the next spoken reply waits for
   * this one instead of talking over it. Bounded, so a player that never
   * reports either cannot hold the queue forever.
   */
  const playReply = useCallback((src: string): Promise<void> => new Promise<void>((resolve) => {
    let settled = false
    const done = () => { if (!settled) { settled = true; resolve() } }
    try {
      replyPlayerRef.current?.pause()
      const player = new Audio(src)
      replyPlayerRef.current = player
      // The document's one speaker (lib/spoken-reply-playback.ts): claimed as
      // this starts, so a bubble someone pressed falls silent rather than
      // talking under it, and so the bubble this reply lands in can draw
      // Stop for it. Named by the bubble's own `src`, not `player.src`, which
      // the browser has already resolved to an absolute URL.
      const letGo = () => { releaseSpokenReply(player); done() }
      player.addEventListener('ended', letGo, { once: true })
      player.addEventListener('error', letGo, { once: true })
      // Paused from outside (the owner's Stop, a release, a newer reply, a
      // bubble pressed): heard enough.
      player.addEventListener('pause', letGo, { once: true })
      claimSpokenReply(player, src, { automatic: true, detached: true })
      const started = player.play()
      // A browser that wants the gesture and the sound in the same tick
      // refuses; the bubble's own player is there for exactly that case — and
      // it is now SAID so, because the refusal used to be swallowed whole and
      // the box simply appeared to answer a spoken question in silence (iOS
      // Safari, every time). The reply is on screen either way; the line under
      // the player is what tells the owner there is something to press.
      if (started && typeof started.catch === 'function') {
        started.catch(() => {
          setAutoplayBlocked(prev => (prev.includes(src) ? prev : [...prev, src]))
          letGo()
        })
      }
      window.setTimeout(done, PLAYBACK_MAX_MS)
    } catch { done() /* no Audio here (jsdom) — the bubble's player remains */ }
  }), [])
  /**
   * Give a reply its voice: the audio the harness attached, or the box's own
   * synthesis of the words, in the chat's one queue (see playReply).
   *
   * `play` is what separates the two reasons this runs. A SPOKEN question is
   * owed an answer out loud, so its reply plays as soon as the sound exists.
   * By default a typed one is owed a clip to press and nothing more — the
   * bubble's own player renders it — so the sound is made, attached and left
   * alone: a box that started talking at a customer who typed, unasked, would
   * be a worse bug than the silence this fixes. Nothing is claimed on screen
   * in that case either, because "Speaking the reply…" would be describing
   * something that is not going to happen. That is the default and not a
   * rule: an owner who switched auto-play on HAS asked, and voiceReply then
   * calls this with `play` for a typed question's reply too — and with
   * `onlyWithOwner`, so the sound still starts only if the owner is at the
   * chat when it does (see ownerAtTheChat); otherwise the clip stays on its
   * bubble, as it would have by default.
   *
   * What it says is the reply's words — all of them, or with Settings → Voice
   * → "Short spoken answers" on, its answer alone (shortSpeechTextFor). The
   * bubble is never touched: it keeps every word either way.
   *
   * `text` is the reply as its bubble shows it, which is how the clip finds
   * that bubble — or, for a reply still STREAMING (speakFromStream), a promise
   * of it that settles when the reply lands (null: it never did). Then
   * `words` says what to speak, nothing waits for the bubble, and the clip
   * and any failure line go onto it once it is there.
   */
  const speakReply = useCallback(async (
    text: string | Promise<string | null>,
    audio: string[],
    { play = true, onlyWithOwner = false, words: given }: { play?: boolean; onlyWithOwner?: boolean; words?: string } = {},
  ) => {
    if (!voiceAutoReplyRef.current) return
    const known = typeof text === 'string' ? text : null
    const words = audio.length > 0
      ? ''
      : given ?? (known === null ? '' : voiceShortSpokenRef.current ? shortSpeechTextFor(known) : speechTextFor(known))
    if (audio.length === 0 && !words) return
    // One at a time, in order, PLAYBACK INCLUDED — chained on the previous
    // reply, whatever became of it, so a second answer never talks over the
    // first. The box queues syntheses too; a 429 here means that queue is
    // full, which a short wait usually clears.
    const generation = speechGenerationRef.current
    // Read at the moment the reply QUEUES: if the owner stops a reply, sends a
    // new prompt or presses another bubble while this one waits its turn, it
    // is still made and put on its bubble, but it does not start talking.
    const interruptions = spokenReplyInterruptions()
    // `onlyWithOwner` is a TYPED reply's: on a trial box only auto-play lets one
    // speak at all (chatOwesAClip), so switching it off takes that back too.
    const aloud = () => play && spokenReplyInterruptions() === interruptions
      && (!onlyWithOwner || (ownerAtTheChat() && (!trialRef.current || voiceAutoPlayAllRef.current)))
    // A trial box makes no typed-reply clip that will not play (chatOwesAClip),
    // nor one whose spoken replies were switched off while it waited or was made.
    const trialTypedSilent = () => onlyWithOwner && trialRef.current && (!voiceAutoReplyRef.current || !aloud())
    const chainRef = play ? speakChainRef : clipChainRef
    const previous = chainRef.current
    let release: () => void = () => {}
    chainRef.current = new Promise<void>((resolve) => { release = resolve })
    try {
      await previous
      if (speechGenerationRef.current !== generation) return
      if (trialTypedSilent()) return
      if (audio.length > 0) { if (aloud()) await playReply(audio[0]); return }
      // Something may have spoken this reply while the clip waited its turn —
      // the history reconcile, or a gateway that pushed its TTS supplement
      // inside the final and had it merged. Then there is nothing to make.
      //
      // This is a RACE GUARD, not a promise. The OpenClaw gateway's own clip
      // normally arrives as a SECOND message (see the supplement merge above)
      // and is made by the same engine, so on a box whose owner hand-edited
      // `tts.auto: "always"` it can land seconds AFTER this synthesis started;
      // the bubble then keeps whichever clip arrived first and the other is
      // released unattached. One redundant synthesis on a hand-edited mode is
      // the accepted cost of not delaying every clip on every box.
      //
      // Asked of the bubbles that EXIST: a transcript this reply has not been
      // painted into yet says nothing either way, and reading that as "already
      // spoken" would skip every clip on a fast box.
      const waiting = messagesRef.current.filter(m => m.role === 'assistant' && m.text === known)
      if (!play && waiting.length > 0 && waiting.every(m => (m.audio?.length ?? 0) > 0)) return
      let res: Response | null = null
      let blob: Blob | null = null
      // From here until the bytes are in hand the box is working on the sound,
      // and the wait is on screen. Set after the queue has let this reply
      // through, so "Speaking…" never counts the seconds an EARLIER reply was
      // taking; cleared in the same breath as the response, so the line goes
      // the moment the player takes over.
      if (aloud()) {
        setSpeakFailure(null)
        setSpeakingSince(Date.now())
      }
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          res = await fetch('/setup-api/tts/speak', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // The compressed formats this browser can play, best first: the
            // box answers Opus where it may, MP3 otherwise, and WAV only when
            // it has no ffmpeg (src/lib/voice-reply-format.ts).
            body: JSON.stringify({ text: words, formats: playableReplyFormats() }),
            // A deadline, so a stalled synthesis cannot hold the chain of
            // spoken replies forever: the box's own budget is a cold Kokoro
            // (up to 40 s) behind up to three queued replies.
            signal: AbortSignal.timeout(SPEAK_REPLY_TIMEOUT_MS),
          })
          if (res.status !== 429) break
          await new Promise((resolve) => setTimeout(resolve, 3000 * (attempt + 1)))
          if (trialTypedSilent()) return
        }
        // The bytes too, inside the same wait: a connection that breaks
        // halfway through the audio is as much "no answer" as one that never
        // started, and ends in the same line rather than in silence.
        if (res?.ok) blob = await res.blob()
      } catch {
        // The chat's own deadline or the network: no answer at all.
        res = null
      } finally {
        setSpeakingSince(null)
      }
      if (!res || !res.ok || !blob) {
        // SAID, where it used to be swallowed: a reply the owner was waiting
        // to hear ends in a line under it rather than in silence. Not for a
        // clip nobody was waiting on, not for one the owner has moved on from
        // (aloud() reads both), and not once the owner has switched spoken
        // replies off meanwhile — the box's `switched_off`, or the switch
        // here turned off while the box was still trying: neither is a
        // failure worth a word.
        if (speechGenerationRef.current === generation && voiceAutoReplyRef.current && aloud()) {
          const code = res ? await replyRefusalCode(res) : null
          if (code !== 'switched_off' && voiceAutoReplyRef.current) {
            const noAnswer = !res || res.status === 429 || SPEAK_NO_ANSWER_CODES.has(code ?? '')
            // The reply's bubble, by its timestamp. One not painted yet as
            // this lands is named by where the transcript ends now instead:
            // its bubble is the first with these words from there on, so a
            // later reply that says the same thing never inherits the line.
            const report = (bubbleText: string | null) => {
              if (bubbleText === null || speechGenerationRef.current !== generation) return
              const transcript = messagesRef.current
              const bubble = [...transcript].reverse().find(m => m.role === 'assistant' && m.text === bubbleText)
              setSpeakFailure({
                text: bubbleText,
                timestamp: bubble?.timestamp ?? null,
                after: transcript.length,
                noAnswer,
              })
            }
            // A reply still streaming has no bubble to put the line under
            // yet: it goes there when the reply lands, without holding the
            // queue of spoken replies until then.
            if (known !== null) report(known)
            else void Promise.resolve(text).then(report)
          }
        }
        return
      }
      // WHICH voice spoke. The chain falls through to the cloud whenever the
      // box's own engine cannot answer (no headroom, no engine, a wedged
      // server), and an owner who chose "This box" has no other way to learn
      // that the words went off the box for this reply — the sound is the same
      // either way. Absent on an older server: then nothing is claimed.
      const engine = res.headers.get('X-ClawBox-Voice-Engine')
      // The transcript this reply belonged to may have gone while the box
      // was speaking: then nothing is created, stored or played.
      if (speechGenerationRef.current !== generation) return
      // Nor once the sound is here: the owner left, switched auto-play off or
      // moved on while it was made, so the clip is dropped, not put on a bubble.
      if (trialTypedSilent()) return
      const url = URL.createObjectURL(blob)
      spokenUrlsRef.current.push(url)
      if (engine === 'cloud') setCloudSpoken(prev => (prev.includes(url) ? prev : [...prev, url]))
      // A bounded ring: the oldest clips are released once a dozen are held,
      // even before the transcript is cleared.
      //
      // The bubble loses its player WITH the URL, and it has to. The rule used
      // to be "never release one a bubble still references", which held while
      // only a spoken question's reply had a clip — every one of them did get
      // released, because the transcript was cleared long before a dozen piled
      // up. Now that every reply the owner asks for has one, every URL is
      // referenced, the search found nothing to free and the ring stopped
      // bounding anything: a long conversation held fifty WAVs in a browser
      // served off the box. Releasing the bytes while leaving a player over
      // them would be worse than either — a control that does nothing.
      //
      // Never the clip that is PLAYING, whatever the count.
      const playing = replyPlayerRef.current?.src
      while (spokenUrlsRef.current.length > SPOKEN_REPLIES_KEPT) {
        const idx = spokenUrlsRef.current.findIndex(candidate => candidate !== playing)
        if (idx < 0) break
        const [stale] = spokenUrlsRef.current.splice(idx, 1)
        setMessages(prev => prev.map(m => (
          m.audio?.includes(stale) ? { ...m, audio: m.audio.filter(src => src !== stale) } : m
        )))
        try { URL.revokeObjectURL(stale) } catch { /* jsdom */ }
      }
      // Onto the bubble it answers — the newest assistant bubble with this
      // text and no audio yet — so it can be played again from the transcript.
      const attach = (bubbleText: string | null) => {
        // A streaming reply's clip is attached when the reply lands, which
        // can be after the conversation went or the ring let the clip go.
        if (bubbleText === null || speechGenerationRef.current !== generation || !spokenUrlsRef.current.includes(url)) return
        setMessages(prev => {
          for (let i = prev.length - 1; i >= 0; i--) {
            const m = prev[i]
            if (m.role === 'assistant' && m.text === bubbleText && !(m.audio?.length)) {
              const next = [...prev]
              next[i] = { ...m, audio: [url] }
              return next
            }
          }
          // Nobody took it: another clip won the race for that bubble (the
          // gateway's late supplement), or the bubble has gone. It stays in
          // the ring, which now releases by age rather than by reference and
          // so reclaims it — deciding here instead would mean trusting an
          // updater's result synchronously, which React does not promise.
          return prev
        })
      }
      // A reply still streaming plays NOW — the point of starting early —
      // and its clip joins the bubble once the reply has landed.
      if (known !== null) attach(known)
      else void Promise.resolve(text).then(attach)
      if (aloud()) await playReply(url)
    } catch { /* the reply is on screen; the voice was a bonus */ }
    finally { release() }
  }, [playReply, ownerAtTheChat])
  /**
   * Whether the CHAT owes this reply a clip nobody else will make.
   *
   * True only where this reply closes a run the owner ASKED (`asked`, resolved
   * and spent by the caller from its own mark), where the box says the chat is
   * the one that asks (`spokenReplyTrigger: 'chat'` — OpenClaw, whose gateway
   * speaks a reply only after an inbound VOICE message and so never speaks one
   * here), where nothing has already attached a clip (a Hermes reply, a box
   * whose owner hand-edited `tts.auto: "always"`), and where the box has not
   * said it has no voice at all. The switch itself is `speakReply`'s own first
   * line, so it is checked in exactly one place for both callers.
   *
   * Not on a trial ClawBox (TASK-3380) by default: there the reply follows the
   * input — a typed question gets text alone, a spoken one is still spoken
   * back (that is `aloud`, which never asks this), and its Hermes chat route
   * attaches no clip either. The owner's "Auto-play every spoken reply" wins
   * over that rule: with it on, a typed question's reply is owed its clip and
   * played as on any box (its short answer with "Short spoken answers" on) —
   * only one that plays: `voiceReply` makes no clip to press on a trial box.
   */
  const chatOwesAClip = useCallback((asked: boolean, audio: string[]) => (
    asked
    && spokenReplyTriggerRef.current === 'chat'
    && audio.length === 0
    && voiceCanSpeakRef.current !== false
    && (!trialRef.current || voiceAutoPlayAllRef.current)
  ), [])
  /**
   * Give a reply that has landed whatever voice it is owed.
   *
   * `aloud` says this one closes a run a SPOKEN question started. Everything
   * else is a TYPED question's reply: on Hermes it already arrives with its
   * clip attached by the chat route, while on OpenClaw nothing in the turn's
   * path makes one — which is why the owner's switch appeared to do nothing on
   * that edition. So it is made here, and by default put on the bubble to
   * press rather than played.
   *
   * By default, not by rule: with Settings → Voice → "Auto-play every spoken
   * reply" on (`voiceAutoPlayAllRef`), a typed question's reply takes the
   * spoken one's path instead — the clip that came with it, or the one the
   * chat owes it, played the moment it exists, through the same queue and
   * with the same "press play" line when the browser refuses. Two limits keep
   * that from becoming a box that talks on its own:
   *  - only a reply that would have had a clip anyway. The switch decides
   *    whether a clip PLAYS, never whether one is made, so it costs no
   *    synthesis, and a line the UI composed (`asked` unset) stays as it was.
   *  - only one landing `live` in the conversation the owner is in. `asked`
   *    is THIS tab's one-shot mark, spent by the caller, so a re-delivered
   *    final, a reconnect, a history reload or another device showing the
   *    same conversation never finds it; and a reply that finished in a
   *    conversation the owner had left (`live: false`, the tab-return path)
   *    keeps its player and waits to be pressed.
   *  - only while the owner is AT the chat — the popup open, its tab on
   *    screen — when the reply lands and again when its sound would start
   *    (`onlyWithOwner`). A turn the owner walked away from finishes into a
   *    clip to press, never a voice in an empty room.
   *
   * With "Short spoken answers" on, a clip that came WITH the reply — Hermes'
   * chat route, a gateway that spoke for itself, one stored in the history —
   * is the whole reply read out. It is played only when the whole reply is
   * already short; otherwise the chat says the answer itself and that clip
   * stays on its bubble, to press. One short synthesis, and only for a reply
   * that is being played: a clip nobody plays is left exactly as it came, and
   * so is one on a box that has said it has no voice to make another with.
   */
  const voiceReply = useCallback(async (
    aloud: boolean,
    asked: boolean,
    text: string,
    audio: string[],
    { live = true }: { live?: boolean } = {},
  ) => {
    // A clip a harness attached reads out the WHOLE reply: with short answers
    // on it stands in only when the short answer is that whole reply — not
    // merely under the character cap, since a short reply can still run past
    // the sentence limit.
    const played = voiceShortSpokenRef.current
      && audio.length > 0
      && voiceCanSpeakRef.current !== false
      && !sameSpokenWords(shortSpeechTextFor(text), speechTextFor(text))
      ? []
      : audio
    if (aloud) { await speakReply(text, played); return }
    if (typedReplyAutoPlays({
      asked,
      live,
      present: ownerAtTheChat(),
      autoPlayAll: voiceAutoPlayAllRef.current,
      hasClip: audio.length > 0,
      owedAClip: chatOwesAClip(asked, audio),
    })) {
      await speakReply(text, played, { onlyWithOwner: true })
      return
    }
    if (!chatOwesAClip(asked, audio)) return
    // A trial box makes no clip that is not going to play: a typed reply the
    // owner was not there to hear stays text, as the trial's rule says.
    if (trialRef.current) return
    await speakReply(text, [], { play: false })
  }, [speakReply, chatOwesAClip, ownerAtTheChat])
  /**
   * The run whose reply the STREAM has already given its voice (see
   * speakFromStream), and `landed`, which hands that clip the reply's bubble
   * text once the run is over (null: no bubble holds the reply).
   */
  const streamedSpeechRef = useRef<{
    runKey: string
    /** The words the stream said, to compare with the final's own short answer. */
    words: string
    /** The stream spoke a typed reply: a respoken final plays only with the owner at the chat, as it did. */
    onlyWithOwner: boolean
    landed: (bubbleText: string | null) => void
  } | null>(null)
  /** The run `runKey` is over without a final reply: its streamed voice keeps `kept`'s bubble, or none. */
  const endStreamedSpeech = useCallback((runKey: string | null, kept: string | null) => {
    const streamed = streamedSpeechRef.current
    if (!runKey || streamed?.runKey !== runKey) return
    streamedSpeechRef.current = null
    streamed.landed(kept)
  }, [])
  const endStreamedSpeechRef = useRef(endStreamedSpeech)
  useEffect(() => { endStreamedSpeechRef.current = endStreamedSpeech }, [endStreamedSpeech])
  const maybeSpeakReply = useCallback(async (runKey: string | null, text: string, audio: string[]) => {
    // Short spoken answers: the stream already said this reply's answer, and
    // spent the marks when it did. The final only hands that clip its bubble;
    // the clip a harness attached (Hermes) keeps the bubble and waits to be
    // pressed. Never spoken again, even where the finished text is not
    // byte for byte what streamed: Hermes streams a turn's messages run
    // together and stores them a blank line apart, so the same answer would
    // be said twice.
    //
    // A final whose own short answer is DIFFERENT words (OpenClaw may replace
    // what a delta said) must not keep a clip of the obsolete answer: that
    // clip is stopped and let go, and the final's answer is said instead.
    // Compared without whitespace, so Hermes' blank lines are the same words.
    const streamed = streamedSpeechRef.current
    if (runKey && streamed?.runKey === runKey) {
      streamedSpeechRef.current = null
      if (sameSpokenWords(shortSpeechTextFor(text), streamed.words)) {
        streamed.landed(text)
        return
      }
      streamed.landed(null)
      stopSpokenReply()
      await speakReply(text, [], { onlyWithOwner: streamed.onlyWithOwner })
      return
    }
    // Both marks are read and SPENT here, so a final the gateway re-delivers
    // cannot buy a second synthesis of the same words.
    const aloud = Boolean(runKey) && voiceTurnKeyRef.current === runKey
    if (aloud) voiceTurnKeyRef.current = null
    const asked = Boolean(runKey) && askedTurnKeyRef.current === runKey
    if (asked) askedTurnKeyRef.current = null
    await voiceReply(aloud, asked, text, audio)
  }, [voiceReply, speakReply])
  /**
   * Short spoken answers, as fast as the reply allows: called with the whole
   * reply so far on every streamed delta of the live run `runKey`, and the
   * first time short-speech-text says the answer is settled, it is spoken —
   * before the reply has finished streaming, often long before.
   *
   * Only a reply that is going to be PLAYED starts early, decided exactly as
   * voiceReply decides it when the reply lands: a spoken question's answer,
   * or a typed one with auto-play on, the owner at the chat and a clip it
   * would have had anyway (the chat's own, or — Hermes — the one its chat
   * route attaches, which the short answer stands in for). A clip to press
   * is nobody's wait, and is made from the final as before. The run's marks
   * are SPENT here, as the final would have spent them, so the final, a
   * re-delivery, an ack-only refetch or a return to the tab says nothing
   * again. A settled answer is the one shortSpeechTextFor picks from any
   * reply that goes on from this text (src/lib/short-speech-text.ts), so a
   * reply spoken here sounds as one that only settled at its final does.
   */
  const speakFromStream = useCallback((runKey: string | null, textSoFar: string) => {
    if (!runKey || !voiceShortSpokenRef.current || !voiceAutoReplyRef.current) return
    if (streamedSpeechRef.current?.runKey === runKey) return
    // A box that has said it has no voice is not raced: its final does
    // exactly what it always did.
    if (voiceCanSpeakRef.current === false) return
    const aloud = voiceTurnKeyRef.current === runKey
    const asked = askedTurnKeyRef.current === runKey
    if (!aloud && !typedReplyAutoPlays({
      asked,
      live: true,
      present: ownerAtTheChat(),
      autoPlayAll: voiceAutoPlayAllRef.current,
      // A trial box's Hermes route attaches none (see chatOwesAClip).
      hasClip: spokenReplyTriggerRef.current === 'box' && !trialRef.current,
      owedAClip: chatOwesAClip(asked, []),
    })) return
    // A reply whose answer has not settled this far in is a wall of code or
    // a table; its final says what there is to say, and the stream stops
    // re-reading an ever longer text on every delta.
    if (textSoFar.length > STREAM_SPEECH_SCAN_CHARS) return
    const words = shortSpeechTextFromStream(textSoFar)
    if (words === null) return
    if (aloud) voiceTurnKeyRef.current = null
    if (asked) askedTurnKeyRef.current = null
    // An earlier run's that never ended here (its tab was left) lets go.
    streamedSpeechRef.current?.landed(null)
    let landed: (bubbleText: string | null) => void = () => {}
    const bubble = new Promise<string | null>((resolve) => { landed = resolve })
    streamedSpeechRef.current = { runKey, words, onlyWithOwner: !aloud, landed }
    void speakReply(bubble, [], { words, onlyWithOwner: !aloud })
  }, [speakReply, chatOwesAClip, ownerAtTheChat])
  const speakFromStreamRef = useRef(speakFromStream)
  useEffect(() => { speakFromStreamRef.current = speakFromStream }, [speakFromStream])
  useEffect(() => { voiceReplyRef.current = voiceReply }, [voiceReply])
  const maybeSpeakReplyRef = useRef(maybeSpeakReply)
  useEffect(() => { maybeSpeakReplyRef.current = maybeSpeakReply }, [maybeSpeakReply])

  /**
   * Release the microphone.
   *
   * Every path out of recording goes through here — finish, cancel, error,
   * unmount. A live capture with no visible indicator is the one thing this
   * feature must never leave behind, so this is deliberately idempotent and
   * called more often than strictly necessary.
   */
  const releaseMicrophone = useCallback(() => {
    captureGenerationRef.current += 1
    const stream = streamRef.current
    streamRef.current = null
    recorderRef.current = null
    if (stream) for (const track of stream.getTracks()) track.stop()
    if (endOpenRecording === giveWayRef.current) endOpenRecording = null
  }, [])

  const abandonRecording = useCallback(() => {
    cancelledRef.current = true
    const recorder = recorderRef.current
    if (recorder) {
      // Track shutdown can queue the normal dataavailable/stop sequence. With
      // these handlers still attached an unmounted panel uploads audio the user
      // can no longer see or cancel.
      recorder.ondataavailable = null
      recorder.onstop = null
      recorder.onerror = null
      if (recorder.state !== 'inactive') {
        try { recorder.stop() } catch { /* already stopping */ }
      }
    }
    chunksRef.current = []
    lastAudioRef.current = null
    transcribeAbortRef.current?.abort()
    transcribeAbortRef.current = null
    releaseMicrophone()
  }, [releaseMicrophone])

  const transcribe = useCallback(async ({ blob, name, key }: { blob: Blob; name: string; key: string }) => {
    const generation = captureGenerationRef.current
    const controller = new AbortController()
    const requestController = new AbortController()
    const abortRequest = () => requestController.abort()
    controller.signal.addEventListener('abort', abortRequest, { once: true })
    const timeoutId = window.setTimeout(abortRequest, VOICE_TRANSCRIBE_TIMEOUT_MS)
    transcribeAbortRef.current?.abort()
    transcribeAbortRef.current = controller
    setVoice({ state: 'transcribing', error: null, message: null, canRetry: false })
    try {
      const form = new FormData()
      form.append('file', blob, name)
      const res = await fetch('/setup-api/chat/transcribe', {
        method: 'POST',
        body: form,
        signal: requestController.signal,
      })
      const payload = await res.json().catch(() => null)
      if (captureGenerationRef.current !== generation || controller.signal.aborted) return
      if (!res.ok) {
        setVoice({
          state: 'error',
          error: 'transcribe',
          message: describeTranscribeFailure(payload),
          // The audio is still in hand, so this is worth offering again —
          // most failures here are a flaky uplink, not a bad recording.
          canRetry: true,
        })
        return
      }
      const text = typeof payload?.text === 'string' ? payload.text : ''
      if (!text.trim()) {
        // A successful call that heard nothing. Not an error, but silently
        // returning to idle would look like the button did nothing at all.
        //
        // No retry offered: the call succeeded, so re-sending the same bytes
        // buys the same empty transcript and one more paid transcription.
        // Everything a retry could actually change — a flaky uplink, a
        // timeout, an upstream 5xx — arrives on the !res.ok branch above.
        lastAudioRef.current = null
        setVoice({ state: 'error', error: 'empty', message: null, canRetry: false })
        return
      }
      // A voice turn owns only the words captured by that recording. The
      // composer remains editable while transcription is in flight, so
      // merging its current value here would silently send and erase a draft
      // the user typed after pressing Stop.
      const went = deliverSpoken(key, text)
      // Its conversation was closed meanwhile, or its line is full: the words
      // go anywhere only when the owner asks for that, with Retry.
      if (went === 'gone') { setVoice({ state: 'error', error: 'transcribe', message: null, canRetry: true }); return }
      if (went === 'waits') setUnreadKeys(prev => new Set(prev).add(key))
      setVoice(IDLE_STATUS)
      lastAudioRef.current = null
    } catch {
      if (captureGenerationRef.current !== generation || controller.signal.aborted) return
      setVoice({ state: 'error', error: 'transcribe', message: null, canRetry: true })
    } finally {
      window.clearTimeout(timeoutId)
      controller.signal.removeEventListener('abort', abortRequest)
      if (transcribeAbortRef.current === controller) transcribeAbortRef.current = null
    }
  }, [])

  // A voice call has the microphone, from whichever chat it was placed.
  const callUp = useSyncExternalStore(watchCallLine, isCallLineTaken, () => false)
  const startRecording = useCallback(async () => {
    if (voice.state === 'recording' || voice.state === 'requesting' || isCallLineTaken()) return
    if (startedGenerationRef.current === captureGenerationRef.current) return
    // A new question starts here: the last answer stops talking, and does not
    // end up on the recording either.
    stopSpokenReply()
    // Read live rather than from `captureAvailability`: the state exists to
    // label the button before anyone clicks, and a stale render must never be
    // what decides whether the microphone is opened.
    const availability = readCaptureAvailability()
    // An insecure origin is not a failure, and does not get the red error
    // line (TASK-2058): the popup answers the click with a live, one-click
    // route to this box's Remote Access tunnel, where the mic works.
    if (availability === 'insecure') {
      setTunnelDialogOpen(true)
      return
    }
    if (availability !== 'ok') {
      setVoice({ state: 'error', error: availability, message: null, canRetry: lastAudioRef.current !== null })
      return
    }
    // Another chat's recording on this page ends here.
    if (endOpenRecording !== giveWayRef.current) endOpenRecording?.()
    endOpenRecording = giveWayRef.current
    startedGenerationRef.current = captureGenerationRef.current
    setVoice({ state: 'requesting', error: null, message: null, canRetry: false })
    // The earliest moment the box can know a spoken reply is coming. Kokoro's
    // server stops itself after five idle minutes, so without this the reply
    // to the first voice message of a conversation waits out a 13-19 s model
    // load — usually long enough for the chain to give up on the box and
    // answer in the cloud voice instead. The recording, the transcription and
    // the agent's own turn all happen while the model loads. Fire and forget:
    // a box with no engine of its own answers 409 and nothing here changes.
    if (voiceAutoReplyRef.current) {
      void fetch('/setup-api/tts/warm', { method: 'POST' }).catch(() => { /* the reply cold-starts */ })
    }
    const generation = captureGenerationRef.current
    // A prompt answered after the capture was let go of: the composer goes back
    // to idle, unless whatever let go of it has already said something since
    // (a held key released too soon says why — see cancelRecording), or a newer
    // start is asking for the microphone by now.
    const settledPrompt = (prev: VoiceStatus): VoiceStatus => (
      prev.state === 'requesting' && startedGenerationRef.current === generation ? IDLE_STATUS : prev
    )
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch (err) {
      // Same staleness test as the success path below. A prompt that is still
      // open when the panel closes can be denied afterwards, and an error
      // pinned to a panel nobody is looking at is waiting on screen the next
      // time it opens, describing a request that is no longer anyone's.
      if (captureGenerationRef.current !== generation) { setVoice(settledPrompt); return }
      releaseMicrophone()
      setVoice({ state: 'error', error: classifyCaptureError(err), message: null, canRetry: lastAudioRef.current !== null })
      return
    }
    if (captureGenerationRef.current !== generation) {
      // The panel closed, or the component unmounted, while the prompt was up.
      // Whoever released the microphone could not reach this stream because it
      // did not exist yet, so it is stopped here instead of being recorded
      // with. No error is shown: nothing went wrong and, more to the point,
      // there may no longer be anywhere to show it.
      for (const track of stream.getTracks()) track.stop()
      setVoice(settledPrompt)
      return
    }
    const mimeType = pickRecordingMimeType()
    let recorder: MediaRecorder
    try {
      recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
    } catch {
      // The stream is already open at this point; letting it stay open would
      // leave the microphone live with nothing on screen saying so.
      for (const track of stream.getTracks()) track.stop()
      releaseMicrophone()
      setVoice({ state: 'error', error: 'unsupported', message: null, canRetry: lastAudioRef.current !== null })
      return
    }
    streamRef.current = stream
    recorderRef.current = recorder
    chunksRef.current = []
    cancelledRef.current = false
    interruptedRef.current = null
    spokenInRef.current = sessionKeyRef.current
    cancelledStatusRef.current = IDLE_STATUS
    recorder.ondataavailable = (event) => { if (event.data.size > 0) chunksRef.current.push(event.data) }
    recorder.onstop = () => {
      releaseMicrophone()
      const chunks = chunksRef.current
      chunksRef.current = []
      if (cancelledRef.current) { setVoice(cancelledStatusRef.current); return }
      const type = recorder.mimeType || mimeType || 'audio/webm'
      const blob = new Blob(chunks, { type })
      if (blob.size === 0) {
        setVoice({ state: 'error', error: 'empty', message: null, canRetry: lastAudioRef.current !== null })
        return
      }
      const name = recordingFileName(type)
      const spoken = { blob, name, key: spokenInRef.current }
      lastAudioRef.current = spoken
      if (interruptedRef.current) {
        setVoice({ state: 'error', error: interruptedRef.current, message: null, canRetry: true })
        return
      }
      void transcribe(spoken)
    }
    recorder.onerror = () => {
      // `error` is not the end of the event sequence: the recorder still
      // delivers `dataavailable` and then `stop`. Left attached, that stop
      // handler uploads whatever partial audio the failure produced and
      // replaces this error with a transcribing spinner — so a capture the
      // browser said had failed is paid for and answered anyway. Detach both
      // and drop the chunks before the error state is set.
      recorder.ondataavailable = null
      recorder.onstop = null
      chunksRef.current = []
      releaseMicrophone()
      setVoice({ state: 'error', error: 'transcribe', message: null, canRetry: lastAudioRef.current !== null })
    }
    try {
      recorder.start()
    } catch {
      // Some browsers expose MediaRecorder and accept its constructor but
      // reject start synchronously for the selected device/container. The
      // stream is already live here, so this path must tear it down too.
      recorder.ondataavailable = null
      recorder.onstop = null
      recorder.onerror = null
      chunksRef.current = []
      releaseMicrophone()
      setVoice({ state: 'error', error: 'unsupported', message: null, canRetry: lastAudioRef.current !== null })
      return
    }
    setVoice({ state: 'recording', error: null, message: null, canRetry: false })
  }, [voice.state, releaseMicrophone, transcribe])

  const stopRecording = useCallback(() => {
    const recorder = recorderRef.current
    if (!recorder || recorder.state === 'inactive') {
      releaseMicrophone()
      // Words kept from before this start stay kept.
      setVoice(lastAudioRef.current ? { state: 'error', error: 'transcribe', message: null, canRetry: true } : IDLE_STATUS)
      return
    }
    // Cleared only for a recorder that is really still recording. One that is
    // already inactive was stopped by a cancel whose `stop` event has not been
    // delivered yet — a Stop click or a released hold landing in that gap used
    // to clear the flag here and hand the stop handler audio the user had just
    // thrown away, which it then uploaded.
    cancelledRef.current = false
    recorder.stop()
  }, [releaseMicrophone])

  /** The owner's own Send: the words go to the conversation it is pressed in. */
  const sendRecording = useCallback(() => {
    spokenInRef.current = sessionKeyRef.current
    stopRecording()
  }, [stopRecording])

  // `next` is what the composer says once the capture has stopped: idle as a
  // rule, or the reason a held key's recording was not sent.
  const cancelRecording = useCallback((next: VoiceStatus = IDLE_STATUS) => {
    cancelledRef.current = true
    cancelledStatusRef.current = next
    const recorder = recorderRef.current
    if (!next.canRetry) lastAudioRef.current = null
    if (recorder && recorder.state !== 'inactive') recorder.stop()
    else { releaseMicrophone(); setVoice(next) }
  }, [releaseMicrophone])

  // ── Hold to talk ──────────────────────────────────────────────────────
  //
  // The transitions are `stepHold`'s (src/lib/chat-hold-to-talk.ts); this
  // performs what it decides with the same three functions the buttons use, so
  // a hold that finishes is a Stop click and a hold that is cancelled is the
  // Cancel link — nothing here opens or closes the microphone on its own.
  useEffect(() => { voiceStateRef.current = voice.state }, [voice.state])
  const startRecordingRef = useRef(startRecording)
  useEffect(() => { startRecordingRef.current = startRecording }, [startRecording])
  const runHoldAction = useCallback((action: HoldAction) => {
    if (action === 'start') void startRecordingRef.current()
    else if (action === 'finish') sendRecording()
    else if (action === 'cancel') cancelRecording()
    else if (action === 'tooShort') cancelRecording({ state: 'error', error: 'short', message: null, canRetry: lastAudioRef.current !== null })
  }, [sendRecording, cancelRecording])
  const applyHold = useCallback((event: HoldEvent) => {
    const before = holdRef.current
    const { hold, action } = stepHold(before, event)
    holdRef.current = hold
    if (hold !== before) {
      if (holdArmTimerRef.current !== null) window.clearTimeout(holdArmTimerRef.current)
      holdArmTimerRef.current = null
      setHeldToSend(null)
      if (hold) {
        holdArmTimerRef.current = window.setTimeout(() => {
          holdArmTimerRef.current = null
          if (holdRef.current === hold) setHeldToSend(hold.source)
        }, HOLD_MIN_MS)
      } else {
        releasePointerListenersRef.current?.()
        releasePointerListenersRef.current = null
      }
    }
    runHoldAction(action)
  }, [runHoldAction])
  useEffect(() => {
    giveWayRef.current = () => { if (holdRef.current) applyHold({ type: 'interrupt' }); else stopRecording() }
  }, [applyHold, stopRecording])
  // A capture that ended some other way while held — Stop or Cancel clicked,
  // the start refused, the cap reached — ends the hold with it, so the key's
  // release or a later blur cannot cancel a transcription already on its way.
  useEffect(() => {
    if (!holdRef.current || voice.state === 'recording' || voice.state === 'requesting') return
    applyHold({ type: 'ended' })
  }, [voice.state, applyHold])
  /**
   * The mic button pressed. A press that opens the microphone starts a hold,
   * and the release is watched on the window rather than the button: the
   * button turns into Stop under the pointer, and a finger may slide off it.
   * Any other press (Stop, a disabled button, a second finger) is left to the
   * click it ends in, exactly as before.
   */
  const pressVoiceButton = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    pointerStartedRef.current = false
    if (e.button !== 0 || e.isPrimary === false) return
    applyHold({ type: 'press', source: 'pointer', at: Date.now(), voice: voiceStateRef.current })
    const hold = holdRef.current
    if (hold?.source !== 'pointer') return
    pointerStartedRef.current = true
    const pointerId = e.pointerId
    const button = e.currentTarget
    const ours = (ev: PointerEvent) => ev.pointerId === undefined || pointerId === undefined || ev.pointerId === pointerId
    const onUp = (ev: PointerEvent) => {
      if (!ours(ev)) return
      // Let go of over the button — the same element, now Stop, or the Stop
      // that replaced it — or dragged away from it, which cancels.
      // This chat's own Stop: other chat windows may be on the page too.
      const over = button.isConnected ? button : popupRef.current?.querySelector<HTMLElement>('[data-testid="voice-stop"]') ?? null
      const inside = over ? releasedOver(over.getBoundingClientRect(), ev.clientX, ev.clientY) : true
      applyHold({ type: 'release', source: 'pointer', at: Date.now(), voice: voiceStateRef.current, inside })
    }
    // Taken away rather than let go of — a scroll that claimed the touch, a
    // system gesture: nobody chose to send that.
    const onCancel = (ev: PointerEvent) => { if (ours(ev)) applyHold({ type: 'interrupt' }) }
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
    releasePointerListenersRef.current = () => {
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
    }
  }, [applyHold])
  /** True for the click a hold-starting press ends in, which has nothing left to do. Keyboard clicks (detail 0) are never it. */
  const clickWasThePress = useCallback((e: React.MouseEvent) => {
    if (e.detail === 0 || !pointerStartedRef.current) return false
    pointerStartedRef.current = false
    return true
  }, [])
  const cancelVoice = useCallback(() => {
    setListenPending(null)
    // The Cancel link during a hold ends the hold with it, so the key's own
    // release that follows has nothing left to finish.
    if (holdRef.current) applyHold({ type: 'escape' })
    // Nothing was recording yet: words kept from before the press stay kept.
    else if (listenPending !== null && lastAudioRef.current) setVoice({ state: 'error', error: 'connection', message: null, canRetry: true })
    else cancelRecording()
  }, [applyHold, cancelRecording, listenPending])

  // The key, Escape, and everything that takes a hold away without a release.
  // On the window's CAPTURE phase, ahead of the chat's own Escape (which would
  // close the panel) and of anything a focused app does with the key.
  useEffect(() => {
    if (!inFront || !caps.canTranscribe) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!holdRef.current) return
        // The hold's Escape: the recording is thrown away and that is all —
        // the chat stays open.
        e.preventDefault()
        e.stopImmediatePropagation()
        applyHold({ type: 'escape' })
        return
      }
      // The key is the main chat's: a tab's own window records with its button,
      // or one press would start a recording in every chat on screen.
      if (pinned || !isHoldToTalkKey(e) || isKeyForwardingTarget(e.target)) return
      // Not behind the upright chat's menu or sheets (a hold already running
      // keeps going; Escape above still ends it).
      if (!holdRef.current && phoneOverlayOpenRef.current) return
      e.preventDefault()
      // Offered only while the mic button would be: a chat that cannot be
      // written to cannot send what it hears, and a call has the microphone.
      if (!e.repeat && (!canWriteRef.current || isCallLineTaken())) return
      applyHold({ type: 'press', source: 'key', at: Date.now(), voice: voiceStateRef.current, repeat: e.repeat })
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== HOLD_TO_TALK_KEY || holdRef.current?.source !== 'key') return
      e.preventDefault()
      applyHold({ type: 'release', source: 'key', at: Date.now(), voice: voiceStateRef.current })
    }
    // A keyup in another window never arrives here, so leaving the window
    // while holding has to end the hold itself.
    const onBlur = () => applyHold({ type: 'interrupt' })
    const onVisibility = () => { if (document.visibilityState === 'hidden') applyHold({ type: 'interrupt' }) }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVisibility)
      // The chat closing (or unmounting) while held: the hold ends here, and
      // the panel's own close abandons the capture.
      applyHold({ type: 'interrupt' })
    }
  }, [inFront, caps.canTranscribe, applyHold, pinned])
  useEffect(() => () => {
    if (holdArmTimerRef.current !== null) window.clearTimeout(holdArmTimerRef.current)
    releasePointerListenersRef.current?.()
  }, [])

  const retryTranscribe = useCallback(() => {
    const last = lastAudioRef.current
    if (!last) { setVoice(IDLE_STATUS); return }
    // Said in another conversation: that one is opened first (or its own window
    // comes to the front), and gets the words. Only one that was closed
    // meanwhile leaves them to this one.
    if (last.key !== sessionKeyRef.current && (last.key === mainSessionKeyRef.current || tabsRef.current.some(tb => tb.key === last.key))) {
      void switchSessionRef.current(last.key)
    } else last.key = sessionKeyRef.current
    void transcribe(last)
  }, [transcribe])

  const dismissVoiceError = useCallback(() => { lastAudioRef.current = null; setVoice(IDLE_STATUS) }, [])

  // A hard ceiling on how long a recording can run. Finishing through
  // `stopRecording` is the same finish the button performs, so a capture that
  // hits the cap is still transcribed instead of thrown away; the alternative
  // is a blob the route answers 413 to after the whole upload, which loses the
  // dictation at the point it cost the most. Armed once per recording:
  // `stopRecording` and the `releaseMicrophone` it closes over are stable
  // callbacks, so no re-render can push the deadline back.
  //
  // The elapsed time on screen is RecordingClock's (ChatStatusClocks.tsx),
  // which ticks itself: kept here, as a 200 ms state, it re-rendered this whole
  // popup five times a second for as long as the microphone was open.
  useEffect(() => {
    if (voice.state !== 'recording') return
    const deadline = setTimeout(() => {
      // Not through `stopRecording` blind: that clears the cancelled flag, and
      // cancelling leaves a window where clearing it is wrong. `stop()` goes
      // inactive at once but delivers `dataavailable`/`stop` in a later task,
      // so between the user's Cancel and those events the state here is still
      // `recording` and this deadline is still armed. Firing in that window
      // would hand the recorder's stop handler a capture that no longer looks
      // cancelled — uploading, and paying to transcribe, audio the user threw
      // away. The button is unaffected: it only ever runs outside that window.
      if (cancelledRef.current) return
      stopRecording()
    }, MAX_RECORDING_MS)
    return () => clearTimeout(deadline)
  }, [voice.state, stopRecording])

  // A recording nobody holds ends itself: sent once the person has spoken and
  // then paused; not sent, only kept for Retry, when no word was noticed
  // (createSpeechWatch). A held one ends on its release alone. The microphone is only listened to here for how
  // loud it is, on the stream already being recorded. Where the browser gives
  // no such reading, the recording waits for Stop, as it always did.
  useEffect(() => {
    const stream = streamRef.current
    if (voice.state !== 'recording' || !stream || typeof AudioContext === 'undefined') return
    const listen = (options?: AudioContextOptions) => {
      let context: AudioContext | undefined
      try {
        context = new AudioContext(options)
        // The longest look back there is (0.7 s at 48 kHz): a hidden tab's timers
        // run once a second, and what was said since the last look is judged with
        // it. At a faster rate one analyser holds less, so the next hears later.
        const analysers: AnalyserNode[] = []
        let node: AudioNode = context.createMediaStreamSource(stream)
        while (analysers.length < Math.ceil(context.sampleRate / 48_000)) {
          const analyser = context.createAnalyser()
          analyser.fftSize = 32768
          node.connect(analyser)
          analysers.unshift(analyser)
          const later = context.createDelay()
          later.delayTime.value = analyser.fftSize / context.sampleRate
          node.connect(later)
          node = later
        }
        return { context, analysers }
      } catch {
        void context?.close()
        return null
      }
    }
    // 48 kHz whatever the device runs at, or the device's own rate where the
    // browser takes a microphone at no other.
    const ear = listen({ sampleRate: 48_000 }) ?? listen()
    if (!ear) return
    const { context, analysers } = ear
    void context.resume().catch(() => { /* stays suspended: nothing is judged */ })
    const samples = new Float32Array(analysers.length * 32768)
    const perReading = Math.round(context.sampleRate * LEVEL_EVERY_MS / 1000)
    const watch = createSpeechWatch()
    let heardUntil: number | null = null
    const timer = setInterval(() => {
      // Between the recorder's end and the render that clears this timer there is
      // nothing left to judge, and a second stop would drop the transcript.
      if (recorderRef.current?.state !== 'recording') return
      if (context.state !== 'running' || cancelledRef.current) return
      // In another conversation than it began in, the recording waits for Send.
      const here = sessionKeyRef.current === spokenInRef.current
      setSendsItself(here)
      analysers.forEach((analyser, i) => analyser.getFloatTimeDomainData(samples.subarray(i * 32768, (i + 1) * 32768)))
      const now = Date.now()
      const missed = Math.round((now - (heardUntil ?? now)) / LEVEL_EVERY_MS)
      heardUntil = now
      let verdict: SpeechVerdict = 'listening'
      for (let ago = Math.min(Math.max(missed, 1), Math.floor(samples.length / perReading)) - 1; ago >= 0; ago--) {
        const end = samples.length - ago * perReading
        let sum = 0
        for (let i = end - perReading; i < end; i++) sum += samples[i] * samples[i]
        verdict = watch(Math.sqrt(sum / perReading), now - ago * LEVEL_EVERY_MS)
      }
      if (holdRef.current || verdict === 'listening') return
      if (verdict === 'noSpeech') interruptedRef.current = 'empty'
      if (verdict === 'noSpeech' || here) stopRecording()
    }, LEVEL_EVERY_MS)
    return () => {
      clearInterval(timer)
      setSendsItself(false)
      void context.close().catch(() => { /* already closed */ })
    }
  }, [voice.state, stopRecording])

  // The desktop's voice button (`listen` on OPEN_CHAT_EVENT; page.tsx opens the
  // chat on the same event). Pressed again while recording, it sends at once.
  useEffect(() => {
    if (pinned) return
    const handler = (e: Event) => {
      // During a call nothing could record, so words kept for Retry stay on screen.
      if (!(e as CustomEvent<OpenChatDetail>).detail?.listen || !caps.canTranscribe || isCallLineTaken()) return
      if (voice.state === 'recording') sendRecording()
      else if (voice.state === 'idle' || voice.state === 'error') {
        // Words kept for Retry are given up by the next recording, not by the press.
        setVoice(IDLE_STATUS)
        setListenPending((since) => since ?? Date.now())
      }
    }
    window.addEventListener(OPEN_CHAT_EVENT, handler)
    return () => window.removeEventListener(OPEN_CHAT_EVENT, handler)
  }, [pinned, caps.canTranscribe, voice.state, sendRecording])
  // The pending start: taken once the chat is open and connected — at once
  // where there is no microphone to wait for, so the reason shows — and given
  // up after LISTEN_PENDING_MS, so it never opens a microphone minutes later.
  useEffect(() => {
    if (listenPending === null) return
    const left = listenPending + LISTEN_PENDING_MS - Date.now()
    if (left > 0 && isOpen && (status === 'connected' || readCaptureAvailability() !== 'ok')) {
      setListenPending(null)
      void startRecordingRef.current()
      return
    }
    const timer = setTimeout(() => {
      setListenPending(null)
      setVoice({ state: 'error', error: 'connection', message: null, canRetry: lastAudioRef.current !== null })
    }, Math.max(0, left))
    return () => clearTimeout(timer)
  }, [listenPending, isOpen, status])
  // A connection that drops takes the microphone with it, and nothing may record
  // behind a chat that cannot be written in. What was said is kept for Retry,
  // never sent half finished. A recording begun while away goes on: its words
  // are held for the connection as typed ones are.
  const micStatusRef = useRef(status)
  useEffect(() => {
    const dropped = micStatusRef.current === 'connected' && status !== 'connected'
    micStatusRef.current = status
    if (status === 'connected' || (away && !dropped) || (voice.state !== 'recording' && voice.state !== 'requesting')) return
    const recorder = recorderRef.current
    if (cancelledRef.current && recorder) return
    if (recorder && recorder.state !== 'inactive') {
      interruptedRef.current = 'connection'
      recorder.stop()
    } else if (!recorder) {
      releaseMicrophone()
      setVoice({ state: 'error', error: 'connection', message: null, canRetry: lastAudioRef.current !== null })
    }
  }, [status, away, voice.state, releaseMicrophone])
  const voiceForDesktop = !caps.canTranscribe ? null : voice.state === 'recording' ? 'recording' : 'ready'
  useEffect(() => { onVoiceState?.(voiceForDesktop) }, [voiceForDesktop, onVoiceState])

  // Closing or covering the panel, navigating away or unmounting must not leave the
  // microphone running or let its queued stop event upload abandoned audio.
  useEffect(() => () => abandonRecording(), [abandonRecording])
  useEffect(() => {
    if (inFront) return
    abandonRecording()
    setListenPending(null)
    setVoice(IDLE_STATUS)
  }, [inFront, abandonRecording])

  // Losing the credential mid-capture is the other way a recording can be
  // orphaned: the entry point disappears, and without this the `MediaRecorder`
  // would keep running with nothing left on screen to stop it. Nothing is
  // uploaded — there is no longer anything that could transcribe it.
  useEffect(() => {
    if (caps.canTranscribe) return
    setListenPending(null)
    if (voice.state === 'idle') return
    abandonRecording()
    setVoice(IDLE_STATUS)
  }, [caps.canTranscribe, voice.state, abandonRecording])

  // Pressing Call takes the microphone: what was being recorded for the
  // composer, or about to be, is thrown away and never uploaded.
  useEffect(() => {
    if (!callUp || (voice.state !== 'recording' && voice.state !== 'requesting')) return
    abandonRecording()
    setVoice(IDLE_STATUS)
  }, [callUp, voice.state, abandonRecording])

  // Deliver one clarify answer.
  //
  // The gateway unblocks the agent only once EVERY question in the request has
  // been answered, so a batch is one POST per question rather than one POST
  // carrying them all — and `questionId` is what tells the two apart.
  const answerClarify = useCallback(async (requestId: string, qid: string, answer: string) => {
    // Locked optimistically, so the question collapses at once and a second
    // answer cannot be sent while the first is still in flight. The catch below
    // puts it back: a control that looks answered but never reached the agent
    // is the one failure a customer cannot see and cannot recover from.
    setClarifies(prev => prev.map(card => (card.requestId === requestId
      ? { ...card, answered: { ...card.answered, [qid]: answer }, failed: false }
      : card)))
    try {
      const res = await fetch('/setup-api/hermes/chat/clarify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // `questionId` rides along only for a BATCH. A single clarify arrives
        // with an empty qid and the route wants the field omitted, not empty.
        body: JSON.stringify({ requestId, answer, ...(qid ? { questionId: qid } : {}) }),
      })
      if (!res.ok) throw new Error(`clarify answer refused with ${res.status}`)
      const body = await res.json().catch(() => ({})) as { status?: unknown }
      // Expiry is not a failure: the agent simply stopped waiting. The card
      // says so and goes quiet, because a red "could not send" would invite a
      // retry that can never succeed.
      if (body.status === 'expired') setClarifies(prev => expireClarifyCard(prev, requestId))
      if (body.status === 'expired') dropHeldClarifies({ requestId })
      else {
        answerHeldClarify(requestId, qid, answer)
        // A card drawn again meanwhile, by leaving the tab and coming back, has not heard of it.
        setClarifies(prev => prev.map(card => (card.requestId === requestId ? { ...card, answered: { ...card.answered, [qid]: answer } } : card)))
      }
    } catch {
      // Same polite `role="status"` treatment the attachment and voice rows
      // use — the message renders inside the card, next to the control that
      // came back.
      setClarifies(prev => prev.map(card => {
        if (card.requestId !== requestId) return card
        const answered = { ...card.answered }
        delete answered[qid]
        return { ...card, answered, failed: true }
      }))
    }
  }, [])

  // ── Outgoing mail, approved once for the whole batch ──────────────────────

  /**
   * If this turn asked to send mail, read the approval queue and put anything
   * new on screen as ONE card.
   *
   * Guarded by the turn's own flag rather than run on a timer: the drafts are
   * written by `email_send` and by nothing else this surface can see, so
   * polling would be asking a question whose answer only changes for a reason
   * we already know about. Check-and-clear, so a turn collects exactly once.
   *
   * Drafts already inside a live card are left alone (`shownDraftIds`). That is
   * what stops a second turn's mail from being folded into a card the owner is
   * part-way through reading — it gets its own card, with its own consent.
   *
   * THIS IS THE COLLECT ITSELF, and it is deliberately unconditional: every
   * caller has already decided that it wants to look. See `settleEmailDrafts`
   * for the turn-end caller and `recoverEmailDrafts` for the scheduled one.
   */
  const collectEmailDrafts = useCallback(async () => {
    // The box's mail is the owner's; an organisation box's staff have none here.
    if (orgMember) return
    const read = ++emailQueueReadSeq.current
    try {
      // `no-store`, and not because the route is slow to change: the route's
      // `dynamic = "force-dynamic"` governs Next's own render cache and does
      // NOT put `Cache-Control: no-store` on the wire, so the browser is free
      // to hand back a reply from an earlier turn. Stale drafts here are not a
      // cosmetic problem — the card would carry fingerprints the queue has
      // moved past, and every one of them would come back refused.
      const res = await fetch('/setup-api/email/pending', {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      })
      // 403 is the ordinary answer on a surface with no owner session, and 409
      // on a box with no mail account. Neither is worth a line in the
      // transcript: the customer did not ask for this, the agent did.
      if (!res.ok) return
      const body = await res.json().catch(() => ({})) as { pending?: unknown; outcomes?: unknown }
      if (!Array.isArray(body.pending)) return
      // What became of the drafts that have LEFT the queue, read in the same
      // breath as the queue itself. Two requests could catch a draft in
      // neither list and render the one state that is never true.
      const resolved = new Map<string, EmailBatchOutcome>()
      if (Array.isArray(body.outcomes)) {
        for (const row of body.outcomes) {
          if (typeof row !== 'object' || row === null) continue
          const o = row as Record<string, unknown>
          if (typeof o.id !== 'string') continue
          const kind = emailEnding(o.kind)
          if (!kind) continue
          resolved.set(o.id, {
            id: o.id,
            // A poll has no gesture to weigh this against, and what the card
            // was offering to do is send: a message that went out is the good
            // news, everything else is not.
            ok: kind === 'sent',
            kind,
            ...(typeof o.at === 'number' ? { at: o.at } : {}),
            ...(typeof o.error === 'string' ? { error: o.error } : {}),
          })
        }
      }
      const drafts: EmailBatchDraft[] = body.pending.flatMap((row): EmailBatchDraft[] => {
        if (typeof row !== 'object' || row === null) return []
        const d = row as Record<string, unknown>
        // A draft with no fingerprint could not be checked against what was on
        // screen, so it is not offered for one-click approval at all — it stays
        // in Settings → Email where each one is approved on its own.
        if (typeof d.id !== 'string' || typeof d.fingerprint !== 'string') return []
        if (typeof d.subject !== 'string' || typeof d.body !== 'string') return []
        if (!Array.isArray(d.to)) return []
        return [{
          id: d.id,
          to: d.to.filter((r): r is string => typeof r === 'string'),
          subject: d.subject,
          body: d.body,
          createdAt: typeof d.createdAt === 'number' ? d.createdAt : 0,
          fingerprint: d.fingerprint,
        }]
      })
      // Deliberately NOT `if (drafts.length === 0) return`, which is what it
      // used to say. An empty queue is the most important answer this request
      // can bring back: it means every card on screen is offering to send mail
      // that has already been decided.
      const pendingIds = new Set(drafts.map(d => d.id))
      // A newer read has gone out since this one, so this answer is already
      // history — and history applied on top of the present says a draft that
      // is waiting is not. See `emailQueueReadSeq`.
      if (read !== emailQueueReadSeq.current) return
      setEmailBatches(prev => {
        const settled = reconcileBatchCards(prev, pendingIds, resolved)
        const card = batchFromPending(drafts, shownDraftIds(settled))
        return card ? [...settled, card] : settled
      })
    } catch {
      // The queue could not be read. Nothing is waiting as far as this surface
      // is concerned, and Settings → Email is unaffected.
    }
  }, [orgMember])

  /**
   * The turn-end caller: collect at once, but only for a turn that asked to
   * send mail.
   *
   * The flag is still checked and cleared here, and it still means what it
   * meant — except that it is now about IMMEDIACY rather than about whether
   * the drafts are ever seen. A turn that queued mail must show its card the
   * moment it finishes, not on the next tick; a turn that did not must not
   * make a request just because it ended. Everything the flag used to hide
   * for good is now picked up by `recoverEmailDrafts` instead.
   *
   * Check-and-clear is kept because there are FOUR turn-end call sites (the
   * adapter's done and error paths, and the gateway's) and more than one can
   * run for a single turn.
   */
  const settleEmailDrafts = useCallback(async () => {
    if (!emailSendSeenRef.current) return
    emailSendSeenRef.current = false
    await collectEmailDrafts()
  }, [collectEmailDrafts])
  useEffect(() => { settleEmailDraftsRef.current = settleEmailDrafts }, [settleEmailDrafts])

  /**
   * The scheduled caller: look regardless of what this browser saw.
   *
   * WHY THIS EXISTS. The card used to appear only for a turn that this surface
   * watched call `email_send`, on the reasoning that nothing else could put a
   * draft in the queue. Four things can, and each one stranded mail on disk
   * with no way to approve it from the conversation:
   *
   *   - a draft was left on a card the owner never answered, or unticked out
   *     of one he did (cancelling DELETES the ticked ones, so those do not
   *     come back — the unticked ones are still waiting and still his);
   *   - the page reloaded, and `emailBatches` is component state;
   *   - the turn was somebody else's — a cron run, an inbound-email
   *     auto-answer, Telegram, another session;
   *   - the tool event never streamed, so the flag was never set.
   *
   * Looking repeatedly is safe because `batchFromPending` filters against
   * `shownDraftIds` and returns null when everything waiting is already on
   * screen: a draft is offered once, and a second look adds nothing. That
   * dedup — not the flag — is what now carries "one card per draft", so it
   * must not be weakened.
   */
  const recoverEmailDrafts = useCallback(() => { void collectEmailDrafts() }, [collectEmailDrafts])

  /**
   * Ask on open, then on the shared schedule.
   *
   * `installPendingRefresh` is the same helper Settings → Email uses, so the
   * two surfaces cannot drift into disagreeing about how often they re-read
   * the queue — or about not polling behind a hidden tab. Installed only while
   * the panel is open, for the same reason Settings installs it only while its
   * email section is on screen.
   */
  useEffect(() => {
    if (!isOpen) return
    // The open itself is the first ask: this is the reload case, where the
    // queue may already hold mail nobody in this page has seen.
    recoverEmailDrafts()
    return installPendingRefresh(recoverEmailDrafts)
  }, [isOpen, recoverEmailDrafts])

  /**
   * Answer one approval through the gateway's own resolver.
   *
   * `approval.resolve` is first-answer-wins and hands every contender the
   * canonical recorded state, so this NEVER reports what it asked for: it shows
   * what the gateway wrote down. An owner who approved the same request in
   * Telegram a moment earlier sees "allowed" here rather than an error, and
   * nothing is resolved twice. A call that never REACHED the gateway is a
   * different thing: the card goes back to pending with the reason on it, and
   * the owner may press again — `approval.resolve` is first-answer-wins, so a
   * second press over a decision that did land is answered with that decision
   * rather than taken as one.
   */
  const decideApproval = useCallback(async (card: ApprovalCard, decision: ApprovalDecision) => {
    setApprovals(prev => markApprovalBusy(prev, card.id, decision))
    try {
      const result = await wsRequest('approval.resolve', {
        id: card.id,
        // Explicitly, never inferred from the id's prefix: the core's own docs
        // tell channel adapters not to read the kind out of the identifier.
        kind: card.kind,
        decision,
      })
      setApprovals(prev => approvalsAfterResolve(prev, card.id, result))
      if (approvalsAfterResolve([card], card.id, result)[0].status !== 'pending') bellRef.current.drop(card.id)
    } catch (err) {
      setApprovals(prev => approvalsAfterResolve(prev, card.id, err instanceof Error ? err : new Error('failed')))
    }
  }, [wsRequest])

  /**
   * Answer one `ask_user` question through the gateway's own resolver.
   *
   * ONE call carrying EVERY question of the request: `validateAnswers` refuses
   * a resolve that leaves any of them out, so there is no per-question post
   * here the way there is for a Hermes clarify.
   *
   * `question.resolve` is first-answer-wins and answers with the canonical
   * recorded state, so an owner who answered in Telegram a moment earlier gets
   * that outcome rather than an error. A refusal leaves the card PENDING with
   * the gateway's own words on it — the owner may press again, and pressing
   * again over an answer that did land comes back as the terminal state
   * rather than as a second answer.
   */
  const answerQuestion = useCallback(async (card: QuestionCard, answers: Record<string, string[]>) => {
    setQuestions(prev => markQuestionBusy(prev, card.id))
    try {
      const result = await wsRequest('question.resolve', { id: card.id, answers: { answers } })
      setQuestions(prev => questionsAfterResolve(prev, card.id, result))
      if (questionsAfterResolve([card], card.id, result)[0].status !== 'pending') bellRef.current.drop(card.id)
    } catch (err) {
      setQuestions(prev => questionsAfterResolve(prev, card.id, err instanceof Error ? err : new Error('failed')))
    }
  }, [wsRequest])

  // "Allow all": every approval still waiting, answered allow-once, one
  // resolve each and in order — the batch of the consent each card already
  // offers, never a standing allow (see ApprovalPrompt's `pendingCount`).
  const actionableApprovals = approvals.filter(card => approvalIsActionable(card, approvalNow))
  const allowAllApprovals = useCallback(async () => {
    for (const card of actionableApprovals) await decideApproval(card, 'allow-once')
  }, [actionableApprovals, decideApproval])

  /**
   * Send the drafts the owner ticked — one request, whatever N is.
   *
   * `approval.entries` comes off the CARD's own frozen state, so what is posted
   * is the set that was read. The route re-checks each fingerprint before it
   * claims a draft, so the guarantee does not depend on this component being
   * the only caller.
   */
  const approveEmailBatch = useCallback(async (approval: EmailBatchApproval) => {
    const { batchId, entries } = approval
    if (entries.length === 0) return
    // The GESTURE IS RECORDED HERE, on the click, not on the answer.
    // `settleCard` rewrites the same value when the route replies, but the
    // reply is exactly what a dropped link, a restarting server or a non-JSON
    // 502 does not deliver — and the `catch` below puts the card back to
    // `waiting` with nothing to say which button made it. Every later reader
    // (the settle, the partial settle, the reconcile's `lastGesture ?? "approve"`)
    // then weighs a receipt against a default instead of against the click.
    // `reconcileBatchCards` skips a card in this status, so nothing acts on it
    // while the request is in flight.
    setEmailBatches(prev => updateBatchCard(prev, batchId, {
      status: 'sending',
      requestError: '',
      lastGesture: 'approve',
    }))
    try {
      const res = await fetch('/setup-api/email/pending', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'approve_batch', drafts: entries }),
      })
      const body = await res.json().catch(() => ({})) as { results?: unknown }
      // A 200 and a 207 both carry per-draft results and both are read the same
      // way. Anything with no results at all is a failure of the REQUEST, and
      // is reported as one rather than as an empty success.
      if (!Array.isArray(body.results)) throw new Error(`batch approval refused with ${res.status}`)
      const outcomes = body.results.flatMap(row => emailRowOutcome(row, 'approve'))
      const refused = emailRefusalSentence(body.results)
      setEmailBatches(prev => {
        const next = settleCard(prev, batchId, outcomes, 'approve')
        return refused ? updateBatchCard(next, batchId, { requestError: refused }) : next
      })
    } catch {
      // Back to `waiting`, with the reason next to the button: the drafts were
      // either never claimed or are reported in a response we could not read,
      // and either way telling the owner "sent" here would be the false success
      // this whole card exists to avoid.
      setEmailBatches(prev => updateBatchCard(prev, batchId, {
        status: 'waiting',
        requestError: t('chat.emailBatch.requestFailed'),
      }))
    }
  }, [t])

  /**
   * Send nothing — and mean it.
   *
   * This used to drop the card from THIS component's state and touch nothing
   * else, on the reasoning that the drafts were safe in Settings → Email. What
   * the owner actually got was a button that hid itself for fifteen seconds and
   * then handed the same card back, because `recoverEmailDrafts` finds anything
   * still queued: "when I click dismiss nothing happens; it returns after 20
   * secs." The card was deciding what the queue holds instead of asking it —
   * the same defect as a stale Approve button, seen from the other side.
   *
   * So the gesture goes to the store, naming the drafts the card is showing
   * with the fingerprints they were shown with, exactly as approving does.
   * Drafts that already carry an outcome are left out: they are decided, and
   * this click is not about them.
   *
   * The card then STAYS, settled, as the record of what was thrown away. It
   * cannot come back live, because `shownDraftIds` still covers its drafts and
   * they are no longer in the queue anyway.
   */
  const cancelEmailBatch = useCallback(async (approval: EmailBatchApproval) => {
    const { batchId, entries } = approval
    // The same guard `approveEmailBatch` opens with, and the sibling this one
    // was missing. It did not matter while the button carried a native
    // `disabled` the browser enforced; the button now announces itself with
    // `aria-disabled` and is guarded in its own handler, so this is the second
    // layer — and posting an empty set would only earn a 400 rendered as "the
    // deletion did not get through", a red line about nothing.
    if (entries.length === 0) return
    // `deleting`, not `sending`: the primary button's label keys off the
    // status, and a card that reads "Sending…" over the two messages the owner
    // has just said must not be sent is the surface asserting the opposite of
    // what it is doing.
    // The gesture, on the click — see `approveEmailBatch`. This is the side the
    // default hides: a *Delete without sending* whose own request never came
    // back readably left `lastGesture` unwritten, and the receipt of a send
    // that went out anyway was then read as `approve` and settled the card on a
    // green "1 sent." over the one thing that click was preventing.
    setEmailBatches(prev => updateBatchCard(prev, batchId, {
      status: 'deleting',
      requestError: '',
      lastGesture: 'delete',
    }))
    try {
      const res = await fetch('/setup-api/email/pending', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reject_batch', drafts: entries }),
      })
      const body = await res.json().catch(() => ({})) as { results?: unknown }
      if (!Array.isArray(body.results)) throw new Error(`deletion refused with ${res.status}`)
      // Every row that has an ending gets one, not only the ones that deleted:
      // a row left without a verdict on a card that then settled could never be
      // spoken about again — the reconcile skips settled cards and
      // `batchFromPending` will not rebuild one for a draft already on screen.
      // A draft the route refused because its text moved is the one exception,
      // and it gets none precisely because it is STILL WAITING; `settleCard`
      // then keeps the card open for it.
      const outcomes = body.results.flatMap(row => emailRowOutcome(row, 'delete'))
      // Nothing at all came back that this card can show. Saying "removed"
      // would be the false success this card exists to avoid, pointing at the
      // owner's own mail, so it says the deletion did not get through and puts
      // the button back.
      if (outcomes.length === 0) throw new Error('nothing was deleted')
      const refused = emailRefusalSentence(body.results)
      setEmailBatches(prev => {
        // The GESTURE goes with the answer: rows this card learned from an
        // earlier poll carry that poll's un-gestured reading of a send, and
        // settling a delete on top of them used to produce a green "1 sent."
        const next = settleCard(prev, batchId, outcomes, 'delete')
        return refused ? updateBatchCard(next, batchId, { requestError: refused }) : next
      })
    } catch {
      // Nothing was deleted, or we cannot say what was. Claiming "removed"
      // here would be the false success this card exists to avoid, pointing at
      // the owner's own mail.
      setEmailBatches(prev => updateBatchCard(prev, batchId, {
        status: 'waiting',
        requestError: t('chat.emailBatch.cancelFailed'),
      }))
    }
  }, [t])

  // ONE send path.
  //
  // Which harness answers, whether the reply streams or lands whole, and
  // whether the reasoning level rides on the turn or was patched onto the
  // session are all the adapter's business. What is left here is the part that
  // was always this component's: putting the answer on screen and ending the
  // run.
  const dispatchTurn = useCallback(async (
    text: string,
    sendAttachments: ChatAttachment[],
    idempotencyKey: string,
    /**
     * Follow a turn the box is ALREADY running for this conversation instead
     * of sending one — the turn a reload cut this page off from (TASK-2117,
     * see `attachTurn`). Everything after the call is the same run: the same
     * painting, the same Stop, the same endings.
     */
    attach = false,
    /** Where a held turn was typed, when it goes out again; the one on screen otherwise. */
    heldFor?: { sessionKey?: string; role?: RoleTabIdentity; sent?: boolean; tries?: number },
  ) => {
    // The conversation this turn belongs to. A harness that answers on this
    // promise rather than on a keyed event stream needs it remembered: the
    // owner may be in another tab by the time the reply lands, and painting
    // it there would put one conversation inside another.
    const keyAtSend = heldFor?.sessionKey ?? sessionKeyRef.current
    const roleAtSend = heldFor?.role ?? roleTabIdentity(keyAtSend)
    if (!attach && keyAtSend === sessionKeyRef.current) {
      // Tell the box this is where the owner is now, so the phone (or the
      // desktop) they pick up next opens this conversation (TASK-1364). Best
      // effort: the turn does not wait on it and a box that cannot answer
      // changes nothing here. A turn sent here is also the owner's own answer to
      // an arrival still waiting on the box: they chose this conversation.
      followPendingRef.current = false
      void syncTabsRef.current({ activity: { key: keyAtSend === mainSessionKeyRef.current ? null : keyAtSend } })
      turnsRef.current.remember(idempotencyKey, text, sendAttachments.length > 0)
      // A new turn is the owner's answer to a restore choice left on screen.
      setRestoreState(prev => (prev && prev.key === keyAtSend ? null : prev))
    }
    let result: TurnResult | null
    let turnOver = false
    try {
      const onEvent = (event: TurnEvent) => {
        // The answer so far, for the streaming bubble — the same state the
        // gateway's own delta handler sets, so both harnesses paint through
        // one renderer. Passed unconditionally: an adapter that cannot stream
        // simply never calls this, which is a quieter contract than asking the
        // capability here and getting the answer wrong on one of them.
        //
        // A run that has already ended (Stop, or a late frame after the final)
        // must not reopen the caret, so a delta is only painted while this run
        // is still the live one.
        if (event.kind === 'delta' && runIdRef.current === idempotencyKey) {
          applyStreaming(event.text)
          // Short spoken answers start from here, not from the final.
          speakFromStreamRef.current(idempotencyKey, event.text)
        }
        // Live tool steps, through the SAME pills the gateway harness already
        // feeds. A hermes turn used to reach this callback with nothing but
        // text, so a turn that spent its time in `web_search` — measured at up
        // to four minutes on the box — showed an empty bubble and no reason to
        // believe anything was happening. `applyToolEvent` reads `toolCallId`,
        // so the transport's stable `id` is handed over under that name, and
        // `detail` (a shell step's command) is what names the app it reached.
        else if (event.kind === 'tool' && runIdRef.current === idempotencyKey) {
          applyToolEvent({ toolCallId: event.id, name: event.name, phase: event.phase, detail: event.detail, status: event.status })
          if (isCodingAgentTool(event.name)) (isCodingStartTool(event.name) ? nudgeCodingAgent : refreshCodingAgent)()
          if (isClawdleTool(event.name)) nudgeClawdleCards()
          // Remember that this turn asked to send mail. Noted on `start` as
          // well as on `result` because a tool that never reported a result —
          // a wedged turn, a dropped socket — may still have reached the route
          // and left a draft on disk, and a draft nobody is shown is exactly
          // the state this card exists to end.
          if (isEmailSendTool(event.name)) emailSendSeenRef.current = true
        }
        // A one-line "what I am doing" from the harness, painted on the status
        // line under the thread. Gated on the live run for the reason a delta
        // is: a status frame after the turn ended describes nothing.
        else if (event.kind === 'status' && runIdRef.current === idempotencyKey) {
          setTurnStatus(event.text?.trim() ? event.text.trim() : null)
        }
        // Hermes compacting the conversation: the same words the gateway's
        // compaction frames give an OpenClaw turn (TASK-2127).
        else if (event.kind === 'compaction' && runIdRef.current === idempotencyKey) {
          longChatRef.current.noteAgentFrame({ stream: 'compaction', data: { phase: event.phase } })
        }
        // The agent has parked on a question. Held by `requestId`, so a
        // reconnect's REPLAY of a prompt still being waited on folds into the
        // card already on screen instead of drawing a second one beside it —
        // and gated on the live run for the reason a delta is: a prompt that
        // arrives after the turn ended belongs to nothing anyone can answer.
        else if (event.kind === 'clarify' && runIdRef.current === idempotencyKey) {
          setClarifies(prev => upsertClarifyCard(prev, event))
          holdClarify(keyAtSend, idempotencyKey, event)
        }
        // The same turn, asking in a tab the owner has left: the bell's to list, until the turn is over.
        else if (event.kind === 'clarify' && !turnOver && sessionKeyRef.current !== keyAtSend) {
          holdClarify(keyAtSend, idempotencyKey, event)
        }
        // NOT gated on the run: an expiry is precisely the frame that can
        // arrive once everything else has stopped, and a card left looking
        // answerable after it would take an answer nothing could deliver.
        else if (event.kind === 'clarifyExpire') {
          setClarifies(prev => expireClarifyCard(prev, event.requestId))
          dropHeldClarifies({ requestId: event.requestId })
        }
      }
      // A gateway that is still starting (every restart, a network switch's
      // included) refuses `chat.send` with its retryable startup refusal: wait
      // it out under "Starting up, one moment…" and send again, under the same
      // idempotency key, rather than show the owner that refusal.
      const startingUp = failureWordsRef.current.t('chat.startingUp')
      const startingWait = new AbortController()
      startingWaitsRef.current.set(keyAtSend, startingWait)
      // A trial ClawBox's claim may still be setting up ClawBox AI (TASK-3377):
      // hold the message under "Getting ClawBox AI ready…" and send it once,
      // when that is done; a wait that runs out says so instead. Stop ends it.
      if (!attach && trialRef.current) {
        const gettingReady = failureWordsRef.current.t('chat.clawaiGettingReady')
        try {
          await waitForTrialClawai(true, {
            signal: startingWait.signal,
            onWaiting: () => {
              waitingSendRef.current = { text, attachments: sendAttachments, idempotencyKey }
              if (runIdRef.current === idempotencyKey) setTurnStatus(gettingReady)
            },
          })
        } catch (err) {
          if (startingWaitsRef.current.get(keyAtSend) === startingWait) startingWaitsRef.current.delete(keyAtSend)
          throw err instanceof Error && err.name === 'AbortError' ? new HarnessError('aborted', 'Stopped.') : err
        } finally {
          setTurnStatus(prev => (prev === gettingReady ? null : prev))
        }
      }
      result = attach
        ? await (adapter.attachLiveTurn?.(onEvent) ?? Promise.resolve(null))
        : await retryWhileAgentStarting(() => {
          // Until the gateway answers it is still this chat's to deliver: gone
          // before that, the message goes back with the tab under this key.
          waitingSendRef.current = caps.hasLiveConnection && canResendUnacknowledged(text, sendAttachments) ? { text, attachments: sendAttachments, idempotencyKey } : null
          return adapter.sendTurn({
          text,
          attachments: sendAttachments,
          idempotencyKey,
          // Every try to the conversation it was typed in, a tab switch during the wait included.
          sessionKey: keyAtSend,
          role: roleAtSend,
          // Ignored by a harness with no such dial. Read here, at send time, so a
          // pill changed mid-run applies to the NEXT turn rather than
          // retroactively to this one.
          provider: hermesProviderRef.current,
          model: hermesModelRef.current,
          // The default level is only a placeholder for the picker. Until the
          // level is KNOWN (read from the device, or chosen by the user) send
          // none at all, so a failed seeding fetch cannot silently override the
          // device's own reasoning effort with "medium".
          reasoning: hermesReasoningKnownRef.current ? hermesReasoningRef.current : '',
        }, onEvent) }, {
          signal: startingWait.signal,
          onWaiting: () => {
            waitingSendRef.current = { text, attachments: sendAttachments, idempotencyKey }
            if (runIdRef.current === idempotencyKey) setTurnStatus(startingUp)
          },
          admissionEnded: caps.hasLiveConnection && canResendUnacknowledged(text, sendAttachments),
        }).then((sent) => {
          setTurnStatus(prev => (prev === startingUp ? null : prev))
          return sent
        }, (err: unknown) => {
          // Stop during the wait: the turn was never taken, and must not be sent later.
          throw err instanceof Error && err.name === 'AbortError' ? new HarnessError('aborted', 'Stopped.') : err
        }).finally(() => {
          if (waitingSendRef.current?.idempotencyKey === idempotencyKey) waitingSendRef.current = null
          if (startingWaitsRef.current.get(keyAtSend) === startingWait) startingWaitsRef.current.delete(keyAtSend)
        })
      turnOver = true
      dropHeldClarifies({ runId: idempotencyKey })
    } catch (err) {
      turnOver = true
      dropHeldClarifies({ runId: idempotencyKey })
      // The connection went away under the send. The gateway may have taken it
      // or not; either way it goes out again under the SAME key once the chat
      // is back, and a key starts one turn. Nothing failed, so nothing is said.
      // Nor when the gateway refused it on its way down for a restart.
      const again = attach ? null : heldAfter(err, text, caps.hasLiveConnection, sendAttachments)
      const tries = heldFor?.tries ?? 0
      if (again && tries < MAX_RESENDS) {
        const held: (typeof pendingSendsRef.current)[number] = {
          text, attachments: sendAttachments, idempotencyKey, sessionKey: keyAtSend, role: roleAtSend,
          sent: again === 'drop' || heldFor?.sent, tries: tries + 1,
          ...(again === 'refused' ? { refusedOn: wsRef.current } : {}),
        }
        pendingSendsRef.current.push(held)
        if (again === 'refused') {
          if (runIdRef.current === idempotencyKey) setTurnStatus(failureWordsRef.current.t('chat.startingUp'))
          setTimeout(() => { held.refusedOn = undefined; setHeldSends(n => n + 1) }, RESTART_WAIT_MS)
        }
        setHeldSends(n => n + 1)
        return
      }
      // A user-initiated Stop shows nothing, not an error line. Never render a
      // harness's own error text: it is written for an operator reading a log
      // and has carried an absolute device path and a session UUID into the
      // customer's transcript (TASK-440). Both harnesses funnel through here
      // now, so this is the only gate left.
      //
      // `unacknowledged`: this chat's own request timer ran out on the send —
      // the gateway never took the turn (TASK-1158). Asked of the timer's exact
      // sentence, not of the `timeout` code alone, which the adapter also puts
      // on any gateway refusal that merely mentions a timeout.
      const unacknowledged = err instanceof HarnessError && err.code === 'timeout' && isUnacknowledgedTurn(err)
      // The box took it and the restart cancelled it, or it is a command whose
      // answer the restart cut off: it may have run, so it is not sent again.
      if (isInputCancelledRefusal(err)) restartedRunsRef.current.add(idempotencyKey)
      // Nor is any other answer to a send a restart is known to have cut.
      const interrupted = !again && restartedRunsRef.current.has(idempotencyKey)
      const failure = err instanceof HarnessError && err.code === 'aborted'
        ? undefined
        : unacknowledged
          ? UNACKNOWLEDGED_TURN_TEXT
          : err instanceof TrialClawaiNotReadyError
            ? TRIAL_CLAWAI_NOT_READY_TEXT
            : again
            ? undeliveredText(1)
            : describeChatFailure(err instanceof Error ? err.message : undefined, undefined, {
                ...failureWordsRef.current,
                // What the Hermes route says the turn ran on.
                ...(err instanceof HarnessError && err.cause ? { failedOn: err.cause } : {}),
              })
      // A tab the owner left gets the interrupted line from its own read (loadHistory).
      settleRun(keyAtSend, interrupted ? undefined : failure)
      // It failed in a tab the owner has left: the composer, the caret and
      // the pills on screen belong to the tab they are looking at now, and
      // the error waits in the left tab for their return (settleRun).
      if (sessionKeyRef.current !== keyAtSend) return
      // Nothing is coming on either path, so the run ends here.
      sendingRef.current = false
      setSending(false)
      // What the box managed to write is the OWNER'S, and it survives here for
      // the same reason it survives on the gateway path's `aborted`/`error`
      // branch: pressing Stop mid-answer keeps the fragment rather than wiping
      // it. This catch serves BOTH adapters — the gateway one rejects here too
      // when a `chat.send` ack fails — but only the Hermes one ever reaches it
      // with a non-empty buffer, because on the gateway edition the socket's
      // own terminal event owns that buffer and every entry to `dispatchTurn`
      // clears it first. It used to clear and append nothing, so the same Stop
      // lost the reply on one edition and kept it on the other (TASK-721).
      // Read, clear, THEN append, all outside any updater, and before the
      // failure line below so the answer stays above it.
      //
      // `streamingEmailRefsText` first, not the raw buffer: `SENTINEL_RE`
      // anchors the whole string, so a Stop landing between `NO_REPLY` and an
      // `EMAIL:` line the reply had begun leaves a value that is no longer
      // recognisable as a sentinel — and it would be appended verbatim and
      // minted into an email card off text the bubble never showed. The
      // gateway path asks the same question the same way.
      //
      // Stored RAW, without the `splitAssistantMedia` the full-screen chat's
      // abort branch applies: a `MEDIA:` line is something the Hermes route
      // ADDS when it settles a turn, so an interrupted stream has not got one.
      // What an interrupted Hermes answer can carry is prose naming a file it
      // just wrote, which the settle path's own clean-up handles and which no
      // split here would improve.
      const kept = dropUnfinishedDirective(streamingRef.current)
      applyStreaming('')
      const keptShown = Boolean(kept.trim()) && !isSentinel(streamingEmailRefsText(kept))
      if (keptShown) {
        setMessages(prev => [...prev, { role: 'assistant', text: kept, timestamp: Date.now() }])
      }
      // An answer the stream already spoke stays with what was kept of it.
      endStreamedSpeechRef.current(idempotencyKey, keptShown ? kept : null)
      clearToolCalls()
      // The agent is no longer parked on anything, so neither is the customer.
      // A card outliving its turn is a control with nowhere to post to.
      clearClarifies()
      // A turn that failed may still have queued mail before it did. The
      // drafts are on disk either way, so the card is offered on this path too
      // rather than only on the happy one.
      void settleEmailDrafts()
      runIdRef.current = null
      if (!failure) {
        // The owner pressed Stop: say so under whatever was kept, so a
        // question with no answer does not read as a reply that got lost.
        // The Hermes route records the same marker in its transcript; the
        // gateway never took this one, so its marker is kept across the reads.
        setMessages(prev => [...prev, { ...stoppedMarker(), ...(caps.hasLiveConnection ? { failedRun: idempotencyKey } : {}) }])
        return
      }
      if (interrupted) {
        setMessages(prev => [...prev, endedRunNote(idempotencyKey)])
        return
      }
      // The box's own chat-limit refusal is answered before the turn is
      // recorded anywhere, so no history read brings it back. Tagged with its
      // run, the read a harness without a live connection repeats every few
      // seconds carries it (`keepFailureNotes`) instead of dropping it, which
      // on Hermes took the notice off screen at once (TASK-2826). The trial's
      // "ClawBox AI is not ready, the message was not sent" is never recorded
      // either (the turn was held, never sent): tagged the same way.
      const neverSent = userChatLimitSentence(failure) || err instanceof TrialClawaiNotReadyError || again || isConnectionDrop(err)
      setMessages(prev => [...prev, {
        role: 'system',
        text: failure,
        timestamp: Date.now(),
        ...(neverSent ? { failedRun: idempotencyKey } : {}),
      }])
      // The gateway never acknowledged the turn: the conversation is busy
      // behind something else on the box (TASK-1158 — held for 40 minutes on a
      // real one). The sentence above says so; the same two choices a failed
      // restore offers go under it, so "start a new chat" is a button, not an
      // instruction to go and find one.
      if (unacknowledged) {
        setRestoreState({ key: keyAtSend, phase: 'failed', kind: 'busy' })
      }
      return
    }
    // Nothing was running after all — the turn ended between the history read
    // that saw it and the attach. Its answer is already in the transcript, and
    // the next read paints it; this run only has to end.
    if (result === null) {
      settleRun(keyAtSend)
      if (sessionKeyRef.current !== keyAtSend) return
      sendingRef.current = false
      setSending(false)
      applyStreaming('')
      clearToolCalls()
      clearClarifies()
      runIdRef.current = null
      return
    }
    // A harness that merely ACKNOWLEDGED the turn answers on its own event
    // stream; those handlers paint the reply and end the run.
    if (result.acknowledgedOnly) {
      ackedRunsRef.current.add(idempotencyKey)
      // It runs now: whatever the restart cut was an earlier try.
      if (!result.settled) restartedRunsRef.current.delete(idempotencyKey)
      // Sent again after a drop, and it had ended already: no event is coming,
      // and the conversation says how it ended.
      if (result.settled) {
        settleRun(keyAtSend)
        if (sessionKeyRef.current !== keyAtSend) return
        const run = { runId: idempotencyKey, key: keyAtSend, ended: true }
        cutOffRunRef.current = run
        // Unless a read ended it: its conversation may be on the next run by now.
        void loadHistory().then(() => { if (cutOffRunRef.current === run) endMissedRunRef.current(run) })
      }
      return
    }
    // What the conversation this turn belongs to is held to now. Noted for the
    // key it was SENT on, before the tab check below: the owner may be in
    // another tab by now, and this one's record must be right on their return.
    noteConversationModel(keyAtSend)
    // A COMMAND may have changed the model this box is configured to run —
    // `/model <id> --global` on Hermes writes config.yaml, which is the very
    // file the header reads. Without this the header kept the old name until
    // the next visibility change or the 60 s tick, and every message sent in
    // that window carried the stale model and switched the session back to it.
    // Fired here, where a harness that answers on the promise has FINISHED the
    // command; the gateway edition leaves above on `acknowledgedOnly` and is
    // covered by its own `onProvidersChanged` signal.
    //
    // A switch the harness deliberately kept to this conversation writes no
    // config and is not this call's to find — the route says that one in words,
    // beside the command's own output.
    if (isSlashCommandMessage(text)) void refreshChatModelState()
    settleRun(keyAtSend)
    // The reply belongs to a tab the owner has left. The box recorded it
    // before answering, so that tab replays it on return; here it only went
    // from busy to unread (settleRun).
    if (sessionKeyRef.current !== keyAtSend) return
    const hasMedia = (result.media?.length ?? 0) > 0 || (result.audio?.length ?? 0) > 0 || (result.files?.length ?? 0) > 0
    // The answer can already be on screen from the transcript: the route writes
    // it down and only then answers, so a followed turn that ended between the
    // read and the attach, and a tab the owner left and came back to inside
    // that window (TASK-2494), both read it before this promise settles. The
    // same answer twice under one question is a second reply the agent never
    // gave. Outside a follow only a text reply is skipped, so a picture or a
    // clip the settled turn carries is never lost to the bubble the read drew.
    setMessages(prev => (attach || !hasMedia) && answerAlreadyShown(prev, result.text) ? prev : [...prev, {
      role: 'assistant',
      // A reply that is nothing BUT a picture is still a real answer — don't
      // call it '(no response)'.
      text: result.text || (hasMedia ? '' : '(no response)'),
      timestamp: Date.now(),
      images: [...(result.media ?? [])],
      audio: boundedAudio([...(result.audio ?? [])]),
      // A document the reply named: its download card, the same one the transcript replays.
      ...(result.files?.length ? { files: [...result.files] } : {}),
      // Beside the answer, never folded into it — the live bubble and the one
      // replayed from the transcript have to be the same bubble.
      ...(result.reasoning ? { reasoning: result.reasoning } : {}),
      ...(result.toolCalls?.length ? { toolCalls: [...result.toolCalls] } : {}),
      // What answered, as the harness recorded it — kept on the message so the
      // live bubble and the one replayed from the transcript say the same.
      ...(result.model ? { model: result.model } : {}),
      ...(result.provider ? { provider: result.provider } : {}),
    }])
    // Hermes settles the turn here, so its fallback is said here too (TASK-2522).
    const fallbackNote = describeFallbackReply(result.fallback ?? {})
    if (fallbackNote) setMessages(prev => [...prev, { role: 'system', text: fallbackNote, timestamp: Date.now(), failedRun: idempotencyKey }])
    // Spoken back when a spoken question started this run.
    void maybeSpeakReplyRef.current(idempotencyKey, result.text || '', boundedAudio([...(result.audio ?? [])]))
    // Pair the synchronous guard with the state on EVERY completion path, not
    // just the failing one: the drain effect and both send handlers decide from
    // `sendingRef`, so a reply that lands whole and forgets to clear it leaves
    // the queue permanently parked (TASK-517).
    sendingRef.current = false
    setSending(false)
    applyStreaming('')
    // The live pills have done their job. The finished message carries the
    // agent's OWN record of the steps (`result.toolCalls`) and renders it as
    // summary chips, so leaving the running ones up would show the same turn's
    // tools twice — once as a guess from the wire, once as the record.
    clearToolCalls()
    // Same reason as the failure path: the turn is over, so any question it was
    // parked on is over too.
    clearClarifies()
    // The turn is done and anything it wanted to post is now waiting. This is
    // where the batch card appears.
    void settleEmailDrafts()
    runIdRef.current = null
    if (result.text && !isSentinel(result.text)) setFinishedTurn({ sessionKey: keyAtSend, answerId: String(result.answeredAt ?? '') })
  }, [adapter, applyToolEvent, nudgeCodingAgent, refreshCodingAgent, nudgeClawdleCards, clearToolCalls, clearClarifies, settleEmailDrafts, settleRun, applyStreaming, refreshChatModelState, noteConversationModel, loadHistory, roleTabIdentity, endedRunNote])
  useEffect(() => { dispatchTurnRef.current = dispatchTurn }, [dispatchTurn])

  // End a run whose last event this chat missed. `last` is whose word the
  // transcript ends with: its answer is there, or — the box went down
  // mid-reply — what had already been streamed stays on screen.
  const endMissedRun = useCallback((run: CutOffRun, last?: ChatMessage['role']) => {
    settleRun(run.key)
    if (runIdRef.current !== run.runId) return
    const kept = keptReply(streamingRef.current)
    // A gateway keeps no line of a turn that ended without an answer: this chat says it.
    if (caps.hasLiveConnection && (last || run.ended)) {
      setMessages(prev => withMissedTurnEnd<ChatMessage>(prev, kept, endedRunNote(run.runId), restartedRunsRef.current.has(run.runId)))
    } else if (last !== 'assistant' && kept) setMessages(prev => [...prev, kept])
    // Hermes answers within the turn: a question it left without a word has lost its reply.
    if (last === 'user' && run.ended && !caps.hasLiveConnection) {
      setMessages(prev => [...prev, { role: 'system', text: describeChatFailure(CUT_OFF_REPLY, undefined, failureWordsRef.current), timestamp: Date.now(), failedRun: run.runId }])
    }
    sendingRef.current = false
    setSending(false)
    applyStreaming('')
    clearToolCalls()
    clearClarifies()
    void settleEmailDrafts()
    runIdRef.current = null
  }, [caps, settleRun, applyStreaming, clearToolCalls, clearClarifies, settleEmailDrafts, endedRunNote])
  useEffect(() => { endMissedRunRef.current = endMissedRun }, [endMissedRun])

  // Follow a turn the box is still running for the conversation on screen
  // (TASK-2117). On Hermes a turn belongs to the box, not to the request that
  // sent it, so a reload no longer stops it — but the reloaded page has no
  // promise to wait on. This gives it one: the same run state `startRun` sets
  // (thinking, Stop, a composer that queues), fed by `attachLiveTurn`, which
  // replays what the turn has said so far and then streams the rest.
  //
  // Only while this page has no run of its own on this conversation: a run it
  // started, or a tab it came back to whose run is still going, is already
  // being followed, and a second follower would paint the answer twice.
  const attachTurn = useCallback((key: string) => {
    if (!adapter.attachLiveTurn) return
    if (sendingRef.current || sessionKeyRef.current !== key) return
    const runKey = uuid()
    sendingRef.current = true
    setSending(true)
    applyStreaming('')
    runIdRef.current = runKey
    // Neither spoken nor typed HERE, so nothing of the reply is owed aloud by
    // this page — on Hermes the clip is made inside the turn by its route.
    voiceTurnKeyRef.current = null
    askedTurnKeyRef.current = null
    void dispatchTurn('', [], runKey, true)
  }, [adapter, dispatchTurn, applyStreaming])
  useEffect(() => { attachTurnRef.current = attachTurn }, [attachTurn])

  const startRun = useCallback((text: string, sendAttachments: ChatAttachment[], origin: TurnOrigin = {}) => {
    // A role's tab whose role is gone sends nothing, whichever way the turn came (TASK-3711).
    if (roleGoneRef.current) return
    // On Local AI, a conversation too long for the local window holds the
    // message on its card for the owner's choice instead of starting a
    // minutes-long compaction on the box (TASK-2127).
    if (longChatRef.current.admitTurn(sessionKeyRef.current, { text, attachments: sendAttachments, voice: origin.voice, asked: origin.asked, background: origin.background })) return
    // The owner chose where to be by speaking here: an arrival still waiting on
    // the box must not move this turn — queued until the gateway answers — or
    // the owner into another conversation afterwards (TASK-1364).
    followPendingRef.current = false
    // Pictures and sound render in the bubble; everything else keeps its 📎 line, because
    // a document has nothing to show and a caption alone would refer to nothing.
    //
    // Tested on the STAGED PATH, not on the browser's MIME type, so that the
    // bubble drawn now and the one rebuilt from history after a refresh make
    // the same decision. Two different tests here would mean an image that is a
    // thumbnail until you reload and a filename afterwards.
    const images = sendAttachments.filter(a => isImageMedia(a.path)).map(a => mediaUrl(a.path))
    const audio = ownAudio(sendAttachments.map(a => a.path))
    const fileNames = sendAttachments
      .filter(a => !isImageMedia(a.path) && !isAudioMedia(a.path))
      .map(a => `📎 ${a.name}`)
      .join('\n')
    const displayText = [fileNames, text].filter(Boolean).join('\n')
    // Its id says so when nobody wrote it: no question for the person rides along in it.
    // A send asked again keeps the id it had, that mark included.
    const idempotencyKey = origin.runKey ?? `${origin.background ? DESKTOP_OWN_TURN : ''}${uuid()}`
    // Stamped onto the bubble, not just sent with the request: it is how the
    // reconcile recognises the server's copy of this exact turn. Text cannot
    // do that job here — `displayText` carries the 📎 filenames while the
    // gateway stores and returns the prompt alone.
    setMessages(prev => [...prev, { role: 'user', text: displayText, timestamp: Date.now(), idempotencyKey, images, ...(audio.length ? { audio } : {}) }])
    sendingRef.current = true
    setSending(true)
    applyStreaming('')
    runIdRef.current = idempotencyKey
    // A spoken question is answered aloud: remember which run it is, so the
    // reply that closes THIS run is the one spoken (see maybeSpeakReply).
    voiceTurnKeyRef.current = origin.voice ? idempotencyKey : null
    // Spoken or typed, the OWNER asked this one — which is what earns the reply
    // a clip on a box where the chat is the one that speaks.
    askedTurnKeyRef.current = origin.asked ? idempotencyKey : null
    // The earliest moment the box can know a clip is coming, and the same
    // fire-and-forget the microphone already sends for the same reason:
    // Kokoro's server stops itself after five idle minutes, and a reply asked
    // for cold waits out a 13-19 s model load — usually long enough for the
    // chain to give up on the box and answer in the cloud voice instead, which
    // is billed per character. The agent's own turn is the loading time. Only
    // where the chat is the one that will ask (`spokenReplyTrigger: 'chat'`);
    // on Hermes the reply's clip is made inside the turn by its chat route.
    if (origin.asked && voiceAutoReplyRef.current && spokenReplyTriggerRef.current === 'chat') {
      void fetch('/setup-api/tts/warm', { method: 'POST' }).catch(() => { /* the clip cold-starts */ })
    }
    // Queue only where there is a connection that can be down. A harness with
    // no socket is never "not connected yet", so parking its turns would hold
    // them forever waiting for a status change that has already happened.
    // One that lost the box itself is away like any other.
    if ((caps.hasLiveConnection && status !== 'connected') || away) {
      pendingSendsRef.current.push({
        text, attachments: sendAttachments, idempotencyKey,
        ...(everConnected ? { sessionKey: sessionKeyRef.current, role: roleTabIdentity(sessionKeyRef.current) } : {}),
      })
      return
    }
    void dispatchTurn(text, sendAttachments, idempotencyKey)
  }, [caps, status, away, everConnected, dispatchTurn, applyStreaming, roleTabIdentity])

  // Send a line the UI composed itself — a voice transcript, or the question
  // that follows a skill change. Both can arrive while the agent is already
  // answering, and starting a second turn on top of a live one makes the chat
  // report the first as finished while it is still running, so they take the
  // same queue a typed message would.
  const holdSends = queueHeld && caps.canListHistory
  const enqueueRun = useCallback((text: string, origin: TurnOrigin = {}) => {
    const trimmed = text.trim()
    if (!trimmed) return
    // Sent now or queued behind the running turn, it is shown at the bottom
    // and the reply to it followed — not when the queue drains it later, by
    // which time the owner may have scrolled up to read.
    scrollToBottom()
    // Decide from the refs, not the render-time `sending`: this can run in the
    // window between "previous turn finished" committing and the drain's next
    // run committing, where the closure still says idle while a run is already
    // in flight — starting here would double-start (TASK-517). A non-empty
    // queue also forces enqueueing, or this send would jump the line. So does
    // an open question, which would take this text as its answer, and one being
    // taken back, whose turn has not ended yet.
    if (holdSends || sending || sendingRef.current || queuedSendsRef.current.length > 0 || openQuestion || withdrawingKeysRef.current.has(sessionKeyRef.current)) {
      setQueuedSends(prev => {
        const next = [...prev, { id: uuid(), text: trimmed, attachments: [], ...origin }]
        return next.length > MAX_QUEUED_SENDS ? next.slice(next.length - MAX_QUEUED_SENDS) : next
      })
      return
    }
    startRun(trimmed, [], origin)
  }, [holdSends, sending, openQuestion, startRun, scrollToBottom])

  // The owner's own words, spoken — both flags, and the only caller that sets
  // either. The UI's own lines (a skill change, and the two window events that
  // push straight onto the queue) set neither.
  const sendVoiceTranscript = useCallback((text: string) => enqueueRun(text, { voice: true, asked: true }), [enqueueRun])
  useEffect(() => {
    sendVoiceTranscriptRef.current = sendVoiceTranscript
  }, [sendVoiceTranscript])

  // The skill-change handler lives in a mount-once effect and cannot close over
  // `enqueueRun`, which is rebuilt whenever a turn starts or ends. Same ref
  // trick `resetSessionRef` uses a few hundred lines up — and it has to be a
  // ref rather than a dependency, because the value it needs to see is the
  // CURRENT `sending`.
  const enqueueRunRef = useRef(enqueueRun)
  useEffect(() => { enqueueRunRef.current = enqueueRun }, [enqueueRun])

  /**
   * Draw the composer's text, on a harness whose agent cannot.
   *
   * The whole feature the customer sees, and it is short because the decisions
   * are elsewhere: whether to offer it at all is `imageGenerationTrigger`, and
   * where the picture comes from is the adapter's. What is left here is what
   * this component has always owned — putting the exchange on screen.
   *
   * The prompt is drawn as a user bubble before the call so the wait has
   * something to sit under, and the box records the same two lines in the
   * durable transcript, so closing the tab mid-generation still leaves the
   * picture waiting on the next visit.
   */
  const generatePicture = useCallback(async () => {
    const prompt = input.trim()
    // Re-entry is decided from the ref, not from `drawing`: a second click can
    // land in the window before the state commit, and two generations would be
    // two charges against the customer's daily allowance for one intent.
    //
    // PER CONVERSATION, not per popup: two tabs are two intents and may each
    // buy a picture, which is a real change to what a burst of clicking can
    // spend — nothing on the box refuses the second request, and the only
    // back-stop is the plan's daily allowance (a 429 the chat words). It is
    // the right UI model, and it is the owner's call to make: see the PR body.
    // The tab that asked, so the wait is shown where it belongs and a second
    // click on THIS tab is refused while another conversation may still ask.
    const tabAtSend = activeTabKeyRef.current
    if (!prompt || drawingRef.current.has(tabAtSend)) return
    // The conversation that asked. A generation takes 15-40 seconds and the
    // route records it under this key, so a tab switch mid-wait must not paint
    // the picture into whichever conversation is on screen when it lands —
    // the same rule `dispatchTurn` and `loadHistory` already follow.
    const keyAtSend = sessionKeyRef.current
    setInput('')
    scrollToBottom()
    const controller = new AbortController()
    drawingRef.current.set(tabAtSend, controller)
    syncDrawingTabs()
    setMessages(prev => [...prev, { role: 'user', text: prompt, timestamp: Date.now() }])
    try {
      const { media } = await adapter.generateImage(prompt, controller.signal)
      // It is in the transcript either way, so the tab it belongs to replays it.
      if (sessionKeyRef.current !== keyAtSend) return
      setMessages(prev => [...prev, {
        role: 'assistant',
        // A picture with no caption is the whole reply here — there is no model
        // writing one, so '(no response)' would be describing the absence of
        // something nobody asked for.
        text: '',
        timestamp: Date.now(),
        images: [...media],
      }])
    } catch (err) {
      // Stopping is not failing, and must not leave a red bubble behind.
      if (err instanceof HarnessError && err.code === 'aborted') return
      // Nor does a failure belong in a conversation that did not ask.
      if (sessionKeyRef.current !== keyAtSend) return
      setMessages(prev => [...prev, {
        role: 'system',
        // The same leak rules a failed turn goes through. Everything this path
        // can report was written by us for a customer, but the layers under it
        // are a proxy and a filesystem, and both quote what they were handed.
        text: describeImageFailure(err instanceof Error ? err.message : undefined),
        timestamp: Date.now(),
      }])
    } finally {
      // Only ever clear our OWN entry: a generation that settles must not take
      // down one this tab started after it.
      if (drawingRef.current.get(tabAtSend) === controller) {
        drawingRef.current.delete(tabAtSend)
        syncDrawingTabs()
      }
    }
  }, [input, adapter, syncDrawingTabs, scrollToBottom])

  // A wait nobody is watching is a paid generation still running. Closing the
  // popup ends it, the same way it drops the agent's image wait just above —
  // and so does UNMOUNTING while open, which the `isOpen` branch alone never
  // saw: an effect keyed on it only fires when the flag changes, so a popup
  // taken off the page mid-generation left the request running and billed.
  // The controllers take themselves out of the map in `generatePicture`'s
  // `finally`, which runs whether the request was aborted or not.
  useEffect(() => {
    const abortAll = () => {
      for (const controller of drawingRef.current.values()) controller.abort()
    }
    if (isOpen) return abortAll
    abortAll()
  }, [isOpen])

  const sendMessage = useCallback(() => {
    const text = input.trim()
    if (!text && attachments.length === 0) return
    // An uninstalled role's tab: the words stay in the composer, nothing goes out.
    if (roleGoneRef.current) return
    // The owner's own words: shown, and the reply followed — see enqueueRun.
    scrollToBottom()
    // A new prompt: the reply still speaking stops. Its text and its clip stay
    // on the bubble, to be played again from the start.
    stopSpokenReply()
    const currentAttachments = [...attachments]
    setInput('')
    setAttachments([])
    setAttachmentError(null)
    // Same ref-based decision as enqueueRun, for the same reason: an Enter can
    // land while the drain is mid-handoff and the closure still says idle.
    // A queued turn keeps its thumbnails: its chip shows them until it leaves
    // the queue, and the queue releases them then (see queuedPreviewUrlsRef).
    if (holdSends || sending || sendingRef.current || queuedSendsRef.current.length > 0 || openQuestion || withdrawingKeysRef.current.has(sessionKeyRef.current)) {
      // Cap to bound memory; dropping the oldest matches "newest is freshest".
      setQueuedSends(prev => {
        const next = [...prev, { id: uuid(), text, attachments: currentAttachments, asked: true }]
        return next.length > MAX_QUEUED_SENDS ? next.slice(next.length - MAX_QUEUED_SENDS) : next
      })
      return
    }
    // Sent now: the composer strip that drew these thumbnails is empty, and
    // the pending copies are read for `name` and `path` alone.
    revokePreviews(currentAttachments)
    startRun(text, currentAttachments, { asked: true })
  }, [input, holdSends, sending, openQuestion, attachments, startRun, scrollToBottom])

  // A message is waiting and the agent is parked on a question: take the
  // question back and end its turn, so the drain below sends the message as a
  // turn of its own (TASK-3977). Whatever way it was queued, before the card
  // came or after, except a `background` line, which waits for the answer.
  // Refused, the card stays answerable and the message queued.
  useEffect(() => {
    if (status !== 'connected') { withdrawTriedRef.current = ''; return }
    const key = sessionKeyRef.current
    const newest = queuedSends.filter(q => !q.background).at(-1)
    // Nothing goes out of a tab whose role is gone, so its question stands too.
    if (!openQuestion || openQuestion.busy || !newest || goneRole || withdrawingKeysRef.current.has(key)) return
    const { id } = openQuestion
    const attempt = `${id}:${newest.id}`
    if (withdrawTriedRef.current === attempt) return
    withdrawTriedRef.current = attempt
    withdrawingKeysRef.current.add(key)
    setQuestions(prev => markQuestionBusy(prev, id))
    void withdrawQuestion(wsRequest, openQuestion, key).then(() => null, (err: unknown) => (err instanceof Error ? err : new Error('failed'))).then((refusal) => {
      withdrawingKeysRef.current.delete(key)
      setQuestions(prev => (refusal ? questionsAfterResolve(prev, id, refusal) : prev.filter(card => card.id !== id)))
    })
  }, [status, openQuestion, queuedSends, wsRequest, goneRole])

  useEffect(() => {
    // sendingRef guards the commit-lag case: a send that started between this
    // commit and now (stale-window Enter) is invisible to the `sending` state
    // this effect closed over, and draining on top of it would double-start.
    // A role's tab whose role is gone sends nothing: its queue stays, to call off or for the role's return.
    if (holdSends || sending || sendingRef.current || queuedSends.length === 0 || goneRole) return
    // Not into an open question, nor before the turn it parked has ended.
    if (openQuestion || withdrawingKeysRef.current.has(sessionKeyRef.current)) return
    const [next, ...rest] = queuedSends
    // Nobody pressed Send on it: it waits out a reconnect until the open questions are read again.
    if (next.background && caps.hasLiveConnection && (status !== 'connected' || !questionsRead)) return
    setQueuedSends(rest)
    startRun(next.text, next.attachments, { voice: next.voice === true, asked: next.asked === true, background: next.background === true, runKey: next.runKey })
  }, [holdSends, sending, queuedSends, questions, openQuestion, startRun, goneRole, caps.hasLiveConnection, status, questionsRead])

  const cancelQueuedSend = useCallback((id: string) => {
    setQueuedSends(prev => prev.filter(q => q.id !== id))
  }, [])

  // The object URLs behind queued chips' thumbnails. One goes when no queued
  // turn holds it any more — drained, cancelled with ×, pushed out by the cap —
  // and none parked with another tab does either; the rest go on unmount.
  const queuedPreviewUrlsRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const live = new Set<string>()
    const hold = (list: QueuedSend[]) => {
      for (const q of list) for (const a of q.attachments) if (a.previewUrl) live.add(a.previewUrl)
    }
    hold(queuedSends)
    // The tab on screen's own stash entry is a stale copy of `queuedSends`.
    for (const [key, stash] of tabStashRef.current) if (key !== sessionKeyRef.current) hold(stash.queuedSends)
    releaseOwnPreviews([...queuedPreviewUrlsRef.current].filter(url => !live.has(url)).map(previewUrl => ({ previewUrl })), previewOwner)
    queuedPreviewUrlsRef.current = live
  }, [queuedSends, droppedStashes, previewOwner])
  useEffect(() => () => {
    releaseOwnPreviews([...queuedPreviewUrlsRef.current].map(previewUrl => ({ previewUrl })), previewOwner)
  }, [previewOwner])

  // Fix-My-Error: queue an investigation prompt for the agent. Mark the
  // auto-greet as already done so loadHistory doesn't race the user's
  // fix-error prompt with a stray "hi".
  useEffect(() => {
    // Every hand-off below is the main chat's: a tab's own window would act on it a second time.
    if (pinned) return
    const handler = (e: Event) => {
      const ctx = (e as CustomEvent<FixErrorContext>).detail
      if (!ctx?.message) return
      greetedRef.current = true
      setQueuedSends(prev => [...prev, { id: uuid(), text: buildFixErrorPrompt(ctx), attachments: [] }])
      // Asked for from elsewhere on the desktop: the owner is not reading here.
      scrollToBottom()
    }
    window.addEventListener(FIX_ERROR_EVENT, handler)
    return () => window.removeEventListener(FIX_ERROR_EVENT, handler)
  }, [scrollToBottom, pinned])

  // Asked for from elsewhere on the desktop: shown at the bottom, where its reply comes.
  const keepMessage = useKeptMessage({
    // An open question stands: only the person's own Send takes it back.
    ready: harnessLoaded && status === 'connected' && goneRole === null && !openQuestion && (questionsRead || !caps.hasLiveConnection),
    opening: goneRole === null && (!harnessLoaded || (!everConnected && status === 'connecting') || (status === 'connected' && !questionsRead && caps.hasLiveConnection)),
    input,
    setInput,
    send: useCallback((text: string) => {
      setQueuedSends(prev => [...prev, { id: uuid(), text, attachments: [], background: true }])
      scrollToBottom()
    }, [scrollToBottom]),
  })

  // A message handed over by another app — the Coding Agent's New wizard —
  // goes through the SAME queue as a fix-error prompt, and for the same
  // reasons: the drain effect is the one send path, so the text is sent as
  // the owner's turn in order with anything they typed, and the greet is
  // marked done so loadHistory cannot race it with a stray "hi".
  useEffect(() => {
    if (pinned) return
    const handler = (e: Event) => {
      const { text, keep } = (e as CustomEvent<ChatMessageDetail>).detail ?? {}
      if (typeof text !== 'string' || !text.trim()) return
      greetedRef.current = true
      if (keep) return keepMessage(text.trim())
      setQueuedSends(prev => [...prev, { id: uuid(), text: text.trim(), attachments: [] }])
      scrollToBottom()
    }
    window.addEventListener(CHAT_MESSAGE_EVENT, handler)
    return () => window.removeEventListener(CHAT_MESSAGE_EVENT, handler)
  }, [scrollToBottom, pinned, keepMessage])

  // A DRAFT handed over by another app — the Coding Agent run page's "Message
  // in chat" — lands in the composer and nowhere else: nothing is queued, nothing
  // is sent, the owner finishes the sentence and presses Send themselves. The
  // caret goes to the end so they can type straight on; a draft over words
  // already in the box replaces them, since the hand-off is what they just asked
  // for. page.tsx opens the popup on the same event.
  useEffect(() => {
    if (pinned) return
    const handler = (e: Event) => {
      const draft = (e as CustomEvent<OpenChatDetail>).detail?.draft
      if (typeof draft !== 'string' || !draft) return
      setInput(draft)
      setTimeout(() => {
        const el = inputRef.current
        if (!el) return
        el.focus()
        try { el.setSelectionRange(draft.length, draft.length) } catch { /* a textarea mid-remount */ }
      }, 50)
    }
    window.addEventListener(OPEN_CHAT_EVENT, handler)
    return () => window.removeEventListener(OPEN_CHAT_EVENT, handler)
  }, [pinned])

  // A FILE handed over by another app — Clawdle's Ask in chat, already staged
  // on the box — joins the composer's attachments, UNSENT, with the composer
  // focused for the owner's question. A harness that cannot look at pictures
  // says so instead (the composer's own refusal line). page.tsx opens the
  // popup on the same event.
  useEffect(() => {
    if (pinned) return
    const handler = (e: Event) => {
      const file = (e as CustomEvent<ChatAttachDetail>).detail
      if (!file || typeof file.path !== 'string' || !file.path) return
      const picture = file.type.startsWith('image/')
      if (picture ? !caps.canAttachImages : !caps.canAttachDocuments) {
        setAttachmentError({ reason: picture ? 'noPictures' : 'imagesOnly', detail: null, file: file.name })
      } else {
        setAttachmentError(null)
        // Made outside the updater: React may run that twice, and a URL from the discarded run is never revoked.
        const previewUrl = file.preview ? createPreviewUrl(file.preview) : undefined
        setAttachments(prev => [...prev, { name: file.name, path: file.path, type: file.type, previewUrl }])
      }
      setTimeout(() => inputRef.current?.focus(), 50)
    }
    window.addEventListener(CHAT_ATTACH_EVENT, handler)
    return () => window.removeEventListener(CHAT_ATTACH_EVENT, handler)
  }, [caps.canAttachImages, caps.canAttachDocuments, pinned])

  // Drain queued sends on connect; flush them as system errors on error
  // so messages don't sit forever in a ref the user has no way to see.
  // Sequential dispatch preserves user-typed order on the gateway.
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
      // In order within a conversation; another one does not wait for its answers.
      for (const key of new Set(queue.map(q => q.sessionKey))) {
        void (async () => {
          for (const q of queue) {
            if (q.sessionKey === key) await dispatchTurn(q.text, q.attachments, q.idempotencyKey, false, q)
          }
        })()
      }
    } else if (status === 'error' && !retryAhead && pendingSendsRef.current.length > 0) {
      const dropped = pendingSendsRef.current.length
      const ended = pendingSendsRef.current.some(q => q.idempotencyKey === runIdRef.current)
      pendingSendsRef.current = []
      // The one on screen is waiting for no answer any more.
      if (ended) {
        sendingRef.current = false
        setSending(false)
        runIdRef.current = null
      }
      setMessages(msgs => [...msgs, {
        role: 'system',
        text: undeliveredText(dropped),
        timestamp: Date.now(),
      }])
    }
  }, [status, retryAhead, heldSends, dispatchTurn, adapter, caps])

  // Abort generation
  const abort = useCallback(async () => {
    // Bound to onClick, which drops the returned promise — so a rejection here
    // surfaces as an unhandled rejection rather than as anything the user can
    // act on. Stop is best-effort by design: a turn that could not be called
    // back finishes on its own, and a red banner about the Stop button would
    // tell the customer nothing they can do.
    //
    // With short spoken answers the turn can already be TALKING — its answer
    // is spoken before the reply has finished streaming — and the voice is
    // part of what the owner is stopping, whether it is sounding yet or still
    // being made (an unnamed stop also keeps a queued one from starting).
    if (runIdRef.current && streamedSpeechRef.current?.runKey === runIdRef.current) stopSpokenReply()
    // A send still waiting for the gateway to finish starting is not sent at all.
    startingWaitsRef.current.get(sessionKeyRef.current)?.abort()
    // Nor is one held for the connection. A turn the box may be running already
    // is stopped here now, and there once it can be told.
    const runId = runIdRef.current
    const held = pendingSendsRef.current.find(q => q.idempotencyKey === runId)
    if (runId && (held || ((away || retryAhead) && ackedRunsRef.current.has(runId)))) {
      pendingSendsRef.current = pendingSendsRef.current.filter(q => q !== held)
      const key = sessionKeyRef.current
      if (!held || held.sent) stoppedAwayRef.current.set(runId, key)
      endMissedRunRef.current({ runId, key })
      setMessages(prev => [...prev, { ...stoppedMarker(), ...(held && caps.hasLiveConnection ? { failedRun: runId } : {}) }])
      return
    }
    try {
      await adapter.abortTurn()
    } catch (err) {
      console.warn('[chat] abort failed:', err)
    }
  }, [adapter, away, caps, retryAhead])

  // `provider` is the UI id of the ROW the pick came from, and it is the only
  // thing that can say a `openai/<id>` pick is the ChatGPT subscription rather
  // than the API key: on a box holding both credentials the two rows offer the
  // same reference, and the server cannot tell them apart from the model alone.
  const switchChatModel = useCallback(async (target: { model: string; label: string; provider?: string | null; automatic?: boolean }): Promise<boolean> => {
    if (switchingModel || (!target.automatic && chatModelState?.activeModel === target.model)) return false
    setSwitchingModel(true)
    setErrorMsg('')
    try {
      const postModel = () => fetch('/setup-api/chat/model', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: target.model,
          ...(target.provider ? { provider: target.provider } : {}),
          // The box's own recovery is not the owner choosing this model, and
          // the server must not remember it as one (TASK-713).
          ...(target.automatic ? { automatic: true } : {}),
        }),
      })
      let res = await postModel()
      let data = await res.json()
      // The box was writing its config somewhere else while this write ran, and
      // the server's own retries did not outlast it. That is what the first
      // screen after setup looks like: this switch is the chat normalizing the
      // ClawBox AI alias as the desktop paints, against a gateway still
      // restarting from the ClawBox AI connect. The whole request is sent once
      // more — a fresh POST re-reads the config from disk, which is the only
      // thing that makes the retry meaningful — and only a second conflict is
      // worth a word to the owner.
      if (isConfigBusyPayload(data)) {
        await new Promise(resolve => setTimeout(resolve, CONFIG_BUSY_RETRY_DELAY_MS))
        res = await postModel()
        data = await res.json()
      }
      if (isConfigBusyPayload(data)) {
        setMessages(prev => [...prev, {
          role: 'system',
          text: t('chat.modelSwitchBusy'),
          timestamp: Date.now(),
        }])
        // The owner's own pick gets its answer in sight; a switch the chat made
        // by itself moves nobody.
        if (!target.automatic) scrollToBottom()
        return false
      }
      // 502 WITH a warning = the model IS written and the route returned the new
      // state; only the gateway has not finished coming back. Throwing there
      // would revert the dropdown to a model the box is no longer configured
      // for, skip the reconnect, and print a generic failure over a switch that
      // succeeded — the exact false failure the route's 502 exists to avoid.
      // `warning` is required, not just the status, so a 502 from anywhere else
      // (a proxy, cloudflared) stays the error it is.
      const gatewayPending = res.status === 502 && typeof data.warning === 'string' && data.warning
      if (!res.ok && !gatewayPending) throw new Error(data.error || 'Failed to switch chat model')
      if (gatewayPending) {
        setMessages(prev => [...prev, {
          role: 'system',
          text: data.warning,
          timestamp: Date.now(),
        }])
        if (!target.automatic) scrollToBottom()
      }

      setChatModelState(data as ChatModelState)
      pendingModelSwitchResetRef.current = target
      skillInstalledRef.current = true
      reloadReasonRef.current = 'provider'
      setReloadingSkill(true)
      setReloadProgress(0)
      retryCountRef.current = 0
      startReloadProgressTimer()
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        try { wsRef.current.close() } catch { /* ignore */ }
      }
      connect()
      return true
    } catch (err) {
      // Whatever reaches here is NOT the config conflict: `isConfigBusyPayload`
      // claims that body above — by its code and, for a server that predates
      // the code, by the CLI's own wording — so the sentence this fix exists to
      // remove can no longer be thrown as `data.error` and relayed from here.
      // Says what did not happen before why: the route's refusal names the
      // provider and what the box is missing (TASK-2055), and a bare "Error:"
      // over it left the owner unsure whether the chat had moved at all.
      setMessages(prev => [...prev, {
        role: 'system',
        text: `Could not switch the chat to ${target.label}. ${err instanceof Error ? err.message : 'The switch failed.'}`,
        timestamp: Date.now(),
      }])
      return false
    } finally {
      setSwitchingModel(false)
    }
  }, [chatModelState, connect, switchingModel, t, scrollToBottom])

  // The old Pro and Flash aliases now serve the same Flash model. Move a
  // saved chat choice to the Flash alias once, without clearing its history.
  // Remember failed attempts until the model changes or chat reopens, so a
  // failed request cannot become a render-triggered retry loop.
  // The OWNER's chat only, and only once /users/me has SAID it is the owner:
  // the model is the whole box's, and another user's first desktop load moving
  // it moved the owner's chat with it (the server refuses them as well —
  // src/lib/non-owner-scope.ts). An answer that could not be had is not one.
  const viewer = useSettledSessionUser()
  const ownerConfirmed = viewer?.isOwner === true
  // "Call your assistant" (ChatCall.tsx): the button, the call's own view and
  // the cards calls leave behind. The call reads the socket by itself, before
  // the filters above drop what belongs to another tab.
  const chatCall = useChatCall({
    mayCall: mayCallFrom(viewer, chatUser),
    isOwner: ownerConfirmed && chatUser === null,
    ready: isOpen && harnessLoaded && status === 'connected',
    activeKey: activeTabKey ?? mainSessionKey,
    messages,
    adapter,
    answersRequests: !pinned,
    open: isOpen,
    sessionKey: () => sessionKeyRef.current,
    isMain: (key) => key === mainSessionKeyRef.current,
    socket: () => wsRef.current,
    request: wsRequest,
    reload: () => { void loadHistory() },
    scrollToBottom,
    turnOptions: () => ({
      provider: hermesProviderRef.current,
      model: hermesModelRef.current,
      ...(hermesReasoningKnownRef.current ? { reasoning: hermesReasoningRef.current } : {}),
    }),
    openToAnswer: pinned ? undefined : dispatchOpenChat,
  })
  useEffect(() => { hangUpInRef.current = chatCall.hangUpIn }, [chatCall.hangUpIn])
  useEffect(() => { dropCallRequestRef.current = chatCall.dropRequest }, [chatCall.dropRequest])
  const flashModelAttemptRef = useRef<string | null>(null)
  useEffect(() => {
    if (!isOpen) {
      flashModelAttemptRef.current = null
      return
    }
    if (!ownerConfirmed) return
    if (!harnessLoaded || harnessId !== 'openclaw') return
    const active = chatModelState?.activeModel
    if (!isClawboxAiChat || (active === CLAWBOX_AI_CHAT_MODEL && !chatModelState?.needsFlashModelMigration)) {
      flashModelAttemptRef.current = null
      return
    }
    if (!active) return
    if (switchingModel || flashModelAttemptRef.current === active) return
    flashModelAttemptRef.current = active
    void switchChatModel({
      model: CLAWBOX_AI_CHAT_MODEL,
      label: CLAWBOX_AI_CHAT_MODEL_LABEL,
      automatic: true,
    })
  }, [isOpen, ownerConfirmed, harnessLoaded, harnessId, isClawboxAiChat, chatModelState?.activeModel, chatModelState?.needsFlashModelMigration, switchChatModel, switchingModel])

  const handleChatSourceChange = useCallback(async (optionId: string) => {
    const target = chatModelState?.options.find(option => option.id === optionId)
    if (!target) return

    if (!target.available || !target.model) {
      // A trial's ClawBox AI: nothing in Settings would help (TASK-3377).
      if (trialRef.current && target.provider === 'clawai') {
        setMessages(prev => [...prev, {
          role: 'system',
          text: `${target.label} is not ready on this trial ClawBox yet, and there is nothing to set up. Try it again in a few minutes.`,
          timestamp: Date.now(),
        }])
        return
      }
      // Settings is an app window like any other: on a phone it would open
      // under the full-screen chat. The note below is still there when the
      // owner comes back to the conversation.
      if (onOpenSettingsSection) openFromChat(() => onOpenSettingsSection(target.settingsSection))
      setMessages(prev => [...prev, {
        role: 'system',
        // A stale sign-in is not an absent one. The credential is on the box;
        // the installed OpenClaw simply cannot route the way it was filed, and
        // only a fresh sign-in re-files it. That reason is the ChatGPT row's
        // alone: a Claude row is greyed the same way when the gateway's store
        // holds a dead refresh marker for it (2026-10-10), and nothing about
        // that sign-in predates anything.
        text: target.reauthRequired
          ? isLegacyChatgptProvider(target.provider)
            ? `${target.label} needs you to sign in again — this box's sign-in predates the installed OpenClaw. Opened Settings so you can reconnect it.`
            : `${target.label} needs you to sign in again — this box's sign-in has stopped working. Opened Settings so you can reconnect it.`
          : `${target.label} is not configured. Opened Settings so you can set it up.`,
        timestamp: Date.now(),
      }])
      return
    }

    await switchChatModel({ model: target.model, label: target.label, provider: target.provider })
  }, [chatModelState, onOpenSettingsSection, openFromChat, switchChatModel])

  // A calm notice's two buttons (ChatNoticeActions): Settings → Providers, and
  // the one-click move to another provider the box has set up — through the
  // header picker's own switch, so the chat reconnects exactly as a pick there
  // does. Stable, so the memoised rows are not drawn again for them.
  const openProvidersFromNotice = useCallback(() => {
    if (onOpenSettingsSection) openFromChat(() => onOpenSettingsSection('ai'))
    else openProvidersSettings()
  }, [onOpenSettingsSection, openFromChat])
  // Through a ref: `switchChatModel` changes with the header's state, and a
  // new callback would draw every row of the transcript again.
  const switchChatModelRef = useRef(switchChatModel)
  useEffect(() => { switchChatModelRef.current = switchChatModel }, [switchChatModel])
  const switchFromNotice = useCallback((target: { model: string; label: string; provider: string | null }) => {
    void switchChatModelRef.current({ model: target.model, label: target.label, provider: target.provider })
  }, [])

  // Seed (or RE-seed) the Hermes header: which providers this device can
  // actually talk to, what it is configured to use, and its effort level. The
  // per-provider MODEL list is not fetched here — it comes from the scoped hook
  // above, which re-asks the server whenever the provider changes. Device
  // config is the floor; localStorage is the preference.
  //
  // Safe to re-run: every in-session choice is mirrored into localStorage by the
  // change* callbacks, and those prefs win here, so a re-sync preserves the
  // user's picks while picking up new credentials / a new device pairing.
  //
  // LATEST SEED WINS. Seeds overlap now that three call sites emit the
  // invalidation (a device login, an OAuth return and a Save can land within a
  // second of each other, and the mount seed can still be in flight when the
  // first event arrives). They all hit the same route, so a slower EARLIER
  // response can resolve last and reinstate the provider list, device model and
  // selection the newer one just replaced — the same "a stale provider wins"
  // failure the model pill guards against, reached through a different door.
  // Each seed therefore takes a generation, cancels the one it supersedes, and
  // writes only if it is still the newest when its answer lands.
  const seedGenerationRef = useRef(0)
  const seedControllerRef = useRef<AbortController | null>(null)
  // The pending "ask again, the box was still booting" timer, and the seed it
  // calls. A ref rather than a direct recursive call because `seedHermesHeader`
  // is a stable useCallback and cannot name itself.
  const seedRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const seedRef = useRef<(signal?: AbortSignal, attempt?: number) => Promise<void>>(async () => {})
  const clearSeedRetry = useCallback(() => {
    if (!seedRetryTimerRef.current) return
    clearTimeout(seedRetryTimerRef.current)
    seedRetryTimerRef.current = null
  }, [])
  // Whether anything is currently on offer in the header, read inside the seed
  // (a stable useCallback, so it cannot close over the state).
  const hermesProvidersRef = useRef<HermesChatProvider[]>([])
  useEffect(() => { hermesProvidersRef.current = hermesProviders }, [hermesProviders])

  const seedHermesHeader = useCallback(async (signal?: AbortSignal, attempt = 0) => {
    const generation = ++seedGenerationRef.current
    seedControllerRef.current?.abort()
    clearSeedRetry()
    const controller = new AbortController()
    seedControllerRef.current = controller
    // The caller's signal still cancels this seed (unmount, harness switch).
    const abortThis = () => controller.abort()
    if (signal?.aborted) abortThis()
    else signal?.addEventListener('abort', abortThis)
    // Ask again later, keeping what is on screen. True when one was booked.
    const retryLater = (): boolean => {
      if (attempt >= DEGRADED_RETRY_ATTEMPTS) return false
      if (controller.signal.aborted || generation !== seedGenerationRef.current) return false
      seedRetryTimerRef.current = setTimeout(
        () => { void seedRef.current(signal, attempt + 1) },
        degradedRetryDelayMs(attempt),
      )
      return true
    }
    try {
      const mRes = await fetch('/setup-api/hermes/models', { cache: 'no-store', signal: controller.signal })
      // A non-OK answer has no `providers` and no `stale` (the route's own 502
      // arm is `{ error }`), so without this it read as a LIVE empty catalogue
      // and unmounted the header outright.
      if (!mRes.ok) throw new Error(`HTTP ${mRes.status}`)
      const mData = await mRes.json() as {
        providers?: { id?: unknown; name?: unknown; authenticated?: unknown }[]
        provider?: unknown
        current?: unknown
        reasoning?: unknown
        stale?: unknown
        cloudProvidersHidden?: unknown
      }
      // `aborted` alone is not enough: a response can resolve before the abort
      // lands, and `json()` adds a second await for a newer seed to start in.
      if (controller.signal.aborted || generation !== seedGenerationRef.current) return
      // `stale` means the box could not reach its Hermes dashboard and answered
      // from the on-disk manifest instead — a file from the docs site that only
      // ever carries `openrouter` and `nous` and knows nothing about THIS
      // device's credentials. Its rows arrive `authenticated: null` ("the
      // source couldn't tell"), which the filter below keeps, so the header
      // used to offer two providers the box has no key for: on the settled box
      // both report `authenticated: false`, and picking one gives an empty
      // model list and a failing turn. That is the "OpenAI Codex / OpenRouter /
      // Nous Portal" header the owner photographed.
      //
      // So a degraded seed contributes NO rows. The device's own configured
      // provider is still added below — the CLI read behind it is a fact about
      // this box either way — and the retry at the end of this function goes
      // back for the real list.
      const degraded = mData?.stale === true
      // A degraded answer must never REPLACE a good one. The header is seeded
      // again on every providers-changed signal, so a key saved during a
      // dashboard blip used to collapse a live four-provider list to the one
      // configured provider and silently move the active provider off the
      // owner's pick — every turn in that window then ran on the device default.
      // Keep what is rendered and go back for the real list; only a header with
      // nothing on offer yet falls back to the device's own provider.
      if (degraded && hermesProvidersRef.current.length > 0) {
        // The setting is the box's own, not the dashboard's: a degraded answer
        // carries it too, so rows already on screen follow it while the
        // dashboard is away (src/lib/cloud-providers.ts).
        if (mData?.cloudProvidersHidden === true) {
          const kept = hermesProvidersRef.current.filter(p => isLocalAiProviderId(p.id))
          if (kept.length !== hermesProvidersRef.current.length) setHermesProviders(kept)
        }
        retryLater()
        return
      }
      const reported = !degraded && Array.isArray(mData?.providers) ? mData.providers : []
      // Offer only providers Hermes has credentials for (`authenticated:
      // false` rows would give an empty model list and a failing turn).
      // `null` means the source couldn't tell — keep those.
      const rows: HermesChatProvider[] = reported
        .filter(p => typeof p?.id === 'string' && p.id && p.authenticated !== false)
        // "Hide cloud AI providers" (src/lib/cloud-providers.ts): the box's
        // own AI only.
        .filter(p => mData?.cloudProvidersHidden !== true || isLocalAiProviderId(p.id))
        .map(p => ({
          id: p.id as string,
          name: typeof p.name === 'string' ? p.name : (p.id as string),
        }))
      const deviceProvider = typeof mData?.provider === 'string' ? mData.provider : ''
      const deviceModel = typeof mData?.current === 'string' ? mData.current : ''
      // The configured provider always belongs in the list even if Hermes
      // reports it unauthenticated — it is what this chat is running on,
      // so the header must be able to show it.
      // Not a cloud one while they are hidden: the header offers the box's own
      // AI alone, and falls back to its plain label without a row.
      if (deviceProvider && !rows.some(r => r.id === deviceProvider)
        && (mData?.cloudProvidersHidden !== true || isLocalAiProviderId(deviceProvider))) {
        rows.unshift({ id: deviceProvider, name: deviceProvider })
      }
      setHermesProviders(rows)
      setHermesDevice({ provider: deviceProvider, model: deviceModel })

      const prefs = readHermesChatPrefs()
      // A remembered provider only wins while it is still on offer.
      setHermesProvider(
        (prefs.provider && rows.some(r => r.id === prefs.provider) ? prefs.provider : '')
        || deviceProvider
        || rows[0]?.id
        || '',
      )
      if (prefs.models) setHermesPicks(prefs.models)
      const knownReasoning = prefs.reasoning
        ?? (isHermesReasoningLevel(mData?.reasoning) ? mData.reasoning : null)
      hermesReasoningKnownRef.current = knownReasoning !== null
      setHermesReasoning(knownReasoning ?? HERMES_REASONING_DEFAULT)

      // Go back for the real list, with backoff — the same loop the scoped hook
      // runs, and the same one #587 gave the OpenClaw picker for `warming`.
      // Without it a chat opened during the ~11-12 s the Hermes dashboard needs
      // to come up after a reboot kept the placeholder for the whole session.
      if (degraded) retryLater()
    } catch {
      // A dropped connection is the same news as a degraded body, and it is the
      // shape the reported incident took: the box restarted three times inside
      // four minutes, so the seeds in that window were rejections and 502s.
      // Without this the header fell back to a plain label for the session.
      retryLater()
    }
    finally {
      signal?.removeEventListener('abort', abortThis)
      if (seedControllerRef.current === controller) seedControllerRef.current = null
    }
  }, [clearSeedRetry])
  useEffect(() => { seedRef.current = seedHermesHeader }, [seedHermesHeader])

  // Seed the Hermes header once the harness is known. This is the one place
  // left that asks WHICH harness is running rather than what it can do, and
  // deliberately so: the header renders a different vendor's model catalogue,
  // which is a product fact about Hermes and not a capability of the box.
  useEffect(() => {
    if (harnessId !== 'hermes') return
    const controller = new AbortController()
    void seedHermesHeader(controller.signal)
    return () => {
      controller.abort()
      // A seed's retry is scheduled OUTSIDE any fetch, so aborting the signal
      // does not by itself cancel one that is already pending.
      clearSeedRetry()
    }
  }, [harnessId, seedHermesHeader, clearSeedRetry])

  // Re-seed when the settings panel changes the device's provider/model/tier or
  // adds a credential. Without this the header keeps naming the OLD provider
  // for the rest of the session — and a provider the user just connected never
  // reaches the picker at all. `hermesDevice` is also the sole basis for the
  // "safe to send --provider without -m" decision, so a stale copy either
  // blocks a legal turn or lets the route answer 409.
  //
  // This is the plain unscoped GET, which is what makes the invalidation cheap:
  // the per-provider model lists are NOT re-enumerated here, they stay with the
  // scoped hook above.
  //
  // The controller here only stops seeds once this effect is torn down; ORDER
  // between overlapping seeds is not its job (one controller shared by every
  // event could not do that anyway) and is handled by the generation guard in
  // `seedHermesHeader`.
  useEffect(() => {
    if (harnessId !== 'hermes') return
    const controller = new AbortController()
    const unsubscribe = onProvidersChanged(() => { void seedHermesHeader(controller.signal) })
    return () => {
      controller.abort()
      unsubscribe()
      clearSeedRetry()
    }
  }, [harnessId, seedHermesHeader, clearSeedRetry])

  // Pre-warm the transport on mount so opening chat is instant. Gated on the
  // harness resolving: connecting before that is what would open a gateway
  // socket on a box that runs no gateway.
  useEffect(() => {
    if (!harnessLoaded) return
    // No hello will name a main session on a harness with no live connection:
    // the box's own transcript store is the thread, and its tabs are files
    // beside it. Bound BEFORE the replay below reads it.
    if (!caps.hasLiveConnection) bindMainSession(defaultTranscriptKeyFor(chatUser ? { username: chatUser, isOwner: false } : null))
    void adapter.connect()
  }, [adapter, harnessLoaded, caps.hasLiveConnection, bindMainSession, chatUser])

  // Replay the stored conversation on a harness that has no handshake to hang
  // it on.
  //
  // The gateway path bootstraps its history from the moment auth resolves —
  // there IS a moment there, and the socket handler owns it. A harness with no
  // live connection has no such event: `connect()` resolves immediately, so the
  // only thing left that means "the user is looking at this now" is the surface
  // being mounted with a harness resolved. Without this the store is written on
  // every turn and read by nobody, and the refresh bug it exists to fix stays
  // exactly as it was.
  //
  // Once per resolved harness, not once per open: `greetedRef` makes the
  // auto-greet fire at most once anyway, and re-reading on every open would
  // fight the optimistic bubbles `loadHistory` reconciles against.
  const replayedRef = useRef(false)
  useEffect(() => {
    if (!harnessLoaded) return
    // Not while the popup is closed. This surface stays MOUNTED behind the
    // desktop, so "the harness resolved" is not the same as "the user is
    // looking at this" — and on an empty transcript the replay ends in the
    // auto-greet, which persisted a turn the owner never asked for, before
    // they had opened chat at all.
    if (!isOpen) return
    if (caps.hasLiveConnection || !caps.canListHistory) return
    if (replayedRef.current) return
    replayedRef.current = true
    // The same bounded restore the socket runs on its hello.
    void loadHistory({ restore: true })
  }, [harnessLoaded, isOpen, caps, loadHistory])
  // …again when the box is back after it was away, which no hello says here.
  const wasAwayRef = useRef(false)
  useEffect(() => {
    if (away) { wasAwayRef.current = true; return }
    if (!wasAwayRef.current || status !== 'connected') return
    wasAwayRef.current = false
    if (caps.hasLiveConnection || !caps.canListHistory || !replayedRef.current) return
    setRestoreState(null)
    void loadHistory({ restore: true })
  }, [away, status, caps, loadHistory])

  // …and keep it current while it is on screen (TASK-1364). The gateway pushes
  // every append to a session (`session.message`), so a turn sent from the
  // phone shows on the desktop as it lands; a harness with no live connection
  // pushes nothing, and the other device's turn stayed invisible here until a
  // reload. So it is re-read when the owner comes back to this window and on a
  // short tick while the chat is open and visible — never while this device's
  // own turn is in flight (its reply paints itself) or a restore is running,
  // and never before the first replay (the bubbles it reconciles are its own).
  useEffect(() => {
    if (!harnessLoaded || !isOpen || caps.hasLiveConnection || !caps.canListHistory) return
    // One read at a time: on a slow box the tick, a focus and a visibility
    // change can all land inside one read, and an older answer settling last
    // would paint over a newer transcript.
    let inFlight = false
    const read = (change?: { moved: boolean }) => {
      if (inFlight || document.visibilityState !== 'visible' || !replayedRef.current) return
      if (sendingRef.current || restoreAbortRef.current) return
      // The first conversation's auto-greet decides on its own read.
      if (caps.shouldOpenFirstConversation && !greetedRef.current) return
      inFlight = true
      return loadHistory({ change }).finally(() => { inFlight = false })
    }
    const refresh = () => { void read() }
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    // Slower while the transcript stands still, back to the base the moment
    // it moves (nextTranscriptRefreshMs, TASK-3060) — decided once the beat's
    // own read has answered, so the read that finds something new is
    // followed on the base beat, not on the slow one set before it.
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
  }, [harnessLoaded, isOpen, caps, loadHistory])

  // The read the suppressed pushes owe, paid once.
  //
  // Both push paths above (`session.message`, and the ack-only refetch) fold a
  // suppressed read into `historyCatchUpOwedRef` instead of spending it, so the
  // transcript can be stale by however many appends landed while the panel was
  // shut or the window was in the background. Nobody needs the intermediate
  // states: opening the panel or bringing the window forward is the first
  // moment the difference is visible, and ONE read then carries every append
  // that was skipped. `loadHistory` reconciles against what is on screen, so a
  // catch-up over an unchanged transcript paints nothing.
  //
  // Deliberately NOT gated on `caps.hasLiveConnection`: the ack-only refetch is
  // the gateway's, and a harness with no socket is covered by the refresh effect
  // above. Nor on `sendingRef`: a catch-up landing under this device's own turn
  // keeps its optimistic bubbles (`mergeRestoredTranscript`), which is exactly
  // what an ordinary refetch does.
  useEffect(() => {
    if (!isOpen || !caps.canListHistory) return
    const catchUp = () => {
      if (!historyCatchUpOwedRef.current) return
      // Re-owed, not lost: a hidden window and a shut panel are both temporary.
      if (document.visibilityState !== 'visible') return
      historyCatchUpOwedRef.current = false
      // Through the reconciler, not `loadHistory` directly: it also settles an
      // image wait, which is what clears the "Generating image…" banner when
      // the picture landed while the panel was shut. A plain read paints the
      // picture and leaves the banner up until the 20 s backstop tick.
      void reconcileTranscriptRef.current()
    }
    catchUp()
    document.addEventListener('visibilitychange', catchUp)
    window.addEventListener('focus', catchUp)
    return () => {
      document.removeEventListener('visibilitychange', catchUp)
      window.removeEventListener('focus', catchUp)
    }
  }, [isOpen, caps, loadHistory])

  // Open the first conversation, once both of its inputs are in.
  //
  // The decision needs two facts that arrive independently and in either order:
  // the transcript came back EMPTY (a history read) and the box says it has an
  // introduction WAITING (the capabilities fetch). Deciding inside the history
  // read — where this used to live — meant deciding on whichever half had
  // landed: on OpenClaw the socket calls loadHistory() the moment the
  // connection is up, usually before the facts, so a genuinely fresh box read
  // "not armed" on the only pass that ran and sat silent for good.
  //
  // As an effect it is ordering-proof: whichever input lands last runs it, and
  // `greetedRef` keeps it to one turn. `caps` is read fresh here rather than
  // through loadHistory's closure, which is captured when that callback is
  // created and goes stale the moment the facts change.
  useEffect(() => {
    if (!caps.shouldOpenFirstConversation) return
    if (!firstConversationCandidateRef.current) return
    if (greetedRef.current) return
    // Not before the wire is up. This dispatches straight to the adapter rather
    // than through `startRun`, so on a box with a live connection an early turn
    // rejects with 'Not connected' — and `dispatchTurn` clears `sending` without
    // clearing `greetedRef`, so the introduction would be lost for the life of
    // the session. `status` is in the deps, so this simply runs again once the
    // socket connects. Same predicate the abort path uses: a harness with no
    // live connection has nothing to wait for.
    if (caps.hasLiveConnection && status !== 'connected') return
    // Main only, re-checked at the moment of sending: a side tab the owner
    // switched to while the facts were in flight must not be greeted into.
    if (sessionKeyRef.current !== mainSessionKeyRef.current) return
    greetedRef.current = true
    // The owner wrote first: their message opens the conversation, and a second
    // turn beside it makes the gateway fail both (TASK-4012).
    if (sendingRef.current) return
    sendingRef.current = true
    setSending(true)
    const idempotencyKey = `${DESKTOP_OWN_TURN}${uuid()}`
    runIdRef.current = idempotencyKey
    void dispatchTurnRef.current(FIRST_CONVERSATION_OPENER, [], idempotencyKey)
  }, [caps.shouldOpenFirstConversation, caps.hasLiveConnection, status, transcriptReads])

  useEffect(() => {
    if (isOpen) {
      requestAnimationFrame(() => requestAnimationFrame(() => setVisible(true)))
    } else {
      setVisible(false)
    }
  }, [isOpen])

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      ++connectionGenerationRef.current
      connectionAbortRef.current?.abort()
      if (connectionDeadlineTimerRef.current) clearTimeout(connectionDeadlineTimerRef.current)
      connectionDeadlineTimerRef.current = null
      if (handshakeTimerRef.current) clearTimeout(handshakeTimerRef.current)
      handshakeTimerRef.current = null
      restoreAbortRef.current?.abort()
      wsRef.current?.close()
      wsRef.current = null
      failPending('Chat closed')
      adapterRef.current?.disconnect()
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
      if (ackOnlyHistoryTimerRef.current !== null) {
        window.clearTimeout(ackOnlyHistoryTimerRef.current)
        ackOnlyHistoryTimerRef.current = null
      }
      cancelTranscriptReconcile(transcriptReconcileTimerRef)
    }
  }, [failPending])

  // Focus input when opened — on a big screen with a mouse only. On a phone or
  // a touch screen a focused input is an open soft keyboard, and the chat
  // jumped up under one before the owner had touched anything (and again on
  // every session switch or reconnect); there the keyboard waits for a tap on
  // the input.
  useEffect(() => {
    if (!(isOpen && visible && status === 'connected')) return
    if (!shouldAutoFocusChatInput(readChatFirstEnvironment(window))) return
    setTimeout(() => {
      // The role menu may be in use by now, from the keyboard too: the focus stays in it.
      if (!roleMenuRef.current?.contains(document.activeElement)) inputRef.current?.focus()
    }, 100)
  }, [isOpen, visible, status])

  // What this chat's composer holds, for the main chat to show again when the
  // second chat of the split ends: the unsent text and the staged files go
  // back to the tab's stash, and its run is still the box's to finish.
  const composerRef = useRef<() => TabStash>(() => ({ input: '', queuedSends: [], attachments: [], runId: null, voiceTurnKey: null, askedTurnKey: null }))
  useEffect(() => {
    composerRef.current = () => {
      // A send the box has not taken yet ends with this window: it goes back
      // as the first queued one, under its own key, and not as a run.
      const run = windowSession && sendingRef.current ? runIdRef.current : null
      const unsent = run ? [...pendingSendsRef.current, waitingSendRef.current].find(q => q?.idempotencyKey === run) : undefined
      if (unsent) {
        const item: QueuedSend = {
          id: uuid(),
          text: unsent.text,
          // Their thumbnails were released when it was sent.
          attachments: unsent.attachments.map(a => ({ ...a, previewUrl: undefined })),
          voice: voiceTurnKeyRef.current === run,
          asked: askedTurnKeyRef.current === run,
          runKey: unsent.idempotencyKey,
        }
        return { input, queuedSends: [item, ...queuedSends], attachments, runId: null, voiceTurnKey: null, askedTurnKey: null, messages: messagesRef.current.filter(m => m.idempotencyKey !== run) }
      }
      return {
        input,
        queuedSends,
        attachments,
        runId: runIdRef.current,
        voiceTurnKey: voiceTurnKeyRef.current,
        askedTurnKey: askedTurnKeyRef.current,
        turn: sendingRef.current && turnLineRef.current.startedAt > 0 ? { ...turnLineRef.current, verb: turnVerbRef.current } : null,
        messages: messagesRef.current,
        ...(!sendingRef.current && handedRunRef.current ? heldTurn(handedRunRef.current) : {}),
      }
    }
  })
  // The split's second chat and a tab's own window hand their composer over
  // however they go away: their X or Esc, the divider, or no room for them.
  useLayoutEffect(() => () => {
    if (!windowSession) return
    if (endedSplitTabs.delete(windowSession)) return
    handedOverRef.current = true
    handOverComposer(windowSession, composerRef.current())
  }, [windowSession])
  useLayoutEffect(() => {
    handedOverRef.current = false
    const host: ComposerHost = {
      session: () => windowSession ?? sessionKeyRef.current,
      add: file => setAttachments(prev => [...prev, file]),
      draft: text => setInput(prev => prev.trim() ? prev : text),
      say: text => {
        if (queuedSendsRef.current.length >= MAX_QUEUED_SENDS) return false
        sendVoiceTranscriptRef.current(text)
        return true
      },
      stash: key => tabStashRef.current.get(key),
    }
    composerHosts.add(host)
    return () => { composerHosts.delete(host) }
  }, [windowSession])
  const leave = onClose
  // Back to the main chat: the window closes and the chat shows this tab with
  // the composer this window holds — unsent text, staged files, queued sends.
  const backToMain = useCallback(() => {
    if (!windowSession || !onBackToMain) return
    handOverComposer(windowSession, composerRef.current())
    onBackToMain(windowSession)
  }, [windowSession, onBackToMain])
  const canGoBack = pinned && !paneBox && !!onBackToMain
  // A tab's own window, floating on the desktop: the one place Maximize and Restore are.
  const canMaximize = pinned && !paneBox && !mobile && !panelMode
  // A window that fills the desktop (or a part of it) goes on filling it when the
  // screen is resized or the chat panel beside it opens, closes or changes width.
  useEffect(() => {
    if (!snapped || !canMaximize) return
    const refit = () => {
      const el = popupRef.current
      const zone = snapZoneRef.current
      if (!el || !zone || !snappedRef.current) return
      const r = el.getBoundingClientRect()
      const rect = getSnapRect(zone, rightInset, { x: r.left + r.width / 2, y: r.top + r.height / 2 }, leftInset)
      if (!rect) return
      const at = { x: rect.x, y: rect.y }
      const to = { w: Math.max(MIN_CHAT_WIDTH, rect.width), h: Math.max(MIN_CHAT_HEIGHT, rect.height) }
      if (Math.abs(r.left - at.x) < 1 && Math.abs(r.top - at.y) < 1 && Math.abs(r.width - to.w) < 1 && Math.abs(r.height - to.h) < 1) return
      placeFloating(el, at, to)
      setPos(at)
      setSize(to)
    }
    refit()
    window.addEventListener('resize', refit)
    return () => window.removeEventListener('resize', refit)
  }, [snapped, canMaximize, rightInset, leftInset])
  useEffect(() => {
    backToMainRef.current = canGoBack ? backToMain : null
  }, [canGoBack, backToMain])

  // Close on Escape — but only when nothing is open ON TOP of the chat, since
  // Escape closes the innermost thing first. Every surface that opens over the
  // chat stops the key before it reaches here: an image preview at the
  // document's capture phase (useModalDialog), a pill menu the same way
  // (HeaderDropdown), and a pop-out window — the Create planner — at the
  // document's bubble phase (PopoutWindow). Reading "is the card open" here was no substitute for the
  // last one: the browser flushes the card's close between the card's listener
  // and this one, so this listener was re-registered with the card already
  // gone before the key arrived, and one Escape dismissed the card AND the
  // whole conversation — un-docking a docked panel with it.
  useEffect(() => {
    if (!isOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // With tabs in windows of their own (TASK-3648) one Escape closes ONE
      // chat: a tab's window only the key pressed inside it, the main chat
      // any other — never one pressed in another chat's window.
      const inChat = e.target instanceof Element ? e.target.closest('[data-testid="chat-popup"]') : null
      if (pinned ? inChat !== popupRef.current : inChat !== null && inChat !== popupRef.current) return
      leave()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isOpen, leave, pinned])

  // The composer grows with what is typed (the textarea's onInput) and only
  // onInput resized it, so a sent three-line message left an empty box three
  // lines tall until the next keystroke (the UI sweep of 2026-09-07), and a
  // draft put back by a tab switch sat in a one-row box. Both set `input`
  // without an input event, so this is onInput's own measurement, once more,
  // for every change of `input`: `auto` is the one-row height an empty box
  // gets, and a box that is not laid out (0) is left at it rather than pinned
  // to nothing.
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    if (input && el.scrollHeight > 0) el.style.height = Math.min(el.scrollHeight, 160) + 'px'
  }, [input])

  // Listen for skill installs — flag for /new after reconnect
  const skillInstalledRef = useRef(false)
  const skillEventRef = useRef<{ action: string; name?: string; id?: string } | null>(null)
  const [reloadingSkill, setReloadingSkill] = useState(false)
  const [reloadProgress, setReloadProgress] = useState(0)
  // Behind a ref because the WebSocket `hello` resolve callback is created
  // once (inside a useCallback with [] deps) and would never see a state update.
  const reloadReasonRef = useRef<'skill' | 'provider'>('skill')
  // The effort picker's quiet "Starting…": from the gateway going away until
  // the agent behind it takes the level (the push waiting in the sticky-effort
  // effect). Disabled meanwhile, because a level picked now could not be
  // applied yet.
  const effortStarting = caps.canPatchSessionDefaults
    && (effortWaitingForAgent || (away && !reloadingSkill))
  const reloadTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // Drives the reload overlay's progress bar from 0 toward 90% (it parks at
  // 90 until the gateway answers, then the resolve callback completes it to
  // 100).
  const startReloadProgressTimer = useCallback(() => {
    // The reload bar is now driven by a compositor-only CSS transform animation
    // (`clawReloadFill`, see the overlay below) instead of a JS setInterval.
    // The old timer fired setReloadProgress every 200ms, and on the Jetson —
    // where switching provider restarts the gateway and pins the CPU — those
    // React re-renders plus the `width` transition (which forces layout every
    // frame) made the bar visibly stutter. A transform:scaleX keyframe runs on
    // the compositor thread and stays smooth even while the main thread is busy.
    // We keep `reloadProgress` purely as the 0→100 completion signal. Just clear
    // any stale timer from an older reload path.
    if (reloadTimerRef.current) {
      clearInterval(reloadTimerRef.current)
      reloadTimerRef.current = null
    }
  }, [])
  // Tear the reconnect overlay down and reset the reload flags. Called from
  // every terminal-failure path — the first connection's last try, the 1008
  // auth close, the refused connect frame and the socket constructor that
  // threw — so the error panel, gated on `!reloadingSkill`, can render and the
  // safety-net retry effect (which fires on `error && reloadingSkill`) stops
  // looping.
  const tearDownReloadOverlay = useCallback(() => {
    if (reloadTimerRef.current) {
      clearInterval(reloadTimerRef.current)
      reloadTimerRef.current = null
    }
    skillInstalledRef.current = false
    reloadReasonRef.current = 'skill'
    // The pending switch goes with the overlay it was waiting behind. Its only
    // consumer is the `hello` resolve branch gated on `skillInstalledRef`,
    // which the line above clears — so a kept value can never be used for the
    // switch that stored it, and would instead fire on the NEXT provider
    // change, resetting the owner's transcript for a switch that ended
    // minutes ago.
    pendingModelSwitchResetRef.current = null
    setReloadingSkill(false)
    setReloadProgress(0)
  }, [])
  useEffect(() => {
    const makeHandler = (reason: 'skill' | 'provider') => (e: Event) => {
      const detail = (e as CustomEvent).detail || {}
      skillInstalledRef.current = true
      skillEventRef.current = detail
      reloadReasonRef.current = reason
      setReloadingSkill(true)
      setReloadProgress(0)
      retryCountRef.current = 0
      startReloadProgressTimer()
    }
    // A SKILL CHANGE RESTARTS NOTHING — and this handler used to assume it did.
    //
    // `openclaw-config.ts` deliberately stopped bouncing the gateway on install:
    // SIGUSR1 means "restart" to OpenClaw, not "reload", and OpenClaw watches its
    // own skill roots anyway, so the running session picks a new skill up on its
    // next turn. Proven on hardware: right after an install the live session
    // answered "yes" and named the skill's SKILL.md, with the gateway's PID and
    // restart count unchanged.
    //
    // The reconnect overlay was left behind pointing at that removed restart. Its
    // ONLY exit was a post-restart `hello`, so it never cleared and the chat sat
    // frozen on "Reloading skills..." until the owner thought to reload the page
    // (TASK-508). There is nothing to wait for, so we do not wait: keep the
    // socket, keep the transcript, and ask the agent to confirm the change. Its
    // answer is the confirmation the overlay was standing in for, and it is a
    // truthful one — it comes from the session that now has the skill.
    const skillHandler = (e: Event) => {
      // A tab's own window leaves a skill change to the main chat: one prompt, not one per window.
      if (pinned) return
      // The shared type, not a restatement of three of its fields: the local
      // cast used to omit `kind`, which survived only because the object was
      // handed on by reference — one destructure away from every webapp
      // removal saying "skill" again with the whole suite green.
      const detail = ((e as CustomEvent).detail || {}) as SkillChangeEvent
      // Goes out the same door a typed message does — queued behind a turn
      // that is still answering, sent through startRun otherwise, which owns
      // the disconnected queue, the Hermes branch and the run bookkeeping.
      // Growing a second, thinner send path here is what would drift next.
      enqueueRunRef.current(buildSkillChangeMessage(detail), { background: true })
    }
    // Treat a primary-AI-provider change the same as a skill install:
    // the gateway is restarting, the chat WS is about to drop, and
    // without the progress overlay the user sees the chat freeze until
    // the bare retry loop reconnects.
    const providerReloadHandler = makeHandler('provider')
    const providerHandler = (e: Event) => {
      // No socket, no restart to sit out: nothing would ever take the overlay down.
      if (!hasLiveConnectionRef.current) return
      providerReloadHandler(e)
      // The configure route restarts the gateway before returning its
      // response, and the Settings event fires *after* the response —
      // so by the time we get here the WS may already have reconnected
      // on its own. If so, no future `hello` is coming to trip the
      // reload branch in the resolve callback, and the overlay would
      // stay up forever. Force a fresh connect() so the resolve-branch
      // fires exactly once, right now, with reloadReasonRef=='provider'.
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        try { wsRef.current.close() } catch { /* ignore */ }
      }
      retryCountRef.current = 0
      connect()
    }
    window.addEventListener(SKILL_CHANGE_EVENT, skillHandler)
    window.addEventListener('clawbox:primary-ai-configured', providerHandler)
    return () => {
      window.removeEventListener(SKILL_CHANGE_EVENT, skillHandler)
      window.removeEventListener('clawbox:primary-ai-configured', providerHandler)
      if (reloadTimerRef.current) clearInterval(reloadTimerRef.current)
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps -- connect is stable (useCallback [])

  // Safety net: if the chat ever lands in the error state while a skill
  // install is still in flight, auto-retry the connection instead of
  // making the user click the manual Try-again button. The main defense
  // is the reconnect itself, which never gives up; this effect covers any
  // path that bypasses it.
  useEffect(() => {
    if (status !== 'error' || !reloadingSkill) return
    const timer = setTimeout(() => {
      retryCountRef.current = 0
      connect()
    }, RETRY_DELAY)
    return () => clearTimeout(timer)
  }, [status, reloadingSkill, connect])

  // Notify parent of thinking state
  useEffect(() => { onThinkingChange?.(sending) }, [sending, onThinkingChange])

  // The assistant's hands on this chat (TASK-4062), through the state and the
  // functions the buttons, the drag and the tab strip use. Refreshed with every
  // render: it closes over the layout on screen.
  useLayoutEffect(() => {
    if (!controlRef) return
    const strip = windowSession
      ? [{ key: windowSession, title: windowTitle ?? '' }]
      : [{ key: mainSessionKey, title: 'ClawBox' }, ...tabs.map(tb => ({ key: tb.key, title: tb.autoLabel && (tb.seq !== undefined || !tb.label) ? t('chat.tabUntitled', { n: tb.seq ?? 2 }) : tb.label }))]
    const shownKey = activeTabKey ?? mainSessionKey
    // Just opened, and about to take its dock back. Read with this render, not
    // when asked: the effect that takes it back empties the ref a render early.
    const redocking = !panelMode && !mobile && dockedBeforeCloseRef.current !== null
    const standing = () => {
      const el = popupRef.current
      if (!isOpen || !el || redocking) return null
      // The layout's own numbers: the entrance's scale is not where the chat stands.
      return el.offsetWidth > 0
        ? { x: el.offsetLeft, y: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight }
        : { x: pos?.x ?? 0, y: pos?.y ?? 0, width: drawnPanelWidth ?? size.w, height: size.h }
    }
    const widthDocked = (width?: number) => Math.max(MIN_CHAT_WIDTH, Math.min(width ?? panelWidth ?? dockedBeforeCloseRef.current ?? widthBeforeUndockRef.current ?? DEFAULT_PANEL_WIDTH, dockedChatMaxWidth()))
    controlRef.current = {
      element: () => popupRef.current,
      look: () => ({ docked: panelMode ? dockSide : null, rect: standing(), tabs: strip.map(({ key, title }) => ({ title, shown: key === shownKey })) }),
      dockWidth: () => tablet ? tabletPanelWidth ?? 0 : dockedChatWidth(widthDocked(), deskScreens !== null),
      dock: (side, width) => {
        const next = widthDocked(width)
        onDockSideChange?.(side)
        setPanelWidth(next)
        onPanelModeChange?.(next)
        setPos(null)
        return dockedChatWidth(next, deskScreens !== null)
      },
      float: (at, asked, room) => {
        const now = standing()
        const width = Math.max(MIN_CHAT_WIDTH, Math.min(asked?.width ?? size.w, room.width))
        // Clear of the monitor's edges, and never more than a placed chat is drawn (PLACED_MAX_HEIGHT).
        const height = Math.min(Math.max(MIN_CHAT_HEIGHT, asked?.height ?? size.h), room.height - 2 * VIEWPORT_MARGIN, window.innerHeight - PLACED_SPARE_PX)
        if (panelMode) {
          widthBeforeUndockRef.current = panelWidth
          setPanelWidth(null)
          onPanelModeChange?.(0)
        }
        const corner = at ? at({ width, height }) : { x: now?.x ?? 0, y: now?.y ?? 0 }
        // Put somewhere, as by a drag: the entrance does not play over it.
        burstTakenByDragRef.current = true
        const stands = clampFloatingRect({ ...corner, width, height }, VIEWPORT_MARGIN)
        setPos(stands)
        setSize({ w: width, h: height })
        if (asked && !pinned) try { window.localStorage?.setItem(SIZE_STORAGE_KEY, JSON.stringify({ w: width, h: height })) } catch { /* localStorage unavailable */ }
        return { ...stands, width, height }
      },
      newTab: async () => status === 'connected' && (await newTab()) !== null,
      showTab: async (index) => {
        const key = strip[index]?.key
        if (!key) return false
        if (sessionKeyRef.current === key) return true
        if (status !== 'connected') return false
        await switchSession(key)
        return sessionKeyRef.current === key
      },
    }
  })
  useEffect(() => () => { if (controlRef) controlRef.current = null }, [controlRef])

  // Hoisted above the slash hook, which needs it: the menu's `enabled` is the
  // composer's own `disabled` expression and the two must not drift.
  const greetingPending = isBootstrappingHistory || (sending && messages.length === 0)
  // What the composer, its menu, its files and its microphone go by.
  const canWrite = status === 'connected' || (away && !reloadingSkill)
  useEffect(() => { canWriteRef.current = canWrite }, [canWrite])

  // ── Slash-command autocomplete ──────────────────────────────────────────
  //
  // The catalogue is the HARNESS'S, read through the adapter: `commands.list`
  // on the gateway, `commands.catalog` on Hermes' dashboard. Everything this
  // surface does with it — when to open, how to filter, which key does what —
  // lives in the hook, so the full-screen chat gets the same behaviour from the
  // same four lines rather than a second implementation of it.
  const slash = useSlashCommands({
    adapter: harnessLoaded ? adapter : null,
    status,
    value: input,
    setValue: setInput,
    inputRef,
    // The SAME expression the textarea's `disabled` uses, not an approximation
    // of it: the hook's contract is that the menu cannot outlive the composer,
    // and `canWrite` alone left the greeting window uncovered.
    enabled: canWrite && !greetingPending,
  })

  // The HANDLER, not the object it comes on: `useSlashCommands` returns a
  // fresh literal every render, so a callback that depended on `slash` was
  // rebuilt on every keystroke and its memo did nothing at all.
  const slashKeyDown = slash.handleKeyDown
  // Handle Enter to send
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    // An IME candidate window owns Enter while it is up; committing a
    // half-composed word as a message is not a send the owner asked for —
    // and, checked BEFORE the menu, neither is accepting a command on it.
    if ((e.nativeEvent as { isComposing?: boolean }).isComposing) return
    // The slash menu gets first refusal: with it open, Enter and Tab ACCEPT the
    // highlighted command rather than sending, and the Arrows walk the list.
    // With it closed the hook returns false and this behaves exactly as it
    // always has.
    if (slashKeyDown(e)) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      sendMessage()
    }
  }, [sendMessage, slashKeyDown])

  const stopHeaderDrag = useCallback((e: React.PointerEvent<HTMLElement>) => {
    e.stopPropagation()
  }, [])

  // Suggested replies under the newest answer. A decision that waits, a
  // failure, a picture on its way or words in the composer put them aside.
  const draftWaiting = useDraftWaiting(replySuggestions && messages)
  const replies = useReplySuggestions({
    source: replySuggestions,
    chat: activeTabKey ?? mainSessionKey,
    sessionKey: sessionKeyRef,
    messages,
    finished: finishedTurn,
    open: isOpen,
    busy: sending || !!streaming || queuedSends.length > 0,
    aside: isBootstrappingHistory || status === 'error' || goneRole !== null || reloadingSkill || restoreState !== null
      || clarifies.length > 0 || questions.some(card => card.status === 'pending' && card.expiresAtMs > questionNow) || approvals.some(card => card.status === 'pending' && card.expiresAtMs > approvalNow)
      || emailBatches.some(card => card.status !== 'settled') || draftWaiting
      || longChat.offer !== null || longChat.shorteningSince > 0 || generatingImage || drawing
      || input.trim() !== '' || attachments.length > 0 || uploadTracker.uploads.length > 0 || voice.state !== 'idle',
  })
  const sendReply = (reply: ReplySuggestion, keyboard: boolean) => {
    if (!replies.take()) return
    stopSpokenReply()
    enqueueRun(reply.send, { asked: true })
    if (keyboard) inputRef.current?.focus()
  }
  const editReply = (reply: ReplySuggestion) => {
    setInput(reply.send)
    const el = inputRef.current
    // In the press itself: a phone opens its keyboard for nothing else.
    el?.focus()
    requestAnimationFrame(() => el?.setSelectionRange(reply.send.length, reply.send.length))
  }

  // ── The split's geometry and its second chat (TASK-3880) ──
  // Placed the way the docked panel is, from the same two edges, so the two
  // chats and the divider tile the panel exactly. Above this line because the
  // second chat stays mounted while the main chat is closed: its draft, its
  // answer and its socket are not the main chat's to throw away.
  // A placeholder is spelled from its N at render time, in the language on
  // screen: the list is shared, and a tab another device opened as "Chat 3"
  // reads "Chat 3" in whatever this browser speaks. A tab found on the box
  // with nothing said in it yet has no stored name at all.
  const tabLabel = (tb: ChatTab) => tb.autoLabel && (tb.seq !== undefined || !tb.label)
    ? t('chat.tabUntitled', { n: tb.seq ?? 2 })
    : tb.label
  const ins = deskScreens ? mainInsets() : { left: 0, top: 0, right: 0, bottom: 0 }
  const panelTop = barInset + DESKTOP_GAP + ins.top
  const panelBottom = `${SHELF_HEIGHT_PX + DESKTOP_GAP + ins.bottom}px + env(safe-area-inset-bottom, 0px)`
  // The height the split has, its gaps included, whether it is shown or not: one
  // that grew when the split goes would bring it back, and flip it on and off.
  const panelH = (deskScreens ? mainScreen().height : splitViewport.h) - barInset - 2 * DESKTOP_GAP - shelfHeight()
  const splitShown = !!split && !mobile && !pinned && (panelMode || dockedBeforeCloseRef.current !== null) && splitFits(panelH)
  splitShownRef.current = splitShown
  // Before the paint, so the desktop's strip changes in the frame the panel does.
  useLayoutEffect(() => { onSplitShown?.(splitShown) }, [splitShown, onSplitShown])
  const panelGap = splitShown || paneBox ? CHAT_PANEL_GAP : edgeGap()
  const splitRatio = split ? clampSplitRatio(split.ratio, panelH) : DEFAULT_SPLIT_RATIO
  const splitSide = split?.side ?? 'below'
  const boxes = useMemo(
    () => (splitShown ? splitBoxes({ side: splitSide, ratio: splitRatio }, panelTop, panelBottom) : null),
    [splitShown, splitSide, splitRatio, panelTop, panelBottom],
  )
  const splitTab = split ? tabs.find(tb => tb.key === split.session) : undefined
  // The second chat has gone (its own cleanup, run before this, handed its composer over).
  const paneSession = splitShown && split ? split.session : null
  const paneSessionRef = useRef(paneSession)
  useLayoutEffect(() => {
    const was = paneSessionRef.current
    paneSessionRef.current = paneSession
    if (was && was !== paneSession) adoptRun(was)
  }, [paneSession, adoptRun])
  // Nor is a window's answer lost with it, however the window was closed.
  const adoptedWindowsRef = useRef(windowedSessions)
  useLayoutEffect(() => {
    const were = adoptedWindowsRef.current
    adoptedWindowsRef.current = windowedSessions
    for (const key of were ?? []) if (!windowedSessions?.includes(key)) adoptRun(key)
  }, [windowedSessions, adoptRun])
  // The second chat's own X, Esc or divider: only the split ends. The owner's
  // place is the main chat's composer.
  const closeSplitPane = useCallback(() => {
    commitSplit(null)
    window.requestAnimationFrame(() => inputRef.current?.focus())
  }, [commitSplit])
  // Why a second chat cannot be added now: each needs its floor, and two at most
  // (one that has no room at the moment still counts: it comes back with the room).
  const splitBlocked: 'full' | 'short' | null = !splitFits(panelH) ? 'short' : split ? 'full' : null
  // The tab's composer goes where the tab goes: its draft and files are shown
  // in the new chat, not left behind the one that leaves.
  const carryComposer = (key: string) => {
    // One handed back by a half or a window and not opened here since is the newest there is.
    const back = composerHandoffs.get(key)
    const own = activeTabKeyRef.current === key ? composerRef.current() : back ?? tabStashRef.current.get(key)
    tabStashRef.current.delete(key)
    if (own && (own.held || (own === back && own.turn) || own.input || own.attachments.length > 0 || own.queuedSends.length > 0)) handOverComposer(key, own)
    else composerHandoffs.delete(key)
  }
  // Whose chat an agent role's tab is, for the chat it moves to.
  const installOf = (key: string) => roleAsksRef.current.get(key) ?? roleTabIdentity(key).install
  // The main chat leaves the tab it just gave away, without keeping a second copy of its composer.
  const leaveTab = (key: string) => {
    if (activeTabKeyRef.current !== key) return
    void switchSession(mainSessionKey)
    // Stashed on the way out, before the switch waits for anything.
    tabStashRef.current.delete(key)
  }
  // Asked again at the drop: while the drag was on its way the strip may have lost
  // the tab, the line may have dropped, a message may have gone out in it, or it
  // may have been placed already (from the keyboard).
  const canPlace = (key: string) => status === 'connected' && !placeOf(key) && tabsRef.current.some(tb => tb.key === key)
    && !busyKeysRef.current.has(key) && !drawingRef.current.has(key) && !(activeTabKeyRef.current === key && sendingRef.current)
  const placeInSplit = (key: string, side: SplitSide) => {
    if (!canPlace(key)) return
    carryComposer(key)
    // The split first: the switch to main below must not find the tab in two places.
    commitSplit({ session: key, side, ratio: DEFAULT_SPLIT_RATIO })
    leaveTab(key)
  }
  const dropTab = (key: string, outcome: { kind: 'split'; side: SplitSide } | { kind: 'window'; at: { x: number; y: number } }) => {
    if (outcome.kind === 'split') { placeInSplit(key, outcome.side); return }
    if (!canPlace(key)) return
    // Its split only waits for room: that ends with the move, or it would come back beside the window.
    if (splitRef.current?.session === key) commitSplit(null)
    carryComposer(key)
    const entry = tabs.find(tb => tb.key === key)
    onOpenInWindow?.(key, entry ? tabLabel(entry) : '', outcome.at, installOf(key))
    leaveTab(key)
  }
  const tabDrag = useChatTabDrag({
    zones: (): TabDragZones => {
      const root = popupRef.current
      const rect = root?.getBoundingClientRect()
      const pane = document.querySelector('[data-chat-split-part="pane"]')?.getBoundingClientRect()
      const head = root?.querySelector('[data-testid="chat-header"]')?.getBoundingClientRect()
      // The split's two chats are ONE chat to a drop: over either, it is "on the chat".
      const whole = rect && pane
        ? { left: Math.min(rect.left, pane.left), right: Math.max(rect.right, pane.right), top: Math.min(rect.top, pane.top), bottom: Math.max(rect.bottom, pane.bottom) }
        : rect
      return {
        chat: whole ? { left: whole.left, right: whole.right, top: whole.top, bottom: whole.bottom, height: whole.bottom - whole.top } : null,
        header: head ? { left: head.left, right: head.right, top: head.top, bottom: head.bottom } : null,
        split: mobile || pinned || !panelMode ? null : splitBlocked ?? 'ok',
        window: onOpenInWindow && !mobile ? { w: size.w, h: size.h } : null,
      }
    },
    onDrop: dropTab,
    words: { full: t('chat.splitFull'), short: t('chat.splitShort') },
  })
  // While the divider is dragged the three boxes are written straight to the DOM.
  const placeSplitLive = (ratio: number) => {
    const b = splitBoxes({ side: splitSide, ratio }, panelTop, panelBottom)
    const put = (el: HTMLElement | null | undefined, box: { top: string; bottom?: string }) => {
      if (!el) return
      el.style.top = box.top
      if (box.bottom !== undefined) el.style.bottom = box.bottom
    }
    put(popupRef.current, b.main)
    put(document.querySelector<HTMLElement>('[data-chat-split-part="pane"]'), b.pane)
    put(document.querySelector<HTMLElement>('[data-chat-split-part="divider"]'), { top: b.dividerTop })
  }
  const splitPanelRect = () => {
    const a = popupRef.current?.getBoundingClientRect()
    const b = document.querySelector('[data-chat-split-part="pane"]')?.getBoundingClientRect()
    if (!a || !b) return null
    const top = Math.min(a.top, b.top)
    return { top, height: Math.max(a.bottom, b.bottom) - top }
  }
  const keepRatio = (ratio: number) => { if (splitRef.current) commitSplit({ ...splitRef.current, ratio }) }
  const paneWidth = tablet ? tabletPanelWidth : drawnPanelWidth ?? panelWidth ?? dockedBeforeCloseRef.current ?? DEFAULT_PANEL_WIDTH
  const splitPane = splitShown && split && boxes ? (
    <MemoChatPopup
      isOpen={isOpen}
      onClose={closeSplitPane}
      chatUser={chatUser}
      orgMember={orgMember}
      terminal={terminal}
      replySuggestions={replySuggestions}
      onOpenSettingsSection={onOpenSettingsSection}
      onFocus={onFocus}
      dockSide={dockSide}
      tabletPanelWidth={paneWidth}
      windowSession={split.session}
      windowTitle={splitTab ? tabLabel(splitTab) : ''}
      windowInstall={installOf(split.session)}
      paneBox={boxes.pane}
    />
  ) : null
  // A press on an idea of the empty chat: a message of its own, as a suggested
  // reply is. The words and files in the composer stay there (TASK-4116).
  const suggestionPressedRef = useRef(false)
  // Until a press has been drawn, the queue it may have joined does not show it.
  useEffect(() => { suggestionPressedRef.current = false })
  const sendSuggestion = (text: string, keyboard: boolean) => {
    // The second press of a double one: the first is on its way.
    if (suggestionPressedRef.current || sendingRef.current || queuedSendsRef.current.some(q => q.text === text)) return
    if (roleGoneRef.current) {
      setInput(prev => draftWithSuggestion(prev, text))
      inputRef.current?.focus()
      return
    }
    stopSpokenReply()
    suggestionPressedRef.current = true
    enqueueRun(text, { asked: true })
    if (keyboard) inputRef.current?.focus()
  }
  const conversationBegun = messages.length > 0
  useEffect(() => { if (conversationBegun) endSuggestions(chatOriginKey(activeTabKey)) }, [conversationBegun, activeTabKey])

  // The Create planner is a window of its own (PopoutWindow, portalled to the
  // body), so it stays up with the conversation closed: the desktop's `+`
  // tile and the Coding Agent's Create open the planner, not the chat. The
  // chat opens when the planner hands it the message.
  // The SAME element at the same place in both returns (the first child of a
  // fragment), so opening or closing the chat never remounts the planner and
  // never throws away what is being typed in it.
  // The call goes on without the chat it was placed from: same place in both.
  if (!isOpen && !leaving) return <><NewAppCardSlot card={newApp} />{splitPane}{chatCall.view}</>

  // Default position: centred above the mascot when there is room, clamped to
  // an 8px viewport gutter when the mascot is near an edge. This must follow
  // the live/remembered width: the old fixed `- 200` was the half-width of the
  // original 400px popup and became a 60px offset when the default grew to
  // 520px (and was wrong for every user-resized width too).
  const winW = viewport.w
  // Over a row of monitors everything below is measured on the MAIN one: the
  // mascot's place is a share of its width, and the panel and the default
  // spot keep to its edges (all insets are 0 with one screen).
  const main = deskScreens ? mainScreen() : { x: 0, y: 0, width: winW, height: viewport.h }
  const mascotCenterPx = main.x + ((mascotX ?? 85) / 100) * main.width
  const defaultLeft = Math.max(main.x + 8, Math.min(mascotCenterPx - size.w / 2, main.x + main.width - size.w - 8))
  const posStyle: React.CSSProperties = panelMode
    ? {
        // Against the edge it was docked to (`dockSide`), a hair inside it like a
        // maximized window (`edgeGap`): `page.tsx` reserves the same for the windows.
        ...(dockSide === 'left' ? { left: panelGap + ins.left } : { right: panelGap + ins.right }),
        // Under the kiosk bar on the laptop while it is up; the bar's height is 0 everywhere else.
        top: barInset + panelGap + ins.top,
        // The safe-area inset rides along because a maximized window subtracts
        // it from its height too; a flat 62 left the panel hanging below the
        // window's bottom edge on a device that has an inset.
        bottom: `calc(${SHELF_HEIGHT_PX + panelGap + ins.bottom}px + env(safe-area-inset-bottom, 0px))`,
      }
    : mobile
      // Full screen on a phone, under a trial box's banner (0 everywhere else)
      // and never higher than what is seen of the page: with the keyboard up
      // the browser pans it (`useVisibleArea`), and the header went off the top.
      ? { left: 0, right: 0, top: `max(${barInset}px, var(--view-top, 0px))`, bottom: 0 }
      : pos
        ? { left: pos.x, top: pos.y, bottom: 'auto' }
        : trayMode
          ? { right: 8 + ins.right, bottom: 65 + ins.bottom }
          : { left: defaultLeft, bottom: 170 + ins.bottom }

  // macOS-style open: grow the popup OUT of the mascot. The transform-origin
  // is pinned to the popup's bottom edge, horizontally aligned with the
  // mascot, so the scale animation emanates from where the user tapped
  // instead of from the popup's centre.
  const anchorLeft = pos ? pos.x : (trayMode ? main.x + main.width - size.w - 8 : defaultLeft)
  const originX = Math.max(20, Math.min(mascotCenterPx - anchorLeft, size.w - 20))
  const transformOrigin = panelMode ? `${dockSide} center` : mobile ? 'center bottom' : `${originX}px bottom`

  // Shared actions retain the same behaviour in both responsive layouts.
  const renderAttachmentButton = () => (
    (caps.canAttachImages || caps.canAttachDocuments) && (
      <button
        onClick={() => fileInputRef.current?.click()}
        disabled={!canWrite}
        title={tr('chat.attachFile', 'Attach file')}
        aria-label={tr('chat.attachFile', 'Attach file')}
        data-testid="chat-attach"
        className="chat-tool"
      >
        <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 20 }}>attach_file</span>
      </button>
    )
  )
  // The phone's own camera, for a picture: gated like a picked one, and drawn
  // only where there is a touch screen — with a mouse alone the `capture` input
  // is the attach button's file dialog again. On a phone it stands in the
  // primary row beside the control the attach button is folded behind.
  const renderCameraButton = () => (
    touch && caps.canAttachImages && (
      <button
        onClick={() => cameraInputRef.current?.click()}
        disabled={!canWrite}
        title={t('chat.takePhoto')}
        aria-label={t('chat.takePhoto')}
        data-testid="chat-camera"
        className="chat-tool"
      >
        <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: mobile ? 22 : 20 }}>photo_camera</span>
      </button>
    )
  )
  // A press that takes the focus off the composer closes a phone's keyboard, and
  // the whole chat moved by its height in the moment the message went out.
  const keepKeyboard = mobile ? (e: React.MouseEvent) => e.preventDefault() : undefined
  // While a turn runs: Stop, and Send beside it once there is something to put
  // in line — a phone has no other way to queue a message it has typed.
  const hasDraft = input.trim().length > 0 || attachments.length > 0
  const renderSendButton = () => (
    <>
      {/* With a question open, words written over it take it back and go out at once (TASK-3977): Send stands alone. */}
      {sending && !(openQuestion && hasDraft) && (
        <button onClick={abort} title={t("chat.stop")} aria-label={t("chat.stop")} data-testid="chat-stop" className="chat-send" data-stop="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <rect x="6" y="6" width="12" height="12" rx="2" />
          </svg>
        </button>
      )}
      {(!sending || hasDraft) && (
        <button
          onMouseDown={keepKeyboard}
          onClick={sendMessage}
          disabled={!hasDraft || status === 'error' || goneRole !== null}
          title={t("chat.send")}
          aria-label={t("chat.send")}
          data-testid="chat-send"
          className="chat-send"
          data-ready={(hasDraft && status !== 'error' && !goneRole) || undefined}
        >
          <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 21 }}>arrow_upward</span>
        </button>
      )}
    </>
  )
  // Keep recording/transcription controls reachable even if a draft changes.
  // Landscape only: portrait now carries the microphone in the primary row
  // beside Send (TASK-1003), so the slot this decides is a landscape one.
  const mobileVoiceAction = !portraitComposer && caps.canTranscribe && (
    voice.state === 'recording' || voice.state === 'requesting' || voice.state === 'transcribing'
    || (!sending && !input.trim() && attachments.length === 0)
  )

  // What the folded-away pills say, in one line: "ClawBox · Средно". A phone
  // hides the pickers behind one control, and the answer to "which agent, and
  // how hard is it thinking?" has to survive that — so it is built from the
  // pills' own labels, and cannot drift from them.
  const pillSummary = (() => {
    const parts: string[] = []
    if (harnessId === 'hermes') {
      if (hermesProviderPill) parts.push(hermesProviderPill)
      if (hermesReasoningOptions.length > 0) parts.push(hermesReasoningTriggerLabel(hermesEffectiveReasoning))
    } else {
      const activeId = chatModelState?.activeOptionId
        ?? (chatModelState?.options[0]?.id ?? '')
      const activeOption = chatModelState?.options.find(o => o.id === activeId)
      if (activeOption) parts.push(getProviderPillText(activeOption))
      else if (chatModelState && !chatModelState.activeOptionId) parts.push(t('chat.noChatModel'))
      if (visibleThinkingLevels.length > 1) {
        parts.push(tr(`chat.effort.${effectiveThinkingLevel}`, THINKING_LEVEL_LABELS[effectiveThinkingLevel] ?? effectiveThinkingLevel))
      }
    }
    return parts.filter(Boolean).join(' · ')
  })()
  // The whole settings row — attachment, Create, the pickers. Behind the fold
  // control on a phone (folded in fullscreen chat until asked for); always on
  // show on a big screen.
  // Upright, the row's actions are the "+" sheet instead (below), never in the flow.
  const composerExtrasShown = !mobile || (composerOptionsOpen && !portraitComposer)
  // The phone's fold control. It leads the input row in BOTH states, so the
  // button a thumb (or the keyboard focus) just pressed never moves: folding
  // takes the row under it away and nothing else. Upright it is the "+" that
  // opens the options as a bottom sheet (TASK-2778).
  const renderComposerToggle = () => {
    const label = tr('chat.composer.options', 'Chat options')
    const open = portraitComposer ? plusSheetOpen : composerOptionsOpen
    return (
      <button
        type="button"
        onClick={(e) => {
          if (!portraitComposer) { setComposerOptionsOpen(o => !o); return }
          // Focused first, so the sheet hands focus back here when it closes
          // (a tap does not focus a button in Safari).
          e.currentTarget.focus()
          setPlusSheetOpen(true)
        }}
        // The folded pickers' answer rides along as the description, so the
        // choice is still said while the pills are out of sight.
        title={!portraitComposer && !composerOptionsOpen && pillSummary ? `${label} · ${pillSummary}` : label}
        aria-label={label}
        aria-haspopup={portraitComposer ? 'dialog' : undefined}
        aria-expanded={open}
        aria-controls={open ? 'chat-composer-options' : undefined}
        data-testid="composer-options-toggle"
        className="chat-composer-options-toggle"
        style={open ? { background: 'var(--chat-accent-tint)', color: 'var(--chat-accent-ink)' } : { background: 'transparent' }}
      >
        {portraitComposer ? (
          <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 24 }}>add</span>
        ) : (
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h10M18 18h2" />
            <circle cx="16" cy="6" r="2" />
            <circle cx="10" cy="12" r="2" />
            <circle cx="16" cy="18" r="2" />
          </svg>
        )}
      </button>
    )
  }
  // The OpenClaw pickers' data, shared by the pills and the portrait model
  // sheet so the two cannot drift. Moved here unchanged from the pills.
  const providerPicker = (() => {
    if (!chatModelState) return null
    // No `activeOptionId` means no row on this list is what the box
    // is running — whether because the primary matches none of them,
    // or because nothing is pinned at all. Both used to default to
    // options[0], which named the first provider in the list — ClawBox
    // AI on every paired box — as the active one. It also made the
    // owner's most natural recovery gesture a no-op: HeaderDropdown
    // fires onChange only when the pick differs from `value`, so
    // clicking the row the header was already showing did nothing.
    // Empty `value` keeps that click live and the label honest.
    //
    // The `activeModel` half of this test was dropped when chat/model
    // stopped resolving a null primary onto the Local-AI placeholder:
    // that made "nothing pinned" a null/null state, which this
    // predicate had been reading as "a row is active".
    const unselectableActive = !chatModelState.activeOptionId
    const activeId = chatModelState.activeOptionId
      ?? (unselectableActive ? '' : (chatModelState.options[0]?.id ?? ''))
    const activeOption = chatModelState.options.find(o => o.id === activeId)
    const triggerLabel = activeOption
      ? getProviderPillText(activeOption, trial)
      : (unselectableActive ? (chatModelState.activeLabel ?? t('chat.noChatModel')) : activeId)
    const options = chatModelState.options.map((option) => ({
      id: option.id,
      label: getChatModelOptionText(option, trial),
    }))
    return { activeId, triggerLabel, options }
  })()
  const providerModelPicker = (() => {
    // Inline model switcher: renders next to the provider dropdown
    // whenever the active provider has multiple available models.
    // Lets users hot-swap between Claude Haiku/Sonnet/Opus, GPT
    // variants, Gemini variants, or OpenRouter's 340+ models
    // mid-chat without opening Settings. If the current model
    // isn't in the live catalog (custom ID typed in Settings),
    // we prepend it as a "Custom" entry so the select reflects
    // reality.
    //
    // The catalog is the live one from /setup-api/ai-models/catalog
    // (kept in sync via the useEffect above), with the static
    // fallback as cold-start render. Used to be a hand-curated
    // array that rotted on every upstream rename — see the comment
    // at the top of provider-models.ts for the migration history.
    if (!chatModelState) return null
    const activeOption = chatModelState.options.find(
      (option) => option.id === chatModelState.activeOptionId,
    )
    if (!activeOption?.provider) return null
    // ClawBox AI: nothing here. Same rule as the Hermes branch above,
    // through the same predicate — one product, one chat model, so the
    // provider pill is the last word before the thinking dial. The row
    // collapses rather than leaving a gap: this returns no node, and
    // .chat-header-pills only puts a gap BETWEEN pills that render.
    //
    // Stated here even though `chatProviderCatalog` is already null for
    // this provider (see useProviderCatalog above), because THIS is
    // where the pill is built: a future change that gives ClawBox AI a
    // catalogue again must not quietly give it a pill again too.
    if (isClawboxAiChat) return null
    const catalog = chatProviderCatalog
    if (!catalog) return null
    // Show the dropdown when there are multiple models to pick OR
    // the catalog permits a custom model id (then the picker
    // surfaces a "type your own" affordance, which is the only way
    // to switch to a different Claude variant when Anthropic's
    // OAuth scope returned a single canonical model).
    if (catalog.models.length < 2 && !catalog.allowCustom) return null
    // ClawBox AI's wire-format provider is `deepseek` (Mike's
    // gateway forwards to DeepSeek's API), while the UI normalizes
    // to `clawai`. Try the canonical provider first, then fall
    // back to the deepseek alias so the picker can resolve the
    // active model id either way.
    // The ChatGPT row's UI id is `codex` while its models are written
    // `openai/<id>` — OpenClaw 2 retired the namespace but not the
    // label (src/lib/chatgpt-subscription.ts). Comparing the row's id
    // against the reference verbatim answered "not this provider's
    // model" on every ChatGPT box and took this dropdown — the only
    // way to move between GPT-5.5 / GPT-5.4 / GPT-5.6 after setup —
    // off the screen entirely.
    const activeModelId = extractProviderModelId(
      chatModelState.activeModel,
      chatgptReferenceProvider(activeOption.provider),
    )
    if (!activeModelId) return null
    const curatedHasActive = catalog.models.some(
      (option) => option.id === activeModelId,
    )
    const modelOptions = curatedHasActive
      ? catalog.models
      : [
          { id: activeModelId, label: activeModelId, hint: 'Custom model' },
          ...catalog.models,
        ]
    const activeRow = modelOptions.find(o => o.id === activeModelId)
    const activeModelLabel = activeRow?.label ?? activeModelId
    // A model the box's SUBSCRIPTION surface does not carry is
    // SHOWN, not hidden, and it says why — the same treatment the
    // setup wizard gives it, because the wizard's help line sends
    // the customer here to switch models. Dropping the row would
    // be the same lie in the other direction.
    const options = modelOptions.map(option => {
      const blocked = !isModelUsableOnSubscription(option, headerOnSubscription)
      return {
        id: option.id,
        label: option.label,
        hint: option.hint,
        disabled: blocked,
        unavailableReason: blocked ? t('ai.modelNeedsApiKey') : undefined,
      }
    })
    const onChange = (nextId: string) => {
      if (nextId === activeModelId) return
      // The list already refuses a disabled row, but the switch is
      // not allowed to depend on that: the server guard exists for
      // ids that arrive some other way, and this one exists so the
      // customer is never shown a "Switched to ..." for a model
      // the same screen just told them the box cannot run.
      const next = modelOptions.find(option => option.id === nextId)
      if (next && !isModelUsableOnSubscription(next, headerOnSubscription)) return
      // The ChatGPT row's models are written `openai/<id>`: its
      // UI id `codex` is a label, not a namespace. Posting
      // `codex/<id>` from the product's own daily switcher made the
      // server's legacy-ref shim — written for a stale tab — the
      // happy path, and the row signal below the thing that was
      // never exercised.
      const wireProvider = chatgptReferenceProvider(activeOption.provider)
      void switchChatModel({
        provider: activeOption.provider,
        model: `${wireProvider}/${nextId}`,
        label: next?.label ?? nextId,
      })
    }
    return { activeOption, activeModelId, activeModelLabel, options, onChange }
  })()
  // The effort / thinking levels, worded once for the pill and the sheet.
  // THINKING_LEVEL_LABELS is the gateway's English vocabulary; the pill is a
  // control on a desktop that may be in any of ten languages, so the level is
  // worded here and the English is the floor for a level the catalogue does
  // not know.
  const thinkingLevelOptions = visibleThinkingLevels.map(level => ({
    id: level,
    label: tr(`chat.effort.${level}`, THINKING_LEVEL_LABELS[level] ?? level),
  }))
  const hermesReasoningPickerOptions = hermesReasoningOptions.map(level => ({
    id: level,
    label: hermesReasoningLabel(level),
    /* Thinking on this model is ~25x slower on a short
       question (measured: 0.2s vs 8.4s). A dial that hides
       that is a dial that surprises people.
       `isThinkingOnLevel` is the SAME predicate the proxy
       uses to set enable_thinking — deriving "is on" here
       instead (e.g. "the last option") would let this hint
       and the wire behaviour drift apart silently. */
    hint: hermesBinaryReasoning
      ? (isThinkingOnLevel(hermesProvider, level)
        ? tr('chat.thinkingOnHint', 'Better at reasoning. Much slower.')
        : tr('chat.thinkingOffHint', 'Fastest. Answers immediately.'))
      : undefined,
  }))
  const hermesModelPicked = !isClawboxAiProvider(hermesProvider) && showModelPill
  // The portrait model sheet (TASK-2778): the same pickers as the pills, with
  // the same values, options and handlers — the providers, the provider's
  // models where it has a choice, then the effort or thinking row.
  const ownerPicks = switchingModel || chatUser !== null
  const phonePickers: ChatPhonePicker[] = []
  if (portraitComposer) {
    if (harnessId === 'hermes') {
      if (hermesProviders.length > 0) {
        phonePickers.push({
          id: 'provider', label: tr('chat.pillChatProvider', 'Chat provider'), value: hermesProvider,
          options: hermesProviders.map(p => ({ id: p.id, label: hermesProviderName(p.id) })), onChange: changeHermesProvider,
        })
        if (hermesModelPicked) {
          phonePickers.push({
            id: 'model', label: tr('chat.pillHermesModel', 'Hermes model'), value: hermesModelsLoading ? '' : hermesModel,
            options: (hermesScope?.models ?? []).map(m => ({ id: m.id, label: m.id })), onChange: changeHermesModel,
            disabled: hermesModelsLoading,
          })
        }
        if (hermesReasoningOptions.length > 0) {
          phonePickers.push({
            id: 'effort', chips: true, value: hermesEffectiveReasoning, options: hermesReasoningPickerOptions,
            label: hermesBinaryReasoning ? tr('chat.pillThinking', 'Thinking') : tr('chat.pillReasoningEffort', 'Reasoning effort'),
            onChange: changeHermesReasoning,
          })
        }
      }
    } else {
      if (providerPicker) {
        phonePickers.push({
          id: 'provider', label: tr('chat.pillChatProvider', 'Chat provider'), value: providerPicker.activeId,
          options: providerPicker.options, onChange: handleChatSourceChange, disabled: ownerPicks,
        })
      }
      if (providerModelPicker) {
        phonePickers.push({
          id: 'model', label: tr('chat.pillProviderModel', '{provider} model', { provider: providerModelPicker.activeOption.label }),
          value: providerModelPicker.activeModelId, options: providerModelPicker.options,
          onChange: providerModelPicker.onChange, disabled: ownerPicks,
        })
      }
      if (visibleThinkingLevels.length > 1) {
        phonePickers.push({
          id: 'effort', chips: true, label: tr('chat.pillReasoningEffort', 'Reasoning effort'),
          value: effectiveThinkingLevel, options: thinkingLevelOptions, onChange: handleThinkingLevelChange,
          disabled: effortStarting,
        })
      }
    }
  }
  // A sheet with nothing left to list closes, rather than reopening on its own
  // when the pickers come back.
  if (modelSheetOpen && phonePickers.length === 0) setModelSheetOpen(false)
  // What the model pill says: the model (or the provider where there is no
  // model to choose), then the effort beside it in a quieter voice.
  const modelPillLabel = harnessId === 'hermes'
    ? (hermesModelPicked && !hermesModelsLoading && hermesModel ? shortModelPillLabel(hermesModel, hermesProviderPill) : hermesProviderPill || 'Hermes')
    : (providerModelPicker?.activeModelLabel ?? providerPicker?.triggerLabel ?? '')
  const modelPillDetail = harnessId === 'hermes'
    ? (hermesReasoningOptions.length > 0 ? hermesReasoningTriggerLabel(hermesEffectiveReasoning) : undefined)
    : visibleThinkingLevels.length > 1
      ? (effortStarting ? tr('chat.effort.starting', 'Starting…') : tr(`chat.effort.${effectiveThinkingLevel}`, THINKING_LEVEL_LABELS[effectiveThinkingLevel] ?? effectiveThinkingLevel))
      : undefined
  // Plain functions: this is past the closed chat's early return, so no hooks;
  // the overlays read their close handler through a ref anyway.
  const closeModelSheet = () => setModelSheetOpen(false)
  const closeComposerOptions = () => setPlusSheetOpen(false)
  const closePhoneMenu = () => setPhoneMenuOpen(false)
  // Anything for "+" to offer at all; with nothing, there is no "+".
  const hasComposerOptions = caps.canAttachImages || caps.canAttachDocuments || !orgMember || caps.imageGenerationTrigger === 'composer'
  // What the fullscreen strip says in place of the header: the conversation on
  // screen, and whether another one is answering or holds an unread reply —
  // the per-tab dots it would otherwise hide.
  const activeTabEntry = activeTabKey === null ? undefined : tabs.find(tb => tb.key === activeTabKey)
  const activeTabLabel = activeTabEntry ? tabLabel(activeTabEntry) : 'ClawBox'
  // The strip: main, then the popup's own sessions — or, in a tab's own
  // window, that tab alone, named as the main chat's strip names it.
  const stripTabs = windowSession
    ? [{ key: windowSession, label: activeTabEntry ? activeTabLabel : windowTitle ?? '', main: false }]
    : [{ key: mainSessionKey, label: 'ClawBox', main: true }, ...tabs.map(tb => ({ key: tb.key, label: tabLabel(tb), main: false }))]
  // The main chat and a tab's own window are on the page together, the tab
  // on both strips: the window names its element ids apart.
  const idSuffix = windowSession ? `-window-${tabDomId(windowSession)}` : ''
  // "Open in new window" (TASK-3648): the tab on screen gets a window of its
  // own beside this chat — on its left where there is room, else on its
  // right — and this chat goes back to main. The tab stays on the strip, so
  // closing that window loses nothing. Beside a DOCKED chat it stays on the
  // desktop's side: the panel stands above every window and would cover it.
  const openTabInWindow = () => {
    if (!onOpenInWindow || activeTabKey === null || !activeTabEntry) return
    const r = popupRef.current?.getBoundingClientRect()
    const leftOf = r ? r.left - DESKTOP_GAP - size.w : 0
    const x = !r ? 0
      : panelMode ? (dockSide === 'left' ? r.right + DESKTOP_GAP : Math.max(VIEWPORT_MARGIN, leftOf))
      : leftOf >= VIEWPORT_MARGIN ? leftOf : r.right + DESKTOP_GAP
    const at = r ? clampFloatingRect({ x, y: r.top, width: size.w, height: size.h }, VIEWPORT_MARGIN) : null
    carryComposer(activeTabKey)
    onOpenInWindow(activeTabKey, activeTabLabel, at, installOf(activeTabKey))
    leaveTab(activeTabKey)
  }
  const shownSessionKey = activeTabKey ?? mainSessionKey
  // The coding cards this tab draws: the runs and teams asked for from it. A
  // ClawBox user's chat is none the box records a run's origin for.
  const chatCodingCards = cardsForChat(codingCards, chatUser === null ? chatOriginKey(activeTabKey) : null, activeTabKey === null)
  const stripActivity: 'busy' | 'unread' | null = [...busyKeys].some(k => !!k && k !== shownSessionKey)
    ? 'busy'
    : [...unreadKeys].some(k => !!k && k !== shownSessionKey) ? 'unread' : null
  // Upright the slim bar stands in for the whole header (TASK-2778). It stays
  // in the tree, hidden, for the tab ids the transcript is labelled by.
  const headerHidden = (fullscreenChat && !headerPeek) || portraitComposer
  // The menu's conversations: main first, then the tabs, with the strip's
  // busy and unread facts and names.
  const phoneChats: ChatPhoneMenuChat[] = !(portraitComposer && phoneMenuOpen) ? [] : [
    { key: mainSessionKey, label: 'ClawBox', main: true },
    ...tabs.map(tb => ({ key: tb.key, label: tabLabel(tb), main: false })),
  ].map(chat => {
    const active = chat.main ? activeTabKey === null : activeTabKey === chat.key
    const busy = !!chat.key && busyKeys.has(chat.key)
    const unread = !!chat.key && !active && unreadKeys.has(chat.key)
    const name = busy ? t('chat.tabBusy', { label: chat.label })
      : unread ? t('chat.tabUnread', { label: chat.label })
      : chat.label
    return { ...chat, active, busy, unread, name }
  })
  // In one place only: the phone's bar, the fullscreen strip, or the header.
  const renderBell = (size: number) => pinned ? null : (
    <ChatRequestBell
      requests={bell.requests}
      chatName={(key) => stripTabs.find(tab => tab.key === key)?.label ?? ''}
      onOpen={(request) => { void openRequest(request) }}
      size={size}
      onPointerDown={stopHeaderDrag}
    />
  )
  const renderViewControls = (size: number) => (
    <>
      <ChatTextSizeButton open={textSizeOpen} onToggle={() => setTextSizeOpen(open => !open)} controls={TEXT_SIZE_BAR_ID} size={size} />
      <ChatFullscreenButton fullscreen={fullscreenChat} onToggle={toggleFullscreenChat} size={size} />
    </>
  )
  // A labelled mic on both: the phone's says it in one word and is 44px high.
  //
  // Both states take a press-and-hold (pressVoiceButton): the button must not
  // scroll the page, select text or open a long-press menu under a finger
  // that is holding it to talk.
  const renderVoiceButton = (large: boolean) => {
    if (voice.state === 'recording') {
      const stopLabel = heldToSend
        ? (heldToSend === 'key' ? t("chat.voice.holdingKey", { key: HOLD_TO_TALK_KEY }) : t("chat.voice.holding"))
        : t("chat.voice.stop")
      return (
        <button
          onClick={(e) => { if (!clickWasThePress(e)) sendRecording() }}
          onPointerDown={pressVoiceButton}
          onContextMenu={(e) => e.preventDefault()}
          title={stopLabel}
          aria-label={heldToSend ? stopLabel : `${t("chat.send")} — ${stopLabel}`}
          data-testid="voice-stop"
          data-size={large ? 'large' : 'compact'}
          data-held={heldToSend ?? undefined}
          className={large ? `chat-voice-large chat-voice-large--recording${heldToSend ? ' chat-voice-large--held' : ''}` : 'chat-voice-pill'}
          style={HOLD_SURFACE_STYLE}
        >
          <span className="material-symbols-rounded" style={{ fontSize: large ? 38 : 22 }}>{large ? 'stop' : 'stop_circle'}</span>
          <span className="chat-voice-label" data-keep={t(large ? "chat.voice.short" : "chat.voice.message")}>{t("chat.send")}</span>
        </button>
      )
    }
    const disabled = !canWrite || callUp || voice.state === 'requesting' || voice.state === 'transcribing'
    // On an origin the browser will not open a microphone on, the button says
    // WHY on hover and to a screen reader, instead of naming an action it
    // cannot perform. It stays clickable: a click opens the tunnel popup.
    const label = captureAvailability === 'insecure' ? t("chat.voice.insecureContext") : t("chat.voice.record")
    // The hover text also says the button can be held, and which key does the
    // same — the one place the shortcut is written down.
    const hint = captureAvailability === 'insecure' ? label : t("chat.voice.recordHint", { key: HOLD_TO_TALK_KEY })
    const icon = voice.state === 'transcribing' ? 'hourglass_top' : 'mic'
    const record = (e: React.MouseEvent) => { if (!clickWasThePress(e)) void startRecording() }
    if (large) {
      return (
        <button
          onClick={record}
          onPointerDown={disabled ? undefined : pressVoiceButton}
          onContextMenu={(e) => e.preventDefault()}
          disabled={disabled}
          title={hint}
          aria-label={label}
          aria-keyshortcuts={HOLD_TO_TALK_KEY}
          data-testid="voice-record"
          data-size="large"
          className={voice.state === 'transcribing' ? 'chat-voice-large chat-voice-large--busy' : 'chat-voice-large'}
          style={HOLD_SURFACE_STYLE}
        >
          <span className="material-symbols-rounded" style={{ fontSize: 38 }}>{icon}</span>
          <span className="chat-voice-label">{t("chat.voice.short")}</span>
        </button>
      )
    }
    return (
      <button
        onClick={record}
        onPointerDown={disabled ? undefined : pressVoiceButton}
        onContextMenu={(e) => e.preventDefault()}
        disabled={disabled}
        title={hint}
        aria-label={label}
        aria-keyshortcuts={HOLD_TO_TALK_KEY}
        data-testid="voice-record"
        data-size="compact"
        className="chat-voice-pill"
        style={HOLD_SURFACE_STYLE}
      >
        <span className="material-symbols-rounded" style={{ fontSize: 22 }}>{icon}</span>
        <span className="chat-voice-label">{t("chat.voice.message")}</span>
      </button>
    )
  }

  // One row of the transcript. Keyed by position, as the bubbles always were.
  const renderRow = (msg: ChatMessage, i: number) => {
          const longKey = `${i}:${msg.timestamp}`;
          // Which model actually answered, as the turn recorded it. The header
          // pills are a request; this is the record — the one thing on screen
          // that settles "which model are you" after a mid-conversation
          // switch. Provider by its full display name, model by its full id —
          // a record, so nothing is trimmed off it; nothing when not recorded.
          const served = msg.role === 'assistant' && msg.model
            ? `${msg.provider ? `${hermesProviderName(msg.provider)} · ` : ''}${msg.model}`
            : null;
          const hasAudio = (msg.audio?.length ?? 0) > 0;
          return (
            <Fragment key={i}>
            <ChatMessageRow
              msg={msg}
              longKey={longKey}
              expanded={expandedLong.has(longKey)}
              onToggleExpand={toggleLongMessage}
              served={served}
              t={t}
              onPreview={setPreview}
              onOpenEmail={setOpenEmailUid}
              // Only a bubble with a player reads the notes: the rest get one
              // constant, so a note landing on today's reply leaves them alone.
              cloudSpoken={hasAudio ? cloudSpoken : NO_AUDIO_NOTES}
              autoplayBlocked={hasAudio ? autoplayBlocked : NO_AUDIO_NOTES}
              onOpenProviders={openProvidersFromNotice}
              onSwitchTo={switchFromNotice}
              terminal={terminal}
            />
            {chatCall.cardsAfter(i)}
            </Fragment>
          );
  }
  // What the assistant asked, beside the turn that asked it (`asksAt`).
  const asks = <>
        {/* Attached to the IN-FLIGHT turn, next to the pills, and never to a
            message: see the note on `clarifies` above for why this is the one
            thing a turn produces that is deliberately not persisted. */}
        {!reloadingSkill && clarifies.map(card => (
          <ClarifyPrompt key={card.requestId} card={card} onAnswer={answerClarify} />
        ))}

        {/* The agent's own `ask_user` question, one card per request.
            OpenClaw only, and not by a harness check here but by construction:
            they arrive on the gateway socket, and a Hermes box raises none —
            its equivalent is the clarify card above. Beside the clarifies for
            the same reason they sit there: this is the turn STOPPING to ask,
            not something it has already done. */}
        {!reloadingSkill && questions.map(card => (
          <AskUserPrompt key={card.id} card={card} nowMs={questionNow} onAnswer={answerQuestion} />
        ))}

        {/* Operator approvals, one card each, beside the mail they resemble.
            OpenClaw only, and not by a harness check here but by construction:
            they arrive on the gateway socket, and a Hermes box has none — its
            own approvals are answered by `hermes-dashboard-turn.ts` the moment
            they are raised, so there is never one of these waiting there. */}
        {!reloadingSkill && approvals.map(card => (
          <ApprovalPrompt
            key={card.id}
            card={card}
            nowMs={approvalNow}
            onDecide={decideApproval}
            pendingCount={actionableApprovals.length}
            onAllowAll={allowAllApprovals}
          />
        ))}
  </>

  return (
    <>
    <NewAppCardSlot card={newApp} />
    {splitPane}
    {chatCall.view}
    <div
      data-testid="chat-popup"
      className="chat-surface"
      // A tab's own window, or the split's second chat: named by its session,
      // so "go to that tab" can find where it is on screen.
      data-chat-session={windowSession}
      data-chat-split-part={paneBox ? 'pane' : boxes ? 'main' : undefined}
      data-chat-split-follower={paneBox ? '' : undefined}
      data-chat-resizable={!mobile && !panelMode ? '' : undefined}
      // A window the Screenshot overlay can pick, like an app window (TASK-3648)
      // — on the desktop: a phone's full-screen chat is the screen, not a window.
      data-chat-window={mobile ? undefined : ''}
      // Hook for the phone-sized touch targets in globals.css (.chat-mobile).
      data-chat-mobile={mobile || undefined}
      data-chat-portrait={portraitComposer || undefined}
      inert={leaving}
      ref={popupRef}
      // On the CAPTURE phase: the header, the pills and the composer all stop
      // their own pointer events, and a click that raises no surface is a click
      // that leaves the chat buried under the window that covered it.
      onPointerDownCapture={onFocus}
      // Files and folders dragged from the owner's computer attach to the
      // composer wherever on the chat they are let go.
      {...drop.dropHandlers}
      style={{
        position: 'fixed',
        ...posStyle,
        // The split's share of the panel: this chat's top and bottom edge.
        ...(paneBox ?? (panelMode ? boxes?.main : undefined)),
        ...(panelMode
          ? { width: tablet ? tabletPanelWidth : drawnPanelWidth ?? panelWidth ?? undefined, minWidth: MIN_CHAT_WIDTH, height: 'auto', maxHeight: 'none', /* square, as the window it stands against */ borderRadius: splitShown || paneBox ? 18 : 0 }
          : mobile
            ? {
                width: 'auto', maxHeight: 'none', borderRadius: 0,
                // Full-screen on a phone, the installed app included: the header
                // must clear the status bar / notch and the composer — with the
                // big microphone in it — the gesture bar, or the one control a
                // driver reaches for sits under the system's own. Under a
                // trial box's banner (`barInset`) the banner already clears it.
                paddingTop: barInset > 0 ? 0 : 'env(safe-area-inset-top, 0px)',
                // Above that, the bar's handle strip, as under every app
                // window — or, with the keyboard up, only what it covers.
                paddingBottom: keyboardPx ?? `calc(${PHONE_HANDLE_PX}px + env(safe-area-inset-bottom))`,
                // Too little room above a keyboard cuts the header, never the message box.
                justifyContent: keyboardPx === null ? undefined : 'flex-end',
                boxSizing: 'border-box',
              }
            : {
                width: size.w,
                minWidth: MIN_CHAT_WIDTH,
                height: size.h,
                // The un-dragged popup is anchored from the BOTTOM (bottom:170
                // above the mascot / bottom:65 in tray mode), so the height
                // budget must subtract that anchor too — the old flat
                // `100vh - 60px` let a 500px-tall popup shove its header (pills,
                // close button) off the TOP of short/zoomed viewports, which
                // looked completely broken. Reserve anchor + 12px top margin,
                // and the kiosk bar's height on the laptop (0 everywhere
                // else), which covers the top of the screen there.
                // Over a row of monitors the main one's own height, which a
                // shorter main monitor makes less than the viewport's.
                maxHeight: pos
                  ? PLACED_MAX_HEIGHT
                  : deskScreens
                    ? `${main.height - (trayMode ? 77 : 182) - barInset}px`
                    : trayMode
                    ? `calc(100vh - ${77 + barInset}px)`
                    : `calc(100vh - ${182 + barInset}px)`,
                borderRadius: 18,
              }),
        // The docked panel owns its strip and stays above the windows beside
        // it; the floating popup takes the place in the focus order the desktop
        // gives it, so the window the owner just opened is not stuck underneath
        // it with its title-bar controls covered. See `floatingZIndex`.
        //
        // A PHONE is neither: the chat is full-screen there and so is the one
        // window the desktop draws (at z 200, above the whole window band), so
        // a chat in the focus order would be opened and never seen. It stands
        // under the handle strip and Recents, and over them while the keyboard
        // is up and the strip has no room of its own.
        zIndex: mobile && keyboardPx === null
          ? DESKTOP_LAYERS.phoneChat
          : panelMode || mobile ? DESKTOP_LAYERS.chat : floatingZIndex ?? DESKTOP_LAYERS.chat,
        overflow: 'hidden',
        boxShadow: mobile ? 'none' : 'var(--chat-shadow)',
        background: 'var(--chat-ground)',
        display: 'flex',
        flexDirection: 'column',
        transformOrigin,
        // A phone's comes over the screen whole: faded in as well, it showed the
        // desktop through itself all the way up.
        opacity: visible || mobile ? 1 : 0,
        // Resting transform. On desktop the entrance is driven by the
        // `clawChatBurstIn` keyframes below (a spring burst OUT of the mascot
        // with an overshoot, a tilt-wobble and an orange energy-glow flash),
        // which override this while playing and settle back onto scale(1).
        // Mobile slides up, and down again; a drag pins it to the resting state
        // — and keeps it there until the chat is next opened, so the render
        // after a drop does not put the burst back and play it again.
        transform: visible ? 'scale(1) translateY(0)' : (mobile ? 'translateY(100%)' : 'scale(0.72) translateY(14px)'),
        animation: (visible && !mobile && !paneBox && !dragRef.current && !burstTakenByDragRef.current)
          ? 'clawChatBurstIn 0.3s var(--ease-emphasis) both'
          : undefined,
        // Mobile / drag still use a transition; the desktop entrance is the
        // keyframe animation, so we only transition opacity there to avoid
        // fighting it. No transition mid-drag so the window tracks 1:1.
        transition: dragRef.current
          ? 'none'
          : mobile
            // No overshoot: springing past the edge showed a strip of the desktop.
            ? (phoneSlides() ? `transform ${PHONE_SLIDE_MS}ms cubic-bezier(0.32, 0.72, 0, 1)` : 'none')
            : 'opacity 0.18s ease',
        pointerEvents: visible ? 'auto' : 'none',
        willChange: 'transform, opacity',
      }}
    >
      <ChatDropOverlay active={drop.dragActive} t={t} />
      {/* The popup grows out of the mascot (transform-origin on the container)
          and is there: no overshoot, no tilt. It opens many times a day, and the
          entrance only has to say where it came from. Transform and opacity
          alone — a filter tween repaints the whole layer every frame, which
          dropped frames on the Jetson iGPU. */}
      <style>{`@keyframes clawChatBurstIn {
        from { opacity: 0; transform: scale(0.94) translateY(14px); }
        to   { opacity: 1; transform: scale(1) translateY(0); }
      }
      @keyframes clawHeaderPulse {
        0%, 100% { opacity: 1; }
        50%      { opacity: 0.35; }
      }
      /* Hidden until hover — but ONLY where a pointer can hover, and never
         merely transparent. A touch surface has no hover state and most mobile
         browsers apply :hover on tap, so an unconditional rule left an INVISIBLE
         restart sitting on the main plate that one tap could reveal and fire —
         and it makes the agent forget the thread, with no confirmation. Inside
         the query, pointer-events:none says the same thing to the pointer
         that CAN hover: while it is invisible it is not clickable either. */
      @media (hover: hover) and (pointer: fine) {
        .claw-tab-hover-close { opacity: 0; pointer-events: none; transition: opacity 0.12s ease; }
        .claw-tab-plate:hover .claw-tab-hover-close,
        .claw-tab-plate:focus-within .claw-tab-hover-close { opacity: 1; pointer-events: auto; }
      }`}</style>
      {/* Header — drag handle (desktop) / simple bar (mobile).
          A real bar in the flow, not a strip floating over the transcript.
          The floating version faded from the shell colour to transparent
          over ~44px, and the first line of every reply scrolled up under it
          half-visible behind the buttons — which read as a rendering glitch,
          not as a design. At 40px this costs 4px more than the top padding
          the strip needed, and buys the popup the title and the connection
          state every other desktop window carries (ChromeWindow's title bar
          is the same recipe: solid ground, one hairline). Same ground and
          hairline as the composer below, so the two bars frame the
          transcript symmetrically. Still no backdrop blur — a per-frame
          filter on the Jetson iGPU is the frame drop the burst animation's
          note warns about, and a solid bar needs none. */}
      {/* Fullscreen chat on a phone: all that stays of the header is this slim
          strip. Its toggle opens the header UNDER it — the strip never moves,
          so neither does the control that was just pressed. */}
      {fullscreenChat && (
        <ChatHeaderStrip
          headerId={HEADER_REGION_ID}
          headerOpen={headerPeek}
          onToggleHeader={setHeaderPeek}
          label={activeTabLabel}
          activity={stripActivity}
          summary={!composerOptionsOpen ? pillSummary : undefined}
        >
          {renderBell(32)}
          {renderViewControls(32)}
        </ChatHeaderStrip>
      )}
      {/* Upright, the only header: the menu, and the conversation's name once
          there is a conversation (TASK-2778). */}
      {portraitComposer && (
        <ChatPhoneBar
          menuOpen={phoneMenuOpen}
          menuId={PHONE_MENU_ID}
          onOpenMenu={() => setPhoneMenuOpen(true)}
          title={messages.length > 0 ? activeTabLabel : undefined}
          activity={stripActivity}
        >
          {renderBell(44)}
        </ChatPhoneBar>
      )}
      <div
        data-testid="chat-header"
        className="chat-header"
        id={HEADER_REGION_ID + idSuffix}
        // Out of the layout AND the accessibility tree while folded, never just
        // transparent; the strip's toggle is how both get it back.
        hidden={headerHidden || undefined}
        onPointerDown={mobile || panelMode ? undefined : onDragStart}
        // A tab's own window fills the desktop on a double-click of its header, and goes back on the next.
        onDoubleClick={canMaximize ? (e) => { if (!(e.target as Element).closest('button, [role="tab"]')) toggleMaximize() } : undefined}
        style={{
          flexShrink: 0,
          minHeight: 46,
          display: headerHidden ? 'none' : 'flex',
          alignItems: 'center',
          // The phone header carries two more controls outside fullscreen; a
          // tighter gap keeps the tab its room on a 360px screen.
          gap: 2,
          padding: '0 9px 0 10px',
          userSelect: 'none',
          cursor: mobile || panelMode ? 'default' : 'grab',
          touchAction: 'none',
        }}>
        {/* The tabs. No status dot beside them (the owner asked for it gone):
            the composer already gates itself and says "Connecting…" in words,
            and connected is the normal state. The per-tab dots remain — they
            carry per-conversation facts (busy / unread) the composer cannot. */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
          {/* The tabs: main first, then the popup's own sessions, in the
              order they were opened. Alone, main wears no plate — it reads as
              the title it used to be. The row scrolls sideways past ~4 tabs
              rather than wrapping into a second header row. */}
          <div
            role="tablist"
            aria-label={t('chat.tabList')}
            data-testid="chat-tabs"
            style={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0, flex: 1, overflowX: 'auto', scrollbarWidth: 'none' }}
          >
            {stripTabs.map(tab => {
              const active = tab.main ? activeTabKey === null : activeTabKey === tab.key
              const busy = !!tab.key && busyKeys.has(tab.key)
              // On screen in the split or in a window of its own: marked, and
              // choosing it goes there (`switchSession`).
              const place = tab.main || pinned ? null : placeOf(tab.key)
              const unread = !!tab.key && !active && !place && unreadKeys.has(tab.key)
              const switchable = status === 'connected' && !active && !!tab.key
              const select = () => { if (switchable) void switchSession(tab.key) }
              // A tab can be dragged out of the strip: into the split, or onto
              // the desktop. Not main, not one already placed, and not one
              // that is answering or waiting for its picture (the same rule as "Open in new window").
              const draggable = !tab.main && !pinned && !mobile && !place && status === 'connected' && !busy && !drawingTabs.has(tab.key) && !(active && sending) && (panelMode || !!onOpenInWindow)
              return (
                /* The plate is the WRAPPER, and the tab and its control are
                   siblings inside it. role="tab" makes its descendants
                   presentational, so a close button nested in it was one opaque
                   element to assistive tech and, at tabIndex -1, unreachable
                   from the keyboard. Putting the background and hover on the
                   wrapper keeps what the owner asked for — one plate, the ✕ part
                   of it, not a separate control that happens to sit beside it —
                   while each action keeps its own semantics and focus stop. */
                <div
                  key={tab.main ? 'main' : tab.key}
                  className="claw-tab-plate"
                  data-active={active || undefined}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0,
                    // minWidth so a short auto-label ("Chat 2") makes the same
                    // plate as a long one: without it every tab was exactly as
                    // wide as its text, and the whole strip re-flowed the moment
                    // a tab was renamed from the owner's first message.
                    padding: '3px 10px', borderRadius: 9, minWidth: 92, maxWidth: 170, minHeight: 26,
                    // Alone, main wears no plate: it is the title.
                    ...(active && tabs.length === 0 && !windowSession ? { background: 'transparent' } : {}),
                    color: active ? 'var(--chat-ink)' : 'var(--chat-ink-3)',
                    fontSize: 13, fontWeight: 600,
                    userSelect: 'none', transition: 'background 0.15s, color 0.15s',
                  }}
                >
                  <div
                    role="tab"
                    // Roving, per the ARIA tabs pattern: the strip is ONE tab
                    // stop, not one per conversation — eight open chats used to
                    // mean eight presses to reach the composer.
                    tabIndex={active ? 0 : -1}
                    aria-selected={active}
                    // The other half of the ARIA tabs pattern: a `tab` that
                    // controls nothing leaves assistive tech with a strip of
                    // buttons and no way to say what selecting one changed.
                    // One panel for every tab, because the transcript IS the
                    // panel — it is re-read for the conversation that was
                    // selected rather than swapped for a second element.
                    id={tabDomId(tab.main ? null : tab.key) + idSuffix}
                    aria-controls={TRANSCRIPT_PANEL_ID + idSuffix}
                    data-testid="chat-tab"
                    data-session-key={tab.key}
                    // Both dots are aria-hidden decoration, so without this a
                    // conversation that is still answering, one holding a reply
                    // nobody has read, and an idle one all read alike: colour
                    // and shape were carrying the fact by themselves.
                    aria-label={place ? t(place === 'split' ? 'chat.tabInSplit' : 'chat.tabInWindow', { label: tab.label })
                      : busy ? t('chat.tabBusy', { label: tab.label })
                      : unread ? t('chat.tabUnread', { label: tab.label })
                      : tab.label}
                    title={place ? t(place === 'split' ? 'chat.tabInSplit' : 'chat.tabInWindow', { label: tab.label }) : tab.label}
                    data-placed={place ?? undefined}
                    onPointerDown={draggable ? (e) => { stopHeaderDrag(e); tabDrag.begin(e, tab.key, tab.label) } : stopHeaderDrag}
                    onClick={select}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(); return }
                      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
                      // MANUAL activation: the arrows move focus, Enter opens.
                      // Automatic activation is the other half of the pattern
                      // and wrong here — every step would spend a history read
                      // on a conversation nobody asked to see.
                      e.preventDefault()
                      const strip = e.currentTarget.closest('[role="tablist"]')
                      const all = [...(strip?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])]
                      const at = all.indexOf(e.currentTarget)
                      if (at < 0 || all.length < 2) return
                      all[(at + (e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length]?.focus()
                    }}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1,
                      cursor: switchable ? 'pointer' : 'default',
                      // The finger scrolls the strip sideways; a vertical move is the drag's.
                      touchAction: draggable ? 'pan-x' : undefined,
                      // The plate's padding is on the wrapper, so push the focus
                      // ring out to the plate's edge rather than hugging the text.
                      outlineOffset: 4,
                    }}
                  >
                    {place && (
                      <span data-testid="chat-tab-placed" aria-hidden="true" className="material-symbols-rounded" style={{ fontSize: 15, flexShrink: 0 }}>{place === 'split' ? 'splitscreen' : 'web_asset'}</span>
                    )}
                    {busy && (
                      <span data-testid="chat-tab-busy" aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--chat-accent)', flexShrink: 0, animation: 'clawHeaderPulse 1.2s ease-in-out infinite' }} />
                    )}
                    {!busy && unread && (
                      <span data-testid="chat-tab-unread" aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--chat-ok)', flexShrink: 0 }} />
                    )}
                    <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0, flex: 1 }}>{tab.label}</span>
                  </div>
                  {!tab.main && active && !pinned && (
                    /* ONE click closes — the old first tap only armed a red
                       "Close tab?" in place, which is the confirmation the owner
                       was seeing and did not want. Neutral, on the plate's own
                       hover ladder rather than a raw red tint. A native button:
                       focusable in the tab order, Enter and Space for free. */
                    <button
                      type="button"
                      onPointerDown={stopHeaderDrag}
                      onClick={(e) => { e.stopPropagation(); closeTab(tab.key) }}
                      aria-label={t('chat.tabClose')}
                      title={t('chat.tabClose')}
                      data-testid="chat-tab-close"
                      className="chat-icon-button"
                      style={TAB_CONTROL_STYLE}
                    >
                      <TabControlGlyph />
                    </button>
                  )}
                  {tab.main && active && (
                    /* Revealed on hover of the PLATE (`.claw-tab-plate:hover`),
                       which is the fix for a dead style: the reveal rule used
                       to be `[role="tab"]:hover .claw-tab-hover-close` while the
                       button sat beside role="tab", so the descendant selector
                       never matched and the button stayed at opacity 0 —
                       invisible, still clickable, and invisible to jsdom too,
                       which is why the test passed. Scoping the rule to the
                       wrapper keeps the button a sibling of the tab with its
                       own focus stop; :focus-within shows it to the keyboard.
                       The hiding itself is gated on a hover-capable pointer —
                       see the rule — so a touch surface, which has no hover to
                       reveal anything with, simply always shows it. */
                    <button
                      type="button"
                      onPointerDown={stopHeaderDrag}
                      onClick={(e) => { e.stopPropagation(); if (!startingSession) void startNewSession() }}
                      aria-label={t('chat.tabRestart')}
                      title={t('chat.tabRestart')}
                      data-testid="chat-tab-restart"
                      className="claw-tab-hover-close chat-icon-button"
                      style={TAB_CONTROL_STYLE}
                    >
                      <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 15 }}>restart_alt</span>
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        </div>
        {!fullscreenChat && !portraitComposer && renderBell(mobile ? 40 : 28)}
        {onOpenFull && (
          <button
            onPointerDown={stopHeaderDrag}
            onClick={() => { onOpenFull(); onClose() }}
            title={tr('chat.openFullUi', 'Open full UI')}
            className="chat-icon-button"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M8 3H5a2 2 0 00-2 2v3m18 0V5a2 2 0 00-2-2h-3m0 18h3a2 2 0 002-2v-3M3 16v3a2 2 0 002 2h3" />
            </svg>
          </button>
        )}
        {/* A side tab on screen can move to a window of its own (TASK-3648). */}
        {onOpenInWindow && !mobile && !pinned && activeTabKey !== null && (
          <button
            onPointerDown={stopHeaderDrag}
            onClick={openTabInWindow}
            // Not mid-turn: the run on screen is this chat's to finish painting, a picture it waits for too.
            disabled={status !== 'connected' || sending || drawing}
            title={t('chat.openInWindow')}
            aria-label={t('chat.openInWindow')}
            data-testid="chat-open-in-window"
            className="chat-icon-button"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6M15 3h6v6M10 14L21 3" />
            </svg>
          </button>
        )}
        {/* The same tab, below the main chat in the docked panel (TASK-3880). Kept
            focusable while it cannot act, so the reason is read, not guessed at. */}
        {!mobile && !pinned && panelMode && activeTabKey !== null && (
          <button
            onPointerDown={stopHeaderDrag}
            onClick={() => { if (!splitBlocked && status === 'connected' && !sending && !drawing) placeInSplit(activeTabKey, 'below') }}
            aria-disabled={splitBlocked !== null || status !== 'connected' || sending || drawing || undefined}
            title={splitBlocked ? t(splitBlocked === 'full' ? 'chat.splitFull' : 'chat.splitShort') : t('chat.splitBelow')}
            aria-label={splitBlocked ? `${t('chat.splitBelow')}. ${t(splitBlocked === 'full' ? 'chat.splitFull' : 'chat.splitShort')}` : t('chat.splitBelow')}
            data-testid="chat-split-below"
            className="chat-icon-button"
            style={splitBlocked !== null || status !== 'connected' || sending || drawing ? { opacity: 0.4, cursor: 'default' } : undefined}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <line x1="3" y1="12" x2="21" y2="12" />
              <line x1="9" y1="17" x2="15" y2="17" />
            </svg>
          </button>
        )}
        {/* A tab's own window goes back to the main chat, composer and all. */}
        {canGoBack && !mobile && (
          <button
            onPointerDown={stopHeaderDrag}
            onClick={backToMain}
            title={t('chat.backToMain')}
            aria-label={t('chat.backToMain')}
            data-testid="chat-window-back"
            className="chat-icon-button"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 14L4 9l5-5M4 9h10a6 6 0 016 6v5" />
            </svg>
          </button>
        )}
        {/* Maximize and Restore, as an app window's title bar has them. */}
        {canMaximize && (
          <button
            onPointerDown={stopHeaderDrag}
            onClick={toggleMaximize}
            title={snapped ? t('window.restore') : t('window.maximize')}
            aria-label={snapped ? t('window.restore') : t('window.maximize')}
            data-testid="chat-window-maximize"
            className="chat-icon-button"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              {snapped
                ? <path d="M8 8V5a1 1 0 011-1h10a1 1 0 011 1v10a1 1 0 01-1 1h-3M4 9a1 1 0 011-1h10a1 1 0 011 1v10a1 1 0 01-1 1H5a1 1 0 01-1-1z" />
                : <rect x="4" y="4" width="16" height="16" rx="2" />}
            </svg>
          </button>
        )}
        {/* New tabs open on the main chat's strip; a tab's own window holds one. */}
        {!pinned && (
        <button
          onPointerDown={stopHeaderDrag}
          onClick={newTab}
          // A new tab needs the main key: the hello brings the gateway's, and
          // a harness with no handshake binds its own on connect.
          disabled={status !== 'connected'}
          title={t('chat.tabNew')}
          aria-label={t('chat.tabNew')}
          data-testid="chat-new-tab"
          className="chat-icon-button"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
        )}
        {/* Beside the +: a chat with an installed agent role (TASK-3711). */}
        {!pinned && chatRoles && chatRoles.length > 0 && (
          <div ref={roleMenuRef} style={{ position: 'relative', display: 'flex', marginLeft: -6 }}>
            <button
              onPointerDown={stopHeaderDrag}
              onClick={() => setRoleMenuOpen(open => !open)}
              disabled={status !== 'connected'}
              aria-expanded={roleMenuOpen}
              title={t('agentRoles.chatMenu')}
              aria-label={t('agentRoles.chatMenu')}
              data-testid="chat-new-tab-roles"
              className="chat-icon-button"
              data-on={roleMenuOpen}
              style={{ minWidth: 18 }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
            {roleMenuOpen && (
              <div
                // The popup clips what leaves it: no taller than the room under the button.
                ref={(menu) => {
                  const popup = popupRef.current?.getBoundingClientRect()
                  const button = roleMenuRef.current?.getBoundingClientRect()
                  if (menu && popup && button) menu.style.maxHeight = `${Math.min(320, popup.bottom - button.bottom - 12)}px`
                }}
                role="group"
                aria-label={t('agentRoles.chatMenu')}
                data-testid="chat-role-menu"
                onPointerDown={stopHeaderDrag}
                style={{
                  position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 30,
                  minWidth: 210, maxWidth: 280, maxHeight: 320, overflowY: 'auto', padding: 4,
                  background: 'var(--chat-raised-2)', border: '1px solid var(--chat-line-2)', borderRadius: 10,
                  boxShadow: 'var(--chat-shadow-pop)', cursor: 'default',
                }}
              >
                {chatRoles.map(role => (
                  <button
                    key={role.id}
                    type="button"
                    data-testid={`chat-role-${role.id}`}
                    onClick={() => { setRoleMenuOpen(false); void openRoleChat(roleChatDetail(role)) }}
                    className="chat-icon-button"
                    style={{
                      width: '100%', justifyContent: 'flex-start', gap: 8, padding: '7px 10px',
                      color: 'var(--chat-ink)', fontSize: 13, textAlign: 'left',
                    }}
                  >
                    <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 18, color: 'var(--chat-accent-ink)', flexShrink: 0 }}>{role.icon}</span>
                    <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{t('agentRoles.chatWith', { name: role.name })}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {/* The dock is the main chat's; a tab's own window floats. Floating,
            the chat docks to either side (TASK-3648); docked, the one button
            undocks it, from whichever side. */}
        {!mobile && !pinned && !panelMode && (
          <button
            onPointerDown={stopHeaderDrag}
            onClick={() => togglePanelMode('left')}
            title={tr('chat.dockToLeft', 'Dock to left')}
            className="chat-icon-button"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <line x1="9" y1="3" x2="9" y2="21" />
            </svg>
          </button>
        )}
        {!mobile && !pinned && !tablet && (
          <button
            onPointerDown={stopHeaderDrag}
            onClick={() => togglePanelMode('right')}
            title={panelMode ? tr('chat.undockPanel', 'Undock panel') : tr('chat.dockToRight', 'Dock to right')}
            className="chat-icon-button"
            data-on={panelMode || undefined}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <line x1={panelMode && dockSide === 'left' ? 9 : 15} y1="3" x2={panelMode && dockSide === 'left' ? 9 : 15} y2="21" />
            </svg>
          </button>
        )}
        {/* A phone outside fullscreen: the text size and the way into
            fullscreen chat. In fullscreen both live on the strip instead. */}
        {mobile && !fullscreenChat && !portraitComposer && renderViewControls(40)}
        {mobile ? (
          // On a phone the chat is where the page LANDS (src/lib/mobile-chat-first.ts),
          // so closing it is not dismissing a popup but going to the desktop
          // behind it — said in words, on a finger-sized target, rather than
          // as a small X that reads as "quit".
          <button
            data-testid="chat-popup-close"
            onClick={onClose}
            aria-label={t("chat.showDesktop")}
            title={t("chat.showDesktop")}
            style={{
              background: 'var(--chat-fill-2)', border: 'none', color: 'var(--chat-ink-2)',
              cursor: 'pointer', minHeight: 36, padding: '0 10px', borderRadius: 10,
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              fontSize: 12.5, fontFamily: 'inherit', flexShrink: 0,
            }}
          >
            <span aria-hidden className="material-symbols-rounded" style={{ fontSize: 18 }}>apps</span>
            <span>{t("chat.desktop")}</span>
          </button>
        ) : (
        <button
          data-testid="chat-popup-close"
          onPointerDown={stopHeaderDrag}
          onClick={leave}
          aria-label={t("window.close")}
          className="chat-icon-button"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
        )}
      </div>

      {mobile && textSizeOpen && !portraitComposer && (
        <ChatTextSizeBar id={TEXT_SIZE_BAR_ID} scale={textScalePref} onChange={setTextScalePref} />
      )}

      {onLocalAi && !localAiBannerDismissed && (
        <LocalAiChatBanner onDismiss={dismissLocalAiBanner} />
      )}
      {localAiLean && <LocalAiLeanNote />}

      {/* Messages area — sits under the header bar in the flow, so it needs
          no clearance beyond its own breathing room.

          It is the tab strip's PANEL: `aria-labelledby` names whichever tab is
          selected, so the conversation on screen is announced as that tab's
          content. `tabIndex={0}` because a scrollable region has to be
          reachable by keyboard — several of its bubbles carry nothing
          focusable, and the transcript is the one thing here worth paging
          through. */}
      <div
        ref={transcriptRef}
        id={TRANSCRIPT_PANEL_ID + idSuffix}
        role="tabpanel"
        aria-labelledby={tabDomId(activeTabKey) + idSuffix}
        tabIndex={0}
        data-testid="chat-transcript"
        // The phone's text size, applied to each entry of the conversation
        // (globals.css, `[data-chat-text-scale]`) and to nothing around it.
        data-chat-text-scale={textScale !== 1 ? textScale : undefined}
        className="chat-transcript"
        style={textScale !== 1 ? { '--chat-text-scale': String(textScale) } as React.CSSProperties : undefined}
      >
        {((status === 'connecting' && !away) || reloadingSkill) && (reloadingSkill || messages.length === 0) && (
          reloadingSkill ? (
            <div className="chat-state">
              <style>{`@keyframes clawReloadFill { from { transform: scaleX(0.04) } to { transform: scaleX(0.9) } }`}</style>
              <ChatSpinner size={24} />
              {/* Two states only: a skill change no longer restarts the gateway,
                  so it never raises this overlay (TASK-508). Worded through `tr`
                  with the English as the floor, not bare `t`: the regression
                  tests that pin a terminal socket failure TEARING THIS OVERLAY
                  DOWN (TASK-712) assert on the English words. */}
              <span className="chat-state-title" role="status">{tr('chat.switchingProvider', 'Switching AI provider...')}</span>
              <div className="chat-meter" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={reloadProgress >= 100 ? 100 : undefined} aria-busy={reloadProgress < 100} aria-label={tr('chat.reloadProgress', 'Reload progress')}>
                {/* Compositor-only fill: a scaleX keyframe eases 0→90% and holds;
                    when the gateway answers (reloadProgress hits 100) it gives way
                    to a transition to full. No JS ticks, no layout — smooth even
                    while the box is pinned restarting the gateway. */}
                <span style={{
                  transform: reloadProgress >= 100 ? 'scaleX(1)' : 'scaleX(0.04)',
                  transition: reloadProgress >= 100 ? 'transform 0.3s ease-out' : undefined,
                  animation: reloadProgress >= 100 ? undefined : 'clawReloadFill 14s cubic-bezier(0.16, 1, 0.3, 1) forwards',
                }} />
              </div>
              <span style={{ fontSize: 13, color: 'var(--chat-ink-3)' }}>{tr('chat.reloadMayTake', 'This may take up to 30 seconds')}</span>
            </div>
          ) : (
            <ChatConnectingState>{t("chat.connectingGateway")}</ChatConnectingState>
          )
        )}

        {(status === 'connected' || away) && !reloadingSkill && messages.length === 0 && !chatCall.hasWords && !streaming && !sending && !isBootstrappingHistory && !restoreState && (!transcriptRead && caps.canListHistory ? (
          // Still being read. Held back for a moment, so a read that answers at
          // once goes straight from nothing to the conversation.
          <ChatReadingState testId="chat-transcript-loading" label={t("chat.connectingPlaceholder")} />
        ) : (
          <ChatEmptyState
            hermes={harnessId === 'hermes'}
            chat={chatOriginKey(activeTabKey)}
            user={chatUser ?? (viewer && !viewer.isOwner ? viewer.username : null)}
            owner={ownerConfirmed && chatUser === null && !orgMember}
            onSuggest={viewer === undefined ? undefined : sendSuggestion}
          />
        ))}

        {/* One memoised row per message (ChatMessageRow.tsx): a render of the
            popup — a keystroke, a streamed chunk, a clock — no longer parses
            the Markdown of the whole conversation again. Keyed by position,
            as the bubbles always were, so their own state stays put. */}
        {!reloadingSkill && chatCall.cardsAfter(-1)}
        {/* One list, the answered cards in it: a row that moved to another one would start again. */}
        {!reloadingSkill && messages.flatMap((msg, i) => (i === asksAt ? [<Fragment key="asks">{asks}</Fragment>, renderRow(msg, i)] : [renderRow(msg, i)]))}

        {!reloadingSkill && <ToolCallPills toolCalls={toolCalls} runningLabel={t("chat.running")} />}

        {/* Not tool pills: `coding_agent_run` returns its run id in
            milliseconds while the run itself works for minutes, so these are
            fed by the device's run record. They stay after the run ends and
            report the outcome — a badge that vanished with the run was gone
            before the owner had read the message above it, since runs here
            take 9-15 seconds. See src/lib/use-coding-agent-activity.ts.
            A card leaves two ways: the owner's own × on it —
            `dismissedCodingRuns`, for good, across a closed chat and a reload
            — or five seconds after the chat saw its run finish cleanly —
            `autoHiddenCodingRuns`. The 🤖 chip at the end of the transcript
            brings only the second kind back, where it was. */}
        {/* THIS TAB'S OWN. The poll is box-wide; a run or team record names the
            chat that asked for it (`originSessionKey`, TASK-3059), and each tab
            draws only those — a card drawn in every tab claimed the work
            belonged to whichever chat happened to be open. The main session's
            key is stored as null here, `main` on the record (chatOriginKey). */}
        <CodingChatCards
          cards={chatCodingCards}
          openFromChat={openFromChat}
          // A run's screenshot opens in the SAME full-size preview the generated
          // and attached images use (the portal at the end of this component).
          onPreview={previewRunShot}
          // Put away with the keyboard moved to the neighbouring card first.
          onDismissRun={dismissCodingRun}
          // Pause / Resume on a run's card: the owner's chat only.
          canControl={chatUser === null}
        />

        {/* Outgoing mail, one card per batch. Below the clarifies and above the
            image banner, i.e. at the bottom of the transcript where the turn
            that produced it just ended — this is a decision about what the
            agent has ALREADY done, so it belongs after the answer rather than
            beside the composer. */}
        {!reloadingSkill && emailBatches.map(card => (
          <EmailBatchCard
            key={card.batchId}
            card={card}
            onApprove={approveEmailBatch}
            onCancel={cancelEmailBatch}
          />
        ))}

        {asksAt === null && asks}

        {/* The picture outlives the turn that asked for it, so this banner is
            the only thing on screen during the 20-40s wait — the tool pill has
            already gone green and `sending` is back to false. */}
        {/* One banner, both waits — the agent drawing on its own and the box
            fetching on the composer's behalf look identical to the person
            waiting, and should. */}
        {!reloadingSkill && (generatingImage || drawing) && (
          <ChatStatusLine testId="chat-generating-image">{t("chat.generatingImage")}</ChatStatusLine>
        )}

        {/* Streaming message — the same plain treatment the finished answer
            gets, so nothing jumps when the turn lands. */}
        {!reloadingSkill && streaming && <StreamingReplyBubble text={streaming} t={t} />}

        {/* The status line: a small spinner, what the harness says it is
            doing (or just "Working…"), and a ticking clock for the whole
            turn. Shown for the whole run — under the stream too — because a
            moving second is the cheapest proof a long turn is alive. The
            clock is aria-hidden: a live region that re-announced itself every
            second would talk over the answer. */}
        {/* On Local AI the words say what is really happening (TASK-2127):
            shortening while a summary runs — a local turn's own, or the
            "Shorten this conversation first" the owner chose, which has no
            turn and keeps its own clock — and loading only while llama-server
            is not ready (src/lib/use-local-ai-long-chat.ts). */}
        <ChatNextReplies enabled={!!replySuggestions && !reloadingSkill && messages.length > 0} suggestions={replies.suggestions} onSend={sendReply} onEdit={editReply} onPress={keepKeyboard}>
        {!reloadingSkill && (sending || isBootstrappingHistory || longChat.shorteningSince > 0) && (
          <ChatStatusLine
            testId="chat-turn-status"
            clock={sending && turnStartedAt > 0
              ? <TurnClock startedAt={turnStartedAt} />
              : longChat.shorteningSince > 0 && <TurnClock startedAt={longChat.shorteningSince} />}
          >
            {(!sending && longChat.shorteningSince > 0) || longChat.phase === 'shortening'
              ? tr('localModels.chatCompacting', localModelsEn['localModels.chatCompacting'])
              // Ahead of the harness's own words: Hermes says "Thinking…" from
              // the moment it is asked, over a llama-server still loading.
              : longChat.phase === 'loading' ? localAiLoadingLabel
              : turnStatus ?? (
                sending && turnVerbRef.current ? `${turnVerbRef.current}…`
                : t("chat.working")
              )}
          </ChatStatusLine>
        )}
        </ChatNextReplies>

        {/* A conversation too long for the local model, or one whose summary
            ran out of time: a new chat (one click, the waiting message goes
            with it) or a summary first (TASK-2127). */}
        {longChat.offer && !reloadingSkill && (
          <LocalAiLongChatOffer
            kind={longChat.offer.kind}
            tokens={longChat.offer.tokens}
            window={longChat.offer.window}
            pendingText={longChat.offer.pending?.text ?? null}
            shortening={longChat.shorteningSince > 0}
            // A tab's own window opens no new chat: summarising is its way on.
            onNewChat={pinned ? undefined : longChat.startNewChat}
            onShorten={adapter.compactConversation ? longChat.shorten : undefined}
            onDismiss={longChat.dismiss}
          />
        )}

        {/* A conversation being brought back, or one that could not be
            (TASK-1158). While a "not yet" is being waited out, one quiet line;
            once the restore has run out of attempts or time, the reason and the
            two things that help. Try again re-reads this conversation; Start a
            new chat opens a fresh tab and leaves this one exactly as it is —
            nothing is reset or deleted, because the gateway may still be
            holding the owner's last message in it. */}
        {restoreState && !reloadingSkill && status === 'connected' && (
          restoreState.phase === 'retrying' ? (
            <ChatStatusLine testId="chat-restore-status">{tr('chat.restore.restoring', 'Restoring this conversation…')}</ChatStatusLine>
          ) : (
            <div
              data-testid="chat-restore-failed"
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
                {tr('chat.restore.hint', 'Try again, or start a new chat to carry on. Nothing in this conversation is deleted.')}
              </span>
              <div className="chat-ask-actions">
                <button
                  type="button"
                  onClick={() => {
                    setRestoreState({ key: sessionKeyRef.current, phase: 'retrying' })
                    void loadHistory({ restore: true })
                  }}
                  className="chat-button"
                  data-kind="primary"
                >{tr('chat.restore.retry', 'Try again')}</button>
                {/* New chats are the main chat's: a tab's own window holds its one session. */}
                {!pinned && <button
                  type="button"
                  onClick={newTab}
                  className="chat-button"
                >{tr('chat.restore.newChat', 'Start a new chat')}</button>}
              </div>
            </div>
          )
        )}

        {/* The box is making the sound. Under the newest bubble, where the
            reply it belongs to already is: the words land first and the voice
            follows a cold Kokoro 13-19 s later, and with nothing on screen for
            that gap the chat looked finished and then spoke out of nowhere.
            The seconds are what tells a wait from a hang — the same counter
            Settings → Voice runs while it auditions a voice. */}
        {speakingSince !== null && (
          <ChatStatusLine testId="chat-speaking-reply" icon="graphic_eq"><SpeakingReplyLabel since={speakingSince} t={t} /></ChatStatusLine>
        )}

        {/* The line above, when the voice could not speak the reply after all:
            it ends in a word rather than in silence. Where the speaking line
            was, so it reads as that wait's outcome. */}
        {speakingSince === null && speakFailure && speakFailureShown && (
          <ChatStatusLine testId="chat-speak-failed" icon="volume_off" tone="wait">
              {speakFailure.noAnswer
                ? tr('chat.speakFailed.noAnswer', 'Voice is not answering right now — try again in a moment.')
                : tr('chat.speakFailed.refused', 'The voice could not speak this reply.')}
          </ChatStatusLine>
        )}

        {queuedSends.map((q) => (
          <div key={q.id} className="chat-row" data-role="user">
            <div data-testid="chat-queued-send" className="chat-queued">
              <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 16, color: 'var(--chat-accent-ink)', flexShrink: 0 }}>schedule</span>
              {/* The pictures this turn will send, from the same object URLs
                  the composer strip drew them with; an image with no preview
                  (no object URLs here) still shows that one is attached. */}
              {q.attachments.filter(a => isPreviewableImage(a.type)).map((a, i) => a.previewUrl ? (
                <img
                  key={`${a.path}-${i}`}
                  src={a.previewUrl}
                  alt={t('chat.attachment.previewAlt', { name: a.name })}
                  style={{ width: 28, height: 28, borderRadius: 6, objectFit: 'cover', display: 'block', flexShrink: 0, background: 'var(--chat-well)' }}
                />
              ) : (
                <span key={`${a.path}-${i}`} className="material-symbols-rounded" role="img" aria-label={t('chat.attachment.previewAlt', { name: a.name })} style={{ fontSize: 18 }}>image</span>
              ))}
              {q.text && <span style={{ flex: 1 }}>{q.text}</span>}
              <button
                onClick={() => cancelQueuedSend(q.id)}
                title={t("cancel")}
                aria-label={t("cancel")}
                className="chat-icon-button"
              ><span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 17 }}>close</span></button>
            </div>
          </div>
        ))}

        {/* The way back for a coding-run card that left ON ITS OWN after a
            clean finish: ONE small round 🤖, however many went, and a tap
            brings all of them back in their places. Not for a card the owner
            put away with × — that one is gone for good, and with only those
            put away there is no chip. It is the LAST thing in the transcript
            and sticks to the scrollport's bottom-right, so it floats above the
            composer wherever the owner has scrolled to — and because it is in
            the flow, not absolutely placed, it takes its own row under the
            newest message rather than covering it. 42px: a thumb target on a
            phone. This tab's own count, like the cards it stands in for. */}
        {chatCodingCards.autoHiddenCount > 0 && (
          <ChatRestoreRunsChip ref={restoreChipRef} label={t("codingAgent.chatRestore")} onClick={restoreCodingRuns} />
        )}

      </div>

      {/* The agent's progress card, pinned at the top of the composer stack —
          in the column, so the transcript above gives up the height and the
          text box below is never covered. */}
      {progressCard && (
        <ChatProgressCard
          card={progressCard}
          onClear={clearProgressCard}
          onRefresh={refreshProgressCard}
          refreshState={progressCardRefreshState}
        />
      )}

      {/* Attachment strip.

          A pasted screenshot has no name the user recognises — the composer
          stamps it `paste-<ts>-<idx>.png` so a burst of pastes cannot collide
          on disk — so the thumbnail IS the confirmation that the right image
          is about to be sent. The file name stays beside it for the
          file-picker case and for non-images, which have no thumbnail. */}
      <ChatUploadChips uploads={uploadTracker.uploads} onCancel={uploadTracker.cancel} t={t} />
      {attachments.length > 0 && (
        <div data-testid="chat-attachments" className="chat-strip" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          {attachments.map((a, i) => (
            <div key={`${a.path}-${i}`} className="chat-chip" style={a.previewUrl ? { paddingLeft: 4 } : undefined}>
              {a.previewUrl ? (
                <ChatAttachedPicture src={a.previewUrl} alt={t('chat.attachment.previewAlt', { name: a.name })} name={a.name} onOpen={setPreview} />
              ) : (
                <span className="material-symbols-rounded" aria-hidden="true">{a.kind === 'folder' ? 'folder' : isPreviewableImage(a.type) ? 'image' : 'attach_file'}</span>
              )}
              <span className="chat-chip-name">{a.name}</span>
              {a.kind === 'folder' && typeof a.fileCount === 'number' && (
                <span data-testid="chat-attachment-folder-count" style={{ color: 'var(--chat-ink-3)', whiteSpace: 'nowrap' }}>
                  {t('chat.attachment.folderFiles', { count: a.fileCount })}
                </span>
              )}
              <button
                onClick={() => removeAttachment(i)}
                aria-label={t('chat.attachment.remove', { name: a.name })}
                className="chat-icon-button"
                style={{ minWidth: 24, minHeight: 24 }}
              >
                <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 16 }}>close</span>
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Why an attachment did not appear.

          The uploader used to return early on a non-OK response, so a rejected
          file, a full disk or an expired session all looked exactly like a
          paste that had not happened. The generic line is chosen by what the
          customer can do about it; `detail` is only ever a message the box
          produced AND that survived the leak filter in safe-error-text. */}
      {attachmentError && (
        <div
          data-testid="chat-attachment-error"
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
          <button
            onClick={() => setAttachmentError(null)}
            className="chat-link-button"
          >
            {t('chat.voice.dismiss')}
          </button>
        </div>
      )}

      {/* Hidden file input */}
      <input ref={fileInputRef} type="file" multiple accept={attachmentAcceptAttribute(caps)} style={{ display: 'none' }} onChange={handleFileSelect} />
      <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={handleFileSelect} />

      {/* Voice status. Always rendered while anything is happening: a capture
          that is running, uploading or failed must be visible, because the
          alternative is a microphone the user cannot tell is live. It is a live
          region for the same reason: the pulsing dot and the running clock are
          the only signal that the microphone opened, and a screen reader sees
          neither. Polite rather than an alert — the row also hosts the cancel,
          retry and dismiss buttons, which an assertive interrupt talks over. */}
      {/* Mounted by the CAPTURE's state, not by the capability. `canTranscribe`
          follows a credential that is re-probed at runtime, so it can flip to
          false mid-recording — and gating this on it took the pulsing dot and
          the running clock off screen while the microphone was still open,
          breaking the one invariant a live capture has. */}
      {/* Voice input on an insecure origin (TASK-2058): said up front and
          calmly, with this page on the Remote Access tunnel when it runs.
          Only where the mic is offered at all, and mounted per open of the
          chat so the tunnel is read live each time. */}
      {isOpen && caps.canTranscribe && captureAvailability === 'insecure' && !secureNoticeDismissed && voice.state === 'idle' && (
        <VoiceSecureNotice
          onDismiss={dismissSecureNotice}
          // A member of staff has no Settings → Remote Control (TASK-2826).
          onOpenRemoteAccess={orgMember ? undefined : () => openFromChat(() => dispatchOpenSettingsSection('remote'))}
        />
      )}
      {(voice.state !== 'idle' || listenPending !== null) && (
        <div
          data-testid="voice-status"
          data-held={voice.state === 'recording' && heldToSend ? heldToSend : undefined}
          role="status"
          aria-live="polite"
          className="chat-strip"
          data-tone={voice.state === 'error' ? 'bad' : undefined}
          style={{ alignItems: 'center', paddingBottom: 4, color: voice.state === 'error' ? undefined : 'var(--chat-ink)' }}
        >
          {voice.state === 'recording' && (
            <span aria-hidden="true" className="chat-rec" />
          )}
          {/* One line while a capture is live — the row sits over the composer
              and a wrapping status would push the input around every second.
              An ERROR is the opposite case: it is the only place the reason and
              the remedy are written, and a sentence cut off at "Open this
              ClawBox…" tells the owner a problem exists and hides the fix. */}
          <span style={voice.state === 'error'
            ? { flex: 1, whiteSpace: 'normal' }
            : { flex: 1, minWidth: 0, display: 'flex', gap: 6, whiteSpace: 'nowrap' }}>
            <span style={voice.state === 'error' ? undefined : { overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {listenPending !== null && t("chat.voice.opening")}
            {voice.state === 'requesting' && t("chat.voice.requesting")}
            {/* Held long enough that letting go SENDS: said in as many words,
                with the way out. One that ends itself says that; before the
                hold is long enough, or with no way to hear the pause, the
                plain "Recording". */}
            {voice.state === 'recording' && (heldToSend === 'key'
              ? t("chat.voice.holdingKey", { key: HOLD_TO_TALK_KEY })
              : heldToSend === 'pointer' ? t("chat.voice.holding")
              : sendsItself ? t("chat.voice.listening") : t("chat.voice.recording"))}
            {voice.state === 'transcribing' && t("chat.voice.transcribing")}
            {voice.state === 'error' && (
              voice.message
              || (voice.error === 'permission' ? t("chat.voice.permissionDenied")
                : voice.error === 'insecure' ? t("chat.voice.insecureContext")
                : voice.error === 'unsupported' ? t("chat.voice.unsupported")
                : voice.error === 'empty' ? t("chat.voice.nothingHeard")
                : voice.error === 'connection' ? t("chat.voice.notConnected")
                : voice.error === 'short' ? t("chat.voice.tooShort", { key: HOLD_TO_TALK_KEY })
                : t("chat.voice.failed"))
            )}
            </span>
            {/* The clock is kept out of the accessibility tree, not out of
                the page. `role="status"` is implicitly atomic, so a live
                region re-announces ALL of its text on any change inside it:
                with the elapsed time in here the row would be read out in
                full every second, for as long as the capture runs — ten
                minutes of a screen reader talking over everything else the
                user is doing. Hidden, its ticking is not a change the tree
                can see, so the announcement fires on what a listener
                actually needs: the state going recording → transcribing →
                error. Beside the sentence: a long one is cut, never the clock. */}
            {voice.state === 'recording' && <>{' '}<RecordingClock /></>}
          </span>
          {(voice.state === 'recording' || listenPending !== null) && (
            <button
              onClick={cancelVoice}
              data-testid="voice-cancel"
              className="chat-link-button"
            >{t("chat.voice.cancel")}</button>
          )}
          {voice.state === 'error' && voice.canRetry && !startingSession && (
            <button
              onClick={retryTranscribe}
              data-testid="voice-retry"
              className="chat-link-button"
            >{t("chat.retry")}</button>
          )}
          {voice.state === 'error' && (
            <button
              onClick={dismissVoiceError}
              data-testid="voice-dismiss"
              aria-label={t("chat.voice.dismiss")}
              style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0, display: 'flex' }}
            >
              <span className="material-symbols-rounded" style={{ fontSize: 14 }}>close</span>
            </button>
          )}
        </div>
      )}

      {/* The cloud-privacy line. Voice leaves the box: the recording goes to
          ClawBox AI to be turned into text. That has to be said on the surface
          where it happens, not only in a settings page nobody opens. Under the
          local-only AI lock it does not happen, so nothing is said. */}
      {/* Same reason as the status row above: whoever can start a capture must
          always be able to end one. */}
      {(voice.state === 'recording' || voice.state === 'transcribing') && !cloudAiLocked && (
        <div data-testid="voice-privacy" className="chat-strip" style={{ paddingTop: 0, paddingBottom: 4, fontSize: 12, color: 'var(--chat-ink-3)' }}>
          {t("chat.voice.privacy")}
        </div>
      )}

      {/* The header names a model this conversation will not answer with: its
          session keeps the model it started on, and the new one applies to
          the next new chat. A line over the composer, beside the pill that
          changed — nothing to dismiss and nothing in the way of sending. */}
      {chatKeepsModel && (
        <div
          data-testid="chat-model-kept"
          role="status"
          aria-live="polite"
          className="chat-strip"
        >
          <span className="material-symbols-rounded" aria-hidden="true">info</span>
          <span style={{ flex: 1 }}>{t('chat.keepsItsModel')}</span>
        </div>
      )}

      {/* A role's tab whose role was uninstalled (TASK-3711): said once, over
          the composer, and Send stays off — there is no agent to answer. */}
      {goneRole && (
        <div
          data-testid="chat-role-gone"
          role="status"
          className="chat-strip"
          style={{ color: 'var(--chat-wait-ink)' }}
        >
          <span className="material-symbols-rounded" aria-hidden="true">person_off</span>
          <span style={{ flex: 1 }}>{t('agentRoles.roleGone', { name: goneRole.label })}</span>
        </div>
      )}


      {/* Desktop keeps the full-width text box over its action/settings row.
          Phones put attachment and mic/send beside the text, settings below. */}
      <div
        data-testid="chat-composer"
        className="chat-composer"
        data-framed={!mobile || undefined}
        style={{ padding: '8px 12px 10px', display: 'flex', flexDirection: 'column', gap: 8 }}
      >
        <ChatConnectionLine
          away={away && !reloadingSkill}
          error={status === 'error' && !reloadingSkill ? errorMsg || t("chat.connectionFailed") : null}
          onRetry={signedOut ? undefined : () => { retryCountRef.current = 0; void connect() }}
          t={t}
        />
        {/* On a big screen the text and its controls share one frame; a phone
            draws its own box around the primary row (below). */}
        <div className={mobile ? undefined : 'chat-composer-frame'} style={mobile ? { display: 'contents' } : undefined}>
        {/* Primary phone row: the fold control, text, then microphone and
            send/stop (portrait) or microphone-or-send/stop (landscape). Folded,
            this row IS the composer — the text box and its send action. */}
        {/* Upright (TASK-2778) the row is one rounded box: the text across the
            top, then "+", the model, the microphone and Send/Stop under it. */}
        <div
          className="chat-composer-primary"
          data-testid={mobile ? 'chat-composer-primary' : undefined}
          style={portraitComposer
            ? {
                display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '2px 8px 8px',
                borderRadius: 22,
              }
            : mobile ? { display: 'flex', alignItems: 'flex-end', gap: 8 } : { display: 'contents' }}
        >
        {mobile && !portraitComposer && renderComposerToggle()}
        {mobile && !portraitComposer && renderCameraButton()}
        <textarea
          ref={inputRef}
          value={input}
          // The slash menu tracks the caret as well as the text, so the draft's
          // setter and the caret move together through one handler.
          onChange={slash.handleChange}
          onSelect={slash.handleSelect}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          // The menu is a listbox this textarea OWNS: focus never moves to it,
          // so the active row has to be announced from here — that is what
          // `aria-activedescendant` is for, and it is valid on a textbox.
          //
          // The textarea deliberately keeps `role="textbox"` rather than
          // becoming a `combobox` while the menu is up. Swapping an element's
          // role underneath a screen reader mid-interaction is its own bug, and
          // the attributes below carry the same three facts a combobox would:
          // a list exists, here it is, this row is current.
          aria-haspopup="listbox"
          aria-label={t("chat.messagePlaceholder")}
          aria-controls={slash.open ? slash.listboxId : undefined}
          aria-activedescendant={slash.activeOptionId}
          aria-autocomplete="list"
          placeholder={
            !canWrite
              ? t("chat.connectingPlaceholder")
              : greetingPending
                ? t("chat.greetingPlaceholder")
                : t("chat.messagePlaceholder")
          }
          // Block input while the FIRST handshake is still in flight. Allowing
          // sends during it caused them to queue behind a busy gateway loop
          // and feel broken to users — better to clearly gate the input until
          // the connection is ready. A chat that is only away takes them: the
          // line above says when they are sent.
          disabled={!canWrite || greetingPending}
          rows={1}
          style={{
            width: '100%',
            // Upright the rounded box around the row is the field's frame.
            background: portraitComposer || !mobile ? 'transparent' : 'var(--chat-raised)',
            border: portraitComposer || !mobile ? 'none' : '1px solid var(--chat-line-2)',
            borderRadius: 12, padding: '9px 10px 7px', fontSize: 'var(--chat-fs)',
            resize: 'none', outline: 'none', maxHeight: 160, lineHeight: 1.45,
            fontFamily: 'inherit',
            ...(portraitComposer ? { flex: '1 0 100%', minWidth: 0 } : mobile ? { flex: 1, minWidth: 0 } : {}),
          }}
          onInput={(e) => {
            const el = e.currentTarget
            el.style.height = 'auto'
            el.style.height = Math.min(el.scrollHeight, 160) + 'px'
          }}
        />
        {/* Portrait phone: the record control sits IN this row, between the
            text and Send, rather than on a row of its own (TASK-1003 — the
            lone centred mic cost a whole row of a phone screen and left dead
            space above and below it). Same button and same orange as before;
            `[data-chat-mobile] .chat-composer-primary > button` gives it
            the 44px height every control in this row gets. */}
        {portraitComposer && hasComposerOptions && renderComposerToggle()}
        {portraitComposer && renderCameraButton()}
        {portraitComposer && (
          // Takes the row's free width, so the microphone and Send always sit
          // at its far end, with or without a pill in it.
          <div style={{ flex: '1 1 0', minWidth: 0, display: 'flex' }}>
            {phonePickers.length > 0 && (
              <ChatModelPill
                label={modelPillLabel}
                detail={modelPillDetail}
                open={modelSheetOpen}
                controls={MODEL_SHEET_ID}
                onOpen={() => setModelSheetOpen(true)}
              />
            )}
          </div>
        )}
        {mobile && <CallButton call={chatCall} large />}
        {portraitComposer && caps.canTranscribe && renderVoiceButton(true)}
        {mobile && (mobileVoiceAction ? renderVoiceButton(true) : renderSendButton())}
        {/* Portaled and fixed — this wrapper is `display: contents` on desktop
            and the chat window clips its content, so an in-flow popover here
            would be anchored to nothing and cut off by the window. */}
        {slash.open && (
          <SlashCommandMenu
            anchorRef={inputRef}
            commands={slash.items}
            activeIndex={slash.activeIndex}
            listboxId={slash.listboxId}
            optionId={slash.optionId}
            onPick={slash.accept}
            onHover={slash.setActiveIndex}
            ariaLabel={tr('chat.slash.menuLabel', 'Slash commands')}
            emptyLabel={tr('chat.slash.noMatches', 'No matching commands')}
            hermes={harnessId === 'hermes'}
          />
        )}
        </div>
        {/* The row's layout lives in globals.css (.chat-composer-row), because
            what the pills need against the 36px buttons beside them is a wrap
            rule and a flex-basis — see the block there.

            On a phone the whole row is what the fold control above opens: the
            attachment, Create and the pickers come and go together, and are
            never rebuilt somewhere else — their popovers, handlers and order
            are exactly the ones every other viewport gets. */}
        {composerExtrasShown && (
        <div data-testid="chat-composer-row" className="chat-composer-row" id={'chat-composer-options' + idSuffix}>
        {/* Shown only where a file staged here can actually reach the model.
            The alternative is worse than a missing button: the picture is drawn
            into the user's own bubble and then dropped, so the customer sees
            their screenshot in the transcript and an answer that never looked
            at it. */}
        {renderAttachmentButton()}
        {!mobile && renderCameraButton()}
        {/* Voice input. Shown wherever the box has something to transcribe WITH
            — the route itself is edition-neutral, so what actually decides is
            whether this device holds a ClawBox AI credential. Offering the
            button without one would promise something that cannot work. */}
        {caps.canTranscribe && !mobile && renderVoiceButton(false)}
        {!mobile && <CallButton call={chatCall} />}
        {/* Create: the Coding Agent's New app wizard, right here. The owner
            asked for it beside the attach and microphone buttons — the chat is
            where the handoff lands, so it is where the request should start. */}
        {!orgMember && <NewAppToggleButton card={newApp} />}
        {/* Making a picture, where the AGENT cannot.
            Shown on the trigger and not on `canGenerateImages`, because the two
            answer different questions: the flag says a picture can be made
            here, the trigger says who makes it. On OpenClaw the customer simply
            asks and the agent's own tool draws — a button there would be a
            second way to ask for something the chat already does, and the
            adapter refuses it outright. */}
        {caps.imageGenerationTrigger === 'composer' && (
          <button
            onClick={() => { void generatePicture() }}
            // Disabled with nothing typed, because the composer's text IS the
            // prompt and an empty one would spend a generation on silence. The
            // title says which of the two reasons applies rather than going
            // blank, so a customer is never left guessing at a dead control.
            disabled={status !== 'connected' || drawing || input.trim().length === 0}
            title={input.trim().length === 0 ? t("chat.generatePictureEmpty") : t("chat.generatePicture")}
            aria-label={t("chat.generatePicture")}
            data-testid="generate-image"
            className="chat-tool"
            style={drawing ? { color: 'var(--chat-accent-ink)', opacity: 1 } : undefined}
          >
            <span className="material-symbols-rounded" style={{ fontSize: 20 }}>
              {drawing ? 'hourglass_top' : 'imagesmode'}
            </span>
          </button>
        )}
          {/* The pills and Send wrap as ONE thing (.chat-composer-tail), never
              separately. The row wraps on the pills' flex basis, and with the
              basis on the pills alone there was a band of widths — 484-527px
              with these four buttons, which contains the floating chat's own
              default 520 — where the pills still fitted beside the buttons and
              Send did not, leaving it alone on a second row under the
              paperclip with the whole width empty beside it. Sharing one basis
              (the pills' plus the gap plus the button) makes the break happen
              in front of both or neither, at 3, 4 or 5 buttons. */}
          <div className="chat-composer-tail">
          <div className="chat-header-pills" style={{ justifyContent: 'flex-end' }}>
          {harnessId === 'hermes' ? (
            // Same three pills, same order and widths as the OpenClaw branch
            // below — provider → model (scoped to it) → thinking effort. Every
            // pill label is de-duplicated against its neighbour (see
            // src/lib/chat-header-pills.ts) to fit un-truncated, and when the
            // row can no longer hold them beside the composer's buttons they
            // take a line of their own rather than being cut to "Cla…" (see
            // .chat-composer-row in globals.css). Narrower still they truncate
            // with "…"; the popovers keep the full text either way. Falls back
            // to a plain label until the catalogue loads.
            hermesProviders.length > 0 ? (
              <>
                <HeaderDropdown
                  chat
                  ariaLabel={tr('chat.pillChatProvider', 'Chat provider')}
                  value={hermesProvider}
                  triggerLabel={hermesProviderPill}
                  options={hermesProviders.map(p => ({ id: p.id, label: hermesProviderName(p.id) }))}
                  onChange={changeHermesProvider}
                  onPointerDown={stopHeaderDrag}
                  triggerMaxWidth={130}
                  popoverWidth={220}
                />
                {/* ClawBox AI gets NO model pill at all — not a picker (it runs
                    the one chat model) and not a read-only label either. The
                    label was a pill-shaped thing that could not be clicked,
                    naming a model nobody on this product chooses, and it spent
                    the row's tightest resource — see the width budget in
                    src/lib/chat-header-pills.ts — saying what the "ClawBox"
                    pill beside it already says. The predicate is shared with
                    the OpenClaw branch below so the two editions cannot drift
                    on which spelling of the provider counts. */}
                {!isClawboxAiProvider(hermesProvider) && showModelPill && (
                  <HeaderDropdown
                  chat
                    ariaLabel={tr('chat.pillHermesModel', 'Hermes model')}
                    /* While the new provider's list loads there is no model to
                       name yet — an ellipsis holds the pill's place rather than
                       showing the previous provider's id, which would be wrong
                       for a beat and is the mistake worth avoiding. */
                    disabled={hermesModelsLoading}
                    value={hermesModelsLoading ? '' : hermesModel}
                    /* Trigger shows the model WITHOUT whatever the provider pill
                       immediately to its left already says — "claude-fable-5"
                       next to "Claude" is "fable-5". At the docked width the
                       repeated vendor was eating the part that distinguishes one
                       model from another ("claude-fable-5" → "claude-fab…").
                       The popover keeps the full id. */
                    triggerLabel={hermesModelsLoading ? '…' : shortModelPillLabel(hermesModel, hermesProviderPill)}
                    options={(hermesScope?.models ?? []).map(m => ({ id: m.id, label: m.id }))}
                    onChange={changeHermesModel}
                    onPointerDown={stopHeaderDrag}
                    triggerMaxWidth={140}
                    /* Wider than OpenClaw's 240: Hermes ids are long
                       `vendor/model` slugs. */
                    popoverWidth={280}
                  />
                )}
                {/* `hermes --reasoning` takes the same eight levels for every
                    provider, but the CLI accepting a level is not the same as
                    the backend doing anything with it — so the level list is
                    per-provider and a provider with nothing to offer gets no
                    pill at all.

                    The on-device model is the two-state case: its backend
                    ignores `reasoning_effort` (which is why this pill used to
                    be hidden for it) but does honour a thinking switch per
                    request, with no graded middle to expose. So it shows two
                    options, not eight, and the labels say what they do rather
                    than borrowing the effort scale's vocabulary. */}
                {hermesReasoningOptions.length > 0 && (
                  <HeaderDropdown
                  chat
                    ariaLabel={hermesBinaryReasoning ? tr('chat.pillThinking', 'Thinking') : tr('chat.pillReasoningEffort', 'Reasoning effort')}
                    value={hermesEffectiveReasoning}
                    /* Brain glyph instead of a "Thinking: " word prefix — see
                       REASONING_PILL_ICON. The word cost 55px of a 142px row
                       and truncated the level away; the glyph costs ~11px. */
                    triggerLabel={hermesReasoningTriggerLabel(hermesEffectiveReasoning)}
                    triggerIcon={REASONING_PILL_ICON}
                    options={hermesReasoningPickerOptions}
                    onChange={changeHermesReasoning}
                    onPointerDown={stopHeaderDrag}
                    triggerMaxWidth={120}
                    popoverWidth={hermesBinaryReasoning ? 230 : 180}
                  />
                )}
              </>
            ) : (
              <span className="header-dropdown-trigger" style={{ cursor: 'default', maxWidth: 130 }}>Hermes</span>
            )
          ) : (<>
          {providerPicker && (
            <HeaderDropdown
                  chat
              ariaLabel={tr('chat.pillChatProvider', 'Chat provider')}
              value={providerPicker.activeId}
              triggerLabel={providerPicker.triggerLabel}
              options={providerPicker.options}
              onChange={handleChatSourceChange}
              onPointerDown={stopHeaderDrag}
              // The box's model: shown to every user, moved by the owner.
              disabled={switchingModel || chatUser !== null}
              triggerMaxWidth={130}
              popoverWidth={220}
            />
          )}
          {providerModelPicker && (
            <HeaderDropdown
                  chat
              ariaLabel={tr('chat.pillProviderModel', '{provider} model', { provider: providerModelPicker.activeOption.label })}
              value={providerModelPicker.activeModelId}
              triggerLabel={shortModelPillLabel(
                providerModelPicker.activeModelLabel,
                getProviderPillText(providerModelPicker.activeOption),
              )}
              options={providerModelPicker.options}
              onChange={providerModelPicker.onChange}
              onPointerDown={stopHeaderDrag}
              disabled={switchingModel || chatUser !== null}
              triggerMaxWidth={140}
              popoverWidth={240}
            />
          )}
          {/* Per-provider effort levels — see REASONING_BY_PROVIDER for
              the upstream-API-accurate set per provider. The wire vocabulary
              is the OpenClaw gateway's full union; the gateway translates
              per-provider (DeepSeek `xhigh`→`max`, Google `adaptive`→
              `thinking_budget=-1`, etc.). Hidden entirely for providers with
              no real reasoning choice (off-only, e.g. local Gemma) — a
              single-option dropdown is pointless and picking a level errors at
              the gateway ("thinkingLevel … not supported for llamacpp/gemma…"). */}
          {visibleThinkingLevels.length > 1 && (
            <HeaderDropdown
                  chat
              ariaLabel={tr('chat.pillReasoningEffort', 'Reasoning effort')}
              value={effectiveThinkingLevel}
              options={thinkingLevelOptions}
              onChange={handleThinkingLevelChange}
              onPointerDown={stopHeaderDrag}
              disabled={effortStarting}
              /* Brain glyph instead of a "Thinking: " word prefix — see
                 REASONING_PILL_ICON. */
              triggerLabel={effortStarting
                ? tr('chat.effort.starting', 'Starting…')
                : tr(`chat.effort.${effectiveThinkingLevel}`, THINKING_LEVEL_LABELS[effectiveThinkingLevel] ?? effectiveThinkingLevel)}
              triggerIcon={REASONING_PILL_ICON}
              triggerMaxWidth={120}
              popoverWidth={180}
            />
          )}
          </>)}
        </div>
        {!mobile && renderSendButton()}
        </div>
        </div>
        )}
        </div>
      </div>

      {/* The portrait phone's menu and its two sheets (TASK-2778). Drawn inside
          the chat, which is the whole screen there, so they cover exactly it;
          each one is a modal, and Back closes it before the chat. */}
      {portraitComposer && phoneMenuOpen && (
        <ChatPhoneMenu
          id={PHONE_MENU_ID}
          onClose={closePhoneMenu}
          chats={phoneChats}
          connected={status === 'connected'}
          onNewChat={() => { closePhoneMenu(); void newTab() }}
          onSelectChat={(key) => {
            closePhoneMenu()
            const chat = phoneChats.find(c => c.key === key)
            // The tab strip's rule: a switch needs the box, and the open one
            // is already on screen.
            if (chat && !chat.active && key && status === 'connected') void switchSession(key)
          }}
          onCloseChat={(key) => { closePhoneMenu(); closeTab(key) }}
          onRestart={() => { closePhoneMenu(); if (!startingSession) void startNewSession() }}
          restartDisabled={startingSession}
          onShowDesktop={onClose}
          textSizeId={TEXT_SIZE_BAR_ID}
          textScale={textScalePref}
          onTextScaleChange={setTextScalePref}
          roles={pinned ? undefined : chatRoles}
          onRoleChat={(id) => {
            closePhoneMenu()
            const role = installedRoles?.find(r => r.id === id)
            if (role && status === 'connected') void openRoleChat(roleChatDetail(role))
          }}
        />
      )}
      {portraitComposer && plusSheetOpen && (
        <ChatPhoneSheet id="chat-composer-options" testId="chat-plus-sheet" title={tr('chat.composer.options', 'Chat options')} onClose={closeComposerOptions}>
          <div style={{ display: 'flex', gap: 10 }}>
            {/* The same actions, gates and handlers as the composer row. */}
            {(caps.canAttachImages || caps.canAttachDocuments) && (
              <ChatPhoneSheetAction
                testId="chat-attach"
                icon="attach_file"
                label={tr('chat.attachFile', 'Attach file')}
                disabled={!canWrite}
                // The file picker opens from this tap, while it still counts
                // as one; the sheet closes after.
                onClick={() => { fileInputRef.current?.click(); closeComposerOptions() }}
              />
            )}
            {!orgMember && (
              <ChatPhoneSheetAction
                testId="chat-new-app-toggle"
                icon="deployed_code"
                label={t('codingAgent.createNewProject')}
                pressed={newApp.show}
                onClick={() => { closeComposerOptions(); newApp.toggle() }}
              />
            )}
            {caps.imageGenerationTrigger === 'composer' && (
              <ChatPhoneSheetAction
                testId="generate-image"
                icon={drawing ? 'hourglass_top' : 'imagesmode'}
                label={t('chat.generatePicture')}
                title={input.trim().length === 0 ? t('chat.generatePictureEmpty') : undefined}
                disabled={status !== 'connected' || drawing || input.trim().length === 0}
                onClick={() => { closeComposerOptions(); void generatePicture() }}
              />
            )}
          </div>
        </ChatPhoneSheet>
      )}
      {portraitComposer && modelSheetOpen && phonePickers.length > 0 && (
        <ChatPhoneSheet id={MODEL_SHEET_ID} testId="chat-model-sheet" title={tr('chat.phone.model', 'Model')} onClose={closeModelSheet}>
          {phonePickers.map(picker => (
            <ChatPhonePickerGroup key={picker.id} picker={picker} onPicked={closeModelSheet} />
          ))}
        </ChatPhoneSheet>
      )}

      {/* Where a drop against an edge would land the chat — the same plate the
          app windows draw, portalled so the popup's own overflow cannot clip
          it. */}
      {!mobile && !panelMode && snapPreview && createPortal(
        <SnapPreviewOverlay zone={snapPreview.zone} at={snapPreview.at} rightInset={rightInset} leftInset={leftInset} />,
        document.body,
      )}

      {/* Panel-mode resize, on the edge facing the desktop: the left one when
          docked right, the right one when docked left. Not the tablet's, whose
          width is the layout's. */}
      {!mobile && panelMode && !tablet && (
        <div className={`absolute ${dockSide === 'left' ? 'right-0' : 'left-0'} top-0 bottom-0 w-1.5 cursor-ew-resize hover:bg-orange-500/30 transition-colors`} data-testid="chat-panel-resize" onMouseDown={handlePanelResizeStart} onTouchStart={handlePanelResizeStart} />
      )}

      {/* Resize edges — desktop only, not in panel mode. Eight pixels wide, and
          sixteen at the corners — an L, so it stays off the header's buttons;
          the transcript's scrollbar stands clear of them (`data-chat-resizable`). */}
      {!mobile && !panelMode && <>
        <div className="chat-resize-handle absolute top-0 left-4 right-4 h-2 cursor-n-resize" data-edge="t" onMouseDown={(e) => handleResizeStart("t", e)} onTouchStart={(e) => handleResizeStart("t", e)} />
        <div className="chat-resize-handle absolute bottom-0 left-4 right-4 h-2 cursor-s-resize" data-edge="b" onMouseDown={(e) => handleResizeStart("b", e)} onTouchStart={(e) => handleResizeStart("b", e)} />
        <div className="chat-resize-handle absolute left-0 top-4 bottom-4 w-2 cursor-w-resize" data-edge="l" onMouseDown={(e) => handleResizeStart("l", e)} onTouchStart={(e) => handleResizeStart("l", e)} />
        <div className="chat-resize-handle absolute right-0 top-4 bottom-4 w-2 cursor-e-resize" data-edge="r" onMouseDown={(e) => handleResizeStart("r", e)} onTouchStart={(e) => handleResizeStart("r", e)} />
        <div className="chat-resize-handle absolute top-0 left-0 w-4 h-4 cursor-nw-resize" data-edge="tl" onMouseDown={(e) => handleResizeStart("tl", e)} onTouchStart={(e) => handleResizeStart("tl", e)} />
        <div className="chat-resize-handle absolute top-0 right-0 w-4 h-4 cursor-ne-resize" data-edge="tr" onMouseDown={(e) => handleResizeStart("tr", e)} onTouchStart={(e) => handleResizeStart("tr", e)} />
        <div className="chat-resize-handle absolute bottom-0 left-0 w-4 h-4 cursor-sw-resize" data-edge="bl" onMouseDown={(e) => handleResizeStart("bl", e)} onTouchStart={(e) => handleResizeStart("bl", e)} />
        <div className="chat-resize-handle absolute bottom-0 right-0 w-4 h-4 cursor-se-resize" data-edge="br" onMouseDown={(e) => handleResizeStart("br", e)} onTouchStart={(e) => handleResizeStart("br", e)} />
      </>}

      {/* Where the microphone DOES work, when this origin cannot record.
          The component portals itself to <body> for the same containing-block
          reason as the image preview below. */}
      <VoiceTunnelDialog open={tunnelDialogOpen} onClose={() => setTunnelDialogOpen(false)} />

      {/* The whole email, when one has been opened from a card in the
          transcript. It portals itself to <body> for the same containing-block
          reason as the image preview below, and brings its own dialog
          behaviour — focus, Tab trap, Escape — from the shared hook. */}
      {openEmailUid !== null && (
        <EmailFullView key={openEmailUid} uid={openEmailUid} onClose={closeEmail} t={t} />
      )}

      {/* Full-size image preview.
          Portalled to <body> rather than nested here: the popup root carries a
          `transform`, which makes it the containing block for fixed-position
          descendants — an overlay rendered inside it would be clipped to the
          popup instead of covering the screen. */}
      <ChatImagePreview preview={preview} onClose={closePreview} t={t} />
    </div>
    {/* Between the two chats of the split: resizes them, by pointer or by keys. */}
    {splitShown && split && boxes && (
      <ChatSplitDivider
        ratio={splitRatio}
        panelHeight={panelH}
        top={boxes.dividerTop}
        horizontal={dockSide === 'left' ? { left: DESKTOP_GAP + ins.left } : { right: DESKTOP_GAP + ins.right }}
        width={paneWidth}
        label={t('chat.splitResize')}
        getPanel={splitPanelRect}
        onLive={placeSplitLive}
        onCommit={keepRatio}
        onEnd={closeSplitPane}
      />
    )}
    {tabDrag.layer}
    </>
  )
}

// One memoised popup, for the page and for the split's second chat alike.
const MemoChatPopup = memo(ChatPopup)
export default MemoChatPopup
