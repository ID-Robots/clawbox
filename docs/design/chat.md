# The chat's design

Both chats, the mascot popup (`ChatPopup`) and the full page (`ChatApp`), are one design. The tokens and rules live in `src/app/chat.css`; this page says why they are what they are. Behaviour is in [../agents/chat.md](../agents/chat.md).

## The idea

A conversation is the page. The owner's words sit in a warm block on the right. The assistant's answer is plain text with nothing around it. Everything else is quieter than those two, and has to earn its border.

Four things may appear around the talk, and each has one shape:

| What | Shape | Why |
|---|---|
| Work: tool calls, thinking, status | A thin rail and one line, no box | It is a record, not the answer |
| A decision that waits for the person | A raised card with an amber edge and one filled button | The only thing that may interrupt |
| A decision that was made | One line, the answer on it | It is over; it should not keep its size |
| A notice | A whisper, a notice or a state (below) | Weight follows what the reader has to do |

## Type

One reading size per surface: 14.5px in the popup, 15.5px on the full page, 16px on a phone (which also stops the phone zooming into fields). Line height 1.6 for answers, 1.5 for the owner's block. Secondary text is 13px, the smallest label 11.5px. Headings inside an answer step up by a tenth and gain weight; the product's display face stays out of the chat. Figures in tables, clocks and counts are tabular. Commands, paths and file names are in the mono face.

## Space and measure

One column, 720px at most, centred on the full page. The gutter is 18px, 24px and 16px (popup, page, phone). 12px between blocks and 14px more before a new question, so a turn reads as one group. Wide things (tables, code) scroll inside themselves; the page never scrolls sideways.

## Colour

Dark is the default, as the desktop is: near-black, so the words come first. Light is the choice made for all of ClawBox in Settings > Look and language (`src/lib/theme.ts`).

Coral is the one accent, on both assistants: the send button, the primary answer on a card, the working ring, the caret, focus. It never colours running text except links. The other hues have one meaning each: teal is done, amber is waiting for you, red is failed or cannot be undone, blue is a fact about an account. Colour is never the only sign; there is a word or an icon beside it. Every text pair is at least 4.5:1 in both themes and the focus ring at least 3:1.

## Motion

Motion says "still working" or "this is new", nothing else. The sign of work is an orange ring that turns; it is the only spinner. The words beside it in the status line shimmer: a soft band of light goes through the letters every 2 s, only while work is going on, never on the clock or on a line that only reports or waits. A caret stands after the last streamed character. A card that asks something rises 6px once. Everything else that loops moves by transform or opacity, which the box draws without repainting; the shimmer repaints its one line. Under reduced motion nothing loops: the ring and the words stand still, the words in their full colour, and the caret stands still.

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

## Every event

| Event | When |
|---|---|
| empty | The transcript was read and is empty |
| suggestions | Shown in an empty chat: four, a press sends one at once |
| portal-welcome | Full page, empty chat, no ClawBox account on the box |
| sending | Send or Enter |
| working | The turn runs and has said nothing yet |
| streaming | OpenClaw `chat` delta, Hermes `delta` |
| final | OpenClaw `chat` final, Hermes `done` |
| markdown | An answer with structure |
| code | A fenced block |
| details | `<details>` in an answer |
| table | A Markdown table |
| command-card | A shell block in a finished answer |
| embed | `[embed ...]` in an answer |
| long-message | The owner's message is over the fold length |
| queued | A message sent while a turn runs |
| steering | A message typed mid-turn; neither chat injects into a running turn, it waits in line |
| stop | The Stop button |
| aborted | `chat` aborted, Hermes `stopped` |
| scroll-up | The reader leaves the bottom while text arrives |
| slash | "/" typed first |
| empty-run | A run ended with no text |
| new-conversation | The round arrow on a chat |
| new-conversation-failed | The box could not reset |
| free | Anything typed after a scene |
| tool-start | `agent` tool start, Hermes `tool` |
| tool-progress | The step still runs |
| tool-success | Tool result |
| tool-failure | Tool result with an error |
| tool-chain | Many calls, repeats among them |
| reasoning | The turn carried reasoning |
| status | Hermes `status` |
| progress-card | `progressCard.changed` |
| progress-waiting | A step begins "Waiting for you:" |
| progress-stale | Not written for 20 minutes |
| coding-start | A coding run was accepted |
| coding-run | A run works |
| coding-done | A run completed |
| coding-paused | A run waits for the owner |
| coding-failed | A run failed or was stopped |
| team | A coding team works or stopped |
| coding-restore | A finished run left by itself |
| clawdle | The assistant presented a canvas |
| approval | `session.approval` pending |
| approval-allowed | The owner allowed it |
| approval-batch | Two or more wait |
| approval-denied | The owner refused |
| approval-expired | The window closed |
| approval-error | The box did not take the answer |
| ask-user | `question.requested` |
| ask-user-answered | Answered here or elsewhere |
| ask-user-multi | Several questions in one request |
| clarify | Hermes `clarify` |
| clarify-answered | The owner answered |
| clarify-expired | Hermes `clarifyExpire` |
| mail-draft | `EMAIL_DRAFT:<id>` in an answer |
| mail-draft-sent | The owner sent it |
| mail-draft-uncertain | No answer to Send |
| mail-batch | Messages wait for approval |
| mail-batch-sent | The owner approved |
| mail-card | `EMAIL:<uid>` in an answer |
| mail-full | The owner opened it |
| image | A picture in an answer |
| image-wait | A picture is being made |
| image-preview | A press on a picture |
| draw-composer | Hermes with no picture tool: the composer's picture button |
| draw-failed | The picture service refused |
| file-card | A file that cannot be shown |
| attachment | Files staged on the composer |
| upload | A file is on its way |
| attachment-failure | The box refused a file |
| drag-drop | A file over the chat |
| voice-recording | The microphone is on |
| voice-transcribing | The clip is being read |
| voice-error | The browser refused the microphone |
| voice-failed | The transcription failed |
| voice-insecure | Opened without HTTPS |
| voice-tunnel | The microphone pressed without HTTPS |
| speaking | The answer is being turned into sound |
| spoken-reply | The clip is ready |
| spoken-cloud | The box's voice did not do it, the cloud did |
| autoplay-refused | The browser would not start it |
| speech-failed | No voice answered |
| model-switch | Another provider was picked |
| notice-success | A setting took effect |
| model-kept | Hermes keeps this chat's model |
| model-refused | The box could not switch |
| effort | Effort was changed |
| effort-unavailable | The model has no such level |
| fallback | `lifecycle` fallback |
| model-unavailable | The account has no quota for the provider |
| model-moved | The model is not offered to the account |
| account-swap | An Anthropic account at its limit |
| notice-info | A fact about the account |
| notice-actions | A notice with a way on |
| usage-limit | Weekly allowance used up |
| user-limit | A user's own chat limit |
| error | A turn failed |
| retry | The failed text says what to do again |
| sign-in-failure | The provider's sign-in is missing |
| trial-preparing | A trial box still sets ClawBox AI up |
| local-banner | The box's own model was chosen |
| local-lean | It answers with fewer tools |
| local-loading | The model is loading |
| local-long-chat | The conversation is over the local window |
| compaction | The conversation is being shortened |
| connecting | The first connection |
| gateway-starting | A send refused while the gateway starts |
| transcript-loading | The conversation is being read |
| dropped | The socket closed for a moment |
| held-message | Sent while the line is down |
| missed-end | The turn ended while the line was down |
| undelivered | The line never came back |
| reconnecting | The line stays down over a second |
| restart | The gateway restarts |
| connection-failed | The gateway refused |
| session-expired | The box signed this browser out |
| restore | A conversation is being brought back |
| restore-failed | It could not be |
| tab-new | The + in the header |
| tab-busy | A chat answers in the background |
| tab-unread | Its answer was not read |
| tab-close | The x on a tab |
| other-device | `session.message`, or Hermes' poll |
| hand-off | Another app opens the chat with a draft |
| phone-model-sheet | The model pill on a phone |
| phone-plus-sheet | "+" on a phone |
| pickers | Provider, model and effort on the desktop |
| ask-user-lapsed | The question expired or was withdrawn |
| mail-draft-gone | The draft no longer exists |
| reply-suggestions | Replies were offered for the newest finished answer |
| reply-chosen | The owner pressed one |
| reply-answers | The answer ends in a question and the replies are its answers |
| reply-edit | The pencil: the message in the composer, unsent |
| reply-none | Nothing was offered |
| reply-aside | An approval or a mail draft waits |
