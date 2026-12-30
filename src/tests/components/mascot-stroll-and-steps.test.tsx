// What the mascot costs on the main thread — the desktop performance pass,
// round 2.
//
//   - Standing and sleeping are still pictures: nothing runs but a blink about
//     every ten seconds, with the chat open too (TASK-4068).
//   - A walk's end is the walking picture's end, however it ends (TASK-4068).
//   - A stroll is a Web Animation the compositor runs, not a 60 Hz frame loop.
//     It is built from the stroll's own formula, every interrupt leaves the
//     body where the animation's clock has it, and anything that needs the
//     frames (a resize, a turn, a pet's bubble) hands the stroll to them at the
//     time the animation had reached. jsdom has no Web Animations, so these
//     suites stand one in; mascot-position-save.test.tsx covers the frames.
//   - The context menu draws no backdrop blur under its opaque fill.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@/tests/helpers/test-utils";
import Mascot, { WALK_KEYFRAMES, walkKeyframes, walkXAt, type WalkPlan } from "@/components/Mascot";

vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (k: string) => k, locale: "en", localeResolved: true }) }));
vi.mock("@/lib/mascot-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/mascot-client")>("@/lib/mascot-client");
  const { neutral } = await import("@/lib/mascot-packs/neutral");
  return {
    ...actual,
    fetchUserName: () => Promise.resolve(null),
    initialPhraseSet: () => neutral,
    fetchPhraseSet: async () => neutral,
  };
});

// A working cache, with every write and flush on the record. Plain functions,
// not vi.fn(): the suite's `mockReset` would strip a vi.fn()'s implementation.
const kvState = vi.hoisted(() => ({
  store: new Map<string, string>(),
  sets: [] as { key: string; value: string }[],
  flushes: 0,
}));
vi.mock("@/lib/client-kv", () => ({
  get: (k: string) => kvState.store.get(k) ?? null,
  getJSON: (k: string) => {
    const raw = kvState.store.get(k);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  },
  set: (k: string, v: string) => { kvState.store.set(k, v); kvState.sets.push({ key: k, value: v }); },
  setJSON: (k: string, v: unknown) => {
    const value = JSON.stringify(v);
    kvState.store.set(k, value);
    kvState.sets.push({ key: k, value });
  },
  remove: (k: string) => { kvState.store.delete(k); },
  flush: () => { kvState.flushes++; },
}));

const POS_KEY = "clawbox-crab-pos";
const posWrites = () => kvState.sets.filter((s) => s.key === POS_KEY).map((s) => JSON.parse(s.value).x as number);

// requestAnimationFrame by hand. Ids far above the fake timers' own: the
// mascot clears a walk with `clearInterval` as well as `cancelAnimationFrame`.
const frames = new Map<number, FrameRequestCallback>();
let nextFrameId = 1_000_000;
function runFrame(now: number) {
  const due = [...frames.values()];
  frames.clear();
  act(() => { for (const cb of due) cb(now); });
}

function installMatchMedia() {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
    onchange: null,
  })) as unknown as typeof window.matchMedia;
}

let clock = 0;

/** Pick the n-th action of MASCOT_ACTIONS: waddle 1, idle 4 of 5. */
const ACTION_SHARE = { waddle: 0, idle: 0.5 } as const;

beforeEach(() => {
  kvState.store.clear();
  kvState.sets.length = 0;
  kvState.flushes = 0;
  kvState.store.set(POS_KEY, JSON.stringify({ x: 85 }));
  frames.clear();
  installMatchMedia();
  // The pets route is unreachable: the crab, at once.
  vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextFrameId++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  clock = 10_000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  // Every random pick lands on the first choice: the action is a walk, of the
  // shortest distance, to the left, and the next action comes soonest.
  vi.spyOn(Math, "random").mockReturnValue(ACTION_SHARE.waddle);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as { animate?: unknown }).animate;
});

async function mount(props: Parameters<typeof Mascot>[0] = {}) {
  const view = render(<Mascot {...props} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  return view;
}

function advance(ms: number) {
  act(() => { clock += ms; vi.advanceTimersByTime(ms); });
}

/** Advance in small slices, so each timer that fires reads its own time. */
function advanceStepwise(ms: number, slice = 10) {
  for (let done = 0; done < ms; done += slice) advance(Math.min(slice, ms - done));
}

function root(container: HTMLElement) {
  return container.querySelector("[data-mascot]") as HTMLElement | null;
}

/** The x (in vw) the root's own style draws it at. */
function drawnX(container: HTMLElement): number {
  const m = /translateX\(calc\(([\d.]+)vw/.exec(root(container)?.style.transform ?? "");
  if (!m) throw new Error(`no x in ${root(container)?.style.transform}`);
  return Number(m[1]);
}

// ── A stand-in for Web Animations: what the stroll asks the compositor for ──

class FakeAnimation {
  currentTime: number | null = 0;
  startTime: number | null;
  cancelled = false;
  onfinish: (() => void) | null = null;
  constructor(public keyframes: Keyframe[], public options: KeyframeAnimationOptions, public target: HTMLElement) {
    this.startTime = clock;
  }
  cancel() { this.cancelled = true; }
  /** The browser reaching the end: the clock at the duration, then `finish`. */
  finish() {
    this.currentTime = Number(this.options.duration);
    act(() => { this.onfinish?.(); });
  }
}

let animations: FakeAnimation[] = [];
function installAnimate() {
  animations = [];
  (HTMLElement.prototype as unknown as { animate: (k: Keyframe[], o: KeyframeAnimationOptions) => unknown }).animate = function (this: HTMLElement, k, o) {
    const a = new FakeAnimation(k, o, this);
    animations.push(a);
    return a;
  };
}

/**
 * The stroll the compositor is drawing now. (A fresh page runs two action
 * timers, at 1 s and 2 s — the unfreeze and the mount each arm one — so the
 * first stroll is stopped and a second started from where it stood.)
 */
function liveStroll(): FakeAnimation {
  const live = animations.filter((a) => !a.cancelled);
  expect(live).toHaveLength(1);
  return live[0];
}

/** The x (vw) a keyframe draws. */
const keyframeX = (k: Keyframe) => Number(/translateX\(calc\(([-\d.e]+)vw/.exec(String(k.transform))![1]);

const CRAB_LANE = { min: 5, max: 88 };
/** The first stroll of a fresh page in this suite: 90 px to the left, the 2.5 s floor. */
const firstStroll = (): WalkPlan => ({ startX: 85, target: 85 - (90 / window.innerWidth) * 100, ms: 2500 });

describe("a stroll the compositor draws", () => {
  beforeEach(() => { installAnimate(); });

  it("is one Web Animation through the stroll's own formula, with no frame loop", async () => {
    const { container } = await mount();
    const before = root(container)!.style.transform;
    advance(2000);

    const anim = liveStroll();
    expect(anim.target).toBe(root(container));
    expect(frames.size).toBe(0);
    expect(anim.options).toMatchObject({ duration: 2500, easing: "linear", fill: "forwards" });

    const plan = firstStroll();
    expect(anim.keyframes.length).toBeGreaterThanOrEqual(WALK_KEYFRAMES + 1);
    expect(anim.keyframes[0].offset).toBe(0);
    expect(anim.keyframes.at(-1)!.offset).toBe(1);
    for (const k of anim.keyframes) {
      expect(keyframeX(k)).toBeCloseTo(walkXAt(CRAB_LANE, plan, Number(k.offset) * plan.ms), 9);
      // Facing the way it walks, standing on its floor.
      expect(String(k.transform)).toMatch(/translateY\(0\.00px\) scaleX\(-1\)$/);
    }
    // The element's own style is untouched while the animation draws it…
    advance(1000);
    expect(root(container)!.style.transform).toBe(before.replace("scaleX(1)", "scaleX(-1)"));
    expect(posWrites()).toEqual([]);
  });

  it("ends on its target, written into the element, and is stored once it settles", async () => {
    const { container } = await mount();
    advance(2000);
    const anim = liveStroll();
    anim.finish();

    expect(anim.cancelled).toBe(true);
    expect(drawnX(container)).toBeCloseTo(firstStroll().target, 9);
    expect(frames.size).toBe(0);
    advance(2000);
    expect(posWrites()).toHaveLength(1);
    expect(posWrites()[0]).toBeCloseTo(firstStroll().target, 9);
  });

  it("is not stored while it is still under way", async () => {
    await mount();
    advance(2000);
    // Longer than a settle period: the stroll is still moving.
    advance(1500);
    advance(900);
    expect(posWrites()).toEqual([]);
  });

  it("leaves the body where the animation's clock has it when it is grabbed", async () => {
    const { container } = await mount();
    advance(2000);
    const anim = liveStroll();
    anim.currentTime = 1250;

    fireEvent.pointerDown(root(container)!, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    expect(anim.cancelled).toBe(true);
    // Half-way through the time is half-way along the curve.
    const plan = firstStroll();
    expect(drawnX(container)).toBeCloseTo((plan.startX + plan.target) / 2, 9);
    expect(frames.size).toBe(0);
  });

  it("stops where it is when the chat opens", async () => {
    const view = await mount();
    advance(2000);
    const anim = liveStroll();
    anim.currentTime = 600;
    view.rerender(<Mascot frozen />);
    expect(anim.cancelled).toBe(true);
    expect(drawnX(view.container)).toBeCloseTo(walkXAt(CRAB_LANE, firstStroll(), 600), 9);
    advance(2000);
    expect(posWrites()).toHaveLength(1);
    expect(posWrites()[0]).toBeCloseTo(walkXAt(CRAB_LANE, firstStroll(), 600), 9);
  });

  it("is stored at once — and sent — when the page goes away in the middle of it", async () => {
    await mount();
    advance(2000);
    liveStroll().currentTime = 1000;

    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(posWrites()).toHaveLength(1);
    expect(posWrites()[0]).toBeCloseTo(walkXAt(CRAB_LANE, firstStroll(), 1000), 9);
    expect(kvState.flushes).toBe(1);
  });

  it("is stored when the mascot unmounts in the middle of it", async () => {
    const { unmount } = await mount();
    advance(2000);
    liveStroll().currentTime = 800;
    unmount();
    expect(posWrites()).toHaveLength(1);
    expect(posWrites()[0]).toBeCloseTo(walkXAt(CRAB_LANE, firstStroll(), 800), 9);
  });

  it("tells a keyboard tap where the body is now, not where the stroll began", async () => {
    const onTap = vi.fn();
    const { container } = await mount({ onTap });
    advance(2000);
    liveStroll().currentTime = 2000;
    fireEvent.keyDown(root(container)!, { key: "Enter" });
    expect(onTap).toHaveBeenCalledTimes(1);
    expect(onTap.mock.calls[0][0]).toBeCloseTo(walkXAt(CRAB_LANE, firstStroll(), 2000), 9);
  });

  it("is handed to the frames on a resize, and they carry it on from the animation's own clock", async () => {
    const { container } = await mount();
    advance(2000);
    const anim = liveStroll();
    const plan = firstStroll();
    expect(anim.startTime).toBe(12_000);
    anim.currentTime = 1000;

    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(anim.cancelled).toBe(true);
    expect(drawnX(container)).toBeCloseTo(walkXAt(CRAB_LANE, plan, 1000), 9);
    expect(frames.size).toBe(1);

    // A frame's timestamp is on the animation's timeline: 1.5 s in.
    runFrame(12_000 + 1500);
    expect(drawnX(container)).toBeCloseTo(walkXAt(CRAB_LANE, plan, 1500), 9);
    for (let t = 1516; t <= 2600; t += 16) runFrame(12_000 + t);
    expect(frames.size).toBe(0);
    expect(drawnX(container)).toBeCloseTo(plan.target, 9);
    // And a further resize, with nothing animated, hands nothing over.
    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(frames.size).toBe(0);
  });
});

describe("a pet's stroll", () => {
  beforeEach(() => { installAnimate(); });

  it("goes on as frames once its bubble is up — only the frames keep the bubble on screen", async () => {
    const bar = document.createElement("div");
    bar.setAttribute("data-mascot-ground", "");
    bar.getBoundingClientRect = () => ({
      top: 700, bottom: 756, left: 0, right: 1000, width: 1000, height: 56, x: 0, y: 700, toJSON: () => ({}),
    }) as DOMRect;
    document.body.appendChild(bar);
    try {
      vi.stubGlobal("fetch", (url: string) => String(url).startsWith("/setup-api/pets")
        ? Promise.resolve({ ok: true, json: () => Promise.resolve({ supported: true, edition: "hermes", enabled: true, active: {
          slug: "boba", displayName: "Boba", submittedBy: "railly", revision: "123:456",
          frameW: 192, frameH: 208, cols: 8, rows: 9, framesPerState: 6, loopMs: 1100,
        } }) } as Response)
        : Promise.reject(new TypeError("offline")));
      const { invalidatePetStatus } = await import("@/lib/pet-client");
      invalidatePetStatus();
      const { container } = await mount();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(container.querySelector("[data-pet]")).not.toBeNull();

      advance(2000);
      const hit = container.querySelector("[data-mascot-hit]") as HTMLElement;
      const live = () => animations.filter((a) => !a.cancelled);
      if (!container.querySelector('[data-speech="1"]')) {
        // Not speaking yet: the compositor has the stroll. Make it speak.
        expect(live()).toHaveLength(1);
        live()[0].currentTime = 900;
        fireEvent.keyDown(root(container)!, { key: "Enter" });
      }
      expect(container.querySelector('[data-speech="1"]')).not.toBeNull();
      expect(animations.length).toBeGreaterThanOrEqual(1);
      expect(live()).toHaveLength(0);
      expect(frames.size).toBeGreaterThanOrEqual(1);
      expect(hit).toBeTruthy();
    } finally {
      bar.remove();
    }
  });
});

// ── TASK-4068: standing is still, and a walk's end is the walking picture's end ──

/** The bundled crab as the device describes it: six frames in every row. */
const CRAB_PET = {
  slug: "vibrant-clawd", displayName: "ClawBox crab", submittedBy: "ID-Robots", revision: "1:1", brand: true,
  frameW: 192, frameH: 208, cols: 8, rows: 9, framesPerState: 6, loopMs: 1100, sleepFrames: [0, 1, 2],
};

/** A shelf to stand on, `width` px wide, and the crab drawn from its sheet. */
async function mountPet(props: Parameters<typeof Mascot>[0] = {}, pet: typeof CRAB_PET = CRAB_PET) {
  const bar = document.createElement("div");
  bar.setAttribute("data-mascot-ground", "");
  const shelf = { width: 1000 };
  bar.getBoundingClientRect = () => ({
    top: 700, bottom: 756, left: 0, right: shelf.width, width: shelf.width, height: 56, x: 0, y: 700, toJSON: () => ({}),
  }) as DOMRect;
  document.body.appendChild(bar);
  vi.stubGlobal("fetch", (url: string) => String(url).startsWith("/setup-api/pets")
    ? Promise.resolve({ ok: true, json: () => Promise.resolve({ supported: true, edition: "openclaw", placeholder: "crab", enabled: false, active: pet }) } as Response)
    : Promise.reject(new TypeError("offline")));
  const { invalidatePetStatus } = await import("@/lib/pet-client");
  invalidatePetStatus();
  const view = await mount(props);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(view.container.querySelector("[data-pet]")).not.toBeNull();
  return { ...view, shelf };
}
afterEach(async () => {
  document.querySelectorAll("[data-mascot-ground]").forEach((el) => el.remove());
  (await import("@/lib/pet-client")).invalidatePetStatus();
});

/** Is the walking picture on: the crab's waddle, or one of the sheet's running rows (1, 2). */
function walkingPicture(container: HTMLElement): boolean {
  const row = container.querySelector("[data-pet]")?.getAttribute("data-pet-row");
  return row === "1" || row === "2" || root(container)!.outerHTML.includes("mascot-waddle");
}

/** The picture without its shut eyes: the one part a standing mascot may change. */
function withoutEyes(picture: string): string {
  return picture.replace(/<div data-pet-blink[^>]*><\/div>|<img data-crab-blink[^>]*>/, "");
}

/** Everything the mascot shows over `ms`, looked at every 50 ms: when each look differed from the one before. */
function changesOver(container: HTMLElement, ms: number) {
  const pictures: string[] = [root(container)!.outerHTML];
  const changedAt: number[] = [];
  for (let t = 50; t <= ms; t += 50) {
    advance(50);
    const now = root(container)!.outerHTML;
    if (now !== pictures.at(-1)) { pictures.push(now); changedAt.push(t); }
  }
  return { pictures, changedAt };
}

/** The changes are blinks: the eyes shut for a moment about every ten seconds, and not one other thing differs. */
function expectOnlyBlinks({ pictures, changedAt }: ReturnType<typeof changesOver>, ms: number) {
  const starts = changedAt.filter((t, i) => i === 0 || t - changedAt[i - 1] > 2000);
  expect(starts.length).toBeGreaterThanOrEqual(Math.floor(ms / 11_500));
  expect(starts.length).toBeLessThanOrEqual(Math.ceil(ms / 10_000));
  for (let i = 1; i < starts.length; i++) {
    expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(9_500);
    expect(starts[i] - starts[i - 1]).toBeLessThanOrEqual(11_500);
  }
  for (const start of starts) {
    const end = changedAt.filter((t) => t >= start && t < start + 5000).at(-1)!;
    expect(end - start).toBeLessThanOrEqual(300);
    expect(pictures[changedAt.indexOf(end) + 1]).toBe(pictures[0]);
  }
  // Claws, feet and body stand still through the blink: only the eyes' patch comes and goes.
  expect(new Set(pictures).size).toBe(2);
  expect(new Set(pictures.map(withoutEyes)).size).toBe(1);
}

describe("a standing mascot is a still picture", () => {
  beforeEach(() => {
    installAnimate();
    // Every action it picks is to stand.
    vi.spyOn(Math, "random").mockReturnValue(ACTION_SHARE.idle);
  });

  for (const [body, up] of [["the crab from its sheet", mountPet], ["the fail-open crab", mount]] as const) {
    for (const chat of ["closed", "open"] as const) {
      it(`${body}, chat ${chat}: nothing but a blink about every ten seconds`, async () => {
        const { container } = await up({ frozen: chat === "open" });
        advance(3000);
        const seen = changesOver(container, 65_000);
        expectOnlyBlinks(seen, 65_000);
        // Nothing drives it: no frame loop, no Web Animation, no CSS animation, no words.
        expect(frames.size).toBe(0);
        expect(animations).toHaveLength(0);
        for (const picture of seen.pictures) expect(picture).not.toMatch(/animation|data-speech/);
      });
    }
  }

  it("someone else's pet stands without a blink: where its eyes are is not known", async () => {
    const { container } = await mountPet({}, { ...CRAB_PET, slug: "shiba", brand: false });
    advance(3000);
    expect(changesOver(container, 35_000).changedAt).toEqual([]);
  });

  it("does not even blink when the owner asked for less motion", async () => {
    window.matchMedia = ((q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    for (const up of [mountPet, mount]) {
      const { container, unmount } = await up();
      advance(3000);
      expect(changesOver(container, 25_000).changedAt).toEqual([]);
      unmount();
      document.querySelectorAll("[data-mascot-ground]").forEach((el) => el.remove());
      (await import("@/lib/pet-client")).invalidatePetStatus();
      vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
    }
  });

  it("sleeps without a move", async () => {
    kvState.store.set("clawbox-mascot-sleep", JSON.stringify(Date.now() + 10 * 60_000));
    const { container } = await mountPet();
    // The nap resumes at half a second and says its one line.
    advance(500);
    advance(5000);
    const seen = changesOver(container, 65_000);
    expect(seen.changedAt).toEqual([]);
    expect(seen.pictures[0]).not.toMatch(/animation/);
    expect(seen.pictures[0]).toMatch(/>Z</);
  });

  it("sleeps on with the chat opened by a tap, and wakes when its nap ends", async () => {
    kvState.store.set("clawbox-mascot-sleep", JSON.stringify(Date.now() + 10 * 60_000));
    const { container, rerender } = await mountPet();
    advance(500);
    advance(5000);
    const asleep = root(container)!.outerHTML;
    fireEvent.pointerDown(root(container)!, { button: 0, pointerId: 1, clientX: 500, clientY: 740 });
    fireEvent.pointerUp(root(container)!, { button: 0, pointerId: 1, clientX: 500, clientY: 740 });
    rerender(<Mascot frozen />);
    expect(changesOver(container, 25_000).changedAt).toEqual([]);
    expect(root(container)!.outerHTML).toBe(asleep);
    rerender(<Mascot />);
    advance(9 * 60_000);
    expect(root(container)!.outerHTML).toBe(asleep);
    advance(40_000);
    expect(root(container)!.outerHTML).not.toMatch(/>Z</);
  });

  it("strolls about one action in five", async () => {
    let strolls = 0;
    for (let i = 0; i < 100; i++) {
      // The pick, and nothing else, reads this share.
      vi.spyOn(Math, "random").mockReturnValue(i / 100);
      const { container, unmount } = await mount();
      advance(1000);
      if (walkingPicture(container)) strolls++;
      unmount();
    }
    expect(strolls).toBeGreaterThanOrEqual(15);
    expect(strolls).toBeLessThanOrEqual(25);
  });
});

/** The assistant's order, as page.tsx hands it over; what the mascot answered. */
function order(to: string): string | undefined {
  const detail: { to: string; answer?: string } = { to };
  act(() => { window.dispatchEvent(new CustomEvent("clawbox-mascot-move", { detail })); });
  return detail.answer;
}

describe("the walking picture ends with the walk", () => {
  /** Nothing moves the body and it does not look as if it walked — now, and until the next action. */
  function expectStanding(container: HTMLElement) {
    expect(walkingPicture(container)).toBe(false);
    expect(animations.filter((a) => !a.cancelled)).toHaveLength(0);
    expect(frames.size).toBe(0);
  }
  /** Run the frame loop `ms` further, as a 60 Hz screen would. */
  function framesFor(ms: number) {
    for (let t = 0; t < ms && frames.size > 0; t += 16) { clock += 16; runFrame(clock); }
  }

  for (const [drawn, setUp] of [["the compositor", installAnimate], ["frames", () => { animations = []; }]] as const) {
    describe(`a walk drawn by ${drawn}`, () => {
      beforeEach(() => { setUp(); });
      const arrive = () => { if (animations.length) liveStroll().finish(); else framesFor(3000); };

      it("arrival", async () => {
        const { container } = await mountPet();
        advance(2000);
        expect(walkingPicture(container)).toBe(true);
        arrive();
        expectStanding(container);
        advance(1500);
        expectStanding(container);
      });

      it("the fail-open crab's arrival", async () => {
        const { container } = await mount();
        advance(2000);
        expect(walkingPicture(container)).toBe(true);
        arrive();
        expectStanding(container);
      });

      it("the chat opened", async () => {
        const { container, rerender } = await mountPet();
        advance(2000);
        rerender(<Mascot frozen />);
        expectStanding(container);
        advance(30_000);
        expectStanding(container);
      });

      it("the chat docked over it, and undocked", async () => {
        const { container, rerender } = await mountPet();
        advance(2000);
        rerender(<Mascot rightInset={600} />);
        framesFor(700);
        expectStanding(container);
        const at = drawnX(container);
        rerender(<Mascot rightInset={0} />);
        framesFor(700);
        expectStanding(container);
        expect(drawnX(container)).toBe(at);
      });

      it("the window resized: it walks on, and stands where it arrives", async () => {
        const { container } = await mountPet();
        advance(2000);
        act(() => { window.dispatchEvent(new Event("resize")); });
        expect(walkingPicture(container)).toBe(true);
        framesFor(3000);
        expectStanding(container);
      });

      it("the lane cut short by a resize: it stands at the edge, not walks against it", async () => {
        kvState.store.set(POS_KEY, JSON.stringify({ x: 40 }));
        vi.spyOn(Math, "random").mockReturnValue(ACTION_SHARE.waddle);
        const { container, shelf } = await mountPet();
        advance(3000);
        order("right");
        expect(walkingPicture(container)).toBe(true);
        // The way is long; half a second in, the shelf ends just ahead of it.
        shelf.width = 560;
        act(() => { window.dispatchEvent(new Event("resize")); });
        const edge = ((560 - 52) / window.innerWidth) * 100;
        let waited = 0;
        while (drawnX(container) < edge - 0.01 && waited < 12_000) { framesFor(16); waited += 16; }
        framesFor(32);
        expect(drawnX(container)).toBeCloseTo(edge, 6);
        expectStanding(container);
      });

      it("the lane shrunk past the body on its way in: it walks on from the edge, never on the spot", async () => {
        kvState.store.set(POS_KEY, JSON.stringify({ x: 85 }));
        vi.spyOn(Math, "random").mockReturnValue(ACTION_SHARE.waddle);
        const { container, shelf } = await mountPet();
        advance(3000);
        order("left");
        framesFor(500);
        shelf.width = 560;
        act(() => { window.dispatchEvent(new Event("resize")); });
        framesFor(32);
        const edge = ((560 - 52) / window.innerWidth) * 100;
        let at = drawnX(container);
        expect(at).toBeCloseTo(edge, 0);
        // A walk eases in: half a second moves it, and every one after it does.
        for (let i = 0; i < 4; i++) {
          expect(walkingPicture(container)).toBe(true);
          framesFor(500);
          expect(drawnX(container)).toBeLessThan(at);
          at = drawnX(container);
        }
        framesFor(13_000);
        expect(drawnX(container)).toBeLessThan(10);
        expectStanding(container);
      });

      it("grabbed, dragged and dropped", async () => {
        const { container } = await mountPet();
        advance(2000);
        const el = root(container)!;
        fireEvent.pointerDown(el, { button: 0, pointerId: 1, clientX: 500, clientY: 740 });
        expectStanding(container);
        advance(50);
        fireEvent.pointerMove(el, { pointerId: 1, clientX: 600, clientY: 300 });
        advance(100);
        fireEvent.pointerMove(el, { pointerId: 1, clientX: 600, clientY: 300 });
        expect(walkingPicture(container)).toBe(false);
        fireEvent.pointerUp(el, { pointerId: 1, clientX: 600, clientY: 300 });
        expect(walkingPicture(container)).toBe(false);
        framesFor(10_000);
        expectStanding(container);
      });

      it("pressed, and the press taken away", async () => {
        const { container } = await mountPet();
        advance(2000);
        fireEvent.pointerDown(root(container)!, { button: 0, pointerId: 1, clientX: 500, clientY: 740 });
        fireEvent.pointerCancel(root(container)!, { pointerId: 1 });
        expectStanding(container);
      });

      it("the tab hidden in the middle of it, and shown again", async () => {
        const { container } = await mountPet();
        advance(2000);
        const seen = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
        act(() => { document.dispatchEvent(new Event("visibilitychange")); });
        // No frame is drawn while hidden; the walk's time runs out.
        act(() => { clock += 2600; });
        seen.mockReturnValue("visible");
        act(() => { document.dispatchEvent(new Event("visibilitychange")); });
        arrive();
        expectStanding(container);
        seen.mockRestore();
      });

      it("a new order runs over it: the frenzy ends standing too, also when it is grabbed", async () => {
        const { container } = await mountPet();
        advance(2000);
        act(() => { window.dispatchEvent(new Event("clawbox-new-order")); });
        expect(walkingPicture(container)).toBe(true);
        fireEvent.pointerDown(root(container)!, { button: 0, pointerId: 1, clientX: 500, clientY: 740 });
        expect(walkingPicture(container)).toBe(false);
      });
    });
  }
});

describe("sent by the assistant", () => {
  beforeEach(() => {
    installAnimate();
    vi.spyOn(Math, "random").mockReturnValue(ACTION_SHARE.idle);
    kvState.store.set(POS_KEY, JSON.stringify({ x: 40 }));
  });
  const targetOf = (a: FakeAnimation) => keyframeX(a.keyframes.at(-1)!);

  it("walks to either end and to the middle with the stroll's own walk, chat closed or open", async () => {
    for (const frozen of [false, true]) {
      const { container, unmount } = await mount({ frozen });
      advance(3000);
      for (const [to, x] of [["left", 5], ["right", 88], ["middle", 50]] as const) {
        expect(order(to)).toBe("done");
        const walk = liveStroll();
        expect(targetOf(walk)).toBeCloseTo(x, 6);
        expect(Number(walk.options.duration)).toBeLessThanOrEqual(12_000);
        expect(walkingPicture(container)).toBe(true);
        walk.finish();
        expect(walkingPicture(container)).toBe(false);
        expect(drawnX(container)).toBeCloseTo(x, 6);
      }
      unmount();
      kvState.store.set(POS_KEY, JSON.stringify({ x: 40 }));
    }
  });

  it("is not cut short by the page's own first actions", async () => {
    await mount();
    advance(1100);
    order("right");
    const walk = liveStroll();
    advance(5000);
    expect(walk.cancelled).toBe(false);
  });

  it("stands when it is already there", async () => {
    const { container } = await mount();
    advance(3000);
    order("left");
    liveStroll().finish();
    const walks = animations.length;
    expect(order("left")).toBe("done");
    expect(animations).toHaveLength(walks);
    expect(walkingPicture(container)).toBe(false);
  });

  it("stops where it is, and does not set off again at once", async () => {
    const { container } = await mount();
    advance(3000);
    order("right");
    const walk = liveStroll();
    walk.currentTime = Number(walk.options.duration) / 2;
    expect(order("stop")).toBe("done");
    expect(walk.cancelled).toBe(true);
    expect(walkingPicture(container)).toBe(false);
    expect(drawnX(container)).toBeCloseTo((40 + 88) / 2, 6);
    vi.spyOn(Math, "random").mockReturnValue(ACTION_SHARE.waddle);
    advance(25_000);
    expect(walkingPicture(container)).toBe(false);
  });

  it("takes over from a throw that still slides along the ground", async () => {
    const { container } = await mount();
    advance(3000);
    const el = root(container)!;
    fireEvent.pointerDown(el, { button: 0, pointerId: 1, clientX: 400, clientY: 760 });
    for (const x of [420, 520, 620]) { advance(20); fireEvent.pointerMove(el, { pointerId: 1, clientX: x, clientY: window.innerHeight - 28 }); }
    fireEvent.pointerUp(el, { pointerId: 1, clientX: 620, clientY: window.innerHeight - 28 });
    clock += 16; runFrame(clock);
    clock += 16; runFrame(clock);
    expect(order("left")).toBe("done");
    clock += 16; runFrame(clock);
    clock += 16; runFrame(clock);
    // One mover: the walk; the slide's frames are over.
    expect(liveStroll().cancelled).toBe(false);
    expect(frames.size).toBe(0);
  });

  /** Let go of it at (`x`, `y`), after a sweep to the right that throws it. */
  function throwIt(el: HTMLElement, y: number, frames = 2) {
    const sweep = [420, 520, 620];
    fireEvent.pointerDown(el, { button: 0, pointerId: 1, clientX: 400, clientY: 760 });
    for (const x of sweep) { advance(20); fireEvent.pointerMove(el, { pointerId: 1, clientX: x, clientY: y }); }
    fireEvent.pointerUp(el, { pointerId: 1, clientX: sweep.at(-1)!, clientY: y });
    for (let i = 0; i < frames; i++) { clock += 16; runFrame(clock); }
  }
  /** Its height over the floor, as drawn (px). */
  const height = (container: HTMLElement) => -Number(/translateY\((-?[\d.]+)px\)/.exec(root(container)!.style.transform)![1]);
  /** No action of its own for the long rest, then one loop goes on. */
  function expectLongRest(container: HTMLElement) {
    vi.spyOn(Math, "random").mockReturnValue(ACTION_SHARE.waddle);
    const walks = animations.length;
    const at = drawnX(container);
    advanceStepwise(29_000, 100);
    expect(animations).toHaveLength(walks);
    expect(drawnX(container)).toBe(at);
    advanceStepwise(2_500, 100);
    // One timer was left, so one walk: a second loop would have cut it short.
    expect(animations).toHaveLength(walks + 1);
    expect(liveStroll().cancelled).toBe(false);
  }

  it("stop ends a slide along the ground at once, and the long rest holds", async () => {
    const { container } = await mount();
    advance(3000);
    throwIt(root(container)!, window.innerHeight - 28);
    const at = drawnX(container);
    vi.spyOn(Math, "random").mockReturnValue(0);
    expect(order("stop")).toBe("done");
    expect(frames.size).toBe(0);
    expect(height(container)).toBeCloseTo(0, 6);
    expect(drawnX(container)).toBeCloseTo(at, 6);
    expectLongRest(container);
  });

  it("stop as it is let go below the floor line puts it on the floor", async () => {
    const { container } = await mount();
    advance(3000);
    throwIt(root(container)!, window.innerHeight, 0);
    expect(height(container)).toBeLessThan(-1);
    order("stop");
    expect(frames.size).toBe(0);
    expect(height(container)).toBeCloseTo(0, 6);
  });

  it("stop in the air: it falls straight down, stays there, and the long rest holds", async () => {
    const { container } = await mount();
    advance(3000);
    throwIt(root(container)!, 300);
    const at = drawnX(container);
    expect(height(container)).toBeGreaterThan(100);
    vi.spyOn(Math, "random").mockReturnValue(0);
    expect(order("stop")).toBe("done");
    let before = height(container);
    for (let i = 0; i < 1000 && frames.size > 0; i++) {
      clock += 16; runFrame(clock);
      expect(drawnX(container)).toBeCloseTo(at, 6);
      expect(height(container)).toBeLessThanOrEqual(before);
      before = height(container);
    }
    expect(frames.size).toBe(0);
    expect(height(container)).toBeCloseTo(0, 6);
    expectLongRest(container);
  });

  it("put to sleep in the air: it lands, sleeps on, and wakes when its nap ends", async () => {
    const { container } = await mount();
    advance(3000);
    throwIt(root(container)!, 300);
    fireEvent.contextMenu(root(container)!);
    const menu = document.querySelector('[data-testid="mascot-context-menu"]')!;
    const sleep = [...menu.querySelectorAll("button")].find((b) => /sleep/i.test(b.textContent ?? ""))!;
    vi.spyOn(Math, "random").mockReturnValue(0); // the shortest nap: ten minutes
    fireEvent.click(sleep);
    vi.spyOn(Math, "random").mockReturnValue(ACTION_SHARE.idle);
    for (let i = 0; i < 1000 && frames.size > 0; i++) { clock += 16; runFrame(clock); }
    expect(height(container)).toBeCloseTo(0, 6);
    advance(9 * 60_000);
    expect(root(container)!.outerHTML).toMatch(/>Z</);
    advance(70_000);
    expect(root(container)!.outerHTML).not.toMatch(/>Z</);
  });

  it("goes where it is sent next after a stop in the air", async () => {
    const { container } = await mount();
    advance(3000);
    throwIt(root(container)!, 300);
    order("stop");
    expect(order("left")).toBe("done");
    for (let i = 0; i < 1000 && frames.size > 0; i++) { clock += 16; runFrame(clock); }
    advance(2100);
    expect(targetOf(liveStroll())).toBeCloseTo(5, 6);
  });

  it("reaches its end when the chat closes on the way, and the loop goes on after it", async () => {
    const { container, rerender } = await mount({ frozen: true });
    advance(3000);
    order("left");
    const walk = liveStroll();
    rerender(<Mascot frozen={false} />);
    advance(3000);
    expect(walk.cancelled).toBe(false);
    expect(walkingPicture(container)).toBe(true);
    walk.finish();
    expect(drawnX(container)).toBeCloseTo(5, 6);
    // Its own next action comes, a stroll this time.
    vi.spyOn(Math, "random").mockReturnValue(ACTION_SHARE.waddle);
    const walks = animations.length;
    advanceStepwise(75_000, 500);
    expect(animations.length).toBeGreaterThan(walks);
  });

  it("retreats from a chat docked mid-walk from where the body is, not from where the walk began", async () => {
    kvState.store.set(POS_KEY, JSON.stringify({ x: 20 }));
    const { container, rerender } = await mount({ frozen: true });
    advance(3000);
    order("right");
    const walk = liveStroll();
    walk.currentTime = Number(walk.options.duration) * 0.9;
    const plan: WalkPlan = { startX: 20, target: 88, ms: Number(walk.options.duration) };
    const at = walkXAt(CRAB_LANE, plan, walk.currentTime);
    const edge = ((window.innerWidth - 300 - 24 - 75) / window.innerWidth) * 100;
    expect(at).toBeGreaterThan(edge); // under the panel already
    rerender(<Mascot frozen rightInset={300} />);
    expect(walk.cancelled).toBe(true);
    clock += 1; runFrame(clock);
    expect(drawnX(container)).toBeGreaterThan(edge);
    expect(drawnX(container)).toBeLessThanOrEqual(at);
    for (let i = 0; i < 60 && frames.size > 0; i++) { clock += 16; runFrame(clock); }
    expect(drawnX(container)).toBeCloseTo(edge, 6);
  });

  it("goes to the nearest end of the lane from outside it", async () => {
    for (const [from, to, end] of [[2, "left", 5], [4.9, "left", 5], [88.1, "right", 88], [91, "right", 88]] as const) {
      kvState.store.set(POS_KEY, JSON.stringify({ x: from }));
      const { container, unmount } = await mount();
      advance(3000);
      const el = root(container)!;
      // Let go past the end, at rest: dropped where the drag left it.
      // (jsdom has the body at 0, so the grab at 400 stays 400 off it.)
      const px = 400 + (from / 100) * window.innerWidth;
      const y = window.innerHeight - 28;
      fireEvent.pointerDown(el, { button: 0, pointerId: 1, clientX: 400, clientY: y });
      for (let i = 0; i < 3; i++) { advance(20); fireEvent.pointerMove(el, { pointerId: 1, clientX: px, clientY: y }); }
      fireEvent.pointerUp(el, { pointerId: 1, clientX: px, clientY: y });
      for (let i = 0; i < 1000 && frames.size > 0; i++) { clock += 16; runFrame(clock); }
      expect(drawnX(container)).toBeCloseTo(from, 6); // outside, or this proves nothing
      expect(order(to)).toBe("done");
      if (animations.some((a) => !a.cancelled)) liveStroll().finish();
      expect(drawnX(container)).toBeCloseTo(end, 6);
      expect(walkingPicture(container)).toBe(false);
      unmount();
    }
  });

  it("does not leave the owner's hand for the page's own first action", async () => {
    vi.spyOn(Math, "random").mockReturnValue(ACTION_SHARE.waddle);
    const { container } = await mount();
    fireEvent.pointerDown(root(container)!, { button: 0, pointerId: 1, clientX: 500, clientY: 740 });
    const walks = animations.length;
    advance(2100);
    expect(animations).toHaveLength(walks);
  });

  it("stays clear of a docked chat", async () => {
    await mount({ rightInset: 300 });
    advance(3000);
    order("right");
    const vw = window.innerWidth;
    expect(targetOf(liveStroll())).toBeCloseTo(((vw - 300 - 24 - 75) / vw) * 100, 6);
  });

  it("wakes to go, and sleeps through a stop", async () => {
    kvState.store.set("clawbox-mascot-sleep", JSON.stringify(Date.now() + 10 * 60_000));
    const { container } = await mount();
    advance(1000);
    expect(order("stop")).toBe("done");
    expect(root(container)!.outerHTML).toMatch(/>Z</);
    expect(order("left")).toBe("done");
    expect(root(container)!.outerHTML).not.toMatch(/>Z</);
    expect(liveStroll()).toBeTruthy();
  });

  it("is there at once under reduced motion", async () => {
    window.matchMedia = ((q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    const { container } = await mount();
    advance(3000);
    expect(order("left")).toBe("done");
    expect(animations).toHaveLength(0);
    expect(walkingPicture(container)).toBe(false);
    expect(drawnX(container)).toBeCloseTo(5, 6);
  });

  it("does not answer while hidden, and says so while it is held", async () => {
    const { container } = await mount();
    advance(3000);
    fireEvent.pointerDown(root(container)!, { button: 0, pointerId: 1, clientX: 500, clientY: 740 });
    expect(order("left")).toBe("held");
    fireEvent.pointerCancel(root(container)!, { pointerId: 1 });
    act(() => { window.dispatchEvent(new Event("clawbox-hide-mascot")); });
    expect(order("left")).toBeUndefined();
    expect(animations).toHaveLength(0);
  });
});

describe("walkKeyframes", () => {
  const transformAt = (x: number) => `translateX(calc(${x}vw - 50%)) translateY(0.00px) scaleX(1)`;

  it("follows the curve to within a hundredth of a pixel on the longest stroll", () => {
    // 280 px on a 1920 desktop, over the 12 s ceiling.
    const plan: WalkPlan = { startX: 20, target: 20 + (280 / 1920) * 100, ms: 6667 };
    const ks = walkKeyframes(CRAB_LANE, plan, transformAt);
    let worst = 0;
    for (let i = 0; i <= 10_000; i++) {
      const o = i / 10_000;
      const j = Math.max(0, ks.findIndex((k) => Number(k.offset) >= o) - 1);
      const a = ks[j], b = ks[Math.min(j + 1, ks.length - 1)];
      const f = Number(b.offset) === Number(a.offset) ? 0 : (o - Number(a.offset)) / (Number(b.offset) - Number(a.offset));
      const drawn = keyframeX(a) + (keyframeX(b) - keyframeX(a)) * f;
      worst = Math.max(worst, Math.abs(drawn - walkXAt(CRAB_LANE, plan, o * plan.ms)) * 19.2);
    }
    expect(worst).toBeLessThan(0.01);
  });

  it("holds a body thrown past the lane at its edge, and turns the corner on a keyframe of its own", () => {
    const plan: WalkPlan = { startX: 91, target: 70, ms: 5000 };
    const ks = walkKeyframes(CRAB_LANE, plan, transformAt);
    expect(keyframeX(ks[0])).toBe(88);
    // The moment the curve comes back inside is a keyframe, exactly on the edge.
    const r = (88 - 91) / (70 - 91);
    const corner = ks.find((k) => Math.abs(Number(k.offset) - Math.sqrt(r / 2)) < 1e-12);
    expect(corner).toBeDefined();
    expect(keyframeX(corner!)).toBeCloseTo(88, 9);
    for (const k of ks) expect(keyframeX(k)).toBeCloseTo(walkXAt(CRAB_LANE, plan, Number(k.offset) * plan.ms), 9);
    expect(keyframeX(ks.at(-1)!)).toBe(70);
  });
});

describe("the mascot's context menu", () => {
  it("draws no backdrop blur under its opaque fill", async () => {
    const { container } = await mount();
    fireEvent.contextMenu(root(container)!);
    const menu = document.querySelector('[data-testid="mascot-context-menu"]') as HTMLElement;
    expect(menu).not.toBeNull();
    expect(menu.className).toContain("bg-[#2d2d2d]");
    expect(menu.className).not.toMatch(/backdrop-blur/);
    expect(menu.getAttribute("style") ?? "").not.toMatch(/backdrop/);
  });
});
