"use client";

import { useState, useEffect, useRef, type ReactNode } from "react";
import StatusMessage from "./StatusMessage";
import CredentialsHandoffOverlay from "./CredentialsHandoffOverlay";
import CredentialsWriteDownDialog from "./CredentialsWriteDownDialog";
import { useT } from "@/lib/i18n";

interface CredentialsStepProps {
  onNext: () => void;
  /** The box took the password. A rename leaves this page without `onNext`. */
  onPasswordSaved?: () => void;
  /** Hermes edition: the save/AP-handoff overlay takes the agent's palette. */
  hermes?: boolean;
}

/**
 * One submit, frozen at the moment it validated.
 *
 * The step's fields are not the only writers of its state: the mount-time reads
 * of `/setup-api/system/hotspot` and `/setup-api/system/hostname` also set the
 * device name, the hotspot's name and whether the hotspot is on at all. The
 * write-down confirmation puts a human-length pause between "these are your
 * passwords" and the request that applies them, and a late read landing inside
 * that pause could otherwise change the SSID — or switch the hotspot off —
 * between the values the customer wrote down and the values actually saved.
 *
 * So the submit carries its own values. What was validated is what is shown,
 * and what is shown is what is sent.
 */
interface CredentialsSubmission {
  /** Normalized, without the `.local` suffix. */
  hostname: string;
  password: string;
  hotspotEnabled: boolean;
  /** Trimmed. Falls back to the product default when the hotspot is off. */
  hotspotName: string;
  /** Empty when the hotspot is off — nothing to set. */
  hotspotPassword: string;
}

/**
 * What to say while the hotspot request runs, judged the way the route decides
 * (`/setup-api/system/hotspot` POST): an enabled hotspot is restarted unless
 * the radio is a Wi-Fi CLIENT, which defers it; a disabled one is stopped.
 * `ap` is the mount-time read — `active` means the radio is hosting the
 * hotspot right now, `blockedBy` names the network it is a client of instead.
 * Anything the read could not settle gets the plain line, never a restart
 * that may not happen.
 */
function hotspotProgressKey(
  enabled: boolean,
  ap: { active: boolean; blockedBy: string | null } | null,
): string {
  if (!enabled) return ap?.active ? "credentials.progressHotspotStop" : "credentials.progressHotspot";
  if (ap?.active) return "credentials.progressHotspotRestart";
  if (ap?.blockedBy) return "credentials.progressHotspotDeferred";
  return "credentials.progressHotspot";
}

/* ─────────────────────────────────────────────────────────────────────────
   Shared surfaces for this card, expressed in the ladders.

   Every white alpha here is a rung (--fill-1..4), every corner a rung of the
   radius ladder (--r-2 for inputs, --r-1 for everything else, --r-3 for the
   card), and every size a rung of the type ramp. Font sizes ride in `style`
   rather than in a Tailwind arbitrary value because `text-[…]` is ambiguous
   between colour and size; the rest is Tailwind so hover and focus states
   stay declarative.

   There is no danger rung in the ladders, so invalid borders keep the
   product's shipped red-500 / red-400.
   ───────────────────────────────────────────────────────────────────────── */

const T_SEC_HEAD = {
  fontSize: "var(--t-1)",
  fontWeight: "var(--w-label)" as const,
  letterSpacing: "0.16em",
} as const;
const T_LABEL = { fontSize: "var(--t-2)", fontWeight: "var(--w-label)" as const } as const;
const T_FIELD = { fontSize: "var(--t-5)" } as const;

const FIELD_MOTION = {
  transition:
    "border-color var(--d-2) var(--ease-standard), background-color var(--d-2) var(--ease-standard)",
} as const;

/** 48px minimum height is the product's control height, not a new invention. */
const FIELD =
  "w-full min-h-[48px] pl-[var(--s-4)] py-[var(--s-3)] bg-[var(--fill-2)] border rounded-[var(--r-2)] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus:bg-[var(--fill-3)]";
/** Plain field: symmetric gutters. */
const FIELD_PAD = "pr-[var(--s-4)]";
/** Field with a reveal button: 48px of room so the glyph never sits on text. */
const FIELD_PAD_REVEAL = "pr-12";

const REVEAL =
  "absolute right-[var(--s-1)] top-1/2 -translate-y-1/2 grid place-items-center w-10 h-10 rounded-[var(--r-1)] bg-transparent border-none cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-3)]";

/**
 * A section rule: the label at the smallest rung, uppercase, with a hairline
 * running out to the card's edge. Sans, not mono — mono means "a machine
 * produced this literal", which a section name is not.
 */
function SectionHead({ children }: { children: ReactNode }) {
  return (
    <h2
      className="flex items-center gap-[var(--s-2)] mb-[var(--s-3)] uppercase text-[var(--text-muted)]"
      style={T_SEC_HEAD}
    >
      <span className="min-w-0">{children}</span>
      <span aria-hidden="true" className="flex-1 h-px bg-[var(--hair)]" />
    </h2>
  );
}

/** Typed, and shorter than the 8 characters both passwords need. */
function fieldTooShort(value: string): boolean {
  return value.length > 0 && value.length < 8;
}

/**
 * The repeat field disagrees with the password — judged while it is being
 * typed, so a repeat that is still a correct PREFIX is not called a mismatch
 * one keystroke in.
 */
function confirmMismatch(value: string, confirm: string): boolean {
  if (!confirm || value === confirm) return false;
  return confirm.length >= value.length || !value.startsWith(confirm);
}

/** What is wrong with the field above it. Polite: it changes with every keystroke. */
function FieldError({ id, children }: { id: string; children: ReactNode }) {
  return (
    <p
      id={id}
      role="status"
      data-testid={id}
      className="m-0 mt-[var(--s-2)] text-red-400"
      style={{ fontSize: "var(--t-2)", lineHeight: "var(--lh-tight)" }}
    >
      {children}
    </p>
  );
}

function FieldLabel({ htmlFor, children }: { htmlFor: string; children: ReactNode }) {
  return (
    <label
      htmlFor={htmlFor}
      className="block mb-[var(--s-2)] text-[var(--text-secondary)]"
      style={T_LABEL}
    >
      {children}
    </label>
  );
}

export default function CredentialsStep({ onNext, onPasswordSaved, hermes = false }: CredentialsStepProps) {
  const { t } = useT();
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [hostname, setHostname] = useState("clawbox");
  const [hotspotName, setHotspotName] = useState("ClawBox-Setup");
  const [hotspotPassword, setHotspotPassword] = useState("");
  const [showHotspotPassword, setShowHotspotPassword] = useState(false);
  const [confirmHotspotPassword, setConfirmHotspotPassword] = useState("");
  const [showConfirmHotspot, setShowConfirmHotspot] = useState(false);
  const [hotspotEnabled, setHotspotEnabled] = useState(true);
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  // Both passwords on this screen are write-only once saved: nothing on the box
  // can read either back, and a customer who forgets one is locked out of sudo
  // and SSH with only a factory reset to recover. So the save is interposed —
  // the values are read back in full and acknowledged before anything is sent.
  // Non-null means the confirmation is up, and holds the exact values it is
  // showing, which are the exact values Continue will send.
  const [pending, setPending] = useState<CredentialsSubmission | null>(null);
  // Purely presentational disclosure state. Both fields behind them already
  // carry a working default read back from the device, so the screen opens on
  // what the customer must supply and keeps what they may rename one tap away.
  const [nameOpen, setNameOpen] = useState(false);
  const [hotspotNameOpen, setHotspotNameOpen] = useState(false);
  // The hotspot secret is the one disclosure here with no working default
  // behind it — and it is the only one whose fields the primary action waits
  // for. Collapsed, that made Connect unavailable for a reason nothing on the
  // screen was showing, so it OPENS ON ARRIVAL, while both fields are still
  // empty. The owner may still collapse it; it is a disclosure, not a panel
  // nailed open.
  const [hotspotSecretOpen, setHotspotSecretOpen] = useState(true);
  // …and if they collapsed it and then filled both system passwords, the
  // hotspot secret is by then the ONLY thing left holding the button, so the
  // panel comes back — once. The ref is what keeps that a single nudge rather
  // than a disclosure that refuses to close.
  const reopenedForSystemPassword = useRef(false);
  const [status, setStatus] = useState<{
    // "info" is the saved-but-not-fully-applied case: the hotspot settings are
    // on disk, and the radio did not do what they say. Reporting that as plain
    // success is what let a failed AP toggle read as "Settings saved!".
    type: "success" | "error" | "info";
    message: string;
  } | null>(null);
  // When a save restarts the setup AP (and/or renames the device), the connection
  // drops; the overlay probes clawbox.local until the box answers, then continues.
  const [handoff, setHandoff] = useState<{
    targetUrl: string;
    sameOrigin: boolean;
    hotspotSsid: string | null;
    /** A saved-but-not-applied hotspot toggle, carried across the reconnect. */
    notice?: string | null;
  } | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveControllerRef = useRef<AbortController | null>(null);
  // What the save is doing RIGHT NOW, as a translation key, shown beside the
  // button while it runs (TASK-1198). "Saving..." alone sat there through a
  // gateway restart and a hotspot restart that took the owner's connection
  // with it, and through saves that restarted nothing — the same word for
  // both. So a restart is named, and only for a save that really makes one.
  const [progressKey, setProgressKey] = useState<string | null>(null);
  // The device as the mount-time reads found it — what the save's progress
  // text is judged against. Null until (unless) the read answers: an unknown
  // starting point never earns a "restarting" line.
  const deviceNameRef = useRef<string | null>(null);
  const apStateRef = useRef<{ active: boolean; blockedBy: string | null } | null>(null);
  // The system password this mount has already saved, if any. The save is
  // three requests, and the password is the second: when the hotspot request
  // after it fails, the owner is still on this screen with a password the box
  // now holds. The route asks for the current password from then on, which
  // this step has no field for, so a second Save answered "Current password is
  // required" and the wizard could not be finished. A retry therefore skips a
  // password it already set, and re-proves it when the owner changed the field.
  const savedPasswordRef = useRef<string | null>(null);
  // The submission whose save ended on the "saved, but the hotspot did not
  // restart" notice. That notice is held on screen on purpose — nothing
  // advances past it on a timer — but the only control under it was Save,
  // which re-ran the same save into the same notice: on a box whose radio
  // cannot host a hotspot at all there was no way forward. While the fields
  // still hold exactly what was saved, the button is Continue instead. Any
  // edit makes it a save again.
  const [warnedSubmissionKey, setWarnedSubmissionKey] = useState<string | null>(null);
  // The controls the mount-time reads below also fill, once the owner has set
  // them. The hotspot read probes the radio and can answer seconds late, with
  // the box as it was before the owner chose: landing after the switch was
  // turned off, it turned it back on and held Save & Continue for a hotspot
  // password the owner had just made unnecessary. A read fills only what the
  // owner has not touched.
  const ownerSetRef = useRef({ hostname: false, hotspotName: false, hotspotEnabled: false });

  useEffect(() => {
    const controller = new AbortController();
    fetch("/setup-api/system/hotspot", { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && !controller.signal.aborted) {
          if (data.ssid && !ownerSetRef.current.hotspotName) setHotspotName(data.ssid);
          if (typeof data.enabled === "boolean" && !ownerSetRef.current.hotspotEnabled) {
            setHotspotEnabled(data.enabled);
          }
          if (typeof data.active === "boolean") {
            apStateRef.current = {
              active: data.active,
              blockedBy: typeof data.blockedBy === "string" && data.blockedBy ? data.blockedBy : null,
            };
          }
        }
      })
      .catch(() => {});
    fetch("/setup-api/system/hostname", { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.hostname && !controller.signal.aborted) {
          if (!ownerSetRef.current.hostname) setHostname(data.hostname);
          if (typeof data.hostname === "string") {
            deviceNameRef.current = data.hostname.trim().toLowerCase().replace(/\.local$/, "");
          }
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      saveControllerRef.current?.abort();
    };
  }, []);

  /**
   * Everything the save used to check before it sent anything. Split out so the
   * write-down confirmation can stand between a VALID form and the first
   * request: an invalid form still fails where it always did, at the field,
   * with no dialog in the way.
   */
  const validate = (): CredentialsSubmission | null => {
    setTouched(true);
    // Validate hostname
    const normalized = hostname.trim().toLowerCase().replace(/\.local$/, "");
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(normalized)) {
      setStatus({ type: "error", message: t("credentials.hostnameInvalid") });
      return null;
    }
    // Validate system password (required)
    if (!password) {
      setStatus({ type: "error", message: t("credentials.passwordRequired") });
      return null;
    }
    if (password.length < 8) {
      setStatus({
        type: "error",
        message: t("credentials.passwordMinLength"),
      });
      return null;
    }
    if (password !== confirmPassword) {
      setStatus({ type: "error", message: t("credentials.passwordsDontMatch") });
      return null;
    }

    // Validate hotspot fields (only when enabled)
    if (hotspotEnabled) {
      if (!hotspotName.trim()) {
        setStatus({ type: "error", message: t("credentials.hotspotNameRequired") });
        return null;
      }
      if (!hotspotPassword) {
        setStatus({ type: "error", message: t("credentials.hotspotPasswordRequired") });
        return null;
      }
      if (hotspotPassword.length < 8) {
        setStatus({
          type: "error",
          message: t("credentials.hotspotPasswordMinLength"),
        });
        return null;
      }
      if (hotspotPassword !== confirmHotspotPassword) {
        setStatus({ type: "error", message: t("credentials.hotspotPasswordsDontMatch") });
        return null;
      }
    }
    return {
      hostname: normalized,
      password,
      hotspotEnabled,
      hotspotName: hotspotEnabled ? hotspotName.trim() : "ClawBox-Setup",
      hotspotPassword: hotspotEnabled ? hotspotPassword : "",
    };
  };

  /** The button's (and Enter's) action: validate, then ask before saving. */
  const requestSave = () => {
    if (saving || pending) return;
    if (continuesPastWarning) {
      onNext();
      return;
    }
    const submission = validate();
    if (!submission) return;
    setStatus(null);
    setPending(submission);
  };

  /**
   * Apply the step: device name, then the system password, then the hotspot.
   *
   * Unchanged by the write-down confirmation — it still sends exactly these
   * three requests, in this order, and still hands off to the reconnect
   * overlay when the save takes the connection down with it. What moved is
   * where its values come from: the confirmed submission, not the live fields,
   * so a late device read cannot change them out from under the customer
   * between the acknowledgement and the request.
   */
  const save = async (submission: CredentialsSubmission) => {
    const normalizedHostname = submission.hostname;
    saveControllerRef.current?.abort();
    const controller = new AbortController();
    saveControllerRef.current = controller;

    setSaving(true);
    setStatus(null);
    const newHost = `${normalizedHostname}.local`;
    const newSetupUrl = new URL("/setup", window.location.href);
    newSetupUrl.hostname = newHost;
    // Only ever redirect within the same scheme/port and to a *.local hostname
    // built from the validated normalizedHostname. This keeps the redirect
    // narrowly scoped even if window.location.href is unexpected.
    const isAllowedRedirect =
      newSetupUrl.protocol === window.location.protocol &&
      newSetupUrl.port === window.location.port &&
      newSetupUrl.hostname === newHost &&
      /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(newSetupUrl.hostname);
    // True from the password request until the box has answered it. A dropped
    // connection there is not the hotspot restart — that request is still to
    // come — so the password was not saved and the owner must not move on.
    let passwordInFlight = false;
    try {
      // Save hostname (applies live; mDNS update is non-fatal on failure).
      // Only a RENAME restarts anything: the route leaves the gateway alone for
      // the name it already has, and Hermes has no OpenClaw gateway at all.
      const renaming = deviceNameRef.current !== null && deviceNameRef.current !== normalizedHostname;
      setProgressKey(renaming && !hermes ? "credentials.progressRenameRestart" : "credentials.progressHostname");
      try {
        await fetch("/setup-api/system/hostname", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ hostname: normalizedHostname }),
          signal: controller.signal,
        });
      } catch (hostnameErr) {
        if (hostnameErr instanceof DOMException && hostnameErr.name === "AbortError") return;
        // Non-fatal during setup: reboot at the end will still apply from config.
      }
      if (controller.signal.aborted) return;

      // Save system password if provided
      if (submission.password && submission.password !== savedPasswordRef.current) {
        setProgressKey("credentials.progressPassword");
        passwordInFlight = true;
        const res = await fetch("/setup-api/system/credentials", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            savedPasswordRef.current
              ? { password: submission.password, currentPassword: savedPasswordRef.current }
              : { password: submission.password },
          ),
          signal: controller.signal,
        });
        passwordInFlight = false;
        if (controller.signal.aborted) return;
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          setStatus({
            type: "error",
            message: data.error || t("credentials.failedSetPassword"),
          });
          return;
        }
        savedPasswordRef.current = submission.password;
        onPasswordSaved?.();
      }

      // Save hotspot settings
      setProgressKey(hotspotProgressKey(submission.hotspotEnabled, apStateRef.current));
      const hotspotRes = await fetch("/setup-api/system/hotspot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ssid: submission.hotspotName,
          password: submission.hotspotPassword || undefined,
          enabled: submission.hotspotEnabled,
        }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const hotspotData = await hotspotRes.json().catch(() => ({}));
      if (!hotspotRes.ok) {
        setStatus({
          type: "error",
          message: hotspotData.error || t("credentials.failedSaveHotspot"),
        });
        return;
      }

      // Decide whether this submit drops or moves the connection. Everything
      // stays on clawbox.local: when the setup AP actually restarted
      // (apRestarted) anyone on it must rejoin the renamed hotspot, and when the
      // device name changed the box reappears at a new *.local origin. Either
      // way the overlay probes until the box answers, then continues.
      const apRestarted = hotspotData.apRestarted === true;
      // A save whose AP toggle THREW is saved, not applied. The route now says
      // which of the two happened (`apAction`) instead of answering both with
      // apRestarted:false, and the owner is told rather than shown "Settings
      // saved!". The text comes from the route, like the error text above it.
      const apFailed = hotspotData.apAction === "failed";
      const apWarning = apFailed
        ? (typeof hotspotData.warning === "string" && hotspotData.warning.trim()
          ? hotspotData.warning
          : t("credentials.failedSaveHotspot"))
        : null;
      const currentHost = window.location.hostname.toLowerCase();
      const hostnameChanged =
        currentHost.endsWith(".local") && currentHost !== newHost && isAllowedRedirect;

      // The handoff wins over the AP warning, and only in one combination: the
      // device was ALSO renamed, so this origin is about to stop answering.
      // (`apRestarted` and `apFailed` are mutually exclusive — a toggle that
      // threw restarted nothing.) Holding a message on a page the box is no
      // longer reachable at would strand the customer, so the reconnect goes
      // first; the hotspot warning is still recoverable from Settings, where
      // the same verdict is read.
      if (apRestarted || hostnameChanged) {
        if (timeoutRef.current) clearTimeout(timeoutRef.current);
        setHandoff({
          targetUrl: hostnameChanged
            ? newSetupUrl.toString()
            : new URL("/setup", window.location.href).toString(),
          sameOrigin: !hostnameChanged,
          hotspotSsid: apRestarted && submission.hotspotEnabled ? submission.hotspotName : null,
          // A rename plus a failed AP toggle is the one combination where the
          // warning would otherwise be lost: this origin is about to stop
          // answering, so it travels with the reconnect instead of being held
          // on a page the box is leaving.
          notice: apWarning,
        });
        return;
      }

      if (apWarning) {
        setStatus({ type: "info", message: apWarning });
        setWarnedSubmissionKey(JSON.stringify(submission));
        // No auto-advance: the one thing that must not happen here is the
        // message being replaced by the next step before it has been read.
        return;
      }

      setStatus({
        type: "success",
        message: t("credentials.settingsSaved"),
      });
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      timeoutRef.current = setTimeout(() => onNext(), 1500);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (err instanceof TypeError && err.message.includes("fetch")) {
        // The save dropped this tab mid-flight — the AP restart (or device-name
        // change) took the connection down before the response arrived. Settings
        // are applied server-side; hand off to the reconnect overlay, which
        // probes clawbox.local (or the new name) until the box answers.
        const currentHost = window.location.hostname.toLowerCase();
        const hostnameChanged =
          currentHost.endsWith(".local") && currentHost !== newHost && isAllowedRedirect;
        // On this origin the overlay continues to step 4, which needs the
        // password (and the session its answer carries). A rename still hands
        // off: the old name may be what stopped answering, and the wizard at
        // the new one reopens this step, since no password was configured.
        if (passwordInFlight && !hostnameChanged) {
          setStatus({ type: "error", message: t("credentials.failedSetPassword") });
          return;
        }
        if (timeoutRef.current) clearTimeout(timeoutRef.current);
        setHandoff({
          targetUrl: hostnameChanged
            ? newSetupUrl.toString()
            : new URL("/setup", window.location.href).toString(),
          sameOrigin: !hostnameChanged,
          hotspotSsid: submission.hotspotEnabled ? submission.hotspotName : null,
        });
        return;
      }
      setStatus({
        type: "error",
        message: `Failed: ${err instanceof Error ? err.message : err}`,
      });
    } finally {
      if (!controller.signal.aborted) {
        setSaving(false);
        setProgressKey(null);
      }
    }
  };

  const inputBorder = (hasError: boolean) =>
    hasError
      ? "border-red-500 focus:border-red-500"
      : "border-[var(--hair-2)] focus:border-[var(--coral-bright)]";

  const EyeOpen = (
    <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 18 }}>visibility</span>
  );
  const EyeClosed = (
    <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 18 }}>visibility_off</span>
  );

  // Same expression the hostname validator uses, hoisted so the address the
  // customer reads and the border they see can never disagree.
  const normalizedHostname = hostname.trim().toLowerCase().replace(/\.local$/, "");
  const hostnameValid = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(normalizedHostname);
  const displayHostname = normalizedHostname || "clawbox";

  // A field that is the reason the save failed cannot stay behind a
  // disclosure: once validation has run and rejected it, it is open whatever
  // the customer last chose, and the red border is on screen with the message.
  const nameVisible = nameOpen || (touched && !hostnameValid);
  const hotspotNameVisible =
    hotspotEnabled && (hotspotNameOpen || (touched && !hotspotName.trim()));

  // The hotspot password and its confirmation are the only fields on this
  // screen that a disclosure could turn into a silent blocker: unlike the two
  // names, nothing is read back from the device to stand in for them, and the
  // primary action is unavailable until both are supplied. So the row that
  // opens them is never merely a chevron — while they are missing it carries
  // the requirement itself ("Minimum 8 characters", the same words the field's
  // own placeholder uses), in amber, directly above the button it is holding.
  // And once validation has actually rejected them the panel is open with its
  // red borders whatever the customer last chose, exactly as the device name
  // above behaves.
  const hotspotSecretMissing = !hotspotPassword || !confirmHotspotPassword;
  const hotspotSecretInvalid =
    hotspotSecretMissing ||
    hotspotPassword.length < 8 ||
    hotspotPassword !== confirmHotspotPassword;
  const hotspotSecretVisible =
    hotspotEnabled && (hotspotSecretOpen || (touched && hotspotSecretInvalid));

  // The same expression the button has always been disabled by, split in two
  // so the button can paint the two reasons differently: "not yet" (something
  // is still missing) is a quiet control, while "in flight" keeps its coral —
  // the action is happening, and coral means ACTION.
  const systemSecretMissing = !password || !confirmPassword;
  const hotspotSecretOutstanding = hotspotEnabled && hotspotSecretMissing;
  const incomplete = systemSecretMissing || hotspotSecretOutstanding;

  // What is wrong with a password AS IT IS TYPED, said under the field it is
  // wrong in. `validate` only speaks when Save is pressed, and Save is
  // unavailable while any other field is still empty — so a system password
  // that was too short or did not match got no message at all, and the only
  // words on screen were the hint about the hotspot password (2026-10-13
  // smoke test). The same keys `validate` uses, so the two cannot disagree.
  const systemPasswordError = fieldTooShort(password) ? "credentials.passwordMinLength" : null;
  const systemConfirmError = confirmMismatch(password, confirmPassword) ? "credentials.passwordsDontMatch" : null;
  const hotspotPasswordError =
    hotspotEnabled && fieldTooShort(hotspotPassword) ? "credentials.hotspotPasswordMinLength" : null;
  const hotspotConfirmError =
    hotspotEnabled && confirmMismatch(hotspotPassword, confirmHotspotPassword)
      ? "credentials.hotspotPasswordsDontMatch"
      : null;
  const fieldErrorMessages = [systemPasswordError, systemConfirmError, hotspotPasswordError, hotspotConfirmError]
    .filter((key): key is string => key !== null)
    .map((key) => t(key));

  // What Save would send right now, built the way `validate` builds it, so it
  // can be compared with the submission the hotspot notice was shown for.
  const currentSubmission: CredentialsSubmission = {
    hostname: normalizedHostname,
    password,
    hotspotEnabled,
    hotspotName: hotspotEnabled ? hotspotName.trim() : "ClawBox-Setup",
    hotspotPassword: hotspotEnabled ? hotspotPassword : "",
  };
  const continuesPastWarning =
    warnedSubmissionKey !== null
    && password === confirmPassword
    && (!hotspotEnabled || hotspotPassword === confirmHotspotPassword)
    && JSON.stringify(currentSubmission) === warnedSubmissionKey;
  const blocked = saving || incomplete;

  // Why the button will not move, in the same words as the fields it is
  // waiting on. A disabled control that explains nothing is the whole defect:
  // the only clue used to be a grey "Minimum 8 characters" on a collapsed row
  // the owner had no reason to open.
  //
  // A system password that is WRONG outranks a hotspot password that is merely
  // not typed yet: the owner is looking at the field they just filled, and a
  // hint about a different password reads as the answer to it.
  // Only while the button IS unavailable: once every field is filled the
  // message under the field is the whole story, and Save answers for itself.
  const blockedReasonKey = saving || !incomplete
    ? null
    : systemSecretMissing && hotspotSecretOutstanding && !systemPasswordError && !systemConfirmError
      ? "credentials.blockedBoth"
      : systemPasswordError ?? systemConfirmError ?? (systemSecretMissing
        ? "credentials.blockedSystem"
        : hotspotSecretOutstanding
          ? "credentials.blockedHotspot"
          : hotspotPasswordError ?? hotspotConfirmError);

  // The second half of the disclosure's promise (see `hotspotSecretOpen`):
  // both system passwords in and the hotspot secret still empty means this is
  // the last outstanding field, so re-open the panel that holds it — once.
  useEffect(() => {
    if (reopenedForSystemPassword.current) return;
    if (systemSecretMissing || !hotspotSecretOutstanding) return;
    reopenedForSystemPassword.current = true;
    setHotspotSecretOpen(true);
  }, [systemSecretMissing, hotspotSecretOutstanding]);

  return (
    <div className="w-full max-w-[520px]" data-testid="setup-step-credentials">
      {handoff && (
        <CredentialsHandoffOverlay
          hermes={hermes}
          targetUrl={handoff.targetUrl}
          sameOrigin={handoff.sameOrigin}
          hotspotSsid={handoff.hotspotSsid}
          notice={handoff.notice ?? null}
          onContinue={onNext}
        />
      )}
      {pending && !handoff && (
        <CredentialsWriteDownDialog
          hermes={hermes}
          systemPassword={pending.password}
          hotspotPassword={pending.hotspotEnabled ? pending.hotspotPassword : null}
          hotspotSsid={pending.hotspotName}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            const submission = pending;
            setPending(null);
            void save(submission);
          }}
        />
      )}
      <div className="card-surface rounded-[var(--r-3)] p-[var(--s-5)] sm:p-[var(--s-7)]">
        <h1
          className="font-bold font-display mb-[var(--s-2)]"
          style={{ fontSize: "var(--t-6)", lineHeight: 1.15 }}
        >
          {t("credentials.title")}
        </h1>
        <p
          className="text-[var(--text-secondary)] mb-[var(--s-6)]"
          style={{ fontSize: "var(--t-4)", lineHeight: 1.6 }}
        >
          {t("credentials.description")}
        </p>

        {/* ── The address ──
            The new address of the box is the outcome of this screen, so it is
            stated as a fact rather than inferred from a text input with a
            suffix. The name behind it already has a working value read back
            from the device, so the field itself is one tap away instead of
            costing a label, a 48px control and a help line on first paint. */}
        <div className="mb-[var(--s-6)] rounded-[var(--r-1)] border border-[var(--border-subtle)] bg-[var(--fill-1)]">
          <button
            type="button"
            onClick={() => setNameOpen((v) => !v)}
            aria-expanded={nameVisible}
            aria-controls="cred-hostname-panel"
            aria-label={`${t("credentials.localUrlLabel")}: http://${displayHostname}.local`}
            className="flex w-full items-center gap-[var(--s-3)] min-h-[48px] px-[var(--s-4)] py-[var(--s-2)] text-left bg-transparent border-none rounded-[var(--r-1)] cursor-pointer hover:bg-[var(--fill-2)]"
            style={{ transition: "background-color var(--d-2) var(--ease-standard)" }}
          >
            <span
              className="flex-1 min-w-0 font-mono break-all text-[var(--text-secondary)]"
              style={{ fontSize: "var(--t-4)", lineHeight: 1.4 }}
            >
              http://
              <em className="not-italic text-[var(--coral-bright)]">{displayHostname}</em>
              .local
            </span>
            <span
              aria-hidden="true"
              className="material-symbols-rounded shrink-0 text-[var(--text-muted)]"
              style={{ fontSize: 18 }}
            >
              edit
            </span>
          </button>

          {nameVisible && (
            <div
              id="cred-hostname-panel"
              className="border-t border-[var(--hair)] px-[var(--s-4)] pt-[var(--s-3)] pb-[var(--s-4)]"
            >
              <FieldLabel htmlFor="cred-hostname">{t("credentials.localUrlLabel")}</FieldLabel>
              <div
                className={`flex items-center bg-[var(--fill-2)] border rounded-[var(--r-2)] overflow-hidden ${
                  touched && !hostnameValid
                    ? "border-red-500"
                    : "border-[var(--hair-2)] focus-within:border-[var(--coral-bright)]"
                }`}
                style={FIELD_MOTION}
              >
                <input
                  id="cred-hostname"
                  type="text"
                  value={hostname}
                  onChange={(e) => {
                    ownerSetRef.current.hostname = true;
                    setHostname(e.target.value);
                  }}
                  onKeyDown={(e) => { if (e.key === "Enter") requestSave(); }}
                  maxLength={63}
                  placeholder="clawbox"
                  autoComplete="off"
                  spellCheck={false}
                  className="flex-1 min-w-0 min-h-[48px] pl-[var(--s-4)] pr-[var(--s-1)] py-[var(--s-3)] bg-transparent text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
                  style={T_FIELD}
                />
                <span
                  className="shrink-0 pr-[var(--s-4)] font-mono text-[var(--text-muted)] select-none"
                  style={{ fontSize: "var(--t-4)" }}
                >
                  .local
                </span>
              </div>
              <p
                className="mt-[var(--s-2)] text-[var(--text-muted)]"
                style={{ fontSize: "var(--t-2)", lineHeight: 1.5 }}
              >
                {t("credentials.localUrlHelp")}
              </p>
            </div>
          )}
        </div>

        {/* ── System password ── */}
        <SectionHead>{t("credentials.systemPassword")}</SectionHead>

        <div className="mb-[var(--s-5)]">
          <FieldLabel htmlFor="cred-password">{t("credentials.newPassword")}</FieldLabel>
          <div className="relative">
            <input
              id="cred-password"
              type={showPassword ? "text" : "password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") requestSave();
              }}
              placeholder={t("credentials.minChars")}
              autoComplete="new-password"
              aria-invalid={systemPasswordError ? true : undefined}
              aria-describedby={systemPasswordError ? "cred-password-error" : undefined}
              className={`${FIELD} ${FIELD_PAD_REVEAL} ${inputBorder((touched && !password) || Boolean(systemPasswordError))}`}
              style={{ ...T_FIELD, ...FIELD_MOTION }}
            />
            <button
              type="button"
              onClick={() => setShowPassword((v) => !v)}
              aria-label={showPassword ? t("login.hidePassword") : t("login.showPassword")}
              className={REVEAL}
            >
              {showPassword ? EyeClosed : EyeOpen}
            </button>
          </div>
          {systemPasswordError && <FieldError id="cred-password-error">{t(systemPasswordError)}</FieldError>}
        </div>

        <div className="mb-[var(--s-6)]">
          <FieldLabel htmlFor="cred-confirm">{t("credentials.confirmPassword")}</FieldLabel>
          <div className="relative">
            <input
              id="cred-confirm"
              type={showConfirm ? "text" : "password"}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") requestSave();
              }}
              placeholder={t("credentials.reenterPassword")}
              autoComplete="new-password"
              aria-invalid={systemConfirmError ? true : undefined}
              aria-describedby={systemConfirmError ? "cred-confirm-error" : undefined}
              className={`${FIELD} ${FIELD_PAD_REVEAL} ${inputBorder((touched && !confirmPassword) || Boolean(systemConfirmError))}`}
              style={{ ...T_FIELD, ...FIELD_MOTION }}
            />
            <button
              type="button"
              onClick={() => setShowConfirm((v) => !v)}
              aria-label={showConfirm ? t("login.hidePassword") : t("login.showPassword")}
              className={REVEAL}
            >
              {showConfirm ? EyeClosed : EyeOpen}
            </button>
          </div>
          {systemConfirmError && <FieldError id="cred-confirm-error">{t(systemConfirmError)}</FieldError>}
        </div>

        {/* ── Hotspot ──
            The switch, the network's name and what the switch's position means
            are one object, so they share one bordered surface instead of being
            a heading, a control floated to the right of it and a caption. The
            name is shown, not typed: renaming it is behind the same edit
            affordance as the device name. */}
        <SectionHead>{t("credentials.hotspotSettings")}</SectionHead>

        <div className="rounded-[var(--r-1)] border border-[var(--border-subtle)] bg-[var(--fill-1)]">
          <div className="flex items-center gap-[var(--s-2)] pl-[var(--s-4)] pr-[var(--s-2)]">
            <div className="flex-1 min-w-0 py-[var(--s-2)]">
              <div className="flex items-center gap-[var(--s-1)]">
                <span
                  className="min-w-0 truncate text-[var(--text-primary)]"
                  style={{ fontSize: "var(--t-4)", fontWeight: "var(--w-label)" }}
                >
                  {hotspotName || "ClawBox-Setup"}
                </span>
                {hotspotEnabled && (
                  <button
                    type="button"
                    onClick={() => setHotspotNameOpen((v) => !v)}
                    aria-expanded={hotspotNameVisible}
                    aria-controls="hotspot-name-panel"
                    aria-label={t("credentials.hotspotName")}
                    className="grid place-items-center shrink-0 w-8 h-8 -my-1 rounded-[var(--r-1)] bg-transparent border-none cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-3)]"
                  >
                    <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 16 }}>edit</span>
                  </button>
                )}
              </div>
              <p
                className="mt-[var(--s-0)] text-[var(--text-muted)]"
                style={{ fontSize: "var(--t-1)", lineHeight: 1.5 }}
              >
                {hotspotEnabled
                  ? t("credentials.hotspotChangesApply")
                  : t("credentials.hotspotDisabled")}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={hotspotEnabled}
              aria-label={t("credentials.enableHotspot")}
              onClick={() => {
                ownerSetRef.current.hotspotEnabled = true;
                setHotspotEnabled((v) => !v);
              }}
              className="grid place-items-center shrink-0 h-12 px-[var(--s-1)] bg-transparent border-none cursor-pointer"
            >
              <span
                aria-hidden="true"
                className={`relative block w-[46px] h-[26px] rounded-[var(--r-full)] ${
                  hotspotEnabled ? "bg-[var(--coral-bright)]" : "bg-[var(--fill-3)]"
                }`}
                style={{ transition: "background-color var(--d-2) var(--ease-standard)" }}
              >
                <span
                  className="absolute top-[3px] left-[3px] block w-5 h-5 rounded-[var(--r-full)] bg-white"
                  style={{
                    transform: hotspotEnabled ? "translateX(20px)" : "translateX(0)",
                    transition: "transform var(--d-1) var(--ease-standard)",
                  }}
                />
              </span>
            </button>
          </div>

          {hotspotNameVisible && (
            <div
              id="hotspot-name-panel"
              className="border-t border-[var(--hair)] px-[var(--s-4)] pt-[var(--s-3)] pb-[var(--s-4)]"
            >
              <FieldLabel htmlFor="hotspot-name">{t("credentials.hotspotName")}</FieldLabel>
              <input
                id="hotspot-name"
                type="text"
                value={hotspotName}
                onChange={(e) => {
                  ownerSetRef.current.hotspotName = true;
                  setHotspotName(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") requestSave();
                }}
                maxLength={32}
                className={`${FIELD} ${FIELD_PAD} ${inputBorder(touched && !hotspotName.trim())}`}
                style={{ ...T_FIELD, ...FIELD_MOTION }}
              />
            </div>
          )}

          {/* The hotspot's password belongs to the hotspot, so it lives on the
              hotspot's own surface rather than floating below the card. The
              row stays put when the panel opens: a disclosure trigger that
              unmounts itself drops keyboard focus on the floor. */}
          {hotspotEnabled && (
            <button
              type="button"
              onClick={() => setHotspotSecretOpen((v) => !v)}
              aria-expanded={hotspotSecretVisible}
              aria-controls="hotspot-secret-panel"
              className={`flex w-full items-center gap-[var(--s-3)] min-h-[var(--h-control)] px-[var(--s-4)] py-[var(--s-2)] text-left bg-transparent border-t border-[var(--hair)] cursor-pointer hover:bg-[var(--fill-2)] ${
                hotspotSecretVisible ? "" : "rounded-b-[var(--r-1)]"
              }`}
              style={{ transition: "background-color var(--d-2) var(--ease-standard)" }}
            >
              {/* Also the open panel's heading — the field below it is not
                  labelled twice, it borrows this one through aria-labelledby. */}
              <span
                id="hotspot-secret-label"
                className="flex-1 min-w-0 text-[var(--text-secondary)]"
                style={T_LABEL}
              >
                {t("credentials.hotspotPassword")}
              </span>
              {/* Closed, the row answers "what is behind this?" — and while the
                  answer is "nothing yet", it states the rule the field will be
                  judged by rather than a decorative asterisk, so the reason the
                  primary action below is unavailable is never off screen. Open,
                  the field speaks for itself. */}
              {hotspotSecretVisible ? null : hotspotSecretMissing ? (
                <span
                  className="shrink-0 px-[var(--s-2)] py-[var(--s-0)] rounded-[var(--r-1)] border border-[var(--amber-edge)] bg-[var(--amber-wash)] text-[var(--amber-ink)]"
                  style={{
                    fontSize: "var(--t-1)",
                    fontWeight: "var(--w-label)",
                    lineHeight: "var(--lh-tight)",
                  }}
                >
                  {t("credentials.minChars")}
                </span>
              ) : (
                <span
                  aria-hidden="true"
                  className="shrink-0 text-[var(--text-muted)]"
                  style={{ fontSize: "var(--t-4)", fontFamily: "var(--f-mono)" }}
                >
                  ••••••••
                </span>
              )}
              <span
                aria-hidden="true"
                className="material-symbols-rounded shrink-0 text-[var(--text-muted)]"
                style={{ fontSize: 18 }}
              >
                {hotspotSecretVisible ? "expand_less" : "edit"}
              </span>
            </button>
          )}

          {hotspotSecretVisible && (
            <div
              id="hotspot-secret-panel"
              className="border-t border-[var(--hair)] px-[var(--s-4)] pt-[var(--s-3)] pb-[var(--s-4)]"
            >
              <div className="relative">
                <input
                  id="hotspot-password"
                  aria-labelledby="hotspot-secret-label"
                  type={showHotspotPassword ? "text" : "password"}
                  value={hotspotPassword}
                  onChange={(e) => setHotspotPassword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") requestSave();
                  }}
                  placeholder={t("credentials.minChars")}
                  aria-invalid={hotspotPasswordError ? true : undefined}
                  aria-describedby={hotspotPasswordError ? "hotspot-password-error" : undefined}
                  className={`${FIELD} ${FIELD_PAD_REVEAL} ${inputBorder((touched && (!hotspotPassword || hotspotPassword !== confirmHotspotPassword)) || Boolean(hotspotPasswordError))}`}
                  style={{ ...T_FIELD, ...FIELD_MOTION }}
                />
                <button
                  type="button"
                  onClick={() => setShowHotspotPassword((v) => !v)}
                  aria-label={showHotspotPassword ? t("login.hidePassword") : t("login.showPassword")}
                  className={REVEAL}
                >
                  {showHotspotPassword ? EyeClosed : EyeOpen}
                </button>
              </div>
              {hotspotPasswordError && <FieldError id="hotspot-password-error">{t(hotspotPasswordError)}</FieldError>}

              <div className="mt-[var(--s-3)]">
                <FieldLabel htmlFor="hotspot-confirm">
                  {t("credentials.confirmHotspotPassword")}
                </FieldLabel>
                <div className="relative">
                  <input
                    id="hotspot-confirm"
                    type={showConfirmHotspot ? "text" : "password"}
                    value={confirmHotspotPassword}
                    onChange={(e) => setConfirmHotspotPassword(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") requestSave();
                    }}
                    placeholder={t("credentials.reenterHotspot")}
                    aria-invalid={hotspotConfirmError ? true : undefined}
                    aria-describedby={hotspotConfirmError ? "hotspot-confirm-error" : undefined}
                    className={`${FIELD} ${FIELD_PAD_REVEAL} ${inputBorder((touched && hotspotPassword !== confirmHotspotPassword) || Boolean(hotspotConfirmError))}`}
                    style={{ ...T_FIELD, ...FIELD_MOTION }}
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmHotspot((v) => !v)}
                    aria-label={showConfirmHotspot ? t("login.hidePassword") : t("login.showPassword")}
                    className={REVEAL}
                  >
                    {showConfirmHotspot ? EyeClosed : EyeOpen}
                  </button>
                </div>
                {hotspotConfirmError && <FieldError id="hotspot-confirm-error">{t(hotspotConfirmError)}</FieldError>}
              </div>
            </div>
          )}
        </div>

        {/* A refusal `validate` words exactly as a field already does is not
            said twice: the sentence is under the field it is about. */}
        {status && !(status.type === "error" && fieldErrorMessages.includes(status.message)) && (
          <StatusMessage type={status.type} message={status.message} />
        )}

        {/* A disabled primary reads "not yet", not "broken": the product's own
            quiet-control recipe, solid. Opacity is deliberately not the signal
            — a button becoming unavailable is a fact, not a fade. */}
        <div className="mt-[var(--s-6)] flex flex-wrap items-center gap-x-[var(--s-4)] gap-y-[var(--s-2)]">
          <button
            type="button"
            onClick={requestSave}
            disabled={blocked}
            aria-describedby={blockedReasonKey ? "credentials-blocked-reason" : undefined}
            className={`w-full sm:w-auto inline-flex items-center justify-center gap-[var(--s-2)] min-h-[48px] px-[var(--s-6)] rounded-[var(--r-1)] ${
              incomplete
                ? "bg-[var(--fill-2)] border border-[var(--hair-2)] text-[var(--text-muted)] cursor-not-allowed"
                : `btn-gradient text-white ${saving ? "cursor-wait" : "cursor-pointer"}`
            }`}
            style={{
              fontSize: "var(--t-5)",
              fontWeight: "var(--w-label)",
              transition:
                "background-color var(--d-2) var(--ease-standard), border-color var(--d-2) var(--ease-standard), color var(--d-2) var(--ease-standard)",
            }}
          >
            {saving && (
              <span
                aria-hidden="true"
                className="inline-block w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin"
              />
            )}
            {saving
              ? t("saving")
              : continuesPastWarning
                ? t("continue")
                : t("credentials.saveAndContinue")}
          </button>
          {/* Beside the button, not buried up the form: the reason is only
              useful where the owner is looking when nothing happens. `status`
              announces it politely rather than interrupting whatever the
              screen reader is saying about the field being typed in. */}
          {blockedReasonKey && (
            <p
              id="credentials-blocked-reason"
              role="status"
              data-testid="credentials-blocked-reason"
              className="m-0 text-[var(--amber-ink)]"
              style={{
                fontSize: "var(--t-2)",
                lineHeight: "var(--lh-tight)",
              }}
            >
              {t(blockedReasonKey)}
            </p>
          )}
          {/* The same slot, which is free while saving: the button cannot be
              blocked then. Polite, like the reason above — it changes as each
              request starts, and must not talk over the reconnect overlay. */}
          {saving && progressKey && (
            <p
              role="status"
              data-testid="credentials-save-progress"
              className="m-0 text-[var(--text-secondary)]"
              style={{
                fontSize: "var(--t-2)",
                lineHeight: "var(--lh-tight)",
              }}
            >
              {t(progressKey)}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
