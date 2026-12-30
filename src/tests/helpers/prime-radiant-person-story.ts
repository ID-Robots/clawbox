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
import { readVerifyRequest, verifyClaimAs } from "@/lib/prime-radiant/edit";
import { vaultDir } from "@/lib/prime-radiant/paths";
import { readResolveAction, resolveReviewItem } from "@/lib/prime-radiant/review";
import { addReviewItem } from "@/lib/prime-radiant/review-store";
import { ASSISTANT_WRITER, verifierOf } from "@/lib/prime-radiant/route-helpers";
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

/** A page's file as it stands. */
export const pageSays = (slug: string) => fs.readFileSync(path.join(vaultDir(), `concepts/${slug}.md`), "utf8");

/** One side of an item, put in other words on its page (`notes`: the other side's page) by hand. */
export async function rewordSide(slug: string, notes: boolean, owner: string, text: string): Promise<void> {
  const [page, title, id] = notes ? [`${slug}-notes`, `Notes on the ${slug}`, "b"] : [slug, `The ${slug}`, "a"];
  await vaultOperation("seed: reworded", (tx) => tx.write(`concepts/${page}.md`, pageText({ title, owner, claims: [claim(`acme-sales/${slug}/${id}`, text)] })));
}

/**
 * A person's answer, filed the way the text `told` says: every tool call its
 * `Yes` or `No` line names, in that order, read as the tool's route reads it
 * and carried out by what is behind that route, the assistant's `confirm: true`
 * and all. `words`: what the person said is right. Answers the calls made.
 */
export async function fileAsSaid(told: string | null | undefined, answer: "Yes" | "No", words?: string): Promise<string[]> {
  const line = (told ?? "").split("\n").find((l) => l.startsWith(`- ${answer}: `)) ?? "";
  const calls = [...line.matchAll(/prime_radiant_(claim_verify|review_resolve) with id "([^"]+)", (.*?confirm true)/g)];
  for (const [, tool, id, args] of calls) {
    const confirm = true;
    const who = verifierOf(ASSISTANT_WRITER, confirm);
    if (tool === "claim_verify") {
      const page = /page "([^"]+)"/.exec(args)?.[1];
      await verifyClaimAs(readVerifyRequest({ id, confirm, ...(page ? { page } : {}), ...(args.includes("text their words") ? { text: words } : {}) }), who);
    } else {
      const candidate = /candidate (\d+)/.exec(args)?.[1];
      await resolveReviewItem(id, readResolveAction({ action: /action (\w+)/.exec(args)?.[1], ...(candidate ? { candidate: Number(candidate) - 1 } : {}) }), who);
    }
  }
  return calls.map(([, tool, , args]) => (tool === "claim_verify" ? tool : (/action \w+/.exec(args)?.[0] ?? tool)));
}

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
