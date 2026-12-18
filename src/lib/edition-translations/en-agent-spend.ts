/**
 * Settings → AI Providers → Spend per agent (TASK-3707): what each agent's
 * model calls cost today and this month.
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
};
