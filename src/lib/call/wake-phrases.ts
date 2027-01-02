/**
 * The phrases the owner can choose from, as they are said. Each has its model
 * in config/wake-word/, `Hey Mycroft` in `hey_mycroft.onnx`. The first is the
 * one until the owner picks.
 */
export const WAKE_PHRASES = ["Hey Mycroft", "Hey Jarvis", "Hey Rhasspy"] as const;
export type WakePhrase = (typeof WAKE_PHRASES)[number];

export const isWakePhrase = (value: unknown): value is WakePhrase => (WAKE_PHRASES as readonly unknown[]).includes(value);
