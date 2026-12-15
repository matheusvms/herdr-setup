// Cmd-click on a path in a terminal on another machine that no earlier handler opened (a data
// file, an archive, a folder): offers to download it to this Mac in the Transfers dialog.
// Viewr comes first in link_handlers and keeps images, PDFs, pages, Markdown and code, which
// have their own Download button. Clicks in local terminals pass through untouched.
//
// Self-contained on purpose: a link handler only gets the "herdr" module.
import * as herdr from "herdr";
const { exec, openOverlay } = herdr;

// Prints the absolute path when it exists there.
const STAT = 'p=$1; case $p in "~/"*) p="$HOME/${p#"~/"}";; esac; [ -e "$p" ] || exit 2; '
  + 'if [ -d "$p" ]; then cd "$p" && pwd -P; else cd "$(dirname "$p")" && printf "%s/%s\\n" "$(pwd -P)" "$(basename "$p")"; fi';
// A relative path that isn't under the terminal's folder: look a few levels down for it.
const SEARCH = 'cd "$1" 2>/dev/null || exit 1; T=; command -v timeout >/dev/null 2>&1 && T="timeout 12"; '
  + '$T find . -maxdepth 8 \\( -name .git -o -name node_modules -o -name __pycache__ -o -name .venv -o -name venv '
  + '-o -name .cache \\) -prune -o -path "*/$2" -print 2>/dev/null | head -n 1';

async function stat(path, machine) {
  const r = await exec("sh", ["-c", STAT, "transfers", path], { on: machine, timeout: 15000 });
  return r.code === 0 ? r.stdout.trim().split("\n").pop() : null;
}

export async function handleLink({ link, source }) {
  try {
    if (link.kind !== "file" || !source.machine) return "pass";
    let raw = String(link.raw || "").trim().replace(/^[\s'"`(<\[]+|[\s'"`)>\],;]+$/g, "");
    raw = raw.replace(/#L\d+.*$/, "").replace(/:\d+(-\d+)?(:\d+)?$/, "").replace(/[.:]$/, "");
    if (raw.length > 1) raw = raw.replace(/\/+$/, "");
    if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return "pass";
    let rel = null;
    if (!raw.startsWith("/") && !raw.startsWith("~/")) {
      if (!source.cwd) return "pass";
      rel = raw.replace(/^\.\//, "");
      raw = source.cwd.replace(/\/+$/, "") + "/" + rel;
    }
    let found = await stat(raw, source.machine);
    if (!found && rel) {
      const r = await exec("sh", ["-c", SEARCH, "transfers", source.cwd, rel], { on: source.machine, timeout: 16000 }).catch(() => null);
      const hit = r?.stdout.trim().split("\n")[0];
      if (hit) found = await stat(source.cwd.replace(/\/+$/, "") + hit.slice(1), source.machine);
    }
    if (!found) return "pass";
    openOverlay({ mod: "transfers", kind: "dialog", width: 540, height: 480, props: { machine: source.machine, path: found } });
    return "handled";
  } catch {
    return "pass";
  }
}
