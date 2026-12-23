/** What the demo's console (`/chat-demo`) and its stage (the framed chat) say to each other. */

export type DemoHarness = "openclaw" | "hermes";
export type DemoTheme = "dark" | "light";
export type DemoSurface = "popup" | "page" | "phone";

export interface DemoView {
  harness: DemoHarness;
  theme: DemoTheme;
  surface: DemoSurface;
  locale: string;
}

export type DemoCommand =
  | { demo: "command"; do: "play" | "pause" | "step" }
  | { demo: "command"; do: "speed"; speed: number };

export type DemoReport =
  | { demo: "report"; scene: string; run: string; at: number; total: number; label: string; state: "playing" | "paused" | "done" }
  | { demo: "ready"; run: string }
  | { demo: "host"; run: string; text: string };

export function isDemoMessage(value: unknown): value is DemoCommand | DemoReport {
  const kind = (value as { demo?: unknown } | null)?.demo;
  return kind === "command" || kind === "report" || kind === "ready" || kind === "host";
}

export function readDemoView(params: URLSearchParams): DemoView {
  const pick = <T extends string>(key: string, allowed: readonly T[]): T => {
    const value = params.get(key);
    return allowed.find((entry) => entry === value) ?? allowed[0];
  };
  return {
    harness: pick("harness", ["openclaw", "hermes"] as const),
    theme: pick("theme", ["dark", "light"] as const),
    surface: pick("surface", ["popup", "page", "phone"] as const),
    locale: pick("locale", ["en", "bg", "de", "es", "fr", "it", "ja", "nl", "sv", "zh"] as const),
  };
}
