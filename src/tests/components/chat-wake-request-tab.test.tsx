import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@/tests/helpers/test-utils";
import { installHermesBox, mountHermesChat } from "@/tests/helpers/hermes-chat-box";
import { resetHarnessCache } from "@/lib/client-harness";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const dropRequest = vi.hoisted(() => vi.fn());
vi.mock("@/components/ChatCall", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ChatCall")>();
  return { ...actual, useChatCall: (options: Parameters<typeof actual.useChatCall>[0]) => ({ ...actual.useChatCall(options), dropRequest }) };
});

beforeEach(() => {
  resetHarnessCache();
  window.localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { vi.unstubAllGlobals(); resetHarnessCache(); });

it("the owner's own way to another conversation takes back a waiting wake phrase; opening the chat does not", async () => {
  await mountHermesChat(installHermesBox());
  const plus = screen.getByTestId("chat-new-tab");
  await waitFor(() => expect(plus).not.toBeDisabled());
  expect(dropRequest).not.toHaveBeenCalled();
  fireEvent.click(plus);
  await waitFor(() => expect(screen.getAllByTestId("chat-tab")).toHaveLength(2));
  expect(dropRequest).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getAllByTestId("chat-tab")[0]);
  await waitFor(() => expect(dropRequest).toHaveBeenCalledTimes(2));
});
