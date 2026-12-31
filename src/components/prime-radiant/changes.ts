/**
 * A change to the wiki, said for a reader. The box names its own commits in a
 * fixed form (`ingest: …`, `verify: <claim id>`, `connect: …`); each form it is
 * known to write has a sentence, anything else is shown as it was written.
 */
const FORMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^ingest: \d+ document/, "read"],
  [/^ingest: (.+)$/, "readFrom"],
  [/^verify: /, "confirmed"],
  [/^settle: /, "settled"],
  [/^connect: /, "linked"],
  [/^structure: /, "overview"],
  [/^summaries: /, "summary"],
  [/^nightly: merge /, "night"],
  [/^repair: /, "repaired"],
  [/^claims: fold /, "folded"],
  [/^claim: add /, "factAdded"],
  [/^claim: edit /, "factChanged"],
  [/^claim: delete /, "factRemoved"],
  [/^edit: /, "edited"],
  [/^delete: /, "deleted"],
  [/^merge: /, "joined"],
  [/^init: /, "made"],
];

export function changeText(t: (key: string, params?: Record<string, string | number>) => string, subject: string): string {
  const undone = /^revert: [0-9a-f]{7,40} (.+)$/.exec(subject);
  if (undone) return t("primeRadiant.change.undone", { what: changeText(t, undone[1]) });
  for (const [form, key] of FORMS) {
    const hit = form.exec(subject);
    if (hit) return t(`primeRadiant.change.${key}`, { what: hit[1] ?? "" });
  }
  return subject;
}
