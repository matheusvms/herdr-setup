// Jobs: your SLURM jobs on every connected machine, listed in the sidebar.
// Asks squeue once a minute (or when you click ↻). When a job leaves the queue it asks sacct
// how it ended, posts a notification and plays a sound. Clicking a job, or the notification,
// opens its log.
// With props {machine, job, name, log} this mod is that log view instead: the end of the log,
// re-read every 5 s while the job runs, kept scrolled to the bottom unless you scroll up.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { checking, exec, focused, machines, notify, playSound, props, run, settings, theme } from "herdr";

const POLL_MS = 60000;
const LOG_MS = 5000;
const LOG_LINES = 400;
const NOTIFY_MAX = 4; // per machine per poll; more become one summary
const STORE = "jobs.known";

const FIELDS = ["JobID", "ArrayJobID", "ArrayTaskID", "Name", "State", "TimeUsed", "TimeLimit", "ReasonList", "Partition", "STDOUT", "WorkDir"];
// Exit 127: no SLURM on that machine (it's then left out of the list).
const QUEUE = 'command -v squeue >/dev/null 2>&1 || exit 127; id -un; squeue -u "$(id -un)" -h -O "'
  + FIELDS.map((f) => f + ":|").join(",") + '"';
const ENDED = 'command -v sacct >/dev/null 2>&1 || exit 127; sacct -n -X -P -o JobID,State,ExitCode,Elapsed -j "$1"';
const STATE = 'squeue -h -j "$1" -o %T 2>/dev/null; true';
const TAIL = '[ -r "$1" ] || { echo "No log file at $1 yet." >&2; exit 2; }; tail -n "$2" "$1"';

const ENDINGS = {
  COMPLETED: ["finished", "success"],
  FAILED: ["failed", "error"],
  TIMEOUT: ["ran out of time", "error"],
  OUT_OF_MEMORY: ["ran out of memory", "error"],
  NODE_FAIL: ["failed: a node went down", "error"],
  BOOT_FAIL: ["failed to start", "error"],
  DEADLINE: ["missed its deadline", "error"],
  CANCELLED: ["was cancelled", "warning"],
  PREEMPTED: ["was preempted", "warning"],
};
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const where = (machine, timeout) => (machine ? { on: machine, timeout } : { timeout });
const label = (machine) => machine ?? "this Mac";
const keyOf = (machine) => machine ?? "";
const firstLine = (s) => String(s || "").trim().split("\n").pop().slice(0, 160);
const failed = (e) => ({ code: -1, stdout: "", stderr: String(e?.message || e) });

function load() {
  try { return JSON.parse(localStorage.getItem(STORE) || "{}") || {}; } catch { return {}; }
}
function save(known) {
  try { localStorage.setItem(STORE, JSON.stringify(known)); } catch {}
}

// "1-02:03:04" → "1d 2h", "10:40:16" → "10h 40m", "0:53" → "53s".
function short(t) {
  const m = String(t || "").match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return String(t || "").toLowerCase();
  const [d, h, min, s] = [m[1], m[2], m[3], m[4]].map((x) => Number(x || 0));
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${min}m`;
  if (min) return `${min}m`;
  return `${s}s`;
}

// squeue prints the --output pattern (%x_%j.log); fill in what we know.
function logPath(pattern, workdir, j) {
  if (!pattern || pattern === "(null)" || pattern === "N/A") return null;
  const node = j.node.match(/^[\w.-]+(?![\w.[-])/)?.[0] ?? "";
  let p = pattern.replace(/%(\d*)([%jxuAaNs])/g, (_, pad, k) => {
    if (k === "%") return "%";
    const v = String({ j: j.id, x: j.name, u: j.user, A: j.arrayId || j.id, a: j.task, N: node, s: "batch" }[k] ?? "");
    return pad ? v.padStart(Number(pad), "0") : v;
  });
  if (!p.startsWith("/") && workdir) p = workdir.replace(/\/+$/, "") + "/" + p;
  return p;
}

function parseQueue(stdout) {
  const [user = "", ...lines] = stdout.split("\n");
  const jobs = [];
  for (const line of lines) {
    const f = line.split("|").map((s) => s.trim());
    if (f.length < FIELDS.length) continue;
    const [id, arrayId, task, name, state, used, limit, reason, partition, out, workdir] = f;
    const array = task && task !== "N/A";
    const shown = array ? `${arrayId}_${task}` : id;
    jobs.push({ id, shown, name, state, used, limit, reason, partition,
      log: logPath(out, workdir, { id, arrayId, task: array ? task : "", name, user: user.trim(), node: reason }) });
  }
  const rank = (j) => (j.state === "RUNNING" ? 0 : j.state === "PENDING" ? 2 : 1);
  return jobs.sort((a, b) => rank(a) - rank(b));
}

export default class Jobs extends View {
  init(_props, cx) {
    const p = props();
    if (p?.log !== undefined) return this.initLog(p, cx);
    this.groups = {}; // machine key → { machine, jobs, error, offline }
    this.known = load(); // machine key → { shown: { name, log } }: the queue at the last look
    this.busy = false;
    this.at = 0;
    if (checking()) return;
    this.poll(cx);
    cx.timer.every(POLL_MS, (cx) => this.poll(cx));
  }

  // MARK: The list

  poll(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const all = machines();
      await Promise.all(all.filter((m) => m.layout !== "unavailable").map((m) => this.pollMachine(m.name)));
      for (const m of all) {
        const g = this.groups[keyOf(m.name)];
        if (g) g.offline = m.layout === "unavailable";
      }
      save(this.known);
      this.busy = false;
      this.at = Date.now();
      cx.notify();
    });
  }

  async pollMachine(machine) {
    const k = keyOf(machine);
    const r = await exec("sh", ["-c", QUEUE], where(machine, 25000)).catch(failed);
    if (r.code === 127) { delete this.groups[k]; return; }
    if (r.code !== 0) {
      this.groups[k] = { machine, jobs: this.groups[k]?.jobs ?? [], error: firstLine(r.stderr) || "squeue failed" };
      return;
    }
    const jobs = parseQueue(r.stdout);
    this.groups[k] = { machine, jobs, error: "" };
    const before = this.known[k];
    const now = Object.fromEntries(jobs.map((j) => [j.shown, { name: j.name, log: j.log }]));
    this.known[k] = now;
    if (!before) return; // first look at this machine: nothing to compare with
    // A waiting array's "123_[4-9]" row changes as tasks start; that isn't an ending.
    const gone = Object.entries(before).filter(([shown]) => !now[shown] && !shown.includes("["));
    for (const [shown, job] of gone.slice(0, NOTIFY_MAX)) await this.ended(machine, shown, job);
    if (gone.length > NOTIFY_MAX)
      notify({ title: `${gone.length - NOTIFY_MAX} more jobs left the queue on ${label(machine)}`, level: "info" });
  }

  async ended(machine, shown, job) {
    const r = await exec("sh", ["-c", ENDED, "jobs", shown], where(machine, 20000)).catch(failed);
    const [, state = "", exit = "", elapsed = ""] = (r.code === 0 ? r.stdout.trim().split("\n")[0] || "" : "").split("|");
    const word = state.split(" ")[0];
    const [verb, level] = ENDINGS[word] ?? (word ? [word.toLowerCase().replace(/_/g, " "), "info"] : ["left the queue", "info"]);
    let last = "";
    if (job.log) {
      const t = await exec("sh", ["-c", TAIL, "jobs", job.log, "3"], where(machine, 15000)).catch(failed);
      // Progress bars rewrite their line with \r: keep what was on screen last.
      if (t.code === 0) last = t.stdout.split("\n").map((l) => (l.split("\r").filter(Boolean).pop() ?? "").trim()).filter(Boolean).pop() ?? "";
    }
    const facts = [`${label(machine)} · ${shown}`, elapsed && "after " + short(elapsed), exit && exit !== "0:0" && "exit " + exit];
    notify({
      title: `${job.name} ${verb}`,
      body: facts.filter(Boolean).join(" · ") + (last ? "\n" + last.slice(-160) : ""),
      level,
      ...(job.log ? { action: { name: "pane.split", args: { direction: "right", mod: "jobs", props: { machine, job: shown, name: job.name, log: job.log } } } } : {}),
    });
    playSound(level === "error" ? "blocked" : "done");
  }

  openLog(machine, j) {
    if (!j.log) {
      notify({ title: "No log file", body: `${j.name} (${j.shown}) doesn't write one; it may be an interactive job.`, level: "info" });
      return;
    }
    const p = { machine, job: j.shown, name: j.name, log: j.log };
    if (focused()?.pane) run("pane.split", { direction: "right", mod: "jobs", props: p });
    else run("tab.new", { mod: "jobs", props: p });
  }

  render(cx) {
    if (this.log) return this.renderLog(cx);
    const t = theme();
    const groups = Object.values(this.groups).sort((a, b) => label(a.machine).localeCompare(label(b.machine)));
    const jobs = groups.flatMap((g) => g.jobs);
    const running = jobs.filter((j) => j.state === "RUNNING").length;
    const waiting = jobs.filter((j) => j.state === "PENDING").length;
    const summary = [running && `${running} running`, waiting && `${waiting} waiting`].filter(Boolean).join(" · ");
    return v_flex().id("jobs").size_full().text_size(13)
      .child(h_flex().px(16).h(41).pt(14).pb(5).flex_none().items_center().gap(8)
        .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Jobs"))
        .child(div().flex_1().text_size(11).text_color(t.dim).child(summary))
        .child(this.busy
          ? div().text_size(12).text_color(t.dim).frames(SPIN, 90)
          : div().id("jobs-refresh").text_size(12).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => this.poll(cx)).child("↻")))
      .child(v_flex().id("jobs-list").flex_1().min_h(0).overflow_y_scrollbar().pb(6)
        .when(!groups.length, (el) => el.child(div().px(16).py(4).text_size(12).text_color(t.dim)
          .child(this.busy && !this.at ? "Looking for SLURM jobs…" : "No SLURM on your connected machines.")))
        .children(groups.flatMap((g) => [
          h_flex().px(16).pt(6).pb(2).gap(6).text_size(11).text_color(t.dim)
            .child(div().font_medium().child(label(g.machine)))
            .child(div().min_w(0).truncate().child(g.offline ? "offline" : g.error ? g.error : g.jobs.length ? "" : "no jobs")),
          ...g.jobs.map((j) => this.row(g.machine, j, t)),
        ])));
  }

  row(machine, j, t) {
    const running = j.state === "RUNNING";
    const pending = j.state === "PENDING";
    const why = j.reason.replace(/^\((.*)\)$/, "$1");
    const right = running ? short(j.used) : pending ? "waiting" : j.state.toLowerCase();
    const detail = running ? [j.partition, why, short(j.limit) + " limit"] : [j.partition, pending ? why : ""];
    const dot = div().flex_none().size(7).rounded_full();
    return v_flex().id(`job-${keyOf(machine)}-${j.shown}`).px(16).py(3).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click(() => this.openLog(machine, j))
      .child(h_flex().gap(8).items_center()
        .child(running ? dot.bg(t.working) : pending ? dot.border_1().border_color(t.dim) : dot.bg(t.done))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(j.name))
        .child(div().flex_none().text_size(11).text_color(running ? t.muted : t.dim).child(right)))
      .child(div().pl(15).text_size(11).text_color(t.dim).truncate().child(detail.filter(Boolean).join(" · ")));
  }

  // MARK: The log view

  initLog(p, cx) {
    this.log = p;
    this.lines = [];
    this.error = "";
    this.state = "";
    this.fetching = false;
    this.live = true;
    this.scroll = ScrollHandle.new();
    if (checking()) return;
    this.loadLog(cx);
    cx.timer.every(LOG_MS, (cx) => { if (this.live) this.loadLog(cx); });
  }

  atEnd() {
    const c = this.scroll.content_size().height;
    return c <= 0 || this.scroll.offset().y + this.scroll.viewport_size().height >= c - 4;
  }

  loadLog(cx) {
    if (this.fetching) return;
    this.fetching = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const { machine, log, job } = this.log;
      const follow = this.atEnd();
      const [t, q] = await Promise.all([
        exec("sh", ["-c", TAIL, "jobs", log, String(LOG_LINES)], where(machine, 20000)).catch(failed),
        exec("sh", ["-c", STATE, "jobs", job], where(machine, 20000)).catch(failed),
      ]);
      this.fetching = false;
      if (q.code === 0) this.state = q.stdout.trim().split("\n")[0] || "ended";
      if (t.code === 0) {
        this.lines = t.stdout.split("\n").map((l) => l.split("\r").filter(Boolean).pop() ?? "");
        if (this.lines.at(-1) === "") this.lines.pop();
        this.error = "";
      } else {
        this.error = firstLine(t.stderr) || "Couldn't read the log.";
      }
      if (this.state === "ended") this.live = false; // that read was the last one needed
      if (follow && this.lines.length) this.scroll.scroll_to_item(this.lines.length - 1);
      cx.notify();
    });
  }

  renderLog(cx) {
    const t = theme();
    const p = this.log;
    const state = this.state ? this.state.toLowerCase() : "";
    return v_flex().id("job-log").size_full().bg(t.background).text_size(13)
      .child(h_flex().flex_none().h(34).px(12).gap(8).items_center().border_b_1().border_color(t.border)
        .child(div().min_w(0).truncate().font_semibold().text_color(t.foreground).child(p.name || p.job))
        .child(div().flex_none().text_size(12).text_color(state === "running" ? t.working : t.dim)
          .child([label(p.machine), p.job, state].filter(Boolean).join(" · ")))
        .child(div().flex_1())
        .child(this.fetching
          ? div().text_color(t.dim).frames(SPIN, 90)
          : div().id("log-reload").text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
            .on_click((_e, cx) => { this.live = true; this.loadLog(cx); }).child("↻")))
      .child(div().flex_none().px(12).py(4).text_size(11).text_color(t.dim).truncate().child(p.log))
      .child(this.error && !this.lines.length
        ? div().p(12).text_color(t.muted).child(this.error)
        : v_flex().id("log-lines").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).px(12).pb(8)
          .font_family(settings().font_family ?? "JetBrains Mono").text_size(12).text_color(t.foreground)
          .children(this.lines.map((l) => div().child(l || " "))));
  }
}
