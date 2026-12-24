/** The kit: the parts every ClawBox app is built from. How to use them: KIT.md in docs/agents (desktop.md names it). */
import "./kit.css";
import "./classic.css";
import "./host.css";
import "./app.css";
export { default as Frame, useNarrow, type NavGroup, type NavItem } from "./Frame";
export { default as Dialog } from "./Dialog";
export { default as Gem, type GemTone } from "./Gem";
export * from "./controls";
export * from "./parts";
export * from "./app";
export { InKit, useInKit } from "./in-kit";
