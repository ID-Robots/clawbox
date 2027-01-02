import { describe, expect, it } from "vitest";
import { projectGatewayHistory } from "@/lib/harness/openclaw-gateway-adapter";
import { readLiveReply } from "@/lib/chat-transcript-reconcile";

/**
 * The golden fixture for the history projection.
 *
 * The projection is not one rule; it is about six independent shipped fixes
 * living in one loop, each written against a real customer report. This file
 * exists so that moving it — now, or the next time someone is tempted to tidy
 * it — is a diff-is-empty check rather than an act of faith.
 *
 * Every case below names the failure it prevents.
 */

const assistant = (text: string, timestamp: number, extra: Record<string, unknown> = {}) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  timestamp,
  ...extra,
});
const user = (text: string, timestamp: number, extra: Record<string, unknown> = {}) => ({
  role: "user",
  content: [{ type: "text", text }],
  timestamp,
  ...extra,
});

/**
 * A real image-generation failure, in the shape the gateway actually sends it:
 * a background-job result routed back as `role: "user"` with inter-session
 * provenance. Both predicates read it, which is precisely why the ORDER of the
 * two checks in the projection matters.
 */
const failureNotice = (timestamp: number) => ({
  role: "user",
  content: [
    {
      type: "text",
      text: [
        "A background task failed",
        "session_key: agent:sub:1",
        "sourceTool: image_generate",
        "status: failed",
      ].join("\n"),
    },
  ],
  timestamp,
  provenance: { kind: "inter_session" },
});

describe("projectGatewayHistory", () => {
  it("keeps ordinary turns, and only ordinary turns", () => {
    const { messages } = projectGatewayHistory(
      [user("what is the weather", 100), assistant("Sunny.", 200), { role: "tool", text: "x" }],
      null,
    );
    expect(messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "what is the weather"],
      ["assistant", "Sunny."],
    ]);
  });

  it("strips gateway wrapper tags rather than rendering them", () => {
    const { messages } = projectGatewayHistory([assistant("<final>Done.</final>", 100)], null);
    expect(messages[0].text).toBe("Done.");
  });

  it("drops the leading bracket prefix off a user turn but keeps its picture", () => {
    // A picture sent with no caption used to disappear from history entirely,
    // taking the answer's context with it and leaving a reply to a question
    // that was not there.
    const { messages } = projectGatewayHistory(
      [user("[Attached file: /var/media/cat.png]", 100), assistant("A cat.", 200)],
      null,
    );
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("user");
    expect(messages[0].images?.length).toBe(1);
  });

  it("plays a sound file the user sent, with no caption too", () => {
    const { messages } = projectGatewayHistory([user("[Attached file: /var/media/memo.m4a]", 100), assistant("Got it.", 200)], null);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ role: "user", text: "", audio: ["/setup-api/chat/media?path=%2Fvar%2Fmedia%2Fmemo.m4a"] });
  });

  it("drops an inter-session envelope WHOLE, media line and all", () => {
    // Checked before the media split on purpose. Splitting first would let an
    // envelope survive as a bare picture — machinery addressed to the agent,
    // rendered to the customer as a photo.
    //
    // Recognised by its TEXT here, not by provenance: a message carrying
    // `provenance.kind` never reaches this branch, because the routing check
    // above claims it first.
    const envelope = [
      "[Inter-session message] sourceTool=image_generate isUser=false",
      "MEDIA:/home/clawbox/.openclaw/media/leak.png",
    ].join("\n");
    const { messages } = projectGatewayHistory(
      [assistant(envelope, 100), assistant("Real answer.", 200)],
      null,
    );
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toBe("Real answer.");
  });

  it("folds a spoken reply into the bubble it repeats instead of showing it twice", () => {
    const { messages } = projectGatewayHistory(
      [
        assistant("Sure.", 100),
        {
          role: "assistant",
          timestamp: 150,
          content: [
            { type: "text", text: "Sure." },
            { type: "attachment", attachment: { url: "/var/media/a.mp3", kind: "audio" } },
          ],
        },
      ],
      null,
    );
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toBe("Sure.");
    expect(messages[0].audio?.length).toBe(1);
  });

  it("merges the durable spoken-history supplement onto the turn it belongs to", () => {
    // Older supported gateways do not put TTS records in chat.history at all;
    // the device route is what makes a spoken reply survive a reboot.
    const { messages } = projectGatewayHistory(
      [assistant("Spoken answer.", 400)],
      { items: [{ targetTimestamp: 400, audio: ["/setup-api/chat/media?path=b.mp3"] }] },
    );
    expect(messages[0].audio).toEqual(["/setup-api/chat/media?path=b.mp3"]);
  });

  it("ignores a spoken supplement with a timestamp nothing on screen has", () => {
    const { messages } = projectGatewayHistory(
      [assistant("Spoken answer.", 400)],
      { items: [{ targetTimestamp: 999, audio: ["/setup-api/chat/media?path=b.mp3"] }] },
    );
    expect(messages[0].audio ?? []).toEqual([]);
  });

  it("survives a malformed spoken-history payload without losing the transcript", () => {
    for (const payload of [null, {}, { items: "nope" }, { items: [null, 7, {}] }]) {
      const { messages } = projectGatewayHistory([assistant("Still here.", 400)], payload);
      expect(messages[0].text).toBe("Still here.");
    }
  });

  it("caps the spoken refs it attaches to one message", () => {
    const many = Array.from({ length: 9 }, (_, i) => `/setup-api/chat/media?path=${i}.mp3`);
    const { messages } = projectGatewayHistory(
      [assistant("Long one.", 400)],
      { items: [{ targetTimestamp: 400, audio: many }] },
    );
    expect(messages[0].audio?.length).toBe(4);
  });

  it("reports an image failure only from INSIDE the wait window", () => {
    // Every read returns the last 50 messages, so an older failure notice is
    // still in the page. Treating it as this job's answer ended the wait ~400ms
    // after it started and the banner never showed at all.
    const older = failureNotice(100);
    const newer = failureNotice(900);

    expect(projectGatewayHistory([older], null, { imageWaitFrom: 500 }).imageGenerationFailed)
      .toBe(false);
    expect(projectGatewayHistory([newer], null, { imageWaitFrom: 500 }).imageGenerationFailed)
      .toBe(true);
  });

  it("reports no image failure at all when nothing is being waited on", () => {
    const notice = failureNotice(900);
    expect(projectGatewayHistory([notice], null).imageGenerationFailed).toBe(false);
    expect(projectGatewayHistory([notice], null, { imageWaitFrom: null }).imageGenerationFailed)
      .toBe(false);
  });

  it("never attributes a routing message to the person who did not type it", () => {
    const routed = failureNotice(900);
    const { messages } = projectGatewayHistory([routed, assistant("Here it is.", 950)], null, {
      imageWaitFrom: 500,
    });
    expect(messages.map((m) => m.role)).toEqual(["assistant"]);
  });

  it("carries the idempotency key through, so a reconcile can recognise its own turn", () => {
    const { messages } = projectGatewayHistory(
      [user("hello", 100, { idempotencyKey: "run-1:user" })],
      null,
    );
    expect(messages[0].idempotencyKey).toBe("run-1:user");
  });

  it("returns an empty page for a fresh chat rather than throwing", () => {
    expect(projectGatewayHistory([], null)).toEqual({ messages: [], imageGenerationFailed: false });
  });
});

describe("a provider's refusal stored as the assistant's row (TASK-2261)", () => {
  it("reads back as the chat's own failure line, tagged with its run — never the gateway's copy of the error", async () => {
    const { projectGatewayHistory: project } = await import("@/lib/harness/openclaw-gateway-adapter");
    const page = project([
      { role: "user", content: "[Attached file: /home/clawbox/.openclaw/media/chat-attachments/abc-shot.png]\nwhat is this?", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "text", text: "LLM request rejected: Failed to deserialize … unknown variant \\`image\\_url\\`" }],
        stopReason: "error",
        errorMessage: "400 Failed to deserialize the JSON body into the target type: messages[0]: unknown variant `image_url`, expected `text`",
        timestamp: 2,
        __openclaw: { runId: "run-7" },
      },
    ], null);
    const failure = page.messages.find((m) => m.role !== "user");
    expect(failure).toMatchObject({ role: "system", failedRun: "run-7" });
    expect(failure?.text).toMatch(/cannot look at pictures right now/);
    expect(JSON.stringify(page.messages)).not.toContain("image_url");
  });

  it("names the model of a spent limit, as the live line did (TASK-2523)", async () => {
    const { projectGatewayHistory: project } = await import("@/lib/harness/openclaw-gateway-adapter");
    const page = project([{
      role: "assistant", content: [], stopReason: "error", timestamp: 4, provider: "anthropic", model: "claude-opus-4-8",
      errorMessage: "429 You've hit your weekly limit · resets Mon 9am",
    }], null, { failureWords: { t: (key) => key, locale: "en" } });
    expect(page.messages[0].text).toMatch(/claude-opus-4-8 has reached its weekly limit with Anthropic/);
  });

  it("keeps the ClawBox AI sign-in button of a refused turn after a reload, and gives another provider's none (TASK-4319)", async () => {
    const { projectGatewayHistory: project } = await import("@/lib/harness/openclaw-gateway-adapter");
    const refused = (provider: string) => project([{
      role: "assistant", content: [], stopReason: "error", timestamp: 4, provider, model: "deepseek-v4-flash", errorMessage: "403 Invalid token",
    }], null, { failureWords: { t: (key) => key, locale: "en" } }).messages[0];
    expect(refused("deepseek")).toMatchObject({ text: expect.stringMatching(/ClawBox AI is not accepting this box's sign-in/), actions: { signInClawai: true } });
    expect(refused("openai").text).not.toMatch(/ClawBox AI/);
    expect(refused("openai").actions).toBeUndefined();
  });

  it("keeps them for a turn refused before any reply, whose row names the provider in its run error (TASK-4319)", async () => {
    const { projectGatewayHistory: project } = await import("@/lib/harness/openclaw-gateway-adapter");
    const summary = "⚠️ Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.\n\nError details: Invalid token";
    const refused = (provider: string, failoverReason = "auth") => project([{
      role: "custom", customType: "run-failed-before-reply", display: true, timestamp: 4, content: summary, __openclaw: { runId: "run-1" },
      openclawRunError: { runId: "run-1", summary, cause: { provider, model: "deepseek-v4-flash", failoverReason } },
    }], null, { failureWords: { t: (key) => key, locale: "en" } }).messages[0];
    expect(refused("deepseek")).toMatchObject({ text: expect.stringMatching(/ClawBox AI is not accepting this box's sign-in/), actions: { signInClawai: true }, failedRun: "run-1" });
    expect(refused("openai").text).not.toMatch(/ClawBox AI/);
    expect(refused("openai").actions).toBeUndefined();
    expect(refused("deepseek", "timeout").actions).toBeUndefined();
  });

  it("reads the gateway's escaped copy the same way when the row carries no errorMessage", async () => {
    const { projectGatewayHistory: project } = await import("@/lib/harness/openclaw-gateway-adapter");
    const page = project([{
      role: "assistant",
      content: [{ type: "text", text: "LLM request rejected: messages\\[0\\]\\: unknown variant \\`image\\_url\\`, expected \\`text\\`" }],
      stopReason: "error",
      timestamp: 3,
    }], null);
    expect(page.messages).toEqual([expect.objectContaining({ role: "system" })]);
    expect(page.messages[0].text).toMatch(/cannot look at pictures right now/);
  });
});

/**
 * TASK-2857: a picture an assistant reply attached showed while the turn ran
 * and vanished once the chat repainted from the stored transcript. The live
 * reply names the file on a `MEDIA:` line; the box's `chat.history` returns
 * the same reply with that line taken out of the text and the file as a block
 * of its own, served from the gateway's media tree. The rows below are that
 * shape as a lab box returned it (OpenClaw 2026.11.5), ids replaced.
 */
describe("media the stored transcript moved out of the reply text", () => {
  const outgoing = (id: string) => `/api/chat/media/outgoing/agent%3Amain%3Amain/${id}/full`;
  const IMAGE = outgoing("0b1c2d3e-0000-4000-8000-000000000001");
  const AUDIO = outgoing("0b1c2d3e-0000-4000-8000-000000000002");
  const VIDEO = outgoing("0b1c2d3e-0000-4000-8000-000000000003");

  it("keeps the picture the live reply showed", () => {
    const live = readLiveReply({
      role: "assistant",
      content: [{ type: "text", text: "Here is the map again.\nMEDIA:/home/clawbox/.openclaw/workspace/map.png" }],
    });
    expect(live.images).toHaveLength(1);

    const { messages } = projectGatewayHistory([
      user("show me the img again", 100),
      {
        role: "assistant",
        content: [
          { type: "text", text: "Here is the map again." },
          {
            type: "image",
            artifactId: "artifact_managed_image_0b1c2d3e-0000-4000-8000-000000000001",
            url: IMAGE,
            openUrl: IMAGE,
            alt: "map.png",
            mimeType: "image/png",
            width: 192,
            height: 192,
            sizeBytes: 22137,
          },
        ],
        timestamp: 200,
      },
    ], null);
    expect(messages[1]).toMatchObject({ role: "assistant", text: "Here is the map again.", images: [IMAGE] });
  });

  it("keeps a recording and a video the same way", () => {
    const { messages } = projectGatewayHistory([
      {
        role: "assistant",
        content: [
          { type: "text", text: "Here are the files." },
          { type: "audio", url: AUDIO, openUrl: AUDIO, fileName: "tone.wav", mimeType: "audio/wav", playback: "native", sizeBytes: 8044 },
          { type: "video", url: VIDEO, openUrl: VIDEO, fileName: "clip.mp4", mimeType: "video/mp4", playback: "native", sizeBytes: 2247 },
        ],
        timestamp: 300,
      },
    ], null);
    expect(messages[0]).toMatchObject({
      text: "Here are the files.",
      images: [],
      audio: [AUDIO],
      files: [`${VIDEO}#name=clip.mp4&size=2247`],
    });
  });
});
