# Clawdle

The shared scratchpad canvas (TASK-2881): a built-in desktop app (`clawdle`) where the owner and the agent work on ONE page together — a sketch, a diagram, a picture to mark up. The canvas lives on the server, both sides change it through the same ops, and every change reaches every open view on a live stream. Read it when you touch `src/lib/clawdle/`, `src/app/setup-api/clawdle/`, `src/components/ClawdleApp.tsx`, `src/components/clawdle/`, `src/components/ClawdleChatCard.tsx`, `mcp/tools/clawdle.ts`, or the places that hand a picture to Clawdle (Screenshot's Edit, Files' Annotate, the Create planner).

## The document and its ops (`src/lib/clawdle/model.ts`)

- A canvas is `{id, title, width, height, objects, rev}`: a WHITE page (`PAGE_COLOR`, default 1600 × 1000, title "Untitled") holding `objects` bottom to top. Vectors are the Screenshot editor's twelve `Annotation` kinds (`src/lib/screenshot/annotations.ts`, reused as they are); the raster is `{id, type: "image", asset, rect}`, whose bytes are an asset stored beside the canvas.
- Every change is an op: `add`, `update`, `remove`, `reorder`, `clear`, `crop`, `resize`, `rename`, `undo`, `redo` (the list and each op's fields are in the file's header). `applyOps` is the server's: pure, all-or-nothing, it refuses unknown fields (an op's own as well as an object's) and non-finite numbers, and answers the ops as APPLIED (ids and defaults filled in, crop and reorder clamped, undo/redo carrying the content they restored), so `replayOps` on any client lands on the same doc without the server's history. Every op is exactly one `rev`.
- Undo is ONE timeline for owner and agent (`src/lib/screenshot/history.ts`, limit 100): every CALL is one step, whoever made it; an `undo`/`redo` inside a call ends the step, and what follows it is a new one.
- Ids that reach a path — the canvas (`a-z0-9-`, 40) and the asset (32 hex + `.png|jpg|webp`) — are REBUILT from their alphabets (`safeCanvasId`, `safeAssetId`), as the project rule asks; object ids follow the same rule. Caps: 2,000 objects, 500 ops a call, coordinates ±100,000.
- Relative imports only: `mcp/` imports this file and `tools.ts`.

## Where it lives (`src/lib/clawdle/store.ts`)

`data/clawdle/current.json` names the canvas `current` means; `data/clawdle/<id>/canvas.json` holds `{v, doc, createdAt, updatedAt, presented}`; `<id>/assets/<sha256/32>.<ext>` the pictures. Writes are a temp file renamed into place, one promise chain per canvas (the list and the pointer lock first). `current` is the pointed canvas, else the newest, and a box with none gets a blank one on that first read. Caps: 50 canvases, 10 MiB a picture, 64 pictures and 100 MiB a canvas, 4 MiB a `canvas.json`; a picture nothing references is kept 10 minutes (an add may still be on its way). The live copies, the undo history (memory only: a restart starts a fresh timeline), the locks and the subscribers sit in `processStore` — module state is not process-wide here (`src/lib/process-store.ts`).

## The routes (`src/app/setup-api/clawdle/`)

| Route | Does |
|---|---|
| `GET /setup-api/clawdle` | `{current, canvases: [{id, title, rev, createdAt, updatedAt, presented}]}`, newest first |
| `POST /setup-api/clawdle` | a blank white canvas `{title?, width?, height?}`, 201, and it becomes current |
| `GET`, `DELETE …/<id>` | the canvas `{doc, canUndo, canRedo, createdAt, updatedAt, presented}`; delete removes its files and ends its streams |
| `POST …/<id>/ops` | `{ops, clientId?}` — the ONE way a canvas changes; `200 {rev, applied, canUndo, canRedo}` or `4xx {error, code, index?}` with nothing applied |
| `GET …/<id>/events` | the live stream, below |
| `GET …/<id>/snapshot?max=` | the canvas as a PNG, below |
| `POST …/<id>/assets`, `GET …/<id>/assets/<asset>` | a picture's bytes in (PNG/JPEG/WebP by signature) and out (`nosniff`); storing one draws nothing until an `add` names it |
| `POST …/<id>/generate` | `{prompt, rect?}` — a ClawBox AI picture stored as an asset and placed by an `add` (one undo step, one frame); the image module's own refusal sentence passes through, 429 `busy` past its queue |
| `POST …/<id>/present` | `{surface: window \| mini \| chat \| present}`, below |

Every handler is `force-dynamic`. **Access:** plain `requireSession(request)` — NOT `{ ownerOnly: true }`, which answers the agent's MCP bearer 403 (`src/lib/route-auth.ts`); so the owner, any signed-in person of a home box (who all get the owner's desktop, docs/agents/multi-user.md) and the agent's bearer pass, and a member of staff on an organisation box is refused by the middleware's allow-list, which names no Clawdle path. Every write also checks `isSameOriginRequest` (403 `cross_origin`). The actor on each applied op is decided by the ops route — the bearer is `agent`, a session `owner` (`route-helpers.ts`); `clientId` is only echoed.

## The stream (`…/<id>/events`)

Server-Sent Events: `event: doc {doc, canUndo, canRedo, presented}` first, always; then one `event: op {rev, op, actor, clientId, canUndo, canRedo}` per APPLIED op in rev order (a call that drew ten shapes is ten frames); `event: deleted` and the end. The doc and the subscription are taken in the same tick, so nothing falls between them; a `: ping` comment every 15 s; a cookie stream ends when its session does (re-judged every 5 s), the bearer's is never re-judged. The browser side is `useClawdleCanvas(id)` (`use-clawdle-canvas.ts`): the confirmed doc with this client's unconfirmed ops laid over it, everyone else's frames applied strictly in rev order, a missing rev refetched, its own frames recognised by `clientId`. Undo and redo are not optimistic. The agent has no stream: it reads the canvas (`clawdle_view`) when it is asked, so an owner edit is on the server at once and in the agent's view on its next read.

## The server PNG (`snapshot.ts`, `svg.ts`)

`docToSvg` draws the page and its objects (blur and pixelate as clipped filtered groups, pictures inlined, each pre-shrunk to its drawn size) and sharp rasterises it on a white background — no desktop needed. At most `max` px on the long side (default 1024, 32–2048, never enlarged) and 700,000 bytes (palette PNG, then smaller, until it fits); the rev it shows is in `x-clawdle-rev`; 503 `renderer_unavailable` where sharp cannot load. The SAME picture is what the agent sees (`clawdle_view`), what Ask in chat attaches and what the planner holds.

## `presented`, and the owner-notice ring

`POST …/<id>/present` records `{surface, ts}` on the canvas (`presented`) and makes it current. For `window` and `mini` it pushes ONE entry on the owner-notice ring (`pushPendingAction`, `ui:pending-actions`): `{type: "open_app", appId: "clawdle", target: {canvasId, mode}}`, which `page.tsx`'s ring handler turns into the window's `meta`. That is the only use of the ring — it OPENS the app; what is drawn travels on the canvas's stream. `chat` pushes nothing: the chat draws its card from the recorded surface. `present` (present mode) records nothing, and neither does the `window` that ends it: see "Present mode". The assistant's `clawdle_open` opens the window through `POST /setup-api/desktop/act` first and posts it after that, only when the desktop did, with `ask: false`, which leaves the ring alone: on the desktop of the person who asked only, and with that page's answer (desktop.md, "The assistant's hands").

## The app window

- **Registration**: `clawdle` in `src/lib/desktop-apps.ts` (glyph `draw_abstract`, 1100 × 720, off the shelf, on the default icon grid), `app.clawdle` in every language, the description in `mcp/lib/context.ts`, the case in `page.tsx` and in the standalone `src/app/app/[id]/page.tsx`. The standalone page has no desktop, so Ask in chat, Use as app idea and the mini's expand do nothing there.
- **`ClawdleApp.tsx`**: the window's `meta.canvasId` (Screenshot's Edit, Files' Annotate, the chat card, the ring) or, with none, the server's `current` — a blank white page on first use; the canvas switcher and New canvas; the hand-offs (below). `meta.mode: "mini"` is the mini mode: the same canvas small and live (`ClawdleCanvasView`), a 420 × 340 window remembered apart from the full one (`appId` `clawdle-mini`), with an expand button. `openApp` keeps a full and a mini window apart and retargets an open one to the canvas asked for.
- **`src/components/clawdle/ClawdleEditor.tsx`** draws ONLY the server's canvas: every gesture, undo included, is an op through the hook. `draw-in.ts` lets an object the AGENT added grow in over 700 ms (a stroke follows its points, a box drags out, text types), each one 160 ms behind the last, so a diagram appears as it is drawn. The `<canvas>` carries `data-objects` for tests.
- **Zoom and pan** (TASK-4224) are view state only: never an op, an undo step, a server write, or part of a snapshot, an export or Present mode. `src/lib/clawdle/view.ts` holds the maths. A view is `{ zoom, x, y }`, with `x, y` the page point in the MIDDLE of the visible area; `null` means fitted, and a fitted canvas follows the window until the person zooms or pans. 10% to 1000%; Fit never goes above 100% and may go below 10% for a huge page. The last 50 views are kept per canvas id in localStorage (`clawbox:clawdle:views:v1`).
  - The `<canvas>` is the VISIBLE AREA × `devicePixelRatio`, never page × zoom: `renderPage` takes a `PageView` that moves and scales the page, leaves out objects outside the area, and reads what is beneath a blur or mosaic from a small off-screen copy in page pixels. Without a `PageView` it draws the whole page as before (export, Present, mini, chat card).
  - Wheel and trackpad pinch zoom at the pointer, whose page point never moves: a pan keeps 48 px of the page on screen, a zoom out near the edge can leave less; the listener is native and non-passive, on the canvas area only. Space + drag and middle drag pan. A second finger drops the stroke in progress and pinches, so with a finger the text, step and emoji tools act when it LIFTS. Distances meant for the hand (hit slack, smallest shape, stroke thinning) are screen pixels divided by the zoom.
- **The toolbar manifest** `src/lib/clawdle/tools.ts` (`CLAWDLE_TOOLS`) is plain data both sides import. `essential` is the one row, in order: select, pen, line, arrow, rectangle, ellipse, text, eraser, image, colour, width, undo, redo, export. `picture` (blur, pixelate, crop) shows ONLY while the canvas holds an image object (`toolsShown(hasImage)`). `more` (highlighter, callout, step, emoji) sits behind the overflow button. Each entry's `does` names its op (or the `snapshot` read).
- **The agent-parity test** `src/tests/unit/mcp-clawdle-parity.test.ts` holds every manifest id to `CLAWDLE_TOOLBAR_PARITY` in `mcp/tools/clawdle.ts` (the agent tool and parameter that do the same) in both directions and checks that each entry does what `does` says: a toolbar tool with no agent equivalent fails it.

## Present mode (TASK-4063)

Only the drawing, as large as it fits, on a plain ground over the whole desktop: the window, the bar, the chat, the notices and the mascot are covered (`ClawdlePresent.tsx`, a dialog on `<body>` at z-index 99999, on the main monitor of several). A sign-in or upgrade dialog that opens over it ends it, and so does a chat that is opened: both could not be used under it.

- **On**: the Present button (`clawdle-present`), or the assistant's `clawdle_open(mode: "present")`. The button is a person's click, so it also asks the browser for full screen (not in a monitor session's window, which fills its monitors already); the assistant's fills the ClawBox desktop. **Off**: Escape, the corner button (`clawdle-present-leave`), Back on a phone, the end of full screen, `clawdle_open(mode: "window")`, or another window that comes in front. Minimizing or closing the window ends it too.
- **Next and back**: the arrow keys, Page Down and Page Up, a sideways swipe, or the buttons that show when the pointer or the keyboard is at the left or right edge. Canvases go in the order they were MADE (`createdAt` in the list), so drawing on one does not move it. The box's `current` does not follow, as with the switcher: the assistant names the canvas it means, or asks which one is on screen.
- **Live**: it paints the editor's own copy (one stream), so what anyone draws meanwhile appears, the agent's drawing in.
- **Pointing**: `point` names object ids and areas (`X Y WIDTH HEIGHT` in page pixels); `pointedPart` (`model.ts`) is the box round them with a little air, and it follows the objects as they change. `dim` darkens the rest, `frame` moves a frame there. It is one element laid over the canvas.
- **View state only**: no op, no object, no undo step, and nothing saved. It travels on the window's `meta` (`present: "dim" | "frame"`, `point`), which `ONE_SHOT_META` (`desktop-state.ts`) keeps out of the saved desktop and `carriedOut` (`ClawdleApp.tsx`) carries out once, so neither a reload nor a window brought back returns to it.

The parameters of `clawdle_open` for it:

| Parameter | Means |
|---|---|
| `mode: "present"` | on; called again, it moves on: to another `canvas`, another `point`, or to none with `point` left out. `mode: "window"` is off |
| `point` | 1 to 10 entries, each an object id from `clawdle_view` or an area `X Y WIDTH HEIGHT`. An id that is not on the canvas and an area outside the page are refused by name before the desktop is asked; so is `point` without `mode: "present"` or with `new: true` |
| `point_style` | `dim` (default) or `frame` |

`…/<id>/present` is posted for it as `surface: "present"`. That makes the canvas current and leaves its `canvas.json` byte for byte as it was, `presented` included; so does the `surface: "window"` that follows, the way out. The server keeps which canvases it was asked for in memory (`presenting`, `store.ts`): after a restart in between, or when the user went in with the button and the assistant only leaves, the window is recorded in `presented` like any other. The drawing and its undo history are never touched. `state`, `side` and `monitor` place the window underneath; `state: "minimized"` is refused.

## Split out of Screenshot

The image editing that was `ScreenshotEditor.tsx` is Clawdle's now. Screenshot still captures (`ScreenshotApp.tsx`, `src/lib/screenshot/session.ts` unchanged) and its preview keeps save, download and copy; **Edit** (`screenshot-edit`) calls `openImageInClawdle` (`src/components/clawdle/open-image.ts`): a canvas the size of the picture, the picture uploaded as an asset and added as an image object, and the Clawdle window opened on it — so the picture tools show. Files' **Annotate** goes the same way. The shared pieces (the Annotation union, `render.ts`'s renderer, geometry, history) stay in `src/lib/screenshot/` and `src/components/screenshot/`.

## In the chat

- **The live card**: `clawdle_open(mode: "chat")` records `presented.surface: "chat"`; `useClawdleChatCards(active)` reads the list when the chat is active, when the page comes back into view and when a `clawdle_*` tool goes by in the conversation (`nudge`, from the same tool-event sites as the coding cards) — no timer. At most two cards, newest first, none older than a day; × puts one away in this browser (localStorage, by id and presentation time). `ClawdleChatCard.tsx` sits in the coding cards' host (`CodingChatCards.tsx`) and draws the canvas live with `ClawdleCanvasView`, opening its stream only while it is in view and the page is visible; **Open** pops it out to the Clawdle window on that canvas.
- **Ask in chat** (`clawdle-ask-chat`): the window stages the server PNG through `/setup-api/chat/attachments` (`stageCanvasForChat`) and fires `CHAT_ATTACH_EVENT` (`clawbox:chat-attach`, `{name, path, type, preview?}`, `src/lib/ui-events.ts`). `page.tsx` opens the popup on top; ChatPopup and ChatApp add the file to the composer UNSENT and focus it, so the owner types the question and the turn carries the picture. A harness that cannot look at pictures says so in the composer.

## The Create planner (`NewAppWizardCard.tsx`)

Three hooks, on the planner's Clawdle bar and from the window: **attach** a canvas (picked from the list) as the plan's next picture — its server PNG through the same path as a pasted picture, so it is `[image N]` at the caret; **Use as app idea** (`clawdle-app-idea`) in the window sends `NEW_APP_EVENT` with `canvasId`, and the planner (`useNewAppCard` numbers each hand-off, so the same canvas twice attaches twice) attaches it; **open a canvas** to sketch on (`POST /setup-api/clawdle`, the window opened on it, attached when the owner says so) and **generate** a picture into one (`…/<id>/generate`, a canvas made for it deleted again on a refusal).

## The agent's tools

`mcp/tools/clawdle.ts`, ten `clawdle_*` tools on BOTH harnesses (registered with no edition or probe gate; full profile, and the two reads in a run's `run-read`). Never a tool named `canvas`: the harness owns that name. Open (window, mini, chat card, present mode), view (the PNG plus the object list in the drawing notation), draw (one shape per POST, 100 ms apart, so the owner watches it appear), update, erase, undo/redo, crop/resize/rename, place an existing or generated picture, export to Files → Screenshots — all over the routes above. The table, the notation and the parity guard: `mcp/README.md` (Clawdle section); the profile notes: docs/agents/mcp.md.

## Tests

- Unit: `clawdle-model`, `clawdle-svg`, `clawdle-snapshot`, `clawdle-tools` (the manifest), `clawdle-view` (zoom and pan maths), `clawdle-hook` (the stream client), `mcp-clawdle-tools`, `mcp-clawdle-parity`, `ui-events-chat-attach`, plus the Clawdle lines in `mcp-tool-notes`, `clawbox-field-guide-edition` and `translations`.
- Routes: `src/tests/routes/clawdle.test.ts`, `clawdle-events.test.ts`.
- Components: `clawdle-app`, `clawdle-chat-card`, `clawdle-screenshot-edit`, `new-app-wizard-card`, `chat-attachment-staging`.
- E2E: `e2e/clawdle.spec.ts` — the three done-when flows against a stateful mock of these routes (`installClawdleMock` in `e2e/helpers/clawbox.ts`, the real `applyOps` behind it): draw and Ask in chat; the ring opening the app and the agent's ops drawing in on the stream, then the chat card popping out; a sketch handed to Create as `[image 1]`. `e2e/standalone-builtins.spec.ts` lists `clawdle`.
