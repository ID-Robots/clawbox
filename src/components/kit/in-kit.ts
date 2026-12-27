"use client";

import { createContext, useContext } from "react";

/**
 * Some parts stand both in Settings and in the setup wizard, which keeps its
 * own look (the plan picker, the sign-in code, "Connecting…"). They ask here
 * which of the two they are in, so there is one of each and not a copy.
 */
const InKitContext = createContext(false);
export const InKit = InKitContext.Provider;
export const useInKit = () => useContext(InKitContext);
