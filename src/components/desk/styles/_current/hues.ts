/**
 * One colour family per app, the one it has today (src/lib/desktop-apps.ts), as five steps of light:
 * pale, bright, body, deep, shade. Tuned by eye as a set, so two neighbours never read as one.
 */
export type Hue = readonly [pale: string, bright: string, body: string, deep: string, shade: string];

export const HUES: Readonly<Record<string, Hue>> = {
  settings: ["#eef3fb", "#b4c0d2", "#7d8aa0", "#4d596e", "#262e3d"],
  files: ["#ffe9b8", "#ffb52e", "#ff7d0a", "#e24a00", "#7c1f00"],
  vault: ["#ffdcc7", "#ff9160", "#fb5a1e", "#d02f05", "#6a1202"],
  setup: ["#fff0c2", "#ffcf4d", "#f7a312", "#c56f02", "#673300"],
  store: ["#dcffd2", "#6fee6f", "#1fc552", "#078f3c", "#02481f"],
  clawkeep: ["#c9ffe6", "#2fd79b", "#0a9a6c", "#046349", "#013527"],
  "live-activity": ["#c6fff8", "#33dfd6", "#0ba3aa", "#066a78", "#023742"],
  web: ["#cffff1", "#45dcbf", "#12a28d", "#076b60", "#023a35"],
  system_update: ["#d6f4ff", "#62d2ff", "#12a2f2", "#0670c6", "#023a70"],
  coding: ["#d3e8ff", "#5aa8ff", "#2170f0", "#1444b8", "#071f61"],
  "prime-radiant": ["#d9e8ff", "#5f8fe8", "#2450b0", "#122c74", "#070f38"],
  clawdle: ["#dfe1ff", "#8c95ff", "#5358f0", "#3430b8", "#17135f"],
  "memory-shard": ["#ecdcff", "#b98cff", "#8248ec", "#5522b4", "#280b60"],
  vnc: ["#f8d9ff", "#dc7dff", "#a93af0", "#7116b8", "#370463"],
  screenshot: ["#ffd5dd", "#ff6d8b", "#e6244f", "#a80a37", "#54011b"],
  terminal: ["#e9edff", "#5b6484", "#2c3250", "#151829", "#07080f"],
  clawbox: ["#ffd9bd", "#3b4c74", "#1a2542", "#0c1325", "#04070f"],
  openclaw: ["#ffd3cf", "#743145", "#3c1626", "#1c0a14", "#0a0307"],
  hermes: ["#e9dcff", "#5b4399", "#2d1f5c", "#160e33", "#080418"],
  "hermes-skills": ["#e9dcff", "#8f73e6", "#5437ad", "#2f1b70", "#140833"],
  // The two that stand on a light tile today.
  browser: ["#ffffff", "#ffffff", "#eef4fc", "#c9d9ee", "#7f9cc4"],
  chrome: ["#ffffff", "#ffffff", "#f3f5f9", "#d3dae6", "#8b98ad"],
};

/** The hue of the light an app's symbol gives where the tile itself is not coloured. Those not named here use their own. */
export const LIGHTS: Readonly<Record<string, Hue>> = {
  settings: ["#ffffff", "#d5deeb", "#97a5bb", "#56637a", "#2c3547"],
  terminal: ["#ffffff", "#cdd5ff", "#8f9be6", "#3f4878", "#1b2040"],
  "prime-radiant": ["#eaf4ff", "#8cc4ff", "#3d86f0", "#1a4cb8", "#0c2766"],
  clawbox: ["#ffe2c4", "#ff9a4a", "#ff6a13", "#d84400", "#6b1c00"],
  openclaw: ["#ffd3cf", "#ff7a70", "#f0413e", "#b3161d", "#5c0509"],
  hermes: ["#f0e6ff", "#c3a5ff", "#8d63f0", "#5a33b8", "#2a1262"],
  "hermes-skills": ["#f0e6ff", "#c3a5ff", "#8d63f0", "#5a33b8", "#2a1262"],
  browser: ["#d8fff0", "#5fe3c0", "#1f9df0", "#1462c8", "#08306e"],
  chrome: ["#ffffff", "#ffd45c", "#4b8bf5", "#2563c9", "#12326e"],
};

/** On a pearl tile the two colourless apps need ink. */
export const INKS: Readonly<Record<string, Hue>> = {
  settings: ["#ffffff", "#93a2ba", "#5c6b84", "#323d52", "#1c2434"],
  terminal: ["#ffffff", "#6f7bc4", "#363f7c", "#171c3f", "#0c0f24"],
};
