/**
 * English copy for the system-password card in Settings › System, its
 * "write this password down" confirmation dialog, and the saved-Wi-Fi password
 * editor that shares the same status line (TASK-458).
 *
 * Two sentences are split across several keys because the rendered paragraph
 * wraps part of itself in a `<span>` (a `font-mono` `sudo`, an emphasised
 * "web sign-in, SSH, and sudo"). Markup never belongs in a catalogue value, so
 * the component re-assembles prefix + span + suffix; translators get whole
 * clauses and the suffix keys therefore start with the punctuation that
 * follows the span.
 */
export const settingsSecurityEn: Record<string, string> = {
  // === Sidebar sections that had no key at all ===
  "settings.localAi": "Local AI",
  "settings.localModels": "Local Models",
  "settings.voice": "Voice",
  // Settings → Coding Agent: the page the Coding Agent app's own settings
  // moved to. The hint is the one sentence under the title.
  "settings.codingAgent": "Coding Agent",
  "settings.codingAgentHint": "Let the assistant hand whole coding tasks to a Claude Code run on this box, and set how far a run may go.",

  // === Settings → AI: the cloud-provider list (AiProviderList) ===
  // One row per connected provider with a switch and a sign-out each, the
  // sign-out naming the row's own provider ({name}). The locked hint is the
  // way out of the one thing both refuse (the default, except ClawBox AI's
  // sign-out); the empty line points at the connect panel below the list.
  // The "Default" badge itself is deliberately NOT here: desktop-translations
  // already carries `settings.providers.default` for ProviderDefaultHero, and
  // this catalogue merges LAST in translations.ts, so a second copy would
  // shadow the hero's and the two would drift apart unnoticed.
  "settings.providers.title": "Cloud providers",
  "settings.providers.hint": "The default answers first; a switched-off provider keeps its sign-in but is never used.",
  "settings.providers.readError": "The provider list could not be read from the box. Showing the last known state.",
  "settings.providers.changeFailed": "Could not change the provider.",
  "settings.providers.enable": "Enable {name}",
  "settings.providers.switchedOff": "Switched off",
  "settings.providers.makeDefault": "Make default",
  "settings.providers.lockedHint": "Make another provider the default first.",
  "settings.providers.signOut": "Sign out of {name}",
  "settings.providers.signOutShort": "Sign out",
  "settings.providers.signOutConfirm": "Tap again",
  "settings.providers.signOutConfirmNamed": "Tap again to sign out of {name}",
  "settings.providers.signingOut": "Signing out…",
  "settings.providers.connecting": "Connecting…",
  "settings.providers.signOutRestarting": "The assistant is restarting to finish — back in about a minute.",
  "settings.providers.signOutFailed": "Could not sign out of {name}.",
  "settings.providers.signOutTimedOut": "The box took too long to answer. The list has been read again — if {name} is no longer in it, the sign-out went through.",
  "settings.providers.signedOut": "Signed out of {name}. Sign in again below to use it.",
  "settings.providers.empty": "No provider is connected yet — connect one below.",

  // === Which credential runs (TASK-2055 keeps one row, so the row says which) ===
  // "using" prefixes both so the pair reads as one phrase beside the state:
  // "Connected · using API key". OpenAI's two stores are an API key and a
  // ChatGPT sign-in, and both make the single row say "Connected".
  "settings.providers.laneApiKey": "using API key",
  "settings.providers.laneSignIn": "using ChatGPT sign-in",

  // === System password card ===
  "settings.security.passwordLabel": "Password",
  "settings.security.passwordHintPrefix": "Used for web sign-in, SSH, and",
  "settings.security.passwordHintSuffix": ". Updating it here changes all three.",
  "settings.security.currentPassword": "Current password",
  "settings.security.newPassword": "New password",
  "settings.security.newPasswordPlaceholder": "New password (8+ characters)",
  "settings.security.confirmNewPassword": "Confirm new password",
  "settings.security.hideCurrentPassword": "Hide current password",
  "settings.security.showCurrentPassword": "Show current password",
  "settings.security.hideNewPassword": "Hide new password",
  "settings.security.showNewPassword": "Show new password",
  "settings.security.hideConfirmPassword": "Hide confirm password",
  "settings.security.showConfirmPassword": "Show confirm password",
  "settings.security.clearAndReenter": "Clear and re-enter current password",
  "settings.security.reenter": "Re-enter",
  "settings.security.checking": "Checking…",
  "settings.security.verify": "Verify",
  "settings.security.passwordsDontMatchYet": "Passwords don't match yet",
  "settings.security.saving": "Saving…",
  "settings.security.updatePassword": "Update password",

  // === "Write this password down" confirmation dialog ===
  "settings.security.confirmTitle": "Write this password down",
  "settings.security.confirmBodyPrefix": "This will change your password for",
  "settings.security.confirmBodyScope": "web sign-in, SSH, and sudo",
  "settings.security.confirmBodySuffix": ". If you forget it, you may be locked out of the device entirely and need a factory reset to recover.",
  "settings.security.hidePassword": "Hide password",
  "settings.security.revealPassword": "Reveal password",
  "settings.security.hide": "Hide",
  "settings.security.reveal": "Reveal",
  "settings.security.confirmChange": "I’ve written it down — change",

  // === Validation and status ===
  "settings.security.errorTooShort": "New password must be at least 8 characters",
  "settings.security.errorMismatch": "New passwords don't match",
  "settings.security.errorSameAsCurrent": "New password must differ from current",
  "settings.security.errorInvalidChars": "Password contains invalid characters",
  "settings.security.verificationFailed": "Verification failed",
  "settings.twoFactor.title": "Two-factor sign-in",
  "settings.twoFactor.hint": "After the password, the sign-in asks for a 6-digit code from an authenticator app such as Google Authenticator, Authy or 1Password, on the local network and through Remote Access. This covers the owner's sign-in only: other users sign in as before.",
  "settings.twoFactor.on": "On",
  "settings.twoFactor.off": "Off",
  "settings.twoFactor.offNote": "If the phone and the recovery codes are both lost, it can only be turned off on the box itself, over SSH or a local console. A phone paired by QR code needs no code.",
  "settings.twoFactor.turnOn": "Turn on two-factor sign-in",
  "settings.twoFactor.continue": "Continue",
  "settings.twoFactor.scan": "Scan this QR code with your authenticator app, or type the key into it, then enter the 6-digit code the app shows.",
  "settings.twoFactor.keyLabel": "Key",
  "settings.twoFactor.codePlaceholder": "6-digit code",
  "settings.twoFactor.sessionsNote": "Turning it on signs out every other browser and paired phone; this one stays signed in.",
  "settings.twoFactor.confirm": "Turn on",
  "settings.twoFactor.recoveryTitle": "Recovery codes",
  "settings.twoFactor.recoveryHint": "Each code signs you in once in place of the 6-digit code. They are shown only now: copy or download them and keep them somewhere safe.",
  "settings.twoFactor.copy": "Copy",
  "settings.twoFactor.copied": "Copied",
  "settings.twoFactor.download": "Download",
  "settings.twoFactor.done": "I have saved them",
  "settings.twoFactor.recoveryLeft": "Recovery codes left: {count}",
  "settings.twoFactor.turnOff": "Turn off",
  "settings.twoFactor.offHint": "Enter your password and a 6-digit code from the app, or a recovery code.",
  "settings.twoFactor.offCodePlaceholder": "6-digit code or recovery code",
  "settings.twoFactor.turnedOn": "Two-factor sign-in is on.",
  "settings.twoFactor.turnedOff": "Two-factor sign-in is off.",
  "settings.twoFactor.badCode": "That code is not right or was already used. Check the time on your phone and try again.",
  "settings.twoFactor.expired": "This setup has expired. Start again.",
  "settings.twoFactor.failed": "Two-factor sign-in could not be changed.",
  "settings.twoFactor.onNotEnded": "Two-factor sign-in is on, but other browsers and paired phones may still be signed in. Save these codes, then turn it off and on again.",
  "settings.twoFactor.unreadable": "Two-factor sign-in is on, but its settings cannot be read, so the sign-in refuses the password alone. On the box itself (SSH or a local console), run: {command}",
  "settings.security.updateSuccess": "Password updated. Use the new password next time you sign in or SSH.",
  "settings.security.trialPasswordHint": "This ClawBox has no password of yours yet. Choose one to sign in again later; it is also the password for SSH and sudo.",
  "settings.security.trialPasswordPrompt": "Set a password for your ClawBox so you can sign in again later.",
  "settings.security.failed": "Failed",

  // === Saved Wi-Fi password editor ===
  "settings.security.wifiPasswordLength": "Password must be 8–63 characters",
  "settings.security.wifiPasswordUpdated": "Password updated for {ssid}",
};
