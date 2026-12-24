import { HARNESS_TEST_PROJECT } from "@/lib/coding-agent-harness-test";
import { codingDesk, type ChatOrder } from "./coding-box";
import { sayIn } from "./coding-records";

/**
 * What the pretend assistant does with the messages the Coding Agent writes for
 * the owner (its New task card, "tell this task", the project notes): the task
 * really starts on the pretend box, and the app and the chat both show it.
 */

/** The brief as the card put it: one sentence after a colon, or a text of its own. */
const briefOf = (text: string, head: RegExp): string => {
  const rest = text.slice(head.exec(text)?.[0].length ?? 0);
  const long = /^\. The brief:\n\n([\s\S]+?)\n\n(?:[A-Z]|$)/.exec(rest);
  return (long ? long[1] : rest.replace(/^:\s*/, "").split("\n")[0].replace(/\.$/, "")).trim();
};
const NEW_APP = /^Create a new ClawBox app called "([^"]+)"/, GO_ON = /^Continue the existing ClawBox project "([^"]+)" in (\S+?)(?=[:.]\s)/, TEAM = /^Run a coding TEAM on the existing ClawBox project "([^"]+)" in (\S+?)(?=[:.]\s)/;
const slug = (name: string) => name.toLowerCase().normalize("NFKD").replace(/[^\p{L}\d]+/gu, "-").replace(/^-|-$/g, "") || "new-app";
const last = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The task a message asks for, or null when it asks for none. */
export function orderOf(text: string): ChatOrder | null {
  const made = NEW_APP.exec(text);
  if (made) return { kind: /coding_team_run/.test(text) ? "team" : "run", project: made[1], folder: slug(made[1]), task: briefOf(text, NEW_APP), fresh: true };
  const team = TEAM.exec(text);
  if (team) return { kind: "team", project: team[1], folder: last(team[2]), task: briefOf(text, TEAM), fresh: false };
  const on = GO_ON.exec(text);
  if (on) return { kind: "run", project: on[1], folder: last(on[2]), task: briefOf(text, GO_ON), fresh: false };
  if (/^Run the coding agent's harness self-test/.test(text)) return { kind: "run", project: HARNESS_TEST_PROJECT, folder: HARNESS_TEST_PROJECT, task: "Harness self-test: build one small page and look at it", fresh: false };
  return null;
}

/** The answer to such a message, with what it set going; null when the message is not one of them. */
export function codingReply(text: string, locale: string): { reply: string; tools: [string][] } | null {
  const desk = codingDesk(), say = sayIn(locale);
  if (!desk) return null;
  const order = orderOf(text);
  if (order) {
    desk.start(order);
    return order.kind === "team"
      ? { tools: [["mcp__clawbox__coding_team_run"]], reply: say(`A team is on it, in ${order.project}. One member plans, one makes each part, one looks it over. You can watch them in the Coding Agent, and I will say when they are done.`, `Един екип се захвана, в ${order.project}. Един планира, един прави всяка част, един я преглежда. Гледай ги в Кодиращия агент, а аз ще кажа, когато са готови.`) }
      : { tools: [["mcp__clawbox__coding_agent_run"]], reply: say(`Started, in ${order.project}. It takes a minute or two; you can watch it in the Coding Agent or go on talking to me.`, `Започна, в ${order.project}. Отнема минута-две; гледай я в Кодиращия агент или продължавай да си говориш с мен.`) };
  }
  const told = /^(?:Tell coding task|Кажи на задача) (\S+?):\s*([\s\S]+)$/.exec(text.trim());
  if (told) {
    const how = desk.tell(told[1], told[2]);
    return { tools: [["mcp__clawbox__coding_agent_message"]], reply: { told: say("Told. The task reads it at its next step.", "Казано. Задачата го чете на следващата си стъпка."), resumed: say("Told, and the task goes on with it.", "Казано, и задачата продължава с това."), over: say("That task is over, so it cannot read it any more. Press Continue on it, or give me a new task.", "Тази задача е приключила и вече не може да го прочете. Натисни „Продължи“ при нея или ми дай нова задача."), unknown: say("I do not see a task with that name on this box.", "Не виждам задача с такова име на тази кутия.") }[how] };
  }
  const notes = /^I want to change the run notes of my coding project "([^"]+)"\. They are in (\S+?)\/\.clawbox\//.exec(text);
  if (notes) {
    const now = desk.notes(last(notes[2]));
    return { tools: [["read_file"]], reply: now ? say(`The notes for ${notes[1]} say now:\n\n${now}\n\nWhat should I change?`, `Бележките за ${notes[1]} сега казват:\n\n${now}\n\nКакво да променя?`) : say(`There are no notes for ${notes[1]} yet. What should every task there know before it starts?`, `За ${notes[1]} още няма бележки. Какво трябва да знае всяка задача там, преди да започне?`) };
  }
  return null;
}
