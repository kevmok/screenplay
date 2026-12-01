import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { compact, Rehearsal, runCode } from "../src/code-mode/run.js";
import type { Request } from "../src/code-mode/api.js";
import type { CommandReply } from "../src/runner/session-store.js";

const VIEW: CommandReply = { ok: true, lines: ['/app.html  "Acme"', '  1 button "Create project"', "view: /tmp/view.jpg (the 1920x1080 page, scaled down)"], view: "/tmp/view.jpg" };

/**
 * A daemon that answers each step the way the real one words it. A target named "missing" is not
 * on the page; one named "hang" never answers.
 */
function daemon(onHang: Effect.Effect<void> = Effect.void) {
  const sent: Request[] = [];
  let id = 0;
  const layer = Layer.succeed(
    Rehearsal,
    Rehearsal.of({
      send: (request) => {
        sent.push(request);
        if (request.path === "/look") return Effect.succeed(VIEW);
        const [target] = request.body.args as string[];
        if (target === "hang") return onHang.pipe(Effect.andThen(Effect.never));
        if (target === "missing")
          return Effect.succeed({ ok: false, lines: [`✗ #${++id} await s.click("missing");`, '  Nothing on the page matches "missing".', "  `screenplay look` lists everything on the page.", "view: /tmp/fail.jpg"] });
        return Effect.succeed({ ok: true, lines: [`✓ #${++id} ${request.body.verb} ${target ?? ""}`.trim(), '+ 7 status "Created acme"', "view: /tmp/step.jpg"] });
      },
    }),
  );
  return { sent, layer };
}

describe("code mode", () => {
  it.effect("runs each call as one daemon step and ends with the view", () =>
    Effect.gen(function* () {
      const { sent, layer } = daemon();
      const reply = yield* runCode('await s.mark("start");\nconst name: string = "acme";\nawait s.type("project name", name);\nconsole.log("typed", name);\nawait s.click(3);').pipe(Effect.provide(layer));
      assert.isTrue(reply.ok);
      assert.deepStrictEqual(
        sent.map((r) => [r.path, r.body.verb, r.body.args]),
        [["/do", "mark", ["start"]], ["/do", "type", ["project name", "acme"]], ["/do", "click", ["3"]], ["/look", undefined, undefined]],
      );
      assert.deepStrictEqual(reply.lines.slice(0, 5), [
        '✓ #1 mark start  → + 7 status "Created acme"',
        '✓ #2 type project name  → + 7 status "Created acme"',
        "typed acme",
        '✓ #3 click 3  → + 7 status "Created acme"',
        "ran 3 steps in 0.0s",
      ]);
      assert.deepStrictEqual(reply.lines.slice(5), VIEW.lines);
      assert.strictEqual(reply.view, VIEW.view);
    }));

  it.effect("a failed step stops the script and names its statement and line", () =>
    Effect.gen(function* () {
      const { sent, layer } = daemon();
      const reply = yield* runCode('await s.click("ok");\n\n// the next one is not on the page\ninterface X { a: number }\nawait s.click("missing");\nawait s.click("never");').pipe(Effect.provide(layer));
      assert.isFalse(reply.ok);
      // Line 5 of what was sent, though the types and comments are stripped before it runs.
      assert.include(reply.lines, '✗ stopped at line 5: await s.click("missing");');
      assert.include(reply.lines, '  Nothing on the page matches "missing".');
      assert.include(reply.lines.join("\n"), "1 step ran before it");
      assert.notInclude(sent.map((r) => r.body.args).flat(), "never");
      assert.strictEqual(reply.view, VIEW.view);
    }));

  it.effect("an error in the script itself names its line too", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      const thrown = yield* runCode('await s.click("ok");\nconst x = undefined as any;\nx.go();').pipe(Effect.provide(layer));
      assert.include(thrown.lines, "✗ stopped at line 3: x.go();");
      const wrong = yield* runCode('await s.scroll("600");').pipe(Effect.provide(layer));
      assert.include(wrong.lines, '✗ stopped at line 1: await s.scroll("600");');
      assert.include(wrong.lines, "  s.scroll was called wrong: dy must be number. It takes s.scroll(dy: number)");
    }));

  it.effect("code that does not parse says where, and runs nothing", () =>
    Effect.gen(function* () {
      const { sent, layer } = daemon();
      const reply = yield* runCode('await s.click("ok");\nconst x: = 1;').pipe(Effect.provide(layer));
      assert.isFalse(reply.ok);
      assert.deepStrictEqual(reply.lines, ['✗ the code does not parse at line 2: Unexpected "="', "  const x: = 1;", "Nothing ran."]);
      assert.strictEqual(sent.length, 0);
    }));

  it.effect("the whole run gives up after its budget, 120s by default, at the step in flight", () =>
    Effect.gen(function* () {
      const inFlight = yield* Deferred.make<void>();
      const { sent, layer } = daemon(Deferred.succeed(inFlight, undefined));
      const fiber = yield* runCode('await s.click("ok");\nawait s.click("hang");\nawait s.click("after");').pipe(Effect.provide(layer), Effect.forkChild);
      yield* Deferred.await(inFlight);
      yield* TestClock.adjust("119 seconds");
      assert.isUndefined(fiber.pollUnsafe());
      yield* TestClock.adjust("1 second");
      const reply = yield* Fiber.join(fiber);
      assert.isFalse(reply.ok);
      assert.include(reply.lines, '✗ the run went past its 120s budget and was stopped at line 2: await s.click("hang");');
      assert.notInclude(sent.map((r) => r.body.args).flat(), "after");
      assert.strictEqual(reply.view, VIEW.view);
    }));
});

describe("compact", () => {
  it("keeps one line per step: the step, then what changed", () => {
    assert.strictEqual(
      compact({ ok: true, lines: ['✓ #3 await s.click({ role: "button", name: "Create project" });', '  matched button "Create project" at 300,200', '+ 7 status "Created acme"', 'alert: "Created acme"', "view: /tmp/a.jpg (the page)"] }),
      '✓ #3 await s.click({ role: "button", name: "Create project" });  → + 7 status "Created acme"; alert: "Created acme"',
    );
    assert.strictEqual(compact({ ok: true, lines: ["✓ #4 await s.zoomOut();"] }), "✓ #4 await s.zoomOut();");
    assert.strictEqual(compact({ ok: false, lines: ["✗ #5 await s.click(…);", "  Nothing matches"] }), "✗ #5 await s.click(…);");
  });
});
