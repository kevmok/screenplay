import { assert, describe, it } from "@effect/vitest";
import { readFileSync } from "node:fs";
import { format } from "node:util";
import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
import { Effect, Layer, Schema } from "effect";
import { findIn, lookResult, requestFor, VERBS } from "../src/code-mode/api.js";
import type { Request } from "../src/code-mode/api.js";
import { Rehearsal, runCode } from "../src/code-mode/run.js";
import { formatObservation, type Observation } from "../src/observe.js";
import { pageData, refindElement, stateData } from "../src/page-data.js";
import { LookReply, Reply, type LookPage, type PageElement } from "../src/protocol.js";
import type { CommandReply } from "../src/runner/session-store.js";

/** A reply the daemon sent for `{ view: false }` on test/fixtures/builds.html, after typing "10, 2" into the filter. */
const REAL = JSON.parse(readFileSync("test/fixtures/look-reply.json", "utf8")) as unknown;

describe("the Look reply", () => {
  it.effect("decodes a real reply, page and all", () =>
    Effect.gen(function* () {
      const reply = yield* Schema.decodeUnknownEffect(LookReply)(REAL);
      const page = reply.page!;
      assert.strictEqual(page.title, "Builds");
      assert.deepStrictEqual(
        page.elements.filter((e) => e.role === "row").map((e) => e.name),
        [
          "Build 101 Passed Retry",
          "Build 102 Failed Retry",
          "Build 103 Passed Retry",
          "Build 104 Failed Retry",
          "Build 105 Running Retry",
          "Build 106 Passed Retry",
        ],
      );
      const byName = (name: string) => page.elements.find((e) => e.name === name)!;
      assert.strictEqual(byName("Filter builds").value, "10, 2");
      assert.strictEqual(byName("Show passed").checked, true);
      assert.strictEqual(byName("More").expanded, false);
      assert.strictEqual(byName("Builds").current, true);
      assert.strictEqual(byName("Builds").href, "/builds.html#builds");
      // Every element is a numbered line of the text, under the same number.
      for (const e of page.elements)
        assert.ok(
          reply.lines.some((l) =>
            l.startsWith(`  ${e.number} ${e.role} ${JSON.stringify(e.name)}`),
          ),
          `${e.number} ${e.name}`,
        );
    }),
  );

  it.effect("an old client reads the same reply without the page", () =>
    Effect.gen(function* () {
      const reply = yield* Schema.decodeUnknownEffect(Reply)(REAL);
      assert.deepStrictEqual(reply.lines, (REAL as { lines: string[] }).lines);
      assert.notProperty(reply, "page");
      // And a reply from a daemon that sends no page still decodes as a Look reply.
      yield* Schema.decodeUnknownEffect(LookReply)({ ok: true, lines: [] });
    }),
  );
});

const el = (
  e: Partial<Observation["elements"][number]> & { role: string; name: string },
): Observation["elements"][number] => ({
  handle: "@e1",
  tag: "div",
  nameFrom: "text",
  disabled: false,
  x: 0,
  y: 0,
  width: 100,
  height: 20,
  ...e,
});

const OBS: Observation = {
  url: "http://acme.dev/builds",
  title: "Builds",
  dialog: null,
  headings: [],
  alerts: [],
  body: "",
  focus: "",
  values: "",
  behind: 0,
  fingerprint: "x",
  elements: [
    el({
      label: 1,
      role: "link",
      name: "Builds",
      region: "nav",
      state: "current",
      href: "/builds",
    }),
    el({ label: 2, role: "textbox", name: "Filter", region: "main", state: '= "a, = b"' }),
    el({
      label: 3,
      role: "row",
      name: "Build 102 Failed",
      region: "main",
      y: 200,
      height: 40,
      width: 500,
    }),
    el({
      label: 4,
      role: "button",
      name: "Retry",
      region: "main",
      x: 400,
      y: 210,
      covered: 'div "Toast"',
    }),
    el({
      label: 5,
      role: "button",
      name: "Retry",
      region: "main",
      x: 400,
      y: 900,
      offscreen: "below",
      disabled: true,
    }),
    // A container: addressable by name, but not numbered, so not in the view or the data.
    el({ role: "region", name: "Everything" }),
  ],
};

describe("the page as data", () => {
  it("is the view's elements, with the view's numbers and filter", () => {
    const all = pageData(OBS);
    assert.deepStrictEqual(
      all.elements.map((e) => e.number),
      [1, 2, 3, 4, 5],
    );
    assert.deepStrictEqual(
      pageData(OBS, { filter: "retry" }).elements.map((e) => e.number),
      [4, 5],
    );
    assert.deepStrictEqual(
      pageData(OBS, { role: "row" }).elements.map((e) => e.name),
      ["Build 102 Failed"],
    );
    const [, field, , retry, below] = all.elements;
    assert.strictEqual(field.value, "a, = b");
    assert.strictEqual(retry.covered, 'div "Toast"');
    assert.deepStrictEqual([below.offscreen, below.disabled], ["below", true]);
    assert.strictEqual(all.elements[0].current, true);
    // The text the same observation prints is unchanged by any of this.
    assert.include(
      formatObservation(OBS, { all: true }),
      '  4 button "Retry" (covered by div "Toast")',
    );
  });

  it("reads each state the view shows", () => {
    assert.deepStrictEqual(stateData("on, selected, current, pressed, expanded"), {
      checked: true,
      selected: true,
      current: true,
      pressed: true,
      expanded: true,
    });
    assert.deepStrictEqual(stateData("off, collapsed"), { checked: false, expanded: false });
    assert.deepStrictEqual(stateData("mixed"), { checked: "mixed" });
    assert.deepStrictEqual(stateData("= ••••"), { value: "••••" });
    assert.deepStrictEqual(stateData(undefined), {});
  });
});

describe("find and findAll", () => {
  const els = pageData(OBS).elements;
  it("match a role, and a name as a substring in any case or as a RegExp, in number order", () => {
    assert.deepStrictEqual(
      findIn(els, "button", "RETRY").map((e) => e.number),
      [4, 5],
    );
    assert.deepStrictEqual(
      findIn(els, "row", /\bfailed\b/i).map((e) => e.number),
      [3],
    );
    assert.deepStrictEqual(
      findIn(els, "row", /passed/).map((e) => e.number),
      [],
    );
    assert.deepStrictEqual(
      findIn(els, "button").map((e) => e.number),
      [4, 5],
    );
    // A global RegExp keeps no state from one element to the next.
    assert.deepStrictEqual(
      findIn(els, "button", /retry/gi).map((e) => e.number),
      [4, 5],
    );
    assert.deepStrictEqual(
      findIn(els, "link", undefined, { region: "NAV" }).map((e) => e.number),
      [1],
    );
  });

  it("within an element: only what sits inside its box", () => {
    const row = findIn(els, "row", "102")[0];
    assert.deepStrictEqual(
      findIn(els, "button", "Retry", { within: row }).map((e) => e.number),
      [4],
    );
  });

  it.effect("run in a script, find on the page now, and are not steps", () =>
    Effect.gen(function* () {
      const { sent, layer } = daemon();
      const reply = yield* runCode(
        'const r = await s.find("row", /failed/i);\nconsole.log(r?.number, (await s.findAll("button", "retry")).length, await s.find("tab", "x"));',
      ).pipe(Effect.provide(layer));
      assert.isTrue(reply.ok);
      assert.deepStrictEqual(
        sent.map((r) => r.body),
        [{ view: false }, { view: false }, { view: false }, {}],
      );
      assert.deepStrictEqual(reply.lines.slice(0, 2), ["3 2 null", "ran 0 steps in 0.0s"]);
    }),
  );
});

/** A daemon that answers a look with OBS, and a step on an element that is not Build 102 as gone. */
function daemon() {
  const sent: Request[] = [];
  const look: CommandReply & { page: LookPage } = {
    ok: true,
    lines: formatObservation(OBS),
    page: pageData(OBS),
  };
  const layer = Layer.succeed(
    Rehearsal,
    Rehearsal.of({
      send: (request) => {
        sent.push(request);
        if (request.path === "/look") return Effect.succeed(look);
        const element = request.body.element as { name: string } | undefined;
        if (element && element.name !== "Retry")
          return Effect.succeed({
            ok: false,
            lines: [
              `✗ The row ${JSON.stringify(element.name)} the script found is not on the page now.`,
              "  Closest:",
              '    row "Build 102 Passed"',
            ],
          });
        return Effect.succeed({
          ok: true,
          lines: ['✓ #1 await s.click({ role: "button", name: "Retry", near: "Build 102" });'],
        });
      },
    }),
  ).pipe(Layer.merge(NodeWorkerPlatform.layerPlatform));
  return { sent, layer };
}

describe("a found element as a step's target", () => {
  const retry = pageData(OBS).elements[3];

  it("is sent as its role, name and place, never its number", () => {
    const click = VERBS.find((v) => v.name === "click")!;
    const checked = requestFor(click, [{ ...retry, extra: "ignored" }]);
    assert.ok("request" in checked);
    assert.deepStrictEqual(checked.request.body, {
      verb: "click",
      args: ["button:Retry"],
      element: { role: "button", name: "Retry", x: 400, y: 210 },
    });
    const type = requestFor(
      VERBS.find((v) => v.name === "type")!,
      [retry, "acme"],
    );
    assert.ok("request" in type);
    assert.deepStrictEqual(type.request.body.args, ["button:Retry", "acme"]);
  });

  it("refuses role and nth, which only pick among plain-word matches", () => {
    const checked = requestFor(
      VERBS.find((v) => v.name === "click")!,
      [retry, { nth: 2 }],
    );
    assert.ok("error" in checked);
    assert.match(
      checked.error,
      /^s\.click was called wrong: role and nth pick among plain-word matches/,
    );
  });

  it("is found again where it was, and refused once it has moved among others with its name", () => {
    const at = (x: number, y: number) => ({ role: "button", name: "Retry", x, y });
    const still = refindElement(OBS, at(400, 210));
    assert.ok("found" in still);
    assert.deepStrictEqual([still.found.label, still.moved], [4, false]);
    // A scroll or a banner moved every row: the nearest Retry may be another row's.
    const shifted = refindElement(OBS, at(400, 260));
    assert.ok("missing" in shifted);
    assert.match(
      shifted.missing,
      /^The button "Retry" the script found has moved, and 2 elements on the page now share its role and name/,
    );
    // Alone with its role and name, a moved element is still that element.
    const row = refindElement(OBS, { role: "row", name: "Build 102 Failed", x: 0, y: 260 });
    assert.ok("found" in row);
    assert.deepStrictEqual([row.found.label, row.moved], [3, true]);
  });

  it.effect(
    "clicks what find returned, and the step reports the role-and-name target it journaled",
    () =>
      Effect.gen(function* () {
        const { sent, layer } = daemon();
        const reply = yield* runCode(
          'const row = await s.find("row", "102");\nawait s.click(await s.find("button", "Retry", { within: row! }));',
        ).pipe(Effect.provide(layer));
        assert.isTrue(reply.ok);
        assert.deepStrictEqual(sent[2].body.element, {
          role: "button",
          name: "Retry",
          x: 400,
          y: 210,
        });
        assert.notProperty(sent[2].body, "nth");
        assert.include(
          reply.lines,
          '✓ #1 await s.click({ role: "button", name: "Retry", near: "Build 102" });',
        );
      }),
  );

  it.effect("one that has gone stops the script with the daemon's words", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      const reply = yield* runCode(
        'const row = await s.find("row", "102");\nawait s.click(row!);',
      ).pipe(Effect.provide(layer));
      assert.isFalse(reply.ok);
      assert.include(reply.lines, "✗ stopped at line 2: await s.click(row!);");
      assert.include(reply.lines, "  Closest:");
    }),
  );
});

describe("a Look", () => {
  const page: LookPage = pageData(OBS);
  const text = formatObservation(OBS).join("\n");

  it("prints as the view text", () => {
    const look = lookResult(page, text);
    assert.strictEqual(format(look), text);
    assert.strictEqual(`${look}`, text);
    assert.strictEqual(String(look), text);
    // The data is still all there, and nothing extra shows when it is serialised.
    assert.deepStrictEqual(Object.keys(look), ["url", "title", "elements", "text"]);
    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(look)).elements as PageElement[],
      page.elements,
    );
  });

  it.effect("console.log in a script prints the text, not the elements", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      const reply = yield* runCode(
        "const view = await s.look();\nconsole.log(view);\nconsole.log(view.elements.length);",
      ).pipe(Effect.provide(layer));
      const lines = formatObservation(OBS);
      assert.deepStrictEqual(reply.lines.slice(0, lines.length + 1), [...lines, "5"]);
    }),
  );

  it.effect("a look without page data fails in the script instead of returning nothing", () =>
    Effect.gen(function* () {
      const layer = Layer.succeed(
        Rehearsal,
        Rehearsal.of({ send: () => Effect.succeed({ ok: true, lines: ['/  "x"'] }) }),
      ).pipe(Layer.merge(NodeWorkerPlatform.layerPlatform));
      const reply = yield* runCode('await s.find("button", "x");').pipe(Effect.provide(layer));
      assert.isFalse(reply.ok);
      assert.include(reply.lines.join("\n"), "s.find got no page data from the session");
    }),
  );
});
