"use client";

import { useT } from "@/lib/i18n";
import { PageHeader } from "./kit";
import type { GoldenStatus } from "./prime-radiant-ui";
import Accuracy from "./prime-radiant/Accuracy";
import Checks from "./prime-radiant/Checks";
import Daily from "./prime-radiant/Daily";
import Golden from "./prime-radiant/Golden";

/**
 * Questions: how well the wiki answers the owner's own test, and what each
 * owner is asked to confirm today.
 *
 *  - Accuracy: the latest nightly check of the golden questions — % correct,
 *    its change and a trend line — with how many came back right, wrong,
 *    missing or out of date, and how many were not judged (the % leaves them out).
 *  - Golden: the questions themselves, each with its expected answer, owner
 *    and last verdict.
 *  - Daily: today's questions for one owner at a time.
 *  - Checks: how often and how many, folded.
 */
export default function PrimeRadiantQuestions({ revision, domains, golden, onChanged, onOpenPage, onOpenReview }: {
  revision: number;
  domains: string[];
  golden: GoldenStatus | null | undefined;
  onChanged: () => void;
  onOpenPage: (path: string) => void;
  onOpenReview: () => void;
}) {
  const { t } = useT();
  return (
    <div className="k-stack" data-testid="prime-radiant-questions">
      <PageHeader title={t("primeRadiant.tab.questions")} about={t("primeRadiant.questions.about")} />
      <Accuracy score={golden} />
      <Golden revision={revision} domains={domains} onChanged={onChanged} onOpenPage={onOpenPage} />
      <Daily revision={revision} onOpenPage={onOpenPage} onOpenReview={onOpenReview} />
      <Checks revision={revision} onChanged={onChanged} />
    </div>
  );
}
