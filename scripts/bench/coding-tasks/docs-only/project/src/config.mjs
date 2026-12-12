// Settings come from the environment; every one has a default.
export const DEFAULTS = Object.freeze({
  port: 8080,
  host: "127.0.0.1",
  maxUploadMb: 25,
  retentionDays: 30,
  logLevel: "info",
  allowSignup: false,
});

const LEVELS = ["debug", "info", "warn", "error"];

function int(raw, fallback, name) {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number`);
  return n;
}

export function loadConfig(env = process.env) {
  const logLevel = env.NOTES_LOG_LEVEL || DEFAULTS.logLevel;
  if (!LEVELS.includes(logLevel)) throw new Error(`NOTES_LOG_LEVEL must be one of ${LEVELS.join(", ")}`);
  return {
    // Where the server listens.
    port: int(env.NOTES_PORT, DEFAULTS.port, "NOTES_PORT"),
    host: env.NOTES_HOST || DEFAULTS.host,
    // Uploads bigger than this are refused with 413.
    maxUploadMb: int(env.NOTES_MAX_UPLOAD_MB, DEFAULTS.maxUploadMb, "NOTES_MAX_UPLOAD_MB"),
    // Notes in the bin are deleted for good after this many days; 0 keeps them forever.
    retentionDays: int(env.NOTES_RETENTION_DAYS, DEFAULTS.retentionDays, "NOTES_RETENTION_DAYS"),
    logLevel,
    // Whether strangers may create an account; otherwise only invited people can.
    allowSignup: env.NOTES_ALLOW_SIGNUP === "1" || env.NOTES_ALLOW_SIGNUP === "true",
  };
}
