// Dictate: talk instead of typing. Cmd-Shift-M opens this dialog and records the microphone;
// Cmd-Shift-M or Enter again turns the speech into text and pastes it into the terminal you were
// in, without pressing Enter, so you can read it before sending. Esc cancels.
// Speech becomes text on this Mac (whisper.cpp via dictate.sh); nothing is sent anywhere.
// data/dictate/words.txt: words to expect, and "heard => meant" fixes.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { appHome, checking, closeOverlay, exec, focused, nextCommand, notify, props, readTextFile, run, theme } from "herdr";

const KEY = "⌘⇧M";

export default class Dictate extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.state = "listening"; // listening → working → (closed) | failed
    this.seconds = 0;
    this.problem = "";
    this.terminal = focused()?.terminal ?? null;
    if (checking()) return;
    this.dir = appHome() + "/data/dictate";
    this.script = appHome() + "/mods/dictate/dictate.sh";

    this.recording = this.sh("record", 330000);
    cx.spawn(async (cx) => {
      const r = await this.recording;
      if (this.state !== "listening") return; // we stopped it
      if (r.code === 0) return this.finish(cx); // the 5-minute limit
      this.fail(cx, micProblem(r.stderr));
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "finish") this.finish(cx);
      }
    });
    cx.timer.every(1000, (cx) => {
      if (this.state !== "listening") return;
      this.seconds++;
      cx.notify();
    });
  }

  sh(step, timeout = 60000) {
    return exec("sh", [this.script, this.dir, step], { timeout })
      .catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message || e) }));
  }

  finish(cx) {
    if (this.state !== "listening") return;
    this.state = "working";
    cx.notify();
    cx.spawn(async (cx) => {
      await this.sh("stop");
      await this.recording;
      const r = await this.sh("text", 120000);
      if (this.state !== "working") return; // cancelled meanwhile
      if (r.code !== 0)return this.fail(cx, r.stderr.trim() || "Speech recognition failed.");
      const text = await cleanUp(r.stdout, this.dir);
      if (!text) return this.fail(cx, "No speech was heard. Check the microphone in System Settings → Sound → Input.");
      await this.paste(text);
    });
  }

  // Herdr has no "type this" command, so: copy, paste into the terminal, then put back what the
  // clipboard held before (unless something else was copied in the meantime).
  async paste(text) {
    const utf8 = 'export LANG=en_US.UTF-8; ';
    const before = await exec("sh", ["-c", utf8 + "pbpaste"]).catch(() => null);
    await exec("sh", ["-c", utf8 + 'printf %s "$1" | pbcopy', "dictate", text]);
    if (before?.code === 0 && before.stdout && before.stdout.length < 500000)
      exec("sh", ["-c", utf8 + 'sleep 2; [ "$(pbpaste)" = "$1" ] && printf %s "$2" | pbcopy', "dictate", text, before.stdout])
        .catch(() => {});
    this.state = "done";
    closeOverlay(props().overlay);
    if (this.terminal) run("pane.focus", { terminal: this.terminal });
    run("terminal.paste");
  }

  fail(cx, problem) {
    this.state = "failed";
    this.problem = problem;
    cx.notify();
  }

  cancel() {
    if (this.state === "listening" || this.state === "working") this.state = "cancelled";
    closeOverlay(props().overlay);
  }

  async close() {
    if (this.state !== "done" && !checking()) await this.sh("cancel", 3000);
  }

  render(cx) {
    const t = theme();
    const clock = `${Math.floor(this.seconds / 60)}:${String(this.seconds % 60).padStart(2, "0")}`;
    const head = {
      listening: [div().size(10).rounded_full().bg("#e5484d").loop("opacity", { from: 0.3, to: 1, period: 1200 }), "Listening…", clock],
      working: [div().w(12).text_color(t.accent).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90), "Writing it down…", ""],
      failed: [div().text_color(t.blocked).child("⚠"), "Dictation didn't work", ""],
    }[this.state] ?? [div(), "", ""];
    const help = {
      listening: `Talk, then press ${KEY} or Enter to paste it. Esc cancels.`,
      working: "Turning your speech into text on this Mac.",
      failed: this.problem,
    }[this.state] ?? "";
    return v_flex()
      .id("dictate")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.keystroke === "enter" || e.keystroke === "cmd-shift-m") this.finish(cx);
        else if (e.keystroke === "escape") this.cancel();
        else return;
        cx.stop_propagation();
      })
      .size_full()
      .p(18)
      .gap(10)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .child(h_flex().items_center().gap(10)
        .child(head[0])
        .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child(head[1]))
        .child(div().text_color(t.dim).child(head[2])))
      .child(div().flex_1().min_h(0).overflow_y_scrollbar().text_color(t.muted).child(help))
      .child(h_flex().justify_end().text_size(11).text_color(t.dim)
        .child(this.state === "failed" ? "Esc closes" : "On this Mac only"));
  }
}

function micProblem(stderr) {
  const s = String(stderr || "").trim();
  if (/Input\/output error|not authorized|permission|denied|Audio device not found|no such/i.test(s) || !s)
    return "Herdr can't use the microphone. Allow Herdr (and Herdr Core) in System Settings → Privacy & Security → Microphone, then try again."
      + (s ? `\n(${s.split("\n").pop()})` : "");
  return s;
}

// One line of text: Whisper's markers dropped, words.txt fixes applied.
async function cleanUp(raw, dir) {
  let text = String(raw || "")
    .replace(/\[[^\]]*\]|\((?:silence|music|inaudible|blank[^)]*)\)/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const words = await readTextFile(dir + "/words.txt").catch(() => null);
  for (const line of String(words || "").split("\n")) {
    const m = line.match(/^\s*([^#].*?)\s*=>\s*(.*?)\s*$/);
    if (!m || !m[1]) continue;
    const heard = m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`(^|[^\\p{L}\\p{N}])${heard}(?=$|[^\\p{L}\\p{N}])`, "giu"), (_, pre) => pre + m[2]);
  }
  return text;
}
