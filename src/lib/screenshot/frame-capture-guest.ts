// The guest half of the frame-capture bridge (TASK-3124; the contract is in
// frame-capture.ts, the host half in src/components/screenshot/frame-picture.ts).
//
// A sandboxed web app or a proxied /apps/<id>/ page has an opaque origin: the
// desktop's renderer cannot look inside it, and the sandbox that makes it so
// guards the owner's session and is never loosened. So the frame draws itself.
// This script is put first in every web app document (GET /setup-api/webapps)
// and every HTML page the /apps/<id>/ proxy hands a window; it takes itself
// out of the page the moment it has run (nothing of the app's — a selector, a
// hydration pass — ever sees it) and leaves a `message` and an `input`
// listener behind.
//
// It answers TWO messages: `{ clawboxCapture: { id, width, height, dpr } }`
// with its picture, and `{ clawboxHoldsWords: { id } }` with whether a field
// typed in still holds words (`held`, a yes or a no and never the words: the
// assistant does not close a window over them, src/lib/unsaved-work.ts),
// and only from its parent or the top window (the desktop, or the standalone
// /app/<id> page inside it) AND only from the page's own origin — the desktop
// that framed it; a site that frames the app gets nothing. The picture is made
// the way dom-capture.ts makes the desktop's: the live document cloned with
// its scroll offsets, form values, canvases, video frames and the current
// frame of its animations, its stylesheets and loaded fonts inlined, laid in
// an SVG <foreignObject> and drawn to a canvas — and posted back to the asker
// alone as a PNG Blob, `complete: false` when something visible could not be
// read (a stylesheet or picture another origin will not hand over, a tainted
// canvas, a frame of its own), so the desktop may prefer the box's rendering.
// Nothing is fetched with credentials and nothing leaves the page but that
// one answer. Two things a browser does for a live page are done by hand: a
// <canvas> is pinned to its live size (script is off in an SVG image, so a
// canvas there is no replaced element, and an inline one has no size at all),
// and the body's background is handed to the root when the root has none of
// its own (the clone's root is no viewport for it to spread over).
//
// Dependency-free and server-safe (the routes import it). Plain JS in a
// String.raw, so the regular expressions below keep their backslashes: no
// backtick and no dollar-brace may appear in it.

const GUEST_JS = String.raw`
(function () {
  var me = document.currentScript;
  if (me && me.parentNode) me.parentNode.removeChild(me);
  try {
    if (window.__clawboxCaptureGuest) return;
    Object.defineProperty(window, "__clawboxCaptureGuest", { value: true });
  } catch (e) { return; }
  var XHTML = "http://www.w3.org/1999/xhtml", SVGNS = "http://www.w3.org/2000/svg";
  var EMPTY = { script: 1, noscript: 1, template: 1, style: 1, link: 1, meta: 1, title: 1, base: 1 };
  var FRAMES = { iframe: 1, frame: 1, object: 1, embed: 1 };
  var FRAME_ATTRS = { src: 1, srcdoc: 1, data: 1, name: 1, sandbox: 1, allow: 1, loading: 1, type: 1, width: 1, height: 1, nonce: 1 };
  var URL_PROPS = ["background-image", "mask-image", "border-image-source", "list-style-image"];
  var URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/g;
  var FACE_RE = /@font-face\s*\{[^}]*\}/gi;
  var FREEZE = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}";
  var MAX_BYTES = 8388608, MAX_PIXELS = 8000000, FETCH_MS = 2000;

  function addStyle(el, prop, value) {
    var s = (el.getAttribute("style") || "").trim();
    el.setAttribute("style", s + (s && s.charAt(s.length - 1) !== ";" ? ";" : "") + prop + ":" + value + " !important;");
  }
  function abs(url, base) { try { return new URL(url, base).href; } catch (e) { return null; } }
  function urls(value) {
    var out = [], m;
    URL_RE.lastIndex = 0;
    while ((m = URL_RE.exec(value))) { var u = m[1] || m[2] || m[3] || ""; if (u) out.push(u); }
    return out;
  }
  function xmlName(n) { return /^[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?$/.test(n); }
  function px(v) { var n = parseFloat(v); return isFinite(n) ? n : 0; }
  function scrollable(o) { return o === "auto" || o === "scroll" || o === "overlay"; }
  function onScreen(el) {
    var r = el.getBoundingClientRect();
    return r.width >= 16 && r.height >= 16 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
  }
  // What a shadow root draws, wherever its host's own box is (display: contents has none) and
  // however small: one line of text left out of the picture is still left out.
  function rootShown(root) {
    try {
      var range = document.createRange();
      range.selectNodeContents(root);
      var r = range.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
    } catch (e) { return false; }
  }
  function asDataUrl(blob) {
    return new Promise(function (resolve) {
      var r = new FileReader();
      r.onload = function () { resolve(typeof r.result === "string" ? r.result : null); };
      r.onerror = function () { resolve(null); };
      r.readAsDataURL(blob);
    });
  }
  function fetchWithin(url, read) {
    var ctl = typeof AbortController === "function" ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, FETCH_MS);
    return fetch(url, { cache: "force-cache", credentials: "omit", signal: ctl ? ctl.signal : undefined })
      .then(function (res) { return res.ok ? read(res) : null; })
      .catch(function () { return null; })
      .then(function (v) { clearTimeout(timer); return v; });
  }
  function inline(url, ctx) {
    if (/^data:/i.test(url)) return Promise.resolve(url);
    if (!ctx.cache[url]) {
      ctx.cache[url] = fetchWithin(url, function (res) { return res.blob(); }).then(function (b) {
        return b && b.size > 0 && b.size <= MAX_BYTES ? asDataUrl(b) : null;
      });
    }
    return ctx.cache[url];
  }
  function pixels(source, w, h) {
    if (!(w >= 1 && h >= 1)) return null;
    try {
      var fit = Math.min(1, 4096 / Math.max(w, h)), c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(w * fit));
      c.height = Math.max(1, Math.round(h * fit));
      var g = c.getContext("2d");
      if (!g) return null;
      g.drawImage(source, 0, 0, c.width, c.height);
      return c.toDataURL("image/png");
    } catch (e) { return null; }
  }
  function paint(clone, data, fit) {
    addStyle(clone, "background-image", 'url("' + data + '")');
    addStyle(clone, "background-repeat", "no-repeat");
    addStyle(clone, "background-position", "center");
    addStyle(clone, "background-size", fit === "fill" ? "100% 100%" : "contain");
    addStyle(clone, "background-origin", "content-box");
    addStyle(clone, "background-clip", "content-box");
  }

  function cloneEl(el, ctx, scroll) {
    var tag = el.localName, html = el.namespaceURI === XHTML, i, a;
    if (html && tag === "head") return null;
    if (html && EMPTY[tag]) return ctx.work.createElement(tag);
    var style = getComputedStyle(el), isFrame = html && FRAMES[tag], clone;
    if (isFrame) {
      clone = ctx.work.createElement("div");
      for (i = 0; i < el.attributes.length; i++) {
        a = el.attributes[i];
        if (!FRAME_ATTRS[a.name] && xmlName(a.name) && a.name.indexOf(":") < 0) clone.setAttribute(a.name, a.value);
      }
      addStyle(clone, "display", style.display === "inline" ? "inline-block" : style.display);
      addStyle(clone, "box-sizing", "border-box");
      addStyle(clone, "width", el.offsetWidth + "px");
      addStyle(clone, "height", el.offsetHeight + "px");
      ["top", "right", "bottom", "left"].forEach(function (side) {
        addStyle(clone, "border-" + side, style.getPropertyValue("border-" + side + "-width") + " " +
          style.getPropertyValue("border-" + side + "-style") + " " + style.getPropertyValue("border-" + side + "-color"));
      });
      if (style.display !== "none" && onScreen(el)) ctx.complete = false;
    } else {
      clone = ctx.work.importNode(el, false);
      for (i = clone.attributes.length - 1; i >= 0; i--) {
        a = clone.attributes[i];
        if (!xmlName(a.name) || (a.name.indexOf(":") >= 0 && a.namespaceURI === null)) clone.removeAttribute(a.name);
      }
      clone.removeAttribute("nonce");
    }
    ctx.clones.set(el, clone);
    if (style.display === "none") return clone;
    if (scroll && style.position !== "fixed" && style.position !== "sticky") addStyle(clone, "translate", -scroll.x + "px " + -scroll.y + "px");
    URL_PROPS.forEach(function (prop) {
      var value = style.getPropertyValue(prop);
      if (value && value.indexOf("url(") >= 0 && urls(value).some(function (u) { return !/^data:/i.test(u); })) {
        ctx.styles.push({ clone: clone, prop: prop, value: value, shown: onScreen(el) });
      }
    });
    if (isFrame) return clone;
    if (html) {
      if (tag === "input") {
        if (el.type === "checkbox" || el.type === "radio") { if (el.checked) clone.setAttribute("checked", ""); else clone.removeAttribute("checked"); }
        else if (el.type !== "file") clone.setAttribute("value", el.value);
        return clone;
      }
      if (tag === "textarea") { clone.textContent = el.value; return clone; }
      if (tag === "option") { if (el.selected) clone.setAttribute("selected", ""); else clone.removeAttribute("selected"); }
      if (tag === "source") { ["srcset", "src", "sizes", "media", "type"].forEach(function (n) { clone.removeAttribute(n); }); return clone; }
      if (tag === "img") {
        ["srcset", "sizes", "loading", "decoding", "crossorigin"].forEach(function (n) { clone.removeAttribute(n); });
        var src = el.currentSrc || el.src;
        if (src && !/^data:/i.test(src)) ctx.images.push({ clone: clone, attr: "src", url: src, source: el, shown: onScreen(el) });
        else if (src) clone.setAttribute("src", src);
        return clone;
      }
      if (tag === "canvas") {
        if (style.display === "inline") addStyle(clone, "display", "inline-block");
        addStyle(clone, "width", style.width);
        addStyle(clone, "height", style.height);
        var data = pixels(el, el.width, el.height);
        if (data) paint(clone, data, "fill");
        else if (el.width > 0 && el.height > 0 && onScreen(el)) ctx.complete = false;
        return clone;
      }
      if (tag === "video") {
        var box = el.getBoundingClientRect();
        ["src", "poster", "controls", "autoplay", "preload"].forEach(function (n) { clone.removeAttribute(n); });
        addStyle(clone, "width", box.width + "px");
        addStyle(clone, "height", box.height + "px");
        var frame = el.readyState >= 2 ? pixels(el, el.videoWidth, el.videoHeight) : null;
        if (frame) paint(clone, frame, "contain");
        else if (el.readyState >= 2 && onScreen(el)) ctx.complete = false;
        return clone;
      }
    } else if (el.namespaceURI === SVGNS && tag === "image") {
      var href = el.getAttribute("href") || el.getAttributeNS("http://www.w3.org/1999/xlink", "href");
      var url = href ? abs(href, document.baseURI) : null;
      if (url && !/^data:/i.test(url)) {
        clone.removeAttributeNS("http://www.w3.org/1999/xlink", "href");
        ctx.images.push({ clone: clone, attr: "href", url: url, source: null, shown: onScreen(el) });
      }
    }
    if (html && tag !== "html" && tag !== "body" && (scrollable(style.overflowX) || scrollable(style.overflowY))) {
      var gutterY = el.offsetWidth - el.clientWidth - px(style.borderLeftWidth) - px(style.borderRightWidth);
      var gutterX = el.offsetHeight - el.clientHeight - px(style.borderTopWidth) - px(style.borderBottomWidth);
      addStyle(clone, "overflow", "hidden");
      if (gutterY > 0.5) {
        var side = style.direction === "rtl" ? "left" : "right";
        addStyle(clone, "padding-" + side, px(style.getPropertyValue("padding-" + side)) + gutterY + "px");
      }
      if (gutterX > 0.5) addStyle(clone, "padding-bottom", px(style.paddingBottom) + gutterX + "px");
    }
    // An open shadow root's content is not copied: a picture without it is not
    // the page, whether its host has a box on screen or only what the root
    // holds is drawn (a host with display: contents has no box at all).
    if (el.shadowRoot && (onScreen(el) || rootShown(el.shadowRoot))) ctx.complete = false;
    var inner = el.scrollLeft || el.scrollTop ? { x: el.scrollLeft, y: el.scrollTop } : null;
    for (var node = el.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === 3) clone.appendChild(ctx.work.createTextNode(node.data));
      else if (node.nodeType === 1) { var child = cloneEl(node, ctx, inner); if (child) clone.appendChild(child); }
    }
    return clone;
  }

  function freeze(ctx) {
    var list = typeof document.getAnimations === "function" ? document.getAnimations() : [];
    list.forEach(function (animation) {
      var effect = animation.effect, target = effect && effect.target;
      if (!target || effect.pseudoElement) return;
      var clone = ctx.clones.get(target), frames;
      if (!clone) return;
      try { frames = effect.getKeyframes(); } catch (e) { return; }
      var props = {}, style = getComputedStyle(target);
      frames.forEach(function (f) {
        Object.keys(f).forEach(function (k) {
          if (k === "offset" || k === "computedOffset" || k === "easing" || k === "composite") return;
          props[k.indexOf("--") === 0 ? k : k === "cssFloat" ? "float" : k.replace(/[A-Z]/g, function (c) { return "-" + c.toLowerCase(); })] = 1;
        });
      });
      Object.keys(props).forEach(function (p) { var v = style.getPropertyValue(p); if (v) addStyle(clone, p, v); });
    });
  }

  function family(f) { return f.trim().replace(/^["']|["']$/g, "").trim().toLowerCase(); }
  function range(r) {
    return r.split(",").map(function (part) {
      return part.trim().toUpperCase().replace(/^U\+/, "").split("-").map(function (hex) { return hex.replace(/^0+(?=[0-9A-F?])/, ""); }).join("-");
    }).filter(Boolean).map(function (p) { return "U+" + p; }).join(",");
  }
  function descriptor(block, name) {
    var m = new RegExp("(?:^|[;{\\s])" + name + "\\s*:\\s*([^;}]+)", "i").exec(block);
    return m ? m[1].trim() : "";
  }
  function face(text) {
    var list = urls(descriptor(text, "src")), r = descriptor(text, "unicode-range");
    return {
      family: family(descriptor(text, "font-family")),
      range: r ? range(r) : "",
      url: list.filter(function (u) { return /\.woff2(?:[?#]|$)/i.test(u); })[0] || list[0] || null
    };
  }
  function loadedFonts() {
    var fonts = document.fonts;
    if (!fonts || typeof fonts.forEach !== "function") return null;
    var loaded = {};
    fonts.forEach(function (f) {
      if (f.status !== "loaded") return;
      var key = family(f.family);
      (loaded[key] = loaded[key] || {})[range(f.unicodeRange || "U+0-10FFFF")] = 1;
    });
    return loaded;
  }
  function used(f, loaded) {
    if (!f.url || !f.family) return false;
    if (!loaded) return true;
    var ranges = loaded[f.family];
    return !!ranges && (!f.range || !!ranges[f.range] || !!ranges["U+0-10FFFF"]);
  }
  function embedFonts(css, base, loaded, ctx) {
    if (!/@font-face/i.test(css)) return Promise.resolve(css);
    var sources = {};
    return Promise.all((css.match(FACE_RE) || []).map(function (text) {
      var f = face(text);
      if (!used(f, loaded) || f.url in sources) return null;
      sources[f.url] = null;
      var url = abs(f.url, base);
      return url ? inline(url, ctx).then(function (d) { sources[f.url] = d; }) : null;
    })).then(function () {
      return css.replace(FACE_RE, function (text) {
        var f = face(text);
        if (!used(f, loaded) || !sources[f.url]) return "";
        var body = text.slice(text.indexOf("{") + 1, text.lastIndexOf("}")).split(";")
          .map(function (d) { return d.trim(); }).filter(function (d) { return d && !/^src\s*:/i.test(d); });
        body.push('src:url("' + sources[f.url] + '")');
        return "@font-face{" + body.join(";") + "}";
      });
    });
  }
  function rulesText(sheet, depth) {
    var rules;
    try { rules = sheet.cssRules; } catch (e) { return null; }
    var text = "";
    for (var i = 0; i < rules.length; i++) {
      var rule = rules[i];
      if (rule.type === 3) {
        if (!rule.styleSheet || depth >= 8) continue;
        var inner = rulesText(rule.styleSheet, depth + 1);
        if (inner === null) return null;
        var media = rule.media && rule.media.mediaText;
        text += media && media !== "all" ? "@media " + media + "{" + inner + "}" : inner;
      } else text += rule.cssText + "\n";
    }
    return text;
  }
  // The text as written parses to the live rules: a rule the page changed
  // through the CSSOM since leaves the text behind, and then the rules are the truth.
  function sameRules(raw, sheet) {
    try {
      var copy = new CSSStyleSheet();
      copy.replaceSync(raw);
      var a = copy.cssRules, b = sheet.cssRules;
      if (a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) if (a[i].cssText !== b[i].cssText) return false;
      return true;
    } catch (e) { return false; }
  }
  function sheetText(sheet) {
    var owner = sheet.ownerNode;
    if (owner && owner.nodeType === 1 && owner.localName === "style") {
      var raw = owner.textContent || "";
      if (raw.trim() && !/@import/i.test(raw) && sameRules(raw, sheet)) return Promise.resolve(raw);
    }
    var parsed = rulesText(sheet, 0);
    if (parsed !== null) return Promise.resolve(parsed);
    return sheet.href ? fetchWithin(sheet.href, function (res) { return res.text(); }) : Promise.resolve(null);
  }
  function collectCss(ctx) {
    var loaded = loadedFonts();
    var sheets = Array.prototype.slice.call(document.styleSheets).concat(document.adoptedStyleSheets || []);
    return Promise.all(sheets.map(function (sheet) {
      if (sheet.disabled) return "";
      return sheetText(sheet).then(function (text) {
        if (text === null) { ctx.complete = false; return ""; }
        return embedFonts(text, sheet.href || document.baseURI, loaded, ctx).then(function (css) {
          var media = sheet.media && sheet.media.mediaText;
          return media && media !== "all" ? "@media " + media + "{" + css + "}" : css;
        });
      });
    })).then(function (parts) { return parts.filter(Boolean).join("\n"); });
  }
  function finishImages(ctx) {
    return Promise.all(ctx.images.map(function (task) {
      return inline(task.url, ctx).then(function (data) {
        if (!data && task.source && task.source.complete && task.source.naturalWidth > 0) {
          data = pixels(task.source, task.source.naturalWidth, task.source.naturalHeight);
        }
        if (data) task.clone.setAttribute(task.attr, data);
        else {
          task.clone.removeAttribute(task.attr);
          if (task.shown) ctx.complete = false;
        }
      });
    }));
  }
  function finishStyles(ctx) {
    return Promise.all(ctx.styles.map(function (task) {
      var found = {};
      return Promise.all(urls(task.value).filter(function (u) { return !/^data:/i.test(u); }).map(function (u) {
        var url = abs(u, document.baseURI);
        return (url ? inline(url, ctx) : Promise.resolve(null)).then(function (d) {
          found[u] = d;
          if (!d && task.shown) ctx.complete = false;
        });
      })).then(function () {
        var value = task.value.replace(URL_RE, function (whole, a, b, c) {
          var u = a || b || c || "";
          if (!u || /^data:/i.test(u)) return whole;
          return 'url("' + (found[u] || "").replace(/"/g, "%22") + '")';
        });
        addStyle(task.clone, task.prop, value);
        if (task.prop === "mask-image") addStyle(task.clone, "-webkit-mask-image", value);
      });
    }));
  }
  function transparent(c) { return !c || c === "transparent" || /^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/.test(c); }

  function render(dpr) {
    var root = document.documentElement;
    var width = Math.max(1, Math.round(root.clientWidth || innerWidth));
    var height = Math.max(1, Math.round(root.clientHeight || innerHeight));
    var scale = Math.min(dpr, Math.sqrt(MAX_PIXELS / (width * height)));
    var ctx = { work: document.implementation.createHTMLDocument(""), clones: new WeakMap(), images: [], styles: [], cache: {}, complete: true };
    var tree = cloneEl(root, ctx, null) || ctx.work.createElement("div");
    freeze(ctx);
    var rootStyle = getComputedStyle(root), backdrop = rootStyle.backgroundColor;
    var body = document.body, bodyClone = body && ctx.clones.get(body);
    if (bodyClone && transparent(backdrop) && rootStyle.backgroundImage === "none") {
      var bodyStyle = getComputedStyle(body);
      if (!transparent(bodyStyle.backgroundColor) || bodyStyle.backgroundImage !== "none") {
        ["background-color", "background-size", "background-repeat", "background-position", "background-origin", "background-clip"].forEach(function (p) {
          addStyle(tree, p, bodyStyle.getPropertyValue(p));
        });
        var image = bodyStyle.backgroundImage;
        if (image !== "none" && image.indexOf("url(") >= 0) ctx.styles.push({ clone: tree, prop: "background-image", value: image, shown: true });
        else addStyle(tree, "background-image", image);
        addStyle(tree, "min-height", height + "px");
        addStyle(bodyClone, "background", "none");
        ctx.styles = ctx.styles.filter(function (t) { return t.clone !== bodyClone; });
      }
    }
    if (transparent(backdrop) && body) backdrop = getComputedStyle(body).backgroundColor;
    if (transparent(backdrop)) {
      var scheme = rootStyle.getPropertyValue("color-scheme");
      backdrop = scheme.indexOf("dark") >= 0 && scheme.indexOf("light") < 0 ? "#121212" : "#ffffff";
    }
    return Promise.all([collectCss(ctx), finishImages(ctx), finishStyles(ctx)]).then(function (done) {
      var work = ctx.work, svg = work.createElementNS(SVGNS, "svg"), i, a;
      svg.setAttribute("width", String(width));
      svg.setAttribute("height", String(height));
      svg.setAttribute("viewBox", "0 0 " + width + " " + height);
      for (i = 0; i < root.attributes.length; i++) {
        a = root.attributes[i];
        if (a.name === "xmlns" || !xmlName(a.name) || a.name.indexOf(":") >= 0 || a.name === "width" || a.name === "height" || a.name === "viewBox") continue;
        svg.setAttribute(a.name, a.value);
      }
      var foreign = work.createElementNS(SVGNS, "foreignObject");
      foreign.setAttribute("x", "0");
      foreign.setAttribute("y", "0");
      foreign.setAttribute("width", String(width));
      foreign.setAttribute("height", String(height));
      var stage = work.createElement("div");
      stage.setAttribute("style", "position:relative;width:" + width + "px;height:" + height + "px;overflow:hidden;background-color:" + backdrop + ";");
      var sheet = work.createElement("style");
      sheet.textContent = done[0] + "\n" + FREEZE;
      stage.appendChild(sheet);
      stage.appendChild(tree);
      foreign.appendChild(stage);
      svg.appendChild(foreign);
      var markup = new XMLSerializer().serializeToString(svg)
        .replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");
      return new Promise(function (resolve, reject) {
        var img = new Image();
        img.onload = function () { resolve(img); };
        img.onerror = function () { reject(new Error("the page could not be drawn")); };
        img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(markup);
      });
    }).then(function (img) {
      return (typeof img.decode === "function" ? img.decode().catch(function () {}) : Promise.resolve()).then(function () { return img; });
    }).then(function (img) {
      var canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      var g = canvas.getContext("2d");
      if (!g) throw new Error("no canvas");
      g.drawImage(img, 0, 0, canvas.width, canvas.height);
      return new Promise(function (resolve, reject) {
        canvas.toBlob(function (png) { if (png) resolve({ png: png, complete: ctx.complete }); else reject(new Error("no picture")); }, "image/png");
      });
    });
  }

  var WORDS = "textarea,input:not([type]),input[type=text],input[type=url],input[type=email],[contenteditable=''],[contenteditable=true],[contenteditable=plaintext-only]", typed = [];
  window.addEventListener("input", function (event) {
    var at = event.composedPath()[0], box = at && at.closest && at.closest(WORDS);
    if (box && typed.indexOf(box) < 0) typed.push(box);
  }, true);
  function held() {
    return typed.some(function (box) { return box.isConnected && /\S/.test("value" in box ? box.value : box.textContent); });
  }

  window.addEventListener("message", function (event) {
    var words = event.data && event.data.clawboxHoldsWords, req = words || (event.data && event.data.clawboxCapture);
    if (!req || typeof req !== "object") return;
    var from = event.source;
    if (!from || (from !== window.parent && from !== window.top)) return;
    if (event.origin !== location.origin) return;
    var id = req.id;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(id)) return;
    if (words) { from.postMessage({ clawboxHoldsWordsResult: { id: id, held: held() } }, "*"); return; }
    var dpr = Number(req.dpr);
    dpr = dpr > 0 && isFinite(dpr) ? Math.min(dpr, 4) : 1;
    var answer = function (result) { try { from.postMessage({ clawboxCaptureResult: result }, "*"); } catch (e) {} };
    var run;
    try { run = render(dpr); } catch (e) { run = Promise.reject(e); }
    run.then(function (shot) { answer({ id: id, ok: true, png: shot.png, complete: shot.complete }); },
      function (e) { answer({ id: id, ok: false, error: String((e && e.message) || e) }); });
  });
})();
`;

/** The guest as one `<script>` element: indentation dropped, nothing else touched. */
export const FRAME_CAPTURE_GUEST_SNIPPET = `<script>${GUEST_JS.replace(/^\s+/gm, "").trim()}</script>`;

const SNIPPET_BYTES = new TextEncoder().encode(FRAME_CAPTURE_GUEST_SNIPPET);
/** How much of a page is read looking for `<head>` before the guest goes in anyway. */
const HEAD_SEARCH_BYTES = 64 * 1024;

/** One character per byte, so an index in the text is the same index in the bytes whatever the page's charset. */
function binaryText(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return text;
}

/**
 * How much of a page a browser reads for a `<meta charset>` before it decodes
 * anything (the HTML spec's prescan): the guest never goes in front of one
 * there, or a page whose server names no charset would lose it.
 */
const CHARSET_PRESCAN_BYTES = 1024;
const HEAD_RE = /<head(?=[\s>/])[^>]*>/i;
const BODY_RE = /<body[\s>/]/i;
/** Elements whose content is text up to their own end tag: a `<` in there opens no tag. */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext"]);
const TAG_NAME_RE = /<(\/?)([A-Za-z][^\s/>]*)/y;
/** A comment ends at `-->` or at `--!>`, as the HTML parser reads it. */
const COMMENT_END_RE = /--!?>/g;
const ATTR_VALUE_RE = /=\s*(?:"[^"]*"|'[^']*'|(?!["']))/y;

/**
 * Where the guest goes in a page: straight after `<head>` — or after the
 * page's `<meta charset>` when that comes first in the prescan window — else
 * after `<html>`, else after the doctype (never before it — that would put the
 * page in quirks mode), else at the very start; the order the legacy-storage
 * layer keeps. Only real tags count, read as the browser reads them: never
 * one inside a comment, an attribute value or the text of a script, style or
 * other raw-text element — the guest's `</script>` there would end the app's
 * own script. A tag or raw text the text stops in the middle of ends the read.
 * `body`: a real `<body>` start tag was read on the way.
 */
function scanPage(text: string): { at: number; body: boolean } {
  let head = -1;
  let meta = -1;
  let root = -1;
  let doctype = -1;
  let body = false;
  // Only comments and white space so far: a doctype here still sets the page's mode.
  let prelude = true;
  let i = 0;
  // Past `<head>`, only as far as the prescan window, for a `<meta charset>` after it, and to a `<body>`.
  while (head < 0 || (meta < 0 && i < CHARSET_PRESCAN_BYTES) || !body) {
    const lt = text.indexOf("<", i);
    if (lt < 0) break;
    prelude &&= /^\s*$/.test(text.slice(i, lt));
    if (text.startsWith("<!--", lt)) {
      // `<!-->` and `<!--->` are whole (empty) comments too.
      const empty = /^-?>/.exec(text.slice(lt + 4, lt + 6));
      COMMENT_END_RE.lastIndex = lt + 4;
      const end = empty ? lt + 4 + empty[0].length : COMMENT_END_RE.exec(text) ? COMMENT_END_RE.lastIndex : -1;
      if (end < 0) break;
      i = end;
      continue;
    }
    if (text[lt + 1] === "!" || text[lt + 1] === "?") {
      const end = text.indexOf(">", lt + 2);
      if (end < 0) break;
      if (doctype < 0 && prelude && /^<!doctype/i.test(text.slice(lt, lt + 9))) doctype = end + 1;
      i = end + 1;
      continue;
    }
    TAG_NAME_RE.lastIndex = lt;
    const name = TAG_NAME_RE.exec(text);
    prelude = false;
    if (!name) {
      i = lt + 1;
      continue;
    }
    // The tag ends at the first `>` outside a quoted attribute value.
    let j = TAG_NAME_RE.lastIndex;
    while (j < text.length && text[j] !== ">") {
      if (text[j] !== "=") {
        j++;
        continue;
      }
      ATTR_VALUE_RE.lastIndex = j;
      j = ATTR_VALUE_RE.exec(text) ? ATTR_VALUE_RE.lastIndex : text.length;
    }
    if (j >= text.length) break;
    const end = j + 1;
    const tag = name[2].toLowerCase();
    i = end;
    if (name[1]) continue;
    if (tag === "head" && head < 0) head = end;
    else if (tag === "body") body = true;
    else if (tag === "html" && root < 0) root = end;
    else if (tag === "meta" && meta < 0 && end <= CHARSET_PRESCAN_BYTES && /charset/i.test(text.slice(lt, end))) meta = end;
    if (RAW_TEXT.has(tag)) {
      const close = new RegExp(`</${tag}(?=[\\s/>])`, "gi");
      close.lastIndex = end;
      if (tag === "plaintext" || !close.exec(text)) break;
      i = close.lastIndex;
    }
  }
  const at = head >= 0 ? Math.max(head, meta) : meta >= 0 ? meta : root >= 0 ? root : doctype >= 0 ? doctype : 0;
  return { at, body };
}

function insertionPoint(text: string): number {
  return scanPage(text).at;
}

function spliced(bytes: Uint8Array, at: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.length + SNIPPET_BYTES.length);
  out.set(bytes.subarray(0, at), 0);
  out.set(SNIPPET_BYTES, at);
  out.set(bytes.subarray(at), at + SNIPPET_BYTES.length);
  return out;
}

/**
 * An HTML page with the guest put in. Works on the bytes, so a page in any
 * ASCII-compatible charset comes out byte for byte the same around it.
 */
export function injectFrameCaptureGuest(page: Uint8Array): Uint8Array<ArrayBuffer> {
  if (page.length === 0) return new Uint8Array(0);
  return spliced(page, insertionPoint(binaryText(page.subarray(0, HEAD_SEARCH_BYTES))));
}

/**
 * The same, for a page that streams: bytes are held only until the place for
 * the guest is known — its `<head>` and the charset prescan window both read,
 * its `<body>` begun, 64 KiB, or the end — then everything flows through as
 * it arrives, so a page that streams its shell first still shows it first.
 * Each chunk is looked at once, with the kilobyte before it (a tag split
 * across chunks), so many tiny chunks cost no more than a few big ones.
 */
export function frameCaptureGuestTransform(): TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>> {
  let held: Uint8Array[] = [];
  let text = "";
  let head = false;
  let body = false;
  let placed = false;
  const place = (controller: TransformStreamDefaultController<Uint8Array<ArrayBuffer>>) => {
    const bytes = new Uint8Array(text.length);
    let offset = 0;
    for (const chunk of held) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    held = [];
    placed = true;
    controller.enqueue(spliced(bytes, insertionPoint(text)));
  };
  return new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(chunk, controller) {
      if (placed) {
        controller.enqueue(chunk);
        return;
      }
      held.push(chunk);
      const from = Math.max(0, text.length - 1024);
      text += binaryText(chunk);
      const recent = text.slice(from);
      head ||= HEAD_RE.test(recent);
      // Until the charset prescan window is all here, only a REAL `<body>` —
      // read as insertionPoint reads, never one in a script's text — places
      // the guest: an early place would push a `<meta charset>` still to come
      // out of that window. Past it, the window is held whole and read anyway.
      body ||= BODY_RE.test(recent) && (text.length >= CHARSET_PRESCAN_BYTES || scanPage(text).body);
      if ((head && text.length >= CHARSET_PRESCAN_BYTES) || body || text.length >= HEAD_SEARCH_BYTES) place(controller);
    },
    flush(controller) {
      // An empty answer stays empty: there is no page to draw.
      if (!placed && text.length > 0) place(controller);
    },
  });
}
