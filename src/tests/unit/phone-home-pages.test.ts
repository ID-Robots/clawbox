import { describe, it, expect } from "vitest";
import { layoutIcons, type IconLayout } from "@/lib/desktop-icon-layout";
import { dropPhoneIcon, parsePhoneCells, placePhoneIcons, type PhoneIconCells } from "@/lib/phone-icon-grid";
import {
  PAGE_EDGE_RESISTANCE,
  PAGE_EDGE_ZONE_PX,
  PAGE_FLICK_SPEED,
  PAGE_SNAP_MAX_MS,
  PAGE_SNAP_MIN_MS,
  PHONE_BAR_PX,
  PHONE_PAGE_DOTS_PX,
  easeOutCubic,
  edgeTurn,
  isPhonePortrait,
  phonePageCellBox,
  phonePageCount,
  phonePageOf,
  phonePageRows,
  phonePagedCellAt,
  rebasePhoneCells,
  rubberBand,
  snapDuration,
  snapPhonePage,
  swipeSpeed,
} from "@/lib/phone-home-pages";
import { PHONE_DOCK_GAP_PX, PHONE_DOCK_PX } from "@/lib/phone-dock";
import * as homePages from "@/lib/phone-home-pages";

/**
 * The phone's home screen as pages (TASK-3386): every app on pages of a fixed
 * number of rows that fill the screen, a swipe that turns them with a snap and
 * momentum, and the free cells of TASK-3302 kept on their page.
 */

const COLS = 4;
const ROWS = 6;
const W = 390;

function ids(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `desktop-app${i}`);
}

/** The dense row layout page.tsx hands the placement (TASK-3302). */
function dense(list: readonly string[]): IconLayout {
  return layoutIcons(list, {}, { flow: "row", cols: COLS, rowsPerColumn: 7 }, list);
}

describe("isPhonePortrait", () => {
  it("is a phone-sized viewport held upright", () => {
    expect(isPhonePortrait(390, 844)).toBe(true);
    expect(isPhonePortrait(412, 915)).toBe(true);
    // A square counts as portrait, as CSS's `orientation: portrait` does.
    expect(isPhonePortrait(600, 600)).toBe(true);
  });

  it("is not landscape, a tablet or the desktop", () => {
    expect(isPhonePortrait(844, 390)).toBe(false);
    expect(isPhonePortrait(740, 360)).toBe(false);
    expect(isPhonePortrait(768, 1024)).toBe(false);
    expect(isPhonePortrait(1280, 800)).toBe(false);
    expect(isPhonePortrait(0, 844)).toBe(false);
    expect(isPhonePortrait(Number.NaN, 844)).toBe(false);
  });
});

describe("phonePageRows", () => {
  it("fits as many rows of a cell's height as the screen has between the top and the dots", () => {
    // 844 - 24 top - 56 bar - 28 dots = 736: six rows of 110.
    expect(phonePageRows(844, 24, 110)).toBe(6);
    expect(phonePageRows(915, 24, 110)).toBe(7);
    expect(phonePageRows(667, 24, 110)).toBe(5);
    expect(PHONE_BAR_PX + PHONE_PAGE_DOTS_PX).toBe(84);
  });

  it("gives up rows to a taller bar: the dock of a phone held upright (TASK-4193)", () => {
    // 844 - 24 top - 124 dock and its gap - 28 dots = 668: six rows of 110 still.
    const dock = PHONE_DOCK_PX + PHONE_DOCK_GAP_PX;
    expect(phonePageRows(844, 24, 110, dock)).toBe(6);
    expect(phonePageRows(915, 24, 110, dock)).toBe(6);
    expect(phonePageRows(800, 24, 110, dock)).toBe(5);
  });

  it("gives up rows to a kiosk bar's reserve and never answers fewer than one", () => {
    expect(phonePageRows(844, 24 + 120, 110)).toBe(5);
    expect(phonePageRows(100, 24, 110)).toBe(1);
    expect(phonePageRows(844, 24, 0)).toBe(1);
  });
});

describe("phonePageOf / phonePageCount", () => {
  it("puts row r on page floor(r / rows), at row r % rows of it", () => {
    expect(phonePageOf({ row: 0, col: 3 }, ROWS)).toEqual({ page: 0, row: 0 });
    expect(phonePageOf({ row: 5, col: 0 }, ROWS)).toEqual({ page: 0, row: 5 });
    expect(phonePageOf({ row: 6, col: 0 }, ROWS)).toEqual({ page: 1, row: 0 });
    expect(phonePageOf({ row: 13, col: 2 }, ROWS)).toEqual({ page: 2, row: 1 });
  });

  it("counts every page an icon or the + tile stands on, at least one", () => {
    expect(phonePageCount({}, ROWS, null)).toBe(1);
    const full = placePhoneIcons(ids(24), null, COLS, dense(ids(24)));
    expect(phonePageCount(full, ROWS, null)).toBe(1);
    // The tile after 24 icons opens a second page.
    expect(phonePageCount(full, ROWS, { row: 6, col: 0 })).toBe(2);
    const many = placePhoneIcons(ids(30), null, COLS, dense(ids(30)));
    expect(phonePageCount(many, ROWS, null)).toBe(2);
    // One icon put alone on a third page makes three.
    expect(phonePageCount({ ...many, lone: { row: 12, col: 3 } }, ROWS, null)).toBe(3);
  });
});

describe("phonePageCellBox", () => {
  it("draws a cell as a share of its page, the page a whole width further right", () => {
    expect(phonePageCellBox({ row: 0, col: 0 }, COLS, ROWS)).toEqual({ left: "0%", top: "0%", width: "25%", height: "16.667%" });
    expect(phonePageCellBox({ row: 5, col: 3 }, COLS, ROWS)).toEqual({ left: "75%", top: "83.333%", width: "25%", height: "16.667%" });
    // Row 7 is the second row of page 1.
    expect(phonePageCellBox({ row: 7, col: 1 }, COLS, ROWS)).toEqual({ left: "125%", top: "16.667%", width: "25%", height: "16.667%" });
  });

  it("fills the page: four columns and six rows meet its edges exactly", () => {
    const last = phonePageCellBox({ row: 5, col: 3 }, COLS, ROWS);
    expect(parseFloat(last.left) + parseFloat(last.width)).toBe(100);
    expect(parseFloat(last.top) + parseFloat(last.height)).toBeCloseTo(100, 2);
  });
});

describe("phonePagedCellAt", () => {
  // The first page's box as it stands on screen: 24 px from the top, 736 tall.
  const rect = (left: number) => ({ left, top: 24, width: W, height: 736 });
  const cellW = W / COLS;
  const cellH = 736 / ROWS;

  it("finds the cell under a point on the page on screen", () => {
    expect(phonePagedCellAt(10, 30, rect(0), COLS, ROWS)).toEqual({ row: 0, col: 0 });
    expect(phonePagedCellAt(W - 1, 24 + 736 - 1, rect(0), COLS, ROWS)).toEqual({ row: 5, col: 3 });
    expect(phonePagedCellAt(cellW * 2 + 1, 24 + cellH * 3 + 1, rect(0), COLS, ROWS)).toEqual({ row: 3, col: 2 });
  });

  it("answers in the pages' one row space when a later page is on screen", () => {
    // The pager on page 1: the first page stands one width to the left.
    expect(phonePagedCellAt(10, 30, rect(-W), COLS, ROWS)).toEqual({ row: 6, col: 0 });
    expect(phonePagedCellAt(W - 1, 24 + cellH * 2 + 1, rect(-2 * W), COLS, ROWS)).toEqual({ row: 14, col: 3 });
    // Half-way through a turn the point is on whichever page is under it.
    expect(phonePagedCellAt(W - 10, 30, rect(-W / 2), COLS, ROWS)).toEqual({ row: 6, col: 1 });
  });

  it("is null above or below the pages, or left of the first", () => {
    expect(phonePagedCellAt(10, 23, rect(0), COLS, ROWS)).toBeNull();
    expect(phonePagedCellAt(10, 24 + 736, rect(0), COLS, ROWS)).toBeNull();
    expect(phonePagedCellAt(5, 30, rect(10), COLS, ROWS)).toBeNull();
    expect(phonePagedCellAt(5, 30, { left: 0, top: 0, width: 0, height: 0 }, COLS, ROWS)).toBeNull();
  });
});

describe("rebasePhoneCells — free cells kept per page", () => {
  it("leaves cells saved for this page height, and TASK-3302's scrolling-grid cells, as they are", () => {
    const same: PhoneIconCells = { cols: COLS, rows: ROWS, cells: { a: { row: 8, col: 1 } } };
    expect(rebasePhoneCells(same, ROWS)).toBe(same);
    const scrolling: PhoneIconCells = { cols: COLS, cells: { a: { row: 6, col: 3 } } };
    expect(rebasePhoneCells(scrolling, ROWS)).toBe(scrolling);
    expect(rebasePhoneCells(null, ROWS)).toBeNull();
  });

  it("keeps every icon on its page and its row on a taller screen", () => {
    const six: PhoneIconCells = { cols: COLS, rows: 6, cells: { a: { row: 0, col: 0 }, b: { row: 5, col: 3 }, c: { row: 7, col: 2 } } };
    expect(rebasePhoneCells(six, 7)).toEqual({ cols: COLS, rows: 7, cells: { a: { row: 0, col: 0 }, b: { row: 5, col: 3 }, c: { row: 8, col: 2 } } });
  });

  it("frees the cell of an icon whose row a shorter screen has no more", () => {
    const seven: PhoneIconCells = { cols: COLS, rows: 7, cells: { a: { row: 6, col: 0 }, b: { row: 8, col: 1 } } };
    expect(rebasePhoneCells(seven, 6)).toEqual({ cols: COLS, rows: 6, cells: { b: { row: 7, col: 1 } } });
  });

  it("round-trips through storage with the page height", () => {
    const value: PhoneIconCells = { cols: COLS, rows: ROWS, cells: { "desktop-files": { row: 9, col: 3 } } };
    expect(parsePhoneCells(JSON.stringify(value))).toEqual(value);
  });
});

describe("free placement across pages", () => {
  it("draws all apps page after page in the dense order, and moves an icon alone onto another page", () => {
    const list = ids(30);
    const layout = placePhoneIcons(list, null, COLS, dense(list));
    expect(phonePageOf(layout["desktop-app23"], ROWS)).toEqual({ page: 0, row: 5 });
    expect(phonePageOf(layout["desktop-app24"], ROWS)).toEqual({ page: 1, row: 0 });
    // Carried to page 2's bottom-right corner: alone there, the rest unmoved.
    const moved = dropPhoneIcon(layout, "desktop-app0", { row: 17, col: 3 });
    expect(phonePageOf(moved["desktop-app0"], ROWS)).toEqual({ page: 2, row: 5 });
    for (const id of list.slice(1)) expect(moved[id]).toEqual(layout[id]);
    expect(phonePageCount(moved, ROWS, null)).toBe(3);
    // Kept, it is placed there again on the next load.
    const again = placePhoneIcons(list, { cols: COLS, rows: ROWS, cells: moved }, COLS, dense(list));
    expect(again).toEqual(moved);
  });
});

describe("the swipe", () => {
  it("follows the finger inside the pages and gives a share of it past either end", () => {
    expect(rubberBand(200, 780)).toBe(200);
    expect(rubberBand(0, 780)).toBe(0);
    expect(rubberBand(-100, 780)).toBeCloseTo(-100 * PAGE_EDGE_RESISTANCE);
    expect(rubberBand(880, 780)).toBeCloseTo(780 + 100 * PAGE_EDGE_RESISTANCE);
    // One page: both ends at once.
    expect(rubberBand(50, 0)).toBeCloseTo(50 * PAGE_EDGE_RESISTANCE);
  });

  it("reads the finger's speed over the last moments only", () => {
    expect(swipeSpeed([])).toBe(0);
    expect(swipeSpeed([{ x: 100, t: 0 }])).toBe(0);
    expect(swipeSpeed([{ x: 300, t: 0 }, { x: 250, t: 50 }, { x: 200, t: 100 }])).toBeCloseTo(-1);
    // A fast start that ends in a crawl is no flick.
    expect(swipeSpeed([{ x: 390, t: 0 }, { x: 100, t: 100 }, { x: 98, t: 250 }, { x: 96, t: 300 }])).toBeCloseTo(-2 / 50, 3);
  });

  it("lands on the nearest page when let go slowly", () => {
    expect(snapPhonePage(150, 0, W, 3, 0)).toBe(0);
    expect(snapPhonePage(200, 0, W, 3, 0)).toBe(1);
    expect(snapPhonePage(W + 150, 0.1, W, 3, 1)).toBe(1);
    expect(snapPhonePage(W - 200, -0.1, W, 3, 1)).toBe(0);
  });

  it("turns the page for a flick, however short, in the flick's direction", () => {
    // Finger to the left (negative speed): the next page.
    expect(snapPhonePage(40, -PAGE_FLICK_SPEED, W, 3, 0)).toBe(1);
    // Finger to the right: the page before.
    expect(snapPhonePage(W - 40, 0.8, W, 3, 1)).toBe(0);
    // Dragged most of the way, then flicked back: back where it began.
    expect(snapPhonePage(300, 0.9, W, 3, 0)).toBe(0);
  });

  it("turns one page per swipe and never past the first or the last", () => {
    expect(snapPhonePage(2.6 * W, -2, W, 5, 0)).toBe(1);
    expect(snapPhonePage(-60, 1.5, W, 3, 0)).toBe(0);
    expect(snapPhonePage(2 * W + 80, -1.5, W, 3, 2)).toBe(2);
    expect(snapPhonePage(100, -1, W, 1, 0)).toBe(0);
    expect(snapPhonePage(100, -1, 0, 3, 0)).toBe(0);
  });

  it("snaps with the finger's momentum: a flick's snap starts at its speed, within bounds", () => {
    expect(snapDuration(0, 1)).toBe(0);
    // easeOutCubic starts at 3·d/T: 300 px left at 3 px/ms is a 300 ms snap.
    expect(snapDuration(300, 3)).toBe(300);
    expect(snapDuration(-300, -3)).toBe(300);
    expect(snapDuration(10, 3)).toBe(PAGE_SNAP_MIN_MS);
    expect(snapDuration(390, 0.1)).toBe(PAGE_SNAP_MAX_MS);
    expect(snapDuration(390, 0)).toBe(PAGE_SNAP_MAX_MS);
  });

  it("eases out from 0 to 1", () => {
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(1)).toBe(1);
    expect(easeOutCubic(2)).toBe(1);
    expect(easeOutCubic(0.5)).toBeCloseTo(0.875);
  });

  it("turns the page under a lifted icon held at the screen's side", () => {
    expect(edgeTurn(0, W)).toBe(-1);
    expect(edgeTurn(PAGE_EDGE_ZONE_PX, W)).toBe(-1);
    expect(edgeTurn(W / 2, W)).toBe(0);
    expect(edgeTurn(W - PAGE_EDGE_ZONE_PX, W)).toBe(1);
    expect(edgeTurn(W - 1, W)).toBe(1);
    expect(edgeTurn(10, 0)).toBe(0);
  });
});

describe("a drop on the phone on its side (landscape)", () => {
  // Upright: Files alone on page 2 (row 7 with six rows a page); Terminal is
  // an app only the upright home pages draw. On its side the grid is 8 wide.
  const upright: PhoneIconCells = {
    cols: COLS,
    rows: ROWS,
    cells: { "desktop-settings": { row: 0, col: 0 }, "desktop-files": { row: 7, col: 1 }, "desktop-terminal": { row: 9, col: 2 } },
  };

  it("keeps the stored page height and the cells of apps landscape does not draw", () => {
    // Landscape draws Settings and Files only; Settings is dragged to the second column.
    const landscape: IconLayout = { "desktop-settings": { row: 0, col: 1 }, "desktop-files": { row: 7, col: 1 } };
    const kept = homePages.landscapeCellsToStore(upright, landscape, 8);
    expect(kept).toEqual({
      cols: 8,
      rows: ROWS,
      cells: { "desktop-settings": { row: 0, col: 1 }, "desktop-files": { row: 7, col: 1 }, "desktop-terminal": { row: 9, col: 2 } },
    });
    // It round-trips through storage, and upright again every icon keeps its page.
    const parsed = parsePhoneCells(JSON.stringify(kept));
    expect(parsed?.rows).toBe(ROWS);
    const ids = ["desktop-settings", "desktop-files", "desktop-terminal"];
    const back = placePhoneIcons(ids, rebasePhoneCells(parsed, ROWS), COLS, dense(ids));
    expect(phonePageOf(back["desktop-files"], ROWS).page).toBe(1);
    expect(back["desktop-terminal"]).toEqual({ row: 9, col: 2 });
    // A later screen height still re-bases them per page.
    expect(rebasePhoneCells(parsed, 7)?.cells["desktop-files"]).toEqual({ row: 8, col: 1 });
  });

  it("writes what landscape drew over a stale stored cell, and no rows where none were stored", () => {
    const kept = homePages.landscapeCellsToStore({ cols: COLS, cells: { a: { row: 3, col: 0 } } }, { a: { row: 0, col: 5 } }, 8);
    expect(kept).toEqual({ cols: 8, cells: { a: { row: 0, col: 5 } } });
    expect(homePages.landscapeCellsToStore(null, { a: { row: 0, col: 0 } }, 8)).toEqual({ cols: 8, cells: { a: { row: 0, col: 0 } } });
  });

  const shared = (layout: IconLayout) => {
    const keys = Object.values(layout).map((c) => `${c.row}:${c.col}`);
    return keys.length - new Set(keys).size;
  };

  it("swaps when a landscape icon is dropped on the cell of an app landscape does not draw: portrait, landscape, portrait", () => {
    // On its side the grid draws Settings and Files; Files is dragged onto the
    // empty-looking cell where Terminal (upright only) stands on page 2.
    const landscapeIds = ["desktop-settings", "desktop-files"];
    const drawn = placePhoneIcons(landscapeIds, upright, 8, dense(landscapeIds));
    const dropped = dropPhoneIcon(drawn, "desktop-files", { row: 9, col: 2 });
    const kept = homePages.landscapeCellsToStore(upright, dropped, 8);
    expect(shared(kept.cells)).toBe(0);
    // Files takes the cell, Terminal takes Files' previous cell — a swap, on the same page.
    expect(kept.cells["desktop-files"]).toEqual({ row: 9, col: 2 });
    expect(kept.cells["desktop-terminal"]).toEqual({ row: 7, col: 1 });
    // Upright again every icon stands where it was stored, none moved elsewhere.
    const ids = ["desktop-settings", "desktop-files", "desktop-terminal"];
    const back = placePhoneIcons(ids, rebasePhoneCells(parsePhoneCells(JSON.stringify(kept)), ROWS), COLS, dense(ids));
    expect(shared(back)).toBe(0);
    expect(back).toEqual({ "desktop-settings": { row: 0, col: 0 }, "desktop-files": { row: 9, col: 2 }, "desktop-terminal": { row: 7, col: 1 } });
  });

  it("leaves the displaced app no cell when the dropped icon had none stored: upright it takes the first free cell", () => {
    const stored: PhoneIconCells = { cols: COLS, rows: ROWS, cells: { "desktop-settings": { row: 0, col: 0 }, "desktop-terminal": { row: 9, col: 2 } } };
    const kept = homePages.landscapeCellsToStore(stored, { "desktop-settings": { row: 0, col: 0 }, "desktop-files": { row: 9, col: 2 } }, 8);
    expect(kept.cells).toEqual({ "desktop-settings": { row: 0, col: 0 }, "desktop-files": { row: 9, col: 2 } });
    const ids = ["desktop-settings", "desktop-files", "desktop-terminal"];
    const back = placePhoneIcons(ids, rebasePhoneCells(parsePhoneCells(JSON.stringify(kept)), ROWS), COLS, dense(ids));
    expect(shared(back)).toBe(0);
    expect(back["desktop-terminal"]).toEqual({ row: 0, col: 1 });
  });

  it("keeps the upright-only app's cell when landscape placed a new app on it by itself and the user dragged another icon", () => {
    // Upright: Terminal (drawn upright only) holds the first row's second cell.
    const stored: PhoneIconCells = { cols: COLS, rows: ROWS, cells: { "desktop-settings": { row: 0, col: 0 }, "desktop-terminal": { row: 0, col: 1 }, "desktop-files": { row: 7, col: 1 } } };
    // On its side a newly installed app with no cell is placed in the first free
    // cell — Terminal's, which landscape does not draw.
    const landscapeIds = ["desktop-settings", "desktop-files", "desktop-new"];
    const drawn = placePhoneIcons(landscapeIds, stored, 8, dense(landscapeIds));
    expect(drawn["desktop-new"]).toEqual({ row: 0, col: 1 });
    // The user drags a DIFFERENT icon: Settings to the third row's last upright column.
    const moved = dropPhoneIcon(drawn, "desktop-settings", { row: 2, col: 3 });
    const kept = homePages.landscapeCellsToStore(stored, moved, 8, "desktop-settings");
    expect(shared(kept.cells)).toBe(0);
    expect(kept.cells["desktop-terminal"]).toEqual({ row: 0, col: 1 });
    expect(kept.cells["desktop-settings"]).toEqual({ row: 2, col: 3 });
    expect(kept.cells).not.toHaveProperty("desktop-new");
    // Upright again: Terminal is where it was, the new app takes a free cell, nothing shared.
    const ids = ["desktop-settings", "desktop-terminal", "desktop-files", "desktop-new"];
    const back = placePhoneIcons(ids, rebasePhoneCells(parsePhoneCells(JSON.stringify(kept)), ROWS), COLS, dense(ids));
    expect(shared(back)).toBe(0);
    expect(back["desktop-terminal"]).toEqual({ row: 0, col: 1 });
    expect(back["desktop-settings"]).toEqual({ row: 2, col: 3 });
    expect(back["desktop-files"]).toEqual({ row: 7, col: 1 });
    expect(back["desktop-new"]).toEqual({ row: 0, col: 0 });
  });

  it("still lets the icon the user dropped there displace the upright-only app (a swap)", () => {
    const landscapeIds = ["desktop-settings", "desktop-files"];
    const drawn = placePhoneIcons(landscapeIds, upright, 8, dense(landscapeIds));
    const kept = homePages.landscapeCellsToStore(upright, dropPhoneIcon(drawn, "desktop-files", { row: 9, col: 2 }), 8, "desktop-files");
    expect(shared(kept.cells)).toBe(0);
    expect(kept.cells["desktop-files"]).toEqual({ row: 9, col: 2 });
    expect(kept.cells["desktop-terminal"]).toEqual({ row: 7, col: 1 });
  });

  it("stores a column count that covers a kept cell right of a narrower grid's edge", () => {
    // Upright (4 wide) Terminal stands in the last column; on its side the grid is only 3 wide.
    const stored: PhoneIconCells = { cols: COLS, rows: ROWS, cells: { "desktop-settings": { row: 0, col: 0 }, "desktop-terminal": { row: 1, col: COLS - 1 } } };
    const kept = homePages.landscapeCellsToStore(stored, { "desktop-settings": { row: 0, col: 1 } }, COLS - 1, "desktop-settings");
    expect(kept.cells["desktop-terminal"]).toEqual({ row: 1, col: COLS - 1 });
    expect(kept.cols).toBeGreaterThan(COLS - 1);
    // So the write is not rejected: it parses back whole.
    expect(parsePhoneCells(JSON.stringify(kept))?.cells).toEqual(kept.cells);
  });
});
