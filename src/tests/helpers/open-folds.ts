import { act, fireEvent, screen } from "@testing-library/react";

/** Presses every shut fold of the kit open, those inside an opened one too: what a fold holds is not drawn while it is shut. */
export async function openFolds(root: ParentNode = document): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    const shut = [...root.querySelectorAll<HTMLButtonElement>('.k-fold > button[aria-expanded="false"]')];
    if (shut.length === 0) return;
    await act(async () => { for (const button of shut) fireEvent.click(button); });
  }
}

/** The Coding Agent's settings: opens Advanced, then the folds in it asked for by name (`accounts`, `folder`, …). */
export async function openAdvanced(...names: string[]): Promise<void> {
  for (const name of ["advanced-open", ...names]) {
    const fold = await screen.findByTestId(`coding-agent-settings-${name}`);
    if (fold.getAttribute("aria-expanded") === "false") await act(() => { fireEvent.click(fold); return Promise.resolve(); });
  }
}
