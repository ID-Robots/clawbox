"use client";

import { useEffect, useState } from "react";
import { useBuildIdentity } from "@/components/BuildIdentityPanel";
import { componentNeedsUpdate, type VersionInfo } from "@/components/SystemUpdateApp";
import { cleanVersion } from "@/lib/version-utils";

/** The versions on the box. Updating is the owner's on every box, and so are the versions: nobody else's Settings asks. */
export function useVersions(owner: boolean | null) {
  const [info, setInfo] = useState<VersionInfo | null>(null);
  useEffect(() => {
    if (owner !== true) return;
    // /update/status only returns versions when phase=idle and not completed;
    // /update/versions always reports them.
    fetch("/setup-api/update/versions")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => { if (data?.clawbox || data?.openclaw) setInfo(data); })
      .catch(() => {});
  }, [owner]);
  // A box that serves another build than the one it holds has no newer version to show, and is not up to date.
  const drifted = useBuildIdentity(owner === true)?.drift?.detected === true;
  const clawbox = info?.clawbox;
  // The same predicate the Updates page decides with, so nothing here offers an
  // update that page then denies (a `v` prefix, a target older than current).
  const needs = clawbox ? componentNeedsUpdate(clawbox) : false;
  return {
    info,
    current: cleanVersion(clawbox?.current) ?? null,
    /** The newer version, when there is one. */
    ready: needs && clawbox?.target ? cleanVersion(clawbox.target) ?? clawbox.target : null,
    /**
     * A device that could not reach its update remote compared HEAD against
     * the STALE refs the last successful fetch left, so "no delta" is not
     * evidence of anything: nothing says "up to date" then (TASK-655).
     */
    upToDate: !!clawbox && !needs && !drifted && !(info?.remote && !info.remote.reachable),
  };
}
export type Versions = ReturnType<typeof useVersions>;
