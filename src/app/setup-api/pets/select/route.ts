export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { petAuthor } from "@/lib/pet-curated";
import {
  activePetDescriptor,
  disablePet,
  safePetSlug,
  selectPet,
} from "@/lib/hermes-pets";
import { isSameOriginRequest } from "@/lib/same-origin";
import { PET_SELECT_GROUP, PET_SELECT_KIND } from "@/lib/background-task-kinds";
import { routeAsSettingsJob } from "@/lib/settings-jobs";

/**
 * POST /setup-api/pets/select  { slug: string }   — install if needed, activate
 * POST /setup-api/pets/select  { slug: null }     — `hermes pets off`
 *
 * Writes go through the `hermes pets` CLI, never into config.yaml directly, so
 * ClawBox and the terminal surfaces cannot disagree about the active pet.
 *
 * The install leg downloads ~2.2 MB from Petdex and can take a while on a home
 * link; the CLI call is given 120 s (the shared helper's default is 30 s, which
 * would abort mid-download and leave a partial pet directory behind).
 */
export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "This can only be done from this ClawBox's own pages.", code: "cross_origin" }, { status: 403 });
  }
  // Settings asks for a job of the box (TASK-2157): the download and the
  // Hermes CLI behind it outlive the window.
  const job = await routeAsSettingsJob(request, {
    path: "/setup-api/pets/select",
    kind: PET_SELECT_KIND,
    group: PET_SELECT_GROUP,
    describe: (body) => {
      const slug = typeof body.slug === "string" && body.slug ? body.slug : null;
      return {
        subject: slug ?? "__off__",
        action: "select",
        label: slug ?? "no pet",
        title: slug ? `Switching the pet to ${slug}` : "Turning the pet off",
        status: slug ? "Downloading and switching the pet…" : "Turning the pet off…",
        done: "The pet is switched.",
      };
    },
    handler: select,
  });
  return job ?? select(request);
}

async function select(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const raw = (body as { slug?: unknown } | null)?.slug;
  if (raw === null || raw === "" || raw === undefined) {
    const outcome = await disablePet();
    if (!outcome.ok) return NextResponse.json({ error: "Could not turn the pet off" }, { status: 500 });
    return NextResponse.json({ ok: true, active: null });
  }

  const slug = safePetSlug(raw);
  if (!slug) return NextResponse.json({ error: "Invalid pet" }, { status: 400 });

  const outcome = await selectPet(slug);
  if (!outcome.ok) {
    // Fixed strings: the CLI's own stderr can carry filesystem paths and
    // upstream internals, so it is logged (in selectPet) and never returned.
    const message =
      outcome.reason === "hermes-missing"
        ? "Hermes is not installed on this device"
        : outcome.reason === "install-failed"
          ? "Could not download that pet"
          : "Could not switch to that pet";
    return NextResponse.json({ error: message, reason: outcome.reason }, { status: 502 });
  }

  const active = await activePetDescriptor(petAuthor);
  return NextResponse.json({ ok: true, active });
}
