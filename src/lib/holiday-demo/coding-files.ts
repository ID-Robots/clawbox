import type { ChangedFile, CommitSummary, FileDiff, GitChanges } from "@/lib/coding-git";
import type { TreeEntry, TreeFile, TreeListing } from "@/lib/coding-project-tree";
import type { Say } from "./coding-records";

/** The files, the commits and the differences of the pretend box's coding projects. */

const DAY = 24 * 60 * 60_000;

/** Every project's files by path; a folder is there because something is in it. */
export function projectFiles(say: Say): Record<string, Record<string, string>> {
  return {
    "garden-planner": {
      "README.md": say("# Garden planner\n\nBeds, seeds and what to do this week. Open `index.html`, or press Open in the Coding Agent.\n\n- `config.yaml`: the beds and the greenhouse\n- `src/`: the planner itself\n- `npm test` runs the checks\n", "# Градински планер\n\nЛехи, семена и какво има за вършене тази седмица. Отвори `index.html` или натисни „Отвори“ в Кодиращия агент.\n\n- `config.yaml`: лехите и оранжерията\n- `src/`: самият планер\n- `npm test` пуска проверките\n"),
      "clawbox.json": "{\n  \"name\": \"Garden planner\",\n  \"kind\": \"web\",\n  \"port\": 4311\n}\n",
      "config.yaml": "greenhouse:\n  water_at: \"07:00\"\n  below_soil: 30\n  open_above: 27.5\nbeds:\n  - name: tomatoes\n    metres: 6\n  - name: beans\n    metres: 4\n",
      "deploy.sh": "#!/bin/sh\nset -e\nnpm test\nnpm run start\n",
      "index.html": "<!doctype html>\n<html lang=\"en\">\n  <head>\n    <meta charset=\"utf-8\" />\n    <title>Garden planner</title>\n    <link rel=\"stylesheet\" href=\"style.css\" />\n  </head>\n  <body>\n    <main id=\"beds\"></main>\n    <script type=\"module\" src=\"src/garden.js\"></script>\n  </body>\n</html>\n",
      "style.css": "main { max-width: 60rem; margin: auto; padding: 1rem; }\n.bed { display: grid; gap: .5rem; padding: 1rem; border-radius: 1rem; }\n.bed button { min-height: 56px; }\n",
      "src/garden.js": "import { frostTonight } from \"./frost.js\";\nimport { water } from \"./watering.js\";\n\nexport function thisWeek(beds, forecast) {\n  return beds.map((bed) => ({\n    ...bed,\n    water: water(bed),\n    cover: frostTonight(forecast) && !bed.hardy,\n  }));\n}\n",
      "src/frost.js": "/** Colder than this at night, and the tender beds need a cover. */\nconst COLD = 2;\n\nexport function frostTonight(forecast) {\n  return forecast.night < COLD;\n}\n",
      "src/watering.js": "export function water(bed) {\n  if (bed.soil >= 30) return 0;\n  return Math.round((30 - bed.soil) * bed.metres * 0.4);\n}\n",
      "tests/frost.test.js": "import { frostTonight } from \"../src/frost.js\";\n\ntest(\"a cold night\", () => expect(frostTonight({ night: 1 })).toBe(true));\ntest(\"a warm night\", () => expect(frostTonight({ night: 9 })).toBe(false));\n",
    },
    "plant-watch": {
      "index.html": "<!doctype html>\n<title>Plant Watch</title>\n<main id=\"plants\"></main>\n<script type=\"module\" src=\"app.js\"></script>\n",
      "app.js": "const plants = await (await fetch(\"plants.json\")).json();\ndocument.querySelector(\"#plants\").replaceChildren(...plants.map(card));\n\nfunction card(plant) {\n  const el = document.createElement(\"article\");\n  el.textContent = plant.name;\n  return el;\n}\n",
      "plants.json": "[\n  { \"name\": \"basil\", \"every\": 2 },\n  { \"name\": \"fig\", \"every\": 7 },\n  { \"name\": \"mint\", \"every\": 3 }\n]\n",
      "style.css": "#plants { display: grid; gap: 1rem; }\n@media (min-width: 600px) { #plants { grid-template-columns: 1fr 1fr; } }\n",
      "pictures/basil.svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"><path d=\"M12 21V9\" /></svg>\n",
    },
    "pantry-list": {
      "index.html": "<!doctype html>\n<title>Pantry List</title>\n<ul id=\"things\"></ul>\n<script type=\"module\" src=\"app.js\"></script>\n",
      "app.js": "export const byDate = (a, b) => (a.until ?? Infinity) - (b.until ?? Infinity);\n",
    },
    "old-experiments": {},
  };
}

export function listing(files: Record<string, string>, path: string): TreeListing | null {
  const under = path ? `${path}/` : "", found = new Map<string, TreeEntry>();
  for (const [at, text] of Object.entries(files)) {
    if (!at.startsWith(under)) continue;
    const rest = at.slice(under.length), name = rest.split("/")[0], folder = rest.includes("/");
    found.set(name, { name, type: folder ? "directory" : "file", size: folder ? null : text.length, modified: new Date(Date.now() - DAY).toISOString() });
  }
  if (!found.size && path) return null;
  const entries = [...found.values()].sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1));
  return { path, entries, truncated: false };
}
export const oneFile = (files: Record<string, string>, path: string): TreeFile | null => (path in files ? { path, content: files[path], size: files[path].length, truncated: false, binary: false } : null);

export function commitsOf(folder: string, say: Say): CommitSummary[] {
  const now = Date.now();
  const said: Record<string, [string, string, string, number][]> = {
    "garden-planner": [["9b04e7a", "Warn on evenings with frost", "Предупреждение за вечери със слана", 1], ["4c2d9f1", "Show how much water the week took", "Колко вода е отишла за седмицата", 5], ["18aa03b", "Put the beds in the order they are in the garden", "Лехите в реда, в който са в градината", 9], ["0f6b7c2", "First version", "Първа версия", 31]],
    "plant-watch": [["d3e81a0", "Phone layout", "Изглед за телефон", 6], ["b7740c9", "Remind at eight in the morning", "Напомняне в осем сутринта", 6], ["2e91f55", "First version", "Първа версия", 40]],
    "pantry-list": [["c71a2f0", "Sort by what runs out first", "Подредба по това, което свършва първо", 2], ["8d10b3e", "First version", "Първа версия", 52]],
  };
  return (said[folder] ?? []).map(([sha, en, bg, days]) => ({ sha, subject: say(en, bg), date: now - days * DAY }));
}

const CHANGED: Record<string, ChangedFile[]> = {
  "garden-planner": [{ path: "src/frost.js", status: "added", additions: 6, deletions: 0 }, { path: "src/garden.js", status: "modified", additions: 2, deletions: 1 }, { path: "tests/frost.test.js", status: "added", additions: 4, deletions: 0 }],
  "plant-watch": [{ path: "style.css", status: "modified", additions: 2, deletions: 1 }, { path: "app.js", status: "modified", additions: 5, deletions: 3 }],
  "pantry-list": [{ path: "app.js", status: "modified", additions: 1, deletions: 1 }],
};
/** What is not written down yet: the task at work has touched these. */
const OPEN: ChangedFile[] = [{ path: "src/diary.js", status: "untracked", additions: 41, deletions: 0 }, { path: "src/watering.js", status: "modified", additions: 6, deletions: 2 }, { path: "index.html", status: "modified", additions: 3, deletions: 0 }];

export function changesOf(folder: string, ref: string | null, working: boolean): GitChanges {
  const files = ref ? CHANGED[folder] ?? [] : working && folder === "garden-planner" ? OPEN : [];
  return { files, additions: files.reduce((n, f) => n + (f.additions ?? 0), 0), deletions: files.reduce((n, f) => n + (f.deletions ?? 0), 0), truncated: false, available: true };
}

const DIFFS: Record<string, string> = {
  "src/garden.js": "@@ -1,3 +1,4 @@\n+import { frostTonight } from \"./frost.js\";\n import { water } from \"./watering.js\";\n \n export function thisWeek(beds, forecast) {\n@@ -5,5 +6,6 @@\n     ...bed,\n     water: water(bed),\n-    cover: false,\n+    cover: frostTonight(forecast) && !bed.hardy,\n   }));\n }",
  "src/watering.js": "@@ -1,4 +1,8 @@\n+import { write } from \"./diary.js\";\n+\n export function water(bed) {\n-  if (bed.soil >= 30) return 0;\n-  return Math.round((30 - bed.soil) * bed.metres * 0.4);\n+  const litres = bed.soil >= 30 ? 0 : Math.round((30 - bed.soil) * bed.metres * 0.4);\n+  if (litres) write(bed.name, litres);\n+  return litres;\n+}\n }",
  "index.html": "@@ -9,4 +9,7 @@\n     <main id=\"beds\"></main>\n+    <section id=\"diary\" aria-label=\"Last seven days\">\n+      <ol></ol>\n+    </section>\n     <script type=\"module\" src=\"src/garden.js\"></script>",
  "style.css": "@@ -1 +1,2 @@\n-#plants { display: grid; gap: 1rem; grid-template-columns: 1fr 1fr; }\n+#plants { display: grid; gap: 1rem; }\n+@media (min-width: 600px) { #plants { grid-template-columns: 1fr 1fr; } }",
};
export function diffOf(files: Record<string, string>, path: string): FileDiff {
  const text = files[path] ?? "const days = [];\n\nexport function write(bed, litres) {\n  days.push({ bed, litres, at: Date.now() });\n}\n";
  const lines = text.trimEnd().split("\n");
  return { path, diff: DIFFS[path] ?? `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}`, truncated: false, binary: false };
}
