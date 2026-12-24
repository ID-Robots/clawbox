"use client";

import { openChatWithDraft } from "./hand-offs";
import { demoBrowser, demoId, type DemoBox, type DemoTurn } from "./backend";
import type { DemoScene, Director } from "./director";
import { DEMO_MEDIA, demoPicturePng } from "./media";
import { BACKUP, FREE_REPLIES, LAUNCH, LAUNCH_BG, NOTE, PRINTER, TABLE, THANKS, TODAY, TOOLS_APP, TOOLS_APP_BG, VENUE, offered, pageFor, type ReplyBook, type ReplyPage } from "./reply-books";

/**
 * Every event the chat can show, as a scene. The ids are the ones EVENTS.md
 * names; `chat-demo-scenes.test.ts` keeps them unique and complete. All of it is
 * invented: nobody's conversation, mail or project.
 */

const T = {
  plants: "The basil is the thirsty one. Water it every two days in this weather, and only when the top centimetre of soil feels dry.\n\nThe other two can wait:\n\n- **Monstera** every 7 to 9 days, until water runs out of the pot\n- **Snake plant** every 3 weeks, less in winter\n\nWant me to remind you on the right mornings?",
  backup: "The backup finished at 03:12 and everything in it checks out. It holds 18.4 GB from 42,310 files, which is 310 MB more than last night, almost all of it new photos.",
  markdown: `## Moving the photo library

It fits on the new drive with room to spare. The order that keeps you safe:

1. Copy everything, then compare the two copies.
2. Point the gallery at the new folder.
3. Keep the old copy for a week.

### What changes for you

Nothing in the app itself. Albums, names and dates stay as they are, and your [sharing links](https://example.com/links) keep working.

> The comparison reads every file twice, so it takes about 40 minutes. The box stays usable.

Set \`library.path\` to the new folder when the copy is done:

\`\`\`json
{
  "library": { "path": "/media/photos", "watch": true }
}
\`\`\`

<details><summary>Why not move instead of copy?</summary>

A move deletes as it goes. If the cable comes loose halfway, half your photos are on each drive and neither is complete.

</details>`,
  table: `Here is the week, by room. The kitchen is the odd one out.

| Room | Average | Highest | Hours above 24° | Trend |
|---|---|---|---|---|
| Living room | 21.4° | 23.1° | 0 | steady |
| Kitchen | 23.8° | 27.6° | 19 | rising |
| Bedroom | 19.2° | 21.0° | 0 | steady |
| Study | 20.7° | 24.3° | 2 | falling |

The kitchen warms up every evening between 18:00 and 21:00, so this looks like cooking and not the heating.`,
  commands: `The disk is fine, but the log folder has grown. Look first:

\`\`\`bash
du -h --max-depth 1 /var/log | sort -h | tail -5
\`\`\`

If the old journals are the big ones, this keeps the last two weeks:

\`\`\`bash
sudo journalctl --vacuum-time=14d
\`\`\`

The second one needs your password, so I left it for you to run.`,
  story: "The harbour had been quiet since the ferry stopped running in October. Ines still opened the ticket office at eight, because the radio needed someone to answer it and because she liked the first hour of light on the water.\n\nThat morning the radio spoke first. It was a small boat, two people, and an engine that had given up an hour before dawn. They were not frightened. They were cold, and they wanted to know which of the two lights they could see was hers.\n\nShe went outside to look. There were three lights. The one on the breakwater, the one on the old lighthouse, and a third, low and steady, exactly where no light had ever been.",
} as const;

type Answer = Parameters<Director["answer"]>[1];
const say = (text: string, more: Partial<Answer> = {}): Answer => ({ text, ...more });
/** The turn an earlier step left open. */
const heldTurn = (s: Director): DemoTurn => { if (!s.held) throw new Error("no turn is held"); return s.held; };

/** An ordinary conversation behind a scene that is about something else. */
const PAST = [
  { role: "user" as const, text: "How often should I water the plants on the kitchen shelf?" },
  { role: "assistant" as const, text: T.plants, model: "deepseek-v4-flash", provider: "clawai" },
];
const withPast = (box: DemoBox) => box.remember(PAST);

const run = (more: Record<string, unknown>) => ({
  projectId: "plant-diary", task: "Build a plant watering diary with reminders", status: "running", startedAt: Date.now(), completedAt: null, source: "agent", sessionId: "s", numTurns: 4,
  originSessionKey: "main", model: "claude-opus-5-5", subagentsTotal: 0, subagentsActive: 0, tokensUsed: 46_200, filesTouched: [], progress: [], todos: [], artifacts: [], ...more,
});
const PLAN = ["Read the project and its styles", "Lay out the list and the plant page", "Store waterings on the box", "Add the reminder", "Check it on a phone screen"];
const plan = (done: number) => PLAN.map((content, i) => ({ content, status: i < done ? "completed" : i === done ? "in_progress" : "pending", activeForm: content.replace(/^\w+/, (w) => ({ Read: "Reading", Lay: "Laying", Store: "Storing", Add: "Adding", Check: "Checking" })[w] ?? w) }));

/** A failed turn: the question, a moment of work, then the box's own sentence. */
const failing = (question: string, fail: (stage: Director, turn: DemoTurn) => Promise<void> | void): DemoScene["steps"] => [
  { label: "The owner asks", run: async (s) => { const turn = await s.ask(question); turn.status("Thinking…"); await s.sleep(900); await fail(s, turn); await s.sleep(700); } },
];

const POPUP_ONLY: DemoScene["surfaces"] = ["popup", "phone"];

/** The answer of one page of a book, then the replies it leads to. */
async function turnPage(s: Director, turn: DemoTurn, book: ReplyBook, page: ReplyPage): Promise<void> {
  turn.status("Thinking…");
  await s.sleep(500);
  for (const [name, detail] of page.tools ?? []) await s.tool(turn, name, detail, 700);
  if (page.builds) { s.box.runs = [run({ id: demoId("run"), projectId: "tool-shelf", task: page.builds.task, startedAt: Date.now(), todos: page.builds.steps.map((content, i) => ({ content, status: i ? "pending" : "in_progress", activeForm: content })), progress: ["Read src/app/page.tsx"], tokensUsed: 21_400 })]; s.box.ringRuns(); }
  await s.answer(turn, say(page.reply, { think: 200, suggest: offered(book, page.next), ...(page.tools ? { toolCalls: page.tools.map(([name, detail]) => ({ name, ...(detail ? { detail } : {}), status: "ok" as const })) } : {}) }));
  await s.sleep(500);
}
/** The owner types a page's message. */
const opens = async (s: Director, book: ReplyBook, id = "start") => turnPage(s, await s.ask(book[id].send), book, book[id]);
/** The owner presses a bubble; whoever pressed first, the answer is to what was sent. */
async function presses(s: Director, book: ReplyBook, index: number): Promise<void> {
  const turn = await s.choose(index);
  const page = pageFor(book, turn.text);
  await (page ? turnPage(s, turn, book, page) : improvise(s, turn));
}
const READING = 1700;

export const SCENES: { group: string; scenes: DemoScene[] }[] = [
  {
    group: "Conversation",
    scenes: [
      {
        id: "empty", title: "Empty chat", note: "The greeting and four ideas. An idea fills the composer and waits for the owner to send it.", events: ["empty", "suggestions"],
        steps: [
          { label: "A chat with nothing in it yet", run: async (s) => { await s.composer(); await s.sleep(900); await s.shot("empty"); } },
          { label: "The owner picks an idea", run: async (s) => { await s.press('[data-testid="chat-suggestion"]', 0); await s.sleep(900); } },
        ],
      },
      { id: "welcome", title: "Before ClawBox AI is linked", note: "On the full page, one card under the ideas says what signing in adds. It can be closed for good.", events: ["portal-welcome"], surfaces: ["page"], prepare: (box) => { box.linked = false; }, steps: [{ label: "An empty chat on a box nobody signed in", run: async (s) => { await s.composer(); await s.sleep(1100); } }] },
      {
        id: "answer", title: "Question and answer", note: "Sending, the working mark with its clock, the text arriving, the finished answer in the same place.", events: ["sending", "working", "streaming", "final"],
        steps: [
          { label: "The owner sends a question", run: async (s) => { const turn = await s.ask("How often should I water the plants on the kitchen shelf?"); turn.status("Thinking…"); await s.sleep(1300); await s.shot("working"); await s.stream(turn, T.plants, { until: 170 }); await s.shot("streaming"); await s.stream(turn, T.plants, { from: 170 }); turn.finish(say(T.plants, { model: "deepseek-v4-flash", provider: "clawai" })); await s.sleep(500); } },
        ],
      },
      {
        id: "markdown", title: "Rich text", note: "Headings, numbered steps, a link, a quote, inline and block code, a folded aside.", events: ["markdown", "code", "details"],
        steps: [
          { label: "An answer with structure", run: async (s) => { await s.answer(await s.ask("How do I move the photo library to the new drive?"), say(T.markdown, { pace: 14 })); await s.sleep(300); } },
          { label: "The owner opens the aside", run: async (s) => { await s.press('[data-testid="chat-markdown-details-toggle"]'); await s.sleep(500); } },
        ],
      },
      { id: "table", title: "Table", note: "Figures line up; a wide table scrolls inside itself, never the page.", events: ["table"], steps: [{ label: "An answer with a table", run: async (s) => s.answer(await s.ask("Which room was too warm this week?"), say(T.table, { pace: 18 })) }] },
      {
        id: "commands", title: "Commands to run", note: "Copy, open in Terminal, and Run only where running is safe. No buttons while the command is still arriving.", events: ["command-card"],
        steps: [{ label: "An answer with two commands", run: async (s) => { const turn = await s.ask("The disk is filling up. What is taking the space?"); turn.status("Thinking…"); await s.sleep(600); await s.stream(turn, T.commands, { until: 130 }); await s.shot("no-buttons-yet"); await s.stream(turn, T.commands, { from: 130 }); turn.finish(say(T.commands)); await s.sleep(400); } }],
      },
      { id: "embeds", title: "Video and canvas embeds", note: "A video plays in place on request; a document the box hosts is named.", events: ["embed"], steps: [{ label: "An answer with two embeds", run: async (s) => s.answer(await s.ask("Show me how the shelf bracket goes on."), say('This one is short and shows the part people get wrong.\n\n[embed url="https://www.youtube.com/watch?v=demo-shelf1" title="Mounting a shelf bracket, 3 minutes" /]\n\nI also kept the measurements for you:\n\n[embed ref="shelf-plan" title="Shelf plan, kitchen wall" /]')) }] },
      {
        id: "long-message", title: "Long paste", note: "A long message folds, so the answer is not a page away.", events: ["long-message"],
        steps: [
          { label: "The owner pastes a long text", run: async (s) => s.answer(await s.ask(`Please shorten this for the newsletter:\n\n${T.story}\n\n${T.story}`), say("Ines keeps the harbour radio through the winter. One cold morning a small boat calls in with a dead engine and asks which light is hers. She steps outside to check, and counts one light too many.")) },
          { label: "And opens it again", run: async (s) => { await s.press('[data-testid="chat-user-expand"]'); await s.sleep(500); } },
        ],
      },
      {
        id: "queued", title: "Messages in line", note: "Typed while the assistant works: they wait under the turn, can be taken back, and go in order.", events: ["queued", "steering"], surfaces: POPUP_ONLY,
        steps: [
          { label: "Two more messages during a turn", run: async (s) => { const first = await s.ask("Tell me how last night's backup went."); first.status("Thinking…"); await s.sleep(500); await s.type("Also check that the photos are in it."); await s.send(); await s.sleep(300); await s.type("And what is the weather tomorrow?"); await s.send(); await s.sleep(900); await s.shot("queued"); s.held = first; } },
          { label: "The owner takes one back", run: async (s) => { await s.press('[data-testid="chat-queued-send"] button', 1); await s.sleep(700); } },
          { label: "The turn ends, the next one goes", run: async (s) => { const first = heldTurn(s); await s.stream(first, T.backup); const second = s.next(); first.finish(say(T.backup)); await s.answer(await second, say("Yes. All 1,204 photos added since Sunday are in it, and I opened three at random to be sure.")); } },
        ],
      },
      {
        id: "stop", title: "Stop", note: "What was written stays, with a quiet line where the owner stopped it.", events: ["stop", "aborted"],
        steps: [{ label: "The owner stops a long answer", run: async (s) => { const turn = await s.ask("Write me a short story about a harbour."); turn.status("Thinking…"); await s.sleep(500); await s.stream(turn, T.story, { until: 330 }); await s.shot("stop-button"); (await s.find(".chat-send[data-stop]")).click(); await s.sleep(900); } }],
      },
      {
        id: "scroll-up", title: "Reading back while it writes", note: "The page follows the newest line only while the reader is at the bottom. Scrolled up, it holds still.", events: ["scroll-up"], prepare: (box) => { withPast(box); box.remember([{ role: "user", text: "How do I move the photo library?" }, { role: "assistant", text: T.markdown }, { role: "user", text: "And the rooms?" }, { role: "assistant", text: T.table }]); },
        steps: [{ label: "The owner scrolls up mid-answer", run: async (s) => { const turn = await s.ask("Write me a short story about a harbour."); await s.sleep(500); await s.stream(turn, T.story, { until: 160 }); const pane = await s.find(".chat-transcript"); pane.dispatchEvent(new WheelEvent("wheel", { deltaY: -520, bubbles: true })); pane.scrollTo({ top: pane.scrollHeight - pane.clientHeight - 520, behavior: "smooth" }); await s.real(900); const held = pane.scrollTop; await s.stream(turn, T.story, { from: 160 }); turn.finish(say(T.story)); await s.sleep(400); pane.dataset.demoHeld = String(Math.abs(pane.scrollTop - held) < 2); } }],
      },
      {
        id: "slash", title: "Slash commands", note: "The harness' own list, filtered as you type; Enter takes the marked one.", events: ["slash"], prepare: withPast,
        steps: [
          { label: "The owner types a slash", run: async (s) => { await s.type("/"); await s.sleep(900); await s.shot("menu"); } },
          { label: "And narrows it down", run: async (s) => { await s.type("/mo"); await s.sleep(1100); } },
        ],
      },
      { id: "empty-reply", title: "A turn with no answer", note: "The model finished and said nothing: the chat says so, with what to do.", events: ["empty-run"], harness: "openclaw", steps: [{ label: "Nothing comes back", run: async (s) => { const turn = await s.ask("Compare the two quotes for me."); await s.sleep(900); turn.finish({ text: "" }); await s.real(3800); } }] },
      {
        id: "start-over", title: "A fresh conversation", note: "The round arrow empties this chat. If the box cannot do it, the conversation stays and the chat says so.", events: ["new-conversation", "new-conversation-failed"], harness: "openclaw", surfaces: ["popup"], prepare: (box) => { withPast(box); box.refuse.reset = "the session is busy"; },
        steps: [
          { label: "The box cannot do it now", run: async (s) => { await s.composer(); await s.sleep(500); await s.press('[data-testid="chat-tab-restart"]'); await s.real(1300); await s.shot("failed"); } },
          { label: "The second time it can", run: async (s) => { await s.press('[data-testid="chat-tab-restart"]'); await s.real(1300); } },
        ],
      },
      { id: "free", title: "Free chat", note: "Type anything. The answer is scripted, and no model, account or network is behind it.", events: ["free"], prepare: withPast, steps: [{ label: "Your turn", run: async (s) => { (await s.composer()).focus(); } }] },
    ],
  },
  {
    group: "Agent work",
    scenes: [
      {
        id: "tools", title: "Working through steps", note: "Each step on the rail: running, then done. The answer starts under it.", events: ["tool-start", "tool-progress", "tool-success"],
        steps: [{ label: "Four steps, then the answer", run: async (s) => { const turn = await s.ask("Did last night's backup work?"); turn.status("Checking the backup…"); await s.sleep(500); await s.tool(turn, "mcp__clawbox__backup_status", undefined, 1200); await s.tool(turn, "exec", "ls -la /media/backup | tail -3", 900); turn.tool("start", "live", "mcp__clawbox__memory_shard_status"); await s.sleep(900); await s.shot("running"); turn.tool("result", "live", "mcp__clawbox__memory_shard_status"); await s.sleep(200); await s.stream(turn, T.backup); await s.sleep(200); turn.finish(say(T.backup, { toolCalls: [{ name: "mcp__clawbox__backup_status", status: "ok" }, { name: "exec", detail: "ls -la /media/backup | tail -3", status: "ok" }, { name: "mcp__clawbox__memory_shard_status", status: "ok" }] })); await s.sleep(400); } }],
      },
      {
        id: "tool-failure", title: "A step that failed", note: "The record opens by itself when a step failed, and says which one in words.", events: ["tool-failure"], harness: "hermes",
        steps: [{ label: "One of three steps fails", run: async (s) => { const turn = await s.ask("Print the packing list."); turn.status("Looking for the printer…"); await s.sleep(400); await s.tool(turn, "read_file", "~/Documents/packing-list.md", 700); await s.tool(turn, "terminal", "lp -d office packing-list.pdf", 1200, false); await s.tool(turn, "web_search", "printer offline", 700); await s.answer(turn, say("The list is ready, but the printer did not answer. It is most likely asleep: press its power button once and I will send it again.", { think: 200, toolCalls: [{ name: "read_file", detail: "~/Documents/packing-list.md", status: "ok" }, { name: "terminal", detail: "lp -d office packing-list.pdf", status: "error" }, { name: "web_search", detail: "printer offline", status: "ok" }] })); await s.sleep(400); } }],
      },
      {
        id: "long-chain", title: "A long chain of steps", note: "Repeats collapse into one counted line, so fourteen calls stay readable.", events: ["tool-chain"],
        steps: [{ label: "Fourteen calls", run: async (s) => { const turn = await s.ask("Find every invoice from the tile supplier and add them up."); turn.status("Going through the folders…"); for (let i = 0; i < 5; i++) await s.tool(turn, "web_search", "tile supplier invoice", 200); for (let i = 0; i < 6; i++) await s.tool(turn, "exec", "pdftotext invoice.pdf -", 200); await s.tool(turn, "mcp__clawbox__prime_radiant_search", undefined, 500); await s.tool(turn, "mcp__clawbox__browser_navigate", undefined, 700); turn.tool("start", "last", "exec", "python3 total.py"); await s.sleep(700); await s.shot("chain"); turn.tool("result", "last", "exec", "python3 total.py"); await s.answer(turn, say("Six invoices, 4,182.60 in total. The largest is from June, for the bathroom floor.", { think: 200, toolCalls: [...Array(5).fill({ name: "web_search", detail: "tile supplier invoice" }), ...Array(6).fill({ name: "exec", detail: "pdftotext invoice.pdf -" }), { name: "mcp__clawbox__prime_radiant_search" }, { name: "mcp__clawbox__browser_navigate" }, { name: "exec", detail: "python3 total.py" }] })); await s.sleep(400); } }],
      },
      {
        id: "reasoning", title: "Thinking", note: "The harness' own words while it thinks; the reasoning itself stays folded over the answer.", events: ["reasoning", "status"], harness: "hermes",
        steps: [
          { label: "It thinks first", run: async (s) => { const turn = await s.ask("Is it cheaper to run the dryer at night?"); turn.status("Thinking…"); await s.sleep(900); turn.status("Comparing the two tariffs…"); await s.sleep(1100); await s.shot("status"); await s.answer(turn, say("Yes, by about a third. A full load uses 2.1 kWh, which is 0.63 in the evening and 0.42 after 22:00.", { think: 100, reasoning: "The day rate is 0.30 per kWh and the night rate 0.20 from 22:00.\nA full load on this dryer is 2.1 kWh.\n2.1 × 0.30 = 0.63 and 2.1 × 0.20 = 0.42, so the saving is 0.21 a load, one third." })); await s.sleep(300); } },
          { label: "The owner reads why", run: async (s) => { await s.press('[data-testid="chat-reasoning-toggle"]'); await s.sleep(500); } },
        ],
      },
      {
        id: "progress", title: "Task progress", note: "Pinned over the composer. One segment per step, so it reads folded as well.", events: ["progress-card"], harness: "openclaw", prepare: withPast,
        steps: [
          { label: "A plan appears", run: async (s) => { await s.composer(); s.box.setProgress({ markdown: "Moving the photo library to the new drive.", steps: [{ step: "Copy 18.4 GB to the new drive", status: "completed" }, { step: "Compare the two copies", status: "in_progress" }, { step: "Point the gallery at the new folder", status: "pending" }, { step: "Keep the old copy for a week", status: "pending" }] }); await s.sleep(1500); await s.shot("open"); } },
          { label: "It moves on", run: async (s) => { s.box.setProgress({ markdown: "Moving the photo library to the new drive.\n\n<progress value=\"62\" max=\"100\" aria-label=\"Comparing files\"></progress>", steps: [{ step: "Copy 18.4 GB to the new drive", status: "completed" }, { step: "Compare the two copies", status: "completed" }, { step: "Point the gallery at the new folder", status: "in_progress" }, { step: "Keep the old copy for a week", status: "pending" }] }); await s.sleep(1500); } },
          { label: "The owner folds it", run: async (s) => { await s.press('[data-testid="chat-progress-card-toggle"]'); await s.sleep(700); } },
        ],
      },
      { id: "progress-waiting", title: "Progress that waits for you", note: "What the owner has to do is said at the top and counted apart.", events: ["progress-waiting"], harness: "openclaw", prepare: withPast, steps: [{ label: "A step is blocked on the owner", run: async (s) => { await s.composer(); s.box.setProgress({ steps: [{ step: "Find three venues", status: "completed" }, { step: "Waiting for you: pick a date for the workshop", status: "in_progress" }, { step: "Book the room", status: "pending" }] }); await s.sleep(1200); } }] },
      { id: "progress-stale", title: "Progress gone quiet", note: "Nobody wrote it for an hour: no spinner, and it says since when. The chat asks for one update by itself.", events: ["progress-stale"], harness: "openclaw", prepare: withPast, steps: [{ label: "An old card", run: async (s) => { await s.composer(); s.box.setProgress({ minutesOld: 64, steps: [{ step: "Download the maps", status: "completed" }, { step: "Convert them for the tablet", status: "in_progress" }, { step: "Copy them over", status: "pending" }] }); await s.sleep(900); await s.shot("stale"); await s.real(3200); } }] },
      {
        id: "coding-run", title: "Coding run", note: "Starting, working with its plan and newest step, then one line with the result.", events: ["coding-start", "coding-run", "coding-done"], prepare: withPast,
        steps: [
          { label: "The assistant hands the work over", run: async (s) => { const turn = await s.ask("Build me a small app for watering the plants."); const id = demoId("run"); const at = Date.now(); s.box.starting = [{ id, kind: "run", task: "Build a plant watering diary with reminders", projectId: "plant-diary", directory: null, source: "agent", requestedAt: at, step: "worktree", originSessionKey: "main" }]; await s.tool(turn, "mcp__clawbox__coding_agent_run", undefined, 300); await s.answer(turn, say("On it. The build is running below, and you can keep chatting meanwhile.", { think: 100 })); await s.sleep(900); await s.shot("starting"); s.box.starting = []; s.box.runs = [run({ id, startedAt: at, todos: plan(1), progress: ["Read src/app/page.tsx", "Edit src/app/plants.tsx"] })]; s.box.ringRuns(); await s.sleep(1500); } },
          { label: "The owner opens the card", run: async (s) => { s.box.runs = [run({ id: s.box.runs[0].id, startedAt: s.box.runs[0].startedAt, todos: plan(3), tokensUsed: 118_400, subagentsTotal: 3, subagentsActive: 2, subagentsByType: { explore: 2, test: 1 }, filesTouched: ["a", "b", "c"], progress: ["Read src/app/page.tsx", "Edit src/app/plants.tsx", "Bash bun run build", "mcp__clawbox__browser_screenshot"], artifacts: [{ name: "phone.png", kind: "image" }] })]; s.box.ringRuns(); await s.sleep(1400); await s.shot("working"); await s.press('[data-testid="coding-agent-activity-toggle"]'); await s.sleep(1200); await s.shot("expanded"); } },
          { label: "It is done", run: async (s) => { s.box.runs = [run({ id: s.box.runs[0].id, startedAt: Date.now() - 9 * 60_000, completedAt: Date.now(), status: "completed", todos: plan(5), filesTouched: ["a", "b", "c", "d"], summaryLine: "The diary is on your desktop: three plants, reminders at 08:00.", pr: { number: 12 } })]; s.box.ringRuns(); await s.sleep(1500); } },
        ],
      },
      { id: "coding-trouble", title: "Coding runs that stopped", note: "One waits for the owner, one failed, one ran out of allowance. Each says why on its own line.", events: ["coding-paused", "coding-failed"], prepare: (box) => { withPast(box); const now = Date.now(); box.runs = [run({ id: "run-a", task: "Add a calendar view", status: "failed", startedAt: now - 70_000, completedAt: now - 20_000, error: "The build stopped: the calendar needs a package this project does not have." }), run({ id: "run-b", task: "Publish the diary for the family", status: "paused", startedAt: now - 60_000, denials: [{ text: "Open port 8080 to the local network" }] }), run({ id: "run-c", task: "Translate the diary", status: "stopped", startedAt: now - 50_000, completedAt: now - 10_000, summaryLine: "Stopped by you after the first of three languages." })]; }, steps: [{ label: "Three cards", run: async (s) => { await s.composer(); await s.sleep(1600); } }] },
      {
        id: "coding-team", title: "Coding team", note: "One card for the whole team: tasks done, who is at work, and the review's own sentence at the end.", events: ["team"], prepare: withPast,
        steps: [
          { label: "A team at work", run: async (s) => { await s.composer(); const at = Date.now() - 4 * 60_000; const card = (done: number) => ({ startStep: null, tasksDone: done, tasksTotal: 3, prNumber: null, resultLine: null, tasks: ["Shared calendar and its rules", "Invitations by e-mail", "Phone layout"].map((title, i) => ({ id: `T${i + 1}`, title, status: i < done ? "complete" : i === done ? "in_progress" : "pending", verdict: i < done ? "accepted" : null, workerRunId: null, reviewerRunId: null })), agents: [{ role: "worker", runId: "w1", state: "active", model: "claude-opus-5-5" }, { role: "reviewer", runId: "w2", state: "active", model: "claude-sonnet-5-5" }] }); s.box.teams = [{ id: "team-01", goal: "A shared family calendar with invitations", projectId: "family-calendar", status: "working", source: "agent", originSessionKey: "main", createdAt: at, metrics: { tokensUsed: 412_000 }, card: card(1) }]; s.box.ringRuns(); await s.sleep(1500); await s.press('[data-testid="coding-team-activity-toggle"]'); await s.sleep(700); await s.shot("team"); } },
          { label: "The team is done", run: async (s) => { const team = s.box.teams[0]; s.box.teams = [{ ...team, status: "stopped", finishedAt: Date.now(), error: "Paused by you with 2 of 3 tasks accepted.", card: { ...(team.card as object), tasksDone: 2, tasks: (team.card as { tasks: object[] }).tasks.map((task, i) => (i === 1 ? { ...task, status: "complete", verdict: "accepted" } : task)), resultLine: "Two parts are in; the phone layout is left." } }]; s.box.ringRuns(); await s.sleep(1500); } },
        ],
      },
      { id: "run-hidden", title: "Finished runs, put away", note: "A run that ended well leaves after five seconds. The round button at the end brings it back.", events: ["coding-restore"], prepare: (box) => { withPast(box); box.runs = [run({ id: "run-z", todos: plan(4) })]; }, steps: [{ label: "It ends well and leaves", run: async (s) => { await s.composer(); await s.sleep(1200); s.box.runs = [run({ id: "run-z", startedAt: Date.now() - 60_000, completedAt: Date.now(), status: "completed", summaryLine: "The diary is on your desktop." })]; s.box.ringRuns(); const from = Date.now(); while (Date.now() - from < 14_000 && !document.querySelector('[data-testid="coding-agent-restore"]')) await s.sleep(250); await s.shot("chip"); } }, { label: "The owner brings it back", run: async (s) => { await s.press('[data-testid="coding-agent-restore"]'); await s.sleep(800); } }] },
      {
        id: "canvas", title: "A drawing in the chat", note: "The canvas the assistant draws on, live in a card.", events: ["clawdle"], prepare: (box) => { withPast(box); box.openCanvas("shelf-plan", "Shelf plan"); },
        steps: [{ label: "Shapes land one by one", run: async (s) => { await s.composer(); await s.find('[data-testid="clawdle-chat-card"]'); await s.sleep(700); const box = (x: number, y: number, w: number, h: number, color: string) => ({ op: "add", object: { type: "rect", rect: { x, y, width: w, height: h }, color, strokeWidth: 10 } }) as never; for (const op of [box(90, 70, 780, 26, "#a97b53"), box(150, 96, 26, 220, "#5b6b7a"), box(784, 96, 26, 220, "#5b6b7a"), box(230, 190, 200, 126, "#4c7a54"), box(520, 150, 180, 166, "#c8643f")]) { s.box.draw([op]); await s.sleep(500); } await s.sleep(500); } }],
      },
    ],
  },
  {
    group: "Decisions",
    scenes: [
      {
        id: "approval", title: "Approval", note: "The command as it will run, one primary answer, and one line once it is given.", events: ["approval", "approval-allowed"], harness: "openclaw", surfaces: POPUP_ONLY,
        steps: [
          { label: "The assistant asks first", run: async (s) => { const turn = await s.ask("Clean up the old log files, please."); await s.sleep(500); await s.tool(turn, "exec", "du -sh /var/log", 500); s.box.raiseApproval({ kind: "exec", commandText: "journalctl --vacuum-time=14d", host: "this box" }); await s.sleep(1300); await s.shot("asking"); s.held = turn; } },
          { label: "The owner allows it once", run: async (s) => { await s.press('[data-testid="chat-approval-decision"][data-decision="allow-once"]'); await s.real(700); await s.answer(heldTurn(s), say("Done. The journals from the last two weeks are kept, and 2.3 GB is free again.", { think: 300 })); } },
        ],
      },
      {
        id: "approval-many", title: "Several approvals", note: "While more than one waits, a card also offers to allow them all, once each.", events: ["approval-batch", "approval-denied"], harness: "openclaw", surfaces: POPUP_ONLY,
        steps: [
          { label: "Three at once, one of them serious", run: async (s) => { const turn = await s.ask("Tidy the media folder and reboot the drive."); await s.sleep(400); s.box.raiseApproval({ kind: "exec", commandText: "mv ~/Media/IMG_* ~/Media/2026/", host: "this box" }); s.box.raiseApproval({ kind: "exec", commandText: "rm -r ~/Media/.trash", warningText: "This deletes 214 files for good.", host: "this box" }); s.box.raiseApproval({ kind: "plugin", title: "Send a message to the family group", description: "“The photos from the lake are in the 2026 folder now.”", pluginId: "telegram", scope: { kind: "message-send", target: "Family", recipientCount: 5 } }); await s.sleep(1400); await s.shot("three"); s.held = turn; } },
          { label: "One refused, the rest allowed", run: async (s) => { await s.press('[data-testid="chat-approval"] [data-decision="deny"]', 1); await s.real(800); await s.press('[data-testid="chat-approval-allow-all"]', 0); await s.real(900); heldTurn(s).finish(say("The photos are sorted and the family knows. I left the trash as it was.")); await s.sleep(400); } },
        ],
      },
      { id: "approval-lost", title: "An answer the box did not take", note: "The card stays open and says why, in the box's own words.", events: ["approval-error"], harness: "openclaw", surfaces: POPUP_ONLY, prepare: (box) => { withPast(box); box.refuse.approval = "This request was already withdrawn by the assistant."; }, steps: [{ label: "The owner allows it", run: async (s) => { await s.composer(); s.box.raiseApproval({ kind: "exec", commandText: "journalctl --vacuum-time=14d", host: "this box" }); await s.sleep(1000); await s.press('[data-testid="chat-approval-decision"][data-decision="allow-once"]'); await s.real(900); } }] },
      { id: "approval-expired", title: "An approval nobody answered", note: "It keeps its card and says it did not go ahead.", events: ["approval-expired"], harness: "openclaw", surfaces: POPUP_ONLY, prepare: withPast, steps: [{ label: "The window closes", run: async (s) => { await s.composer(); s.box.raiseApproval({ kind: "system-agent", title: "Restart the assistant", description: "To load the new calendar skill." }, { expiresAtMs: Date.now() + 1400 }); await s.sleep(400); await s.real(1500); await s.sleep(300); } }] },
      {
        id: "ask-user", title: "The assistant asks you", note: "Options with what each one means, and room for your own answer.", events: ["ask-user", "ask-user-answered"], harness: "openclaw",
        steps: [
          { label: "A question with three answers", run: async (s) => { const turn = await s.ask("Book the room for the workshop."); await s.sleep(500); s.box.ask([{ questionId: "room", header: "Room", question: "Two rooms are free on 14 March. Which one should I hold?", isOther: true, options: [{ label: "River room", description: "Seats 40, projector, 620 for the day" }, { label: "Loft", description: "Seats 28, no projector, 310" }, { label: "Hold both until Friday", description: "Free, and it keeps your choice open" }] }]); await s.sleep(1300); await s.shot("asking"); s.held = turn; } },
          { label: "The owner answers", run: async (s) => { await s.press('[data-testid="chat-ask-user-option"]', 2); await s.sleep(900); await s.answer(heldTurn(s), say("Both rooms are held in your name until Friday at 18:00. I will ask you again on Thursday.", { think: 300 })); } },
        ],
      },
      {
        id: "ask-user-many", title: "Several questions at once", note: "One request, one Send. It waits until every question has an answer.", events: ["ask-user-multi"], harness: "openclaw",
        steps: [{ label: "The owner fills it in", run: async (s) => { const turn = await s.ask("Set up the evening routine."); await s.sleep(400); s.box.ask([{ questionId: "when", header: "Time", question: "When should it start?", options: [{ label: "At sunset" }, { label: "At 20:00" }], isOther: true }, { questionId: "what", header: "Lights", question: "Which lights are part of it?", multiSelect: true, options: [{ label: "Living room" }, { label: "Hallway" }, { label: "Porch" }] }]); await s.sleep(900); await s.press('[data-testid="chat-ask-user-option"]', 0); await s.press('[data-testid="chat-ask-user-option"]', 2); await s.press('[data-testid="chat-ask-user-option"]', 4); await s.sleep(700); await s.press('[data-testid="chat-ask-user-send"]'); await s.sleep(600); await s.answer(turn, say("From tonight the living room and porch lights come on at sunset.", { think: 300 })); } }],
      },
      { id: "ask-user-lapsed", title: "A question nobody answered", note: "It keeps its words, says that its time ran out, and cannot be answered any more.", events: ["ask-user-lapsed"], harness: "openclaw", steps: [{ label: "The time runs out", run: async (s) => { const turn = await s.ask("Book the room for the workshop."); await s.sleep(400); const id = s.box.ask([{ questionId: "room", header: "Room", question: "Which room should I hold?", options: [{ label: "River room" }, { label: "Loft" }] }]); await s.sleep(1200); s.box.closeQuestion(id, "expired"); await s.sleep(800); await s.answer(turn, say("No answer came in time, so I held neither room. Tell me which one when you know.", { think: 300 })); } }] },
      {
        id: "clarify", title: "Hermes asks you", note: "The same card for Hermes' own question, in the turn that waits for it.", events: ["clarify", "clarify-answered"], harness: "hermes",
        steps: [
          { label: "It stops to ask", run: async (s) => { const turn = await s.ask("Make a poster for the plant sale."); turn.status("Sketching…"); await s.sleep(700); turn.clarify({ requestId: "c1", questions: [{ qid: "", question: "Which size should it be?", choices: ["A4, for the notice board", "A2, for the window", "Square, to share online"], multiSelect: false }] }); await s.sleep(1100); await s.shot("asking"); s.held = turn; } },
          { label: "The owner picks one", run: async (s) => { await s.press('[data-testid="chat-clarify-choice"]', 1); await s.sleep(1000); await s.shot("answered"); await s.answer(heldTurn(s), say("A2 it is. The headline reads from across the street, and the date and time are the second thing you see.", { think: 300 })); } },
        ],
      },
      { id: "clarify-expired", title: "A question that ran out", note: "It stays readable, and nothing on it can be pressed any more.", events: ["clarify-expired"], harness: "hermes", steps: [{ label: "Nobody answers", run: async (s) => { const turn = await s.ask("Sort the receipts."); turn.clarify({ requestId: "c2", questions: [{ qid: "a", question: "Sort by month or by shop?", choices: ["By month", "By shop"], multiSelect: false }, { qid: "b", question: "Which of these count as work?", choices: ["Tools", "Travel", "Meals"], multiSelect: true }] }); await s.sleep(1200); await s.shot("batch"); turn.clarifyExpire("c2"); await s.sleep(700); await s.answer(turn, say("The question ran out, so I left the receipts as they were.", { think: 300 })); } }] },
      {
        id: "mail-draft", title: "E-mail draft", note: "The whole message, who gets it, and only the owner's Send sends it.", events: ["mail-draft", "mail-draft-sent"],
        prepare: (box) => { box.drafts.set("AbC123", { state: "open", draft: { id: "AbC123", from: "owner@studio.example", to: ["mara@northlight.example"], cc: [], bcc: [], subject: "Holding both rooms until Friday", body: "Hi Mara,\n\nThank you for the quick reply. Could you hold both the river room and the loft until Friday at 18:00? We will know the number of guests by then.\n\nThe floor plan is attached.\n\nKind regards", bodyTruncated: false, attachments: [{ name: "floor-plan.pdf", size: 184320 }] } }); },
        steps: [
          { label: "The assistant shows its draft", run: async (s) => { await s.answer(await s.ask("Ask Mara to hold both rooms."), say("Here is the draft. Change anything you like before it goes.\n\nEMAIL_DRAFT:AbC123")); await s.find('[data-testid="chat-email-draft-send"]'); await s.sleep(1100); await s.shot("draft"); } },
          { label: "The owner sends it", run: async (s) => { await s.press('[data-testid="chat-email-draft-send"]'); await s.real(1300); } },
        ],
      },
      {
        id: "mail-draft-lost", title: "A send with no answer", note: "It may have gone, so the card says exactly that and offers to check.", events: ["mail-draft-uncertain"],
        prepare: (box) => { box.drafts.set("Lost01", { state: "open", answers: { send: { status: 502, body: {} } }, draft: { id: "Lost01", from: "owner@studio.example", to: ["print@corner.example"], cc: ["office@studio.example"], bcc: [], subject: "Two posters, A2", body: "Hello,\n\nplease print two copies of the attached poster in A2, matt paper. I will pick them up on Thursday.", bodyTruncated: false, attachments: [] } }); },
        steps: [{ label: "The answer to Send is lost", run: async (s) => { await s.answer(await s.ask("Order the posters."), say("The order is ready to send.\n\nEMAIL_DRAFT:Lost01")); await s.find('[data-testid="chat-email-draft-send"]'); await s.sleep(800); const entry = s.box.drafts.get("Lost01"); if (entry) entry.state = "uncertain"; await s.press('[data-testid="chat-email-draft-send"]'); await s.real(1700); } }],
      },
      { id: "mail-draft-gone", title: "A draft that is no longer there", note: "The card says so in one sentence instead of showing an empty letter.", events: ["mail-draft-gone"], steps: [{ label: "An old draft", run: async (s) => { await s.answer(await s.ask("Show me the draft for the printer again."), say("This is the last one I wrote.\n\nEMAIL_DRAFT:Gone01")); await s.real(1200); } }] },
      {
        id: "mail-batch", title: "Several e-mails to approve", note: "One consent for all of them, each readable in full, each can be left out.", events: ["mail-batch", "mail-batch-sent"], surfaces: POPUP_ONLY,
        steps: [
          { label: "Two messages wait", run: async (s) => { const turn = await s.ask("Tell the two speakers their slots."); await s.sleep(400); s.box.mail = [["jonas@fielddays.example", "Your slot: 10:30", "Hi Jonas,\n\nyou are on at 10:30 for 40 minutes, right after the coffee. The projector takes HDMI and USB-C.\n\nSee you on the 14th."], ["ada@fielddays.example", "Your slot: 13:15", "Hi Ada,\n\nyou open the afternoon at 13:15. If you need the whiteboard, tell me by Wednesday.\n\nSee you on the 14th."]].map(([to, subject, body], i) => ({ id: `m${i}`, to: [to], subject, body, createdAt: Date.now(), fingerprint: `f${i}` })); await s.tool(turn, "email_send", undefined, 300); await s.tool(turn, "email_send", undefined, 300); await s.answer(turn, say("Both messages are written. Have a look, then send them.", { think: 100 })); await s.sleep(1200); await s.shot("waiting"); } },
          { label: "The owner sends one", run: async (s) => { await s.press('[data-testid="chat-email-batch-include"]', 1); await s.sleep(600); await s.press('[data-testid="chat-email-batch-approve"]'); await s.real(1300); await s.shot("one-sent"); await s.press('[data-testid="chat-email-batch-include"]', 1); await s.press('[data-testid="chat-email-batch-approve"]'); await s.real(1300); } },
        ],
      },
      {
        id: "mail-open", title: "Opening a message", note: "The summary first, the message itself one press away, its remote pictures held back.", events: ["mail-card", "mail-full"],
        steps: [{ label: "The owner opens the mail", run: async (s) => { await s.answer(await s.ask("Anything new from the venue?"), say("Mara has two rooms free on 14 March, and needs your answer by Friday. The river room is larger, the loft costs half.\n\nEMAIL:4471")); await s.sleep(600); await s.shot("card"); await s.press('[data-testid="chat-email-card"]'); await s.real(900); } }],
      },
    ],
  },
  {
    group: "Pictures, files and voice",
    scenes: [
      {
        id: "picture", title: "A picture", note: "The wait is on screen until the picture is, then it opens full size.", events: ["image", "image-wait", "image-preview"],
        steps: [
          { label: "The assistant draws", run: async (s) => { const turn = await s.ask("Draw the harbour from the story."); await s.sleep(400); await s.tool(turn, "image_generate", undefined, 900); if (s.harness === "openclaw") { turn.finish(say("I am drawing it now.")); await s.sleep(1600); await s.shot("drawing"); s.box.arrive({ role: "assistant", text: `The third light is the low one, out past the breakwater.\nMEDIA:${DEMO_MEDIA}/harbour.png` }); } else { turn.status("Drawing…"); await s.sleep(1600); await s.shot("drawing"); turn.finish(say("The third light is the low one, out past the breakwater.", { media: [`${DEMO_MEDIA}/harbour.png`] })); } await s.sleep(2200); await s.shot("picture"); } },
          { label: "The owner opens it", run: async (s) => { (await s.find('.chat-answer button:has(> img)')).click(); await s.sleep(900); } },
        ],
      },
      {
        id: "draw", title: "Drawing from the composer", note: "Where the assistant cannot draw by itself, the picture button sends the words to the box. A refusal says why.", events: ["draw-composer", "draw-failed"], harness: "hermes", surfaces: ["popup"], prepare: withPast,
        steps: [
          { label: "The words become a picture", run: async (s) => { await s.type("A harbour at dawn with three lights"); await s.press('[data-testid="generate-image"]'); await s.real(1500); await s.shot("drawing"); await s.real(3000); await s.shot("picture"); } },
          { label: "The next one is refused", run: async (s) => { s.box.refuse.picture = "The picture service did not accept this description. Try other words."; await s.type("The same harbour, as a famous painter would do it"); await s.press('[data-testid="generate-image"]'); await s.real(4300); } },
        ],
      },
      { id: "files", title: "Files", note: "A file that cannot be shown is a card with its name, size and a download.", events: ["file-card"], steps: [{ label: "Two files come back", run: async (s) => { await s.answer(await s.ask("Send me the packing list and the route."), say("Both are ready. The list is one page, so it prints on a single sheet.", { media: [`${DEMO_MEDIA}/packing-list.pdf`, `${DEMO_MEDIA}/lake-route.gpx`] })); await s.sleep(1200); } }] },
      {
        id: "attach", title: "Attaching", note: "The upload, the thumbnail that confirms it is the right picture, then the message with it.", events: ["attachment", "upload"], prepare: (box) => { box.upload.delay = 1500; },
        steps: [
          { label: "The owner attaches a photo and a document", run: async (s) => { await s.composer(); await pick(s, [["shelf.png", "image/png"], ["measurements.pdf", "application/pdf"]]); await s.sleep(700); await s.shot("uploading"); await s.real(1300); await s.sleep(500); await s.shot("attached"); } },
          { label: "And asks about them", run: async (s) => s.answer(await s.ask("Will a second shelf fit above this one?"), say("Yes, with 34 cm between them. The window handle needs 12 cm on the right, so stop the shelf at 118 cm.")) },
        ],
      },
      { id: "attach-refused", title: "A file that was refused", note: "The file's name, the reason and nothing half attached.", events: ["attachment-failure"], prepare: (box) => { withPast(box); box.upload.refuse = { status: 422, body: { error: "This document is password-protected. Remove the password and attach it again.", code: "unreadable_document" } }; }, steps: [{ label: "A protected document", run: async (s) => { await s.composer(); await pick(s, [["contract.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]]); await s.sleep(1100); } }] },
      {
        id: "drop", title: "Drag and drop", note: "The whole chat is the target while a file is over it, with the limits said up front.", events: ["drag-drop"], prepare: (box) => { withPast(box); box.upload.delay = 900; },
        steps: [
          { label: "A file hovers over the chat", run: async (s) => { await s.composer(); await drag("dragenter", ["shelf.png"]); await drag("dragover", ["shelf.png"]); await s.sleep(1200); await s.shot("over"); } },
          { label: "And is let go", run: async (s) => { await drag("drop", ["shelf.png"]); await s.sleep(2200); } },
        ],
      },
      {
        id: "voice", title: "Talking", note: "Recording with its clock, turning it into text, and the question going out.", events: ["voice-recording", "voice-transcribing"], surfaces: POPUP_ONLY, prepare: (box) => { withPast(box); box.heard = { text: "Remind me to water the basil tomorrow morning.", delay: 1700, status: 200 }; },
        steps: [
          { label: "The owner records", run: async (s) => { await s.composer(); await s.press('[data-testid="voice-record"]'); await s.sleep(700); await s.real(1700); await s.shot("recording"); } },
          { label: "The words come out", run: async (s) => { const turn = s.next(); await s.press('[data-testid="voice-stop"]'); await s.sleep(500); await s.shot("transcribing"); await s.answer(await turn, say("Set for tomorrow at 08:00: water the basil. I will only remind you if the soil sensor still reads dry.")); } },
        ],
      },
      {
        id: "voice-lost", title: "A recording that was not understood", note: "The recording is kept, so Retry sends the same words again.", events: ["voice-failed"], surfaces: POPUP_ONLY, prepare: (box) => { withPast(box); box.heard = { text: "Remind me to water the basil tomorrow morning.", delay: 700, status: 502 }; },
        steps: [
          { label: "The transcription fails", run: async (s) => { await s.composer(); await s.press('[data-testid="voice-record"]'); await s.real(1900); await s.press('[data-testid="voice-stop"]'); await s.real(1300); await s.shot("failed"); } },
          { label: "The owner tries again", run: async (s) => { s.box.heard = { ...s.box.heard, status: 200 }; const turn = s.next(); await s.press('[data-testid="voice-retry"]'); await s.answer(await turn, say("Set for tomorrow at 08:00: water the basil.")); } },
        ],
      },
      { id: "voice-refused", title: "No microphone", note: "Why it did not work, and where to allow it.", events: ["voice-error"], surfaces: POPUP_ONLY, prepare: (box) => { withPast(box); demoBrowser.microphone = "denied"; }, steps: [{ label: "The browser says no", run: async (s) => { await s.composer(); await s.press('[data-testid="voice-record"]'); await s.real(900); await s.sleep(300); } }] },
      { id: "voice-insecure", title: "An address without HTTPS", note: "Said calmly before anyone presses the microphone, with the way to fix it, and again when somebody does.", events: ["voice-insecure", "voice-tunnel"], surfaces: POPUP_ONLY, prepare: (box) => { withPast(box); demoBrowser.microphone = "absent"; }, steps: [{ label: "A quiet line over the composer", run: async (s) => { await s.composer(); await s.sleep(1200); await s.shot("line"); } }, { label: "The owner presses the microphone anyway", run: async (s) => { await s.press('[data-testid="voice-record"]'); await s.real(700); await s.sleep(400); } }] },
      {
        id: "speaking", title: "A spoken reply", note: "The wait has words and seconds, then a player with the clip's own waveform.", events: ["speaking", "spoken-reply", "spoken-cloud"], harness: "openclaw", surfaces: POPUP_ONLY, prepare: (box) => { box.voice = { ...box.voice, autoReply: true, autoPlayAll: true }; box.spoken = { engine: "cloud", delay: 3200 }; },
        steps: [{ label: "The answer is spoken", run: async (s) => { await s.answer(await s.ask("What is on today?"), say("Two things. The plumber comes between ten and twelve, and the workshop rooms need your answer by six.")); await s.real(1700); await s.shot("speaking"); await s.real(2600); await s.sleep(400); } }],
      },
      { id: "autoplay-refused", title: "The browser would not play it", note: "Said under the player, so silence does not look like a fault.", events: ["autoplay-refused"], harness: "openclaw", surfaces: POPUP_ONLY, prepare: (box) => { demoBrowser.autoplay = false; box.voice = { ...box.voice, autoReply: true, autoPlayAll: true }; box.spoken = { engine: "box", delay: 500 }; }, steps: [{ label: "The clip needs a press", run: async (s) => { await s.answer(await s.ask("What is on today?"), say("The plumber comes between ten and twelve.")); await s.real(1500); await s.sleep(300); } }] },
      { id: "speech-failed", title: "The voice did not answer", note: "The wait ends in a sentence instead of in silence.", events: ["speech-failed"], harness: "openclaw", surfaces: POPUP_ONLY, prepare: (box) => { box.voice = { ...box.voice, autoReply: true, autoPlayAll: true }; box.spoken = { engine: "box", delay: 700, refuse: "local_timeout" }; }, steps: [{ label: "No sound comes", run: async (s) => { await s.answer(await s.ask("What is on today?"), say("The plumber comes between ten and twelve.")); await s.real(1500); await s.sleep(300); } }] },
    ],
  },
  {
    group: "Models, limits and errors",
    scenes: [
      { id: "model-switch", title: "Changing the model", note: "The chat reconnects on the new one and keeps the conversation.", events: ["model-switch", "notice-success"], harness: "openclaw", surfaces: POPUP_ONLY, prepare: withPast, steps: [{ label: "The owner picks another provider", run: async (s) => { await s.composer(); await pickProvider(s, "Anthropic"); await s.sleep(500); await s.shot("switching"); await s.real(2600); await s.sleep(400); } }] },
      { id: "model-refused", title: "A model the box could not switch to", note: "Which one, and why. The chat stays on the model it had.", events: ["model-refused"], harness: "openclaw", surfaces: POPUP_ONLY, prepare: (box) => { withPast(box); box.refuse.model = "Its sign-in on this box has stopped working. Sign in again under Settings, Providers."; }, steps: [{ label: "The owner picks another provider", run: async (s) => { await s.composer(); await pickProvider(s, "Anthropic"); await s.real(1500); } }] },
      {
        id: "effort", title: "How hard it thinks", note: "A quiet line when it changes, and the same quiet line when the model has no such setting.", events: ["effort", "effort-unavailable"], harness: "openclaw", surfaces: ["popup"], prepare: withPast,
        steps: [
          { label: "The owner picks High", run: async (s) => { await s.composer(); await s.sleep(600); await pickEffort(s, 3); await s.real(700); await s.shot("changed"); } },
          { label: "A level this model does not have", run: async (s) => { s.box.refuse.effort = 'thinkingLevel "low" is not supported for this model (use off)'; await pickEffort(s, 1); await s.real(1100); } },
        ],
      },
      { id: "model-kept", title: "A chat that keeps its model", note: "The new model is for the next chat, and the line over the composer says so.", events: ["model-kept"], harness: "hermes", surfaces: POPUP_ONLY, steps: [{ label: "A pick in the middle of a chat", run: async (s) => { await s.answer(await s.ask("Which lamp uses the least?"), say("The hallway lamp, at 4 watts. It could stay on all year for about 10.", { model: "deepseek-v4-flash", provider: "clawai" })); await s.sleep(300); await pickProvider(s, "Anthropic"); await s.sleep(900); } }] },
      { id: "fallback", title: "Another model answered", note: "One line under the reply: which one, and why not the one that was picked.", events: ["fallback"], harness: "openclaw", steps: failing("Plan the garden for spring.", async (s, turn) => { turn.lifecycle({ phase: "fallback", selectedProvider: "anthropic", selectedModel: "claude-opus-5-5", activeProvider: "deepseek", activeModel: "deepseek-v4-flash", reasonSummary: "rate_limit", attempts: [{ provider: "anthropic", model: "claude-opus-5-5", error: "429" }] }); await s.answer(turn, say("Start with the beds that get sun before noon: peas and spinach in March, then beans where the spinach was.", { think: 200 })); }) },
      { id: "no-quota", title: "No quota on this account", note: "A fact about the account, said calmly, with the two ways on.", events: ["model-unavailable", "notice-info", "notice-actions"], harness: "openclaw", prepare: (box) => { box.fallback = { handled: true, accountExhausted: true, provider: "xai", model: "grok-4.6", alternative: { model: "deepseek/deepseek-v4-flash", label: "ClawBox AI", provider: "clawai" } }; }, steps: failing("Plan the garden for spring.", async (s, turn) => { turn.lifecycle({ phase: "finishing", error: "429 rate limit 0", errorObservation: { provider: "xai", model: "xai/grok-4.6", failoverReason: "rate_limit" } }); await s.real(900); turn.stop(); await s.sleep(600); }) },
      { id: "model-moved", title: "A model this account cannot use", note: "The box moves the chat to the next one that works, sends the question again and says so.", events: ["model-moved"], harness: "openclaw", prepare: (box) => { box.fallback = { handled: true, kind: "zero_quota", provider: "xai", model: "grok-4.6", modelLabel: "Grok 4.6", fallbackModel: "grok-4.7", fallbackLabel: "Grok 4.7", switched: true, resent: true }; }, steps: failing("Plan the garden for spring.", async (s, turn) => { turn.lifecycle({ phase: "finishing", error: "429 rate limit 0", errorObservation: { provider: "xai", model: "xai/grok-4.6", failoverReason: "rate_limit" } }); await s.real(900); turn.stop(); await s.real(600); s.box.arrive({ role: "assistant", text: "Start with the beds that get sun before noon: peas and spinach in March, then beans where the spinach was." }); await s.real(900); }) },
      { id: "account-swap", title: "The next Claude account takes over", note: "The first account is at its limit. The box moves to the next one and sends the question again.", events: ["account-swap"], harness: "openclaw", prepare: (box) => { box.swap = { handled: true, kind: "limit", activeLabel: "Studio", retry: "sent" }; }, steps: failing("Plan the garden for spring.", async (s, turn) => { turn.fail({ message: "429 rate_limit_error: This request would exceed your account's rate limit.", detail: { provider: "anthropic", model: "claude-opus-5-5", failoverReason: "rate_limit" } }); await s.real(1300); s.box.arrive({ role: "assistant", text: "Start with the beds that get sun before noon: peas and spinach in March, then beans where the spinach was." }); await s.real(900); }) },
      { id: "allowance", title: "Weekly allowance used up", note: "When it comes back, and where to see the usage.", events: ["usage-limit"], steps: failing("Summarise the meeting notes.", (_s, turn) => turn.fail({ message: `429 {"error":{"code":"weekly_limit_exceeded","message":"Weekly token allowance used up.","resetAt":"${new Date(Date.now() + 2 * 86_400_000).toISOString()}"}}` })) },
      { id: "chat-limit", title: "This user's own chat limit", note: "Set by the owner for people who share the box.", events: ["user-limit"], steps: failing("One more question.", (_s, turn) => turn.fail({ message: "You have reached your chat limit on this ClawBox: 20 messages an hour. Try again in 12 minutes." })) },
      { id: "provider-trouble", title: "The provider has trouble", note: "Whose fault it is, and that waiting helps.", events: ["error", "retry"], harness: "openclaw", steps: failing("Translate this for me.", (_s, turn) => turn.fail({ message: "The agent run failed before producing a reply.", detail: { provider: "anthropic", model: "claude-sonnet-5-5", failoverReason: "overloaded" } })) },
      { id: "sign-in", title: "Signed out of ClawBox AI", note: "The sentence, and the button that fixes it.", events: ["sign-in-failure"], steps: failing("Translate this for me.", (_s, turn) => turn.fail({ message: "No API key found for provider \"deepseek\". You can use /login to authenticate.", detail: { provider: "deepseek", model: "deepseek-v4-flash", failoverReason: "auth" } })) },
      { id: "trial", title: "A trial box still setting up", note: "The first message is held until ClawBox AI is ready, and the line says what it waits for.", events: ["trial-preparing"], prepare: (box) => { box.trial = true; box.trialClawai = "starting"; }, steps: [{ label: "It waits, then goes", run: async (s) => { const turn = s.next(); await s.type("What can you do on this box?"); await s.send(); await s.real(1500); await s.shot("preparing"); s.box.trialClawai = "ready"; await s.answer(await turn, say("Quite a lot: your mail and files, small apps built to order, reminders, and anything you would type into a terminal.")); } }] },
      { id: "local-model", title: "On the box's own model", note: "What to expect of it, once, and the note that stays while it answers.", events: ["local-banner", "local-lean", "local-loading"], surfaces: POPUP_ONLY, prepare: (box) => { onLocal(box); box.llamaReady = false; }, steps: [{ label: "The first answer loads the model", run: async (s) => { const turn = await s.ask("What is 18 percent of 240?"); await s.real(900); await s.sleep(400); await s.shot("loading"); s.box.llamaReady = true; await s.answer(turn, say("43.2", { think: 900 })); await s.sleep(300); } }] },
      {
        id: "local-long", title: "Too long for the local model", note: "The message waits on the card, so nothing is lost while the owner chooses.", events: ["local-long-chat", "compaction"], harness: "openclaw", surfaces: POPUP_ONLY, prepare: (box) => { withPast(box); onLocal(box); box.sessionTokens = 98_000; box.compact = { delay: 3200, ok: true }; },
        steps: [
          { label: "A question into a long conversation", run: async (s) => { await s.composer(); await s.sleep(1400); await s.type("What did we decide about the shelf?"); await s.send(); await s.sleep(1100); await s.shot("offer"); } },
          { label: "The owner shortens it first", run: async (s) => { const turn = s.next(); await s.press('[data-testid="chat-local-ai-long-chat-shorten"]'); await s.sleep(900); await s.shot("shortening"); const t = await Promise.race([turn, new Promise<null>((go) => setTimeout(() => go(null), 5000))]); if (t) await s.answer(t, say("One more shelf, 118 cm wide, 34 cm above the first.")); await s.sleep(300); } },
        ],
      },
    ],
  },
  {
    group: "Connection",
    scenes: [
      { id: "connecting", title: "Connecting", note: "The first seconds after a start. The composer says it is waiting.", events: ["connecting"], harness: "openclaw", prepare: (box) => { box.door = "starting"; }, steps: [{ label: "The box is still starting", run: async (s) => { await s.sleep(2200); await s.shot("connecting"); s.box.door = "open"; await s.composer(); await s.sleep(500); } }] },
      { id: "starting-up", title: "Sent while the assistant starts", note: "The message is kept and goes out by itself.", events: ["gateway-starting"], harness: "openclaw", prepare: (box) => { box.sendRefusals = 2; }, steps: [{ label: "It waits, then goes", run: async (s) => { const turn = s.next(); await s.type("Good morning. Anything I should know?"); await s.send(); await s.sleep(1300); await s.shot("starting"); await s.answer(await turn, say("Good morning. The backup is fine, and the plumber comes between ten and twelve.")); } }] },
      { id: "reading", title: "Opening a conversation", note: "Nothing for the first moment, then the mark. “Say something” is said only once the box has answered that there is nothing.", events: ["transcript-loading"], harness: "openclaw", prepare: (box) => { withPast(box); box.historyDelay = 1900; }, steps: [{ label: "The box reads it back", run: async (s) => { await s.find('[data-testid="chat-transcript-loading"], [data-testid="chatapp-transcript-loading"]', 12_000); await s.real(700); await s.shot("reading"); await s.composer(); await s.real(1600); } }] },
      { id: "dropped", title: "The line drops for a moment", note: "Nothing moves. What is sent meanwhile stays in the conversation and goes out once, when the line is back.", events: ["dropped", "held-message"], harness: "openclaw", prepare: withPast, steps: [
        { label: "The owner writes", run: async (s) => { await s.composer(); await s.real(5_200); await s.type("And how much for the basil?"); await s.sleep(300); } },
        { label: "The line drops, the message is held", run: async (s) => { s.box.openDelay = document.querySelector('[data-testid="chatapp"]') ? 1_600 : 480; const turn = s.next(); s.box.drop(1006, ""); await s.real(80); await s.send(); await s.real(260); await s.shot("held"); s.held = await turn; } },
        { label: "Back, and it goes out", run: async (s) => { s.box.openDelay = 120; await s.answer(heldTurn(s), say("A small glass, about 150 ml, until water shows in the saucer.")); await s.sleep(500); } },
      ] },
      { id: "missed-end", title: "Answered while the line was down", note: "The end of the turn was never heard here. The chat reads the conversation again and stops waiting.", events: ["missed-end"], harness: "openclaw", prepare: withPast, steps: [
        { label: "The line drops mid-answer", run: async (s) => { await s.composer(); await s.real(5_000); const turn = await s.ask("Write me a short story about a harbour."); await s.sleep(400); await s.stream(turn, T.story, { until: 170 }); s.box.openDelay = 700; s.box.drop(1006, ""); await s.real(150); await s.shot("cut"); turn.finish(say(T.story)); } },
        { label: "Back, with the whole answer", run: async (s) => { await s.real(2_200); s.box.openDelay = 120; } },
      ] },
      { id: "reconnecting", title: "The assistant restarts", note: "What is happening and how long it takes. The conversation is there again after.", events: ["reconnecting", "restart"], harness: "openclaw", prepare: withPast, steps: [{ label: "The connection drops", run: async (s) => { await s.composer(); await s.sleep(700); s.box.door = "starting"; s.box.drop(); await s.real(1800); await s.shot("restarting"); s.box.door = "open"; await s.real(4200); await s.composer(); await s.real(900); } }] },
      { id: "unreachable", title: "No connection", note: "The reason, and one button.", events: ["connection-failed"], harness: "openclaw", prepare: (box) => { box.door = "refused"; }, steps: [{ label: "The box refuses", run: async (s) => { await s.find(".chat-state-icon", 12_000); await s.sleep(700); } }] },
      { id: "undelivered", title: "A message that could not go out", note: "Held while the line was down, then the box closed the door: the chat says it was not delivered.", events: ["undelivered"], harness: "openclaw", prepare: withPast, steps: [{ label: "The line drops and stays down", run: async (s) => { await s.composer(); await s.real(5_200); await s.type("And how much for the basil?"); s.box.door = "refused"; s.box.drop(1006, ""); await s.real(80); await s.send(); await s.real(2_400); } }] },
      { id: "signed-out", title: "The session ended", note: "Said before the page leaves for the sign-in screen. On the demo it stays.", events: ["session-expired"], harness: "openclaw", prepare: (box) => { box.remember([], box.mainKey); }, steps: [{ label: "The box signs this browser out", run: async (s) => { await s.composer(); await s.sleep(600); window.dispatchEvent(new Event("clawbox:session-expired")); await s.sleep(800); } }] },
      { id: "restoring", title: "Bringing the conversation back", note: "Waiting, then the choice when it cannot be done, then the conversation.", events: ["restore", "restore-failed"], harness: "openclaw", prepare: (box) => { withPast(box); box.historyRefusals = 2; }, steps: [
        { label: "The box is busy", run: async (s) => { await s.find('[data-testid="chat-restore-status"], [data-testid="chatapp-restore-status"]', 12_000); await s.real(300); await s.shot("restoring"); await s.find('[data-testid="chat-restore-failed"], [data-testid="chatapp-restore-failed"]', 45_000); await s.sleep(500); await s.shot("failed"); } },
        { label: "The owner tries again", run: async (s) => { (await s.find(':is([data-testid="chat-restore-failed"], [data-testid="chatapp-restore-failed"]) .chat-button')).click(); await s.sleep(1500); } },
      ] },
    ],
  },
  {
    group: "Chats and devices",
    scenes: [
      {
        id: "tabs", title: "Several chats", note: "A dot for the one still answering, another for a reply nobody has read.", events: ["tab-new", "tab-busy", "tab-unread", "tab-close"], surfaces: ["popup", "phone"], prepare: withPast,
        steps: [
          { label: "A second chat, left at work", run: async (s) => { await s.composer(); await newChat(s); await s.sleep(700); const turn = await s.ask("Plan three days at the lake."); turn.status("Looking at the map…"); await s.sleep(700); await openChat(s, 0); await s.sleep(900); if (phone()) await openMenu(s); await s.shot("busy"); if (phone()) await s.press('[data-testid="chat-phone-menu-close"]'); s.held = turn; } },
          { label: "Its answer lands unread", run: async (s) => { const turn = heldTurn(s); turn.finish(say("Day one is the north shore: ferry at 09:40, lunch at the mill, back on foot.")); await s.sleep(800); if (phone()) await openMenu(s); await s.shot("unread"); if (phone()) await s.press('[data-testid="chat-phone-menu-close"]'); } },
          { label: "The owner reads it", run: async (s) => { await openChat(s, 1); await s.sleep(1300); } },
          { label: "And closes it", run: async (s) => { if (phone()) await openMenu(s); await s.press(phone() ? '[data-testid="chat-phone-menu-close-chat"]' : '[data-testid="chat-tab-close"]'); await s.sleep(900); } },
        ],
      },
      { id: "other-device", title: "From another device", note: "A line typed on the phone appears here on its own.", events: ["other-device"], prepare: withPast, steps: [{ label: "The phone sends a message", run: async (s) => { await s.composer(); await s.sleep(700); s.box.arrive({ role: "user", text: "Is the basil dry again?" }); await s.sleep(s.harness === "hermes" ? 5600 : 1200); s.box.arrive({ role: "assistant", text: "Yes, since this morning. A glass of water is enough." }); await s.sleep(s.harness === "hermes" ? 5600 : 1500); } }] },
      { id: "hand-off", title: "A draft from another app", note: "The words arrive in the composer, unsent, with the caret at their end.", events: ["hand-off"], surfaces: POPUP_ONLY, prepare: withPast, steps: [{ label: "“Message in chat” on a run's page", run: async (s) => { await s.composer(); await s.sleep(500); openChatWithDraft("Tell the plant diary run: use bigger buttons, "); await s.sleep(1100); } }] },
      { id: "phone-sheets", title: "Phone: model and more", note: "The model sheet and the “+” sheet. Every target is at least 44 pixels.", events: ["phone-model-sheet", "phone-plus-sheet"], surfaces: ["phone"], prepare: withPast, steps: [
        { label: "The model sheet", run: async (s) => { await s.composer(); await s.sleep(700); await s.press('[data-testid="chat-model-pill"]'); await s.sleep(900); await s.shot("model"); await s.press('[data-testid="chat-model-sheet-close"]'); } },
        { label: "The “+” sheet", run: async (s) => { await s.press('[data-testid="composer-options-toggle"]'); await s.sleep(900); await s.shot("plus"); await s.press('[data-testid="chat-plus-sheet-close"]'); } },
        { label: "The menu", run: async (s) => { await openMenu(s); await s.sleep(700); } },
      ] },
      { id: "pickers", title: "Desktop: model and effort", note: "The pickers under the text, with what each choice means.", events: ["pickers"], surfaces: ["popup"], prepare: (box) => { withPast(box); box.model = { ...box.model, activeOptionId: "anthropic", activeModel: "anthropic/claude-sonnet-5-5", activeLabel: "Anthropic Claude" }; box.hermesModels = { ...box.hermesModels, provider: "anthropic", current: "claude-sonnet-5-5" }; }, steps: [{ label: "The model list", run: async (s) => { await s.composer(); await s.sleep(700); await s.press(".chat-header-pills .header-dropdown-trigger", 1); await s.sleep(900); } }] },
    ],
  },
  {
    group: "Suggestions",
    scenes: [
      ...([["suggest-marketing", "Planning a launch post", LAUNCH, undefined], ["suggest-marketing-bg", "The same, in Bulgarian", LAUNCH_BG, "bg"]] as const).map(([id, title, book, locale]): DemoScene => ({
        id, title, book, locale, note: "Under each finished answer, what the owner may well say next. The bubbles change with the conversation; a press says it at once.", events: ["reply-suggestions", "reply-chosen"],
        steps: [
          { label: "The owner plans a launch", run: async (s) => { await opens(s, book); await s.shot("first"); await s.sleep(READING); } },
          { label: "One press: the Friday post", run: async (s) => { await presses(s, book, 0); await s.shot("second"); await s.sleep(READING); } },
          { label: "One press: the newsletter. The next one is yours", run: async (s) => { await presses(s, book, 1); } },
        ],
      })),
      ...([["suggest-build", "Building a small app", TOOLS_APP, undefined], ["suggest-build-bg", "The same, in Bulgarian", TOOLS_APP_BG, "bg"]] as const).map(([id, title, book, locale]): DemoScene => ({
        id, title, book, locale, note: "The bubbles help to finish the plan first, then to start the build, then with what comes after it.", events: ["reply-suggestions", "reply-chosen"],
        steps: [
          { label: "The owner describes an app", run: async (s) => { await opens(s, book); await s.shot("first"); await s.sleep(READING); } },
          { label: "One press adds to the plan", run: async (s) => { await presses(s, book, 1); await s.shot("second"); await s.sleep(READING); } },
          { label: "One press starts the build. The next one is yours", run: async (s) => { await presses(s, book, 0); } },
        ],
      })),
      {
        id: "suggest-question", title: "The answer asks something", book: TABLE, note: "When the assistant ends with a question, the bubbles are its ready answers.", events: ["reply-answers"],
        steps: [
          { label: "Which table?", run: async (s) => { await opens(s, TABLE); await s.shot("which"); await s.sleep(READING); } },
          { label: "The owner takes 20:00. The next answer is yours", run: async (s) => { await presses(s, TABLE, 1); } },
        ],
      },
      {
        id: "suggest-everyday", title: "An ordinary day", book: TODAY, note: "Each bubble picks up one thing the answer mentioned.", events: ["reply-suggestions"],
        steps: [
          { label: "What is on today?", run: async (s) => { await opens(s, TODAY); await s.shot("today"); await s.sleep(READING); } },
          { label: "The owner asks about the present", run: async (s) => { await presses(s, TODAY, 0); } },
        ],
      },
      {
        id: "suggest-edit", title: "Changing one before it goes", book: NOTE, note: "The pencil puts the whole message in the composer. The other bubbles step aside while there is text in it.", events: ["reply-edit"],
        steps: [
          { label: "A note for the neighbours", run: async (s) => { await opens(s, NOTE); await s.sleep(READING); } },
          { label: "The pencil on “Say when it ends”", run: async (s) => { await s.press('[data-testid="chat-reply-edit"]', 0); await s.sleep(900); await s.shot("in-composer"); } },
          { label: "The owner changes the hour and sends", run: async (s) => { const turn = await s.ask("Say that it ends by 13:00, we only have two shelves."); await turnPage(s, turn, NOTE, { ...NOTE.ends, reply: "> Dear neighbours,\n>\n> on Thursday we are putting up two shelves and there will be some drilling between 10:00 and 13:00. After that it is quiet again.\n>\n> Thank you for your patience." }); } },
        ],
      },
      {
        id: "suggest-long", title: "Long ones, then a single one", book: PRINTER, note: "A long bubble wraps and stays readable. One good reply is enough: the place is never filled up.", events: ["reply-suggestions"], surfaces: ["phone"],
        steps: [
          { label: "Three long replies", run: async (s) => { await opens(s, PRINTER); await s.shot("long"); await s.sleep(READING); } },
          { label: "The owner picks the first; one reply is left", run: async (s) => { await presses(s, PRINTER, 0); } },
        ],
      },
      {
        id: "suggest-none", title: "Nothing to suggest", book: THANKS, note: "After a thank-you there is nothing useful to offer, so nothing is.", events: ["reply-none"],
        steps: [
          { label: "An answer with two replies", run: async (s) => { await opens(s, THANKS); await s.shot("two"); await s.sleep(READING); } },
          { label: "The owner says thank you", run: async (s) => { await opens(s, THANKS, "thanks"); } },
        ],
      },
      {
        id: "suggest-approval", title: "They step aside for an approval", book: BACKUP, note: "While something waits for a yes or a no, nothing else is offered. The bubbles come back once it is answered.", events: ["reply-aside"], harness: "openclaw", surfaces: POPUP_ONLY,
        steps: [
          { label: "An answer with three replies", run: async (s) => { await opens(s, BACKUP); await s.shot("before"); await s.sleep(READING); } },
          { label: "Meanwhile the nightly clean-up asks for permission", run: async (s) => { s.box.raiseApproval({ kind: "exec", commandText: "journalctl --vacuum-time=14d", host: "this box" }); await s.sleep(1500); await s.shot("aside"); } },
          { label: "The owner allows it, and the bubbles are back", run: async (s) => { await s.press('[data-testid="chat-approval-decision"][data-decision="allow-once"]'); await s.real(900); } },
        ],
      },
      {
        id: "suggest-draft", title: "They wait for an e-mail draft", book: VENUE, note: "The draft is the decision here. What comes after it is offered once the mail has gone.", events: ["reply-aside"],
        prepare: (box) => { box.drafts.set("Rooms1", { state: "open", draft: { id: "Rooms1", from: "owner@studio.example", to: ["mara@northlight.example"], cc: [], bcc: [], subject: "Holding both rooms until Friday", body: "Hi Mara,\n\ncould you hold both the river room and the loft until Friday at 18:00? We will know the number of guests by then.\n\nKind regards", bodyTruncated: false, attachments: [] } }); },
        steps: [
          { label: "The draft waits, nothing else is offered", run: async (s) => { await opens(s, VENUE); await s.find('[data-testid="chat-email-draft-send"]'); await s.sleep(1200); await s.shot("draft"); } },
          { label: "The owner sends it", run: async (s) => { await s.press('[data-testid="chat-email-draft-send"]'); await s.real(1300); } },
        ],
      },
    ],
  },
];

export const ALL_SCENES: DemoScene[] = SCENES.flatMap((group) => group.scenes);

export function sceneById(id: string | null | undefined): DemoScene {
  return ALL_SCENES.find((scene) => scene.id === id) ?? ALL_SCENES[0];
}

export function sceneFits(scene: DemoScene, view: { harness: string; surface: string }): boolean {
  return (!scene.harness || scene.harness === view.harness) && (!scene.surfaces || (scene.surfaces as string[]).includes(view.surface));
}

// ── Moves a scene shares ────────────────────────────────────────────────────

const phone = () => !!document.querySelector("[data-chat-portrait]");
const openMenu = (s: Director) => s.press('[data-testid="chat-phone-menu-button"]');
async function newChat(s: Director): Promise<void> {
  if (!phone()) return s.press('[data-testid="chat-new-tab"]');
  await openMenu(s);
  await s.press('[data-testid="chat-phone-menu-new"]');
}
async function openChat(s: Director, index: number): Promise<void> {
  if (!phone()) return s.press('[data-testid="chat-tab"]', index);
  await openMenu(s);
  await s.press('[data-testid="chat-phone-menu-select"]', index);
}
async function pickProvider(s: Director, name: string): Promise<void> {
  if (phone()) {
    await s.press('[data-testid="chat-model-pill"]');
    await s.sleep(500);
    return s.pressText('[data-testid="chat-model-sheet-provider"]', name);
  }
  await s.press(".chat-header-pills .header-dropdown-trigger", 0);
  await s.sleep(500);
  await s.pressText(".header-dropdown-popover", name);
}

/** By place, not by name: off, low, medium, high read differently in every language. */
async function pickEffort(s: Director, index: number): Promise<void> {
  await s.press(".chat-header-pills .header-dropdown-trigger", 1);
  await s.sleep(500);
  await s.press(".header-dropdown-popover .header-dropdown-option", index);
}

function onLocal(box: DemoBox): void {
  box.model = { ...box.model, activeOptionId: "local", activeModel: "llamacpp/gemma-4-e2b", activeSource: "local", activeLabel: "Gemma 4 (on this box)" };
  box.hermesModels = { ...box.hermesModels, provider: "clawlocal", current: "gemma-4-e2b" };
}

const files = async (names: [string, string][]) => Promise.all(names.map(async ([name, type]) => new File([type === "image/png" ? await demoPicturePng() : "demo"], name, { type })));

/** The file picker's answer. */
async function pick(s: Director, names: [string, string][]): Promise<void> {
  const input = (await s.find('input[type="file"]')) as HTMLInputElement;
  const list = new DataTransfer();
  for (const file of await files(names)) list.items.add(file);
  input.files = list.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function drag(kind: "dragenter" | "dragover" | "drop", names: string[]): Promise<void> {
  const list = new DataTransfer();
  for (const file of await files(names.map((name) => [name, "image/png"]))) list.items.add(file);
  document.querySelector(".chat-transcript")?.dispatchEvent(new DragEvent(kind, { bubbles: true, cancelable: true, dataTransfer: list }));
}

// ── The free chat ───────────────────────────────────────────────────────────

const IMPROVISED: { when: RegExp; reply: string; tools?: [string, string?][] }[] = [
  { when: /table|compare|week/i, reply: T.table, tools: [["mcp__clawbox__prime_radiant_search"]] },
  { when: /command|disk|terminal|log/i, reply: T.commands, tools: [["exec", "df -h"]] },
  { when: /story|write/i, reply: T.story },
  { when: /plant|water|basil/i, reply: T.plants },
  { when: /backup|photo|drive/i, reply: T.markdown, tools: [["mcp__clawbox__backup_status"]] },
];

/** Whatever is typed once a scene is over gets one of these, streamed as a real one is. */
export async function improvise(stage: Director, turn: DemoTurn): Promise<void> {
  const page = pageFor(stage.scene.book, turn.text);
  if (stage.scene.book && page) return turnPage(stage, turn, stage.scene.book, page);
  const found = IMPROVISED.find((entry) => entry.when.test(turn.text));
  const text = found?.reply ?? "This is the demo, so I am answering from a script: no model, account or network is behind me.\n\nAsk for a **table**, a **story**, the **plants**, the **backup** or a **command**, and you will see how each one looks. Everything else gets this answer.";
  turn.status("Thinking…");
  await stage.sleep(500);
  for (const [name, detail] of found?.tools ?? []) await stage.tool(turn, name, detail, 900);
  await stage.answer(turn, { text, think: 300, ...(stage.scene.book ? { suggest: FREE_REPLIES.filter((reply) => reply.send !== turn.text.trim()) } : {}), ...(found?.tools ? { toolCalls: found.tools.map(([name, detail]) => ({ name, ...(detail ? { detail } : {}), status: "ok" as const })) } : {}) });
}
