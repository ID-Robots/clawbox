/**
 * Whether a refused action only LOOKED, judged by its text alone: the runner
 * (coding-agent.ts) counts a run's refusals by it, and a coding team
 * (coding-team.ts) reads each one kept. Apart from coding-team-board.ts, which
 * imports the runner, so that the runner can import it.
 */

/** Tools that only look. */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["Read", "Glob", "Grep", "LS", "WebFetch", "WebSearch"]);
/** Shell commands that only look, as the first word of a command (`git` below, by its subcommand). */
const READ_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  "ls", "cat", "head", "tail", "grep", "rg", "find", "ps", "pgrep", "wc", "stat", "file", "which", "echo", "pwd", "test", "[", "cd",
  "diff", "cmp", "realpath", "readlink", "basename", "dirname", "du", "true", "false",
]);
/**
 * Git subcommands that only look. The first four may still write by
 * `--output`, which `readOnlyDenial` looks for; the rest have no option that
 * writes a file or runs a program (TASK-3930). Left out for having one:
 * `rev-list`, `blame` and `shortlog` (`--output`), `cat-file` (`--textconv`,
 * `--filters`), `describe` (`--dirty` rewrites the index), `for-each-ref`
 * (`%(signature)` runs gpg), `ls-remote` (`--upload-pack`), `grep` (`-O`).
 */
const READ_ONLY_GIT: ReadonlySet<string> = new Set([
  "status", "log", "diff", "show",
  "merge-base", "rev-parse", "ls-files", "ls-tree", "name-rev", "show-ref", "count-objects", "check-ignore", "check-attr",
]);
/** `find` actions that run or write something. */
const FIND_WRITES = /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/;
/** A bare `NAME=value` word: a shell variable, set for the parts after it. */
const SHELL_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Variables that steer which program the parts after them run, or how: never set by a command that only looks. */
const STEERING_VARIABLE = /^(?:PATH|IFS|CDPATH|HOME|ENV|BASH_ENV|SHELLOPTS|BASHOPTS|GLOBIGNORE|PS4|PROMPT_COMMAND|LD_\w*|DYLD_\w*|GIT_\w*|\w*PAGER|LESS\w*|RIPGREP_\w*|GREP_\w*)$/i;
/** The runner cuts a refused action's display text at this length (MAX_DENIAL_CHARS, coding-agent.ts): a text that long may hide the rest. */
export const DENIAL_TEXT_CUT = 160;
/** The runner bounds a refused action's whole text (`CodingDenial.fullText`, MAX_DENIAL_FULL_CHARS in coding-agent.ts) at this length. */
export const DENIAL_FULL_TEXT_CUT = 2000;

/**
 * True when a refused action's text may not be all of it: a display text at
 * exactly the runner's cut, or a whole text at its bound. Between the two, a
 * text can only be a record's `fullText`, and that is the whole action.
 */
export function mayBeCut(action: string): boolean {
  return action.length === DENIAL_TEXT_CUT || action.length >= DENIAL_FULL_TEXT_CUT;
}

/** Stands, in a word of `shellParts`, for a `$` the shell expands (`$A`, `${A}`, outside single quotes): what it holds is not seen here. */
const EXPANSION = "\u0000";
/** The same outside any quotes, and an unquoted `{` (`-{delete,print}`): the shell may split it into several words. */
const SPLIT = "\u0001";
/** A word of `shellParts` that holds something only the shell sees. */
const unseen = (w: string) => w.includes(EXPANSION) || w.includes(SPLIT);

/**
 * A shell command as the shell splits it: its parts (between `|`, `||`, `&`,
 * `&&`, `;` and newlines), each a list of words with their quotes and
 * backslashes taken off — `cd "src/app/[locale]"` and `cd src/app/\[locale\]`
 * are `cd` and `src/app/[locale]`, and the `|` of `grep -E "a|b"` is part of
 * the pattern, not a pipe. A `<` outside quotes ends a word and the word after
 * it is dropped, so `find . -delete</dev/null` is `find . -delete` (null when
 * that file is a `/dev/tcp` or `/dev/udp` socket or holds an expansion); an expanded `$` is
 * EXPANSION inside double quotes and SPLIT outside them, as is an unquoted `{`. Null when this cannot vouch for it: a redirection into a file
 * (`>` outside quotes), a quote that never closes, and what it does not model
 * — a comment, a `$'…'` or `$"…"` quote, a line continuation.
 * Substitutions are the caller's to refuse, quoted or not.
 */
function shellParts(command: string): string[][] | null {
  const parts: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  // The word after a `<` is the file read, not an argument: `<ls rm x` is `rm x`.
  let input = false;
  // A file read that is a socket (`/dev/'tcp'/…`) or not seen here (`<"$D"`).
  let unsafeInput = false;
  const endWord = () => {
    if (inWord && input && (unseen(word) || /^\/dev\/(?:tcp|udp)\//.test(word))) unsafeInput = true;
    if (inWord && !input) words.push(word);
    if (inWord) input = false;
    word = "";
    inWord = false;
  };
  const endPart = () => {
    endWord();
    input = false;
    if (words.length) parts.push(words);
    words = [];
  };
  if (command.includes("\\\n") || command.includes(EXPANSION) || command.includes(SPLIT)) return null;
  const expands = (at: number) => command[at] === "$" && /[\w{@*#?!$-]/.test(command[at + 1] ?? "");
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0) return null;
      word += command.slice(i + 1, close);
      inWord = true;
      i = close;
    } else if (c === '"') {
      inWord = true;
      for (i++; ; i++) {
        if (i >= command.length) return null;
        const d = command[i];
        if (d === '"') break;
        if (d === "\\" && i + 1 < command.length && '"\\$`'.includes(command[i + 1])) word += command[++i];
        // `"$@"` and `"${A[@]}"` are several words, quoted or not.
        else word += expands(i) ? (/^\$(?:@|\{(?:@|[^}]*\[@\]))/.test(command.slice(i)) ? SPLIT : EXPANSION) : d;
      }
    } else if (c === "\\") {
      if (i + 1 < command.length) word += command[++i];
      inWord = true;
    } else if (c === ">" || (c === "#" && !inWord) || (c === "$" && (command[i + 1] === "'" || command[i + 1] === '"'))) {
      return null;
    } else if (c === "|" || c === "&" || c === ";" || c === "\n") {
      endPart();
    } else if (/\s/.test(c)) {
      endWord();
    } else if (c === "<") {
      endWord();
      input = true;
    } else {
      word += expands(i) || c === "{" ? SPLIT : c;
      inWord = true;
    }
  }
  endPart();
  return unsafeInput ? null : parts;
}

/**
 * True when a refused action, as the runner describes it (`Read: <path>`,
 * `Bash: <command>` — `CodingDenial.fullText` where the record keeps it, else
 * its `text`), only LOOKED: a read-only tool, or a shell command whose every
 * part is a read-only command, or a bare variable assignment, with no
 * redirection into a file and no substitution — however long it is. Anything
 * else — a write, an edit, a command the runner cut, so this cannot read it to
 * the end — is false: the team judges it the way it always did.
 */
export function readOnlyDenial(action: string): boolean {
  const colon = action.indexOf(": ");
  if (colon <= 0) return false;
  const tool = action.slice(0, colon);
  if (READ_ONLY_TOOLS.has(tool)) return true;
  if (tool !== "Bash" || mayBeCut(action)) return false;
  // Output thrown away, or folded into the other stream, writes nothing.
  const command = action.slice(colon + 2).replace(/(?<!(?<!\\)<)(?:(?:&>>?|\d?>>?)\s*\/dev\/null|\d?>&\d)(?=[\s;|&]|$)/g, " ");
  // A substitution runs a command not seen here — inside quotes too: a quoted
  // one may be stored and expanded later.
  if (/`|\$\(|<\(/.test(command)) return false;
  // Bash opens a socket for `/dev/tcp/…` and `/dev/udp/…`: reading one is not only looking.
  if (/\/dev\/(?:tcp|udp)\//.test(command)) return false;
  const parts = shellParts(command);
  return parts !== null && parts.length > 0 && parts.every((words) => {
    // `M="$CLAWBOX_RUN_ARTIFACTS_DIR/x"` alone names a place for the parts after
    // it and runs nothing. In front of a command (`FOO=1 ls`) it is that
    // command's environment, and below that is not a read-only command.
    if (words.every((w) => SHELL_ASSIGNMENT.test(w))) return words.every((w) => !STEERING_VARIABLE.test(w.slice(0, w.indexOf("="))));
    const word = words[0];
    let rest = words.slice(1);
    if (word === "git") {
      // `git -C <dir> log` is `git log` somewhere else.
      // An unquoted `$D` there may split into `. log --output=x --`.
      while (rest[0] === "-C" && rest.length > 2) {
        if (rest[1].includes(SPLIT)) return false;
        rest = rest.slice(2);
      }
      // `git log $ARGS` may hold `--output=…`.
      return READ_ONLY_GIT.has(rest[0]) && !rest.some((w) => w.startsWith("--output") || unseen(w));
    }
    if (!READ_ONLY_COMMANDS.has(word)) return false;
    // `find . $ARGS`, `rg $ARGS` or `file $ARGS` may hold `-delete`, `--pre=…` or `-C`.
    if ((word === "find" || word === "rg" || word === "file") && rest.some(unseen)) return false;
    // `rg --pre <cmd>` runs <cmd> on every file it searches, `--hostname-bin <cmd>` once.
    if (word === "rg") return !rest.some((w) => /^--(?:pre|hostname-bin)/.test(w));
    // `file -C` (`-bC`, `--compile`) writes a compiled magic file.
    if (word === "file") return !rest.some((w) => /^(?:--co|-[^-]*C)/.test(w));
    return word !== "find" || !rest.some((w) => FIND_WRITES.test(w));
  });
}
