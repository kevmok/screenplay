import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import * as Worker from "effect/workers/Worker";
import {
  checkUnknownMembers,
  compact,
  DEFAULT_TIMEOUT_MS,
  drainWorkerPool,
  MAX_TIMEOUT_MS,
  Rehearsal,
  REPLY_CAP,
  runBudget,
  runCode,
  TRUNCATED,
  workerPoolStats,
} from "../src/code-mode/run.js";
import { VERBS, type Request } from "../src/code-mode/api.js";
import type { CommandReply } from "../src/runner/session-store.js";

const VIEW: CommandReply = {
  ok: true,
  lines: [
    '/app.html  "Acme"',
    '  1 button "Create project"',
    "view: /tmp/view.jpg (the 1920x1080 page, scaled down)",
  ],
  view: "/tmp/view.jpg",
};

/**
 * A daemon that answers each step the way the real one words it. A target named "missing" is not
 * on the page; one named "hang" never answers; one named "slow" answers after SLOW_MS, and the
 * closing look waits for it, as it waits in the real daemon's queue.
 */
const SLOW_MS = 2000;
function daemon(onHang: Effect.Effect<void> = Effect.void) {
  const sent: Request[] = [];
  /** When each request reached the daemon. */
  const sentAt: number[] = [];
  let id = 0;
  let busy: Effect.Effect<void> = Effect.void;
  const layer = Layer.succeed(
    Rehearsal,
    Rehearsal.of({
      send: (request) => {
        sent.push(request);
        sentAt.push(Date.now());
        if (request.path === "/look") return busy.pipe(Effect.as(VIEW));
        const [target] = request.body.args as string[];
        if (target === "hang") return onHang.pipe(Effect.andThen(Effect.never));
        if (target === "slow") {
          const done = Deferred.makeUnsafe<void>();
          busy = Deferred.await(done);
          return Effect.sleep(SLOW_MS).pipe(
            Effect.andThen(Deferred.succeed(done, undefined)),
            Effect.as({ ok: true, lines: [`✓ #${++id} click slow`, "view: /tmp/step.jpg"] }),
          );
        }
        if (target === "missing")
          return Effect.succeed({
            ok: false,
            lines: [
              `✗ #${++id} await s.click("missing");`,
              '  Nothing on the page matches "missing".',
              "  `screenplay look` lists everything on the page.",
              "view: /tmp/fail.jpg",
            ],
          });
        return Effect.succeed({
          ok: true,
          lines: [
            `✓ #${++id} ${request.body.verb} ${target ?? ""}`.trim(),
            '+ 7 status "Created acme"',
            "view: /tmp/step.jpg",
          ],
        });
      },
    }),
  ).pipe(Layer.merge(NodeWorkerPlatform.layerPlatform));
  return { sent, sentAt, layer };
}

/**
 * Node's worker platform, with the run told that the script's thread is up only once `late` is
 * done, as a run sees a thread that boots tsx on a busy machine. The script gets as far as its
 * first step, whose answer waits for the start.
 */
const startingLate = (late: Effect.Effect<void>) =>
  Layer.effect(
    Worker.WorkerPlatform,
    Effect.gen(function* () {
      const node = yield* Worker.WorkerPlatform;
      return Worker.WorkerPlatform.of({
        spawn: <O, I>(id: number) =>
          Effect.map(node.spawn<O, I>(id), (worker): Worker.Worker<O, I> => ({
            send: worker.send,
            run: (handler, options) =>
              worker.run(handler, {
                onSpawn: Effect.andThen(late, options?.onSpawn ?? Effect.void),
              }),
          })),
      });
    }),
  ).pipe(Layer.provide(NodeWorkerPlatform.layerPlatform));

describe("code mode", () => {
  it.effect("runs each call as one daemon step and ends with the view", () =>
    Effect.gen(function* () {
      const { sent, layer } = daemon();
      const reply = yield* runCode(
        'await s.mark("start");\nconst name: string = "acme";\nawait s.type("project name", name);\nconsole.log("typed", name);\nawait s.click(3);',
      ).pipe(Effect.provide(layer));
      assert.isTrue(reply.ok);
      assert.deepStrictEqual(
        sent.map((r) => [r.path, r.body.verb, r.body.args]),
        [
          ["/do", "mark", ["start"]],
          ["/do", "type", ["project name", "acme"]],
          ["/do", "click", ["3"]],
          ["/look", undefined, undefined],
        ],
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
    }),
  );

  it.effect("a failed step stops the script and names its statement and line", () =>
    Effect.gen(function* () {
      const { sent, layer } = daemon();
      const reply = yield* runCode(
        'await s.click("ok");\n\n// the next one is not on the page\ninterface X { a: number }\nawait s.click("missing");\nawait s.click("never");',
      ).pipe(Effect.provide(layer));
      assert.isFalse(reply.ok);
      // Line 5 of what was sent, though the types and comments are stripped before it runs.
      assert.include(reply.lines, '✗ stopped at line 5: await s.click("missing");');
      assert.include(reply.lines, '  Nothing on the page matches "missing".');
      assert.include(reply.lines.join("\n"), "1 step ran before it");
      assert.notInclude(sent.map((r) => r.body.args).flat(), "never");
      assert.strictEqual(reply.view, VIEW.view);
    }),
  );

  it.effect("an error in the script itself names its line too", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      const thrown = yield* runCode(
        'await s.click("ok");\nconst x = undefined as any;\nx.go();',
      ).pipe(Effect.provide(layer));
      assert.include(thrown.lines, "✗ stopped at line 3: x.go();");
      const wrong = yield* runCode('await s.scroll("600");').pipe(Effect.provide(layer));
      assert.include(wrong.lines, '✗ stopped at line 1: await s.scroll("600");');
      assert.include(
        wrong.lines,
        "  s.scroll was called wrong: dy must be number. It takes s.scroll(dy: number)",
      );
    }),
  );

  it.effect("code that does not parse says where, and runs nothing", () =>
    Effect.gen(function* () {
      const { sent, layer } = daemon();
      const reply = yield* runCode('await s.click("ok");\nconst x: = 1;').pipe(
        Effect.provide(layer),
      );
      assert.isFalse(reply.ok);
      assert.deepStrictEqual(reply.lines, [
        '✗ the code does not parse at line 2: Unexpected "="',
        "  const x: = 1;",
        "Nothing ran.",
      ]);
      assert.strictEqual(sent.length, 0);
    }),
  );

  it.effect("the whole run gives up after its budget, 120s by default, at the step in flight", () =>
    Effect.gen(function* () {
      const inFlight = yield* Deferred.make<void>();
      const { sent, layer } = daemon(Deferred.succeed(inFlight, undefined));
      const fiber = yield* runCode(
        'await s.click("ok");\nawait s.click("hang");\nawait s.click("after");',
      ).pipe(Effect.provide(layer), Effect.forkChild);
      yield* Deferred.await(inFlight);
      yield* TestClock.adjust("119 seconds");
      assert.isUndefined(fiber.pollUnsafe());
      yield* TestClock.adjust("1 second");
      const reply = yield* Fiber.join(fiber);
      assert.isFalse(reply.ok);
      assert.include(
        reply.lines,
        '✗ the run went past its 120s budget and was stopped at line 2: await s.click("hang");',
      );
      assert.notInclude(sent.map((r) => r.body.args).flat(), "after");
      assert.strictEqual(reply.view, VIEW.view);
    }),
  );

  it.effect(
    "a thread that never starts is given up on, and the reply says the script did not run",
    () =>
      Effect.gen(function* () {
        const { layer } = daemon();
        const ready = yield* Deferred.make<void>();
        const fiber = yield* runCode("await sleep(60000);").pipe(
          Effect.provide(
            startingLate(Effect.andThen(Deferred.succeed(ready, undefined), Effect.never)),
          ),
          Effect.provide(layer),
          Effect.forkChild,
        );
        yield* Deferred.await(ready);
        yield* TestClock.adjust("15 seconds");
        const reply = yield* Fiber.join(fiber);
        assert.isFalse(reply.ok);
        assert.include(
          reply.lines,
          "✗ the script's thread did not start within 15s, so the script did not run.",
        );
        assert.strictEqual(reply.view, VIEW.view);
      }),
  );
});

describe("lapse and trim", () => {
  const verbs = (sent: Request[]) =>
    sent
      .filter((r) => r.path === "/do")
      .map((r) => [r.body.verb, ...(r.body.args as string[])].join(" "));

  it.effect(
    "open a group, run the steps inside in the script, close it, and resolve to what the steps return",
    () =>
      Effect.gen(function* () {
        const { sent, layer } = daemon();
        const reply = yield* runCode(
          'const got = await s.lapse(8, async () => {\n  await s.click("deploy");\n  await s.waitFor("Deployed");\n  return 7;\n});\nawait s.trim(() => s.click("ok"));\nreturn got;',
        ).pipe(Effect.provide(layer));
        assert.isTrue(reply.ok, reply.lines.join("\n"));
        assert.deepStrictEqual(verbs(sent), [
          "lapse 8",
          "click deploy",
          "wait-for Deployed",
          "end",
          "trim",
          "click ok",
          "end",
        ]);
        // The opens are steps, journaled; the closes are not, and the reply says where each group ended.
        assert.include(reply.lines, "ran 5 steps in 0.0s");
        assert.include(reply.lines, "✓ #4 end");
        assert.include(reply.lines, "returned 7");
      }),
  );

  it.effect(
    "a step that fails inside still closes the group, and the script stops at that step",
    () =>
      Effect.gen(function* () {
        const { sent, layer } = daemon();
        const reply = yield* runCode(
          'await s.lapse(8, async () => {\n  await s.click("missing");\n  await s.click("never");\n});',
        ).pipe(Effect.provide(layer));
        assert.isFalse(reply.ok);
        assert.deepStrictEqual(verbs(sent), ["lapse 8", "click missing", "end"]);
        assert.include(reply.lines, '✗ stopped at line 2: await s.click("missing");');
      }),
  );

  it.effect("steps that are not a function, or a factor that is no speed-up, run nothing", () =>
    Effect.gen(function* () {
      const { sent, layer } = daemon();
      const bare = yield* runCode('await s.lapse(8, s.click("ok"));').pipe(Effect.provide(layer));
      assert.isFalse(bare.ok);
      assert.match(
        bare.lines.join("\n"),
        /s\.lapse takes its steps last, as a function: s\.lapse\(8, async \(\) => \{/,
      );
      const slow = yield* runCode("await s.lapse(1, async () => {});").pipe(Effect.provide(layer));
      assert.match(
        slow.lines.join("\n"),
        /s\.lapse was called wrong: factor must be a value greater than 1\. It takes s\.lapse<T>\(factor: number, steps: \(\) => Promise<T>\)/,
      );
      // The click passed as the steps ran on its own; no group opened around it.
      assert.deepStrictEqual(verbs(sent), ["click ok"]);
    }),
  );

  it.effect("a run that runs out of budget inside a group closes it", () =>
    Effect.gen(function* () {
      const inFlight = yield* Deferred.make<void>();
      const { sent, layer } = daemon(Deferred.succeed(inFlight, undefined));
      const fiber = yield* runCode(
        'await s.lapse(8, async () => {\n  await s.click("hang");\n});',
      ).pipe(Effect.provide(layer), Effect.forkChild);
      yield* Deferred.await(inFlight);
      yield* TestClock.adjust("120 seconds");
      const reply = yield* Fiber.join(fiber);
      assert.isFalse(reply.ok);
      assert.deepStrictEqual(verbs(sent), ["lapse 8", "click hang", "end"]);
    }),
  );
});

describe("compact", () => {
  it("keeps one line per step: the step, then what changed", () => {
    assert.strictEqual(
      compact({
        ok: true,
        lines: [
          '✓ #3 await s.click({ role: "button", name: "Create project" });',
          '  matched button "Create project" at 300,200',
          '+ 7 status "Created acme"',
          'alert: "Created acme"',
          "view: /tmp/a.jpg (the page)",
        ],
      }),
      '✓ #3 await s.click({ role: "button", name: "Create project" });  → + 7 status "Created acme"; alert: "Created acme"',
    );
    assert.strictEqual(
      compact({ ok: true, lines: ["✓ #4 await s.zoomOut();"] }),
      "✓ #4 await s.zoomOut();",
    );
    assert.strictEqual(
      compact({ ok: false, lines: ["✗ #5 await s.click(…);", "  Nothing matches"] }),
      "✗ #5 await s.click(…);",
    );
  });
});

const targets = (sent: Request[]) => sent.map((r) => r.body.args).flat();

/**
 * Wait until the script has sent what `sent` should hold. The script's thread can take longer than
 * a fixed sleep to start when the machine is busy, as it is while the e2e tests run beside it.
 */
const until = (ready: () => boolean) =>
  Effect.gen(function* () {
    while (!ready()) yield* Effect.sleep(10);
  });

describe("the script's own thread", () => {
  it.live(
    "a loop after an await is stopped at the budget, and the main thread runs on meanwhile",
    () =>
      Effect.gen(function* () {
        const { sentAt, layer } = daemon();
        let ticks = 0;
        const ticking = yield* Effect.forkChild(
          Effect.forever(Effect.sleep(20).pipe(Effect.andThen(Effect.sync(() => ticks++)))),
        );
        const reply = yield* runCode('await s.click("ok");\nwhile (true) {}', {
          timeoutMs: 600,
        }).pipe(Effect.provide(layer));
        // From the script's first step: the budget, the moment it takes to see the script is busy,
        // and the view. Not a wait for the thread to close.
        assert.isBelow(Date.now() - sentAt[0], 2500);
        yield* Fiber.interrupt(ticking);
        assert.isFalse(reply.ok);
        assert.deepStrictEqual(reply.lines.slice(0, 3), [
          '✓ #1 click ok  → + 7 status "Created acme"',
          "✗ the run went past its 0.6s budget and was stopped while the script ran its own code, not a step: a loop that never ends?",
          "1 step ran, and it stays in the journal.",
        ]);
        assert.isAbove(ticks, 10, "the main thread waited on the loop");
        assert.strictEqual(reply.view, VIEW.view);
      }),
  );

  it.live("so is a loop before the first await", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      const reply = yield* runCode("while (true) {}", { timeoutMs: 300 }).pipe(
        Effect.provide(layer),
      );
      assert.include(
        reply.lines,
        "✗ the run went past its 0.3s budget and was stopped while the script ran its own code, not a step: a loop that never ends?",
      );
    }),
  );

  it.live("out of budget in a sleep, or waiting on a promise, says so", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      const sleeping = yield* runCode('await s.click("ok");\nawait sleep(60000);', {
        timeoutMs: 300,
      }).pipe(Effect.provide(layer));
      assert.include(
        sleeping.lines,
        "✗ the run went past its 0.3s budget and was stopped at line 2: await sleep(60000);",
      );
      assert.include(
        sleeping.lines,
        "1 step ran, and it stays in the journal. Raise timeout if the script needs that long.",
      );
      const waiting = yield* runCode("await new Promise(() => {});", { timeoutMs: 300 }).pipe(
        Effect.provide(layer),
      );
      assert.include(
        waiting.lines,
        "✗ the run went past its 0.3s budget and was stopped while the script waited on something that is not a step: a promise that never settles?",
      );
    }),
  );

  it.live("the budget starts with the script, however long its thread takes to start", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      const sleeping = yield* runCode('await s.click("ok");\nawait sleep(60000);', {
        timeoutMs: 300,
      }).pipe(Effect.provide(startingLate(Effect.sleep(800))), Effect.provide(layer));
      assert.include(
        sleeping.lines,
        "✗ the run went past its 0.3s budget and was stopped at line 2: await sleep(60000);",
      );
      assert.include(
        sleeping.lines,
        "1 step ran, and it stays in the journal. Raise timeout if the script needs that long.",
      );
    }),
  );

  it.live("interrupting the run (Ctrl-C) stops the script where it is, busy or not", () =>
    Effect.gen(function* () {
      const { sent, layer } = daemon();
      const stepping = yield* runCode('while (true) await s.click("tick");').pipe(
        Effect.provide(layer),
        Effect.forkChild,
      );
      yield* until(() => sent.length > 0);
      yield* Effect.sleep(100);
      yield* Fiber.interrupt(stepping);
      const n = sent.length;
      assert.isAbove(n, 0);
      yield* Effect.sleep(200);
      assert.strictEqual(sent.length, n, "the script went on after the run was interrupted");
      // A thread in a loop never reads a request to close; it is ended, not waited for.
      const looping = yield* runCode('await s.click("ok");\nwhile (true) {}').pipe(
        Effect.provide(layer),
        Effect.forkChild,
      );
      yield* until(() => targets(sent).includes("ok"));
      yield* Effect.sleep(100);
      const started = Date.now();
      yield* Fiber.interrupt(looping);
      assert.isBelow(Date.now() - started, 1000);
    }),
  );

  it.live("a step that answers after the run reported is left out of the reply", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      // The budget ends before the step answers.
      const reply = yield* runCode('await s.click("slow");', { timeoutMs: SLOW_MS / 2 }).pipe(
        Effect.provide(layer),
      );
      assert.include(
        reply.lines,
        `✗ the run went past its ${SLOW_MS / 2000}s budget and was stopped at line 1: await s.click("slow");`,
      );
      assert.notInclude(reply.lines, "✓ #1 click slow");
      assert.deepStrictEqual(reply.lines.slice(-VIEW.lines.length), VIEW.lines);
    }),
  );

  it.live("a timer still pending when the run ends never fires", () =>
    Effect.gen(function* () {
      const { sent, layer } = daemon();
      const reply = yield* runCode(
        'setTimeout(() => s.click("late"), 200);\nconst t = setTimeout(() => console.log("cleared"), 10);\nclearTimeout(t);\nawait sleep(50);',
      ).pipe(Effect.provide(layer));
      assert.isTrue(reply.ok);
      assert.notInclude(reply.lines, "cleared");
      yield* Effect.sleep(400);
      assert.notInclude(targets(sent), "late");
    }),
  );
});

describe("what a script did not await", () => {
  it.effect("a step that fails is the run's failure, at its line, and the script went on", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      const reply = yield* runCode(
        's.click("missing");\nawait s.click("ok");\nconsole.log("went on");',
      ).pipe(Effect.provide(layer));
      assert.isFalse(reply.ok);
      assert.deepStrictEqual(reply.lines.slice(0, 7), [
        '✗ #1 await s.click("missing");',
        '✓ #2 click ok  → + 7 status "Created acme"',
        "went on",
        '✗ failed at line 1, which the script did not await: s.click("missing");',
        '  Nothing on the page matches "missing".',
        "  `screenplay look` lists everything on the page.",
        "1 step ran, in 0.0s, and it stays in the journal. Fix that line, and await it, so that a failure stops the script where it happens.",
      ]);
      assert.strictEqual(reply.view, VIEW.view);
    }),
  );

  it.effect("so is a promise of its own that rejects, and a callback that throws", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      const slept = yield* runCode('sleep("soon");\nawait s.click("ok");').pipe(
        Effect.provide(layer),
      );
      assert.include(
        slept.lines,
        '✗ failed at line 1, which the script did not await: sleep("soon");',
      );
      assert.include(slept.lines, "  sleep takes milliseconds as a number, not soon.");
      const thrown = yield* runCode(
        'setTimeout(() => { throw new Error("boom"); }, 0);\nawait sleep(1000);\nconsole.log("not reached");',
      ).pipe(Effect.provide(layer));
      assert.include(
        thrown.lines,
        '✗ stopped at line 1: setTimeout(() => { throw new Error("boom"); }, 0);',
      );
      assert.include(thrown.lines, "  boom");
      assert.notInclude(thrown.lines, "not reached");
    }),
  );

  it.effect("one the script handles later, after other steps, is not a failure", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      const reply = yield* runCode(
        'const p = s.click("missing");\nawait s.click("ok");\nawait sleep(20);\ntry { await p; } catch { console.log("caught"); }',
      ).pipe(Effect.provide(layer));
      assert.isTrue(reply.ok, reply.lines.join("\n"));
      assert.include(reply.lines, "caught");
    }),
  );

  it.effect("steps it started finish before the run reports", () =>
    Effect.gen(function* () {
      const { sent, layer } = daemon();
      const reply = yield* runCode('s.click("ok").then(() => s.click("after"));').pipe(
        Effect.provide(layer),
      );
      assert.isTrue(reply.ok, reply.lines.join("\n"));
      assert.include(targets(sent), "after");
      assert.include(reply.lines, "ran 2 steps in 0.0s");
    }),
  );

  it.effect("a failure belongs to the run that made it, with another run going at once", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      const [failing, clean] = yield* Effect.all(
        [
          runCode('s.click("missing");\nawait sleep(50);'),
          runCode('await sleep(100);\nawait s.click("ok");'),
        ],
        { concurrency: 2 },
      ).pipe(Effect.provide(layer));
      assert.isFalse(failing.ok);
      assert.include(
        failing.lines,
        '✗ failed at line 1, which the script did not await: s.click("missing");',
      );
      assert.isTrue(clean.ok, clean.lines.join("\n"));
    }),
  );

  it.effect("a step stopped at, and others not awaited that failed too, are all named", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      const reply = yield* runCode('s.click("missing");\nawait s.click("missing");').pipe(
        Effect.provide(layer),
      );
      assert.include(reply.lines, '✗ stopped at line 2: await s.click("missing");');
      assert.include(reply.lines, '✗ also failed at line 1, not awaited: s.click("missing");');
    }),
  );
});

describe("the script's surroundings", () => {
  it.effect("s has one method per verb, and the script has timers and plain web globals", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      const reply = yield* runCode(
        'console.log(Object.keys(s).join(","));\nconsole.log([setTimeout, clearTimeout, URL, URLSearchParams, structuredClone, TextEncoder, TextDecoder, atob, btoa].map((g) => typeof g).join(" "));\nconsole.log(new URL("/x?a=1", "https://acme.dev").searchParams.get("a"), new TextDecoder().decode(new TextEncoder().encode("é")), structuredClone({ a: [1] }).a[0]);\nconsole.group("g");\nconsole.info("in");\nconsole.groupEnd();\nconsole.table([{ a: 1 }]);',
      ).pipe(Effect.provide(layer));
      assert.isTrue(reply.ok, reply.lines.join("\n"));
      assert.strictEqual(reply.lines[0], VERBS.map((v) => v.name).join(","));
      assert.strictEqual(reply.lines[1], Array(9).fill("function").join(" "));
      assert.deepStrictEqual(reply.lines.slice(2, 5), ["1 é 1", "g", "  in"]);
      assert.include(reply.lines[5], "┌");
    }),
  );

  it.effect("an argument that cannot reach the session is a call made wrong, at its line", () =>
    Effect.gen(function* () {
      const { sent, layer } = daemon();
      const reply = yield* runCode("await s.click(() => 1);").pipe(Effect.provide(layer));
      assert.include(reply.lines, "✗ stopped at line 1: await s.click(() => 1);");
      assert.match(reply.lines.join("\n"), /s\.click was called wrong: .*could not be cloned/);
      assert.strictEqual(sent.length, 1, "only the closing look");
    }),
  );

  it.effect("code that ends with a brace open says so at its last line, not in the wrapper", () =>
    Effect.gen(function* () {
      const { layer } = daemon();
      const brace = yield* runCode(
        'await s.click("ok");\nif (true) {\n  console.log("x");\n\n',
      ).pipe(Effect.provide(layer));
      assert.deepStrictEqual(brace.lines, [
        "✗ the code does not parse at line 3, its last: it ends before a { is closed",
        '  console.log("x");',
        "Nothing ran.",
      ]);
      const paren = yield* runCode('console.log("x",\n  1').pipe(Effect.provide(layer));
      assert.strictEqual(
        paren.lines[0],
        "✗ the code does not parse at line 2, its last: it ends before a ( is closed",
      );
    }),
  );
});

describe("a run's budget", () => {
  const refused = (input: string | number, flag = "--timeout") =>
    Effect.map(Effect.flip(runBudget(input, flag)), (e) => e.message);

  it.effect("is whole milliseconds, from 1 to what a timer takes", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* runBudget(undefined, "--timeout"), DEFAULT_TIMEOUT_MS);
      assert.strictEqual(yield* runBudget("3000", "--timeout"), 3000);
      assert.strictEqual(yield* runBudget(String(MAX_TIMEOUT_MS), "--timeout"), MAX_TIMEOUT_MS);
      assert.strictEqual(yield* runBudget(1, "timeout"), 1);
      assert.strictEqual(
        yield* refused("abc"),
        `--timeout takes a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}, not "abc".`,
      );
      for (const bad of ["", "0", "-5", "1.5", "99999999999", "Infinity"])
        assert.match(yield* refused(bad), /^--timeout takes a whole number/, bad);
      assert.strictEqual(
        yield* refused(0, "timeout"),
        `timeout takes a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}, not 0.`,
      );
      assert.match(yield* refused(1e12, "timeout"), /^timeout takes/);
    }),
  );
});

/**
 * A daemon with a journal: each step is an entry, and the journal and export requests answer the
 * way the real daemon's do, with the entries and what was written as data.
 */
function journaled() {
  const sent: Request[] = [];
  let entries: Array<{ id: number; code: string; lands: string }> = [];
  const journal = (ok = true, lines = entries.map((e) => `#${e.id} ${e.lands} ${e.code}`)) => ({
    ok,
    lines,
    entries: entries.map((e) => ({ ...e })),
  });
  const layer = Layer.succeed(
    Rehearsal,
    Rehearsal.of({
      send: (request) =>
        Effect.sync(() => {
          sent.push(request);
          const body = request.body as {
            action?: string;
            ids?: number[];
            file?: string;
            verify?: boolean;
          };
          switch (request.path) {
            case "/look":
              return {
                ...VIEW,
                page: { url: "http://acme.dev/app.html", title: "Acme", elements: [] },
              };
            case "/journal": {
              const missing = (body.ids ?? []).filter((id) => !entries.some((e) => e.id === id));
              if (missing.length)
                return {
                  ok: false,
                  lines: [`No journal step ${missing.map((m) => `#${m}`).join(", ")}.`],
                };
              if (body.action === "clear") entries = [];
              for (const e of entries)
                if (body.ids?.includes(e.id))
                  e.lands = body.action === "keep" ? "record" : body.action!;
              return journal();
            }
            case "/export": {
              const kept = entries.filter((e) => e.lands === "record");
              if (!kept.length)
                return {
                  ok: false,
                  lines: [
                    "Nothing to export: no recorded steps. `screenplay journal` shows where each step landed.",
                  ],
                };
              return {
                ok: true,
                lines: [
                  `✓ verified: ${kept.length} steps replay cleanly from /app.html (0.1s)`,
                  `Wrote ${body.file}: ${kept.length} recorded steps from /app.html`,
                  `Next: screenplay record ${body.file}`,
                ],
                written: {
                  file: `/work/${body.file}`,
                  setup: 0,
                  steps: kept.length,
                  verified: body.verify !== false,
                },
              };
            }
            default: {
              const id = (entries.at(-1)?.id ?? 0) + 1;
              const code = `await s.${request.body.verb}(${JSON.stringify((request.body.args as string[])[0])});`;
              entries.push({ id, code, lands: "record" });
              return {
                ok: true,
                lines: [`✓ #${id} ${code}`, '+ 7 status "Created acme"', "view: /tmp/step.jpg"],
              };
            }
          }
        }),
    }),
  ).pipe(Layer.merge(NodeWorkerPlatform.layerPlatform));
  return { sent, layer };
}

describe("journal in a script", () => {
  it.effect(
    "entries, drop, keep, setup and clear send the journal requests, and are not steps",
    () =>
      Effect.gen(function* () {
        const { sent, layer } = journaled();
        const reply = yield* runCode(
          [
            'await s.click("a");',
            'await s.click("b");',
            'await s.click("c");',
            "const all = await journal.entries();",
            "const dropped = await journal.drop(2);",
            "await journal.keep([1]);",
            "const set = await journal.setup([3]);",
            "console.log(all.length, dropped.find((e) => e.id === 2).lands, set.map((e) => e.lands).join(','));",
            "const cleared = await journal.clear();",
            "return { ids: all.map((e) => e.id), cleared: cleared.length };",
          ].join("\n"),
        ).pipe(Effect.provide(layer));
        assert.isTrue(reply.ok, JSON.stringify(reply.lines));
        assert.deepStrictEqual(
          sent.filter((r) => r.path === "/journal").map((r) => r.body),
          [
            {},
            { action: "drop", ids: [2] },
            { action: "keep", ids: [1] },
            { action: "setup", ids: [3] },
            { action: "clear" },
          ],
        );
        assert.include(reply.lines, "3 drop record,drop,setup");
        assert.include(reply.lines, 'returned {"ids":[1,2,3],"cleared":0}');
        assert.include(reply.lines, "ran 3 steps in 0.0s");
        assert.deepStrictEqual(
          reply.report.steps.map((st) => [st.n, st.id, st.line]),
          [
            [1, 1, 1],
            [2, 2, 2],
            [3, 3, 3],
          ],
        );
        assert.deepStrictEqual(reply.report.returned, { ids: [1, 2, 3], cleared: 0 });
      }),
  );

  it.effect(
    "a journal call the daemon refuses throws at its line, and one made wrong says how to call it",
    () =>
      Effect.gen(function* () {
        const { layer } = journaled();
        const missing = yield* runCode('await s.click("a");\nawait journal.drop([9]);').pipe(
          Effect.provide(layer),
        );
        assert.include(missing.lines, "✗ stopped at line 2: await journal.drop([9]);");
        assert.include(missing.lines, "  No journal step #9.");
        assert.deepStrictEqual(missing.report.error, { line: 2, message: "No journal step #9." });
        const wrong = yield* runCode('await journal.drop("3");').pipe(Effect.provide(layer));
        assert.match(
          wrong.lines.join("\n"),
          /journal\.drop was called wrong: ids must be number or array\. It takes journal\.drop\(ids: number \| number\[\]\)/s,
        );
      }),
  );

  it.effect("export writes the kept steps and resolves to what it wrote", () =>
    Effect.gen(function* () {
      const { sent, layer } = journaled();
      const reply = yield* runCode(
        'await s.click("a");\nreturn journal.export("demo.ts", { name: "demo" });',
      ).pipe(Effect.provide(layer));
      assert.isTrue(reply.ok, reply.lines.join("\n"));
      assert.deepStrictEqual(sent.find((r) => r.path === "/export")!.body, {
        file: "demo.ts",
        name: "demo",
        verify: undefined,
        from: undefined,
        force: undefined,
      });
      assert.deepStrictEqual(reply.report.returned, {
        file: "/work/demo.ts",
        setup: 0,
        steps: 1,
        verified: true,
        notes: [
          "✓ verified: 1 steps replay cleanly from /app.html (0.1s)",
          "Wrote demo.ts: 1 recorded steps from /app.html",
        ],
      });
      // With no file it writes demo.ts; an export that wrote nothing throws.
      const empty = yield* runCode("await journal.clear();\nawait journal.export();").pipe(
        Effect.provide(layer),
      );
      assert.strictEqual(sent.filter((r) => r.path === "/export").at(-1)!.body.file, "demo.ts");
      assert.include(empty.lines, "✗ stopped at line 2: await journal.export();");
      assert.include(
        empty.lines,
        "  Nothing to export: no recorded steps. `screenplay journal` shows where each step landed.",
      );
    }),
  );
});

describe("state between runs", () => {
  it.effect("what one run leaves on state the next finds, found elements included", () =>
    Effect.gen(function* () {
      const { layer } = journaled();
      const el = {
        number: 4,
        role: "row",
        name: "Build 102",
        region: "main",
        box: { x: 0, y: 200, width: 600, height: 48 },
        disabled: false,
      };
      const first = yield* runCode(
        `state.runs = (state.runs ?? 0) + 1;\nstate.row = ${JSON.stringify(el)};`,
      ).pipe(Effect.provide(layer));
      assert.deepStrictEqual(first.state, { runs: 1, row: el });
      const second = yield* runCode("state.runs++;\nreturn state.row.name;", {
        state: first.state,
      }).pipe(Effect.provide(layer));
      assert.deepStrictEqual(second.state, { runs: 2, row: el });
      assert.include(second.lines, 'returned "Build 102"');
      // Assigned whole, it is kept whole.
      const replaced = yield* runCode('state = { only: "this" };', { state: second.state }).pipe(
        Effect.provide(layer),
      );
      assert.deepStrictEqual(replaced.state, { only: "this" });
    }),
  );

  it.effect("a state that cannot be copied is not kept, and the reply says so", () =>
    Effect.gen(function* () {
      const { layer } = journaled();
      const reply = yield* runCode("state.fn = () => 1;", { state: { kept: true } }).pipe(
        Effect.provide(layer),
      );
      assert.isTrue(reply.ok);
      assert.deepStrictEqual(reply.state, { kept: true });
      assert.match(
        reply.lines.join("\n"),
        /^note: state was not kept for the next run, which keeps plain data only: .*could not be cloned/m,
      );
    }),
  );
});

describe("before anything runs", () => {
  it.effect(
    "a name s or journal does not have refuses the script, with the name it likely meant",
    () =>
      Effect.gen(function* () {
        const { sent, layer } = journaled();
        const reply = yield* runCode(
          'await s.click("a");\nawait s.click("b");\nawait s.clik("c");\nawait journal.dorp([1]);',
        ).pipe(Effect.provide(layer));
        assert.isFalse(reply.ok);
        assert.deepStrictEqual(reply.lines, [
          "✗ line 3 uses s.clik, which s does not have: did you mean s.click?",
          '  await s.clik("c");',
          "✗ line 4 uses journal.dorp, which journal does not have: did you mean journal.drop?",
          "  await journal.dorp([1]);",
          "Nothing ran.",
        ]);
        assert.strictEqual(sent.length, 0, "a step ran");
        assert.strictEqual(reply.report.error?.line, 3);
      }),
  );

  it.effect("a local s is the script's own, and a name far from any says what there is", () =>
    Effect.gen(function* () {
      const { layer } = journaled();
      const local = yield* runCode(
        'for (const s of [{ x: 1 }]) console.log(s.x);\nawait s.waitfor("x").catch(() => {});',
      ).pipe(Effect.provide(layer));
      assert.deepStrictEqual(local.lines.slice(0, 1), [
        "✗ line 2 uses s.waitfor, which s does not have: did you mean s.waitFor?",
      ]);
      const far = yield* runCode("await journal.frobnicate();").pipe(Effect.provide(layer));
      assert.strictEqual(
        far.lines[0],
        "✗ line 1 uses journal.frobnicate, which journal does not have: it has entries, drop, keep, setup, clear, export.",
      );
    }),
  );

  it("handles object/class methods, regex after control-flow parens, default params, destructuring, and static computed access", async () => {
    // 1. Object method shorthand parameters shadow `s`
    assert.deepStrictEqual(
      await checkUnknownMembers(
        [
          "const util = {",
          "  fmt(s: string) { return s.trim(); },",
          "  async fmtAsync(s: string) { return s.trim(); },",
          "  *gen(s: string) { yield s.trim(); },",
          "  set val(s: string) { this._v = s.trim(); },",
          '  ["comp"](s: string) { return s.trim(); },',
          "};",
        ].join("\n"),
      ),
      [],
    );

    // 2. Regex literals after `)` of if/while/for/with and after block/return/=>
    assert.deepStrictEqual(
      await checkUnknownMembers(
        [
          'if (true) /s.unknown/.test("abc");',
          'while (false) /s.unknown/.test("abc");',
          "for (const x of []) /s.unknown/.test(x);",
          'if (true) {} /s.unknown/.test("abc");',
          'const fn = () => /s.unknown/.test("abc");',
          'function g() { return /s.unknown/.test("abc"); }',
        ].join("\n"),
      ),
      [],
    );
    // Division after expression parens is still division, so `s.clik` is caught.
    assert.deepStrictEqual(await checkUnknownMembers("const x = (10 + 2) / s.clik();"), [
      { of: "s", name: "clik", line: 1, text: "const x = (10 + 2) / s.clik();" },
    ]);

    // 3. Default parameter initializers with `{}` do not steal function body scope
    assert.deepStrictEqual(
      await checkUnknownMembers(
        [
          "function f(s = {}) { return s.hello; }",
          "function f2(s = { a: 1 }, x = s.hello) { return x; }",
          "function f3({ s = {} } = {}) { return s.hello; }",
          "try {} catch ({ s }) { console.log(s.message); }",
        ].join("\n"),
      ),
      [],
    );
    // Outer `s` used in an earlier default before `s` is bound is still checked.
    assert.deepStrictEqual(
      await checkUnknownMembers("function f(x = s.clik(), s = {}) { return s.hello; }"),
      [
        {
          of: "s",
          name: "clik",
          line: 1,
          text: "function f(x = s.clik(), s = {}) { return s.hello; }",
        },
      ],
    );

    // 4. Static computed string / template-literal access & optional chaining
    assert.deepStrictEqual(
      await checkUnknownMembers(
        [
          'await s["clik"]();',
          "await s['clik']();",
          "await s[`clik`]();",
          'await s?.["clik"]();',
          "await s?.clik();",
          'await journal["dorp"]([1]);',
          "await journal?.['dorp']([1]);",
          "await journal?.[`dorp`]([1]);",
        ].join("\n"),
      ),
      [
        { of: "s", name: "clik", line: 1, text: 'await s["clik"]();' },
        { of: "s", name: "clik", line: 2, text: "await s['clik']();" },
        { of: "s", name: "clik", line: 3, text: "await s[`clik`]();" },
        { of: "s", name: "clik", line: 4, text: 'await s?.["clik"]();' },
        { of: "s", name: "clik", line: 5, text: "await s?.clik();" },
        { of: "journal", name: "dorp", line: 6, text: 'await journal["dorp"]([1]);' },
        { of: "journal", name: "dorp", line: 7, text: "await journal?.['dorp']([1]);" },
        { of: "journal", name: "dorp", line: 8, text: "await journal?.[`dorp`]([1]);" },
      ],
    );
    // Known computed members, dynamic keys, property access on other objects, and shadowed `s` pass.
    assert.deepStrictEqual(
      await checkUnknownMembers(
        [
          'await s["click"]("ok");',
          "await s['click']('ok');",
          "await s[`click`]('ok');",
          "const k = 'click'; await s[k]('ok');",
          "await s[`cl${k}`]('ok');",
          'const obj = { s: { clik: () => 1 } }; obj.s["clik"]();',
          'const u = { fmt(s: string) { return s["trim"](); } };',
        ].join("\n"),
      ),
      [],
    );

    // 5. Class methods, destructuring params, rest params, async arrows, and nested loop bodies
    assert.deepStrictEqual(
      await checkUnknownMembers(
        [
          "class C {",
          "  constructor(s: string) { console.log(s.trim()); }",
          "  m(s: string) { return s.foo; }",
          "  static async *g(s = {}) { yield s.bar; }",
          "  #priv(s: string) { return s.baz; }",
          "  other() { return s.clik(); }",
          "}",
          "const a = ({ s }: any) => s.foo;",
          "const b = ([s]: any[]) => s.bar;",
          "const c = (...s: any[]) => s.length;",
          "const d = async (s: any) => s.baz;",
          "for (const s of [{ ok: true, x: 1 }]) if (s.ok) { console.log(s.x); }",
          'await s.clik("after");',
        ].join("\n"),
      ),
      [
        { of: "s", name: "clik", line: 6, text: "other() { return s.clik(); }" },
        { of: "s", name: "clik", line: 13, text: 'await s.clik("after");' },
      ],
    );
  });

  it.effect(
    "runCode refuses static computed typos and executes valid shadowed shorthand methods",
    () =>
      Effect.gen(function* () {
        const { sent, layer } = journaled();
        const bad = yield* runCode('await s["clik"]("a");').pipe(Effect.provide(layer));
        assert.isFalse(bad.ok);
        assert.include(
          bad.lines,
          "✗ line 1 uses s.clik, which s does not have: did you mean s.click?",
        );
        assert.strictEqual(sent.length, 0);

        const good = yield* runCode(
          'const util = { fmt(s: string) { return s.trim(); } };\nif (true) /s.unknown/.test("abc");\nfunction f(s = { hello: "hi" }) { return s.hello; }\nreturn `${util.fmt(" ok ")}:${f()}`;',
        ).pipe(Effect.provide(layer));
        assert.isTrue(good.ok, good.lines.join("\n"));
        assert.strictEqual(good.report.returned, "ok:hi");
      }),
  );
});

describe("warm worker host prototype isolation", () => {
  it.live("recycles a warm worker when a script mutates exposed host prototypes", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => drainWorkerPool());
      const { layer } = journaled();

      // Clean run warms the pool.
      const warm = yield* runCode(
        'return new URL("https://a.test").hostname + ":" + new TextDecoder().decode(new TextEncoder().encode("ok"));',
      ).pipe(Effect.provide(layer));
      assert.isTrue(warm.ok);
      assert.strictEqual(warm.report.returned, "a.test:ok");
      assert.strictEqual(workerPoolStats().idle, 1);

      // Run 1 mutates URL.prototype and finishes cleanly — worker must be tainted & terminated.
      const beforeMutate = workerPoolStats();
      const pollute = yield* runCode(
        '(URL.prototype as any).evil = 1;\nreturn (new URL("https://a.test") as any).evil;',
      ).pipe(Effect.provide(layer));
      assert.isTrue(pollute.ok, pollute.lines.join("\n"));
      assert.strictEqual(pollute.report.returned, 1);
      assert.strictEqual(workerPoolStats().reused, beforeMutate.reused + 1);
      assert.strictEqual(workerPoolStats().idle, 0, "tainted worker must not return to idle pool");

      // Run 2 runs in a fresh worker and must NOT see `evil` on URL.prototype.
      const next = yield* runCode(
        'return (new URL("https://a.test") as any).evil ?? "clean";',
      ).pipe(Effect.provide(layer));
      assert.isTrue(next.ok);
      assert.strictEqual(next.report.returned, "clean");
      assert.strictEqual(workerPoolStats().spawned, beforeMutate.spawned + 1);
      assert.strictEqual(workerPoolStats().idle, 1);

      // Also verify URLSearchParams.prototype, TextEncoder.prototype, TextDecoder.prototype, and host Object.prototype.
      const mutations = [
        {
          mutate: "(URLSearchParams.prototype as any).evil = 1;",
          check: 'return (new URLSearchParams() as any).evil ?? "clean";',
        },
        {
          mutate: "(TextEncoder.prototype as any).evil = 1;",
          check: 'return (new TextEncoder() as any).evil ?? "clean";',
        },
        {
          mutate: "(TextDecoder.prototype as any).evil = 1;",
          check: 'return (new TextDecoder() as any).evil ?? "clean";',
        },
        {
          mutate:
            'Object.defineProperty(URL.prototype, "hiddenEvil", { value: 1, enumerable: false });',
          check: 'return (new URL("https://a.test") as any).hiddenEvil ?? "clean";',
        },
        {
          mutate: "(Object.getPrototypeOf(structuredClone({})) as any).evil = 1;",
          check: 'return (structuredClone({}) as any).evil ?? "clean";',
        },
      ];
      for (const m of mutations) {
        const r1 = yield* runCode(m.mutate).pipe(Effect.provide(layer));
        assert.isTrue(r1.ok);
        assert.strictEqual(workerPoolStats().idle, 0, `expected taint for: ${m.mutate}`);
        const r2 = yield* runCode(m.check).pipe(Effect.provide(layer));
        assert.isTrue(r2.ok);
        assert.strictEqual(r2.report.returned, "clean", `leak detected for: ${m.mutate}`);
      }
    }),
  );
});

describe("the reply's cap", () => {
  it.effect(
    "what the script prints and returns is cut to fit, the run's own lines are kept, and the fields are cut the same",
    () =>
      Effect.gen(function* () {
        const { layer } = journaled();
        const reply = yield* runCode(
          'await s.click("a");\nfor (let i = 0; i < 2000; i++) console.log(`line ${i} `.padEnd(40, "."));\nreturn "x".repeat(30000);',
        ).pipe(Effect.provide(layer));
        const text = reply.lines.join("\n");
        assert.isBelow(text.length, REPLY_CAP + 200);
        assert.include(reply.lines, TRUNCATED);
        // The step, how the run ended and the view are all there.
        assert.match(reply.lines[0], /^✓ #1 /);
        assert.include(reply.lines, "ran 1 step in 0.0s");
        assert.deepStrictEqual(reply.lines.slice(-VIEW.lines.length), VIEW.lines);
        assert.isTrue(reply.report.truncated);
        assert.deepStrictEqual(
          reply.report.output,
          reply.lines.filter((l) => l.startsWith("line ")),
        );
        assert.isBelow(reply.report.output.length, 2000);
        const returned = reply.lines.find((l) => l.startsWith("returned "))!;
        assert.strictEqual(reply.report.returned, returned.slice("returned ".length));
        assert.isTrue(String(reply.report.returned).startsWith('"xxx'));
      }),
  );

  it.effect("a reply under the cap is left whole", () =>
    Effect.gen(function* () {
      const { layer } = journaled();
      const reply = yield* runCode('console.log("hi");\nreturn [1, { a: { b: { c: 2 } } }];').pipe(
        Effect.provide(layer),
      );
      assert.notInclude(reply.lines, TRUNCATED);
      // JSON, so nothing nested is left out.
      assert.include(reply.lines, 'returned [1,{"a":{"b":{"c":2}}}]');
      assert.deepStrictEqual(reply.report, {
        ok: true,
        steps: [],
        output: ["hi"],
        returned: [1, { a: { b: { c: 2 } } }],
        view: { url: "http://acme.dev/app.html", title: "Acme" },
      });
    }),
  );
});
