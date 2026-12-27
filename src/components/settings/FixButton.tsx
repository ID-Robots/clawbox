"use client";

import { useRef } from "react";
import { Button } from "@/components/kit";
import { useT } from "@/lib/i18n";
import { askInChat, CHAT_MESSAGE_EVENT } from "@/lib/ui-events";
import type { SettingsState } from "./state";
import { diskFigure, formatBytes, localeFixed } from "./figures";

export type Warning = "disk" | "memory" | "heat" | "cpu";
/** A second click inside this is the same click. */
const SAME_CLICK_MS = 3_000;

/** Hands a warning, with its figures, to the assistant as the person's own message. */
export default function FixButton({ warning, state, kind = "key", small }: { warning: Warning; state: SettingsState; kind?: "main" | "key"; small?: boolean }) {
  const { t, figures: { stats } } = state;
  const { locale } = useT();
  const asked = useRef(0);
  const words = (): string => {
    const disk = stats?.storage?.find((one) => one.mountpoint === "/") ?? stats?.storage?.[0];
    const { memory, cpu, temperature } = stats ?? {};
    if (warning === "disk" && disk) return `${t("set.home.need.disk", { n: disk.usePercent })}\n${t("set.health.disk1")} ${disk.mountpoint}: ${diskFigure(disk.used, locale)} / ${diskFigure(disk.size, locale)} · ${t("settings.freeAmount", { amount: diskFigure(disk.avail, locale) })}`;
    if (warning === "memory" && memory) return `${t("set.home.need.memory", { n: memory.usedPercent })}\n${t("set.health.memoryName")}: ${formatBytes(memory.used, locale)} / ${formatBytes(memory.total, locale)} · ${t("settings.freeAmount", { amount: formatBytes(memory.free, locale) })}`;
    if (warning === "heat") return t("set.home.need.heat", { n: localeFixed(temperature?.value ?? 0, 1, locale) });
    return `${t("set.health.cpu")}\n${t("set.health.processor")}: ${cpu?.usage ?? 0}%`;
  };
  return (
    <Button kind={kind} small={small} icon="build" testId={`settings-fix-${warning}`} onClick={() => {
      // No second message; the second press only lifted this window back over the chat, so the chat comes forward again.
      if (Date.now() - asked.current < SAME_CLICK_MS) return void window.dispatchEvent(new CustomEvent(CHAT_MESSAGE_EVENT, { detail: { text: "", keep: true } }));
      asked.current = Date.now();
      askInChat(`${words()}\n\n${t("set.fix.ask")}`);
    }}>{t("set.fix")}</Button>
  );
}
