import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  MENU_LOOK,
  displayLabel,
  formatAccelerator,
  layoutMenu,
  layoutSubmenu,
  menuLabelKey,
  parseMenuLabels,
  pickRoute,
  resolveMenuPath,
  rendererMenuName,
  rowAt,
} from "../src/menu-layout.js";
import { menuPanelsAt, menusAt, planMenus, withMenuPicks } from "../src/compositor/menus.js";
import { planRender } from "../src/compositor/render.js";
import { decodeManifest } from "../src/schema/manifest.js";
import type { MenuItemInfo, RecordedEvent } from "../src/types.js";
import { manifest } from "./helpers.js";

const item = (label: string, more: Partial<MenuItemInfo> = {}): MenuItemInfo => ({
  label,
  type: "normal",
  enabled: true,
  ...more,
});
const separator: MenuItemInfo = { label: "", type: "separator", enabled: true };

/** VS Code's editor menu, in part. */
const editorMenu: MenuItemInfo[] = [
  item("Go to Definition", { accelerator: "F12" }),
  item("&Peek", {
    type: "submenu",
    submenu: [item("Peek Call Hierarchy"), item("Peek References")],
  }),
  separator,
  item("Change All Occurrences", { accelerator: "CmdOrCtrl+F2" }),
  item("Cut", { accelerator: "CmdOrCtrl+X", enabled: false }),
  item("Command Palette...", { accelerator: "CmdOrCtrl+Shift+P" }),
];
const viewport = { width: 1280, height: 800 };

describe("menu labels", () => {
  it("does not draw a renderer menu a second time over its captured pixels", () => {
    assert.deepStrictEqual(
      planMenus([
        { type: "menuOpen", t: 0, id: -1, renderer: true, x: 0, y: 0, items: editorMenu },
      ]),
      [],
    );
  });
  it("matches a renderer menu's label with ellipsis and shortcut, without matching a longer label", () => {
    assert.match("Go to File… Ctrl+P", rendererMenuName("Go to File..."));
    assert.match("Go to File... Ctrl+P", rendererMenuName("Go to File"));
    assert.match("Save (copy)...", rendererMenuName("Save (copy)"));
    assert.notMatch("Go to Files", rendererMenuName("Go to File"));
    assert.notMatch("Save all", rendererMenuName("Save (copy)"));
  });
  it("read without mnemonics, and match without case, mnemonics or a trailing ellipsis", () => {
    assert.strictEqual(displayLabel("&File"), "File");
    assert.strictEqual(displayLabel("Save && Quit"), "Save & Quit");
    assert.strictEqual(menuLabelKey("Command &Palette..."), "command palette");
    assert.strictEqual(menuLabelKey("  Mark   blue…"), "mark blue");
    assert.deepStrictEqual(parseMenuLabels("File > Save As…"), ["File", "Save As…"]);
    assert.deepStrictEqual(parseMenuLabels("Test › More › Mark blue"), [
      "Test",
      "More",
      "Mark blue",
    ]);
    assert.deepStrictEqual(parseMenuLabels(["File", " Save "]), ["File", "Save"]);
  });

  it("find an item down its submenus, as the index of each in its menu", () => {
    assert.deepStrictEqual(resolveMenuPath(editorMenu, ["command palette"]), {
      path: [5],
      labels: ["Command Palette..."],
    });
    assert.deepStrictEqual(resolveMenuPath(editorMenu, ["Peek", "Peek References"]), {
      path: [1, 1],
      labels: ["Peek", "Peek References"],
    });
  });

  it("fail with the labels there are, for a missing, disabled or half-named item", () => {
    const missing = resolveMenuPath(editorMenu, ["Rename Symbol"], "The context menu");
    assert.ok("error" in missing);
    assert.strictEqual(
      missing.error,
      'The context menu has no item "Rename Symbol". Its items: "Go to Definition", "Peek", "Change All Occurrences", "Cut", "Command Palette...".',
    );
    const disabled = resolveMenuPath(editorMenu, ["Cut"]);
    assert.ok("error" in disabled && disabled.error.startsWith('"Cut" is disabled'));
    const deeper = resolveMenuPath(editorMenu, ["Peek", "Nope"]);
    assert.ok(
      "error" in deeper && deeper.error.startsWith('The "Peek" submenu has no item "Nope"'),
    );
    const half = resolveMenuPath(editorMenu, ["Peek"]);
    assert.ok("error" in half && half.error.includes("opens a submenu: name one of its items too"));
    const flat = resolveMenuPath(editorMenu, ["Cut", "x"]);
    assert.ok("error" in flat && flat.error.startsWith('"Cut" is disabled'));
    const notSub = resolveMenuPath(editorMenu, ["Go to Definition", "x"]);
    assert.ok("error" in notSub && notSub.error.includes("opens no submenu"));
  });
});

describe("the menu layout", () => {
  it("opens at the point, rows top to bottom, separators thinner", () => {
    const panel = layoutMenu(editorMenu, { x: 100, y: 200 }, viewport);
    assert.strictEqual(panel.x, 100);
    assert.strictEqual(panel.y, 200);
    assert.strictEqual(panel.rows[0].y, 200 + MENU_LOOK.padding);
    assert.strictEqual(panel.rows[2].height, MENU_LOOK.separatorHeight);
    assert.strictEqual(
      panel.height,
      2 * MENU_LOOK.padding + 5 * MENU_LOOK.rowHeight + MENU_LOOK.separatorHeight,
    );
    assert.isAtLeast(panel.width, MENU_LOOK.minWidth);
    // A separator can't be hovered.
    assert.strictEqual(rowAt(panel, { x: 150, y: panel.rows[2].y + 2 }), undefined);
    assert.strictEqual(rowAt(panel, { x: 150, y: panel.rows[3].y + 2 })?.index, 3);
  });

  it("opens left of the point and moves up when it would run off the viewport", () => {
    const panel = layoutMenu(editorMenu, { x: 1250, y: 790 }, viewport);
    assert.strictEqual(panel.x, 1250 - panel.width);
    assert.strictEqual(panel.y, 800 - MENU_LOOK.margin - panel.height);
    const sub = layoutSubmenu(panel, panel.rows[1], viewport);
    // No room on the right, so the submenu opens on the left.
    assert.isBelow(sub.x + sub.width, panel.x + MENU_LOOK.overlap + 1);
  });

  it("is the same whichever platform the video draws shortcuts for", () => {
    const at = { x: 10, y: 10 };
    const a = layoutMenu(editorMenu, at, viewport);
    assert.deepStrictEqual(layoutMenu(editorMenu, at, viewport), a);
    assert.strictEqual(formatAccelerator("CmdOrCtrl+Shift+P", "mac"), "⇧⌘P");
    assert.strictEqual(formatAccelerator("CmdOrCtrl+Shift+P", "windows"), "Ctrl+Shift+P");
    assert.strictEqual(formatAccelerator("Alt+CmdOrCtrl+I", "mac"), "⌥⌘I");
    assert.strictEqual(formatAccelerator("CommandOrControl+Plus", "windows"), "Ctrl++");
    assert.strictEqual(formatAccelerator("F12", "mac"), "F12");
  });

  it("routes the cursor into each row it picks, opening submenus beside their rows", () => {
    const at = { x: 300, y: 300 };
    const { panels, points } = pickRoute(editorMenu, at, [1, 1], viewport);
    assert.strictEqual(panels.length, 2);
    assert.strictEqual(rowAt(panels[0], points[0])?.index, 1);
    assert.strictEqual(rowAt(panels[1], points[1])?.index, 1);
    assert.strictEqual(panels[1].x, panels[0].x + panels[0].width - MENU_LOOK.overlap);
    assert.strictEqual(panels[1].rows[0].y, panels[0].rows[1].y);
  });
});

/** A take that right-clicks, moves through a submenu and picks, then picks from the app menu. */
const menuEvents = (): RecordedEvent[] => {
  const route = pickRoute(editorMenu, { x: 300, y: 300 }, [1, 1], viewport);
  return [
    { type: "mouse", t: 100, x: 300, y: 300 },
    { type: "menuOpen", t: 500, id: 1, x: 300, y: 300, items: editorMenu },
    { type: "mouse", t: 800, ...route.points[0] },
    { type: "mouse", t: 1100, x: route.panels[1].x + 14, y: route.points[0].y },
    { type: "mouse", t: 1300, ...route.points[1] },
    { type: "menuPick", t: 1500, id: 1, labels: ["Peek", "Peek References"] },
    { type: "menuOpen", t: 2000, id: 2, x: 50, y: 50, items: editorMenu },
    { type: "menuClose", t: 2400, id: 2 },
    { type: "menuPick", t: 3000, labels: ["File", "Save"] },
  ];
};

describe("menus in the video", () => {
  it.effect("are events a manifest keeps, submenus and all", () =>
    Effect.gen(function* () {
      const m = yield* decodeManifest(JSON.parse(JSON.stringify(manifest(menuEvents()))));
      const open = m.events.find((e) => e.type === "menuOpen");
      assert.deepStrictEqual(open?.type === "menuOpen" && open.items, editorMenu);
      const pick = m.events.filter((e) => e.type === "menuPick");
      assert.deepStrictEqual(
        pick.map((e) => e.type === "menuPick" && [e.id, e.labels]),
        [
          [1, ["Peek", "Peek References"]],
          [undefined, ["File", "Save"]],
        ],
      );
    }),
  );

  it("are on screen from their open to their pick or close", () => {
    const spans = planMenus(menuEvents());
    assert.deepStrictEqual(
      spans.map((s) => [s.id, s.open, s.end]),
      [
        [1, 500, 1500],
        [2, 2000, 2400],
      ],
    );
  });

  it("open a submenu once the cursor reaches its row, and light the row under the cursor", () => {
    const events = menuEvents();
    const [span] = planMenus(events);
    const samples = events.flatMap((e) => (e.type === "mouse" ? [{ t: e.t, x: e.x, y: e.y }] : []));
    const at = (t: number) =>
      menuPanelsAt(span, samples, samples.filter((s) => s.t <= t).at(-1)!, t, viewport);
    assert.strictEqual(at(600).length, 1, "only the menu, before the cursor reaches Peek");
    const peek = at(900);
    assert.strictEqual(peek.length, 2, "Peek's submenu opens");
    assert.deepStrictEqual([...peek[0].lit], [1]);
    const picking = at(1400);
    assert.strictEqual(picking.length, 2);
    assert.deepStrictEqual([...picking[1].lit], [1], "Peek References is lit");
    assert.deepStrictEqual([...picking[0].lit], [1], "and the row that opened it");
  });

  it("fade out after a pick, in composition px", () => {
    const events = menuEvents();
    const spans = planMenus(events);
    const samples = events.flatMap((e) => (e.type === "mouse" ? [{ t: e.t, x: e.x, y: e.y }] : []));
    const draw = (t: number) =>
      menusAt(
        spans,
        samples,
        { x: 0, y: 0 },
        t,
        viewport,
        "mac",
        (p) => ({ x: p.x * 2, y: p.y * 2 }),
        2,
      );
    assert.strictEqual(draw(400).length, 0);
    const shown = draw(700);
    assert.strictEqual(shown[0].x, 600);
    assert.strictEqual(shown[0].scale, 2);
    assert.strictEqual(shown[0].rows[5].shortcut, "⇧⌘P");
    assert.strictEqual(shown[0].rows[1].label, "Peek");
    assert.isBelow(draw(1560)[0].alpha, 1);
    assert.strictEqual(draw(1700).length, 0);
  });

  it("show an app-menu pick as a label among the key pills, and leave a take without one as it was", () => {
    const keys = [{ kind: "shortcut" as const, start: 2900, end: 4100, groups: [["⌘", "S"]] }];
    assert.strictEqual(withMenuPicks(keys, [{ type: "mouse", t: 0, x: 0, y: 0 }]), keys);
    const merged = withMenuPicks(keys, menuEvents());
    assert.deepStrictEqual(
      merged.map((t) => [t.kind, t.start, t.end]),
      [
        ["shortcut", 2900, 3000],
        ["text", 3000, 4600],
      ],
    );
    assert.deepStrictEqual(merged[1].kind === "text" && merged[1].chars, [
      { t: 3000, ch: "File › Save" },
    ]);
    assert.strictEqual(keys[0].end, 4100, "the take's own pills are not edited");
  });

  it("plan into the frames that show them, and nowhere else", () => {
    const m = manifest(menuEvents(), {
      duration: 4000,
      config: { output: { width: 640, height: 360, fps: 10, motionBlur: { enabled: false } } },
    });
    const plan = planRender(m, m.config);
    const withMenus = plan.instructions.filter((f) => f.menus?.length);
    assert.isAbove(withMenus.length, 5);
    assert.ok(plan.instructions.some((f) => f.hud?.groups[0][0] === "File › Save"));
    const plain = manifest([{ type: "mouse", t: 100, x: 300, y: 300 }], { config: m.config });
    assert.ok(planRender(plain, plain.config).instructions.every((f) => !("menus" in f)));
  });
});
