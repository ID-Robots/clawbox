import type { ReactElement } from "react";
import { fireEvent, render, within } from "@/tests/helpers/test-utils";

/** The Coding Agent app on its Projects tab: it opens on the one beside it, what goes on now (TASK-4111). A window sent to a place of its own (`meta`) is left there. */
export function renderOnProjects(ui: ReactElement<{ meta?: unknown }>): ReturnType<typeof render> {
  const out = render(ui);
  if (!ui.props.meta) for (const tab of within(out.container).queryAllByTestId("coding-tab-projects")) fireEvent.click(tab);
  return out;
}
