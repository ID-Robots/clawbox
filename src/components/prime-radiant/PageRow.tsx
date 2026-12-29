"use client";

import type { ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { Icon, Row, Tag } from "../kit";
import { pageLabel } from "../prime-radiant-ui";

/** One page of the wiki in a list: its name, whether somebody confirmed it, and what it is about. */
export default function PageRow({ path, title, verified, broken, about, value, onOpen, testId }: { path: string; title: string | null; verified?: boolean; broken?: boolean; about?: ReactNode; value?: ReactNode; onOpen: (path: string) => void; testId?: string }) {
  const { t } = useT();
  return (
    <Row
      icon="description" onPress={() => onOpen(path)} testId={testId} value={value && <span className="pr-when">{value}</span>} data={{ "data-path": path, "data-title": title || pageLabel(path) }}
      label={<>{title || pageLabel(path)}{verified && <span className="pr-sure" title={t("primeRadiant.verified")}> <Icon name="verified" /><span className="k-sr">{t("primeRadiant.verified")}</span></span>}{broken && <> <Tag tone="bad">{t("primeRadiant.browse.invalid")}</Tag></>}</>}
      help={about}
    />
  );
}
