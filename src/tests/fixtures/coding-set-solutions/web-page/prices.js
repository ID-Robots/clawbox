// Plans and how their price reads on the page. Prices in whole dollars.
export const PLANS = [
  { id: "free", name: "Free", monthly: 0, blurb: "For trying things out" },
  { id: "pro", name: "Pro", monthly: 19, blurb: "For one busy person" },
  { id: "team", name: "Team", monthly: 49, blurb: "For up to ten people" },
];

export function formatPrice(planId, period = "monthly") {
  const plan = PLANS.find((p) => p.id === planId);
  if (!plan) throw new Error(`unknown plan ${planId}`);
  if (period !== "monthly" && period !== "yearly") throw new Error(`unknown period ${period}`);
  if (plan.monthly === 0) return "Free";
  return period === "yearly" ? `$${plan.monthly * 10} / year` : `$${plan.monthly} / month`;
}
