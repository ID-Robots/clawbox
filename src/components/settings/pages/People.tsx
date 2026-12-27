"use client";

import UsersPanel from "@/components/UsersPanel";
import { Loading, PageHeader } from "@/components/kit";
import type { PageProps } from "../SettingsPage";

/** Who can sign in to the box: the list, a new person, and what everyone may share. The owner's alone. */
export default function People({ titleId, state: { t }, sessionUser }: PageProps) {
  return (
    <>
      <PageHeader id={titleId} title={t("set.people")} about={t("set.people.about")} />
      {/* A link here waits for the box to say who is looking, rather than showing the list for a moment to somebody else. */}
      {sessionUser === undefined ? <Loading label={t("loading")} /> : <div className="k-host"><UsersPanel /></div>}
    </>
  );
}
