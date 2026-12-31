import { describe, expect, it } from "vitest";
import { layoutIcons, type IconLayout } from "@/lib/desktop-icon-layout";
import {
  dropFolderedCells,
  dropOnPhoneHome,
  freePhoneCell,
  joinPhoneFolder,
  leavePhoneFolder,
  onPhoneCellMiddle,
  phoneCellsOf,
  phoneDropAt,
  placePhoneHome,
  pruneFolders,
  renameFolder,
  type PhoneHome,
} from "@/lib/phone-folders";
import {
  MAX_PHONE_FOLDER_NAME_CHARS,
  MAX_PHONE_ROWS,
  isPhoneFolderId,
  parsePhoneCells,
  phoneCellsKey,
  placePhoneIcons,
  readPhoneCells,
  writePhoneCells,
  type PhoneIconCells,
} from "@/lib/phone-icon-grid";
import { rebasePhoneCells } from "@/lib/phone-home-pages";

// TASK-3950: folders on the phone's home screen, the rules without a DOM.

const COLS = 4;
const ROWS = 6;
const IDS = ["notes", "todo", "chess", "desktop-store", "desktop-terminal"];
const F1 = "phone-folder:1";
const F2 = "phone-folder:2";
const dense = (ids: readonly string[] = IDS): IconLayout => layoutIcons(ids, {}, { flow: "row", cols: COLS, rowsPerColumn: ROWS }, ids);
const at = (row: number, col: number) => ({ row, col });
const fresh = (): PhoneHome => ({ layout: dense(), folders: {} });
/** What is on screen again once `home` has been stored and read back. */
const redraw = (home: PhoneHome, ids: readonly string[] = IDS) =>
  placePhoneHome(ids, { cols: COLS, rows: ROWS, cells: phoneCellsOf(home), folders: home.folders }, COLS, dense(ids));
const expectNoOverlap = (layout: IconLayout) => {
  const cells = Object.values(layout).map((c) => `${c.row}:${c.col}`);
  expect(new Set(cells).size).toBe(cells.length);
};

describe("where a drop goes", () => {
  it("is a folder on the middle of a held cell, and a swap near its edge", () => {
    expect(onPhoneCellMiddle(0.5, 0.5)).toBe(true);
    expect(onPhoneCellMiddle(0.25, 0.75)).toBe(true);
    for (const [across, down] of [[0.1, 0.5], [0.9, 0.5], [0.5, 0.1], [0.5, 0.95], [0.5, 1.4]]) expect(onPhoneCellMiddle(across, down)).toBe(false);
    const { layout } = fresh();
    expect(phoneDropAt(layout, "notes", layout.chess, true, COLS, ROWS)).toEqual({ cell: layout.chess, onto: "chess" });
    expect(phoneDropAt(layout, "notes", layout.chess, false, COLS, ROWS)).toEqual({ cell: layout.chess });
  });

  it("is only a move on an empty cell, on the icon's own, and for a folder", () => {
    const { layout } = fresh();
    expect(phoneDropAt(layout, "notes", at(5, 3), true, COLS, ROWS)).toEqual({ cell: at(5, 3) });
    expect(phoneDropAt(layout, "notes", layout.notes, true, COLS, ROWS)).toEqual({ cell: layout.notes });
    const { layout: withFolder } = joinPhoneFolder(fresh(), "notes", "todo");
    expect(phoneDropAt(withFolder, F1, layout.chess, true, COLS, ROWS)).toEqual({ cell: layout.chess });
  });

  it("gives an app out of a folder the nearest free cell on that page, and moves nobody", () => {
    const { layout } = joinPhoneFolder(fresh(), "notes", "todo");
    // 0:1 folder, 0:2 chess, 0:3 store, 1:0 terminal: 1:1 is the next free one.
    expect(phoneDropAt(layout, "notes", layout.chess, false, COLS, ROWS)).toEqual({ cell: at(1, 1) });
    const full: IconLayout = Object.fromEntries(Array.from({ length: COLS * ROWS - 1 }, (_, i) => [`a${i}`, at(Math.floor((i + 1) / COLS), (i + 1) % COLS)]));
    // The only free cell of the page stands before: no other page.
    expect(freePhoneCell(full, at(ROWS - 1, COLS - 1), COLS, ROWS)).toEqual(at(0, 0));
    expect(freePhoneCell({ ...full, last: at(0, 0) }, at(2, 1), COLS, ROWS)).toEqual(at(ROWS, 0));
    // The scrolling grid has no page to stay on.
    expect(freePhoneCell(full, at(ROWS - 1, COLS - 1), COLS)).toEqual(at(ROWS, 0));
  });

  describe("at the last row there is", () => {
    const LAST = MAX_PHONE_ROWS - 1;
    const row = (from: number, to: number) => Object.fromEntries(Array.from({ length: (to - from + 1) * COLS }, (_, i) => [`x${from}-${i}`, at(from + Math.floor(i / COLS), i % COLS)]));
    const folders = { [F1]: { apps: ["notes", "todo", "chess"] } };

    // 200 rows are no whole number of pages of 6: the last page is rows 198 to 203.
    it("an app out of a folder stays above it, on the page or on one before", () => {
      const corner: PhoneHome = { layout: { [F1]: at(LAST, 2), held: at(LAST, 3) }, folders };
      const drop = phoneDropAt(corner.layout, "notes", at(LAST, 3), false, COLS, ROWS)!;
      expect(drop).toEqual({ cell: at(198, 0) });
      const dropped = dropOnPhoneHome(corner, "notes", drop, COLS, ROWS);
      expect(dropped.layout.notes).toEqual(at(198, 0));
      expect(parsePhoneCells(JSON.stringify({ cols: COLS, rows: ROWS, cells: phoneCellsOf(dropped), folders: dropped.folders }))?.cells.notes).toEqual(at(198, 0));
      // The last page is full: the nearest free cell before it, in the scrolling grid too.
      const { "x198-7": _corner, ...rest } = row(198, LAST);
      const full: PhoneHome = { layout: { ...rest, [F1]: at(LAST, 3), before: at(197, 3) }, folders };
      for (const pageRows of [ROWS, undefined]) expect(leavePhoneFolder(full, "notes", at(LAST, 3), COLS, pageRows).layout.notes).toEqual(at(197, 2));
    });

    it("with no cell free at all, a drop and a removal leave everything as it was", () => {
      const { "x0-799": _corner, ...rest } = row(0, LAST);
      const full: PhoneHome = { layout: { ...rest, [F1]: at(LAST, 3) }, folders };
      expect(freePhoneCell(full.layout, at(3, 1), COLS, ROWS)).toBeNull();
      expect(phoneDropAt(full.layout, "notes", at(LAST, 0), false, COLS, ROWS)).toBeNull();
      expect(dropOnPhoneHome(full, "notes", { cell: at(LAST, 0) }, COLS, ROWS)).toBe(full);
      for (const pageRows of [ROWS, undefined]) expect(leavePhoneFolder(full, "notes", at(LAST, 3), COLS, pageRows)).toBe(full);
    });
  });

  it("swaps and moves exactly as before, a folder too", () => {
    const home = fresh();
    expect(dropOnPhoneHome(home, "notes", { cell: home.layout.chess }, COLS, ROWS).layout).toEqual({ ...home.layout, notes: home.layout.chess, chess: home.layout.notes });
    expect(dropOnPhoneHome(home, "notes", { cell: home.layout.notes }, COLS, ROWS)).toBe(home);
    const joined = joinPhoneFolder(home, "notes", "todo");
    const moved = dropOnPhoneHome(joined, F1, { cell: at(9, 2) }, COLS, ROWS);
    expect(moved.layout[F1]).toEqual(at(9, 2));
    expect(moved.folders).toEqual(joined.folders);
    const swapped = dropOnPhoneHome(joined, F1, { cell: joined.layout.chess }, COLS, ROWS);
    expect([swapped.layout[F1], swapped.layout.chess]).toEqual([joined.layout.chess, joined.layout[F1]]);
  });
});

describe("a folder", () => {
  it("is made of the two apps, in the cell of the one dropped on", () => {
    const before = fresh();
    const home = joinPhoneFolder(before, "notes", "chess");
    expect(home.folders).toEqual({ [F1]: { apps: ["chess", "notes"] } });
    expect(home.layout[F1]).toEqual(before.layout.chess);
    expect(Object.keys(home.layout).sort()).toEqual(["desktop-store", "desktop-terminal", F1, "todo"].sort());
    // Everyone else stands where they stood; the cell left behind stays empty.
    for (const id of ["todo", "desktop-store", "desktop-terminal"]) expect(home.layout[id]).toEqual(before.layout[id]);
    const drawn = redraw(home);
    expect(drawn.layout).toEqual(home.layout);
    expect(drawn.drawn).toEqual([{ id: F1, apps: ["chess", "notes"] }]);
  });

  it("takes more apps, and one from another folder, an app being in one folder only", () => {
    let home = joinPhoneFolder(fresh(), "notes", "chess");
    home = joinPhoneFolder(home, "todo", F1);
    expect(home.folders[F1].apps).toEqual(["chess", "notes", "todo"]);
    home = joinPhoneFolder(home, "desktop-store", "desktop-terminal");
    expect(home.folders[F2]).toEqual({ apps: ["desktop-terminal", "desktop-store"] });
    home = joinPhoneFolder(home, "todo", F2);
    expect(home.folders).toEqual({ [F1]: { apps: ["chess", "notes"] }, [F2]: { apps: ["desktop-terminal", "desktop-store", "todo"] } });
    expectNoOverlap(home.layout);
  });

  it("is never put in a folder, and takes no app twice", () => {
    let home = joinPhoneFolder(fresh(), "notes", "chess");
    expect(joinPhoneFolder(home, F1, "todo")).toBe(home);
    expect(joinPhoneFolder(home, "notes", F1)).toBe(home);
    expect(joinPhoneFolder(home, "todo", "todo")).toBe(home);
    expect(joinPhoneFolder(home, "todo", "gone")).toBe(home);
    home = joinPhoneFolder(home, "desktop-store", "desktop-terminal");
    expect(joinPhoneFolder(home, F1, F2)).toBe(home);
  });

  it("gives an app back to the page, and is gone with one app left, which takes its cell", () => {
    const three = joinPhoneFolder(joinPhoneFolder(fresh(), "notes", "chess"), "todo", F1);
    const two = leavePhoneFolder(three, "chess", at(4, 1), COLS, ROWS);
    expect(two.layout.chess).toEqual(at(4, 1));
    expect(two.folders).toEqual({ [F1]: { apps: ["notes", "todo"] } });
    expect(two.layout[F1]).toEqual(three.layout[F1]);
    const none = leavePhoneFolder(two, "todo", at(4, 1), COLS, ROWS);
    expect(none.folders).toEqual({});
    expect(none.layout.notes).toEqual(three.layout[F1]);
    // 4:1 is held: the next free cell.
    expect(none.layout.todo).toEqual(at(4, 2));
    expect(none.layout).not.toHaveProperty(F1);
    expectNoOverlap(none.layout);
    expect(leavePhoneFolder(none, "todo", at(0, 0), COLS, ROWS)).toBe(none);
  });

  it("dissolves the same way when its last but one app goes into another folder", () => {
    let home = joinPhoneFolder(fresh(), "notes", "chess");
    const cell = home.layout[F1];
    home = joinPhoneFolder(home, "notes", "todo");
    expect(home.folders).toEqual({ [F2]: { apps: ["todo", "notes"] } });
    expect(home.layout.chess).toEqual(cell);
  });

  it("keeps a name it is given, and the default one is no name", () => {
    const stored: PhoneIconCells = { cols: COLS, cells: { [F1]: at(0, 0) }, folders: { [F1]: { apps: ["notes", "todo"] } } };
    const named = renameFolder(stored, F1, "  Work  ");
    expect(named.folders![F1]).toEqual({ name: "Work", apps: ["notes", "todo"] });
    expect(renameFolder(named, F1, "Work")).toBe(named);
    expect(renameFolder(named, F1, "   ").folders![F1]).toEqual({ apps: ["notes", "todo"] });
    expect(renameFolder(named, F1, "x".repeat(99)).folders![F1].name).toHaveLength(MAX_PHONE_FOLDER_NAME_CHARS);
    expect(renameFolder(stored, F2, "Work")).toBe(stored);
    // Another app in it, or its cell changed: the name stays.
    const home = joinPhoneFolder({ layout: { [F1]: at(0, 0), chess: at(0, 1) }, folders: named.folders! }, "chess", F1);
    expect(home.folders[F1]).toEqual({ name: "Work", apps: ["notes", "todo", "chess"] });
  });
});

describe("apps that are not there", () => {
  const stored: PhoneIconCells = {
    cols: COLS,
    rows: ROWS,
    cells: { [F1]: at(2, 1), "desktop-store": at(0, 0), "desktop-terminal": at(0, 1) },
    folders: { [F1]: { name: "Work", apps: ["notes", "todo", "chess"] } },
  };

  it("an uninstalled app leaves its folder; with one left that app has the cell", () => {
    const one = pruneFolders(stored, (id) => id === "todo");
    expect(one).toEqual({ ...stored, folders: { [F1]: { name: "Work", apps: ["notes", "chess"] } } });
    const two = pruneFolders(stored, (id) => id === "todo" || id === "notes");
    expect(two).not.toHaveProperty("folders");
    expect(two.cells).toEqual({ "desktop-store": at(0, 0), "desktop-terminal": at(0, 1), chess: at(2, 1) });
    expect(pruneFolders(stored, () => true).cells).not.toHaveProperty(F1);
    expect(pruneFolders(stored, (id) => id === "desktop-store")).toBe(stored);
  });

  it("an app installed again, or new, lands on a page", () => {
    const left = pruneFolders(stored, (id) => id === "todo");
    const { layout, drawn } = placePhoneHome([...IDS, "brand-new"], left, COLS, dense());
    expect(drawn[0].apps).toEqual(["notes", "chess"]);
    expect([layout.todo, layout["brand-new"]]).toEqual([at(0, 2), at(0, 3)]);
  });

  it("an app only not drawn here is left out, and is back in the folder when it is drawn again", () => {
    const { layout, drawn, folders } = placePhoneHome(IDS.filter((id) => id !== "todo"), stored, COLS, dense());
    expect(drawn).toEqual([{ id: F1, name: "Work", apps: ["notes", "chess"] }]);
    expect(layout).not.toHaveProperty("todo");
    expect(folders).toBe(stored.folders);
    expect(placePhoneHome(IDS, stored, COLS, dense()).drawn[0].apps).toEqual(["notes", "todo", "chess"]);
  });

  it("a folder with one app drawn here is that app, in the folder's cell, and moves whole", () => {
    // Upright: the dock's Files is not on the pages, so the folder shows Notes alone.
    const files: PhoneIconCells = { ...stored, folders: { [F1]: { apps: ["desktop-files", "notes"] } } };
    const upright = placePhoneHome(IDS, files, COLS, dense());
    expect(upright.drawn).toEqual([]);
    expect(upright.layout.notes).toEqual(at(2, 1));
    const moved = dropOnPhoneHome(upright, "notes", { cell: at(4, 0) }, COLS, ROWS);
    expect(phoneCellsOf(moved)[F1]).toEqual(at(4, 0));
    expect(phoneCellsOf(moved)).not.toHaveProperty("notes");
    // On its side the folder is there, where the app was carried.
    const side = placePhoneHome([...IDS, "desktop-files"], { cols: COLS, cells: phoneCellsOf(moved), folders: moved.folders }, COLS, dense());
    expect(side.drawn).toEqual([{ id: F1, apps: ["desktop-files", "notes"] }]);
    expect(side.layout[F1]).toEqual(at(4, 0));
    // An app dropped on Notes joins the folder it stands for.
    const joined = joinPhoneFolder(upright, "todo", "notes");
    expect(joined.folders).toEqual({ [F1]: { apps: ["desktop-files", "notes", "todo"] } });
    // Notes put in another folder leaves Files the cell.
    const away = joinPhoneFolder(upright, "notes", "todo");
    expect(away.folders).toEqual({ [F2]: { apps: ["todo", "notes"] } });
    expect(phoneCellsOf(away)["desktop-files"]).toEqual(at(2, 1));
  });
});

describe("what is stored", () => {
  const value: PhoneIconCells = {
    cols: COLS,
    rows: ROWS,
    cells: { [F1]: at(2, 1), "desktop-store": at(0, 0) },
    folders: { [F1]: { name: "Работа", apps: ["notes", "todo"] } },
  };
  const memory = () => {
    const data = new Map<string, string>();
    return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); } };
  };

  it("loads cells saved before there were folders unchanged, and draws them as before", () => {
    const old = { cols: COLS, rows: ROWS, cells: { notes: at(5, 3), chess: at(0, 1), "desktop-store": at(7, 2) } };
    const read = parsePhoneCells(JSON.stringify(old));
    expect(read).toEqual(old);
    expect(read).not.toHaveProperty("folders");
    const { layout, drawn, folders } = placePhoneHome(IDS, read, COLS, dense());
    expect(layout).toEqual(placePhoneIcons(IDS, read, COLS, dense()));
    expect([drawn, folders]).toEqual([[], {}]);
    expect(placePhoneHome(IDS, null, COLS, dense()).layout).toEqual(dense());
    // Written back it is the same bytes, no empty `folders` in it.
    const storage = memory();
    writePhoneCells("clawbox", read!, storage);
    expect(storage.getItem(phoneCellsKey("clawbox"))).toBe(JSON.stringify(old));
  });

  it("reads back a folder with its name and order, per user", () => {
    const storage = memory();
    writePhoneCells("clawbox", value, storage);
    expect(readPhoneCells("clawbox", storage)).toEqual(value);
    expect(readPhoneCells("maria", storage)).toBeNull();
  });

  it.each([
    ["not an object", []],
    ["another id", { folder: { apps: ["a", "b"] } }],
    ["one app", { [F1]: { apps: ["a"] } }],
    ["no apps", { [F1]: { name: "x" } }],
    ["an app twice", { [F1]: { apps: ["a", "a"] } }],
    ["an app in two folders", { [F1]: { apps: ["a", "b"] }, [F2]: { apps: ["b", "c"] } }],
    ["a folder in a folder", { [F1]: { apps: ["a", F2] }, [F2]: { apps: ["b", "c"] } }],
    ["an app that is no id", { [F1]: { apps: ["a", 7] } }],
    ["an empty name", { [F1]: { name: " ", apps: ["a", "b"] } }],
    ["a name too long", { [F1]: { name: "x".repeat(MAX_PHONE_FOLDER_NAME_CHARS + 1), apps: ["a", "b"] } }],
  ])("ignores a value whose folders are %s", (_what, folders) => {
    expect(parsePhoneCells(JSON.stringify({ ...value, folders }))).toBeNull();
  });

  it("keeps the folders on a screen of another height, and drops cells they leave without an owner", () => {
    expect(rebasePhoneCells(value, 5)?.folders).toEqual(value.folders);
    // Its row gone, a folder takes a free cell like any icon.
    const low = placePhoneHome(IDS, rebasePhoneCells({ ...value, cells: { ...value.cells, [F1]: at(5, 0) } }, 5), COLS, dense());
    expect(low.drawn).toHaveLength(1);
    expectNoOverlap(low.layout);
    expect(dropFolderedCells({ ...value.cells, notes: at(1, 1), [F2]: at(1, 2) }, value.folders!)).toEqual(value.cells);
    expect([isPhoneFolderId(F1), isPhoneFolderId("phone-folder:0"), isPhoneFolderId("notes")]).toEqual([true, false, false]);
  });
});
