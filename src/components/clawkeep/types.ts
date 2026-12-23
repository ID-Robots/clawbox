import type { ClawKeepStatus } from "./model";
import type { ClawKeep } from "./use-clawkeep";
import type { Pairing } from "./use-pairing";
import type { Schedule } from "./use-schedule";

export type ClawKeepPage = "now" | "copies" | "when" | "what" | "account" | "care";

/** What every page of ClawKeep is given. */
export interface ClawKeepPageProps {
  ck: ClawKeep;
  status: ClawKeepStatus;
  pairing: Pairing;
  plan: Schedule;
  go: (page: ClawKeepPage) => void;
}
