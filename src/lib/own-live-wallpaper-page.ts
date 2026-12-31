/**
 * The page around a drawing the AI wrote (own-live-wallpapers.ts).
 *
 * The drawing is untrusted, so it never touches the page: it runs in a WORKER
 * on a canvas handed over to it. There it has no document, no window to
 * navigate or open, no input and no storage; the page's policy
 * (OWN_LIVE_WALLPAPER_CSP), which the worker inherits, leaves it no network;
 * and one that never returns blocks its own thread, not the desktop's. The
 * page then ends the worker.
 *
 * The page keeps the time: at most 30 frames a second, never one before the
 * last is painted, a rest as long as the painting took, a capped canvas, and
 * one still frame where motion is not wanted. It looks at the canvas itself
 * and tells the window around it once, `{ clawboxWallpaper: { picture } }` or
 * `{ clawboxWallpaper: { failed: true } }`: "Use" waits for that picture.
 */

/** Joined behind the drawing, whose `draw` and `setup` it calls: `setup` again when the browser lost its graphics, and the layers with them. */
const WORKER = String.raw`
;(() => {
  const paint = draw, begin = typeof setup === "function" ? setup : null;
  let canvas, ctx, w = 0, h = 0, t = 0;
  const show = () => { if (ctx.reset) ctx.reset(); else canvas.width = w; paint(ctx, w, h, t); };
  self.onmessage = ({ data }) => {
    if (data.canvas) { canvas = data.canvas; ctx = canvas.getContext("2d"); canvas.oncontextrestored = () => { if (begin) begin(w, h); show(); }; }
    const from = performance.now();
    if (data.w !== w || data.h !== h) { w = canvas.width = data.w; h = canvas.height = data.h; if (begin) begin(w, h); }
    t = data.t; show();
    self.postMessage(performance.now() - from);
  };
})();`;

const PAGE = String.raw`
const canvas = document.querySelector("canvas"), still = matchMedia("(prefers-reduced-motion: reduce)");
let worker = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
let sent = null, due = 0, size = "", painted = 0, told = false, looks = 0, over = canvas.transferControlToOffscreen();
function tell(said) { if (!told) { told = true; parent.postMessage({ clawboxWallpaper: said }, "*"); } }
function stop() { if (worker) worker.terminate(); worker = null; tell({ failed: true }); }
worker.onerror = (e) => { e.preventDefault(); stop(); };
// One word a frame: a drawing that talks more than it is asked is ended before it can flood the page.
worker.onmessage = ({ data }) => { if (sent === null) { stop(); return; } sent = null; painted++; due = Math.max(due, performance.now() + Math.min(1000, Number(data) || 0)); };
function tick(now) {
  if (!worker) return;
  requestAnimationFrame(tick);
  if (sent !== null) { if (now - sent > 5000) stop(); return; }
  // A frame can start before it has a size: a drawing set up for no size may throw, and would be ended.
  if (!innerWidth || !innerHeight) return;
  const d = Math.min(devicePixelRatio || 1, 2), k = d * Math.min(1, Math.sqrt(2073600 / Math.max(1, innerWidth * innerHeight * d * d)));
  const w = Math.max(1, Math.round(innerWidth * k)), h = Math.max(1, Math.round(innerHeight * k));
  if (now < due - 4 || (still.matches && size === w + "x" + h)) return;
  size = w + "x" + h; sent = now; due = Math.max(due + 1000 / 30, now);
  worker.postMessage({ canvas: over, w, h, t: 20 + (still.matches ? 0 : now / 1000) }, over ? [over] : []);
  over = null;
}
requestAnimationFrame(tick);
// Did it draw anything? One flat colour, or nothing at all, is not a wallpaper.
function look() {
  if (told) return;
  if (document.hidden) { setTimeout(look, 500); return; }
  const small = document.createElement("canvas"), g = small.getContext("2d");
  small.width = 320; small.height = 200;
  if (painted) {
    const k = Math.max(320 / canvas.width, 200 / canvas.height), w = canvas.width * k, h = canvas.height * k;
    g.drawImage(canvas, (320 - w) / 2, (200 - h) / 2, w, h);
    const px = g.getImageData(0, 0, 320, 200).data;
    let low = 765, high = 0;
    for (let i = 0; i < px.length; i += 4) { const v = px[i] + px[i + 1] + px[i + 2]; if (v < low) low = v; if (v > high) high = v; }
    if (high - low > 30) { tell({ picture: small.toDataURL("image/webp", 0.85) }); return; }
  }
  if (++looks <= 16) setTimeout(look, 500);
  // Painted, but too dark to tell: the preview refuses it, a kept one goes on.
  else if (painted) tell({ failed: true });
  else stop();
}
setTimeout(look, 800);`;

export function ownLiveWallpaperPage(drawing: string): string {
  // As a string in the page: "<" escaped, so no drawing can close the script it is in.
  const code = JSON.stringify(drawing + WORKER).replace(/</g, "\\u003c");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;height:100%;overflow:hidden}canvas{width:100%;height:100%;display:block}</style></head><body><canvas></canvas><script>\nconst code = ${code};${PAGE}\n</script></body></html>`;
}
