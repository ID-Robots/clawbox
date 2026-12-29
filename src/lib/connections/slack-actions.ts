/** What the assistant may do with the owner's Slack (TASK-4098): search, list channels, read one or a thread, and post. */
import { slackConnectOAuth } from "@/lib/oauth-config";
import { countOf, optionalTextOf, textOf, type Action } from "./assistant";
import { slackCall } from "./slack";
import { ConnectionError, isRecord, nonEmpty } from "./store";

type Item = Record<string, unknown>;
const items = (value: unknown): Item[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const ask = (method: string, values: Record<string, string>) => slackCall(slackConnectOAuth(), method, values);

/** All that Slack gives an app outside its Marketplace in one answer of conversations.history and conversations.replies, once a minute. */
const MESSAGES = 15;

/** A channel, public or private. Never a direct message: nothing asked for reads one, and nothing here should write one. */
function channelOf(value: unknown): string {
  const id = textOf(value, 30);
  if (!/^[CG][A-Z0-9]{2,}$/.test(id)) throw new ConnectionError("bad_request", "channel");
  return id;
}
/** The id does not tell a group's direct messages from a channel, so Slack is asked, and what it does not call a channel is none. */
async function onlyChannel(id: string): Promise<void> {
  const { channel } = await ask("conversations.info", { channel: id });
  if (!isRecord(channel) || channel.is_im !== false || channel.is_mpim !== false) throw new ConnectionError("bad_request", "channel");
}
function threadOf(value: unknown): Record<string, string> {
  const ts = optionalTextOf(value, 30);
  if (ts && !/^\d{1,12}\.\d{1,8}$/.test(ts)) throw new ConnectionError("bad_request", "thread");
  return ts ? { thread_ts: ts } : {};
}

/** A message's `ts` is its time and its name in one. */
const timeOf = (ts: unknown) => {
  const time = new Date(Number(ts) * 1000);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
};
function nextPage(body: Item): { next_page?: string } {
  const next = isRecord(body.response_metadata) ? nonEmpty(body.response_metadata.next_cursor) : null;
  return next ? { next_page: next } : {};
}

const MENTION = /<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g;
/** Slack's own writing turned into plain text: people by name, and the three characters it escapes. */
const plain = (text: unknown, names: Map<string, string>) => String(text ?? "")
  .replace(MENTION, (_all, id: string, label?: string) => `@${names.get(id) ?? (label || id)}`)
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Messages name people by id alone. Asked for each time and kept nowhere; one that cannot be had stays an id. */
async function namesIn(messages: Item[]): Promise<Map<string, string>> {
  const ids = new Set(messages.flatMap((m) => [nonEmpty(m.user), ...[...String(m.text ?? "").matchAll(MENTION)].map((one) => one[1])]).filter((id) => id !== null));
  const names = new Map<string, string>();
  await Promise.all([...ids].slice(0, 30).map(async (id) => {
    const { user } = await ask("users.info", { user: id }).catch(() => ({ user: null }));
    const profile = isRecord(user) && isRecord(user.profile) ? user.profile : {};
    const name = nonEmpty(profile.display_name) ?? nonEmpty(profile.real_name) ?? (isRecord(user) ? nonEmpty(user.name) : null);
    if (name) names.set(id, name);
  }));
  return names;
}

export const SLACK_ACTIONS: Record<string, Action> = {
  search: {
    async run(input) {
      const page = optionalTextOf(input.page, 5) ?? "1";
      if (!/^\d+$/.test(page)) throw new ConnectionError("bad_request", "page");
      // Slack's older search: the one `search:read` opens. docs/agents/connections.md says what replaces both once Slack lists the app.
      const body = await ask("search.messages", { query: textOf(input.query, 300), count: String(countOf(input.limit, 20, 10)), page, sort: "timestamp" });
      const found = isRecord(body.messages) ? body.messages : {};
      const { page: at, page_count: of } = isRecord(found.pagination) ? found.pagination : {};
      const matches = items(found.matches);
      return {
        ...(typeof at === "number" && typeof of === "number" && at < of ? { next_page: String(at + 1) } : {}),
        messages: matches.map((m) => {
          const [channel, link] = [isRecord(m.channel) ? m.channel : {}, nonEmpty(m.permalink)];
          const thread = link && URL.canParse(link) ? new URL(link).searchParams.get("thread_ts") : null;
          return { channel: channel.id, channel_name: channel.name, thread: thread ?? m.ts, time: timeOf(m.ts), link, from: m.username ?? m.user, text: plain(m.text, new Map()) };
        }),
      };
    },
  },
  channels: {
    async run(input) {
      const page = optionalTextOf(input.page, 500);
      const body = await ask("users.conversations", {
        types: "public_channel,private_channel", exclude_archived: "true", limit: String(countOf(input.limit, 200, 100)), ...(page ? { cursor: page } : {}),
      });
      return {
        ...nextPage(body),
        channels: items(body.channels).map((c) => ({ channel: c.id, private: c.is_private === true, name: c.name, about: isRecord(c.purpose) ? nonEmpty(c.purpose.value) : null })),
      };
    },
  },
  read: {
    async run(input) {
      const { thread_ts: thread } = threadOf(input.thread);
      const page = optionalTextOf(input.page, 500);
      const values = { channel: channelOf(input.channel), limit: String(MESSAGES), ...(page ? { cursor: page } : {}) };
      const body = await (thread ? ask("conversations.replies", { ...values, ts: thread }) : ask("conversations.history", values));
      const messages = items(body.messages);
      const names = await namesIn(messages);
      return {
        ...nextPage(body),
        messages: messages.map((m) => ({
          thread: m.thread_ts ?? m.ts, ...(typeof m.reply_count === "number" ? { replies: m.reply_count } : {}), time: timeOf(m.ts),
          from: names.get(String(m.user)) ?? nonEmpty(m.username) ?? m.user, text: plain(m.text, names),
          ...(Array.isArray(m.files) ? { files: items(m.files).map((f) => f.name) } : {}),
        })),
      };
    },
  },
  post: {
    write: true,
    async run(input) {
      // Escaped as Slack asks: what the assistant writes is text, and calls nobody (`<!channel>`, `<@U…>`).
      const text = textOf(input.text, 4_000).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const [channel, thread] = [channelOf(input.channel), threadOf(input.thread)];
      await onlyChannel(channel);
      const body = await ask("chat.postMessage", { channel, text, ...thread });
      return { posted: true, channel: body.channel, thread: thread.thread_ts ?? body.ts };
    },
  },
};
