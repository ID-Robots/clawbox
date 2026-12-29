/**
 * A project's Context (src/components/coding/ProjectContext.tsx): the
 * instructions, the folders, what it remembers and the files its tasks made,
 * drawn by one component that is handed only the project, its runs and where a
 * press leads. And what the tasks used, in the settings.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import ProjectContext, { noteBlocks, wordsOf } from "@/components/coding/ProjectContext";
import TokenUse from "@/components/coding/settings/TokenUse";
import type { Project, Run } from "@/components/coding/model";

const t = (key: string, params?: Record<string, string | number>) => {
  let str = translations.en[key] ?? key;
  if (params) for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{${k}}`, String(v));
  return str;
};
vi.mock("@/lib/i18n", () => ({ useT: () => ({ locale: "en", t }) }));

const DIR = "/srv/projects/shop";
let project: Project;
const run = (id: string, startedAt: number, more: Partial<Run> = {}) => ({
  id, task: `Task ${id}`, directory: DIR, projectId: null, source: "owner", status: "completed", startedAt, completedAt: startedAt + 1, summary: null, error: null, numTurns: 1, filesTouched: [], permissionDenials: 0, progress: [], ...more,
}) as Run;

/** The box: what it keeps, what it was asked, and what it refuses next. */
let box: { instructions: string; notes: string; asked: { url: string; method: string; body: Record<string, unknown> | null }[]; refuse: { status: number; body: Record<string, unknown> } | null; /** What a task leaves in the notes right before each of the next saves reaches the box. */ meanwhile: string[]; /** Holds the next save on its way. */ held: Promise<void> | null };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const writes = () => box.asked.filter((one) => one.method !== "GET");

beforeEach(() => {
  project = { folder: `shop-${Math.random().toString(36).slice(2, 8)}`, directory: DIR, kind: "folder", name: "My Shop", lastCommit: null, onDesktop: false, latestRun: null, iconUrl: null, app: null } as unknown as Project;
  box = { instructions: "", notes: "", asked: [], refuse: null, meanwhile: [], held: null };
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = input.toString(), method = init?.method ?? "GET", body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    box.asked.push({ url, method, body });
    if (url.includes("/project-folders")) return json({ folders: [] });
    if (box.refuse) return json(box.refuse.body, box.refuse.status);
    if (url.includes("/project-instructions")) {
      if (method === "PUT") box.instructions = String(body!.instructions).trim();
      return json({ project: project.folder, instructions: box.instructions, maxChars: 40 });
    }
    if (url.includes("/run-notes")) {
      if (method === "PUT") {
        if (box.held) await box.held;
        const lesson = box.meanwhile.shift();
        if (lesson) box.notes = `${box.notes}\n- ${lesson}`.trim();
        if (body!.was !== undefined && body!.was !== box.notes) return json({ error: "The run notes were changed.", kind: "changed" }, 409);
        box.notes = String(body!.notes).trim();
      }
      return json({ notes: box.notes, maxChars: 4000 });
    }
    return json({ error: "unexpected" }, 404);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const draw = (runs: Run[] = [], more: Partial<Parameters<typeof ProjectContext>[0]> = {}) =>
  render(<ProjectContext project={project} runs={runs} candidates={["api"]} onOpenRun={() => {}} onFiles={() => {}} {...more} />);

describe("the instructions", () => {
  const field = () => screen.findByTestId("coding-project-instructions-text");
  const save = () => screen.getByTestId("coding-project-instructions-save");

  it("are written whole when asked and not before, and say how they stand", async () => {
    draw();
    fireEvent.change(await field(), { target: { value: "Use tabs. " } });
    expect(screen.getByTestId("coding-project-instructions-says")).toHaveTextContent(t("codingAgent.app.notSaved"));
    expect(writes()).toEqual([]);
    fireEvent.click(save());
    await waitFor(() => expect(screen.getByTestId("coding-project-instructions-says")).toHaveTextContent(t("codingAgent.app.instructionsSaved")));
    expect(writes()).toEqual([{ url: "/setup-api/coding-agent/project-instructions", method: "PUT", body: { kind: "folder", project: project.folder, instructions: "Use tabs. " } }]);
    expect(await field()).toHaveValue("Use tabs.");
    expect(save()).toBeDisabled();
  });

  it("keep what was typed over a look at another tab, and over a refusal", async () => {
    const view = draw();
    fireEvent.change(await field(), { target: { value: "Half a thought" } });
    view.unmount();
    draw();
    expect(await field()).toHaveValue("Half a thought");
    box.refuse = { status: 400, body: { error: "These look like they hold a password.", code: "secret" } };
    fireEvent.click(save());
    expect(await screen.findByTestId("coding-project-instructions-error")).toHaveTextContent(t("codingAgent.app.contextSecret"));
    expect(await field()).toHaveValue("Half a thought");
    expect(save()).toBeEnabled();
  });

  it("are another project's where a code project has the same name: read, half written and saved apart", async () => {
    const view = draw();
    fireEvent.change(await field(), { target: { value: "Only for the folder" } });
    view.unmount();
    const shop = project;
    project = { ...shop, kind: "codeProject", directory: "/srv/code/shop" };
    const other = draw();
    expect(await field()).toHaveValue("");
    fireEvent.change(await field(), { target: { value: "Only for the app" } });
    fireEvent.click(save());
    await waitFor(() => expect(writes().map((one) => one.body)).toEqual([{ kind: "codeProject", project: shop.folder, instructions: "Only for the app" }]));
    expect(box.asked.filter((one) => one.url.includes("/project-instructions?")).map((one) => new URL(one.url, "http://box").searchParams.get("kind"))).toEqual(["folder", "codeProject"]);
    other.unmount();
    project = shop;
    draw();
    expect(await field()).toHaveValue("Only for the folder");
  });

  it("cannot be saved over the box's limit, and say by how much", async () => {
    draw();
    fireEvent.change(await field(), { target: { value: "x".repeat(43) } });
    expect(screen.getByTestId("coding-project-instructions-says")).toHaveTextContent(t("codingAgent.app.instructionsOver", { n: 3 }));
    expect(await field()).toHaveAttribute("aria-invalid", "true");
    expect(save()).toBeDisabled();
  });

  it("show no empty field over a text that could not be read, and ask again", async () => {
    box.refuse = { status: 500, body: {} };
    draw();
    expect(await screen.findByTestId("coding-project-instructions-error")).toHaveTextContent(t("codingAgent.app.instructionsUnread"));
    expect(screen.queryByTestId("coding-project-instructions-text")).toBeNull();
    box.refuse = null;
    box.instructions = "There all along";
    fireEvent.click(screen.getByTestId("coding-project-instructions-again"));
    expect(await field()).toHaveValue("There all along");
  });

  it("are not offered for a folder whose name nothing can be kept under", async () => {
    project = { ...project, folder: "my shop" };
    draw();
    expect(await screen.findByTestId("coding-project-instructions-unnamed")).toBeInTheDocument();
    expect(box.asked.some((one) => one.url.includes("/project-instructions"))).toBe(false);
  });
});

describe("what it remembers", () => {
  const NOTES = "# Notes\n- Tests: `bun test`\n- Port 3100,\n  never 80\n\nA loose line";

  it("is a line each: a heading, a bullet with what is under it, a paragraph", () => {
    expect(noteBlocks(NOTES)).toEqual([
      { text: "# Notes", from: 0, to: 0 }, { text: "- Tests: `bun test`", from: 1, to: 1 }, { text: "- Port 3100,\n  never 80", from: 2, to: 3 }, { text: "A loose line", from: 5, to: 5 },
    ]);
    expect(noteBlocks(" \n")).toEqual([]);
    // A fenced block is one note with what it is under: half of one would leave the rest of the file inside it.
    const fenced = "- Run:\n  ```sh\n  bun test\n\n  - not a note\n  ```\n- Next";
    expect(noteBlocks(fenced).map((b) => [b.from, b.to])).toEqual([[0, 5], [6, 6]]);
  });

  it("is a block of code opened on the bullet's own line too, and never holds the notes after it", () => {
    const at = (notes: string) => noteBlocks(notes).map((b) => [b.from, b.to]);
    expect(at("- ```sh\n  bun test\n\n  - not a note\n  ```\n- Next\n- Last")).toEqual([[0, 4], [5, 5], [6, 6]]);
    expect(at("1. ~~~\n   ```\n   ~~~\n2. Next")).toEqual([[0, 2], [3, 3]]);
    // One that is never closed is no block, and code on one line opens none.
    expect(at("- ```sh\n  bun test\n- Next\n- Last")).toEqual([[0, 1], [2, 2], [3, 3]]);
    expect(at("- ```bun test```\n- Next")).toEqual([[0, 0], [1, 1]]);
    expect(at("- Run:\n  ```sh\n  bun test\n- Next\n- Then:\n  ```sh\n  bun run build\n  ```")).toEqual([[0, 2], [3, 3], [4, 7]]);
    // Four marks are closed by four.
    expect(at("- ````md\n  ```\n  - code\n  ````\n- Next")).toEqual([[0, 3], [4, 4]]);
  });

  it("leaves the notes after one whose code opens on the bullet's line when that one is removed", async () => {
    box.notes = "- First\n- ```sh\n  bun test\n  ```\n- Port 3100\n- Last";
    draw();
    await screen.findByTestId("coding-run-notes-body");
    expect(screen.getAllByTestId("coding-run-note")).toHaveLength(4);
    fireEvent.click(screen.getAllByTestId("coding-run-note-remove")[1]);
    fireEvent.click(screen.getByTestId("coding-run-note-remove-yes"));
    await waitFor(() => expect(box.notes).toBe("- First\n- Port 3100\n- Last"));
  });

  it("keeps a lesson a task saves between the page's read and its save, when one is added and when one is removed", async () => {
    box.notes = "- One\n- Two";
    draw();
    await screen.findByTestId("coding-run-notes-body");
    box.meanwhile = ["Learned just now", "And this"];
    fireEvent.change(screen.getByTestId("coding-run-notes-text"), { target: { value: "Mine" } });
    fireEvent.click(screen.getByTestId("coding-run-notes-add"));
    await waitFor(() => expect(box.notes).toBe("- One\n- Two\n- Learned just now\n- And this\n- Mine"));
    await waitFor(() => expect(screen.getAllByTestId("coding-run-note")).toHaveLength(5));
    expect(screen.queryByTestId("coding-run-notes-error")).toBeNull();
    box.meanwhile = ["Later still"];
    fireEvent.click(screen.getAllByTestId("coding-run-note-remove")[0]);
    fireEvent.click(screen.getByTestId("coding-run-note-remove-yes"));
    await waitFor(() => expect(box.notes).toBe("- Two\n- Learned just now\n- And this\n- Mine\n- Later still"));
  });

  it("says it was not saved when the notes never stand still, and keeps the words", async () => {
    box.notes = "- One";
    draw();
    await screen.findByTestId("coding-run-notes-body");
    box.meanwhile = Array.from({ length: 9 }, (_, i) => `Lesson ${i}`);
    fireEvent.change(screen.getByTestId("coding-run-notes-text"), { target: { value: "Mine" } });
    fireEvent.click(screen.getByTestId("coding-run-notes-add"));
    expect(await screen.findByTestId("coding-run-notes-error")).toHaveTextContent(t("codingAgent.app.rememberedUnsaved"));
    expect(screen.getByTestId("coding-run-notes-text")).toHaveValue("Mine");
    expect(box.notes).toBe("- One\n- Lesson 0\n- Lesson 1\n- Lesson 2\n- Lesson 3\n- Lesson 4");
  });

  it("keeps what is typed while the one before is on its way", async () => {
    draw();
    await screen.findByTestId("coding-run-notes-none");
    let arrive = () => {};
    box.held = new Promise((resolve) => { arrive = resolve; });
    const words = screen.getByTestId("coding-run-notes-text");
    fireEvent.change(words, { target: { value: "One" } });
    fireEvent.click(screen.getByTestId("coding-run-notes-add"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    fireEvent.change(words, { target: { value: "One, and the next" } });
    arrive();
    await waitFor(() => expect(screen.getAllByTestId("coding-run-note")).toHaveLength(1));
    expect(words).toHaveValue("One, and the next");
  });

  it("takes one more, onto what a task wrote since the page was read", async () => {
    box.notes = "- One";
    draw();
    await screen.findByTestId("coding-run-notes-body");
    box.notes = "- One\n- A task's own";
    fireEvent.change(screen.getByTestId("coding-run-notes-text"), { target: { value: " Three " } });
    fireEvent.click(screen.getByTestId("coding-run-notes-add"));
    await waitFor(() => expect(screen.getAllByTestId("coding-run-note")).toHaveLength(3));
    expect(writes().map((one) => one.body)).toEqual([{ directory: DIR, notes: "- One\n- A task's own\n- Three", was: "- One\n- A task's own" }]);
    expect(screen.getByTestId("coding-run-notes-text")).toHaveValue("");
  });

  it("forgets one after a question, and only that one", async () => {
    box.notes = NOTES;
    draw();
    await screen.findByTestId("coding-run-notes-body");
    const second = screen.getAllByTestId("coding-run-note")[2];
    fireEvent.click(within(second).getByRole("button", { name: t("codingAgent.app.rememberedRemove", { note: "Port 3100," }) }));
    expect(screen.getByRole("alertdialog")).toHaveAccessibleName(t("codingAgent.app.rememberedRemoveAsk"));
    expect(writes()).toEqual([]);
    box.notes = `- Newer\n${NOTES}`;
    fireEvent.click(screen.getByTestId("coding-run-note-remove-yes"));
    await waitFor(() => expect(writes().map((one) => one.body?.notes)).toEqual(["- Newer\n# Notes\n- Tests: `bun test`\n\nA loose line"]));
  });

  it("forgets the one that was pressed when two say the same", async () => {
    box.notes = "- Same\n- Other\n- Same";
    draw();
    await screen.findByTestId("coding-run-notes-body");
    fireEvent.click(screen.getAllByTestId("coding-run-note-remove")[2]);
    fireEvent.click(screen.getByTestId("coding-run-note-remove-yes"));
    await waitFor(() => expect(writes().map((one) => one.body?.notes)).toEqual(["- Same\n- Other"]));
  });

  it("leaves the other of two that say the same when the pressed one is gone already", async () => {
    box.notes = "- Keep\n- Keep";
    draw();
    await screen.findByTestId("coding-run-notes-body");
    fireEvent.click(screen.getAllByTestId("coding-run-note-remove")[1]);
    // Another tab took it away meanwhile.
    box.notes = "- Keep";
    fireEvent.click(screen.getByTestId("coding-run-note-remove-yes"));
    await waitFor(() => expect(screen.getAllByTestId("coding-run-note")).toHaveLength(1));
    expect(writes()).toEqual([]);
    expect(box.notes).toBe("- Keep");
  });

  it("takes none of two that say the same when a third came before them, and the pressed one once it is pressed again", async () => {
    box.notes = "- Same\n- Mark\n- Same";
    draw();
    await screen.findByTestId("coding-run-notes-body");
    fireEvent.click(screen.getAllByTestId("coding-run-note-remove")[2]);
    box.notes = "- Same\n- New\n- Same\n- Mark\n- Same";
    fireEvent.click(screen.getByTestId("coding-run-note-remove-yes"));
    await waitFor(() => expect(screen.getAllByTestId("coding-run-note")).toHaveLength(5));
    expect(writes()).toEqual([]);
    fireEvent.click(screen.getAllByTestId("coding-run-note-remove")[4]);
    fireEvent.click(screen.getByTestId("coding-run-note-remove-yes"));
    await waitFor(() => expect(box.notes).toBe("- Same\n- New\n- Same\n- Mark"));
  });

  it("shows code under a bullet with its own indents, without the bullet's", () => {
    expect(wordsOf({ text: "- Run:\n  ```py\n  if ready:\n      run()\n\n  done()\n  ```" })).toBe("Run:\n```py\nif ready:\n    run()\n\ndone()\n```");
    expect(wordsOf({ text: "- One\n  two" })).toBe("One\ntwo");
    expect(wordsOf({ text: "- One" })).toBe("One");
  });

  it("says when there is nothing, when there is no room and when it cannot be read", async () => {
    const view = draw();
    expect(await screen.findByTestId("coding-run-notes-none")).toBeInTheDocument();
    expect(screen.queryByTestId("coding-run-notes-ask")).toBeNull();
    box.refuse = { status: 400, body: { error: "Run notes are at most 4000 characters.", kind: "too_long" } };
    fireEvent.change(screen.getByTestId("coding-run-notes-text"), { target: { value: "More" } });
    fireEvent.click(screen.getByTestId("coding-run-notes-add"));
    expect(await screen.findByTestId("coding-run-notes-error")).toHaveTextContent(t("codingAgent.app.rememberedFull"));
    expect(screen.getByTestId("coding-run-notes-text")).toHaveValue("More");
    view.unmount();
    draw();
    expect(await screen.findByTestId("coding-run-notes-again")).toBeInTheDocument();
    expect(screen.queryByTestId("coding-run-notes-add")).toBeNull();
  });
});

describe("the folders and the files", () => {
  it("lists the folders with a way to the files, and the project's own path where there is one folder only", async () => {
    const onFiles = vi.fn();
    const view = draw([], { onFiles });
    expect(await screen.findByTestId("coding-project-folders-list")).toHaveTextContent(project.folder);
    fireEvent.click(screen.getByTestId("coding-project-context-files"));
    expect(onFiles).toHaveBeenCalled();
    view.unmount();
    project = { ...project, kind: "codeProject" };
    draw();
    expect(screen.getByTestId("coding-project-context-folders")).toHaveTextContent(DIR);
    await screen.findByTestId("coding-run-notes-none");
  });

  it("lists what each task made, a team member's too, newest first and five at a time, and opens the task", async () => {
    const onOpenRun = vi.fn();
    const many = Array.from({ length: 5 }, (_, i) => run(`run-old${i}`, 10 + i, { filesTouched: ["a.txt"] }));
    draw([
      ...many,
      run("run-worker", 90, { directory: `${DIR}/.clawbox/worktrees/t1-1`, filesTouched: ["src/cart.ts"], artifacts: [{ name: "shot.png", bytes: 1, kind: "image" }] }),
      run("run-empty", 95),
      run("run-other", 99, { directory: "/srv/projects/shop2", filesTouched: ["b.txt"] }),
    ], { onOpenRun });
    const rows = () => screen.getAllByTestId(/^coding-project-made-run-/).map((row) => row.getAttribute("data-testid")!.slice("coding-project-made-".length));
    expect(rows()).toEqual(["run-worker", "run-old4", "run-old3", "run-old2", "run-old1"]);
    const first = screen.getByTestId("coding-project-made-run-worker");
    expect(first).toHaveTextContent("cart.ts, shot.png");
    expect(first).toHaveTextContent(t("codingAgent.app.nFiles", { n: 2 }));
    fireEvent.click(first);
    expect(onOpenRun).toHaveBeenCalledWith("run-worker");
    fireEvent.click(screen.getByTestId("coding-project-made-more"));
    expect(rows()).toHaveLength(6);
    await screen.findByTestId("coding-run-notes-none");
  });

  it("says so when no task has made a file, an old record without a list of them among them", async () => {
    draw([run("run-old", 5, { filesTouched: undefined })]);
    expect(screen.getByTestId("coding-project-made-none")).toBeInTheDocument();
    await screen.findByTestId("coding-run-notes-none");
  });
});

describe("what the tasks used", () => {
  const answer = (body: unknown, status = 200) => vi.stubGlobal("fetch", vi.fn(async () => json(body, status)));

  it("is a figure for each project by its name, and task by task one press away", async () => {
    answer({
      projects: [{ project: "shop", directory: DIR, tokens: 1_240_000, runs: 3 }, { project: null, directory: "/srv/elsewhere", tokens: 48_000, runs: 1 }],
      runs: [{ id: "run-a", task: "Add a cart", project: "shop", directory: DIR, startedAt: Date.now(), tokens: 48_000 }],
    });
    const onOpenRun = vi.fn();
    render(<TokenUse projects={[{ ...project, folder: "shop" }]} onOpenRun={onOpenRun} />);
    const rows = within(await screen.findByTestId("coding-agent-tokens-projects")).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual(["My Shop1.2M", "elsewhere48k"]);
    fireEvent.click(screen.getByTestId("coding-agent-tokens-runs"));
    expect(screen.getByTestId("coding-agent-tokens-run-a")).toHaveTextContent("48k");
    fireEvent.click(screen.getByTestId("coding-agent-tokens-run-a"));
    expect(onOpenRun).toHaveBeenCalledWith("run-a");
  });

  it("has a row for a code project and one for a folder project of the same name, each by its own name", async () => {
    answer({
      projects: [{ kind: "codeProject", project: "shop", directory: "/srv/code/shop/api", tokens: 7_000, runs: 1 }, { kind: "folder", project: "shop", directory: `${DIR}/api`, tokens: 3_000, runs: 1 }],
      runs: [],
    });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<TokenUse projects={[{ ...project, folder: "shop" }, { ...project, folder: "shop", kind: "codeProject", name: "Shop App", directory: "/srv/code/shop" }]} onOpenRun={() => {}} />);
    const rows = within(await screen.findByTestId("coding-agent-tokens-projects")).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual(["Shop App7k", "My Shop3k"]);
    expect(quiet).not.toHaveBeenCalled();
    quiet.mockRestore();
  });

  it("lists ten tasks at first, and the rest when asked", async () => {
    const runs = Array.from({ length: 13 }, (_, i) => ({ id: `run-${i}`, task: `Task ${i}`, project: "shop", directory: DIR, startedAt: Date.now() - i, tokens: 1_000 }));
    answer({ projects: [{ project: "shop", directory: DIR, tokens: 13_000, runs: 13 }], runs });
    render(<TokenUse projects={[]} onOpenRun={() => {}} />);
    fireEvent.click(await screen.findByTestId("coding-agent-tokens-runs"));
    expect(screen.getAllByTestId(/^coding-agent-tokens-run-/)).toHaveLength(10);
    fireEvent.click(screen.getByTestId("coding-agent-tokens-runs-more"));
    expect(screen.getAllByTestId(/^coding-agent-tokens-run-/)).toHaveLength(13);
    expect(screen.queryByTestId("coding-agent-tokens-runs-more")).toBeNull();
  });

  it("says when nothing was used, and when the figures could not be read", async () => {
    answer({ projects: [], runs: [] });
    const view = render(<TokenUse projects={[]} onOpenRun={() => {}} />);
    expect(await screen.findByTestId("coding-agent-tokens-none")).toBeInTheDocument();
    view.unmount();
    answer({}, 500);
    render(<TokenUse projects={[]} onOpenRun={() => {}} />);
    expect(await screen.findByTestId("coding-agent-tokens-error")).toHaveTextContent(t("codingAgent.app.tokensUnread"));
  });
});
