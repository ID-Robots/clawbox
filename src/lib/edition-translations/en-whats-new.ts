/**
 * English copy for the desktop's "What's new in 4.5" card (TASK-1059, TASK-1195).
 *
 * The highlights are taken from RELEASE-NOTES-4.5.0.md. They name only what
 * the release shipped. When the release notes change, change this too. Each
 * has a full body (the /updating screen's panel) and a short summary (one
 * slide of the desktop card).
 *
 * The 4.3 highlights below them are no longer on the card. They stay because
 * the /updating screen's showcase still carries the live demos made for them,
 * keyed by their title keys, and its tests run those demos on this copy.
 *
 * WHERE THE EDITIONS DIFFER: the plan section's edition-switch line. An
 * OpenClaw box can be switched to Hermes, and a Hermes box can be switched
 * back to OpenClaw. Both need the Max plan. They are two keys, and the card
 * picks between them. The catalogue never branches on the edition.
 */
export const whatsNewEn: Record<string, string> = {
  "whatsNew.title": "What's new in 4.5",
  "whatsNew.subtitle": "This box now runs ClawBox {version}.",
  "whatsNew.highlightsLabel": "Highlights of ClawBox 4.5",

  "whatsNew.phoneTitle": "ClawBox on your phone",
  "whatsNew.phoneBody":
    "On a phone, apps open full screen. Swipe in from the edge to go back, swipe up from the bottom to go home, and swipe up and hold for Recents, one card per open app. Held upright, the home screen shows your apps on pages you swipe through, and you can drag an icon to any free spot.",
  "whatsNew.oneClaudeSignInTitle": "One Claude sign-in for the whole box",
  "whatsNew.oneClaudeSignInBody":
    "On OpenClaw, a Claude sign-in for the chat in Settings → AI Models → Anthropic now serves the Coding Agent too. The chat and the Coding Agent use the same account, with no second sign-in and no Connect Anthropic step.",
  "whatsNew.makeAnAppTitle": "Make me an app",
  "whatsNew.makeAnAppBody":
    "Ask the assistant for an app and it makes a real one on the desktop. For a bigger app it starts a Coding Agent run and tells you its run id. Scripts, commands and questions still get a plain answer.",
  "whatsNew.securityCheckTitle": "A daily security check in ClawKeep",
  "whatsNew.securityCheckBody":
    "Once a day ClawKeep looks for security updates, open ports, a missing firewall and, on OpenClaw, an assistant that is stuck, and shows what it found on a Security scan card. It fixes things only when you switch on Enable auto fixes.",

  // The card's slides: one highlight each, so each gets a one- or two-line
  // summary. The bodies above stay whole for the /updating screen's panel.
  "whatsNew.phoneSummary":
    "On a phone, apps open full screen. Swipe in from the edge to go back, and swipe up and hold for Recents.",
  "whatsNew.oneClaudeSignInSummary":
    "On OpenClaw, one Claude sign-in serves both the chat and the Coding Agent.",
  "whatsNew.makeAnAppSummary":
    "Ask the assistant for an app and it makes a real one on the desktop, or starts the Coding Agent for a bigger one.",
  "whatsNew.securityCheckSummary":
    "ClawKeep checks the box once a day, and fixes things only when you switch on Enable auto fixes.",

  // 4.3's highlights, kept for the /updating showcase's demos (see above).
  "whatsNew.screenshotTitle": "Screenshots, built in",
  "whatsNew.screenshotBody":
    "The new Screenshot app captures the whole screen, an area or one window, and lets you mark the picture up before it is saved to the Screenshots folder in Files. Print Screen, Ctrl+Shift+S or the Screenshot button beside the clock takes one in a single step.",
  "whatsNew.sharedBrowserTitle": "One browser for you and your assistant",
  "whatsNew.sharedBrowserBody":
    "The browser your assistant uses is now the one on the box's own desktop, shown in Agent Browser. Sign in to a site there once and the assistant can use it, and you can watch it work. It opens and closes only its own tabs.",
  "whatsNew.publicLinksTitle": "Share an app with a public link",
  "whatsNew.publicLinksBody":
    "Right-click an app the Coding Agent built and choose Create public link. Visitors reach only that app, for a set time or until you disable the link, and you can ask them for a password.",
  "whatsNew.grokTitle": "xAI Grok, and model changes without a restart",
  "whatsNew.grokBody":
    "On OpenClaw, xAI Grok can be set up with an API key or a SuperGrok or X Premium sign-in. Changing the model, or switching Local AI on or off, no longer restarts the assistant in most cases, so the chat carries on.",
  "whatsNew.holdToTalkTitle": "Hold to talk",
  "whatsNew.holdToTalkBody":
    "Hold the chat's microphone button, or F8, while you speak, and let go to send. Spoken replies download several times smaller, and Settings → Voice can play every reply aloud, including replies to questions you typed.",
  "whatsNew.agentChartTitle": "The Coding Agent, on a live chart",
  "whatsNew.agentChartBody":
    "The Coding Agent opens on a chart of its agents at work. You can message a run while it works, extra runs and teams wait in line instead of being refused, and Fix CI sends a pull request whose checks failed back to be fixed.",
  "whatsNew.primeRadiantTitle": "Prime Radiant, a living wiki",
  "whatsNew.primeRadiantBody":
    "A new app that keeps a wiki for you. Point it at your documents and it writes a page for each one, listing the facts it found with where each came from and how sure it is. Every night it tidies the wiki, looks for facts that contradict each other, and asks you about anything it cannot settle alone.",
  "whatsNew.runReportsTitle": "Coding runs report back in the chat",
  "whatsNew.runReportsBody":
    "When the assistant starts a coding run for you, the chat hears how it ended and the assistant tells you without being asked, including a deliverable that is missing or work still running. While it works, a run can send the assistant a question, a blocker or a milestone.",
  "whatsNew.updateAsksTitle": "Updates that ask before they stop your agents",
  "whatsNew.updateAsksBody":
    "While coding runs or assistant tasks are working, Update asks first: Cancel waits for them, Update anyway goes ahead. The box reboots only when the update needs a boot, and the update screen shows what is new while you wait.",
  "whatsNew.installQueueTitle": "Local AI installs wait in line",
  "whatsNew.installQueueBody":
    "Start a Local AI install while another one runs and it waits its turn instead of being refused. Its card says what it is waiting for, it starts by itself, and you can cancel it.",
  "whatsNew.jobAlertsTitle": "Alerts for scheduled jobs",
  "whatsNew.jobAlertsBody":
    "When one of the assistant's scheduled jobs fails, keeps being skipped or does not run when it is due, the desktop tells you, and Telegram too when a bot is connected. Settings → Harness lists the jobs in trouble.",

  // The card's slides: one highlight each, under a screenshot of it, so each
  // gets a one- or two-line summary. The bodies above stay whole for the
  // /updating screen's panel, which has the room.
  "whatsNew.screenshotSummary": "Capture the whole screen, an area or a window. Print Screen or Ctrl+Shift+S.",
  "whatsNew.sharedBrowserSummary":
    "Your assistant now uses the browser on the box's own desktop. Sign in once in Agent Browser and watch it work.",
  "whatsNew.publicLinksSummary":
    "Right-click an app the Coding Agent built and choose Create public link, for a set time and with an optional password.",
  "whatsNew.grokSummary":
    "On OpenClaw, set up xAI Grok with an API key or a SuperGrok or X Premium sign-in. Most model changes no longer restart the assistant.",
  "whatsNew.holdToTalkSummary": "Hold the chat's microphone button, or F8, while you speak, and let go to send.",
  "whatsNew.agentChartSummary":
    "Watch the Coding Agent's runs at work on a live chart, and message a run while it works.",
  "whatsNew.primeRadiantSummary":
    "A new app that turns your documents into a wiki of facts, each with its source, and tidies it every night.",
  "whatsNew.runReportsSummary":
    "The chat that asked for a coding run hears how it ended, and a run can send the assistant a question or a milestone.",
  "whatsNew.updateAsksSummary": "Update asks first while agents are working, and the box reboots only when the update needs it.",
  "whatsNew.installQueueSummary": "A second Local AI install waits its turn instead of being refused, and starts by itself.",
  "whatsNew.jobAlertsSummary": "The box tells you when a scheduled job fails, keeps being skipped or does not run when it is due.",
  // The carousel's controls. {current} and {total} are slide numbers.
  "whatsNew.slideLabel": "{current} of {total}",
  "whatsNew.goToSlide": "Show highlight {number}",
  "whatsNew.back": "Back",
  "whatsNew.next": "Next",
  // The slide's screenshot, full screen. {title} is the highlight's title.
  "whatsNew.openFullscreen": "View screenshot full screen",
  "whatsNew.fullscreenLabel": "Screenshot: {title}",
  "whatsNew.closeFullscreen": "Close full screen",
  "whatsNew.previousScreenshot": "Previous screenshot",
  "whatsNew.nextScreenshot": "Next screenshot",

  "whatsNew.readMore": "Read what's new in 4.5",

  // The plan section: only the lines the box's plan does not cover yet.
  "whatsNew.planTitle": "Unlock with a ClawBox AI plan",
  "whatsNew.planPaidFeatures": "Coding Agent and Memory Shard need the Pro or Max plan.",
  "whatsNew.planSwitchToHermes": "Switching this box to Hermes in Settings → Harness needs the Max plan.",
  // Hermes edition wording.
  "whatsNew.planSwitchToOpenclaw": "Switching this box back to OpenClaw in Settings → Harness needs the Max plan.",
  "whatsNew.seePlans": "See plans",

  "whatsNew.gotIt": "Got it",
  "whatsNew.dismiss": "Dismiss What's new in 4.5",
};
