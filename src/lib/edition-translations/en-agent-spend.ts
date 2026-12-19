/**
 * Settings → AI Providers → Spend per agent (TASK-3707): what each agent's
 * model calls cost today and this month, and its caps (TASK-3706) with the
 * notice and refusal they bring.
 *
 * "Not measured" is a fact, not a zero: it is what the card says wherever
 * nothing on the box measures the figure (ClawBox AI credits per agent, a
 * model the rate table has no price for).
 */
export const agentSpendEn: Record<string, string> = {
  "agentSpend.title": "Spend per agent",
  "agentSpend.helper": "What each agent's model calls cost today and this month, by the box's clock ({zone}). Models on your own keys are priced from ClawBox's rate table; models on this box are free.",
  "agentSpend.loading": "Reading the spend…",
  "agentSpend.unreadable": "The spend could not be read right now.",
  "agentSpend.empty": "No model calls this month.",
  "agentSpend.colModel": "Model",
  "agentSpend.colToday": "Today",
  "agentSpend.colMonth": "This month",
  "agentSpend.total": "Total",
  "agentSpend.free": "Free",
  "agentSpend.notMeasured": "Not measured",
  "agentSpend.credits": "{count} credits",
  "agentSpend.noCalls": "No calls",
  "agentSpend.tokens": "{tokens} tokens · {calls} calls",
  "agentSpend.unmeasured": "{count} conversation(s) also ran before this period: not counted",
  "agentSpend.plusNotMeasured": "+ not measured",
  "agentSpend.creditsNotMeasured": "Credits: not measured",
  "agentSpend.clawaiNote": "ClawBox AI counts credits for your whole account, not per agent, so an agent's ClawBox AI credits show as not measured. Its calls and tokens are counted.",
  "agentSpend.partial": "Part of the record could not be read, so some figures may be low.",

  // The caps (TASK-3706): per agent, daily and monthly, USD for own keys and
  // credits for ClawBox AI.
  "agentSpend.capsTitle": "Caps",
  "agentSpend.capDailyUsd": "Daily, USD",
  "agentSpend.capMonthlyUsd": "Monthly, USD",
  "agentSpend.capDailyCredits": "Daily, credits",
  "agentSpend.capMonthlyCredits": "Monthly, credits",
  "agentSpend.capsHelper": "Models on your own keys are held to the USD caps, ClawBox AI to the credit caps. Leave a field empty for no cap. At 80% you get a desktop notice; at 100% of a USD cap the agent's next model call on your own keys (on Hermes, its next turn) is refused until you raise the cap or the day or month ends. Models on this box are never refused, and spend that is not measured does not count toward a cap.",
  "agentSpend.capsCreditsUnmeasured": "ClawBox AI credits are not measured per agent on this box, so a credit cap cannot stop an agent yet.",
  "agentSpend.capUsed": "{used} of {cap} ({percent}%)",
  "agentSpend.capReached": "Reached: calls refused",
  "agentSpend.capPartly": "Part of this spend is not measured; the cap counts only the part that is.",
  "agentSpend.save": "Save caps",
  "agentSpend.saving": "Saving…",
  "agentSpend.saved": "Caps saved.",
  "agentSpend.saveFailed": "The caps could not be saved: {error}",
  "agentSpend.runtime": "Agent runtime: {runtime}",
  "agentSpend.runtimeMismatch": "These caps were saved to {saved}, not to {shown} shown here: the active agent runtime changed. Reload Settings and check the caps.",
  "agentSpend.savedAfterSwitch": "The caps you entered for agent “{agent}” under {edited} were saved to {saved}. The active agent runtime changed during the save; this card now shows {shown}.",
  "agentSpend.invalidCap": "Each cap must be a number above 0, or empty.",

  // What the server words in the box's language: the owner's 80% desktop
  // notice and the sentence the agent's chat shows when a call is refused.
  // The notice names no agent and no amount: other users' desktops see it too.
  "agentSpend.noticeDay": "An agent has used 80% or more of its daily spending cap. Settings → AI Providers → Spend per agent shows which one and how much.",
  "agentSpend.noticeMonth": "An agent has used 80% or more of its monthly spending cap. Settings → AI Providers → Spend per agent shows which one and how much.",
  "agentSpend.refusedDay": "This agent has reached its daily spending cap ({used} of {cap}), so the model was not asked. The box owner can raise the cap in Settings → AI Providers → Spend per agent.",
  "agentSpend.refusedMonth": "This agent has reached its monthly spending cap ({used} of {cap}), so the model was not asked. The box owner can raise the cap in Settings → AI Providers → Spend per agent.",
};
