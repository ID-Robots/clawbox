import { formatPrice } from "./prices.js";

let period = "monthly";

function render() {
  for (const card of document.querySelectorAll("[data-plan]")) {
    card.querySelector(".price").textContent = formatPrice(card.dataset.plan, period);
  }
  for (const b of document.querySelectorAll("[data-period]")) b.setAttribute("aria-pressed", String(b.dataset.period === period));
}

for (const b of document.querySelectorAll("[data-period]")) {
  b.addEventListener("click", () => { period = b.dataset.period; render(); });
}

render();
