import fs from "fs";
import path from "path";

/**
 * A stand-in `systemd-run` in `dir` that treats a scope's command as systemd 258
 * does: it replaces `$NAME` and `${NAME}` in it unless `--expand-environment=no`
 * was given, then execs it in its own process. `version` is the shell line that
 * answers `--version`. The options of every call go to `<dir>/calls`,
 * tab-separated, one call per line.
 */
export function installExpandingSystemdRun(dir: string, version: string): void {
  fs.writeFileSync(path.join(dir, "systemd-run"), `#!/usr/bin/env bash
expand=1
line=
while [ $# -gt 0 ] && [ "$1" != "--" ]; do
  [ "$1" = "--expand-environment=no" ] && expand=0
  line+="$1"$'\\t'
  shift
done
printf '%s\\n' "$line" >> ${JSON.stringify(path.join(dir, "calls"))}
if [ "$line" = $'--version\\t' ]; then
  ${version}
  exit
fi
shift
args=()
for a in "$@"; do
  if [ "$expand" = 1 ]; then
    done=
    while [[ "$a" =~ \\$(\\{([A-Za-z_][A-Za-z_0-9]*)\\}|([A-Za-z_][A-Za-z_0-9]*)) ]]; do
      name="\${BASH_REMATCH[2]}\${BASH_REMATCH[3]}"
      done+="\${a%%"\${BASH_REMATCH[0]}"*}\${!name}"
      a="\${a#*"\${BASH_REMATCH[0]}"}"
    done
    a="$done$a"
  fi
  args+=("$a")
done
exec "\${args[@]}"
`, { mode: 0o755 });
}
