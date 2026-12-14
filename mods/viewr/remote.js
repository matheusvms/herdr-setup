// Finding files on this Mac or on another machine (a remote space) and copying them here.
// Used by the viewer (main.js). link.js keeps its own copies: a link handler can't import these.
import { appHome, exec } from "herdr";
import { unlink, writeFile } from "fs/promises";

const CHUNK_MIB = 3; // a multiple of 3 bytes, so base64 chunks concatenate cleanly

// Prints "mtime size" and the resolved path; works with GNU (Linux) and BSD (macOS) stat.
const STAT = 'p=$1; case $p in "~/"*) p="$HOME/${p#"~/"}";; esac; '
  + '[ -f "$p" ] || { echo "No such file: $p" >&2; exit 2; }; '
  + 's=$(stat -c "%Y %s" -- "$p" 2>/dev/null) || s=$(stat -f "%m %z" -- "$p") || exit 3; '
  + 'printf "%s\\n%s\\n" "$s" "$p"';

export function hash(text) {
  let a = 0x811c9dc5, b = 0x9747b28c;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619);
    b = Math.imul(b ^ c, 2246822519);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

// One line per Cmd-click and per problem, in data/viewr/link.log (last 300 lines), so a click
// that does nothing can be traced.
export function log(entry) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
  return exec("sh", ["-c", 'mkdir -p "${2%/*}" && printf "%s\\n" "$1" >> "$2" && tail -n 300 "$2" > "$2.t" && mv "$2.t" "$2"', "viewr", line,
    appHome() + "/data/viewr/link.log"]).catch(() => {});
}

export const mb = (bytes) => (bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0) + " MB";

export const where = (machine, remote, local) => (machine ? { on: machine, timeout: remote } : { timeout: local });

export async function statFile(file, machine) {
  const r = await exec("sh", ["-c", STAT, "viewr", file], where(machine, 20000, 10000));
  if (r.code !== 0) throw new Error((r.stderr.trim() || "Cannot read " + file) + (machine ? " (on " + machine + ")" : ""));
  const [stamp, resolved] = r.stdout.trim().split("\n");
  return { stamp, resolved: resolved || file, size: Number(stamp.split(" ")[1]) || 0 };
}

// Finds a file whose path ends with `rel` under `cwd` (agents print paths relative to
// wherever they were working). Skips heavy folders and gives up after ~15 s.
export async function searchFile(cwd, rel, machine) {
  const script = 'cd "$1" 2>/dev/null || exit 1; T=; command -v timeout >/dev/null 2>&1 && T="timeout 15"; '
    + '$T find . -maxdepth 8 \\( -name .git -o -name node_modules -o -name __pycache__ -o -name .venv -o -name venv '
    + '-o -name .cache -o -name .mypy_cache \\) -prune -o -type f -path "*/$2" -print 2>/dev/null | head -n 1';
  const r = await exec("sh", ["-c", script, "viewr", cwd, rel], where(machine, 25000, 20000));
  const found = r.stdout.trim().split("\n")[0];
  return found ? cwd.replace(/\/+$/, "") + found.slice(1) : null;
}

// stat, or when that fails and the clicked text was relative ({cwd, rel}), search for it.
export async function locate({ file, machine, cwd, rel }, onSearch) {
  try {
    return await statFile(file, machine);
  } catch (e) {
    if (!cwd || !rel) throw e;
    onSearch?.();
    const found = await searchFile(cwd, rel, machine).catch(() => null);
    if (!found) throw new Error(`Couldn't find ${rel} in ${cwd}${machine ? " on " + machine : ""} or its subfolders.`);
    return await statFile(found, machine);
  }
}

// Copies `remote` from `machine` to `local` in base64 chunks (exec output is capped at 8 MiB).
// progress(copied, total) runs before each chunk; keepGoing() returning false stops (→ false).
export async function copyRemote(machine, remote, size, local, { progress, keepGoing } = {}) {
  const parts = [];
  const chunk = CHUNK_MIB * 1048576;
  try {
    for (let i = 0; i * chunk < Math.max(size, 1); i++) {
      if (keepGoing && !keepGoing()) return false;
      progress?.(Math.min(size, i * chunk), size);
      const r = await exec("sh", ["-c", 'dd if="$1" bs=1048576 skip="$2" count="$3" 2>/dev/null | base64', "viewr",
        remote, String(i * CHUNK_MIB), String(CHUNK_MIB)], { on: machine, timeout: 120000 });
      if (r.code !== 0) throw new Error("Could not copy from " + machine + ": " + r.stderr.trim());
      const part = `${local}.part-${String(i).padStart(4, "0")}.b64`;
      await writeFile(part, r.stdout);
      parts.push(part);
    }
    const r = await exec("sh", ["-c", 'out=$1; shift; cat "$@" | base64 -D > "$out.part" && mv "$out.part" "$out"', "viewr", local, ...parts]);
    if (r.code !== 0) throw new Error("Could not decode the copied file: " + r.stderr.trim());
    return true;
  } finally {
    for (const part of parts) unlink(part).catch(() => {});
  }
}

export const isHtml = (file) => /\.x?html?$/i.test(file || "");

const BROWSER = 'ObjC.import("AppKit"); const u = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL('
  + '$.NSURL.URLWithString("https://example.com")); u.isNil() ? "" : u.path.js';

// Opens a local file in the default web browser, not whatever app claims .html (often an editor).
export async function openInBrowser(file) {
  const r = await exec("osascript", ["-l", "JavaScript", "-e", BROWSER], { timeout: 5000 }).catch(() => null);
  const app = r?.code === 0 ? r.stdout.trim() : "";
  await exec("open", app ? ["-a", app, file] : [file], { timeout: 15000 });
}
