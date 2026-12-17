// Cmd-click on a path in a terminal on another machine that no earlier handler opened (a data
// file, an archive, a folder): offers to download it to this Mac in the Transfers dialog.
// Viewr comes first in link_handlers and keeps images, PDFs, pages, Markdown and code, which
// have their own Download button. Clicks in local terminals pass through untouched.
//
// Self-contained on purpose: a link handler only gets the "herdr" module, and not all of it
// (openOverlay isn't reliable here), so the dialog is opened with mod.open and told what to
// show through shared("transfers.request"), the way Viewr hands files to its pane.
import * as herdr from "herdr";
const { appHome, exec, run, setShared } = herdr;
const terminalRows = (...args) => (typeof herdr.terminalRows === "function" ? herdr.terminalRows(...args) : null);

// One line per click in data/transfers/link.log (last 200 lines).
function log(entry) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
  return exec("sh", ["-c", 'mkdir -p "${2%/*}" && printf "%s\\n" "$1" >> "$2" && tail -n 200 "$2" > "$2.t" && mv "$2.t" "$2"', "transfers", line,
    appHome() + "/data/transfers/link.log"]).catch(() => {});
}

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

// For each given path that exists there: "<its index><TAB><absolute path>".
const STAT_ALL = 'i=0; for p; do i=$((i + 1)); case $p in "~/"*) p="$HOME/${p#"~/"}";; esac; [ -e "$p" ] || continue; '
  + 'if [ -d "$p" ]; then a=$(cd "$p" && pwd -P); else a=$(cd "$(dirname "$p")" && printf "%s/%s" "$(pwd -P)" "$(basename "$p")"); fi; '
  + 'printf "%s\\t%s\\n" "$i" "$a"; done';

// MARK: Paths an agent's screen broke across lines
//
// Claude and Codex wrap long lines themselves, often mid-name, so a click gets one piece:
//   /data/project/runs/experiment_ba
//   seline/results/archive.zip
// Without a known extension there's no telling where the path ends, so every way of joining
// the clicked piece with the rows above and below is tried there, and the longest one that
// exists wins.

const LEAD = /^[\s│┃|⎿└├>•·*]*/; // indentation and the marks agents draw in their gutter
const tail = (s) => s.match(/[^\s"'`<>|│┃(\[]+$/)?.[0] ?? "";
const head = (s) => s.replace(LEAD, "").match(/^[^\s"'`<>|│┃)\]]+/)?.[0] ?? "";
const tidy = (s) => s.replace(/^[\s'"`(<\[]+|[\s'"`)>\],;.:]+$/g, "");
const whole = (line, piece) => line.replace(LEAD, "") === piece; // the piece fills its row

function screenLines(terminal) {
  const first = terminalRows(terminal, 0, 1);
  if (!first) return null;
  const lines = [];
  for (let from = Math.max(0, first.total - 1024); from < first.total; from += 128) {
    const r = terminalRows(terminal, from, Math.min(128, first.total - from));
    if (!r) return null;
    for (const row of r.rows) lines.push(row.cells.map((c) => c.text || " ").join("").replace(/\s+$/, ""));
  }
  return lines;
}

// The clicked text and its possible joins with up to two rows before and after, longest first.
function joins(raw, terminal) {
  const lines = terminal ? screenLines(terminal) : null;
  let i = lines ? lines.length - 1 : -1;
  while (i >= 0 && !lines[i].includes(raw)) i--;
  if (i < 0) return [raw];
  const line = lines[i];
  const atEnd = tail(line).endsWith(raw), atStart = head(line).startsWith(raw);
  const cur = atEnd && atStart ? head(line) : atEnd ? tail(line) : atStart ? head(line) : raw;
  const before = [""], after = [""];
  if (atStart && i > 0 && tail(lines[i - 1])) {
    before.push(tail(lines[i - 1]));
    if (i > 1 && whole(lines[i - 1], tail(lines[i - 1])) && tail(lines[i - 2])) before.push(tail(lines[i - 2]) + tail(lines[i - 1]));
  }
  if (atEnd && i + 1 < lines.length && head(lines[i + 1])) {
    after.push(head(lines[i + 1]));
    if (i + 2 < lines.length && whole(lines[i + 1], head(lines[i + 1])) && head(lines[i + 2])) after.push(head(lines[i + 1]) + head(lines[i + 2]));
  }
  const all = new Set();
  for (const b of before) for (const a of after) all.add(tidy(b + cur + a));
  all.add(tidy(raw));
  return [...all].filter(Boolean).sort((x, y) => y.length - x.length);
}

export async function handleLink({ link, source }) {
  try {
    if (link.kind !== "file" || !source.machine) return "pass";
    await log({ click: link.raw, machine: source.machine, cwd: source.cwd });
    const clicked = String(link.raw || "").trim();
    const candidates = [];
    for (let text of /\s/.test(clicked) ? [clicked] : joins(clicked, source.terminal)) {
      text = text.replace(/^[\s'"`(<\[]+|[\s'"`)>\],;]+$/g, "");
      if (/^file:/i.test(text)) { try { text = decodeURIComponent(text.replace(/^file:\/\/[^/]*/i, "")); } catch { continue; } } // Codex's file:// links
      text = text.replace(/#L\d+.*$/, "").replace(/:\d+(-\d+)?(:\d+)?$/, "").replace(/[.:]$/, "");
      if (text.length > 1) text = text.replace(/\/+$/, "");
      if (!text || /^[a-z][a-z0-9+.-]*:/i.test(text)) continue;
      const rel = text.startsWith("/") || text.startsWith("~/") ? null : text.replace(/^\.\//, "");
      if (rel !== null && !source.cwd) continue;
      candidates.push({ text, rel, path: rel === null ? text : source.cwd.replace(/\/+$/, "") + "/" + rel });
    }
    if (!candidates.length) return "pass";
    // The longest candidate that exists there (candidates come longest first).
    const r = await exec("sh", ["-c", STAT_ALL, "transfers", ...candidates.map((c) => c.path)], { on: source.machine, timeout: 15000 });
    const hits = r.code === 0 ? r.stdout.trim().split("\n").filter(Boolean).map((l) => l.split("\t")) : [];
    let found = hits.length ? hits.sort((a, b) => Number(a[0]) - Number(b[0]))[0][1] : null;
    // A relative path from somewhere below the terminal's folder: look for it there.
    const rel = candidates.find((c) => c.rel)?.rel;
    if (!found && rel) {
      const s = await exec("sh", ["-c", SEARCH, "transfers", source.cwd, rel], { on: source.machine, timeout: 16000 }).catch(() => null);
      const hit = s?.stdout.trim().split("\n")[0];
      if (hit) found = await stat(source.cwd.replace(/\/+$/, "") + hit.slice(1), source.machine);
    }
    await log({ tried: candidates.map((c) => c.path), found });
    if (!found) return "pass";
    setShared("transfers.request", { machine: source.machine, path: found, at: Date.now() });
    run("mod.open", { name: "transfers" });
    await log({ opened: found });
    return "handled";
  } catch (e) {
    await log({ error: String(e?.message || e) });
    return "pass";
  }
}
