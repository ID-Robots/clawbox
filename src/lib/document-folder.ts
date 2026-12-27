export const parentFolder = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/**
 * The Files folder a document sits in, or null. The index names a document by
 * its indexed folder's name and the path inside it — a name, not a place: a
 * different folder in Files can carry it. So the name is bound to the ONE
 * indexed folder Memory Shard lists under it (none, or two of the same name,
 * is null); `resolve` fences that path but does not promise it exists, so the
 * folder is listed before it is used.
 */
export async function documentFolder(display: string): Promise<string | null> {
  const slash = display.indexOf("/");
  if (slash <= 0) return null;
  const label = display.slice(0, slash);
  try {
    const sources = await fetch("/setup-api/clawkeep/memory/sources");
    const indexed = (await sources.json().catch(() => null)) as { paths?: unknown } | null;
    if (!sources.ok || !Array.isArray(indexed?.paths)) return null;
    const roots = [...new Set(indexed.paths
      .filter((p): p is string => typeof p === "string")
      .map((p) => p.replace(/\/+$/, ""))
      .filter((p) => p.slice(p.lastIndexOf("/") + 1) === label))];
    if (roots.length !== 1) return null;
    const inner = parentFolder(display.slice(slash + 1));
    const folder = inner ? `${roots[0]}/${inner}` : roots[0];
    const res = await fetch("/setup-api/files?dir=", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "resolve", filePath: folder }),
    });
    const data = (await res.json().catch(() => null)) as { relPath?: unknown } | null;
    if (!res.ok || typeof data?.relPath !== "string") return null;
    const listed = await fetch(`/setup-api/files?dir=${encodeURIComponent(data.relPath)}`);
    return listed.ok ? data.relPath : null;
  } catch {
    return null;
  }
}
