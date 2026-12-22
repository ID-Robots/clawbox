import { notFound } from "next/navigation";

/** The demo of the new desktop and chat together (TASK-3849): 404 everywhere but on a server started with CLAWBOX_HOLIDAY_DEMO=1. */
export function requireHolidayDemo(): void {
  if (process.env.CLAWBOX_HOLIDAY_DEMO !== "1") notFound();
}
