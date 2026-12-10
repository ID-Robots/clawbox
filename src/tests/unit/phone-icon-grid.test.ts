import { describe, it, expect } from "vitest";
import { layoutIcons, type IconLayout, type IconSlot } from "@/lib/desktop-icon-layout";
import {
  MAX_PHONE_CELLS_CHARS,
  MAX_PHONE_ICONS,
  dropPhoneIcon,
  forgetPhoneCells,
  parsePhoneCells,
  phoneCellAt,
  phoneCellsKey,
  phoneGridRows,
  phoneTileCell,
  placePhoneIcons,
  readPhoneCells,
  writePhoneCells,
  type PhoneIconCells,
} from "@/lib/phone-icon-grid";

const IDS = ["desktop-settings", "desktop-files", "desktop-store", "desktop-terminal", "desktop-chrome"];
const COLS = 4;

/** The phone's dense row layout, as page.tsx builds it from `icon_grid`. */
function dense(ids: readonly string[] = IDS, cols = COLS): IconLayout {
  return layoutIcons(ids, {}, { flow: "row", cols, rowsPerColumn: 7 }, ids);
}

function memoryStorage(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

function cellsOf(layout: IconLayout): string[] {
  return Object.values(layout).map((s) => `${s.row}:${s.col}`);
}

function expectNoOverlap(layout: IconLayout) {
  const cells = cellsOf(layout);
  expect(new Set(cells).size).toBe(cells.length);
}

describe("placePhoneIcons", () => {
  it("draws today's dense row layout when nothing is stored", () => {
    expect(placePhoneIcons(IDS, null, COLS, dense())).toEqual(dense());
  });

  it("keeps an icon alone in the bottom-right corner, empty cells around it", () => {
    const stored: PhoneIconCells = { cols: COLS, cells: { ...dense(), "desktop-files": { row: 6, col: 3 } } };
    const layout = placePhoneIcons(IDS, stored, COLS, dense());
    expect(layout["desktop-files"]).toEqual({ row: 6, col: 3 });
    // Its old cell stays empty: nobody closes ranks behind it.
    expect(cellsOf(layout)).not.toContain("0:1");
    expect(layout["desktop-settings"]).toEqual({ row: 0, col: 0 });
    expect(layout["desktop-store"]).toEqual({ row: 0, col: 2 });
  });

  it("gives an icon with no stored cell the first free cell in reading order", () => {
    const stored: PhoneIconCells = {
      cols: COLS,
      cells: { "desktop-settings": { row: 0, col: 1 }, "desktop-files": { row: 3, col: 3 } },
    };
    const layout = placePhoneIcons(IDS, stored, COLS, dense());
    expect(layout["desktop-store"]).toEqual({ row: 0, col: 0 });
    expect(layout["desktop-terminal"]).toEqual({ row: 0, col: 2 });
    expect(layout["desktop-chrome"]).toEqual({ row: 0, col: 3 });
    expectNoOverlap(layout);
  });

  it("drops the cell of an icon that is gone, freeing it for a newcomer", () => {
    const stored: PhoneIconCells = {
      cols: COLS,
      cells: { "desktop-settings": { row: 0, col: 0 }, "desktop-gone": { row: 0, col: 1 }, "desktop-files": { row: 5, col: 2 } },
    };
    const ids = ["desktop-settings", "desktop-files", "desktop-new"];
    const layout = placePhoneIcons(ids, stored, COLS, dense(ids));
    expect(Object.keys(layout).sort()).toEqual([...ids].sort());
    expect(layout["desktop-new"]).toEqual({ row: 0, col: 1 });
    expect(layout["desktop-files"]).toEqual({ row: 5, col: 2 });
  });

  it("keeps what fits another column count and re-places the rest in free cells", () => {
    // Saved on a 5-column phone; drawn now on a 4-column one.
    const stored: PhoneIconCells = {
      cols: 5,
      cells: {
        "desktop-settings": { row: 0, col: 4 },
        "desktop-files": { row: 2, col: 3 },
        "desktop-store": { row: 0, col: 0 },
        "desktop-terminal": { row: 6, col: 4 },
        "desktop-chrome": { row: 1, col: 1 },
      },
    };
    const layout = placePhoneIcons(IDS, stored, COLS, dense());
    expect(layout["desktop-files"]).toEqual({ row: 2, col: 3 });
    expect(layout["desktop-store"]).toEqual({ row: 0, col: 0 });
    expect(layout["desktop-chrome"]).toEqual({ row: 1, col: 1 });
    // Out of range at 4 columns: the first free cells, in dense order.
    expect(layout["desktop-settings"]).toEqual({ row: 0, col: 1 });
    expect(layout["desktop-terminal"]).toEqual({ row: 0, col: 2 });
    expectNoOverlap(layout);
  });

  it("never lets two icons share a cell, even from a hand-edited value", () => {
    const stored: PhoneIconCells = {
      cols: COLS,
      cells: { "desktop-settings": { row: 2, col: 2 }, "desktop-files": { row: 2, col: 2 } },
    };
    const layout = placePhoneIcons(IDS, stored, COLS, dense());
    // The first in dense order keeps it; the other takes a free cell.
    expect(layout["desktop-settings"]).toEqual({ row: 2, col: 2 });
    expect(layout["desktop-files"]).toEqual({ row: 0, col: 0 });
    expectNoOverlap(layout);
  });
});

describe("dropPhoneIcon", () => {
  const start = dense();

  it("moves only the dropped icon onto an empty cell", () => {
    const next = dropPhoneIcon(start, "desktop-settings", { row: 6, col: 3 });
    expect(next["desktop-settings"]).toEqual({ row: 6, col: 3 });
    for (const id of IDS.slice(1)) expect(next[id]).toEqual(start[id]);
    expectNoOverlap(next);
  });

  it("swaps the two icons on an occupied cell", () => {
    const next = dropPhoneIcon(start, "desktop-settings", start["desktop-terminal"]);
    expect(next["desktop-settings"]).toEqual(start["desktop-terminal"]);
    expect(next["desktop-terminal"]).toEqual(start["desktop-settings"]);
    expect(next["desktop-files"]).toEqual(start["desktop-files"]);
    expectNoOverlap(next);
  });

  it("changes nothing for its own cell, an unknown icon or a bad cell", () => {
    expect(dropPhoneIcon(start, "desktop-files", start["desktop-files"])).toBe(start);
    expect(dropPhoneIcon(start, "desktop-nope", { row: 3, col: 3 })).toBe(start);
    expect(dropPhoneIcon(start, "desktop-files", { row: -1, col: 0 })).toBe(start);
    expect(dropPhoneIcon(start, "desktop-files", { row: 1.5, col: 0 } as IconSlot)).toBe(start);
  });
});

describe("phoneTileCell", () => {
  it("takes the cell after the last icon of a dense layout", () => {
    expect(phoneTileCell(dense(), COLS)).toEqual({ row: 1, col: 1 });
  });

  it("takes the first free cell after the last OCCUPIED one, not the first gap", () => {
    const layout: IconLayout = { a: { row: 0, col: 0 }, b: { row: 4, col: 1 } };
    expect(phoneTileCell(layout, COLS)).toEqual({ row: 4, col: 2 });
    // After the bottom-right cell it opens the next row.
    expect(phoneTileCell({ a: { row: 6, col: 3 } }, COLS)).toEqual({ row: 7, col: 0 });
  });

  it("stands first on an empty grid", () => {
    expect(phoneTileCell({}, COLS)).toEqual({ row: 0, col: 0 });
  });
});

describe("phoneGridRows", () => {
  it("covers at least the rows the screen shows", () => {
    expect(phoneGridRows(dense(), 7, { row: 1, col: 1 })).toBe(7);
    expect(phoneGridRows({}, 0, null)).toBe(1);
  });

  it("grows when an icon or the tile stands lower", () => {
    expect(phoneGridRows({ a: { row: 9, col: 0 } }, 7, null)).toBe(10);
    expect(phoneGridRows({ a: { row: 6, col: 3 } }, 7, { row: 7, col: 0 })).toBe(8);
  });
});

describe("phoneCellAt", () => {
  // 4 x 7 cells of 85 x 110, in an element that reaches 60 px further down.
  const rect = { left: 25, top: 24, width: 340, height: 7 * 110 + 60 };

  it("finds the cell under the point", () => {
    expect(phoneCellAt(25, 24, rect, 85, 110, 4, 7)).toEqual({ row: 0, col: 0 });
    expect(phoneCellAt(25 + 3 * 85 + 40, 24 + 6 * 110 + 50, rect, 85, 110, 4, 7)).toEqual({ row: 6, col: 3 });
  });

  it("gives the strip below the last row to the last row", () => {
    expect(phoneCellAt(30, 24 + 7 * 110 + 30, rect, 85, 110, 4, 7)).toEqual({ row: 6, col: 0 });
  });

  it("answers null outside the grid", () => {
    expect(phoneCellAt(10, 100, rect, 85, 110, 4, 7)).toBeNull();
    expect(phoneCellAt(25 + 340, 100, rect, 85, 110, 4, 7)).toBeNull();
    expect(phoneCellAt(100, 10, rect, 85, 110, 4, 7)).toBeNull();
    expect(phoneCellAt(100, 24 + rect.height, rect, 85, 110, 4, 7)).toBeNull();
    expect(phoneCellAt(100, 100, rect, 0, 110, 4, 7)).toBeNull();
  });
});

describe("parsePhoneCells", () => {
  const good = { cols: 4, cells: { "desktop-files": { row: 6, col: 3 } } };

  it("reads back what is written", () => {
    expect(parsePhoneCells(JSON.stringify(good))).toEqual(good);
  });

  it("reads back the rows of a home page (TASK-3386), and writes them", () => {
    const paged = { ...good, rows: 6 };
    expect(parsePhoneCells(JSON.stringify(paged))).toEqual(paged);
    const storage = memoryStorage();
    writePhoneCells("clawbox", paged, storage);
    expect(JSON.parse(storage.data.get(phoneCellsKey("clawbox")) ?? "null")).toEqual(paged);
    writePhoneCells("clawbox", good, storage);
    expect(JSON.parse(storage.data.get(phoneCellsKey("clawbox")) ?? "null")).toEqual(good);
  });

  it.each([
    ["nothing", null],
    ["an empty string", ""],
    ["not JSON", "{cols:4"],
    ["an array", "[]"],
    ["no column count", JSON.stringify({ cells: {} })],
    ["a column count of 0", JSON.stringify({ cols: 0, cells: {} })],
    ["a fractional column count", JSON.stringify({ cols: 4.5, cells: {} })],
    ["too many columns", JSON.stringify({ cols: 65, cells: {} })],
    ["cells that are not a map", JSON.stringify({ cols: 4, cells: [] })],
    ["a cell that is not a pair", JSON.stringify({ cols: 4, cells: { a: 3 } })],
    ["a negative row", JSON.stringify({ cols: 4, cells: { a: { row: -1, col: 0 } } })],
    ["a fractional col", JSON.stringify({ cols: 4, cells: { a: { row: 0, col: 1.5 } } })],
    ["a col past its own column count", JSON.stringify({ cols: 4, cells: { a: { row: 0, col: 4 } } })],
    ["a row past the cap", JSON.stringify({ cols: 4, cells: { a: { row: 200, col: 0 } } })],
    ["a string row", JSON.stringify({ cols: 4, cells: { a: { row: "1", col: 0 } } })],
    ["a page height of 0", JSON.stringify({ cols: 4, rows: 0, cells: {} })],
    ["a fractional page height", JSON.stringify({ cols: 4, rows: 5.5, cells: {} })],
    ["a page height past the cap", JSON.stringify({ cols: 4, rows: 201, cells: {} })],
    ["a string page height", JSON.stringify({ cols: 4, rows: "6", cells: {} })],
  ])("ignores %s", (_label, raw) => {
    expect(parsePhoneCells(raw)).toBeNull();
  });

  it("ignores an oversized value", () => {
    const cells: Record<string, IconSlot> = {};
    for (let i = 0; i <= MAX_PHONE_ICONS; i++) cells[`i${i}`] = { row: 0, col: 0 };
    expect(parsePhoneCells(JSON.stringify({ cols: 4, cells }))).toBeNull();
    const padded = JSON.stringify({ cols: 4, cells: { [`x${"y".repeat(MAX_PHONE_CELLS_CHARS)}`]: { row: 0, col: 0 } } });
    expect(parsePhoneCells(padded)).toBeNull();
  });

  it("keeps an id such as __proto__ an id, not a prototype", () => {
    const parsed = parsePhoneCells('{"cols":4,"cells":{"__proto__":{"row":1,"col":2}}}');
    expect(parsed && Object.getPrototypeOf(parsed.cells)).toBe(Object.prototype);
    expect(parsed && Object.prototype.hasOwnProperty.call(parsed.cells, "__proto__")).toBe(true);
  });
});

describe("this browser's copy, per user", () => {
  const value: PhoneIconCells = { cols: 4, cells: { "desktop-files": { row: 6, col: 3 } } };

  it("is kept under the user's own key and read back", () => {
    const storage = memoryStorage();
    writePhoneCells("alice", value, storage);
    expect([...storage.data.keys()]).toEqual([phoneCellsKey("alice")]);
    expect(phoneCellsKey("alice")).toBe("clawbox:phone-icon-cells:v1:alice");
    expect(readPhoneCells("alice", storage)).toEqual(value);
    expect(readPhoneCells("bob", storage)).toBeNull();
  });

  it("keeps nothing with no user or no storage", () => {
    const storage = memoryStorage();
    writePhoneCells("", value, storage);
    expect(storage.data.size).toBe(0);
    expect(readPhoneCells("", storage)).toBeNull();
    expect(readPhoneCells("alice", null)).toBeNull();
    expect(() => writePhoneCells("alice", value, null)).not.toThrow();
  });

  it("ignores a corrupt stored value", () => {
    const storage = memoryStorage({ [phoneCellsKey("alice")]: "{not json" });
    expect(readPhoneCells("alice", storage)).toBeNull();
  });

  it("does not write a value the reader would ignore", () => {
    const storage = memoryStorage();
    writePhoneCells("alice", { cols: 4, cells: { a: { row: 0, col: 9 } } }, storage);
    expect(storage.data.size).toBe(0);
  });

  it("forgets the user's cells only", () => {
    const storage = memoryStorage();
    writePhoneCells("alice", value, storage);
    writePhoneCells("bob", value, storage);
    forgetPhoneCells("alice", storage);
    expect(readPhoneCells("alice", storage)).toBeNull();
    expect(readPhoneCells("bob", storage)).toEqual(value);
  });

  it("survives storage that throws", () => {
    const broken = {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("quota"); },
      removeItem: () => { throw new Error("denied"); },
    };
    expect(readPhoneCells("alice", broken)).toBeNull();
    expect(() => writePhoneCells("alice", value, broken)).not.toThrow();
    expect(() => forgetPhoneCells("alice", broken)).not.toThrow();
  });
});
