import { act, fireEvent } from "@testing-library/react";

/** Presses every shut fold of the kit open, those inside an opened one too: what a fold holds is not drawn while it is shut. */
export async function openFolds(root: ParentNode = document): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    const shut = [...root.querySelectorAll<HTMLButtonElement>('.k-fold > button[aria-expanded="false"]')];
    if (shut.length === 0) return;
    await act(async () => { for (const button of shut) fireEvent.click(button); });
  }
}
