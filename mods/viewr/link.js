// Cmd-click on an image or PDF path in any terminal (Claude, Codex, a shell) opens it in a
// Viewr pane beside that terminal. A Viewr pane already in the tab is reused.
// An .html page opens in the browser instead (Herdr has no web view); a page on another
// machine is copied here first with the pictures, styles and scripts it links to.
// Markdown (.md) opens rendered in Herdr's Reader beside the terminal, and code (train.py:120)
// in the Code mod with that line marked, unless the layout also has Reader's own
// `file-preview` handler and its patterns claim that kind of file: then it gets the click.
// Codex prints file citations as editor links (vscode://file/<path>), so those count too.
//
// Self-contained on purpose: a link handler only gets the "herdr" module. Importing the mod's
// own files (./remote.js) or "fs/promises" here made every click fail silently.
// A namespace import, so a function this handler's runtime lacks can't stop the module loading.
import * as herdr from "herdr";
const { appHome, exec, notify, panes, readTextFile, run, setShared, writeTextFile } = herdr;
const terminalRows = (...args) => (typeof herdr.terminalRows === "function" ? herdr.terminalRows(...args) : null);

const EDITOR_LINK = /^(?:vscode|vscode-insiders|cursor|windsurf):\/\/file(\/[^?#]*)/i;
// Source and plain-text files the Code mod shows (keep in step with mod.json).
const CODE_EXT = "py|pyi|pyx|sh|bash|zsh|slurm|sbatch|pbs|c|h|cc|cpp|cxx|hh|hpp|cu|cuh|rs|go|java|kt|scala|swift"
  + "|js|mjs|cjs|jsx|ts|tsx|mts|cts|json|jsonc|ya?ml|toml|ini|cfg|conf|lua|rb|pl|php|r|jl|m|sql|tex|bib|sty|cls"
  + "|css|scss|xml|vue|svelte|proto|cmake|mk|diff|patch|txt|log|out|err|csv|tsv";
const LINES = "(?::\\d+(?:-\\d+)?){0,2}(?:#L\\d+(?:-L?\\d+)?)?";
const MEDIA = new RegExp("\\.(png|jpe?g|gif|webp|bmp|tiff?|heic|heif|svg|pdf|x?html?|md|markdown|" + CODE_EXT + ")" + LINES + "$", "i");
const isCode = (file) => new RegExp("\\.(" + CODE_EXT + ")$", "i").test(file || "");
const isHtml = (file) => /\.x?html?$/i.test(file || "");
const isMarkdown = (file) => /\.(md|markdown)$/i.test(file || "");
const where = (machine, timeout) => (machine ? { on: machine, timeout } : { timeout });

// One line per click and per problem, in data/viewr/link.log (last 300 lines).
function log(entry) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
  return exec("sh", ["-c", 'mkdir -p "${2%/*}" && printf "%s\\n" "$1" >> "$2" && tail -n 300 "$2" > "$2.t" && mv "$2.t" "$2"', "viewr", line,
    appHome() + "/data/viewr/link.log"]).catch(() => {});
}

// The line an agent pointed at: file.py:120, file.py:120:5, file.py:120-135, file.py#L120-L135.
function lineOf(text) {
  const m = /#L(\d+)(?:-L?(\d+))?$/.exec(text) || /:(\d+)(?:-(\d+))?(?::\d+)?$/.exec(text);
  return m ? { line: Number(m[1]), end: m[2] ? Number(m[2]) : null } : { line: null, end: null };
}

function target(link, source) {
  const at = lineOf(String(link.kind === "url" ? link.url || link.raw || "" : link.raw || "").trim().replace(/[\s'"`)>\],;.]+$/, ""));
  const found = base(link, source);
  return found && { ...found, ...at };
}

function base(link, source) {
  let raw;
  if (link.kind === "url") {
    // The path in an editor link is on the machine the terminal runs on.
    const m = EDITOR_LINK.exec(link.url || link.raw || "");
    if (!m) return null;
    try { raw = decodeURIComponent(m[1]); } catch { return null; }
  } else if (link.kind === "file") {
    if (link.path && !source.machine) return { file: link.path, machine: null };
    // Remote (or unverified) paths: resolve the printed text against the terminal's folder there.
    raw = String(link.raw || "").trim().replace(/^[\s'"`(<\[]+|[\s'"`)>\],;]+$/g, "");
    if (/^file:/i.test(raw)) {
      try { raw = decodeURIComponent(raw.replace(/^file:\/\/[^/]*/i, "")); } catch { return null; }
    }
  } else return null;
  raw = raw.replace(/#L\d+.*$/, "").replace(/:\d+(-\d+)?(:\d+)?$/, "").replace(/[.:]$/, "");
  if (!raw) return null;
  // Agents often print a path relative to some subfolder, not the terminal's folder:
  // keep the relative part so the viewer can search the project for it if needed.
  let rel = null;
  if (!raw.startsWith("/") && !raw.startsWith("~/")) {
    if (!source.cwd) return null;
    rel = raw.replace(/^\.\//, "");
    raw = source.cwd.replace(/\/+$/, "") + "/" + rel;
  }
  return { file: raw, machine: source.machine ?? null, cwd: source.cwd ?? null, rel };
}

// MARK: Paths an agent's screen broke across lines
//
// Claude and Codex wrap long lines themselves, so a long path shows as two pieces, e.g.
//   /data/project/run-12/results/
//   summary_tables.pdf
// Herdr only sees the piece that was clicked (and skips bare file names). Read the terminal's
// rows and glue the pieces back together.

const LEAD = /^[\s│┃|⎿└├>•·*]*/; // indentation and the marks agents draw in their gutter
const tail = (s) => s.match(/[^\s"'`<>|│┃(\[]+$/)?.[0] ?? "";
const head = (s) => s.replace(LEAD, "").match(/^[^\s"'`<>|│┃)\]]+/)?.[0] ?? "";
const tidy = (s) => s.replace(/[)\]>,;.'"`]+$/, "");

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

function joinWrapped(raw, terminal) {
  raw = raw.trim();
  if (!raw || /\s/.test(raw) || !terminal) return null;
  const lines = screenLines(terminal);
  if (!lines) return null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes(raw)) continue;
    // Forward: the clicked piece ends its row, the rest is at the start of the next ones.
    const end = tail(line);
    if (end.endsWith(raw)) {
      let path = end;
      for (let j = i + 1; j < Math.min(lines.length, i + 4) && !MEDIA.test(tidy(path)); j++) {
        const next = head(lines[j]);
        if (!next) break;
        path += next;
        if (lines[j].replace(LEAD, "") !== next) break; // the piece didn't fill its row: the path ends here
      }
      if (MEDIA.test(tidy(path)) && tidy(path) !== tidy(raw)) return tidy(path);
    }
    // Backward: the clicked piece starts its row and the row above ends in a folder.
    if (i > 0 && head(line) === raw) {
      const before = tail(lines[i - 1]);
      if (before.endsWith("/") && /^(\/|~\/|\.\.?\/)/.test(before) && MEDIA.test(tidy(before + raw))) return tidy(before + raw);
    }
  }
  return null;
}

export async function handleLink({ link, source }) {
  try {
    return await handle(link, source);
  } catch (e) {
    await log({ click: link.raw, error: String(e?.message || e) });
    return "pass";
  }
}

async function handle(link, source) {
  // Every file click comes here (mod.json's last rule); only images, PDFs and pages are ours.
  let joined = null;
  if (link.kind === "file") {
    const raw = String(link.raw || "");
    const wholeMedia = MEDIA.test(tidy(raw.trim()));
    if (!wholeMedia && link.path && !source.machine) return "pass"; // a real local file that isn't ours
    if (!wholeMedia || (!/^[\s'"`(<\[]*[\/~]/.test(raw) && !link.path)) joined = joinWrapped(raw, source.terminal);
    if (joined) link = { kind: "file", raw: joined, path: null };
    else if (!wholeMedia) return "pass";
  }
  const open = target(link, source);
  await log({ click: link.raw, joined: Boolean(joined), url: link.url, kind: link.kind, path: link.path, machine: source.machine, cwd: source.cwd, target: open });
  if (!open) return "pass";
  if (isHtml(open.file)) {
    await openHtml(open);
    return "handled";
  }
  if (isMarkdown(open.file) || isCode(open.file)) {
    if (await previewTakes(open.file)) return "pass";
    await (isCode(open.file) ? openCode(open, source) : openMarkdown(open, source));
    return "handled";
  }
  const existing = source.tab ? panes().find((p) => p.mod === "viewr" && p.tab === source.tab) : null;
  if (existing) {
    setShared("viewr.open", { tab: source.tab, ...open, at: Date.now() });
  } else if (source.pane) {
    run("pane.split", { pane: source.pane, direction: "right", mod: "viewr", props: { tab: source.tab, ...open } });
    // Keep typing into the agent; the viewer is for looking.
    run("pane.focus", { pane: source.pane });
  } else {
    run("tab.new", { mod: "viewr", props: open });
  }
  return "handled";
}

// Whether the layout's `file-preview` handler (Reader's docked preview) claims this file by name.
// Its catch-all pattern doesn't count; an unreadable manifest does, to stay out of its way.
async function previewTakes(file) {
  if (!(herdr.layout?.()?.link_handlers ?? []).includes("file-preview")) return false;
  try {
    const manifest = JSON.parse(await readTextFile(appHome() + "/mods/file-preview/mod.json"));
    return (manifest.link_handlers ?? []).some(({ kind, pattern }) => {
      if (kind !== "file" || typeof pattern !== "string" || pattern === ".") return false;
      const ci = pattern.startsWith("(?i)");
      return new RegExp(ci ? pattern.slice(4) : pattern, ci ? "i" : "").test(file);
    });
  } catch {
    return true;
  }
}

// MARK: Markdown

// Herdr's Reader mod renders it (equations, diagrams, pictures), reloads it as an agent edits it,
// and reads files on other machines (read only there). Reader takes its file once, so a
// Reader pane this tab already has is replaced rather than reused.
async function openMarkdown(open, source) {
  let file;
  try {
    file = (await locate(open)).resolved;
  } catch (e) {
    const problem = String(e?.message || e);
    notify({ title: "Couldn't open " + open.file.split("/").pop(), body: problem, level: "error" });
    await log({ markdown: "failed", error: problem });
    return;
  }
  const props = { file, on: open.machine ?? null };
  if (source.tab) for (const p of panes()) if (p.mod === "reader" && p.tab === source.tab) run("pane.close", { pane: p.pane });
  if (source.pane) {
    run("pane.split", { pane: source.pane, direction: "right", mod: "reader", props });
    run("pane.focus", { pane: source.pane });
  } else {
    run("tab.new", { mod: "reader", props });
  }
  await log({ markdown: "opened", file, machine: props.on });
}

// MARK: Code

// The Code mod shows it read-only with syntax colors, scrolled to the clicked line, and
// follows the file as an agent edits it. One Code pane per tab, reused for the next click.
async function openCode(open, source) {
  let file;
  try {
    file = (await locate(open)).resolved;
  } catch (e) {
    const problem = String(e?.message || e);
    notify({ title: "Couldn't open " + open.file.split("/").pop(), body: problem, level: "error" });
    await log({ code: "failed", error: problem });
    return;
  }
  const props = { tab: source.tab ?? null, file, machine: open.machine ?? null, line: open.line, end: open.end };
  const existing = source.tab ? panes().find((p) => p.mod === "code" && p.tab === source.tab) : null;
  if (existing) {
    setShared("code.open", { ...props, at: Date.now() });
  } else if (source.pane) {
    run("pane.split", { pane: source.pane, direction: "right", mod: "code", props });
    run("pane.focus", { pane: source.pane });
  } else {
    run("tab.new", { mod: "code", props });
  }
  await log({ code: existing ? "reused" : "opened", file, machine: props.machine, line: open.line });
}

// MARK: HTML pages

const CACHE = "data/viewr/html";
const UP = 3; // folders above the page that "../" links may reach
const MAX_PAGE = 60 * 1048576;
const MAX_FILE = 40 * 1048576; // per linked file
const MAX_TOTAL = 80 * 1048576; // all linked files copied for one click
const MAX_FILES = 500;
const BUDGET_MS = 24000; // Herdr gives a click handler 30 s

const STAT = 'p=$1; case $p in "~/"*) p="$HOME/${p#"~/"}";; esac; '
  + '[ -f "$p" ] || { echo "No such file: $p" >&2; exit 2; }; '
  + 's=$(stat -c "%Y %s" -- "$p" 2>/dev/null) || s=$(stat -f "%m %z" -- "$p") || exit 3; '
  + 'printf "%s\\n%s\\n" "$s" "$p"';
const SEARCH = 'cd "$1" 2>/dev/null || exit 1; T=; command -v timeout >/dev/null 2>&1 && T="timeout 12"; '
  + '$T find . -maxdepth 8 \\( -name .git -o -name node_modules -o -name __pycache__ -o -name .venv -o -name venv '
  + '-o -name .cache -o -name .mypy_cache \\) -prune -o -type f -path "*/$2" -print 2>/dev/null | head -n 1';
// "mtime size path" for each given path that is a regular file.
const LIST = 'cd "$1" 2>/dev/null || exit 1; shift; for f; do [ -f "$f" ] || continue; '
  + 's=$(stat -c "%Y %s" -- "$f" 2>/dev/null || stat -f "%m %z" -- "$f" 2>/dev/null) && printf "%s %s\\n" "$s" "$f"; done';
// Runs here: packs the files there (base64 keeps the stream clean) and unpacks them into $3.
// GNU tar exits 1 when a file changed while read; the archive is still good.
const COPY = 'set -o pipefail; m=$1; b=$2; r=$3; shift 3; HC=$(command -v hc || echo "$HOME/.local/bin/hc"); '
  + '"$HC" exec --on "$m" sh -c \'cd "$1" || exit 1; shift; { tar -czf - "$@" 2>/dev/null; [ $? -le 1 ]; } | base64\' viewr "$b" "$@" '
  + '| base64 -D | tar -xzf - -C "$r"';
const BROWSER = 'ObjC.import("AppKit"); const u = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL('
  + '$.NSURL.URLWithString("https://example.com")); u.isNil() ? "" : u.path.js';

const URL_REF = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi;
const PAGE_REFS = [/\b(?:src|href|data|poster|background|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi, URL_REF];
const CSS_REFS = [URL_REF, /@import\s+(?:"([^"]*)"|'([^']*)')/gi];
const SRCSET = /\b(?:srcset|imagesrcset)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

function hash(text) {
  let a = 0x811c9dc5, b = 0x9747b28c;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619);
    b = Math.imul(b ^ c, 2246822519);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

const mb = (bytes) => (bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0) + " MB";
const left = (deadline) => Math.max(3000, deadline - Date.now());

async function statFile(file, machine) {
  const r = await exec("sh", ["-c", STAT, "viewr", file], where(machine, 15000));
  if (r.code !== 0) throw new Error((r.stderr.trim() || "Cannot read " + file) + (machine ? " (on " + machine + ")" : ""));
  const [stamp, resolved] = r.stdout.trim().split("\n");
  return { stamp, resolved: resolved || file, size: Number(stamp.split(" ")[1]) || 0 };
}

// stat, or when that fails and the clicked text was relative, look for it under the folder.
async function locate({ file, machine, cwd, rel }) {
  try {
    return await statFile(file, machine);
  } catch (e) {
    if (!cwd || !rel) throw e;
    const r = await exec("sh", ["-c", SEARCH, "viewr", cwd, rel], where(machine, 16000)).catch(() => null);
    const found = r?.stdout.trim().split("\n")[0];
    if (!found) throw new Error(`Couldn't find ${rel} in ${cwd}${machine ? " on " + machine : ""} or its subfolders.`);
    return await statFile(cwd.replace(/\/+$/, "") + found.slice(1), machine);
  }
}

// A link in the page → its path relative to the copy's root, or null for web addresses,
// data:, anchors, absolute paths, script fragments, folders, and anything above the root.
function resolve(ref, dir) {
  ref = (ref || "").trim();
  if (!ref || ref.length > 400 || /^[a-z][a-z0-9+.-]*:|^[/#?\\]|[<>{}"'`$\\\n]/i.test(ref)) return null;
  ref = ref.replace(/[?#].*$/, "");
  try { ref = decodeURIComponent(ref); } catch {}
  const parts = [...dir];
  for (const seg of ref.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") { if (!parts.length) return null; parts.pop(); } else parts.push(seg);
  }
  return parts.length && /\.[A-Za-z0-9]{1,8}$/.test(parts[parts.length - 1]) ? parts.join("/") : null;
}

function refs(text, dir, patterns, srcset = false) {
  const out = new Set();
  const add = (ref) => { const r = resolve(ref, dir); if (r) out.add(r); };
  for (const re of patterns) for (const m of text.matchAll(re)) add(m[1] ?? m[2] ?? m[3]);
  if (srcset) for (const m of text.matchAll(SRCSET)) for (const item of (m[1] ?? m[2]).split(",")) add(item.trim().split(/\s+/)[0]);
  return [...out];
}

async function copyFiles(machine, base, rels, root, deadline) {
  const r = await exec("sh", ["-c", COPY, "viewr", machine, base, root, ...rels.map((f) => "./" + f)], { timeout: left(deadline) });
  if (r.code !== 0) throw new Error(`Could not copy from ${machine}: ${r.stderr.trim().split("\n").pop() || "exit " + r.code}`);
}

// Which of these files the local copy has.
async function present(root, rels) {
  const r = await exec("sh", ["-c", 'cd "$1" 2>/dev/null || exit 0; shift; for f; do [ -f "$f" ] && printf "%s\\n" "$f"; done; exit 0', "viewr", root, ...rels]);
  return new Set(r.stdout.split("\n").filter(Boolean));
}

async function copyPage(target, name) {
  const deadline = Date.now() + BUDGET_MS;
  const machine = target.machine;
  const info = await locate(target);
  if (info.size > MAX_PAGE) throw new Error(`This page is ${mb(info.size)}; Viewr copies at most ${mb(MAX_PAGE)} from ${machine}.`);
  const parts = info.resolved.split("/").filter(Boolean);
  const file = parts.pop();
  const keep = parts.slice(-UP);
  const base = "/" + parts.slice(0, parts.length - keep.length).join("/");
  const pageRel = [...keep, file].join("/");
  const dir = `${appHome()}/${CACHE}/${hash(JSON.stringify([machine, info.resolved]))}`;
  const root = dir + "/files";
  const local = root + "/" + pageRel;
  await exec("sh", ["-c", 'mkdir -p "$1/files" && touch "$1"', "viewr", dir]);
  const oldManifest = await readTextFile(dir + "/manifest.json").catch(() => null);
  let manifest = {};
  try { manifest = JSON.parse(oldManifest || "{}") || {}; } catch {}

  if (manifest[pageRel] !== info.stamp || !(await present(root, [pageRel])).has(pageRel)) {
    notify({ title: `Opening ${name}`, body: `Copying it from ${machine}…`, level: "info" });
    await copyFiles(machine, base, [pageRel], root, deadline);
    manifest[pageRel] = info.stamp;
  }

  // What the page links to (scripts' code is skipped, their src= is kept), then what its
  // style sheets link to.
  const skipped = [];
  const seen = new Set([pageRel]);
  let total = 0;
  const page = ((await readTextFile(local).catch(() => null)) || "").replace(/(<script\b[^>]*>)[\s\S]*?<\/script\s*>/gi, "$1");
  let wanted = refs(page, keep, PAGE_REFS, true);
  for (let pass = 0; pass < 2 && wanted.length && Date.now() < deadline; pass++) {
    wanted = wanted.filter((f) => !seen.has(f)).slice(0, MAX_FILES);
    wanted.forEach((f) => seen.add(f));
    if (!wanted.length) break;
    const r = await exec("sh", ["-c", LIST, "viewr", base, ...wanted], { on: machine, timeout: left(deadline) });
    const found = r.code !== 0 ? [] : r.stdout.split("\n").filter(Boolean).map((line) => {
      const [mtime, size, ...rest] = line.split(" ");
      return { rel: rest.join(" "), stamp: mtime + " " + size, size: Number(size) || 0 };
    });
    const have = await present(root, found.map((f) => f.rel));
    const changed = [];
    for (const f of found) {
      if (manifest[f.rel] === f.stamp && have.has(f.rel)) continue;
      if (f.size > MAX_FILE || total + f.size > MAX_TOTAL) { skipped.push(f); continue; }
      total += f.size;
      changed.push(f);
    }
    if (changed.length) {
      try {
        await copyFiles(machine, base, changed.map((f) => f.rel), root, deadline);
        changed.forEach((f) => { manifest[f.rel] = f.stamp; });
      } catch (e) {
        await log({ html: "linked files failed", error: String(e?.message || e) });
        skipped.push(...changed);
        break;
      }
    }
    wanted = [];
    for (const f of found) {
      if (!/\.css$/i.test(f.rel)) continue;
      const css = await readTextFile(root + "/" + f.rel).catch(() => null);
      if (css) wanted.push(...refs(css, f.rel.split("/").slice(0, -1), CSS_REFS));
    }
  }
  await writeTextFile(dir + "/manifest.json", JSON.stringify(manifest), oldManifest ?? null).catch(() => {});
  return { file: local, skipped };
}

async function openInBrowser(file) {
  // The default web browser, not whatever app claims .html (often an editor).
  const r = await exec("osascript", ["-l", "JavaScript", "-e", BROWSER], { timeout: 5000 }).catch(() => null);
  const app = r?.code === 0 ? r.stdout.trim() : "";
  const o = await exec("open", app ? ["-a", app, file] : [file], { timeout: 15000 });
  if (o.code !== 0) throw new Error(o.stderr.trim() || "Could not open " + file);
}

// Never throws; problems become toasts (and lines in link.log).
async function openHtml(target) {
  const name = String(target.file || "").split("/").pop() || "page";
  try {
    if (!target.machine) {
      const local = (await locate(target)).resolved;
      await openInBrowser(local);
      await log({ html: "opened", file: local });
      return;
    }
    const { file, skipped } = await copyPage(target, name);
    await openInBrowser(file);
    await log({ html: "opened", from: target.machine, file, skipped: skipped.length });
    if (skipped.length) {
      const bytes = skipped.reduce((sum, f) => sum + f.size, 0);
      notify({
        title: `Opened ${name} without ${skipped.length} linked file${skipped.length > 1 ? "s" : ""}`,
        body: `Too large or slow to copy from ${target.machine} (${mb(bytes)}), e.g. ${skipped[0].rel.split("/").pop()}.`,
        level: "warning",
      });
    }
    exec("find", [appHome() + "/" + CACHE, "-mindepth", "1", "-maxdepth", "1", "-mtime", "+7", "-exec", "rm", "-rf", "{}", "+"]).catch(() => {});
  } catch (e) {
    await log({ html: "failed", target, error: String(e?.message || e) });
    notify({ title: "Couldn't open " + name, body: String(e?.message || e).trim().slice(0, 300), level: "error" });
  }
}
