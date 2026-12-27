import fs from "node:fs";
import { expect, it } from "vitest";
import { fireEvent, render, screen } from "@/tests/helpers/test-utils";
import { ChatNextReplies } from "@/components/ChatReplySuggestions";

it("a press on a suggested reply leaves a phone's keyboard as it is", () => {
  const props = { enabled: true, suggestions: [{ label: "Yes", send: "Yes, please." }], onSend: () => {}, onEdit: () => {} };
  const { rerender } = render(<ChatNextReplies {...props} />);
  expect(fireEvent.mouseDown(screen.getByText("Yes"))).toBe(true);
  rerender(<ChatNextReplies {...props} onPress={(e) => e.preventDefault()} />);
  expect(fireEvent.mouseDown(screen.getByText("Yes"))).toBe(false);
  expect(fs.readFileSync("src/components/ChatPopup.tsx", "utf8")).toContain("onEdit={editReply} onPress={keepKeyboard}>");
});
