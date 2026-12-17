// Viewr: shows images and PDFs inside Herdr, beside the agent that made them.
// Opened by Cmd-click on a path (link.js), the palette, or a dropped file. Files on other
// machines are copied here first; everything is drawn from PNGs in data/viewr/cache.
import { View, div, image } from "gpui-kit";
import { h_flex, v_flex, v_virtual_list, Scrollbar } from "gpui-base";
import { appHome, checking, exec, focused, pickFiles, props, run, setShared, settings, shared, theme, window } from "herdr";
import { exists, mkdir } from "fs/promises";
import { copyRemote, hash, isHtml, locate, log, mb, openInBrowser, statFile } from "./remote.js";

const HELPER = "data/viewr/bin/viewr-render-1";
const CACHE = "data/viewr/cache";
const PAD = 16;
const GAP = 12;
const ZOOMS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2, 3, 4];
const MAX_REMOTE_BYTES = 80 * 1024 * 1024;

const isPdf = (file) => /\.pdf$/i.test(file || "");

export default class Viewr extends View {
  init(_props, cx) {
    const p = props() || {};
    this.slot = p.tab ?? focused()?.tab ?? null;
    this.lastSeen = shared("viewr.open")?.at ?? 0;
    this.generation = 0;
    this.width = 0;
    this.height = 0;
    this.zoom = 1;
    this.fitPage = false;
    this.ticks = 0;
    this.reset();
    if (checking()) return;
    cx.timer.every(250, (cx) => this.tick(cx));
    exec("find", [appHome() + "/" + CACHE, "-mindepth", "1", "-maxdepth", "1", "-mtime", "+3", "-exec", "rm", "-rf", "{}", "+"]).catch(() => {});
    if (p.file) this.open(p.file, p.machine ?? null, cx, false, p);
  }

  reset() {
    this.status = "empty"; // empty | loading | ready | error
    this.message = "";
    this.error = "";
    this.kind = null;
    this.pages = null;
    this.rendered = new Map();
    this.image = null;
    this.bucket = 0;
    this.visible = { start: 0, end: 1 };
    this.shownPage = 1;
    this.pumping = false;
    this.renderError = "";
  }

  // MARK: Opening

  // hint: {cwd, rel} when the clicked text was a relative path (see link.js).
  open(file, machine, cx, keepView = false, hint = null) {
    // A dropped or chosen page goes to the browser (Herdr has no web view); remote pages
    // come in through link.js. This pane keeps what it shows.
    if (isHtml(file) && !machine) { cx.spawn(async () => openInBrowser(file).catch(() => {})); return; }
    const generation = ++this.generation;
    const zoom = this.zoom, fitPage = this.fitPage, previous = keepView ? { pages: this.pages, rendered: this.rendered, image: this.image } : null;
    this.reset();
    if (!keepView) {
      this.requested = file;
      this.hint = hint?.cwd && hint?.rel ? { cwd: hint.cwd, rel: hint.rel } : null;
    }
    this.file = file;
    this.machine = machine || null;
    this.kind = isPdf(file) ? "pdf" : "image";
    if (keepView) { this.zoom = zoom; this.fitPage = fitPage; } else { this.zoom = 1; this.fitPage = false; }
    // While a changed file reloads, keep showing the last version instead of flashing.
    if (previous?.pages || previous?.image) Object.assign(this, previous, { status: "ready", rendered: previous.rendered, stale: true });
    else this.status = "loading";
    this.message = "Opening…";
    if (!keepView) log({ viewer: "open", file, machine: this.machine, hint: this.hint, slot: this.slot });
    cx.spawn(async (cx) => {
      try {
        await this.load(generation, cx);
        if (!keepView && generation === this.generation) log({ viewer: this.status, file: this.file, machine: this.machine });
      } catch (e) {
        if (generation !== this.generation) return;
        this.status = "error";
        this.error = String(e?.message || e).trim().slice(0, 400);
        log({ viewer: "failed", file: this.file, machine: this.machine, error: this.error });
      } finally {
        if (generation === this.generation) { this.stale = false; cx.notify(); }
      }
    });
    cx.notify();
  }

  async helper(cx) {
    const bin = appHome() + "/" + HELPER;
    if (await exists(bin)) return bin;
    this.message = "Setting up the PDF renderer (first run only, about a minute)…";
    cx.notify();
    await mkdir(appHome() + "/data/viewr/bin", { recursive: true });
    const r = await exec("swiftc", ["-O", "-o", bin, appHome() + "/mods/viewr/render.swift"], { timeout: 600000 });
    if (r.code !== 0) throw new Error("Could not build the renderer (needs Xcode Command Line Tools: xcode-select --install).\n" + r.stderr.slice(-300));
    return bin;
  }

  async fetchRemote(info, dir, generation, cx) {
    const ext = (info.resolved.match(/\.([A-Za-z0-9]+)$/)?.[1] || "bin").toLowerCase();
    const local = dir + "/source." + ext;
    if (await exists(local)) return local;
    if (info.size > MAX_REMOTE_BYTES) throw new Error(`This file is ${mb(info.size)}; Viewr copies at most ${mb(MAX_REMOTE_BYTES)} from ${this.machine}.`);
    const done = await copyRemote(this.machine, info.resolved, info.size, local, {
      keepGoing: () => generation === this.generation,
      progress: (copied, total) => { this.message = `Copying from ${this.machine}… ${mb(copied)} of ${mb(total)}`; cx.notify(); },
    });
    return done ? local : null;
  }

  async load(generation, cx) {
    const bin = await this.helper(cx);
    const hint = this.hint || {};
    const info = await locate({ file: this.file, machine: this.machine, cwd: hint.cwd, rel: hint.rel }, () => {
      this.message = `Looking for ${hint.rel} in ${hint.cwd}…`;
      cx.notify();
    });
    if (generation !== this.generation) return;
    this.file = info.resolved;
    this.stamp = info.stamp;
    const key = hash(JSON.stringify([this.machine, info.resolved, info.stamp]));
    const dir = appHome() + "/" + CACHE + "/" + key;
    await mkdir(dir, { recursive: true });
    const source = this.machine ? await this.fetchRemote(info, dir, generation, cx) : info.resolved;
    if (!source || generation !== this.generation) return;
    this.source = source;
    this.dir = dir;
    this.rel = CACHE + "/" + key;
    this.message = "Rendering…";
    cx.notify();
    if (this.kind === "pdf") {
      const r = await exec(bin, ["info", source], { timeout: 60000 });
      if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || "Could not read this PDF");
      if (generation !== this.generation) return;
      const pages = JSON.parse(r.stdout).pages.map(([w, h]) => ({ w, h }));
      if (!pages.length) throw new Error("This PDF has no pages");
      if (!this.stale || this.pages?.length !== pages.length) this.rendered = new Map();
      this.pages = pages;
      this.renderError = "";
      this.status = "ready";
      this.pumpKey = key;
      if (this.stale) this.rendered = new Map([...this.rendered].map(([n, p]) => [n, { ...p, old: true }]));
      this.pump(cx);
    } else {
      const r = await exec(bin, ["image", source, dir], { timeout: 60000 });
      if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || "Could not read this image");
      if (generation !== this.generation) return;
      const img = JSON.parse(r.stdout);
      this.image = { path: this.rel + "/" + img.file, width: img.width, height: img.height, svg: /\.svg$/.test(img.file) };
      this.status = "ready";
    }
  }

  // MARK: PDF pages, rendered lazily around what's on screen

  targetBucket() {
    const physical = this.pageWidth(this.pages?.[0] || { w: 1, h: 1 }) * (Number(settings().zoom) || 1) * 2;
    return Math.min(3200, Math.max(800, Math.ceil(physical / 400) * 400));
  }

  nextPages() {
    const n = this.pages.length;
    const want = [];
    for (let i = Math.max(0, this.visible.start - 1); i < Math.min(n, this.visible.end + 2); i++) want.push(i + 1);
    for (let i = 1; i <= Math.min(n, 6); i++) want.push(i);
    const first = want.find((page) => { const r = this.rendered.get(page); return !r || r.old || r.bucket < this.bucket; });
    if (!first) return null;
    let last = first;
    while (last < n && last - first < 2 && want.includes(last + 1)) last++;
    return { first, last };
  }

  pump(cx) {
    if (this.pumping || this.kind !== "pdf" || this.status !== "ready" || !this.pages || this.renderError || !this.width) return;
    this.bucket = Math.max(this.bucket, this.targetBucket());
    const next = this.nextPages();
    if (!next) return;
    this.pumping = true;
    const generation = this.generation, bucket = this.bucket;
    cx.spawn(async (cx) => {
      try {
        const r = await exec(appHome() + "/" + HELPER, ["pdf", this.source, this.dir, String(bucket), String(next.first), String(next.last)], { timeout: 120000 });
        if (generation !== this.generation) return;
        if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || "Could not render page " + next.first);
        for (const p of JSON.parse(r.stdout)) this.rendered.set(p.page, { path: this.rel + "/" + p.file, bucket });
      } catch (e) {
        if (generation === this.generation) this.renderError = String(e?.message || e).slice(0, 300);
      } finally {
        if (generation === this.generation) { this.pumping = false; cx.notify(); this.pump(cx); }
      }
    });
  }

  // MARK: Watching

  tick(cx) {
    this.ticks++;
    if (this.status === "ready" && this.kind === "pdf") {
      this.pump(cx);
      const page = Math.min(this.pages.length, this.visible.start + 1);
      if (page !== this.shownPage) { this.shownPage = page; cx.notify(); }
    }
    const every = this.machine ? 20 : 6; // 5 s remote, 1.5 s local
    if (!this.file || this.status === "loading" || this.watching || this.ticks % every || !window()?.visible) return;
    this.watching = true;
    const generation = this.generation, file = this.file, machine = this.machine;
    cx.spawn(async (cx) => {
      try {
        const info = await statFile(file, machine);
        if (generation === this.generation && info.stamp !== this.stamp) this.open(file, machine, cx, this.status === "ready");
      } catch {}
      finally { this.watching = false; }
    });
  }

  // MARK: Layout

  availW() { return Math.max(160, this.width / (Number(settings().zoom) || 1)); }
  availH() { return Math.max(160, this.height / (Number(settings().zoom) || 1) - 44); }

  pageWidth(page) {
    const fit = this.availW() - 2 * PAD;
    const base = this.fitPage ? Math.min(fit, (this.availH() - 2 * PAD) * page.w / page.h) : fit;
    return Math.max(40, base * this.zoom);
  }

  imageSize() {
    const img = this.image;
    const scale = Math.min((this.availW() - 2 * PAD) / img.width, (this.availH() - 2 * PAD) / img.height);
    const fit = img.svg ? scale : Math.min(scale, 1); // fit never blows small pictures up past 1:1
    const w = Math.max(8, img.width * fit * this.zoom);
    return { w, h: w * img.height / img.width };
  }

  setZoom(direction, cx) {
    if (direction === 0) { this.zoom = 1; cx.notify(); return; }
    const i = ZOOMS.findIndex((z) => z >= this.zoom - 0.001);
    const next = direction > 0 ? ZOOMS[Math.min(ZOOMS.length - 1, (ZOOMS[i] > this.zoom + 0.001 ? i : i + 1))] : ZOOMS[Math.max(0, i - 1)];
    this.zoom = next;
    cx.notify();
  }

  // MARK: Drawing

  render(cx) {
    const msg = shared("viewr.open");
    if (msg && msg.at > this.lastSeen && msg.tab && msg.tab === this.slot) {
      this.lastSeen = msg.at;
      log({ viewer: "message", file: msg.file, machine: msg.machine, requested: this.requested, status: this.status });
      if (msg.file !== this.requested || (msg.machine ?? null) !== this.machine || this.status === "error") {
        cx.spawn(async (cx) => this.open(msg.file, msg.machine ?? null, cx, false, msg));
      }
    }
    const t = theme();
    return v_flex().id("viewr").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .on_size_change((size, cx) => {
        if (this.width !== size.width || this.height !== size.height) { this.width = size.width; this.height = size.height; cx.notify(); }
      })
      .on_drop((event, cx) => { if (event.paths?.length) this.open(event.paths[0], null, cx); })
      .child(this.toolbar(t))
      .child(div().flex_1().min_h(0).relative().child(this.body(t)));
  }

  button(t, id, label, action, { active = false, enabled = true, title } = {}) {
    return div().id(id).h(26).px(8).rounded(5).flex().items_center().text_size(12)
      .bg(active ? t.accent : t.raised).text_color(active ? t.accent_foreground : enabled ? t.foreground : t.dim)
      .when(enabled, (el) => el.cursor_pointer().hover((s) => s.bg(active ? t.accent : t.hover)).on_click(action))
      .child(label);
  }

  toolbar(t) {
    const name = this.file ? this.file.split("/").pop() : "Viewr";
    const ready = this.status === "ready";
    const detail = !ready ? ""
      : this.kind === "pdf" ? `${this.shownPage} / ${this.pages.length}`
      : `${this.image.width} × ${this.image.height}`;
    return h_flex().h(44).flex_shrink_0().px(10).gap(6).items_center().border_b(1).border_color(t.border).bg(t.surface)
      .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().child(name))
      .when(Boolean(this.machine), (el) => el.child(div().px(6).py(2).rounded(4).bg(t.raised).text_size(10).text_color(t.muted).child(this.machine)))
      .when(ready, (el) => el
        .child(div().text_size(11).text_color(t.muted).child(detail))
        .child(this.button(t, "zoom-out", "−", (_e, cx) => this.setZoom(-1, cx)))
        .child(this.button(t, "zoom-fit", this.zoom === 1 ? "Fit" : Math.round(this.zoom * 100) + "%", (_e, cx) => this.setZoom(0, cx)))
        .child(this.button(t, "zoom-in", "+", (_e, cx) => this.setZoom(1, cx)))
        .when(this.kind === "pdf", (el) => el.child(this.button(t, "fit-page", "Page", (_e, cx) => { this.fitPage = !this.fitPage; this.zoom = 1; cx.notify(); }, { active: this.fitPage }))))
      .when(Boolean(this.file), (el) => el
        .child(this.button(t, "reload", "↻", (_e, cx) => this.open(this.file, this.machine, cx, this.status === "ready")))
        .child(this.button(t, "external", "Open ↗", () => { exec("open", [this.source || this.file]).catch(() => {}); }, { enabled: Boolean(this.source) }))
        .when(Boolean(this.machine), (el) => el.child(this.button(t, "download", "Download", () => {
          setShared("transfers.request", { machine: this.machine, path: this.file, at: Date.now() });
          run("mod.open", { name: "transfers" });
        }))))
      .child(this.button(t, "choose", "…", (_e, cx) => this.choose(cx)));
  }

  choose(cx) {
    cx.spawn(async (cx) => {
      const files = await pickFiles({ prompt: "View" }).catch(() => null);
      if (files?.length) this.open(files[0], null, cx);
    });
  }

  body(t) {
    if (this.status === "empty") {
      return v_flex().size_full().items_center().justify_center().gap(10).p(24)
        .child(div().text_size(30).text_color(t.accent).child("◧"))
        .child(div().text_size(16).font_semibold().child("Images and PDFs"))
        .child(div().text_size(12).text_color(t.muted).child("⌘-click a .png, .jpg or .pdf path in any terminal"))
        .child(div().text_size(12).text_color(t.muted).child(".html pages open in your browser"))
        .child(div().text_size(12).text_color(t.dim).child("or drop a file here"))
        .child(div().mt(6).child(this.button(t, "choose-empty", "Choose a file…", (_e, cx) => this.choose(cx), { active: true })));
    }
    if (this.status === "loading") {
      return v_flex().size_full().items_center().justify_center().gap(8)
        .child(div().text_size(13).text_color(t.muted).child(this.message || "Opening…"))
        .child(div().text_size(11).text_color(t.dim).child(this.file || ""));
    }
    if (this.status === "error") {
      return v_flex().size_full().items_center().justify_center().gap(10).p(24)
        .child(div().max_w(520).p(12).rounded(6).bg(t.raised).text_size(12).text_color(t.blocked).child(this.error))
        .child(div().text_size(11).text_color(t.dim).child(this.file || ""))
        .child(this.button(t, "retry", "Try again", (_e, cx) => this.open(this.file, this.machine, cx)));
    }
    return this.kind === "pdf" ? this.pdf(t) : this.picture(t);
  }

  picture(t) {
    const { w, h } = this.imageSize();
    const innerW = Math.max(this.availW(), w + 2 * PAD), innerH = Math.max(this.availH(), h + 2 * PAD);
    return div().id("picture").size_full().overflow_scroll().bg(t.raised)
      .child(div().w(innerW).h(innerH).flex().items_center().justify_center()
        .child(image(this.image.path).w(w).h(h)));
  }

  pdf(t) {
    const pages = this.pages;
    const widths = pages.map((p) => this.pageWidth(p));
    const heights = pages.map((p, i) => widths[i] * p.h / p.w + GAP);
    const innerW = Math.max(this.availW(), Math.max(...widths) + 2 * PAD);
    const listH = this.availH();
    const list = v_virtual_list("pages", pages.length, heights, (i) => "p" + (i + 1), (range) => {
      this.visible = range;
      const rows = [];
      for (let i = range.start; i < range.end; i++) {
        const r = this.rendered.get(i + 1);
        const w = widths[i], h = heights[i] - GAP;
        rows.push(h_flex().w_full().h(heights[i]).justify_center()
          .child(div().w(w).h(h).bg("#ffffff").border_1().border_color(t.border).shadow_sm()
            .child(r
              ? image(r.path).size_full()
              : div().size_full().flex().items_center().justify_center()
                .child(div().text_size(12).text_color("#9a9a9a").child("Page " + (i + 1))))));
      }
      return rows;
    });
    const column = v_flex().relative().w(innerW).h(listH).pt(PAD)
      .child(list)
      .child(Scrollbar.vertical("pages").absolute().inset_0());
    return v_flex().size_full().bg(t.raised)
      .when(Boolean(this.renderError), (el) => el.child(div().mx(PAD).mt(8).p(8).rounded(6).bg(t.raised).text_size(12).text_color(t.blocked).child(this.renderError)))
      .child(innerW > this.availW() + 1
        ? div().id("pdf-wide").flex_1().min_h(0).overflow_x_scroll().child(column)
        : div().flex_1().min_h(0).child(column));
  }
}
