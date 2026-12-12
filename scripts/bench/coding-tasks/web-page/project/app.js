import { formatPrice } from "./prices.js";

function render() {
  for (const card of document.querySelectorAll("[data-plan]")) {
    card.querySelector(".price").textContent = formatPrice(card.dataset.plan);
  }
}

render();
