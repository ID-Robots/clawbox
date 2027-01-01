/*
 * ClawBox, two looks: puts data-theme="dark" or "light" on <html>. The guide is ../two-looks.md.
 *
 * Load it in <head>, before the stylesheets, without defer or async.
 *
 * In ClawBox the desktop says which look it is: this asks once, and hears of every change after that.
 * Anywhere else it is the person's own choice, kept in this browser, and until they make one the system's.
 *
 *   clawboxLook.now()              "dark" or "light"
 *   clawboxLook.choose("light")    the person's choice outside ClawBox; null goes back to the system's
 *   addEventListener("themechange", (event) => event.detail)   for what CSS cannot colour, such as a canvas
 *   <html data-in-clawbox>         the desktop has answered: hide your own switch
 */
(function () {
  "use strict";
  var KEY = "theme";
  var WAIT_MS = 1000;
  var root = document.documentElement;
  var framed = window.parent !== window;
  var system = window.matchMedia("(prefers-color-scheme: light)");
  var told = null;
  var chosen = null;
  var held = null;

  function look(value) {
    return value === "dark" || value === "light" ? value : null;
  }

  // An app's frame in ClawBox has no storage: reading it there throws.
  function stored() {
    try { return look(window.localStorage.getItem(KEY)); } catch (e) { return null; }
  }

  function now() {
    return told || chosen || (system.matches ? "light" : "dark");
  }

  function show() {
    var next = now();
    var changed = root.getAttribute("data-theme") !== next;
    root.removeAttribute("data-theme-wait");
    root.setAttribute("data-theme", next);
    if (held) held.skipTransition();
    held = null;
    if (changed) window.dispatchEvent(new CustomEvent("themechange", { detail: next }));
  }

  window.addEventListener("message", function (event) {
    if (!framed || event.source !== window.parent) return;
    var next = look(event.data && event.data.clawboxTheme);
    if (!next) return;
    told = next;
    root.setAttribute("data-in-clawbox", "");
    show();
  });
  window.addEventListener("storage", function (event) {
    if (event.key !== KEY && event.key !== null) return;
    chosen = stored();
    show();
  });
  system.addEventListener("change", show);

  window.clawboxLook = {
    now: now,
    choose: function (value) {
      chosen = look(value);
      try {
        if (chosen) window.localStorage.setItem(KEY, chosen);
        else window.localStorage.removeItem(KEY);
      } catch (e) { /* kept until the page is loaded again */ }
      show();
    }
  };

  chosen = stored();
  if (!framed) {
    show();
    return;
  }
  // Until the desktop answers, a fraction of a second, this page cannot know which look is right. A view transition that is
  // held open paints nothing, so the frame's own ground stays. A browser without one shows the dark ground and no
  // words (tokens.css). No answer: this is not ClawBox, or an older one.
  root.setAttribute("data-theme", "dark");
  root.setAttribute("data-theme-wait", "");
  if (document.startViewTransition) {
    held = document.startViewTransition(function () { return new Promise(function () {}); });
    held.ready.catch(function () {});
    held.finished.catch(function () {});
  }
  window.parent.postMessage({ clawboxTheme: "ask" }, "*");
  setTimeout(function () { if (!told) show(); }, WAIT_MS);
})();
