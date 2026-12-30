/**
 * The way of an open question to a person, for the end-to-end tests of both
 * harnesses (prime-radiant-person-question-openclaw.test.ts,
 * hermes-chat-prime-radiant-question-real.test.ts): a real vault, settings file
 * and state database, nothing of Prime Radiant mocked. One night puts two
 * disputed facts to the assistant, which is a stub: it answers one `cannot`,
 * the way its tool does, and leaves the other. Everything is made up.
 */
import fs from "fs";
import path from "path";
import { expect } from "vitest";
import { sendAssistantBatch } from "@/lib/prime-radiant/assistant-batch";
import { vaultDir } from "@/lib/prime-radiant/paths";
import { resolveReviewItem } from "@/lib/prime-radiant/review";
import { addReviewItem } from "@/lib/prime-radiant/review-store";
import { writeSettings } from "@/lib/prime-radiant/settings";
import { ensureVault, readVaultSnapshot, vaultOperation } from "@/lib/prime-radiant/vault";
import { claim, pageText } from "./prime-radiant-fixtures";

/** The night they went to the assistant, and moments after it. */
export const NIGHT = new Date(2026, 4, 18, 3, 0);
export const MORNING = new Date(2026, 4, 18, 9, 0);
export const TWO_DAYS_LATER = new Date(2026, 4, 20, 9, 0);

export const setOutbound = (outbound: boolean) => writeSettings({ verification: { outbound } });

/** The page a question was asked about goes, by hand. */
export const deletePage = (slug: string) => fs.rmSync(path.join(vaultDir(), `concepts/${slug}.md`));

/** The answer of the person's the assistant files: yes to `candidate`, counted as the question counts them. */
export const fileYes = (id: string, candidate: number) => resolveReviewItem(id, { action: "pick", candidate: candidate - 1 }, { by: "owner", via: "assistant" });

/** The ids of the two items: `lamp` was answered `cannot`, `stove` was left. The disputed facts' pages are `owner`'s, the other sides' `other`'s. */
export async function twoOpenQuestions(owner: string, other = "unassigned"): Promise<{ lamp: string; stove: string }> {
  await ensureVault();
  const raised: string[] = [];
  for (const [i, slug] of ["lamp", "stove"].entries()) {
    const a = claim(`acme-sales/${slug}/a`, `The ${slug} needs two keys.`);
    const b = claim(`acme-sales/${slug}/b`, `The ${slug} needs three keys.`);
    await vaultOperation("seed: pages", async (tx) => {
      await tx.write(`concepts/${slug}.md`, pageText({ title: `The ${slug}`, owner, claims: [a] }));
      await tx.write(`concepts/${slug}-notes.md`, pageText({ title: `Notes on the ${slug}`, owner: other, claims: [b] }));
    });
    const pages = [`concepts/${slug}.md`, `concepts/${slug}-notes.md`];
    const candidates = [a, b].map((c, k) => ({ text: c.text, page: pages[k], claimId: c.id, evidence: [] }));
    raised.push(addReviewItem(vaultDir(), { kind: "contradiction", claimId: a.id, pages, candidates }, new Date(NIGHT.getTime() - (9 - i) * 86_400_000).toISOString()).item.id);
  }
  const [lamp, stove] = raised;
  const sent = await sendAssistantBatch(vaultDir(), await readVaultSnapshot(), {
    limit: 10,
    runId: "night-1",
    now: NIGHT,
    sameDay: () => false,
    ask: async (message) => {
      expect(message).toContain(`Item ids: ${lamp}, ${stove}`);
      await resolveReviewItem(lamp, { action: "cannot", reason: "Neither page has a date." }, { by: "assistant", person: false, now: NIGHT });
      return true;
    },
  });
  expect(sent).toEqual({ sent: 2 });
  return { lamp, stove };
}
