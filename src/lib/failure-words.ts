/**
 * What to say when a request failed: the box's own sentence when it sent one
 * (thrown as an Error), else ours. `fetch` rejects with a TypeError when nobody
 * answered, and its "Failed to fetch" is the browser's English for a developer.
 */
export const saidBy = (err: unknown, otherwise: string): string => err instanceof Error && !(err instanceof TypeError) && err.message ? err.message : otherwise;
