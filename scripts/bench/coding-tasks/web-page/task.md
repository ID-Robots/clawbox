On my pricing page (index.html), add a Monthly / Yearly switch above the plans.

- Monthly is selected when the page opens and the prices look exactly as they do now, e.g. `$19 / month`.
- Yearly costs 10 times the monthly price and reads like `$190 / year`. The free plan just says `Free` either way.
- The two buttons of the switch get `data-period="monthly"` and `data-period="yearly"`, and the selected one should look selected.
- Keep the price logic in prices.js: `formatPrice(planId, period)` where period is `"monthly"` (the default) or `"yearly"`, so it can be tested without a browser. Anything else for period is an error.

It's a static page, no build step and no packages please.
