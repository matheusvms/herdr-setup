// Code: a read-only view of a source file with syntax colors and line numbers, opened by
// Cmd-clicking its path in a terminal (Viewr's link.js sends code files here). It scrolls to
// and marks the clicked line (train.py:120, train.py:120-135, #L120) and follows the file
// while an agent edits it. Files on another machine are read there over `hc exec`, so only
// their text comes over, and nothing is written anywhere.
// Props: { file, machine, line, end, tab }. Link clicks in the same tab reuse the pane
// through shared("code.open").
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState } from "gpui-base";
import { checking, exec, focused, pickFiles, props, run, setShared, settings, shared, theme, window } from "herdr";

const LIMIT = 1048576; // bytes shown: the start of a bigger file
const LOG_LIMIT = 262144; // the end of a log, re-read whenever it grows
const POLL_LOCAL = 2000, POLL_REMOTE = 5000;
const LEAD = 12; // lines kept below a marked line when it scrolls into view
const LOG = /\.(log|out|err)$/i;
// The highlighter picks a syntax by extension or name; these map what it has no syntax for.
const LANG = {
  pyi: "py", pyx: "py", ipynb: "json", jsonc: "json", geojson: "json",
  ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", vue: "html", svelte: "html",
  toml: "yaml", cfg: "txt", ini: "txt", conf: "txt",
  zsh: "sh", bash: "sh", slurm: "sh", sbatch: "sh", pbs: "sh", job: "sh",
  cu: "cpp", cuh: "cpp", cxx: "cpp", hh: "cpp", hpp: "cpp", cc: "cpp", ino: "cpp",
  m: "matlab", jl: "txt", sty: "tex", cls: "tex", bib: "tex", mk: "make", cmake: "txt",
  log: "txt", out: "txt", err: "txt", csv: "txt", tsv: "txt", patch: "diff",
};

// One reply: "mtime size" on the first line, then the text (head or tail, LIMIT bytes).
const READ = 'p=$1; case $p in "~/"*) p="$HOME/${p#"~/"}";; esac; '
  + '[ -f "$p" ] || { echo "No such file: $p" >&2; exit 2; }; '
  + 's=$(stat -c "%Y %s" -- "$p" 2>/dev/null) || s=$(stat -f "%m %z" -- "$p") || exit 3; '
  + 'echo "$s"; [ "$2" = stat ] && exit 0; '
  + 'if [ "$2" = tail ]; then tail -c "$3" "$p"; else head -c "$3" "$p"; fi';

const languageOf = (file) => {
  const ext = (file.split("/").pop().match(/\.([^.]+)$/)?.[1] ?? "txt").toLowerCase();
  return LANG[ext] ?? ext;
};

// UTF-16 offsets (what JS strings use) of lines from..to, both 1-based and inclusive.
function lineRange(text, from, to) {
  let start = 0;
  for (let i = 1; i < from; i++) {
    const n = text.indexOf("\n", start);
    if (n < 0) return null;
    start = n + 1;
  }
  let end = start;
  for (let i = from; i <= to; i++) {
    const n = text.indexOf("\n", end);
    if (n < 0) { end = text.length; break; }
    end = i === to ? n : n + 1;
  }
  return { start, end };
}

// Python and most C-like code here use 4 spaces; JS, YAML and friends often 2.
function indentOf(text) {
  const two = /^ {2}\S/m.test(text), four = /^ {4}\S/m.test(text);
  return two && !/^ {6}\S/m.test(text) ? 2 : four || !two ? 4 : 2;
}

function lineText(text, n) {
  const at = lineRange(text, n, n);
  return at ? text.slice(at.start, at.end).replace(/\n$/, "").trim() : "";
}

const lines = (n) => n.toLocaleString("en-US") + (n === 1 ? " line" : " lines");

export default class Code extends View {
  init(_props, cx) {
    const p = props() || {};
    this.slot = p.tab ?? focused()?.tab ?? null;
    this.lastSeen = shared("code.open")?.at ?? 0;
    this.generation = 0;
    this.state = null;
    this.wrap = false;
    this.reset();
    if (checking()) return;
    if (p.file) this.open(p, cx);
    cx.spawn(async (cx) => {
      for (;;) {
        await cx.sleep(this.machine ? POLL_REMOTE : POLL_LOCAL);
        if (this.status === "ready" && window()?.active !== false) await this.refresh(cx).catch(() => {});
      }
    });
  }

  reset() {
    this.status = "empty"; // empty | loading | ready | error
    this.error = "";
    this.stamp = null;
    this.count = 0;
    this.cut = null; // "start" | "end" when only part of the file is shown
    this.offline = false;
    this.marked = null;
  }

  close() {
    this.state?.release();
    this.state = null;
  }

  where(timeout) {
    return this.machine ? { on: this.machine, timeout } : { timeout };
  }

  // MARK: Reading

  open({ file, machine = null, line = null, end = null }, cx, force = false) {
    if (!file) return;
    const same = !force && file === this.file && (machine ?? null) === this.machine && this.status === "ready";
    this.line = Number(line) || null;
    this.end = Math.max(Number(end) || 0, this.line || 0) || null;
    if (same) { this.marked = null; this.mark(cx); cx.notify(); return; } // the same file at another line
    this.file = file;
    this.machine = machine ?? null;
    this.reset();
    this.status = "loading";
    this.state?.release();
    this.state = null;
    const generation = ++this.generation;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.load(generation, cx);
      } catch (e) {
        if (generation !== this.generation) return;
        this.status = "error";
        this.error = String(e?.message || e);
      }
      cx.notify();
    });
  }

  async read(mode) {
    const r = await exec("sh", ["-c", READ, "code", this.file, mode, String(mode === "tail" ? LOG_LIMIT : LIMIT)], this.where(mode === "stat" ? 10000 : 30000));
    if (r.code !== 0) throw new Error((r.stderr.trim() || "Couldn't read " + this.file) + (this.machine ? ` (on ${this.machine})` : ""));
    const nl = r.stdout.indexOf("\n");
    return { stamp: r.stdout.slice(0, nl), text: r.stdout.slice(nl + 1) };
  }

  // A log without a clicked line stays at its end, like tail -f.
  follows() {
    return LOG.test(this.file || "") && !this.line;
  }

  async load(generation, cx) {
    const { stamp, text: raw } = await this.read(LOG.test(this.file) ? "tail" : "head");
    if (generation !== this.generation) return;
    const size = Number(stamp.split(" ")[1]) || 0;
    let text = raw;
    this.cut = LOG.test(this.file) ? (size > LOG_LIMIT ? "end" : null) : size > LIMIT ? "start" : null;
    if (this.cut === "end") text = text.slice(text.indexOf("\n") + 1); // drop the partial first line
    if (text.includes("\0")) throw new Error("This looks like a binary file, so there's no text to show.");
    this.stamp = stamp;
    this.offline = false;
    this.count = text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
    if (this.state) {
      // The agent changed the file: keep the marked lines (or the reader's selection).
      const keep = this.state.selected_range();
      this.state.set_value(text);
      // Replacing the text scrolls to the top: go back to the reader's place (a log's end).
      const end = text.length;
      this.state.set_selected_range(this.follows() ? { start: end, end } : { start: Math.min(keep.start, end), end: Math.min(keep.end, end) });
      if (this.marked) this.marked.text = lineText(text, this.marked.line);
    } else {
      const t = theme(), s = settings();
      this.state = EditorState.new({
        language: languageOf(this.file), value: text, readonly: true, soft_wrap: this.wrap,
        font_family: s.font_family, tab_size: indentOf(text),
        syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6, boolean: t.ansi6 },
      });
      if (this.follows()) this.state.set_selected_range({ start: text.length, end: text.length });
      else this.mark(cx);
    }
    this.status = "ready";
  }

  // Selects the clicked lines, which scrolls them into view. Herdr shows a selection only
  // while the editor has the keyboard (the agent keeps it), so the strip under the toolbar
  // repeats the marked line. Visiting a few lines further down first, one frame earlier,
  // leaves it mid-pane instead of at the bottom edge.
  mark(cx) {
    if (!this.state || !this.line) return;
    const text = this.state.value();
    const last = Math.max(this.count, 1), from = Math.min(this.line, last), to = Math.min(this.end ?? this.line, last);
    const at = lineRange(text, from, to);
    if (!at) return;
    const below = lineRange(text, Math.min(to + LEAD, last), Math.min(to + LEAD, last));
    const state = this.state;
    if (below && cx && to + LEAD <= last) {
      state.set_selected_range({ start: below.start, end: below.start });
      cx.notify();
      cx.spawn(async (cx) => { await cx.sleep(120); if (this.state === state) { state.set_selected_range(at); cx.notify(); } });
    } else state.set_selected_range(at);
    this.marked = { line: from, text: lineText(text, from) };
  }

  async refresh(cx) {
    const generation = this.generation;
    let stamp;
    try {
      stamp = (await this.read("stat")).stamp;
    } catch (e) {
      if (generation !== this.generation) return;
      // Gone or unreachable: keep showing the last text, say so in the toolbar.
      if (!this.offline) { this.offline = true; cx.notify(); }
      return;
    }
    if (generation !== this.generation) return;
    if (stamp === this.stamp && !this.offline) return;
    await this.load(generation, cx);
    cx.notify();
  }

  choose(cx) {
    cx.spawn(async (cx) => {
      const files = await pickFiles({ prompt: "View" }).catch(() => null);
      if (files?.length) this.open({ file: files[0] }, cx);
    });
  }

  // MARK: Drawing

  render(cx) {
    const msg = shared("code.open");
    if (msg && msg.at > this.lastSeen && msg.tab && msg.tab === this.slot) {
      this.lastSeen = msg.at;
      this.open(msg, cx);
    }
    const t = theme();
    return v_flex().id("code").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .on_drop((event, cx) => { if (event.paths?.length) this.open({ file: event.paths[0] }, cx); })
      .child(this.toolbar(t))
      .when(this.status === "ready" && Boolean(this.marked), (el) => el.child(this.strip(t)))
      .child(div().flex_1().min_h(0).relative().child(this.body(t)));
  }

  button(t, id, label, action, { active = false, enabled = true } = {}) {
    return div().id(id).h(26).px(8).rounded(5).flex().flex_none().items_center().text_size(12)
      .bg(active ? t.accent : t.raised).text_color(active ? t.accent_foreground : enabled ? t.foreground : t.dim)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(active ? t.accent : t.hover)).on_click(action))
      .child(label);
  }

  toolbar(t) {
    const name = this.file ? this.file.split("/").pop() : "Code";
    const folder = this.file ? this.file.slice(0, -name.length).replace(/\/$/, "") : "";
    const ready = this.status === "ready";
    const at = this.line ? `:${this.line}${this.end && this.end !== this.line ? "–" + this.end : ""}` : "";
    const detail = this.offline ? (this.machine ? `${this.machine} unreachable` : "file is gone")
      : this.cut === "end" ? "last 256 KB" : this.cut === "start" ? "first 1 MB" : ready ? lines(this.count) : "";
    return h_flex().h(44).flex_shrink_0().px(10).gap(6).items_center().border_b(1).border_color(t.border).bg(t.surface)
      .child(h_flex().flex_1().min_w(0).gap(6).items_baseline()
        .child(div().flex_none().text_size(13).font_semibold().child(name + at))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(folder)))
      .when(Boolean(this.machine), (el) => el.child(div().flex_none().px(6).py(2).rounded(4).bg(t.raised).text_size(10).text_color(t.muted).child(this.machine)))
      .when(Boolean(detail), (el) => el.child(div().flex_none().text_size(11).text_color(this.offline ? t.blocked : t.muted).child(detail)))
      .when(ready, (el) => el
        .child(this.button(t, "wrap", "Wrap", (_e, cx) => { this.wrap = !this.wrap; this.state?.set_soft_wrap(this.wrap); cx.notify(); }, { active: this.wrap })))
      .when(Boolean(this.file), (el) => el
        .child(this.button(t, "reload", "↻", (_e, cx) => this.open({ file: this.file, machine: this.machine, line: this.line, end: this.end }, cx, true)))
        .when(!this.machine, (el) => el.child(this.button(t, "external", "Open ↗", () => { exec("open", [this.file]).catch(() => {}); })))
        .when(Boolean(this.machine), (el) => el.child(this.button(t, "download", "Download", () => {
          setShared("transfers.request", { machine: this.machine, path: this.file, at: Date.now() });
          run("mod.open", { name: "transfers" });
        }))))
      .child(this.button(t, "choose", "…", (_e, cx) => this.choose(cx)));
  }

  // The marked line, in the editor's font; a click scrolls back to it.
  strip(t) {
    const s = settings();
    return h_flex().id("marked").h(28).flex_shrink_0().pl(0).pr(10).gap(10).items_center().bg(t.raised)
      .border_b(1).border_color(t.border).cursor_pointer().hover((x) => x.bg(t.hover))
      .on_click((_e, cx) => this.mark(cx))
      .child(div().w(3).h_full().flex_none().bg(t.accent))
      .child(div().flex_none().text_size(11).text_color(t.muted).child(this.end && this.end !== this.line ? `lines ${this.line}–${this.end}` : `line ${this.line}`))
      .child(div().flex_1().min_w(0).truncate().font_family(s.font_family).text_size(12).child(this.marked.text || " "))
      .child(div().flex_none().text_size(11).text_color(t.dim).child("↩ back to it"));
  }

  body(t) {
    if (this.status === "ready" && this.state) {
      const s = settings();
      return Editor.new(this.state).font_family(s.font_family).text_size(s.font_size).size_full();
    }
    const box = v_flex().size_full().items_center().justify_center().gap(10).px(24);
    if (this.status === "loading") return box.child(div().text_size(13).text_color(t.muted).child("Opening " + (this.file?.split("/").pop() ?? "") + (this.machine ? " on " + this.machine : "") + "…"));
    if (this.status === "error") return box
      .child(div().text_size(14).font_semibold().child("Couldn't show this file"))
      .child(div().max_w(420).text_size(12).text_color(t.muted).text_center().child(this.error));
    return box
      .child(div().text_size(16).font_semibold().child("Code"))
      .child(div().max_w(360).text_size(12).text_color(t.muted).text_center()
        .child("⌘-click a code file in any terminal, like train.py:120, to see it here with that line marked. Files on remote machines work too."));
  }
}
