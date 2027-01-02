// Which shell commands are risky enough to ask the owner about, as pure functions.
//
// IT HELPS AGAINST ACCIDENTS; IT IS NOT A WALL. It reads the command as text:
// a script on disk, a variable, an encoded payload or a few lines of Python can
// do everything below without matching any of it.
//
// A COMMAND IS READ, NOT SEARCHED. `echo "rm -rf /"` and `grep 'rm -rf'` only
// name one, so the text is split the way a shell splits it — quotes, line
// continuations, chains, pipes, `$(…)`, heredocs — and each command is judged
// by its own name, behind sudo, env, `bash -c` and the like. What cannot be
// read throws, and the caller treats that as risky.

import { posix } from "node:path";

/** More text, more scripts inside scripts or a longer pipe than this is not read but asked about. */
const MAX_TEXT = 2_000_000;
const MAX_DEPTH = 12;
const MAX_PIPED = 1_000;

// ── Reading a script ────────────────────────────────────────────────────────
//
// A command is `{ words, redirs, input, upstream }`: its words, its
// redirections `{ op, word }`, the heredoc it is given, and the commands whose
// output reaches it through a pipe. A word is `{ text, subs, process }`: what
// the shell would make of it, the commands of the substitutions in it, and
// whether one of those is a `<(…)`.

class Script {
  constructor(text) {
    this.text = text;
    this.at = 0;
    /** The script without its quoted parts, for the fork bomb, which is a shape and not a command. */
    this.bare = "";
    this.heredocs = [];
  }

  starts(token) {
    return this.text.startsWith(token, this.at);
  }

  /** Everything up to and over the next `end`; the text it passed. */
  over(end) {
    const stop = this.text.indexOf(end, this.at);
    if (stop < 0) throw new Error(`no closing ${end}`);
    const passed = this.text.slice(this.at, stop);
    this.at = stop + end.length;
    return passed;
  }

  /** Over the arithmetic that opens with the `((` at `from`; false for a subshell inside another bracket. */
  arithmetic(from) {
    let depth = 0;
    for (let i = from; i < this.text.length; i += 1) {
      if (this.text[i] === "(") depth += 1;
      if (this.text[i] === ")") depth -= 1;
      if (depth > 0) continue;
      if (this.text[i - 1] !== ")") return false;
      this.at = i + 1;
      return true;
    }
    return false;
  }

  /** One `$(…)`, `` `…` `` or `${…}` into `word`; false when none starts here. */
  expansion(word) {
    const start = this.at;
    if (this.starts("$((") && this.arithmetic(start + 1)) {
      // Numbers only.
    } else if (this.starts("$(")) {
      this.at += 2;
      word.subs.push(...this.list(")"));
    } else if (this.starts("${")) {
      this.at += 2;
      while (this.at < this.text.length && !this.starts("}")) {
        if (this.starts("\\")) this.at += 2;
        else if (!this.expansion({ text: "", subs: word.subs })) this.at += 1;
      }
      this.at += 1;
    } else if (this.starts("`")) {
      this.at += 1;
      let inner = "";
      while (!this.starts("`")) {
        if (this.at >= this.text.length) throw new Error("no closing `");
        if (this.starts("\\")) this.at += 1;
        inner += this.text[this.at++] ?? "";
      }
      this.at += 1;
      word.subs.push(...new Script(inner).list());
    } else return false;
    word.text += this.text.slice(start, this.at);
    return true;
  }

  /** The text up to `end` as double quotes read it; to the end of the script for none. */
  quoted(word, end) {
    while (this.at < this.text.length) {
      if (end && this.starts(end)) {
        this.at += 1;
        return;
      }
      if (this.starts("\\") && /[$`"\\\n]/.test(this.text[this.at + 1] ?? "")) {
        if (this.text[this.at + 1] !== "\n") word.text += this.text[this.at + 1];
        this.at += 2;
      } else if (!this.expansion(word)) word.text += this.text[this.at++];
    }
    if (end) throw new Error(`no closing ${end}`);
  }

  /** One word; null where none starts. `plain` when nothing in it was quoted. */
  word() {
    const word = { text: "", subs: [], process: false, plain: true };
    const start = this.at;
    for (; this.at < this.text.length; ) {
      const c = this.text[this.at];
      if ((c === "<" || c === ">") && this.text[this.at + 1] === "(" && this.at === start) {
        this.at += 2;
        word.process = c === "<";
        word.subs.push(...this.list(")"));
        word.text = this.text.slice(start, this.at);
        if (c === ">") word.into = true;
      } else if (/[\s;&|()<>]/.test(c)) break;
      else if (c === "\\") {
        word.plain = false;
        if (this.text[this.at + 1] !== "\n") word.text += this.text[this.at + 1] ?? "";
        this.at += 2;
      } else if (c === "'" || this.starts("$'")) {
        word.plain = false;
        this.at += c === "$" ? 2 : 1;
        if (c === "$") while (this.at < this.text.length && !this.starts("'")) {
          if (this.starts("\\")) this.at += 1;
          word.text += this.text[this.at++] ?? "";
        }
        word.text += this.over("'");
      } else if (c === '"' || this.starts('$"')) {
        word.plain = false;
        this.at += c === "$" ? 2 : 1;
        this.quoted(word, '"');
      } else if (!this.expansion(word)) {
        word.text += c;
        this.bare += c;
        this.at += 1;
      }
    }
    return this.at === start ? null : word;
  }

  /** The bodies of the heredocs the line just ended asked for. */
  readHeredocs() {
    for (const { cmd, tabs, end } of this.heredocs.splice(0)) {
      const lines = [];
      for (let ended = false; !ended && this.at < this.text.length; ) {
        const stop = this.text.indexOf("\n", this.at);
        const line = this.text.slice(this.at, stop < 0 ? undefined : stop);
        this.at = stop < 0 ? this.text.length : stop + 1;
        ended = (tabs ? line.replace(/^\t+/, "") : line) === end.text;
        if (!ended) lines.push(line);
      }
      cmd.input = lines.join("\n");
      // Substitutions in it run unless its end word is quoted.
      if (end.plain) new Script(cmd.input).quoted(cmd.body, null);
    }
  }

  /** Every command up to `closer`, or to the end of the script, those inside them included. */
  list(closer = "") {
    const all = [];
    const grouped = [];
    let cmd;
    let piped = []; // what the stages before this one write
    let stage = []; // the commands of this stage of the pipeline
    let cases = 0;
    const open = () => {
      cmd = { words: [], redirs: [], input: null, body: { text: "", subs: [] }, upstream: piped };
      all.push(cmd);
      stage.push(cmd);
    };
    const end = (pipe) => {
      piped = pipe ? [...piped, ...stage] : [];
      if (piped.length > MAX_PIPED) throw new Error("too long a pipe");
      stage = [];
      open();
    };
    /** The commands of a `(…)` or `{…}`: each may read what this stage is given. */
    const group = (until) => {
      for (const inner of this.list(until)) {
        inner.upstream = [...inner.upstream, ...piped];
        grouped.push(inner);
        stage.push(inner);
      }
      open();
    };
    open();
    while (this.at < this.text.length) {
      const c = this.text[this.at];
      if (this.starts("\\\n")) this.at += 2;
      else if (c === "\n") {
        this.at += 1;
        this.readHeredocs();
        // A line that ends in a pipe goes on in the next one.
        if (piped.length === 0 || stage.length > 1 || cmd.words.length > 0 || cmd.redirs.length > 0) end(false);
      } else if (/\s/.test(c)) {
        this.at += 1;
        this.bare += " ";
      } else if (c === "#") {
        const stop = this.text.indexOf("\n", this.at);
        this.at = stop < 0 ? this.text.length : stop;
      } else if (c === ")") {
        this.at += 1;
        this.bare += c;
        if (closer === ")" && cases === 0) return settled(all, grouped);
        end(false); // the end of a pattern in `case`
      } else if (this.starts("((") && cmd.words.length === 0 && this.arithmetic(this.at)) {
        // Numbers only.
      } else if (c === "(") {
        this.at += 1;
        this.bare += c;
        group(")");
        this.bare += " ";
      } else if (/[;&|]/.test(c) && !this.starts("&>")) {
        const op = /^(?:\|\||\|&|\||&&|&|;+&?)/.exec(this.text.slice(this.at, this.at + 4))[0];
        this.at += op.length;
        this.bare += op;
        end(op === "|" || op === "|&");
      } else if (!this.redirection(cmd)) {
        const word = this.word();
        if (!word) throw new Error("not a word");
        const first = cmd.words.length === 0 || cmd.words[0].text === "function";
        if (word.plain && first && word.text === "{") {
          this.bare += " ";
          group("}");
        } else if (word.plain && first && word.text === "}") {
          if (closer === "}") return settled(all, grouped);
        } else {
          if (word.plain && first && word.text === "case") cases += 1;
          if (word.plain && first && word.text === "esac") cases -= 1;
          cmd.words.push(word);
          if (word.into) for (const reader of word.subs) reader.upstream = [...reader.upstream, ...cmd.upstream, cmd];
        }
      }
    }
    this.readHeredocs();
    return settled(all, grouped);
  }

  /** One redirection onto `cmd`; false when none starts here. */
  redirection(cmd) {
    const found = /^(?:\d*(?:<<<|<<-?|<>|<&|>>|>&|>\||<(?!\()|>(?!\())|&>>?)/.exec(this.text.slice(this.at, this.at + 12));
    if (!found) return false;
    this.at += found[0].length;
    while (/[ \t]/.test(this.text[this.at] ?? "") || this.starts("\\\n")) this.at += this.starts("\\") ? 2 : 1;
    const op = found[0].replace(/^\d+/, "");
    const word = this.word() ?? { text: "", subs: [], process: false, plain: true };
    if (op === "<<" || op === "<<-") this.heredocs.push({ cmd, tabs: op === "<<-", end: word });
    else {
      cmd.redirs.push({ op, word });
      if (word.into) for (const reader of word.subs) reader.upstream = [...reader.upstream, ...cmd.upstream, cmd];
    }
    return true;
  }
}

/** The commands of a list, the ones their words and heredocs run, and those of its groups, which have theirs already. */
function settled(all, grouped) {
  return grouped.concat(all.flatMap((cmd) => [
    cmd,
    ...[...cmd.words, ...cmd.redirs.map((r) => r.word), cmd.body].flatMap((word) => word.subs),
  ]));
}

// ── What a command really runs ──────────────────────────────────────────────

const baseName = (word) => word?.text.split("/").pop() ?? "";

const KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "coproc"]);

/** Programs that run the command after them: the options that take a word of their own, and how many words come before it. */
const WRAPPERS = {
  sudo: { takes: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "-r", "-t", "--user", "--group", "--host", "--prompt", "--chdir"] },
  doas: { takes: ["-u", "-C"] },
  pkexec: { takes: ["--user"] },
  env: { takes: ["-u", "-C", "--unset", "--chdir"] },
  nohup: {},
  setsid: {},
  time: { takes: ["-f", "-o"] },
  nice: { takes: ["-n"] },
  ionice: { takes: ["-c", "-n"] },
  stdbuf: { takes: ["-i", "-o", "-e"] },
  timeout: { takes: ["-k", "-s"], skip: 1 },
  exec: { takes: ["-a"] },
  builtin: {},
  command: {},
  busybox: {},
  chroot: { skip: 1 },
  flock: { takes: ["-w", "-E"], skip: 1 },
  "systemd-run": { takes: ["-u", "-p", "-M", "-E"] },
  xargs: { takes: ["-I", "-n", "-P", "-L", "-d", "-a", "-s", "-E"] },
};

/** `words` without the options a program takes, those in `takes` with their value. */
function afterOptions(words, takes = []) {
  let i = 0;
  while (words[i]?.text.startsWith("-")) {
    if (words[i].text === "--") return words.slice(i + 1);
    i += takes.includes(words[i].text) ? 2 : 1;
  }
  return words.slice(i);
}

/** The words of the command that really runs, and whether `xargs` gives it more. */
function unwrap(all) {
  let words = all;
  let fed = false;
  for (;;) {
    while (words.length > 0 && (KEYWORDS.has(words[0].text) || /^[A-Za-z_]\w*\+?=/.test(words[0].text))) words = words.slice(1);
    let name = baseName(words[0]);
    if (/^(?:docker|podman|docker-compose)$/.test(name)) {
      const exec = words.findIndex((word, i) => i > 0 && word.text === "exec");
      if (exec < 0) return { words, fed };
      words = afterOptions(words.slice(exec + 1), ["-u", "-w", "-e", "--user", "--workdir", "--env", "--env-file"]).slice(1);
      continue;
    }
    const wrapper = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : null;
    // `command -v rm` only says where rm is.
    if (!wrapper || (name === "command" && /^-[vV]/.test(words[1]?.text ?? ""))) return { words, fed };
    fed ||= name === "xargs";
    words = afterOptions(words.slice(1), wrapper.takes).slice(wrapper.skip ?? 0);
  }
}

// ── The table ───────────────────────────────────────────────────────────────

const SHELL = /^(?:ba|da|z|k|a|fi|c|tc)?sh$/;
const INTERPRETER = /^(?:python[\d.]*|node|perl|ruby|php|bun)$/;
/** An interpreter's option whose script is its next word, or that names a module: its input is data. */
const INLINE_CODE = /^(?:-[a-zA-Z]*[cmerpEn]|--eval|--print)$/;
const FETCH = /^(?:curl|wget|nc|ncat|netcat)$/;
const BLOCK_DEVICE = /^\/dev\/(?:sd|hd|vd|xvd|nvme|mmcblk|loop|md|dm-|sr|mapper\/|disk\/)/;
const SYSTEM_CONFIG = /^\/(?:etc|boot|(?:usr\/)?lib\/systemd)(?:\/|$)/;
const SYSTEM_PATH = /^\/(?:[^/]*$|(?:etc|usr|s?bin|lib\w*|boot|dev|sys|proc|root|var\/lib)\/)/;
const FORK_BOMB = /([^\s(){};|&]{1,40})\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&\s*\}/;
const WRITES = /^(?:>>?|>\||>&|&>>?|<>)$/;

const isOption = (text) => text.startsWith("-") && text !== "-";
/** The words before `--`: after it, one that starts with a dash is a name. */
const beforeEnd = (args) => (args.includes("--") ? args.slice(0, args.indexOf("--")) : args);
const hasFlag = (args, letters, long) => beforeEnd(args).some((a) => new RegExp(`^-[a-zA-Z]*[${letters}]`).test(a) || (long !== undefined && a.startsWith(long)));
const fetches = (cmd) => FETCH.test(baseName(unwrap(cmd.words).words[0]));
const fetched = (word) => word !== undefined && word.subs.some(fetches);

/** The value of an option that names a folder to write into: `-t DIR`, `--target-directory=DIR`. */
const targetOf = (args) => {
  const at = args.findIndex((a) => a === "-t" || a === "--target-directory");
  return at >= 0 ? args[at + 1] : args.find((a) => a.startsWith("--target-directory="))?.slice("--target-directory=".length);
};

/** Each class by name: does this command belong to it? */
const TABLE = {
  delete: ({ name, args, operands, path, fed, words }) =>
    (name === "rm" && (fed || hasFlag(args, "rR", "--r")))
    || (/^(?:rm|unlink|shred)$/.test(name) && operands.some((p) => SYSTEM_PATH.test(path(p))))
    || (name === "find" && (args.includes("-delete") || foundBy(words).some((cmd) => /^(?:rm|unlink|shred)$/.test(baseName(unwrap(cmd).words[0]))))),
  disk: ({ name, args, operands, path, written }) =>
    /^(?:mkfs(?:\..+)?|mke2fs|mkswap|wipefs|blkdiscard)$/.test(name)
    || written.some((p) => BLOCK_DEVICE.test(path(p)))
    || (/^(?:tee|shred)$/.test(name) && operands.some((p) => BLOCK_DEVICE.test(path(p))))
    || (name === "cp" && BLOCK_DEVICE.test(path(operands.at(-1) ?? "")))
    || (name === "dd" && args.some((a) => a.startsWith("of=") && BLOCK_DEVICE.test(path(a.slice(3))))),
  permissions: ({ name, args, operands }) =>
    hasFlag(args, "R", "--rec")
    && ((name === "chmod" && /^(?:0?[0-7]?[0-7]{2}[2367]$|(?:.*,)?[ug]*[oa][ugoa]*[+=][rxXst]*w)/.test(operands[0] ?? ""))
      || (name === "chown" && /^(?:root|0)(?::|$)/.test(operands[0] ?? ""))),
  config: ({ name, args, operands, path, written }) => {
    const system = (p) => SYSTEM_CONFIG.test(path(p));
    return written.some(system)
      || (/^(?:tee|truncate|mv)$/.test(name) && operands.some(system))
      || (/^(?:cp|install|ln|rsync)$/.test(name) && operands.length > 0 && system(targetOf(args) ?? operands.at(-1)))
      || (/^(?:sed|perl|ruby)$/.test(name) && hasFlag(args, "i", "--in-place") && operands.some(system))
      || (name === "dd" && args.some((a) => a.startsWith("of=") && system(a.slice(3))));
  },
  service: ({ name, operands }) =>
    (name === "systemctl" && operands.some((a) => /^(?:stop|disable|restart|try-restart|reload-or-restart|mask|kill|isolate|poweroff|reboot|halt|kexec)$/.test(a)))
    || (name === "service" && /^(?:stop|restart|force-reload)$/.test(operands[1] ?? ""))
    || /^(?:shutdown|reboot|poweroff|halt)$/.test(name)
    || (/^(?:tel)?init$/.test(name) && /^[06]$/.test(operands[0] ?? "")),
  // `kill -1 1234` sends signal 1 to 1234; `kill -9 -1` is everybody.
  kill: ({ name, args }) =>
    name === "killall5"
    || (name === "kill" && args.slice(args[0] === "-s" || args[0] === "-n" ? 2 : isOption(args[0] ?? "") ? 1 : 0).includes("-1")),
  sql: ({ name, args, input }) => {
    if (name === "dropdb") return true;
    if (!/^(?:psql|mysql|mariadb|sqlite3?|sqlcmd|duckdb|clickhouse-client|cockroach)$/.test(name)) return false;
    const sql = [...args, ...input].join("\n;");
    return /\bdrop\s+(?:table|database|schema)\b/i.test(sql) || /\btruncate\s+[\w"`[]/i.test(sql)
      || sql.split(";").some((statement) => /\bdelete\s+from\b/i.test(statement) && !/\bwhere\b/i.test(statement));
  },
  git: ({ name, words }) => {
    if (name !== "git") return false;
    const [command, ...rest] = afterOptions(words.slice(1), ["-C", "-c", "--git-dir", "--work-tree", "--namespace"]).map((word) => word.text);
    return (command === "reset" && rest.includes("--hard"))
      || (command === "clean" && hasFlag(rest, "f", "--force") && !hasFlag(rest, "n", "--dry-run"))
      || (command === "push" && rest.some((a) => a.startsWith("--force") || /^-[a-np-zA-Z]*f/.test(a) || /^\+./.test(a)));
  },
  shell: ({ name, args, redirs }) =>
    redirs.some((r) => /^\/dev\/(?:tcp|udp)\//.test(r.word.text))
    || (/^(?:nc|ncat|netcat)$/.test(name) && args.some((a) => /^-[a-zA-Z]*[ec]$/.test(a) || /^--(?:sh-)?exec/.test(a)))
    || (name === "socat" && args.some((a) => /(?:^|,)(?:exec|system):/i.test(a))),
};

/** The commands a `find` runs on what it finds. */
function foundBy(words) {
  const found = [];
  words.forEach((word, i) => {
    if (!/^-(?:exec|ok)(?:dir)?$/.test(word.text)) return;
    const rest = words.slice(i + 1);
    const stop = rest.findIndex((w) => w.text === ";" || w.text === "+");
    found.push(stop < 0 ? rest : rest.slice(0, stop));
  });
  return found;
}

/**
 * Why `command`, run in `cwd`, is risky: a name of TABLE, or `remote` for
 * downloaded content given to a shell or an interpreter; null for an ordinary
 * one. Throws for a command it cannot read.
 */
export function riskOf(command, cwd) {
  let left = MAX_TEXT;

  function script(text, depth) {
    left -= text.length;
    if (left < 0 || depth > MAX_DEPTH) throw new Error("too much to read");
    const parsed = new Script(text);
    const commands = parsed.list();
    if (FORK_BOMB.test(parsed.bare)) return "kill";
    for (const cmd of commands) {
      const why = judge(cmd, depth);
      if (why) return why;
    }
    return null;
  }

  function judge(cmd, depth) {
    const { words, fed } = unwrap(cmd.words);
    const name = baseName(words[0]);
    const rest = words.slice(1);
    const args = rest.map((word) => word.text);
    const options = beforeEnd(args);
    const operands = [...options.filter((a) => !isOption(a)), ...args.slice(options.length + 1)];
    const path = (p) => posix.normalize(cwd && !/^[/~$]/.test(p) ? `${cwd}/${p}` : p);
    // `2>&1` names a stream, not a file.
    const written = cmd.redirs.filter((r) => WRITES.test(r.op) && !(r.op === ">&" && /^[\d-]+$/.test(r.word.text))).map((r) => r.word.text);

    // What it is given to read: its heredoc or `<<<`, else what an echo, a
    // printf or a `cat <<EOF` pipes into it.
    const input = cmd.redirs.filter((r) => r.op === "<<<").map((r) => r.word.text);
    if (cmd.input !== null) input.push(cmd.input);
    for (const from of input.length > 0 ? [] : cmd.upstream) {
      const writer = unwrap(from.words).words;
      if (/^(?:echo|printf)$/.test(baseName(writer[0]))) input.push(writer.slice(1).map((word) => word.text).filter((a) => !isOption(a)).join(" "));
      if (baseName(writer[0]) === "cat" && from.input !== null) input.push(from.input);
    }

    for (const [why, matches] of Object.entries(TABLE)) {
      if (matches({ name, words, args, operands, path, written, redirs: cmd.redirs, input, fed })) return why;
    }

    // Downloaded content where a command belongs: `$(curl …)`, and with it
    // `sh -c "$(curl …)"` and `eval "$(curl …)"`, whose scripts are read below.
    if (fetched(words[0])) return "remote";
    const download = cmd.upstream.some(fetches) || cmd.redirs.some((r) => r.word.process && fetched(r.word));
    const scripts = [];
    if (SHELL.test(name)) {
      let i = 0;
      let inline = false;
      for (; /^[-+]./.test(args[i] ?? ""); i += 1) {
        if (/^-[a-zA-Z]*c/.test(args[i])) inline = true;
        if (/^(?:[-+][a-zA-Z]*[oO]|--rcfile|--init-file)$/.test(args[i])) i += 1;
      }
      const reads = !inline && (args[i] === undefined || /^(?:-|\/dev\/stdin)$/.test(args[i]) || args.slice(0, i).some((a) => /^-[a-zA-Z]*s/.test(a)));
      if ((reads && download) || (!inline && rest[i]?.process && fetched(rest[i]))) return "remote";
      if (inline && args[i] !== undefined) scripts.push(args[i]);
      if (reads) scripts.push(...input);
    } else if (INTERPRETER.test(name)) {
      const code = args.findIndex((a) => INLINE_CODE.test(a));
      const file = rest.find((word) => !isOption(word.text));
      if (code >= 0 ? fetched(rest[code + 1]) : file === undefined || file.text === "-" ? download : file.process && fetched(file)) return "remote";
    } else if (name === "eval") scripts.push(args.join(" "));
    else if (name === "source" || name === ".") {
      if ((rest[0]?.process && fetched(rest[0])) || (args[0] === "/dev/stdin" && download)) return "remote";
    } else if (/^(?:su|runuser|script)$/.test(name)) {
      const at = args.findIndex((a) => a === "-c" || a === "--command");
      if (at >= 0) scripts.push(args[at + 1] ?? "");
    } else if (name === "ssh") {
      scripts.push(afterOptions(rest, ["-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w"]).slice(1).map((word) => word.text).join(" "));
    }
    for (const found of name === "find" ? foundBy(words) : []) {
      const why = judge({ words: found, redirs: [], input: null, upstream: [] }, depth);
      if (why) return why;
    }
    for (const text of scripts) {
      const why = script(text, depth + 1);
      if (why) return why;
    }
    return null;
  }

  return script(command, 0);
}
