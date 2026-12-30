/** The remote viewer, fetched only when a screen is about to be drawn. */
export const loadViewer = async () => (await import("@novnc/novnc")).default;
