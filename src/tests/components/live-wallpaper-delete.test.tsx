import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import LiveWallpapers from "@/components/settings/LiveWallpapers";

const json = (body: object) => new Response(JSON.stringify(body), { status: 200 });
async function scenario(pickWhilePending: boolean) {
  let finish!: (r: Response) => void;
  vi.stubGlobal("fetch", vi.fn((_u: string, init: RequestInit) => init.method === "DELETE"
    ? new Promise<Response>((r) => { finish = r; })
    : Promise.resolve(json({ wallpapers: [{ id: "a1", name: "Mine" }] }))));
  const picks: string[] = [];
  function Host() { const [c, set] = useState("own:a1"); return <LiveWallpapers chosen={c} onPick={(v) => { picks.push(v); set(v); }} />; }
  const { container, unmount } = render(<Host />);
  await act(async () => {});
  fireEvent.click(container.querySelector(".set-picture-off")!);
  if (pickWhilePending) fireEvent.click(screen.getAllByTestId("live-wallpaper-tile").find((e) => e.dataset.live === "live:lava")!);
  await act(async () => finish(json({ wallpapers: [] })));
  const on = screen.getAllByTestId("live-wallpaper-tile").filter((e) => e.getAttribute("aria-pressed") === "true").map((e) => e.dataset.live);
  unmount();
  return { picks, on };
}
it("control: deleting the one that is on goes to Off", async () => { expect(await scenario(false)).toEqual({ picks: [""], on: [""] }); });
it("a wallpaper picked while the delete is pending stays", async () => { expect(await scenario(true)).toEqual({ picks: ["live:lava"], on: ["live:lava"] }); });
it("of two deleted quickly neither comes back when the first answer arrives last", async () => {
  const finish: Record<string, (r: Response) => void> = {};
  const a = { id: "a1", name: "One" }, b = { id: "b2", name: "Two" };
  vi.stubGlobal("fetch", vi.fn((_u: string, init: RequestInit) => init.method === "DELETE"
    ? new Promise<Response>((r) => { finish[(JSON.parse(init.body as string) as { id: string }).id] = r; })
    : Promise.resolve(json({ wallpapers: [a, b] }))));
  const { container, unmount } = render(<LiveWallpapers chosen="" onPick={() => {}} />);
  await act(async () => {});
  for (const button of container.querySelectorAll(".set-picture-off")) fireEvent.click(button);
  await act(async () => finish.b2(json({ wallpapers: [] })));
  await act(async () => finish.a1(json({ wallpapers: [b] })));
  const left = screen.getAllByTestId("live-wallpaper-tile").filter((e) => e.dataset.live?.startsWith("own:")).map((e) => e.dataset.live);
  unmount();
  expect(left).toEqual([]);
});
