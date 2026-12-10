import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { commandRunnable, renderText, type CommandLabels } from "@/lib/chat-markdown";

vi.mock("@/lib/clipboard", () => ({ copyToClipboard: vi.fn(async () => true) }));
import { copyToClipboard } from "@/lib/clipboard";

/**
 * Command cards in an assistant's reply (TASK-3218). A shell block — a fence
 * tagged bash, sh or shell, or lines that start with `sudo ` / `$ ` — is a card
 * with Copy, Open in Terminal (the command put at a new Terminal's prompt,
 * unsent) and Run (only without sudo). Opt-in: a caller that hands in no
 * labels renders exactly what it always did.
 */

const LABELS: CommandLabels = { card: "Command", copy: "Copy", copied: "Copied", openInTerminal: "Open in Terminal", run: "Run" };

function draw(text: string, labels: CommandLabels | undefined = LABELS, streaming = false) {
  return render(<div data-testid="bubble">{renderText(text, "Table", "Details", undefined, streaming, labels)}</div>);
}

const cards = () => screen.queryAllByTestId("chat-command-card");

/** What `clawbox:open-terminal` was asked for, in order. */
let opened: unknown[] = [];
const onOpen = (e: Event) => { opened.push((e as CustomEvent).detail); };
beforeEach(() => {
  opened = [];
  vi.mocked(copyToClipboard).mockClear();
  window.addEventListener("clawbox:open-terminal", onOpen);
});
afterEach(() => window.removeEventListener("clawbox:open-terminal", onOpen));

describe("command cards", () => {
  it.each(["bash", "sh", "shell", "Bash"])("draws a ```%s fence as a card with Copy, Open in Terminal and Run", (lang) => {
    draw(`Install it:\n\n\`\`\`${lang}\nnpm install --global pnpm\n\`\`\`\nThen go on.`);
    expect(cards()).toHaveLength(1);
    const card = cards()[0];
    expect(within(card).getByTestId("chat-command-text").textContent).toBe("npm install --global pnpm");
    expect(within(card).getByTestId("chat-command-copy")).toHaveTextContent("Copy");
    expect(within(card).getByTestId("chat-command-open")).toHaveTextContent("Open in Terminal");
    expect(within(card).getByTestId("chat-command-run")).toHaveTextContent("Run");
    expect(card).toHaveAttribute("aria-label", "Command");
    // The prose around it is kept.
    expect(screen.getByTestId("bubble").textContent).toContain("Install it:");
    expect(screen.getByTestId("bubble").textContent).toContain("Then go on.");
  });

  it("draws an untagged or otherwise tagged fence whose lines start with `sudo ` or `$ ` as a card", () => {
    draw("```\nsudo apt update\nsudo apt install -y htop\n```\n\n```console\n$ df -h\n$ free -m\n```");
    expect(cards()).toHaveLength(2);
    expect(cards().map((card) => within(card).getByTestId("chat-command-text").textContent)).toEqual([
      "sudo apt update\nsudo apt install -y htop",
      "df -h\nfree -m",
    ]);
  });

  it("draws a stand-alone `sudo ` line outside a fence as a card, the prose around it as prose", () => {
    draw("Restart the service:\nsudo systemctl restart nginx\nand check it with\n\nsystemctl status nginx");
    expect(cards().map((card) => within(card).getByTestId("chat-command-text").textContent)).toEqual([
      "sudo systemctl restart nginx",
    ]);
    const text = screen.getByTestId("bubble").textContent ?? "";
    expect(text).toContain("Restart the service:");
    expect(text).toContain("and check it with");
  });

  it("keeps a `$ ` line outside a fence as prose: only inside a fence is it a prompt", () => {
    draw("The plan costs\n$ 20 per month\nand the add-on\n$ 5 more.\n\n```\n$ ls -la\n```");
    expect(cards().map((card) => within(card).getByTestId("chat-command-text").textContent)).toEqual(["ls -la"]);
    const text = screen.getByTestId("bubble").textContent ?? "";
    expect(text).toContain("$ 20 per month");
    expect(text).toContain("$ 5 more.");
  });

  it("takes the `$ ` markers off only a transcript (every line a prompt); otherwise the text stays exactly as written", () => {
    draw("```bash\ncat > prices.txt <<'EOF'\n$ amount due\n$ 20\nEOF\n```");
    expect(within(cards()[0]).getByTestId("chat-command-text").textContent).toBe("cat > prices.txt <<'EOF'\n$ amount due\n$ 20\nEOF");
    fireEvent.click(screen.getByTestId("chat-command-copy"));
    expect(copyToClipboard).toHaveBeenCalledWith("cat > prices.txt <<'EOF'\n$ amount due\n$ 20\nEOF");
  });

  it("reads ~~~ fences like ``` ones: ~~~bash is a card, a ~~~console body of output is not taken apart, and a fence closes only on its own kind", () => {
    draw("~~~bash\nuname -a\n~~~\n\n~~~console\nsudo ls /root\nls: cannot open directory\n~~~\n\n````sh\necho one\n~~~\n```\necho two\n````");
    expect(cards().map((card) => within(card).getByTestId("chat-command-text").textContent)).toEqual([
      "uname -a",
      "echo one\n~~~\n```\necho two",
    ]);
    const pres = [...screen.getByTestId("bubble").querySelectorAll("pre")].filter((pre) => !pre.closest('[data-testid="chat-command-card"]'));
    expect(pres.map((pre) => pre.textContent)).toEqual(["sudo ls /root\nls: cannot open directory"]);
    expect(screen.getByTestId("bubble").textContent).not.toContain("~~~console");
  });

  it("draws only the shell block as a card: another language's block, and a fence of output, stay a plain <pre>", () => {
    draw("```python\nprint('hi')\n```\n\n```bash\nuptime\n```\n\n```\n$ ls\nREADME.md\n```\n\n```js\nconsole.log(1)\n```");
    expect(cards().map((card) => within(card).getByTestId("chat-command-text").textContent)).toEqual(["uptime"]);
    const pres = [...screen.getByTestId("bubble").querySelectorAll("pre")].filter((pre) => !pre.closest('[data-testid="chat-command-card"]'));
    expect(pres.map((pre) => pre.textContent)).toEqual(["print('hi')", "$ ls\nREADME.md", "console.log(1)"]);
  });

  it("draws cards only for a caller that turns them on; without the labels the text renders exactly as before", () => {
    const text = "Do this:\nsudo apt update\n\n```bash\n$ make\n```";
    draw(text);
    expect(cards()).toHaveLength(2);

    const before = render(<div data-testid="plain">{renderText(text, "Table", "Details")}</div>);
    const plain = before.getByTestId("plain");
    expect(plain.querySelector('[data-testid="chat-command-card"]')).toBeNull();
    expect(plain.querySelectorAll("pre")).toHaveLength(1);
    expect(plain.querySelector("pre")!.textContent).toBe("$ make");
    // The sudo line stays in its paragraph, after a line break.
    expect(plain.textContent).toBe("Do this:sudo apt update$ make");
    expect(plain.querySelectorAll("br")).toHaveLength(1);
  });

  it("copies the exact command with the `$ ` prompt markers taken off", async () => {
    draw("```\n$ cd ~/project\n$ git pull --rebase\n```");
    fireEvent.click(screen.getByTestId("chat-command-copy"));
    expect(copyToClipboard).toHaveBeenCalledWith("cd ~/project\ngit pull --rebase");
    await waitFor(() => expect(screen.getByTestId("chat-command-copy")).toHaveTextContent("Copied"));
  });

  it.each([
    ["sudo apt update"],
    ["apt update && sudo apt upgrade -y"],
    ["ls | sudo tee /tmp/listing"],
    ["make; sudo make install"],
    ["echo $(sudo cat /etc/hostname)"],
    ["apt list --upgradable\nsudo apt upgrade"],
    ["s\\udo reboot"],
    ["doas ls"],
    ["pkexec visudo"],
    ["su -c 'rm -rf /srv/old'"],
    ["runuser -u postgres -- psql"],
    ["$(printf '\\x73udo') reboot"],
    ["$(echo hi)"],
    ["S=su; ${S}do reboot"],
    ["echo `whoami`"],
    ["eval \"$CMD\""],
    ["exec bash"],
    ["printf '\\x41'"],
    ["sudoedit /etc/hosts"],
    ["$ ls\nREADME.md\n$ make"],
    // The shell rewrites these into another command before it runs: globs, braces, variables, history.
    ["/usr/bin/sud? reboot"],
    ["/usr/bin/s[u]do reboot"],
    ["/usr/bin/s*do reboot"],
    ["/usr/bin/{sudo,x} reboot"],
    ["/usr/bin/s{u,}do reboot"],
    ["a=s; b=udo; $a$b reboot"],
    ["$X reboot"],
    ["!sud"],
    ["^update^reboot"],
    // A shell or interpreter handed text to run.
    ["echo c3Vkbw== | base64 -d | sh"],
    ["bash -c 'id'"],
    ["sh -c 'id'"],
    ["nohup /bin/bash -c 'id'"],
    ["python3 -c 'import os; os.system(\"id\")'"],
    ["perl -e 'system(\"id\")'"],
    ["ruby -e 'system(\"id\")'"],
    ["node -e 'require(\"child_process\").execSync(\"id\")'"],
    ["echo | awk 'system(\"id\")'"],
    ["echo reboot | xargs echo"],
    ["source ./run-me"],
    [". ./run-me"],
    ["cd /tmp && . ./run-me"],
    ["env -S 'id -u'"],
    ["fc -s"],
    ["if true; then . ./run-me; fi"],
    ["builtin . ./run-me"],
    // The same command after assignments, wrapper options or a keyword.
    ["MODE=test . ./setup"],
    ["command -- . ./setup"],
    ["A=1 B=2 . ./setup"],
    ["MODE=\"a b\" . ./setup"],
    ["MODE='a;b' . ./setup"],
    ["cd /tmp && MODE=test . ./setup"],
    ["if true; then MODE=test . ./setup; fi"],
    ["command -p . ./setup"],
    ["time -p . ./setup"],
    ["env -i MODE=test . ./setup"],
    ["nohup . ./setup"],
    ["timeout 5 . ./setup"],
    ["nice -n 5 . ./setup"],
    ["A=1 command -- . ./setup"],
    ["2>/dev/null . ./setup"],
    ["> out . ./setup"],
    ["MODE=x 2>&1 . ./setup"],
    ["make 2>&1 && . ./setup"],
    ["&>/dev/null . ./setup"],
    ["echo '>'& . ./setup"],
    ["echo \">\"& . ./setup"],
    ["# '\necho 'abc\n>'& . ./setup"],
    ["MODE=\"a\nb\" . ./setup"],
    ["# don't\nMODE=\"a b\" . ./setup\necho 'x'"],
    ["lua5.4 -e 'os.execute(\"id\")'"],
    ["php8.3 -r 'system(\"id\");'"],
    ["ksh93 -c id"],
    ["env --split 'id -u'"],
    ["run0 id"],
  ])("offers no Run for a command that raises privileges or can spell something out: %j", (command) => {
    draw(`\`\`\`bash\n${command}\n\`\`\``);
    expect(cards()).toHaveLength(1);
    expect(screen.queryByTestId("chat-command-run")).toBeNull();
    expect(screen.getByTestId("chat-command-copy")).toBeInTheDocument();
    expect(screen.getByTestId("chat-command-open")).toBeInTheDocument();
  });

  it("asks the desktop for a Terminal with the exact command put at the prompt, not run, on Open in Terminal", () => {
    draw("```bash\nsudo apt update\nsudo apt install -y htop\n```");
    fireEvent.click(screen.getByTestId("chat-command-open"));
    expect(opened).toEqual([{ paste: "sudo apt update\nsudo apt install -y htop" }]);
  });

  it("closes a fence only on a line of fence characters alone: ```bash inside an open fence is its text", () => {
    draw("```sh\necho a\n```bash\necho b\n```\nAfter.");
    expect(cards().map((card) => within(card).getByTestId("chat-command-text").textContent)).toEqual(["echo a\n```bash\necho b"]);
    expect(screen.getByTestId("bubble").textContent).toContain("After.");
  });

  it("asks for a Terminal that runs the command ONCE on Run (`run`, not the app launch `command`)", () => {
    draw("```sh\n$ uptime\n```");
    fireEvent.click(screen.getByTestId("chat-command-run"));
    expect(opened).toEqual([{ run: "uptime" }]);
  });

  it.each([
    "ls -la /tmp", "git status && git log --oneline -3", "echo 'summary: done'",
    "ls -la", "df -h", "git status", "npm run build", "openclaw status", "git add .", "cd ~/project && ls ./src", "env | grep PATH",
    // A `.` that is an argument, also after assignments or a wrapper.
    "git add . && git commit -m wip", "MODE=test git add .", "MODE=\"a b\" git add .", "env -i MODE=test git add .", "command -p git add .",
    "timeout 5 git add .", "git add . 2>/dev/null", "git add . 2>&1", "make 2>&1 | tee log", "ls -la > out.txt", "nice -n 5 make -C . all", "git add env . && git commit -m wip", "cp -r timeout . && ls",
  ])("still offers Run for a plain command: %j", (command) => {
    draw(`\`\`\`bash\n${command}\n\`\`\``);
    expect(screen.getByTestId("chat-command-run")).toBeInTheDocument();
  });

  it("checks a long line of separators in linear time (no rescan per `|-`)", () => {
    const lines = ["|-", "|>", "|2>"].map((piece) => `printf '%s' '${piece.repeat(16_000)}'`)
      .concat(["\t\t<", "\t-\t<", "\t5\t<", "\tA=b\t<"].map((piece) => `<${piece.repeat(28)}`), "command ".repeat(500), "1>&2 ".repeat(819));
    for (const line of lines) {
      const started = performance.now();
      commandRunnable(line);
      expect(performance.now() - started).toBeLessThan(250);
    }
  });

  it("checks a `1>&2 ` chain in time that grows linearly with its length (4x longer: well under 16x slower)", () => {
    // Fastest of 15 runs, so a busy runner's pause does not count.
    const fastest = (line: string) => Math.min(...Array.from({ length: 15 }, () => {
      const started = performance.now();
      commandRunnable(line);
      return performance.now() - started;
    }));
    const short = fastest("1>&2 ".repeat(200));
    const long = fastest("1>&2 ".repeat(800));
    expect(long / Math.max(short, 0.1)).toBeLessThan(10);
  });

  it("offers no Run for a command over 4 KB, still Copy and Open in Terminal", () => {
    draw(`\`\`\`bash\necho ${"a".repeat(4100)}\n\`\`\``);
    expect(screen.queryByTestId("chat-command-run")).toBeNull();
    expect(screen.getByTestId("chat-command-copy")).toBeInTheDocument();
    expect(screen.getByTestId("chat-command-open")).toBeInTheDocument();
  });

  it("draws a reply still streaming as a card with no buttons", () => {
    draw("```bash\nsudo apt upd", LABELS, true);
    expect(cards()).toHaveLength(1);
    expect(within(cards()[0]).getByTestId("chat-command-text").textContent).toBe("sudo apt upd");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("offers Copy alone when the caller hands in no Terminal labels (a page with no desktop)", () => {
    draw("```bash\nuptime\n```", { card: "Command", copy: "Copy", copied: "Copied" });
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("data-testid"))).toEqual(["chat-command-copy"]);
  });
});
