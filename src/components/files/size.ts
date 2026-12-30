import { useCallback } from "react";
import { formatBytes } from "@/lib/format-bytes";
import { useT } from "@/lib/i18n";

/** A size as the reader's language writes it: "412 GB", "4,9 GB". An unknown one is a dash, an empty file is 0 B. */
export function useSizes(): (bytes: number | null | undefined) => string {
  const { locale } = useT();
  return useCallback((bytes) => bytes === null || bytes === undefined ? "—" : formatBytes(bytes, locale) ?? "0 B", [locale]);
}
