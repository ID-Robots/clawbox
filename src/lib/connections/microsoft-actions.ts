/** What the assistant may do with the owner's Microsoft account (TASK-4097): read mail, the calendar and OneDrive, and add an event. */
import fs from "fs/promises";
import os from "os";

import { boundedBody } from "@/lib/bounded-body";
import { microsoftConnectOAuth, type MicrosoftConnectConfig } from "@/lib/oauth-config";
import { extractText, isIngestExtension } from "@/lib/prime-radiant/ingest-sources";
import path from "@/lib/runtime-path";
import { countOf, optionalTextOf, partOf, textOf, type Action, type Input } from "./assistant";
import { graph, graphJson } from "./microsoft";
import { ConnectionError, isRecord, nonEmpty } from "./store";

type Item = Record<string, unknown>;
const items = (body: Item): Item[] => (Array.isArray(body.value) ? body.value.filter(isRecord) : []);

/** The next page is Microsoft's own address for it. Only its query goes out and comes back: where it is asked for never changes. */
function nextPage(body: Item): { next_page?: string } {
  const next = nonEmpty(body["@odata.nextLink"]);
  return next ? { next_page: new URL(next).search.slice(1) } : {};
}
/** A page asked for again by its own query, or the first one by `query`. */
const pageOf = (input: Input, query: Record<string, string>) => optionalTextOf(input.page, 4_000) ?? new URLSearchParams(query).toString();

function person(value: unknown): string {
  const { name, address } = isRecord(value) && isRecord(value.emailAddress) ? value.emailAddress : {};
  return [nonEmpty(name), nonEmpty(address) && `<${address}>`].filter(Boolean).join(" ");
}
const people = (value: unknown) => (Array.isArray(value) ? value.map(person).filter(Boolean).slice(0, 30).join(", ") : "");

/** The box's own time with its distance to UTC, as in 2027-01-05T10:00+02:00. */
function boxTime(date: Date): string {
  const away = -date.getTimezoneOffset();
  const two = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  return `${new Date(date.getTime() + away * 60_000).toISOString().slice(0, 16)}${away < 0 ? "-" : "+"}${two(away / 60)}:${two(away % 60)}`;
}

/** A day, or a day and time; without a distance to UTC it is the box's own time. `end`: a day alone means the whole of it. */
function whenOf(value: unknown, end = false): Date {
  const text = textOf(value, 40);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(text);
  if (!day && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.test(text)) throw new ConnectionError("bad_request");
  const date = new Date(day ? `${text}T00:00:00` : text);
  // A day its month does not have (30 February) is no error to `Date`, which goes on into the next month.
  const named = new Date(`${text.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || Number.isNaN(named.getTime()) || named.toISOString().slice(0, 10) !== text.slice(0, 10)) throw new ConnectionError("bad_request");
  if (day && end) date.setDate(date.getDate() + 1);
  return date;
}

/** Graph answers in UTC unless asked otherwise. A whole-day event has days, not times; its `end` is the day after the last. */
function eventTimes(event: Item): Item {
  const at = (value: unknown) => (isRecord(value) ? nonEmpty(value.dateTime) : null)?.slice(0, 19) ?? null;
  const [start, end] = [at(event.start), at(event.end)];
  if (!start || !end) return {};
  if (event.isAllDay === true) return { whole_day: true, start: start.slice(0, 10), last_day: new Date(Date.parse(`${end.slice(0, 10)}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) };
  return { start: boxTime(new Date(`${start}Z`)), end: boxTime(new Date(`${end}Z`)) };
}

const place = (value: unknown) => (isRecord(value) ? nonEmpty(value.displayName) : null);

/** Files that are text already. */
const PLAIN_TEXT = /^text\/|^application\/(?:json|xml|x-yaml|yaml)$/;
const PLAIN_TEXT_NAME = /\.(?:csv|tsv|json|xml|ya?ml|html?|log|eml|ics|txt|md)$/i;
const FILE_LIMIT = 15 * 1024 * 1024;

async function fileText(config: MicrosoftConnectConfig | null, id: string, name: string, type: string): Promise<string> {
  const ext = path.extname(name).toLowerCase();
  // PDF, Word, OpenDocument and RTF go through the box's own extractors.
  const document = isIngestExtension(ext) && !PLAIN_TEXT_NAME.test(ext) ? ext : null;
  if (!document && !PLAIN_TEXT.test(type) && !PLAIN_TEXT_NAME.test(name)) throw new ConnectionError("unreadable");
  let res = await graph(config, `/me/drive/items/${encodeURIComponent(id)}/content`);
  if (!res.ok) {
    // Microsoft sends to an address that opens the file by itself: the token does not go along.
    const at = new URL(res.headers.get("location") ?? "", config?.graphOrigin);
    if (at.protocol !== "https:" && at.origin !== config?.graphOrigin) throw new ConnectionError("no_answer");
    const file = await fetch(at, { redirect: "error", signal: AbortSignal.timeout(60_000) }).catch(() => null);
    if (!file?.ok) throw new ConnectionError("no_answer");
    res = file;
  }
  if (!res.body) return "";
  const bounded = boundedBody(res.body, { limit: FILE_LIMIT, message: "The file is too large." });
  const data = await new Response(bounded.stream).arrayBuffer().then((bytes) => Buffer.from(bytes), () => null);
  if (!data) throw new ConnectionError(bounded.overflowed() ? "too_large" : "no_answer");
  if (!document) {
    // Excel's "Unicode Text" and some Windows logs are UTF-16 and say so in their first two bytes. No text has a NUL.
    const mark = data.subarray(0, 2).toString("hex");
    const text = new TextDecoder(mark === "fffe" ? "utf-16le" : mark === "feff" ? "utf-16be" : "utf-8").decode(data);
    if (text.includes("\0")) throw new ConnectionError("unreadable");
    return text;
  }
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "clawbox-connections-"));
  try {
    const text = await extractText(data, document, scratch);
    if (text === null) throw new ConnectionError("unreadable");
    return text;
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

export const MICROSOFT_ACTIONS: Record<string, Action> = {
  mail_search: {
    async run(input) {
      const query = optionalTextOf(input.query, 200);
      const body = await graphJson(microsoftConnectOAuth(), `/me/messages?${pageOf(input, {
        ...(query ? { $search: `"${query.replace(/[\\"]/g, " ")}"` } : { $orderby: "receivedDateTime desc" }),
        $select: "id,subject,from,receivedDateTime,isRead,hasAttachments,bodyPreview",
        $top: String(countOf(input.limit, 25, 10)),
      })}`);
      return {
        ...nextPage(body),
        messages: items(body).map((m) => ({
          id: m.id, received: m.receivedDateTime, unread: m.isRead === false, attachments: m.hasAttachments === true,
          from: person(m.from), subject: m.subject, preview: m.bodyPreview,
        })),
      };
    },
  },
  mail_read: {
    async run(input) {
      const m = await graphJson(
        microsoftConnectOAuth(),
        `/me/messages/${encodeURIComponent(textOf(input.id, 1_000))}?$select=subject,from,toRecipients,ccRecipients,receivedDateTime,hasAttachments,body`,
        { headers: { Prefer: 'outlook.body-content-type="text"' } },
      );
      const { text, ...parts } = partOf(isRecord(m.body) ? String(m.body.content ?? "") : "", input.part);
      return {
        ...parts, received: m.receivedDateTime, attachments: m.hasAttachments === true,
        from: person(m.from), to: people(m.toRecipients), cc: people(m.ccRecipients), subject: m.subject, text,
      };
    },
  },
  events_list: {
    async run(input) {
      const from = input.from ? whenOf(input.from) : new Date();
      const to = input.to ? whenOf(input.to, true) : new Date(from.getTime() + 7 * 86_400_000);
      if (to <= from) throw new ConnectionError("bad_request");
      const body = await graphJson(microsoftConnectOAuth(), `/me/calendarView?${pageOf(input, {
        startDateTime: from.toISOString(), endDateTime: to.toISOString(), $orderby: "start/dateTime",
        $select: "subject,start,end,isAllDay,isCancelled,location,organizer,bodyPreview", $top: String(countOf(input.limit, 50, 20)),
      })}`);
      return {
        ...(input.page ? {} : { from: boxTime(from), to: boxTime(to) }), ...nextPage(body),
        events: items(body).map((e) => ({
          ...eventTimes(e), ...(e.isCancelled === true ? { cancelled: true } : {}),
          title: e.subject, where: place(e.location), organizer: person(e.organizer), preview: e.bodyPreview,
        })),
      };
    },
  },
  event_add: {
    write: true,
    async run(input) {
      const [start, end] = [whenOf(input.start), whenOf(input.end)];
      if (end <= start) throw new ConnectionError("bad_request");
      const [where, notes] = [optionalTextOf(input.where, 200), optionalTextOf(input.notes, 4_000)];
      const utc = (date: Date) => ({ dateTime: date.toISOString().slice(0, 19), timeZone: "UTC" });
      // No attendees, on purpose: Microsoft mails every one of them an invitation, and nothing here sends mail.
      const made = await graphJson(microsoftConnectOAuth(), "/me/events", {
        body: {
          subject: textOf(input.title, 200), start: utc(start), end: utc(end),
          ...(where ? { location: { displayName: where } } : {}), ...(notes ? { body: { contentType: "text", content: notes } } : {}),
        },
      });
      return { added: true, start: boxTime(start), end: boxTime(end), link: made.webLink };
    },
  },
  file_find: {
    async run(input) {
      const query = textOf(input.query, 200).replace(/'/g, "''");
      const body = await graphJson(microsoftConnectOAuth(), `/me/drive/root/search(q='${encodeURIComponent(query)}')?${pageOf(input, {
        $select: "id,name,size,lastModifiedDateTime,webUrl,file,folder", $top: String(countOf(input.limit, 25, 10)),
      })}`);
      return {
        ...nextPage(body),
        files: items(body).map((f) => ({ id: f.id, folder: isRecord(f.folder), bytes: f.size, changed: f.lastModifiedDateTime, link: f.webUrl, name: f.name })),
      };
    },
  },
  file_read: {
    async run(input) {
      const config = microsoftConnectOAuth();
      const id = textOf(input.id, 1_000);
      const f = await graphJson(config, `/me/drive/items/${encodeURIComponent(id)}?$select=name,size,lastModifiedDateTime,webUrl,file`);
      const name = String(f.name ?? "");
      if (!isRecord(f.file)) throw new ConnectionError("unreadable");
      if (typeof f.size === "number" && f.size > FILE_LIMIT) throw new ConnectionError("too_large");
      const { text, ...parts } = partOf(await fileText(config, id, name, String(f.file.mimeType ?? "")), input.part);
      return { ...parts, bytes: f.size, changed: f.lastModifiedDateTime, link: f.webUrl, name, text };
    },
  },
};
