/**
 * ClawKeep's daily security scan (TASK-3301) is an experiment (TASK-3477): off
 * until the owner switches it on in Settings → System update → Advanced
 * options. Box preference `pref:ui_clawkeep_security_scan`, read and saved like
 * the Linked ClawBoxes switch (box-switcher.ts); off until it is `true`.
 */
export const SECURITY_SCAN_FLAG_PREF = "ui_clawkeep_security_scan";

/** Fired on `window`, with the new value as `detail`, after that switch is saved. */
export const SECURITY_SCAN_FLAG_EVENT = "clawbox:clawkeep-security-scan-flag";
