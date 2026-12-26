// Dark, white or the device's own: ClawBox's one theme (src/lib/theme.ts keeps it
// in this same origin's storage). Loaded in <head> so the page never opens in the
// other one; a change in Settings arrives as a `storage` event. Opened on the
// service's own port there is nothing stored, and the page is dark.
(() => {
  const device = matchMedia("(prefers-color-scheme: light)");
  const apply = () => {
    let theme = null;
    try {
      theme = localStorage.getItem("clawbox-theme");
    } catch {
      // No storage here: dark.
    }
    const light = theme === "light" || (theme === "system" && device.matches);
    document.documentElement.dataset.theme = light ? "light" : "dark";
  };
  addEventListener("storage", apply);
  device.addEventListener("change", apply);
  apply();
})();
