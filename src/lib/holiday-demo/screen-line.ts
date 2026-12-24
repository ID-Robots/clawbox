"use client";

/**
 * The pretend box's screen (TASK-3907): a small desktop with a browser on it,
 * drawn on a canvas and spoken over the real viewer's own protocol (RFB 3.8,
 * raw pictures), so that Remote Desktop and the Agent Browser run their real
 * code against it: connect, type, click, paste, copy, change the size, drop.
 * The pretend browser answers (browser-box.ts) move the same `machine`.
 */

interface Page { title: string; address: string; heading: string; lines: string[]; links: { words: string; to: string }[]; field?: boolean }

const PAGES = (bg: boolean): Record<string, Page> => ({
  start: { title: bg ? "Начало" : "Start", address: "www.google.com", heading: bg ? "Какво търсиш?" : "What are you looking for?", lines: [], field: true, links: [{ words: bg ? "Времето днес" : "Today's weather", to: "weather" }, { words: bg ? "Календар на градината" : "Garden calendar", to: "garden" }, { words: bg ? "Рецепти за зимата" : "Winter recipes", to: "recipes" }] },
  weather: { title: bg ? "Времето днес" : "Today's weather", address: "weather.example/today", heading: bg ? "Ясно, 4 градуса" : "Clear, 4 degrees", lines: bg ? ["Вечерта слаб вятър от запад.", "Утре: облачно, без валежи.", "Нощна температура: минус 2."] : ["A light wind from the west in the evening.", "Tomorrow: cloudy, no rain.", "At night: minus 2."], links: [{ words: bg ? "Назад" : "Back", to: "start" }] },
  garden: { title: bg ? "Календар на градината" : "Garden calendar", address: "garden.example/january", heading: bg ? "Какво се сее през януари" : "What to sow in January", lines: bg ? ["Люти чушки и патладжан: на топло, край прозореца.", "Праз и лук: в сандъче.", "Навън почвата още е студена. Изчакай до март."] : ["Chillies and aubergine: indoors, by a window.", "Leeks and onions: in a tray.", "Outside the soil is still cold. Wait until March."], links: [{ words: bg ? "Назад" : "Back", to: "start" }, { words: bg ? "Рецепти за зимата" : "Winter recipes", to: "recipes" }] },
  recipes: { title: bg ? "Рецепти за зимата" : "Winter recipes", address: "kitchen.example/winter", heading: bg ? "Супа от печена тиква" : "Roast pumpkin soup", lines: bg ? ["Половин тиква, една глава лук, литър бульон.", "Печи тиквата 40 минути на 200 градуса.", "Пасирай всичко и добави лъжица сметана."] : ["Half a pumpkin, one onion, a litre of stock.", "Roast the pumpkin for 40 minutes at 200 degrees.", "Blend it all and add a spoon of cream."], links: [{ words: bg ? "Назад" : "Back", to: "start" }] },
});

/** One screen a page: what the pretend box's browser and its viewer share. */
export const machine = {
  open: false, page: "start", typed: "", asked: "", clipboard: "", width: 1280, height: 720, bg: false, away: false,
  lines: new Set<ScreenLine>(),
  /** Something on it changed: whoever is looking gets a new picture. */
  changed() { for (const line of this.lines) line.show(); },
  /** The box's screen stops: everyone looking loses it. */
  drop() { for (const line of [...this.lines]) line.fall(); },
};

type Spot = { x: number; y: number; w: number; h: number; go: () => void };
let spots: Spot[] = [];

function draw(canvas: HTMLCanvasElement) {
  const { width: W, height: H, bg } = machine;
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  const c = canvas.getContext("2d", { willReadFrequently: true });
  if (!c) return null;
  spots = [];
  const sky = c.createLinearGradient(0, 0, W, H);
  sky.addColorStop(0, "#1d3a4c"); sky.addColorStop(0.55, "#2f6b6a"); sky.addColorStop(1, "#7a9a6d");
  c.fillStyle = sky; c.fillRect(0, 0, W, H);
  c.fillStyle = "#12232c"; c.fillRect(0, H - 34, W, 34);
  c.textBaseline = "middle";
  const text = (words: string, x: number, y: number, font: string, colour: string, most?: number) => { c.font = `${font} "DejaVu Sans", "Noto Sans", sans-serif`; c.fillStyle = colour; c.fillText(words, x, y, most); };
  const box = (x: number, y: number, w: number, h: number, r: number, colour: string) => { c.fillStyle = colour; c.beginPath(); c.roundRect(x, y, w, h, r); c.fill(); };
  text(bg ? "Екранът на кутията" : "The box's screen", 16, H - 16, "13px", "#cfe0e2");
  const hour = new Date().toLocaleTimeString(bg ? "bg-BG" : "en-GB", { hour: "2-digit", minute: "2-digit" });
  text(hour, W - 60, H - 16, "13px", "#cfe0e2");
  if (!machine.open) return c;

  const pages = PAGES(bg);
  const page = pages[machine.page] ?? pages.start;
  const x = 48, y = 34, w = W - 96, h = H - 96;
  box(x, y, w, h, 10, "#dfe4e8");
  box(x + 12, y + 8, 220, 34, 8, "#ffffff"); text(machine.asked && machine.page === "start" ? machine.asked : page.title, x + 28, y + 25, "13px", "#24303a", 190);
  box(x, y + 40, w, 44, 0, "#ffffff");
  text("‹", x + 20, y + 61, "22px", machine.page === "start" && !machine.asked ? "#a9b4bc" : "#24303a");
  spots.push({ x: x + 8, y: y + 44, w: 34, h: 36, go: () => { machine.page = "start"; machine.asked = ""; machine.typed = ""; } });
  box(x + 52, y + 47, w - 72, 30, 15, "#edf0f3");
  text(machine.asked ? `www.google.com/search?q=${machine.asked}` : page.address, x + 70, y + 62, "13px", "#24303a", w - 110);
  c.fillStyle = "#ffffff"; c.fillRect(x, y + 84, w, h - 94); box(x, y + h - 20, w, 20, 10, "#ffffff");
  const left = x + Math.max(40, (w - 720) / 2);
  let at = y + 150;
  if (machine.page === "start" && machine.asked) {
    text(bg ? `Намерено за „${machine.asked}“` : `Found for “${machine.asked}”`, left, at, "600 24px", "#1b252d", w - 120);
    at += 48;
    for (const [id, one] of Object.entries(pages)) {
      if (id === "start") continue;
      text(one.heading, left, at, "600 17px", "#1a56b8", w - 120); text(one.address, left, at + 22, "13px", "#4f6a52");
      spots.push({ x: left - 8, y: at - 14, w: 640, h: 48, go: () => { machine.page = id; machine.asked = ""; } });
      at += 66;
    }
    return c;
  }
  text(page.heading, left, at, "600 28px", "#1b252d", w - 120);
  at += 48;
  if (page.field) {
    box(left, at - 8, 620, 46, 23, "#edf0f3"); box(left + 2, at - 6, 616, 42, 21, "#ffffff");
    text(machine.typed || (bg ? "Пиши тук и натисни Enter" : "Type here and press Enter"), left + 22, at + 15, "16px", machine.typed ? "#1b252d" : "#6b7780", 570);
    if (machine.typed) { c.font = '16px "DejaVu Sans", "Noto Sans", sans-serif'; c.fillStyle = "#1b252d"; c.fillRect(left + 24 + Math.min(570, c.measureText(machine.typed).width), at + 4, 2, 22); }
    at += 84;
  }
  for (const line of page.lines) { text(line, left, at, "17px", "#33424d", w - 120); at += 32; }
  at += 16;
  for (const link of page.links) {
    c.font = '600 15px "DejaVu Sans", "Noto Sans", sans-serif';
    const wide = c.measureText(link.words).width + 32;
    box(left, at - 18, wide, 38, 19, "#e3ecfb"); text(link.words, left + 16, at + 1, "600 15px", "#1a4fa8");
    spots.push({ x: left, y: at - 18, w: wide, h: 38, go: () => { machine.page = link.to; machine.typed = ""; machine.asked = ""; } });
    at += 50;
  }
  return c;
}

const CTRL = [0xffe3, 0xffe4, 0xffe7, 0xffe8];

/** What the viewer takes for its WebSocket. */
export class ScreenLine {
  static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSING = 2; static readonly CLOSED = 3;
  readonly url: string;
  readyState = 0;
  binaryType = "arraybuffer";
  protocol = ""; extensions = ""; bufferedAmount = 0;
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;

  private stage: "version" | "security" | "init" | "on" = "version";
  private got: number[] = [];
  private wanted = false;
  private size = "";
  private last: Uint32Array | null = null;
  private held = new Set<number>();
  private pressed = false;
  private readonly canvas = document.createElement("canvas");

  constructor(url: string) {
    this.url = url;
    setTimeout(() => {
      if (this.readyState !== 0) return;
      if (machine.away) { this.fall(); return; }
      this.readyState = 1;
      machine.lines.add(this);
      this.onopen?.(new Event("open"));
      this.say(new TextEncoder().encode("RFB 003.008\n"));
    }, 350);
  }

  addEventListener() {}
  removeEventListener() {}
  dispatchEvent() { return true; }

  private say(bytes: Uint8Array) {
    const copy = bytes.slice();
    setTimeout(() => { if (this.readyState === 1) this.onmessage?.(new MessageEvent("message", { data: copy.buffer })); }, 0);
  }

  close() {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    machine.lines.delete(this);
    setTimeout(() => this.onclose?.(new CloseEvent("close", { code: 1000, wasClean: true })), 0);
  }

  /** The line is cut from the box's side. */
  fall() {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    machine.lines.delete(this);
    this.onclose?.(new CloseEvent("close", { code: 1006, wasClean: false }));
  }

  send(data: ArrayBuffer | ArrayBufferView | string) {
    if (typeof data === "string") return;
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    for (const one of bytes) this.got.push(one);
    while (this.read()) { /* one message after another */ }
  }

  private take(count: number) { return this.got.splice(0, count); }

  private read(): boolean {
    const got = this.got;
    if (this.stage === "version") {
      if (got.length < 12) return false;
      this.take(12); this.stage = "security";
      this.say(Uint8Array.of(1, 1));
      return true;
    }
    if (this.stage === "security") {
      if (!got.length) return false;
      this.take(1); this.stage = "init";
      this.say(Uint8Array.of(0, 0, 0, 0));
      return true;
    }
    if (this.stage === "init") {
      if (!got.length) return false;
      this.take(1); this.stage = "on";
      const name = new TextEncoder().encode("clawbox");
      const { width: w, height: h } = machine;
      this.size = `${w}x${h}`;
      this.say(Uint8Array.of(w >> 8, w & 255, h >> 8, h & 255, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16, 0, 0, 0, 0, 0, 0, name.length, ...name));
      return true;
    }
    if (!got.length) return false;
    const short = (at: number) => (got[at] << 8) | got[at + 1];
    const long = (at: number) => ((got[at] << 24) | (got[at + 1] << 16) | (got[at + 2] << 8) | got[at + 3]) >>> 0;
    const need = (count: number) => got.length >= count;
    switch (got[0]) {
      case 0: if (!need(20)) return false; this.take(20); return true;
      case 2: { if (!need(4)) return false; const all = 4 + 4 * short(2); if (!need(all)) return false; this.take(all); return true; }
      case 3: {
        if (!need(10)) return false;
        const again = got[1] === 1;
        this.take(10);
        this.wanted = true;
        if (!again) this.last = null;
        this.show();
        return true;
      }
      case 4: { if (!need(8)) return false; const down = got[1] === 1; const key = long(4); this.take(8); this.key(key, down); return true; }
      case 5: { if (!need(6)) return false; const mask = got[1]; const x = short(2); const y = short(4); this.take(6); this.point(mask, x, y); return true; }
      case 6: { if (!need(8)) return false; const said = long(4) | 0; const all = 8 + Math.abs(said); if (!need(all)) return false; this.take(all); return true; }
      default: this.got = []; return false;
    }
  }

  private point(mask: number, x: number, y: number) {
    const down = (mask & 1) === 1;
    if (down && !this.pressed) {
      const spot = [...spots].reverse().find((one) => x >= one.x && x <= one.x + one.w && y >= one.y && y <= one.y + one.h);
      if (spot) { spot.go(); machine.changed(); }
    }
    this.pressed = down;
  }

  private key(sym: number, down: boolean) {
    if (CTRL.includes(sym)) { if (down) this.held.add(sym); else this.held.delete(sym); return; }
    if (!down || !machine.open) return;
    if (this.held.size) {
      if (sym === 0x76 || sym === 0x56) { machine.typed = (machine.typed + machine.clipboard.replace(/\s+/g, " ")).slice(0, 300); machine.changed(); }
      if (sym === 0x63 || sym === 0x43) { machine.clipboard = machine.typed || PAGES(machine.bg)[machine.page].address; this.say(Uint8Array.of(3, 0, 0, 0, 0, 0, 0, 1, 42)); }
      return;
    }
    if (machine.page !== "start" || machine.asked) return;
    if (sym === 0xff08) machine.typed = machine.typed.slice(0, -1);
    else if (sym === 0xff0d) { machine.asked = machine.typed.trim(); machine.typed = ""; }
    else if (sym >= 0x01000000) machine.typed += String.fromCodePoint(sym - 0x01000000);
    else if (sym >= 0x20 && sym <= 0xff) machine.typed += String.fromCharCode(sym);
    else return;
    machine.changed();
  }

  /** A new picture, when one was asked for and something is different: only the lines that changed. */
  show() {
    if (!this.wanted || this.stage !== "on" || this.readyState !== 1) return;
    const { width: w, height: h } = machine;
    const c = draw(this.canvas);
    if (!c) return;
    const parts: Uint8Array[] = [];
    let rects = 0;
    if (this.size !== `${w}x${h}`) {
      this.size = `${w}x${h}`; this.last = null; rects++;
      parts.push(Uint8Array.of(0, 0, 0, 0, w >> 8, w & 255, h >> 8, h & 255, 255, 255, 255, 33));
    }
    const pixels = c.getImageData(0, 0, w, h);
    const now = new Uint32Array(pixels.data.buffer);
    let first = 0, end = h;
    if (this.last) {
      const same = (row: number) => { for (let i = row * w; i < (row + 1) * w; i++) if (now[i] !== this.last![i]) return false; return true; };
      while (first < h && same(first)) first++;
      if (first === h && !rects) return;
      while (end > first && same(end - 1)) end--;
    }
    if (end > first) {
      const tall = end - first; rects++;
      parts.push(Uint8Array.of(0, 0, first >> 8, first & 255, w >> 8, w & 255, tall >> 8, tall & 255, 0, 0, 0, 0), new Uint8Array(pixels.data.buffer, first * w * 4, tall * w * 4));
    }
    this.last = now; this.wanted = false;
    const all = new Uint8Array(4 + parts.reduce((sum, part) => sum + part.length, 0));
    all[3] = rects;
    let at = 4;
    for (const part of parts) { all.set(part, at); at += part.length; }
    this.say(all);
  }
}
