import { memo, useCallback, useId, useMemo, useState } from "react";
import { useT } from "@/lib/i18n";
import { plainTextForLabel } from "@/lib/chat-markdown";
import {
  buildQuestionAnswers,
  describeQuestionAnswer,
  isClickSpot,
  questionIsActionable,
  readQuestionPicture,
  tilesAnswer,
  QUESTION_NO_OUTCOME_RECORDED,
  type AskUserQuestion,
  type QuestionCard,
  type QuestionPicture,
} from "@/lib/gateway-questions";

// ── The agent's `ask_user` question, as a control ───────────────────────────
//
// The reading and the state machine are `gateway-questions.ts`; this is the
// face. Shaped after `chat-clarify.tsx` and `chat-approvals.tsx` deliberately:
// all three are "the agent has STOPPED and is waiting for the person at the
// box", and three different-looking cards for the same situation would be
// three things for the owner to learn instead of one.
//
// WHAT IT ADDS OVER THE CLARIFY CARD, and why it is not that component with a
// flag on it:
//
//   * an option carries a DESCRIPTION. `ask_user` options are
//     `{label, description?}`, and the description is where the model puts the
//     consequence of the choice — "Rebuilds the index, about 20 minutes". A
//     pill that showed only the label would drop the half the owner decides on.
//   * ONE Send for the whole request. The gateway refuses a `question.resolve`
//     that leaves any question unanswered, so a per-question submit — the
//     clarify card's whole shape, and right there — could only ever be refused
//     here. See the header note in gateway-questions.ts.
//   * therefore NO skip. An empty answer is not a value `validateAnswers`
//     accepts; the way out of a question the owner will not answer is to leave
//     it, and the agent's own timeout carries on.
//
// WHY THE CONTROLS ARE REAL ELEMENTS. Options are `<button role="radio">` for
// a single-select question and real `<input type="checkbox">` with a real
// `<label>` for a multi-select one, never a span with an onClick — the same
// rule the clarify card follows, and for the same reason: somebody answering
// from the keyboard has to be able to reach the answer. Nothing here takes
// focus either; a card that grabbed the caret would yank it out of the
// composer the owner is already typing in.
//
// The draft (what is picked, what is typed) lives HERE, per card, because it
// belongs to the prompt that is collecting it — lifting it into the transcript
// would mean a re-render of the message list could reshuffle a half-filled
// form.

// A PICTURE TO ANSWER ABOUT (TASK-3971). A question may name one picture on a
// line of its own, and lay tiles over it with a second one:
//
//   MEDIA:<absolute path>
//   TILES:<cols>x<rows>@<x>,<y>,<w>,<h>
//
// The reading is `readQuestionPicture`. Nothing here looks INTO the picture: a
// person answers, by marking tiles, by typing under it, or with an option.

/** What the owner has picked, typed and marked on the picture, per question id. */
type Draft = Record<string, { picked: string[]; typed: string; tiles: number[] }>;

const EMPTY_DRAFT = { picked: [] as string[], typed: "", tiles: [] as number[] };

/** A question with its picture's lines taken out of the text. */
type ShownQuestion = AskUserQuestion & { readonly picture?: QuestionPicture };

/**
 * What is held for one question — `Object.hasOwn` rather than a bare read.
 *
 * A qid is a name the model chose, and `constructor` is a legal one under the
 * gateway's own id rule, so `draft[qid]` on an untouched question would hand
 * back Object's own constructor instead of nothing.
 */
function draftFor(draft: Draft, qid: string) {
  return Object.hasOwn(draft, qid) ? draft[qid] : EMPTY_DRAFT;
}

/**
 * The values one question would post right now.
 *
 * Free text WINS for a single-select question — the owner typed instead of
 * picking, which is what the `isOther` box is for — and JOINS the ticks for a
 * multi-select one, where "these two plus something you did not offer" is a
 * sensible answer and the alternative is silently dropping what they typed.
 *
 * Marked tiles are the whole answer, one value: marking one clears the other
 * two, and picking or typing clears the tiles.
 */
function valuesFor(question: ShownQuestion, draft: Draft): string[] {
  const entry = draftFor(draft, question.questionId);
  const tiles = question.picture?.tiles;
  if (tiles && entry.tiles.length > 0) return [tilesAnswer(tiles, entry.tiles)];
  const typed = entry.typed.trim();
  if (question.multiSelect) return typed ? [...entry.picked, typed] : entry.picked;
  if (typed) return [typed];
  return entry.picked.slice(0, 1);
}

/** The picture a question is about, and the tiles on it. */
function AskPicture({ requestId, picture, labelId, marked, once, disabled, onTile }: {
  requestId: string;
  picture: QuestionPicture;
  labelId: string;
  marked: readonly number[];
  /** A press is the whole answer, so the spot is a plain button, not a toggle. */
  once: boolean;
  disabled: boolean;
  onTile: (tile: number) => void;
}) {
  const { t } = useT();
  const [failed, setFailed] = useState(false);
  // No tiles before the picture is there: nobody answers what they cannot see.
  const [loaded, setLoaded] = useState(false);
  const { src, tiles } = picture;
  if (!src || failed) {
    return (
      <div data-testid="chat-ask-user-picture-failed" role="status" className="chat-ask-note">
        {t("chat.askUser.pictureFailed")}
      </div>
    );
  }
  return (
    <div className="chat-ask-picture">
      {/* eslint-disable-next-line @next/next/no-img-element -- a session-gated file off the box, not a static asset */}
      <img
        // The request's id, because the page reuses a loaded picture by its URL:
        // a newer question about the same file would show the older picture.
        src={`${src}&request=${encodeURIComponent(requestId)}`}
        alt={t("chat.askUser.picture")}
        data-testid="chat-ask-user-picture"
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
      />
      {tiles && loaded && (
        <div
          role="group"
          aria-labelledby={labelId}
          className="chat-ask-tiles"
          style={{
            left: `${tiles.x * 100}%`,
            top: `${tiles.y * 100}%`,
            width: `${tiles.w * 100}%`,
            height: `${tiles.h * 100}%`,
            gridTemplateColumns: `repeat(${tiles.cols}, minmax(0, 1fr))`,
            gridTemplateRows: `repeat(${tiles.rows}, minmax(0, 1fr))`,
          }}
        >
          {Array.from({ length: tiles.cols * tiles.rows }, (_, index) => {
            const tile = index + 1;
            const picked = marked.includes(tile);
            return (
              <button
                key={tile}
                type="button"
                data-testid="chat-ask-user-tile"
                aria-label={isClickSpot(tiles) ? t("chat.askUser.tileClick") : t("chat.askUser.tile", { number: tile })}
                {...(once ? {} : { "aria-pressed": picked })}
                aria-disabled={disabled}
                onClick={() => {
                  if (!disabled) onTile(tile);
                }}
                className="chat-ask-tile"
              >
                {picked && <span className="material-symbols-rounded" aria-hidden="true">check</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export interface AskUserPromptProps {
  card: QuestionCard;
  /** Now, passed in so the expiry check is the caller's clock and testable. */
  nowMs: number;
  /** Resolve through the gateway. One call per press; the caller marks it busy. */
  onAnswer: (card: QuestionCard, answers: Record<string, string[]>) => void | Promise<void>;
}

/**
 * Memoized: the chat re-renders on every streamed chunk and every coding-card
 * poll, and a card whose `card`, `nowMs` and `onAnswer` did not change has
 * nothing new to draw (TASK-3060).
 */
export const AskUserPrompt = memo(function AskUserPrompt({ card, nowMs, onAnswer }: AskUserPromptProps) {
  const { t } = useT();
  // Stable per-card prefix so a three-question request gets three distinct
  // `<label htmlFor>` targets instead of three labels pointing at the first.
  const idPrefix = useId();
  const [draft, setDraft] = useState<Draft>({});
  // The folded answered line opens to the whole answer and folds again.
  const [unfolded, setUnfolded] = useState(false);

  const { status, expiresAtMs, busy, error, answers } = card;
  const questions = useMemo<ShownQuestion[]>(
    () => card.questions.map((question) => {
      const picture = readQuestionPicture(question);
      // A picture with no words beside it still needs a name for its controls.
      return picture ? { ...question, question: picture.text || t("chat.askUser.picture"), picture } : question;
    }),
    [card.questions, t],
  );
  const actionable = questionIsActionable(card, nowMs);
  // Pending but past its window is NOT "still waiting": `question.resolve`
  // would answer QUESTION_ALREADY_TERMINAL, so the card says what the gateway
  // would rather than offering a button that cannot work.
  const lapsed = status === "expired" || (status === "pending" && expiresAtMs <= nowMs);
  const settled = status !== "pending" || lapsed;

  const setPicked = useCallback((qid: string, picked: string[]) => {
    setDraft((prev) => ({ ...prev, [qid]: { ...draftFor(prev, qid), picked, tiles: [] } }));
  }, []);

  const setTyped = useCallback((qid: string, typed: string) => {
    setDraft((prev) => ({ ...prev, [qid]: { ...draftFor(prev, qid), typed, tiles: [] } }));
  }, []);

  const togglePick = useCallback(
    (question: AskUserQuestion, label: string) => {
      const entry = draftFor(draft, question.questionId);
      if (!question.multiSelect) {
        setPicked(question.questionId, entry.picked[0] === label ? [] : [label]);
        return;
      }
      // Ordered by the OPTION order rather than the click order, so the answer
      // reads the way the question asked it.
      const next = entry.picked.includes(label)
        ? entry.picked.filter((value) => value !== label)
        : question.options
          .map((option) => option.label)
          .filter((value) => value === label || entry.picked.includes(value));
      setPicked(question.questionId, next);
    },
    [draft, setPicked],
  );

  const ready = useMemo(
    () =>
      buildQuestionAnswers(
        questions,
        Object.fromEntries(questions.map((q) => [q.questionId, valuesFor(q, draft)])),
      ),
    [questions, draft],
  );

  const submit = useCallback(
    (chosen: Record<string, string[]>) => {
      // The draft has left the building. Clearing it now means a refused
      // resolve hands back an EMPTY card rather than a pre-filled one the
      // owner might send twice without noticing.
      setDraft({});
      return onAnswer(card, chosen);
    },
    [card, onAnswer],
  );

  /**
   * One click is the whole answer — but only for the one shape where it can be.
   *
   * A request with a single, single-select question has nothing else to
   * collect, so tapping an option IS the answer and a second press on Send
   * would be ceremony. Any other shape has to gather every question first,
   * because the gateway takes them in one call.
   */
  const oneClick = questions.length === 1 && !questions[0].multiSelect;

  const pressTile = (question: ShownQuestion, tile: number) => {
    const qid = question.questionId;
    const tiles = question.picture?.tiles;
    // One spot in a one-question request: the click is the whole answer.
    if (tiles && isClickSpot(tiles) && questions.length === 1) {
      void submit({ [qid]: [tilesAnswer(tiles, [tile])] });
      return;
    }
    setDraft((prev) => {
      const marked = draftFor(prev, qid).tiles;
      const next = marked.includes(tile) ? marked.filter((value) => value !== tile) : [...marked, tile];
      return { ...prev, [qid]: { picked: [], typed: "", tiles: next } };
    });
  };

  if (questions.length === 0) return null;

  // ANSWERED: done with, so it folds to one line the moment the answer lands —
  // the resolve's own reply or the gateway's `question.resolved`, whichever
  // comes first (TASK-3060). The full card with its question and "Answered:"
  // lines stayed in the transcript until a reload. The question stays on the
  // line's tooltip, and so does the whole answer, which a long typed one
  // clips on the line: a click, a tap, Enter or Space unfolds the line to the
  // whole answer and folds it again. Cancelled and expired keep the full card,
  // which says why nothing was answered.
  if (status === "answered") {
    const recorded = questions
      .map((question) => describeQuestionAnswer(
        answers && Object.hasOwn(answers, question.questionId) ? answers[question.questionId] : undefined,
      ))
      .filter((value): value is string => Boolean(value));
    const line = recorded.length > 0
      ? t("chat.askUser.answered", { answer: recorded.join(" · ") })
      : t("chat.askUser.answeredUnknown");
    return (
      <button
        type="button"
        aria-expanded={unfolded}
        onClick={() => setUnfolded((open) => !open)}
        data-testid="chat-ask-user"
        data-question-id={card.id}
        data-question-status="answered"
        data-compact="true"
        title={[...questions.map((question) => plainTextForLabel(question.question)), line].join("\n")}
        className="chat-answered"
        style={unfolded ? { alignItems: "flex-start" } : undefined}
      >
        <span className="material-symbols-rounded" aria-hidden="true">
          check_circle
        </span>
        <span
          data-testid="chat-ask-user-answered"
          style={unfolded
            ? { whiteSpace: "pre-wrap", overflowWrap: "anywhere" }
            : { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
        >
          {line}
        </span>
      </button>
    );
  }

  return (
    <div
      data-testid="chat-ask-user"
      data-question-id={card.id}
      data-question-status={lapsed && status === "pending" ? "expired" : status}
      className="chat-ask"
      // Settled is a state to SEE. The card stays so a question the agent
      // asked never silently vanishes, and it is obviously no longer a control.
      data-settled={settled ? "true" : undefined}
    >
      <div className="chat-ask-head">
        <span className="material-symbols-rounded" aria-hidden="true">{settled ? "timer_off" : "contact_support"}</span>
        <span>{t("chat.askUser.title")}</span>
      </div>

      {questions.map((question, index) => {
        const labelId = `${idPrefix}-q${index}`;
        const inputId = `${idPrefix}-a${index}`;
        const entry = draftFor(draft, question.questionId);
        // Markdown source must never become an accessible name — it is read
        // out character for character. See plainTextForLabel.
        const spoken = plainTextForLabel(question.question);
        const picture = question.picture;
        // Letters to type are read off the picture, so the box sits right under it.
        const typeFirst = Boolean(picture && !picture.tiles);
        // Free text is offered beside the options, because an agent's
        // guess at the choices is a guess and an owner whose answer is
        // not on the list must not be pushed into a wrong one. Only
        // when the request says so (`isOther`, which `ask_user`
        // always sets) — a question that refuses free text would
        // otherwise get a box whose every answer the gateway rejects
        // as an unknown option.
        const freeText = question.isOther && (
          <>
            <label htmlFor={inputId} className="chat-ask-note">
              {t("chat.askUser.other")}
            </label>
            <input
              id={inputId}
              data-testid="chat-ask-user-text"
              type="text"
              value={entry.typed}
              // Named with the question it answers: a three-question
              // request draws three boxes that all read "Type your own
              // answer here" to somebody listing controls rather than
              // looking at the screen. The visible label's own words
              // open the name, so a voice command that speaks what is
              // on screen still matches it.
              aria-label={t("chat.askUser.otherFor", { question: spoken })}
              aria-disabled={!actionable}
              onChange={(event) => setTyped(question.questionId, event.target.value)}
              onKeyDown={(event) => {
                // Enter sends, the way the composer's own textarea
                // does — but only once the WHOLE request is ready,
                // since one question's answer cannot be posted alone.
                if (event.key !== "Enter" || !actionable || !ready) return;
                event.preventDefault();
                void submit(ready.answers);
              }}
              className="chat-field"
            />
          </>
        );
        return (
          <div
            key={question.questionId}
            data-testid="chat-ask-user-question"
            data-question-multi={question.multiSelect ? "true" : "false"}
            style={{ display: "flex", flexDirection: "column", gap: 8 }}
          >
            {question.header && (
              <span
                data-testid="chat-ask-user-header"
                className="chat-tag"
              >
                {question.header}
              </span>
            )}
            <div id={labelId} className="chat-ask-lede">
              {question.question}
            </div>

            {settled ? (
              <div
                data-testid="chat-ask-user-answered"
                className="chat-ask-note"
              >
                {/* Answered folds the whole card to one line (above); a settled
                    card here was cancelled or ran out of time. */}
                {status === "cancelled" ? t("chat.askUser.cancelled") : t("chat.askUser.expired")}
              </div>
            ) : (
              <>
                {picture && (
                  <AskPicture
                    requestId={card.id}
                    picture={picture}
                    labelId={labelId}
                    marked={entry.tiles}
                    once={questions.length === 1 && Boolean(picture.tiles && isClickSpot(picture.tiles))}
                    disabled={!actionable}
                    onTile={(tile) => pressTile(question, tile)}
                  />
                )}
                {typeFirst && freeText}
                {question.options.length > 0 && (
                  <div
                    // The offered answers are ONE control, not several loose
                    // ones: without the group a screen reader reads four
                    // unrelated buttons with no idea which question they
                    // belong to. Named by the question's own element, so the
                    // name cannot drift from what is on screen.
                    // A radiogroup only when the options are a CHOICE the
                    // card is still holding. On the one-click shape they are
                    // submits — the answer is gone the instant one is pressed
                    // and the card collapses — so a radio role would describe
                    // a control that no longer exists. Same rule the clarify
                    // card states for its own single-select choices.
                    role={question.multiSelect || oneClick ? "group" : "radiogroup"}
                    aria-labelledby={labelId}
                    style={{ display: "flex", flexDirection: "column", gap: 6 }}
                  >
                    {question.options.map((option, optionIndex) => {
                      // Keyed by POSITION, not by the label: the options come
                      // off the wire, and two options with one word between
                      // them would give two inputs one id.
                      const optionId = `${inputId}-o${optionIndex}`;
                      const picked = entry.picked.includes(option.label);
                      const body = (
                        <>
                          <span style={{ fontWeight: 500 }}>{option.label}</span>
                          {option.description && (
                            <span
                              data-testid="chat-ask-user-description"
                              className="chat-ask-note"
                              style={{ display: "block", marginTop: 1 }}
                            >
                              {option.description}
                            </span>
                          )}
                        </>
                      );
                      if (question.multiSelect) {
                        return (
                          <label
                            key={optionId}
                            htmlFor={optionId}
                            className="chat-choice"
                            data-picked={picked}
                          >
                            <input
                              id={optionId}
                              data-testid="chat-ask-user-option"
                              data-option-label={option.label}
                              type="checkbox"
                              checked={picked}
                              // `aria-disabled`, never the native attribute: a
                              // disabled control leaves the tab order, so a
                              // keyboard user loses the card the moment a
                              // press is in flight. The handler refuses.
                              aria-disabled={!actionable}
                              onChange={() => {
                                if (!actionable) return;
                                togglePick(question, option.label);
                              }}
                            />
                            <span style={{ minWidth: 0 }}>{body}</span>
                          </label>
                        );
                      }
                      return (
                        <button
                          key={optionId}
                          type="button"
                          data-testid="chat-ask-user-option"
                          data-option-label={option.label}
                          {...(oneClick ? {} : { role: "radio", "aria-checked": picked })}
                          aria-disabled={!actionable}
                          onClick={() => {
                            if (!actionable) return;
                            if (oneClick) {
                              void submit({ [question.questionId]: [option.label] });
                              return;
                            }
                            togglePick(question, option.label);
                          }}
                          className="chat-choice"
                          data-picked={picked}
                        >
                          <span style={{ minWidth: 0 }}>{body}</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {!typeFirst && freeText}
              </>
            )}
          </div>
        );
      })}

      {settled ? null : (
        <>
          {/* The one state that needs the owner to DO something is the one
              that arrives on its own — from the replay or from a
              `question.requested` push — so it is the one that has to
              announce itself. */}
          <div role="status" aria-live="polite" className="chat-ask-note">
            {t("chat.askUser.summary")}
          </div>
          {/* A one-click request answers on the option itself; Send is still
              drawn, because the free-text box needs a way out that is not the
              Enter key alone. */}
          <button
            type="button"
            data-testid="chat-ask-user-send"
            aria-disabled={!actionable || !ready}
            onClick={() => {
              if (!actionable || !ready) return;
              void submit(ready.answers);
            }}
            className="chat-button"
            data-kind="primary"
            style={{ alignSelf: "flex-start" }}
          >
            {busy ? t("chat.askUser.sending") : t("chat.askUser.send")}
          </button>
        </>
      )}

      {error && (
        // The gateway's OWN words beside the box's. It has permanent refusals
        // on this path — a question it no longer holds, a window that closed,
        // an answer it will not accept — and a fixed "try again" over one of
        // those is a false failure that invites a retry which can never work.
        <div
          data-testid="chat-ask-user-error"
          role="status"
          aria-live="polite"
          className="chat-ask-note"
          style={{ color: "var(--chat-bad-ink)" }}
        >
          <div>{t("chat.askUser.failed")}</div>
          <div data-testid="chat-ask-user-error-reason" style={{ color: "var(--chat-ink-3)", marginTop: 2 }}>
            {error === QUESTION_NO_OUTCOME_RECORDED ? t("chat.askUser.unreadable") : error}
          </div>
        </div>
      )}
    </div>
  );
});
