---
name: make-3d-models
description: '"Make a 3D model / part / bracket / case / enclosure / gear / mount", "something to 3D print", STL, STEP or GLB — model it with the sculta MCP tools, save the files in ~/Documents/3D-Models and show a preview picture in the chat.'
---

# Make 3D models (Sculta)

1. Use the `sculta` MCP server: `eval` builds and exports, `inspect` checks, `tx` resets or undoes, `export` writes
   files again (`sculta__eval` …; find them with `tool_search` when they are not among your tools). The `eval`
   description is the modelling language. Do not write OpenSCAD, Blender or Python scripts instead. No sculta
   tools → say 3D modelling is not available on this box right now.
2. A new model starts with `tx` `{"action": "reset"}`, so nothing of an earlier model ends up in its files.
3. Model in millimetres, Z up, resting on z = 0: start the code with `units("mm")` and use `z0=0`. One named part per
   object (`bracket = …`); helpers and cutters start with `_`. Through-hole cutters are taller than the part.
   Clearance holes: M3 3.4 mm, M4 4.5 mm, M5 5.5 mm; `segs=64` on holes and round parts. No sizes given → pick
   sensible ones and say which.
4. One `eval` with `strict: true`, `scene: true`, `view: "iso"` and
   `out: ["<name>.stl", "<name>.step", "<name>.glb", "<name>.png", "/home/clawbox/.openclaw/media/3d-previews/<name>.png"]`.
   `<name>` is short, lowercase, with dashes (`bracket-40x20`). A bare name is saved in the owner's
   `~/Documents/3D-Models` (Files app → Documents). The last path is the copy the chat can show, a new file per
   revision (`<name>-2.png`, `<name>-3.png`, …) so earlier replies keep theirs; it is under your home
   folder (`/home/clawbox` on a ClawBox) and must be written in full: sculta does not expand `~`. A path sculta
   refuses → its answer names the two folders it may write: use the second for the preview. Never reuse another
   model's name unless the owner is changing that model.
5. Check the answer: `WT=ok NM=0`, and `size=[…]` must match what was asked. If not, fix the code and run it again.
   Never deliver a model that failed.
6. Reply in two or three short lines — what you made (size, holes) and the files in `~/Documents/3D-Models` — and end
   with the full path of the preview copy from step 4 on a line of its own, no backticks, no markdown image:
   MEDIA:/home/clawbox/.openclaw/media/3d-previews/<name>.png
7. A change ("make the holes 5 mm") → no reset: the whole part again in one `eval`, same `out` but the next preview
   copy name (step 4).
