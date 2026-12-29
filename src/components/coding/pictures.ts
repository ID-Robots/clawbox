import { CHAT_ATTACHMENT_MAX_BYTES, createPreviewUrl, revokePreviews } from "@/lib/chat-attachments";
import { PLANNER_MAX_IMAGES, stagedNames } from "../NewAppWizardCard";
import { changeDesk, deskOf, newKey, type Picture } from "./desk";

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** Pictures for the next job, over the route and by the limits of the New task window. Answers what could not be added, or null. */
export async function addPictures(t: Translate, desk: string, files: readonly File[]): Promise<string | null> {
  if (files.length === 0) return null;
  const pictures = files.filter((file) => file.type?.startsWith("image/"));
  if (pictures.length === 0) return t("codingAgent.planner.imageOnly");
  const fit = pictures.filter((file) => file.size <= CHAT_ATTACHMENT_MAX_BYTES);
  const taken = fit.slice(0, Math.max(0, PLANNER_MAX_IMAGES - deskOf(desk).pictures.length));
  let trouble = fit.length < pictures.length ? t("codingAgent.planner.imageFailed", { name: pictures.find((file) => !fit.includes(file))?.name || "image" })
    : taken.length < fit.length ? t("codingAgent.planner.imageTooMany", { max: PLANNER_MAX_IMAGES })
    : pictures.length < files.length ? t("codingAgent.planner.imageOnly") : null;
  const names = stagedNames(taken);
  const added: Picture[] = taken.map((file, i) => ({ key: newKey("picture"), name: names[i], path: "", previewUrl: createPreviewUrl(file) }));
  changeDesk(desk, (now) => ({ pictures: [...now.pictures, ...added] }));
  await Promise.all(taken.map(async (file, i) => {
    const form = new FormData();
    form.append("file", file, names[i]);
    let path = "";
    try {
      const res = await fetch("/setup-api/chat/attachments", { method: "POST", body: form });
      const data = await res.json().catch(() => null) as { path?: unknown } | null;
      if (res.ok && typeof data?.path === "string") path = data.path.trim();
    } catch { /* said below, as a refusal is */ }
    if (path) { changeDesk(desk, (now) => ({ pictures: now.pictures.map((one) => (one.key === added[i].key ? { ...one, path } : one)) })); return; }
    dropPicture(desk, added[i]);
    trouble = t("codingAgent.planner.imageFailed", { name: names[i] });
  }));
  return trouble;
}
export function dropPicture(desk: string, picture: Picture): void {
  revokePreviews([picture]);
  changeDesk(desk, (now) => ({ pictures: now.pictures.filter((one) => one.key !== picture.key) }));
}
