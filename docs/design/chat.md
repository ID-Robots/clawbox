# The chat's design

Both chats, the mascot popup (`ChatPopup`) and the full page (`ChatApp`), are one design. The tokens and rules live in `src/app/chat.css`; this page says why they are what they are. Behaviour is in [../agents/chat.md](../agents/chat.md).

## The idea

A conversation is the page. The owner's words sit in a warm block on the right. The assistant's answer is plain text with nothing around it. Everything else is quieter than those two, and has to earn its border.

Four things may appear around the talk, and each has one shape:

| What | Shape | Why |
|---|---|---|
| Work: tool calls, thinking, status | A thin rail and one line, no box | It is a record, not the answer |
| A decision that waits for the person | A raised card with an amber edge and one filled button | The only thing that may interrupt |
| A decision that was made | One line, the answer on it | It is over; it should not keep its size |
| A notice | A whisper, a notice or a state (below) | Weight follows what the reader has to do |

## Type

One reading size per surface: 14.5px in the popup, 15.5px on the full page, 16px on a phone (which also stops the phone zooming into fields). Line height 1.6 for answers, 1.5 for the owner's block. Secondary text is 13px, the smallest label 11.5px. Headings inside an answer step up by a tenth and gain weight; the product's display face stays out of the chat. Figures in tables, clocks and counts are tabular. Commands, paths and file names are in the mono face.

## Space and measure

One column, 720px at most, centred on the full page. The gutter is 18px, 24px and 16px (popup, page, phone). 12px between blocks and 14px more before a new question, so a turn reads as one group. Wide things (tables, code) scroll inside themselves; the page never scrolls sideways.

## Colour

Dark is the default, as the desktop is, on the desktop's sapphire (`src/app/desktop.css`): the popup is one of its windows, with their frame, corner and shadow. Light, or "match this device", is a choice of this browser (`src/lib/chat-theme.ts`) and applies to chat surfaces alone.

Coral is the one accent, on both assistants: the send button, the primary answer on a card, the working mark, the caret, focus. It never colours running text except links. The other hues have one meaning each: teal is done, amber is waiting for you, red is failed or cannot be undone, blue is a fact about an account. Colour is never the only sign; there is a word or an icon beside it. Every text pair is at least 4.5:1 in both themes and the focus ring at least 3:1.

## Motion

Motion says "still working" or "this is new", nothing else. The mark is two pincers that close and open; it is the only spinner. A caret stands after the last streamed character. A card that asks something rises 6px once. Everything that loops moves by transform or opacity, which the box draws without repainting. Under reduced motion nothing loops: the mark rests half open and the caret stands still.

Nothing jumps. The live steps stand where the finished record will be, the status line keeps its height, and scrolled-up readers are left where they are.

## Agent work and the answer

While a turn runs, each step is a line on the rail: a dot while it runs, a tick when it is done, words in red when it failed. Repeats collapse into one counted line. When the answer lands the rail folds to "Ran 4 commands" above it, and opens by itself if a step failed. Reasoning is folded the same way. The harness' own status words replace ours when it sends any.

Long work has cards of its own: task progress is pinned over the composer with one segment per step, so it reads when folded. A coding run or team is one card in the transcript, newest step first, one line when it ends.

## Suggested replies

Up to three things the owner may well say next, under the newest finished answer (TASK-3847). They have the owner's own shape on the owner's side, outlined and not filled: words not said yet. When the message says more than its label, all of it stands under the label, so nothing is sent that was not there to be read. A press says the whole message at once and it stands in the conversation like any other. The pencil beside it puts the same message in the composer to be changed first; it is a button and not a long press, so it is there on a phone and for a keyboard.

They only ever write to the assistant. They run, approve, buy, send and delete nothing, a message that begins with "/" is not offered at all, and every approval stays where it was. Whatever waits for a decision comes first: while an approval, a question, a mail draft or a failure is on screen they are put aside, as they are while a turn runs or the composer holds words. After the owner's next message, from any device, they are gone.

The room they come into, three lines high, is there from the moment a chat has a source for them, and the working line stands in it. So an answer does not move when they arrive. Only replies that need more than three lines push it up, by the difference. A chat with no source has no such room and looks as it did.

## Notices

1. **Whisper.** One small centred line between two hairlines: stopped, model switched, effort changed. Nothing to do.
2. **Notice.** An icon, a sentence and its buttons, in the tone of what happened: red for a failure, blue for a fact about the account, amber for something that waits. The sentence says what happened, whose side it is on, and what helps.
3. **State.** Takes the empty transcript: connecting, reading, no connection, empty. One icon, one sentence, at most one button.
4. **Strip.** A line on the composer about the next message: no microphone here, this chat keeps its model, the connection failed under a conversation. It stays in sight wherever the reader has scrolled.

Red is for something that failed. An account without quota has not failed, so it is blue.

## The composer

One box with its controls inside it. Send is grey until there is something to send; while a turn runs it is Stop, in ink rather than coral. What waits its turn sits above it with a dashed edge and can be taken back. The field stays usable through a dropped connection, and only the first connection closes it.

## Phone

Upright, the header is a menu, the title and nothing else. Model and effort are one pill that opens a sheet; everything rare is behind "+". Targets are at least 44px in sheets and 42px on cards. Sheets close by their button, the scrim or Escape.

## Access

Every control has a name and a visible focus ring. The transcript is one tab stop that scrolls with the keys. What changes by itself is announced politely; what failed, as an alert. A clock that ticks is outside the announced text. The order of focus is the order on screen.

## Words

Sentence case, plain and short. Text goes through the locale files. No emoji as decoration.

## The demo

`/chat-demo` plays every event below in the real components, against a scripted box inside the page (`src/lib/chat-demo`): no model, network or account. It answers 404 in production unless `CLAWBOX_CHAT_DEMO=1` is set for the server. A new event gets a scene in `scenes.ts`, a line in `chat-demo-scenes.test.tsx` and a row here.

## Every event

<!-- events -->
| Event | When | Scene |
|---|---|---|
| empty | The transcript was read and is empty | `empty` |
| suggestions | Shown in an empty chat | `empty` |
| portal-welcome | Full page, empty chat, no ClawBox account on the box | `welcome` |
| sending | Send or Enter | `answer` |
| working | The turn runs and has said nothing yet | `answer` |
| streaming | OpenClaw `chat` delta, Hermes `delta` | `answer` |
| final | OpenClaw `chat` final, Hermes `done` | `answer` |
| markdown | An answer with structure | `markdown` |
| code | A fenced block | `markdown` |
| details | `<details>` in an answer | `markdown` |
| table | A Markdown table | `table` |
| command-card | A shell block in a finished answer | `commands` |
| embed | `[embed ...]` in an answer | `embeds` |
| long-message | The owner's message is over the fold length | `long-message` |
| queued | A message sent while a turn runs | `queued` |
| steering | A message typed mid-turn; neither chat injects into a running turn, it waits in line | `queued` |
| stop | The Stop button | `stop` |
| aborted | `chat` aborted, Hermes `stopped` | `stop` |
| scroll-up | The reader leaves the bottom while text arrives | `scroll-up` |
| slash | "/" typed first | `slash` |
| empty-run | A run ended with no text | `empty-reply` |
| new-conversation | The round arrow on a chat | `start-over` |
| new-conversation-failed | The box could not reset | `start-over` |
| free | Anything typed after a scene | `free` |
| tool-start | `agent` tool start, Hermes `tool` | `tools` |
| tool-progress | The step still runs | `tools` |
| tool-success | Tool result | `tools` |
| tool-failure | Tool result with an error | `tool-failure` |
| tool-chain | Many calls, repeats among them | `long-chain` |
| reasoning | The turn carried reasoning | `reasoning` |
| status | Hermes `status` | `reasoning` |
| progress-card | `progressCard.changed` | `progress` |
| progress-waiting | A step begins "Waiting for you:" | `progress-waiting` |
| progress-stale | Not written for 20 minutes | `progress-stale` |
| coding-start | A coding run was accepted | `coding-run` |
| coding-run | A run works | `coding-run` |
| coding-done | A run completed | `coding-run` |
| coding-paused | A run waits for the owner | `coding-trouble` |
| coding-failed | A run failed or was stopped | `coding-trouble` |
| team | A coding team works or stopped | `coding-team` |
| coding-restore | A finished run left by itself | `run-hidden` |
| clawdle | The assistant presented a canvas | `canvas` |
| approval | `session.approval` pending | `approval` |
| approval-allowed | The owner allowed it | `approval` |
| approval-batch | Two or more wait | `approval-many` |
| approval-denied | The owner refused | `approval-many` |
| approval-expired | The window closed | `approval-expired` |
| approval-error | The box did not take the answer | `approval-lost` |
| ask-user | `question.requested` | `ask-user` |
| ask-user-answered | Answered here or elsewhere | `ask-user` |
| ask-user-multi | Several questions in one request | `ask-user-many` |
| clarify | Hermes `clarify` | `clarify` |
| clarify-answered | The owner answered | `clarify` |
| clarify-expired | Hermes `clarifyExpire` | `clarify-expired` |
| mail-draft | `EMAIL_DRAFT:<id>` in an answer | `mail-draft` |
| mail-draft-sent | The owner sent it | `mail-draft` |
| mail-draft-uncertain | No answer to Send | `mail-draft-lost` |
| mail-batch | Messages wait for approval | `mail-batch` |
| mail-batch-sent | The owner approved | `mail-batch` |
| mail-card | `EMAIL:<uid>` in an answer | `mail-open` |
| mail-full | The owner opened it | `mail-open` |
| image | A picture in an answer | `picture` |
| image-wait | A picture is being made | `picture` |
| image-preview | A press on a picture | `picture` |
| draw-composer | Hermes with no picture tool: the composer's picture button | `draw` |
| draw-failed | The picture service refused | `draw` |
| file-card | A file that cannot be shown | `files` |
| attachment | Files staged on the composer | `attach` |
| upload | A file is on its way | `attach` |
| attachment-failure | The box refused a file | `attach-refused` |
| drag-drop | A file over the chat | `drop` |
| voice-recording | The microphone is on | `voice` |
| voice-transcribing | The clip is being read | `voice` |
| voice-error | The browser refused the microphone | `voice-refused` |
| voice-failed | The transcription failed | `voice-lost` |
| voice-insecure | Opened without HTTPS | `voice-insecure` |
| voice-tunnel | The microphone pressed without HTTPS | `voice-insecure` |
| speaking | The answer is being turned into sound | `speaking` |
| spoken-reply | The clip is ready | `speaking` |
| spoken-cloud | The box's voice did not do it, the cloud did | `speaking` |
| autoplay-refused | The browser would not start it | `autoplay-refused` |
| speech-failed | No voice answered | `speech-failed` |
| model-switch | Another provider was picked | `model-switch` |
| notice-success | A setting took effect | `model-switch` |
| model-kept | Hermes keeps this chat's model | `model-kept` |
| model-refused | The box could not switch | `model-refused` |
| effort | Effort was changed | `effort` |
| effort-unavailable | The model has no such level | `effort` |
| fallback | `lifecycle` fallback | `fallback` |
| model-unavailable | The account has no quota for the provider | `no-quota` |
| model-moved | The model is not offered to the account | `model-moved` |
| account-swap | An Anthropic account at its limit | `account-swap` |
| notice-info | A fact about the account | `no-quota` |
| notice-actions | A notice with a way on | `no-quota` |
| usage-limit | Weekly allowance used up | `allowance` |
| user-limit | A user's own chat limit | `chat-limit` |
| error | A turn failed | `provider-trouble` |
| retry | The failed text says what to do again | `provider-trouble` |
| sign-in-failure | The provider's sign-in is missing | `sign-in` |
| trial-preparing | A trial box still sets ClawBox AI up | `trial` |
| local-banner | The box's own model was chosen | `local-model` |
| local-lean | It answers with fewer tools | `local-model` |
| local-loading | The model is loading | `local-model` |
| local-long-chat | The conversation is over the local window | `local-long` |
| compaction | The conversation is being shortened | `local-long` |
| connecting | The first connection | `connecting` |
| gateway-starting | A send refused while the gateway starts | `starting-up` |
| transcript-loading | The conversation is being read | `reading` |
| dropped | The socket closed for a moment | `dropped` |
| held-message | Sent while the line is down | `dropped` |
| missed-end | The turn ended while the line was down | `missed-end` |
| undelivered | The line never came back | `undelivered` |
| reconnecting | The line stays down over a second | `reconnecting` |
| restart | The gateway restarts | `reconnecting` |
| connection-failed | The gateway refused | `unreachable` |
| session-expired | The box signed this browser out | `signed-out` |
| restore | A conversation is being brought back | `restoring` |
| restore-failed | It could not be | `restoring` |
| tab-new | The + in the header | `tabs` |
| tab-busy | A chat answers in the background | `tabs` |
| tab-unread | Its answer was not read | `tabs` |
| tab-close | The x on a tab | `tabs` |
| other-device | `session.message`, or Hermes' poll | `other-device` |
| hand-off | Another app opens the chat with a draft | `hand-off` |
| phone-model-sheet | The model pill on a phone | `phone-sheets` |
| phone-plus-sheet | "+" on a phone | `phone-sheets` |
| pickers | Provider, model and effort on the desktop | `pickers` |
| ask-user-lapsed | The question expired or was withdrawn | `ask-user-lapsed` |
| mail-draft-gone | The draft no longer exists | `mail-draft-gone` |
| reply-suggestions | Replies were offered for the newest finished answer | `suggest-marketing`, `suggest-build` |
| reply-chosen | The owner pressed one | `suggest-marketing` |
| reply-answers | The answer ends in a question and the replies are its answers | `suggest-question` |
| reply-edit | The pencil: the message in the composer, unsent | `suggest-edit` |
| reply-none | Nothing was offered | `suggest-none` |
| reply-aside | An approval or a mail draft waits | `suggest-approval`, `suggest-draft` |
