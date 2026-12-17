// Transfers: download a file or folder from another machine (a cluster) to this Mac.
//
// As a dialog (the palette's "Download from a cluster…", a Cmd-click on a remote path that
// nothing else opens, or the Download button in Code and Viewr): browse the folder there,
// pick a file or the whole folder and where it goes, and start it.
// As the sidebar block `transfers` (hidden until a download starts): progress, speed, time
// left, stop and resume, Show in Finder, and a notification when a download ends.
//
// Downloads run as detached rsync-over-ssh processes (transfer.sh), so they go on after the
// dialog or Herdr closes. Their state is in data/transfers/<id>.{json,pid,log,exit}.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, ScrollHandle } from "gpui-base";
import {
  appHome, checking, closeOverlay, exec, focused, machines, notify, panes, pickFolder, playSound,
  props, readTextFile, run, setShared, shared, spaces, theme,
} from "herdr";

const stateDir = () => appHome() + "/data/transfers";
const script = () => appHome() + "/mods/transfers/transfer.sh";
const MAX_ENTRIES = 3000, SHOWN_ENTRIES = 800;

// There: the folder (absolute), the name to select when a file was given, then
// "type<TAB>size<TAB>name" per entry (type d: folder, following links).
const LIST = 'p=$1; case $p in "~"|"") p=$HOME;; "~/"*) p="$HOME/${p#"~/"}";; esac; sel=; '
  + 'if [ ! -d "$p" ]; then [ -e "$p" ] || { echo "No such file or folder: $p" >&2; exit 2; }; '
  + 'sel=${p##*/}; p=${p%/*}; [ -n "$p" ] || p=/; fi; '
  + 'cd "$p" 2>/dev/null || { echo "Can\'t open $p" >&2; exit 2; }; pwd -P; printf "%s\\n" "$sel"; '
  + `find . -mindepth 1 -maxdepth 1 -printf '%Y\\t%s\\t%f\\n' 2>/dev/null | head -n ${MAX_ENTRIES}`;
// There: "bytes files" for a folder (either may be empty when it takes too long).
const MEASURE = 'T=; command -v timeout >/dev/null 2>&1 && T="timeout 25"; '
  + 's=$($T du -sb -- "$1" 2>/dev/null | cut -f1); '
  + 'if [ -z "$s" ]; then k=$($T du -sk -- "$1" 2>/dev/null | cut -f1); [ -n "$k" ] && s=$((k * 1024)); fi; '
  + 'n=$($T find "$1" -type f 2>/dev/null | wc -l | tr -d " "); echo "$s $n"';
// Here: one line per download: id, exit ("code endtime"), alive, bytes of finished files,
// rsync's last progress line, and the last error line once it failed. The folder also holds
// Herdr's store.json (this mod's localStorage) and settings.json, which aren't downloads.
const STATUS = 'cd "$1" 2>/dev/null || exit 0; for m in *.json; do [ -f "$m" ] || continue; id=${m%.json}; '
  + 'case $id in store|settings) continue;; esac; '
  + 'ex=$(cat "$id.exit" 2>/dev/null); alive=0; '
  + 'if [ -z "$ex" ] && [ -f "$id.pid" ] && kill -0 "$(cat "$id.pid")" 2>/dev/null; then alive=1; fi; '
  + 'got=0; last=; err=; if [ -f "$id.log" ]; then '
  + 'got=$(tr "\\r" "\\n" < "$id.log" | awk \'/xfer#/ {s += $1} END {print s + 0}\'); '
  + 'last=$(tail -c 600 "$id.log" | tr "\\r" "\\n" | grep -E "^ *[0-9]+ +[0-9]+%" | tail -n 1); '
  + 'case $ex in ""|0\\ *) ;; *) err=$(grep -m 1 -E "^ssh:|Permission denied|Host key|Connection (refused|closed|timed out)" "$id.log"); '
  + '[ -n "$err" ] || err=$(tr "\\r" "\\n" < "$id.log" | grep -v -E "^ *[0-9]+ +[0-9]+%" '
  + '| grep -i -E "error|fail|denied|no such|refused|timed out|resolve|space|vanished|closed|broken" | tail -n 1);; esac; fi; '
  + 'printf "%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$id" "$ex" "$alive" "$got" "$last" "$err"; done';
const SSH_TARGETS = 'HC=$(command -v hc || echo "$HOME/.local/bin/hc"); "$HC" machine ls --json';

function bytes(n) {
  if (n == null || !isFinite(n)) return "?";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
  return (i === 0 ? String(n) : n.toFixed(n < 10 ? 1 : 0)) + " " + units[i];
}

function duration(ms) {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return s + " s";
  if (s < 3600) return Math.round(s / 60) + " min";
  return Math.floor(s / 3600) + " h " + Math.round((s % 3600) / 60) + " min";
}

// rsync's speed ("52.46MB/s"), in bytes per second.
function speedOf(line) {
  const m = /([\d.]+)([kMG]?)B\/s/.exec(line || "");
  return m ? Number(m[1]) * { "": 1, k: 1024, M: 1048576, G: 1073741824 }[m[2]] : null;
}

// rsync hands the remote path to the shell there.
const forRemoteShell = (p) => p.replace(/[^A-Za-z0-9_.\/+@%=,-]/g, (c) => "\\" + c);
const join = (folder, name) => (folder.endsWith("/") ? folder : folder + "/") + name;

// In its own session (perl's setsid when there is one), so nothing that ends Herdr's call or
// Herdr itself takes the download down with it.
const DETACH = 'if [ -x /usr/bin/perl ]; then (nohup /usr/bin/perl -MPOSIX -e "POSIX::setsid(); exec @ARGV" /bin/sh "$@" >/dev/null 2>&1 &); '
  + 'else (nohup /bin/sh "$@" >/dev/null 2>&1 &); fi';
function launch(meta) {
  return exec("sh", ["-c", DETACH, "transfers", script(), stateDir(), meta.id, meta.target, forRemoteShell(meta.path), meta.dest]);
}

async function localHome() {
  return (await exec("sh", ["-c", 'printf %s "$HOME"'])).stdout;
}

const settingsFile = () => stateDir() + "/settings.json";
async function loadDest(home) {
  try {
    const saved = JSON.parse(await readTextFile(settingsFile()));
    if (saved?.dest) return saved.dest;
  } catch {}
  return home + "/Downloads";
}

function problem(row) {
  const e = (row.error || "").replace(/^(rsync(\(\d+\))?|ssh):\s*/, "").replace(/^\[\w+\]\s*/, "").trim();
  switch (row.exit) {
    case 255: case 12:
      if (/denied|publickey|host key|resolve|refused|timed out|closed/i.test(e)) return `Couldn't log in to ${row.machine} over ssh: ${e}`;
      break;
    case 11: return `Couldn't write the files here${/space/i.test(e) ? ": the disk is full" : e ? ": " + e : ""}.`;
    case 23: return "Some files couldn't be read there" + (e ? ": " + e : ".");
    case 30: case 35: return "The connection timed out. Resume to continue.";
    case 10: case 5: return "The connection failed. Resume to continue.";
  }
  return e || `rsync stopped with code ${row.exit}.`;
}

export default class Transfers extends View {
  init(_props, cx) {
    const p = props() || {};
    this.dialog = Boolean(p.overlay);
    if (this.dialog) this.initDialog(p, cx);
    else this.initShelf(cx);
  }

  render(cx) {
    const t = theme();
    return this.dialog ? this.renderDialog(t) : this.renderShelf(t, cx);
  }

  close() {
    this.scroll?.release();
    this.input?.release();
  }

  short(path) {
    return this.home && path?.startsWith(this.home + "/") ? "~" + path.slice(this.home.length) : path ?? "";
  }

  // MARK: Dialog

  initDialog(p, cx) {
    // A Cmd-click (link.js) says what to show through shared state; it opens us with mod.open.
    const request = shared("transfers.request");
    if (!p.path && request && Date.now() - request.at < 20000) {
      p = { ...p, machine: request.machine, path: request.path };
      setShared("transfers.request", null);
    }
    this.home = "";
    this.dest = null;
    this.machine = p.machine ?? this.defaultMachine();
    this.folder = null;
    this.entries = [];
    this.selected = null;
    this.listing = false;
    this.starting = false;
    this.error = "";
    this.note = "";
    this.generation = 0;
    this.showHidden = false;
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({ placeholder: "A folder or file there, like ~/results" });
    this.input.on("submit", (_e, cx) => this.go(this.input.value().trim(), cx));
    if (checking()) return;
    cx.spawn(async (cx) => {
      this.home = await localHome().catch(() => "");
      this.dest = await loadDest(this.home);
      cx.notify();
    });
    this.go(p.path ?? this.defaultFolder(), cx);
  }

  remotes() {
    return machines().map((m) => m.name).filter(Boolean);
  }

  defaultMachine() {
    const terminal = focused()?.terminal;
    return (terminal?.includes("/") ? terminal.split("/")[0] : null) ?? this.remotes()[0] ?? null;
  }

  // The focused terminal's folder when it's on this machine (agents don't always report one:
  // then its space's folder), else the home folder there.
  defaultFolder() {
    const f = focused();
    const on = f?.terminal?.includes("/") ? f.terminal.split("/")[0] : null;
    const pane = f?.pane ? panes().find((x) => x.pane === f.pane) : null;
    const space = spaces().find((s) => s.active);
    const spaceFolder = (space?.machine ?? null) === this.machine ? space?.folder : null;
    return on === this.machine ? pane?.cwd || f?.cwd || spaceFolder || "~" : spaceFolder || "~";
  }

  // Dot files stay out of the way unless asked for (or the one a click pointed at).
  visible() {
    return this.showHidden ? this.entries : this.entries.filter((e) => !e.name.startsWith(".") || e.name === this.selected);
  }

  go(path, cx, keepSelection = false) {
    if (!this.machine) { this.error = "No other machine is connected."; cx.notify(); return; }
    const generation = ++this.generation;
    this.listing = true;
    this.error = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", LIST, "transfers", path || "~"], { on: this.machine, timeout: 20000 });
        if (generation !== this.generation) return;
        if (r.code !== 0) throw new Error(r.stderr.trim() || `Couldn't open ${path} on ${this.machine}.`);
        const lines = r.stdout.split("\n");
        this.folder = lines[0];
        this.selected = keepSelection ? this.selected : lines[1] || null;
        this.entries = lines.slice(2).filter(Boolean).map((line) => {
          const [type, size, ...name] = line.split("\t");
          return { type, size: Number(size) || 0, name: name.join("\t") };
        }).sort((a, b) => (b.type === "d") - (a.type === "d") || a.name.startsWith(".") - b.name.startsWith(".") || a.name.localeCompare(b.name));
        this.input.set_value(this.folder);
        // A new folder starts at its top, or at the file a click pointed at.
        const at = this.selected ? this.visible().findIndex((e) => e.name === this.selected) : -1;
        this.scroll.scroll_to_item(at >= 0 ? at + (this.folder !== "/" ? 1 : 0) : 0);
      } catch (e) {
        if (generation === this.generation) this.error = String(e?.message || e);
      } finally {
        if (generation === this.generation) { this.listing = false; cx.notify(); }
      }
    });
  }

  // What Download takes: the selected file, else the folder on show.
  target() {
    if (!this.folder) return null;
    const entry = this.selected && this.entries.find((e) => e.name === this.selected);
    if (entry) return { path: join(this.folder, entry.name), name: entry.name, folder: entry.type === "d", size: entry.type === "d" ? null : entry.size };
    return { path: this.folder, name: this.folder.split("/").filter(Boolean).pop() || "/", folder: true, size: null };
  }

  changeDest(cx) {
    cx.spawn(async (cx) => {
      const chosen = await pickFolder({ prompt: "Download Here" }).catch(() => null);
      if (!chosen) return;
      this.dest = chosen;
      await exec("sh", ["-c", 'mkdir -p "${1%/*}" && printf %s "$2" > "$1"', "transfers", settingsFile(), JSON.stringify({ dest: chosen })]).catch(() => {});
      cx.notify();
    });
  }

  start(cx) {
    const want = this.target();
    if (!want || !this.dest || this.starting) return;
    this.starting = true;
    this.error = "";
    this.note = want.folder ? "Measuring the folder…" : "Starting…";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        let total = want.size, files = want.folder ? null : 1;
        if (want.folder) {
          const m = await exec("sh", ["-c", MEASURE, "transfers", want.path], { on: this.machine, timeout: 60000 });
          const [size, count] = m.stdout.trim().split(/\s+/);
          total = Number(size) || null;
          files = Number(count) || null;
          this.note = "Starting…";
          cx.notify();
        }
        const known = JSON.parse((await exec("sh", ["-c", SSH_TARGETS], { timeout: 15000 })).stdout || "{}");
        const target = (known.machines ?? []).find((m) => m.name === this.machine)?.target;
        if (!target) throw new Error(`Herdr has no ssh address for ${this.machine}.`);
        const dest = this.dest;
        const df = await exec("sh", ["-c", 'mkdir -p "$1" && df -k "$1" | awk \'NR == 2 {print $4}\'', "transfers", dest]);
        if (df.code !== 0) throw new Error(`Can't use ${this.short(dest)}: ${df.stderr.trim()}`);
        const free = Number(df.stdout.trim()) * 1024;
        if (total && free && total > free) throw new Error(`Not enough space in ${this.short(dest)}: it needs ${bytes(total)} and ${bytes(free)} is free.`);
        const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const meta = { id, machine: this.machine, target, path: want.path, name: want.name, folder: want.folder, dest, total, files, started: Date.now() };
        const saved = await exec("sh", ["-c", 'mkdir -p "$1" && printf %s "$3" > "$1/$2.json"', "transfers", stateDir(), id, JSON.stringify(meta)]);
        if (saved.code !== 0) throw new Error(saved.stderr.trim() || "Couldn't save the download's state.");
        await launch(meta);
        run("layout.show", { id: "transfers" });
        setShared("transfers.changed", Date.now());
        closeOverlay(props().overlay);
      } catch (e) {
        this.error = String(e?.message || e);
        this.note = "";
        this.starting = false;
        cx.notify();
        exec("sh", ["-c", 'mkdir -p "${2%/*}" && printf "%s\\n" "$1" >> "$2"', "transfers",
          JSON.stringify({ at: new Date().toISOString(), start: want.path, machine: this.machine, error: this.error }), stateDir() + "/dialog.log"]).catch(() => {});
      }
    });
  }

  button(t, id, label, action, { primary = false, enabled = true } = {}) {
    return div().id(id).h(30).px(14).rounded(6).flex().flex_none().items_center().text_size(13)
      .bg(primary && enabled ? t.accent : t.raised)
      .text_color(primary && enabled ? t.accent_foreground : enabled ? t.foreground : t.dim)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.9)).on_click(action))
      .child(label);
  }

  entryRow(t, id, icon, name, size, selected, action) {
    return h_flex().id(id).h(28).flex_none().px(10).gap(8).items_center().rounded(6).cursor_pointer()
      .when(selected, (el) => el.bg(t.accent).text_color(t.accent_foreground))
      .when(!selected, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(action)
      .child(svg(`mods/transfers/${icon}.svg`).size(14).flex_none().text_color(selected ? t.accent_foreground : t.muted))
      .child(div().flex_1().min_w(0).truncate().child(name))
      .child(div().flex_none().text_size(11.5).text_color(selected ? t.accent_foreground : t.dim).child(size));
  }

  renderDialog(t) {
    const want = this.target();
    const up = this.folder && this.folder !== "/" ? this.folder.replace(/\/[^/]*$/, "") || "/" : null;
    const visible = this.visible(), shown = visible.slice(0, SHOWN_ENTRIES);
    const hidden = this.entries.length - visible.length;
    const what = !want ? "" : want.folder
      ? (this.selected ? `The folder ${want.name}` : `This folder, ${want.name}`)
      : `${want.name} · ${bytes(want.size)}`;
    return v_flex().id("transfers-dialog").size_full().bg(t.background).text_color(t.foreground).text_size(13)
      .child(h_flex().px(18).pt(16).pb(10).gap(8).items_center()
        .child(div().text_size(15).font_semibold().child("Download from"))
        .children(this.remotes().map((m) => div().id(`machine-${m}`).px(9).py(3).rounded(5).text_size(12.5).cursor_pointer()
          .bg(m === this.machine ? t.accent : t.raised).text_color(m === this.machine ? t.accent_foreground : t.foreground)
          .on_click((_e, cx) => { if (m !== this.machine) { this.machine = m; this.selected = null; this.go("~", cx); } })
          .child(m)))
        .child(div().flex_1())
        .when(hidden > 0 || this.showHidden, (el) => el.child(div().id("show-hidden").text_size(11.5).text_color(t.dim).cursor_pointer()
          .hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => { this.showHidden = !this.showHidden; cx.notify(); })
          .child(this.showHidden ? "Hide dot files" : `Show ${hidden} dot file${hidden === 1 ? "" : "s"}`))))
      .child(h_flex().px(18).pb(8).gap(8)
        .child(Input.new(this.input).flex_1().h(32).px(10).rounded(6).bg(t.raised).text_size(12.5)))
      .child(v_flex().id("transfers-entries").flex_1().min_h(0).mx(12).px(6).py(4).overflow_y_scrollbar().track_scroll(this.scroll).rounded(8)
        .border_1().border_color(t.border)
        .when(this.listing && !this.entries.length, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child("Loading…")))
        .when(Boolean(up), (el) => el.child(this.entryRow(t, "entry-up", "folder", "..", "", false, (_e, cx) => this.go(up, cx))))
        .children(shown.map((e, i) => this.entryRow(t, `entry-${i}`, e.type === "d" ? "folder" : "file", e.name,
          e.type === "d" ? "" : bytes(e.size), e.name === this.selected,
          (_e, cx) => {
            if (e.type === "d") this.go(join(this.folder, e.name), cx);
            else { this.selected = this.selected === e.name ? null : e.name; cx.notify(); }
          })))
        .when(visible.length > SHOWN_ENTRIES, (el) => el.child(div().p(8).text_size(11.5).text_color(t.dim)
          .child(`Showing ${SHOWN_ENTRIES} of ${this.entries.length >= MAX_ENTRIES ? "over " : ""}${visible.length.toLocaleString("en-US")} entries. Type a path above to go deeper.`)))
        .when(!this.listing && this.folder && !visible.length, (el) => el.child(div().p(8).text_size(12).text_color(t.dim)
          .child(hidden ? "Only dot files here." : "This folder is empty."))))
      .when(Boolean(this.error || this.note), (el) => el.child(div().px(18).pt(8).text_size(12)
        .text_color(this.error ? t.ansi1 : t.muted).child(this.error || this.note)))
      .child(h_flex().px(18).py(12).gap(10).items_center()
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().truncate().text_size(12.5).child(what))
          .child(h_flex().gap(6).text_size(11.5).text_color(t.dim)
            .child(div().min_w(0).truncate().child("to " + (this.dest ? this.short(this.dest) : "…")))
            .child(div().id("change-dest").flex_none().cursor_pointer().text_color(t.accent).on_click((_e, cx) => this.changeDest(cx)).child("Change…"))))
        .child(this.button(t, "cancel", "Cancel", () => closeOverlay(props().overlay)))
        .child(this.button(t, "download", this.starting ? "Starting…" : "Download", (_e, cx) => this.start(cx),
          { primary: true, enabled: Boolean(want && this.dest) && !this.starting && !this.listing })));
  }

  // MARK: Sidebar list

  initShelf(cx) {
    this.home = "";
    this.rows = [];
    this.meta = {};
    this.lastSeen = 0;
    this.refreshing = false;
    try { this.notified = new Set(JSON.parse(localStorage.getItem("transfers.notified") || "[]")); }
    catch { this.notified = new Set(); }
    if (checking()) return;
    cx.spawn(async (cx) => {
      this.home = await localHome().catch(() => "");
      for (;;) {
        await this.refresh(cx).catch(() => {});
        await cx.sleep(this.rows.some((r) => r.active) ? 1000 : 4000);
      }
    });
  }

  remember() {
    try { localStorage.setItem("transfers.notified", JSON.stringify([...this.notified].slice(-200))); } catch {}
  }

  async refresh(cx) {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const r = await exec("sh", ["-c", STATUS, "transfers", stateDir()], { timeout: 10000 });
      const rows = [];
      for (const line of r.stdout.split("\n")) {
        if (!line) continue;
        const [id, exit, alive, got, last, error] = line.split("\t");
        if (!this.meta[id]) {
          try { this.meta[id] = JSON.parse(await readTextFile(`${stateDir()}/${id}.json`)); } catch { continue; }
        }
        if (this.meta[id]?.id !== id || typeof this.meta[id].name !== "string") continue; // not one of ours
        const [code, ended] = (exit || "").trim().split(/\s+/);
        const current = last && !/xfer#/.test(last) ? Number(last.trim().split(/\s+/)[0]) || 0 : 0;
        rows.push({
          ...this.meta[id],
          active: alive === "1",
          exit: code === "" || code === undefined ? null : Number(code),
          ended: ended ? Number(ended) * 1000 : null,
          received: (Number(got) || 0) + current,
          speed: alive === "1" ? speedOf(last) : null,
          error: error || "",
        });
      }
      rows.sort((a, b) => b.started - a.started);
      for (const row of rows) {
        if (row.active || row.exit === null || this.notified.has(row.id)) continue;
        this.notified.add(row.id);
        this.remember();
        if (row.exit !== 143 && row.exit !== 20) this.announce(row);
      }
      this.rows = rows;
      const active = rows.filter((row) => row.active).length;
      if (active !== (Number(shared("transfers.active")) || 0)) setShared("transfers.active", active);
    } finally {
      this.refreshing = false;
      cx.notify();
    }
  }

  announce(row) {
    const took = row.ended ? " in " + duration(row.ended - row.started) : "";
    const show = { name: "layout.show", args: { id: "transfers" } };
    if (row.exit === 0 || row.exit === 24) {
      notify({ title: "Downloaded " + row.name, body: `${bytes(row.total ?? row.received)} from ${row.machine}${took}, in ${this.short(row.dest)}`, level: "success", action: show });
      playSound("done");
    } else {
      notify({ title: "Download failed: " + row.name, body: problem(row), level: "error", action: show });
      playSound("blocked");
    }
  }

  stop(row, cx) {
    exec("sh", ["-c", 'kill "$(cat "$1/$2.pid")" 2>/dev/null', "transfers", stateDir(), row.id])
      .finally(() => this.refresh(cx).catch(() => {}));
  }

  resume(row, cx) {
    this.notified.delete(row.id);
    this.remember();
    launch(row).finally(() => cx.spawn(async (cx) => { await cx.sleep(300); await this.refresh(cx).catch(() => {}); }));
  }

  // Forgets a download. A stopped single file also loses its partial copy.
  clear(row, cx) {
    const partial = !row.folder && row.exit !== 0 && row.exit !== 24 ? row.name : "";
    exec("sh", ["-c", 'cd "$1" && rm -f "$2.json" "$2.pid" "$2.log" "$2.exit"; '
      + 'if [ -n "$4" ]; then rm -f "$3/.rsync-partial/$4"; rmdir "$3/.rsync-partial" 2>/dev/null; fi; true',
      "transfers", stateDir(), row.id, row.dest, partial])
      .finally(() => cx.spawn(async (cx) => {
        delete this.meta[row.id];
        await this.refresh(cx).catch(() => {});
        if (!this.rows.length) run("layout.hide", { id: "transfers" });
      }));
  }

  link(t, id, label, action) {
    return div().id(id).flex_none().text_size(11.5).text_color(t.accent).cursor_pointer().on_click(action).child(label);
  }

  row(r, t) {
    const done = !r.active && (r.exit === 0 || r.exit === 24);
    const stopped = !r.active && (r.exit === null || r.exit === 143 || r.exit === 20);
    const failed = !r.active && !done && !stopped;
    const total = r.total || null;
    const pct = total ? Math.min(100, Math.floor((r.received / total) * 100)) : null;
    let detail;
    if (r.active) {
      const left = total && r.speed ? ((total - r.received) / r.speed) * 1000 : null;
      detail = [total ? `${bytes(r.received)} of ${bytes(total)}` : bytes(r.received),
        r.speed ? bytes(r.speed) + "/s" : r.received ? "" : "connecting…",
        left != null && left > 0 ? duration(left) + " left" : ""].filter(Boolean).join(" · ");
    } else if (done) {
      detail = [bytes(total ?? r.received), r.machine, r.ended ? duration(r.ended - r.started) : ""].filter(Boolean).join(" · ");
    } else if (stopped) {
      detail = `Stopped${pct != null ? " at " + pct + "%" : ""}`;
    } else {
      detail = problem(r);
    }
    const dot = r.active ? t.working : done ? t.done : failed ? t.ansi1 : t.dim;
    return v_flex().id(`tr-${r.id}`).px(16).py(5).gap(3)
      .child(h_flex().gap(8).items_center()
        .child(div().w(7).h(7).flex_none().rounded_full().bg(dot))
        .child(div().flex_1().min_w(0).truncate().child(r.name))
        .when(done, (el) => el.child(this.link(t, `tr-show-${r.id}`, "Show", () => { exec("open", ["-R", join(r.dest, r.name)]).catch(() => {}); })))
        .when(stopped || failed, (el) => el.child(this.link(t, `tr-resume-${r.id}`, "Resume", (_e, cx) => this.resume(r, cx))))
        .child(div().id(`tr-x-${r.id}`).flex_none().w(14).text_size(12).text_color(t.dim).cursor_pointer()
          .hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => (r.active ? this.stop(r, cx) : this.clear(r, cx)))
          .child("×")))
      .when(r.active, (el) => el.child(div().ml(15).h(3).rounded_full().bg(t.border)
        .child(div().h_full().rounded_full().bg(t.working).w(pct != null ? `${Math.max(pct, 1)}%` : "3%"))))
      .child(div().ml(15).truncate().text_size(11.5).text_color(failed ? t.ansi1 : t.dim).child(detail));
  }

  renderShelf(t, cx) {
    const changed = shared("transfers.changed");
    if (changed && changed > this.lastSeen) {
      this.lastSeen = changed;
      cx.spawn(async (cx) => this.refresh(cx).catch(() => {}));
    }
    const active = this.rows.filter((r) => r.active).length;
    const summary = active ? `${active} downloading` : this.rows.length ? "" : "";
    return v_flex().id("transfers").size_full().text_size(13)
      .child(h_flex().px(16).h(41).pt(14).pb(5).flex_none().items_center().gap(8)
        .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Transfers"))
        .child(div().flex_1().text_size(11).text_color(t.dim).child(summary))
        .child(div().id("transfers-new").text_size(13).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
          .on_click(() => run("mod.open", { name: "transfers" })).child("+")))
      .child(v_flex().id("transfers-list").flex_1().min_h(0).overflow_y_scrollbar().pb(6)
        .when(!this.rows.length, (el) => el.child(div().px(16).py(4).text_size(12).text_color(t.dim).child("No downloads. + starts one.")))
        .children(this.rows.map((r) => this.row(r, t))));
  }
}
