// A row of switches for the sidebar's sections (Spaces, Agents, Jobs, Transfers): click one to
// show or hide it. Herdr keeps the choice (layout.toggle is a saved click), and layout() reports
// it, so the row always matches what's on screen. Sections the layout doesn't have are left out.
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout, run, shared, theme } from "herdr";

const SECTIONS = [
  { id: "spaces", label: "Spaces" },
  { id: "agents", label: "Agents" },
  { id: "jobs", label: "Jobs" },
  { id: "transfers", label: "Transfers" },
];

function find(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const hit = find(child, id);
    if (hit) return hit;
  }
  return null;
}

export default class Sections extends View {
  init(_props, cx) {}

  toggle(id, cx) {
    run("layout.toggle", { id });
    cx.notify();
    cx.spawn(async (cx) => { await cx.sleep(150); cx.notify(); }); // in case the layout settles a frame later
  }

  render(cx) {
    const t = theme(), root = layout()?.root ?? layout();
    const downloading = Number(shared("transfers.active")) || 0;
    const present = SECTIONS.map((s) => ({ ...s, node: find(root, s.id) })).filter((s) => s.node);
    return h_flex().id("sections").size_full().px(12).gap(4).items_center()
      .children(present.map((s) => {
        const shown = !s.node.hidden;
        const label = s.id === "transfers" && downloading ? `${s.label} ${downloading}` : s.label;
        return div().id(`section-${s.id}`).flex_1().min_w(0).h(24).px(4).rounded(6).flex().items_center().justify_center()
          .text_size(11.5).cursor_pointer().border_1()
          .bg(shown ? t.raised : t.background).border_color(shown ? t.raised : t.border)
          .text_color(shown ? t.foreground : t.dim)
          .hover((x) => x.bg(t.hover))
          .on_click((_e, cx) => this.toggle(s.id, cx))
          .child(div().min_w(0).truncate().child(label));
      }));
  }
}
