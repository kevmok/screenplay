import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import type { BrowserContext, Page } from "playwright";
import { requestFor, VERBS, type Request } from "../src/code-mode/api.js";
import {
  checkUnknownMembers,
  drainWorkerPool,
  Rehearsal,
  runCode,
  workerPoolStats,
} from "../src/code-mode/run.js";
import { resolveConfig } from "../src/config.js";
import { nativeCanvas } from "../src/compositor/canvas.js";
import { observe, observeWithRev, type Observation } from "../src/observe.js";
import { makeSessionClient } from "../src/protocol.js";
import { CommandQueue, layerHttp, layerServe, serverPort } from "../src/protocol-server.js";
import { exportScenario, replaceStepsBlock, stepsBlock, stepToCode } from "../src/runner/live.js";
import {
  DaemonBrowser,
  DO_OBS_CACHE_TTL_MS,
  DOM_REV_SCRIPT,
  makeCommandsLive,
  OBS_CACHE_TTL_MS,
  PageHealth,
  SessionFile,
} from "../src/runner/session-daemon.js";
import {
  isSessionAlive,
  type SessionInfo,
  type CommandReply,
} from "../src/runner/session-store.js";
import { Views } from "../src/runner/view.js";

const sessionInfo = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
  pid: process.pid,
  port: 1,
  // Intentionally unreachable CDP URL to prove /health is used instead of connectOverCDP.
  cdpUrl: "http://127.0.0.1:1",
  userDataDir: "/tmp/screenplay-turbo-test",
  startedAt: new Date().toISOString(),
  ...overrides,
});

describe("isSessionAlive fast /health ping", () => {
  it.live("returns true via GET /health without touching CDP", () =>
    Effect.gen(function* () {
      let hits = 0;
      const srv = createServer((req, res) => {
        if (req.method === "GET" && req.url === "/health") {
          hits++;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404).end();
      });
      yield* Effect.acquireRelease(
        Effect.callback<void>(
          (resume) => void srv.listen(0, "127.0.0.1", () => resume(Effect.void)),
        ),
        () => Effect.sync(() => srv.close()),
      );
      const port = (srv.address() as { port: number }).port;
      const t0 = Date.now();
      const alive = yield* isSessionAlive(sessionInfo({ controlPort: port }));
      const elapsed = Date.now() - t0;
      assert.isTrue(alive);
      assert.strictEqual(hits, 1);
      assert.isBelow(elapsed, 500);
    }).pipe(Effect.scoped),
  );

  it.live("returns false quickly when controlPort is closed or unhealthy", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* isSessionAlive(null));

      // Unhealthy server returning { ok: false }
      const bad = createServer((_, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
      });
      yield* Effect.acquireRelease(
        Effect.callback<void>(
          (resume) => void bad.listen(0, "127.0.0.1", () => resume(Effect.void)),
        ),
        () => Effect.sync(() => bad.close()),
      );
      const badPort = (bad.address() as { port: number }).port;
      assert.isFalse(yield* isSessionAlive(sessionInfo({ controlPort: badPort })));

      // Closed port fails immediately with ECONNREFUSED instead of waiting 4s for CDP.
      bad.close();
      const t0 = Date.now();
      assert.isFalse(yield* isSessionAlive(sessionInfo({ controlPort: badPort })));
      assert.isBelow(Date.now() - t0, 500);
    }).pipe(Effect.scoped),
  );
});

describe("Views.write Skia canvas rendering", () => {
  it.live("draws labelled JPEG on Skia canvas without spawning context.newPage()", () =>
    Effect.gen(function* () {
      const canvas = yield* nativeCanvas;
      const c = canvas.createCanvas(640, 360);
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#111827";
      ctx.fillRect(0, 0, 640, 360);
      const rawJpeg = c.toBuffer("image/jpeg", 80);

      let newPageCalls = 0;
      const mockContext = {
        newPage: () => {
          newPageCalls++;
          throw new Error("Views.write must not spawn throwaway tabs via context.newPage()");
        },
      } as unknown as BrowserContext;
      const mockPage = {
        viewportSize: () => ({ width: 640, height: 360 }),
        screenshot: async () => rawJpeg,
      } as unknown as Page;

      const obs: Observation = {
        url: "http://app.test/",
        title: "Demo",
        dialog: null,
        headings: ["Demo"],
        alerts: [],
        body: "Demo",
        focus: "",
        values: "",
        behind: 0,
        fingerprint: "abc123",
        elements: [
          {
            handle: "@e1",
            tag: "button",
            role: "button",
            name: "Create",
            nameFrom: "text",
            disabled: false,
            x: 40,
            y: 40,
            width: 120,
            height: 36,
            region: "main",
            label: 1,
          },
          {
            handle: "@e2",
            tag: "button",
            role: "button",
            name: "Hidden behind toast",
            nameFrom: "text",
            disabled: false,
            x: 200,
            y: 10,
            width: 100,
            height: 30,
            region: "main",
            covered: 'div "Toast"',
            label: 2,
          },
        ],
      };

      const views = yield* Views;
      const file = yield* views.write(mockContext, mockPage, obs, "step1");
      assert.strictEqual(newPageCalls, 0);
      assert.isTrue(existsSync(file));
      assert.isAbove(statSync(file).size, 1000);
    }).pipe(Effect.provide(Views.layer(98765)), Effect.scoped),
  );
});

describe("observe single-round-trip evaluation", () => {
  it("runs collectInventory and collectGist in one page.evaluate() call", async () => {
    let evaluateCalls = 0;
    const mockPage = {
      url: () => "http://app.test/dashboard",
      evaluate: async () => {
        evaluateCalls++;
        return {
          inv: {
            url: "http://app.test/dashboard",
            title: "Dashboard",
            viewport: { width: 1280, height: 720 },
            scrollHeight: 720,
            elements: [
              {
                handle: "@e1",
                tag: "button",
                role: "button",
                name: "Deploy",
                nameFrom: "text",
                disabled: false,
                x: 10,
                y: 20,
                width: 80,
                height: 30,
                region: "main",
              },
            ],
            ambiguous: [],
            truncated: false,
          },
          gist: {
            headings: ["Dashboard"],
            alerts: [],
            body: "Dashboard Deploy",
            focus: "",
            values: "",
          },
          domRev: 42,
        };
      },
    } as unknown as Page;

    const obs = await observe(mockPage);
    assert.strictEqual(evaluateCalls, 1);
    assert.strictEqual(obs.title, "Dashboard");
    assert.strictEqual(obs.elements[0]?.label, 1);

    const snap = await observeWithRev(mockPage);
    assert.strictEqual(evaluateCalls, 2);
    assert.strictEqual(snap.domRev, 42);
    assert.strictEqual(snap.observation.fingerprint, obs.fingerprint);
  });
});

describe("unknownMembers fast single-pass check", () => {
  it("matches all code-mode typo, shadowing, comment, string, template, and regex cases", async () => {
    const typos = await checkUnknownMembers(
      'await s.click("a");\nawait s.click("b");\nawait s.clik("c");\nawait journal.dorp([1]);',
    );
    assert.deepStrictEqual(typos, [
      { of: "s", name: "clik", line: 3, text: 'await s.clik("c");' },
      { of: "journal", name: "dorp", line: 4, text: "await journal.dorp([1]);" },
    ]);

    const local = await checkUnknownMembers(
      'for (const s of [{ x: 1 }]) console.log(s.x);\nawait s.waitfor("x").catch(() => {});',
    );
    assert.deepStrictEqual(local, [
      { of: "s", name: "waitfor", line: 2, text: 'await s.waitfor("x").catch(() => {});' },
    ]);

    const multiShadow = await checkUnknownMembers(
      [
        "const a = 1, s = { custom: () => 1 };",
        "s.custom();",
        "const fn = (journal) => journal.anything();",
        "const arrow = s => s.ok;",
        "function helper(s) { return s.prop; }",
        "try {} catch (s) { console.log(s.message); }",
      ].join("\n"),
    );
    assert.deepStrictEqual(multiShadow, []);

    const blockShadow = await checkUnknownMembers(
      '{ const s = { x: 1 }; console.log(s.x); }\nawait s.clik("after-block");',
    );
    assert.deepStrictEqual(blockShadow, [
      { of: "s", name: "clik", line: 2, text: 'await s.clik("after-block");' },
    ]);

    const nonAccess = await checkUnknownMembers(
      [
        "// s.nope() journal.nope()",
        "/* s.nope2() */",
        'const str = "s.nope3()";',
        "const tmpl = `s.nope4() ${s.click('ok')}`;",
        "const re = /s.nope5/g;",
        "const obj = { s: { nope6: 1 }, journal: { nope7: 2 } };",
        "console.log(obj.s.nope6, obj.journal.nope7);",
        "const ratio = 10 / 2;",
      ].join("\n"),
    );
    assert.deepStrictEqual(nonAccess, []);

    const insideTemplate = await checkUnknownMembers("const t = `${s.clik('x')}`;");
    assert.deepStrictEqual(insideTemplate, [
      { of: "s", name: "clik", line: 1, text: "const t = `${s.clik('x')}`;" },
    ]);
  });
});

describe("warm worker pool, view: false steps, and settle options", () => {
  const mockDaemon = () => {
    const sent: Request[] = [];
    const layer = Layer.succeed(
      Rehearsal,
      Rehearsal.of({
        send: (request) => {
          sent.push(request);
          if (request.path === "/look") {
            const withView = request.body.view !== false;
            return Effect.succeed<CommandReply>({
              ok: true,
              lines: ['/app  "Demo"', ...(withView ? ["view: /tmp/look.jpg"] : [])],
              ...(withView ? { view: "/tmp/look.jpg" } : {}),
            });
          }
          return Effect.succeed<CommandReply>({
            ok: true,
            lines: [`✓ #1 ${request.body.verb}`],
          });
        },
      }),
    ).pipe(Layer.merge(NodeWorkerPlatform.layerPlatform));
    return { sent, layer };
  };

  it.live("reuses 1 warm worker across clean runs and recycles on infinite loop timeout", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => drainWorkerPool());
      const before = workerPoolStats();
      const { layer } = mockDaemon();

      const r1 = yield* runCode('await s.click("a"); return 1;').pipe(Effect.provide(layer));
      assert.isTrue(r1.ok);
      assert.strictEqual(r1.report.returned, 1);

      const r2 = yield* runCode('await s.click("b"); return 2;').pipe(Effect.provide(layer));
      assert.isTrue(r2.ok);
      assert.strictEqual(r2.report.returned, 2);

      const r3 = yield* runCode('await s.click("c"); return 3;').pipe(Effect.provide(layer));
      assert.isTrue(r3.ok);
      assert.strictEqual(r3.report.returned, 3);

      const afterClean = workerPoolStats();
      assert.strictEqual(afterClean.spawned - before.spawned, 1, "only 1 worker should spawn");
      assert.strictEqual(afterClean.reused - before.reused, 2, "runs 2 and 3 should reuse worker");
      assert.strictEqual(afterClean.idle, 1);

      // Infinite loop must terminate the worker instead of returning it to the pool.
      const stuck = yield* runCode("while (true) {}", { timeoutMs: 250 }).pipe(
        Effect.provide(layer),
      );
      assert.isFalse(stuck.ok);
      assert.strictEqual(workerPoolStats().idle, 0);

      // Next clean run spawns a fresh worker and warms the pool again.
      const recovered = yield* runCode("return 42;").pipe(Effect.provide(layer));
      assert.isTrue(recovered.ok);
      assert.strictEqual(recovered.report.returned, 42);
      assert.strictEqual(workerPoolStats().idle, 1);
      assert.strictEqual(workerPoolStats().spawned - afterClean.spawned, 1);
    }),
  );

  describe("unref'd warm worker process exit", () => {
    let exitResult: { code: number | null; stderr: string; timedOut: boolean } | undefined;
    beforeAll(async () => {
      exitResult = await new Promise((resolve) => {
        const script = `
          import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
          import { Effect, Layer } from "effect";
          import { Rehearsal, runCode, workerPoolStats } from "./src/code-mode/run.ts";
          const layer = Layer.succeed(
            Rehearsal,
            Rehearsal.of({ send: () => Effect.succeed({ ok: true, lines: ['/ "ok"'] }) }),
          ).pipe(Layer.merge(NodeWorkerPlatform.layerPlatform));
          await Effect.runPromise(runCode("return 7;").pipe(Effect.provide(layer)));
          if (workerPoolStats().idle !== 1) process.exit(2);
          // Do NOT drain the pool or call process.exit(0): rely on unref() for natural exit.
        `;
        const child = spawn(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", script],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stderr = "";
        child.stderr.on("data", (d) => (stderr += String(d)));
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve({ code: null, stderr, timedOut: true });
        }, 15_000);
        child.on("exit", (code) => {
          clearTimeout(timer);
          resolve({ code, stderr, timedOut: false });
        });
      });
    }, 20_000);

    it("an idle warm worker is unref'd so a process exits cleanly without hanging", () => {
      assert.isDefined(exitResult);
      assert.isFalse(
        exitResult!.timedOut,
        `Process hung with idle warm worker: ${exitResult!.stderr}`,
      );
      assert.strictEqual(exitResult!.code, 0, exitResult!.stderr);
    });
  });

  it.effect("sends view: false on intermediate /do steps and honors screenshot: false", () =>
    Effect.gen(function* () {
      const { sent, layer } = mockDaemon();
      const noShot = yield* runCode('await s.click("a");\nawait s.press("Enter");', {
        screenshot: false,
      }).pipe(Effect.provide(layer));
      assert.isTrue(noShot.ok);
      assert.isUndefined(noShot.view);
      const doReqs = sent.filter((r) => r.path === "/do");
      assert.strictEqual(doReqs.length, 2);
      for (const req of doReqs) assert.strictEqual(req.body.view, false);
      const lookReq = sent.find((r) => r.path === "/look")!;
      assert.deepStrictEqual(lookReq.body, { view: false });

      sent.length = 0;
      const withShot = yield* runCode('await s.click("a");', { screenshot: true }).pipe(
        Effect.provide(layer),
      );
      assert.isTrue(withShot.ok);
      assert.strictEqual(withShot.view, "/tmp/look.jpg");
      assert.deepStrictEqual(sent.find((r) => r.path === "/look")!.body, { view: true });
    }),
  );

  it("supports optional { settle: false } on s.click and s.press", () => {
    const click = VERBS.find((v) => v.name === "click")!;
    const press = VERBS.find((v) => v.name === "press")!;

    const clickStr = requestFor(click, ["Save", { settle: false }]);
    assert.ok("request" in clickStr);
    assert.strictEqual(clickStr.request.body.settle, false);

    const clickRole = requestFor(click, [{ role: "button", name: "Save" }, { settle: false }]);
    assert.ok("request" in clickRole);
    assert.strictEqual(clickRole.request.body.settle, false);

    const pressKey = requestFor(press, ["Enter", { settle: false }]);
    assert.ok("request" in pressKey);
    assert.strictEqual(pressKey.request.body.settle, false);
  });
});

describe("SessionDaemon turbo view, settle, and observation cache", () => {
  /** Builds a real SessionRpcs server over mock Page/Views so we test the actual daemon handlers with zero Chromium. */
  const makeDaemonHarness = () => {
    const stateDir = mkdtempSync(join(tmpdir(), "screenplay-daemon-turbo-"));
    const journalPath = join(stateDir, "journal.json");
    let domRev = 1;
    let snapshotCalls = 0;
    let quietCalls = 0;
    let viewWriteCalls = 0;
    let elements = [
      {
        handle: "@e1",
        tag: "button",
        role: "button",
        name: "Ping",
        nameFrom: "text",
        disabled: false,
        x: 100,
        y: 100,
        width: 80,
        height: 32,
        region: "main",
      },
    ];
    let headings = ["App"];
    let body = "App Ping";
    let onPress: (() => void) | undefined;
    const listeners = new Map<string, Array<(...args: any[]) => void>>();

    const emptyLocator = {
      count: async () => 0,
      nth: () => ({
        boundingBox: async () => null,
        evaluate: async () => null,
      }),
    };

    const mockPage = {
      url: () => "http://app.test/",
      viewportSize: () => ({ width: 1280, height: 720 }),
      mainFrame: () => ({}),
      on: (event: string, fn: (...args: any[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
      waitForLoadState: async () => undefined,
      keyboard: {
        press: async () => {
          onPress?.();
        },
      },
      mouse: {
        move: async () => undefined,
        down: async () => undefined,
        up: async () => undefined,
        click: async () => undefined,
      },
      getByRole: () => emptyLocator,
      getByText: () => emptyLocator,
      locator: () => emptyLocator,
      evaluate: async (fn: unknown, arg?: unknown) => {
        const src = String(fn);
        if (src.includes("MutationObserver") && src.includes("getAnimations")) {
          quietCalls++;
          return true;
        }
        if (src.includes("__spDomRev") && !src.includes("inv")) {
          return domRev;
        }
        if (arg && typeof arg === "object" && "max" in arg) {
          snapshotCalls++;
          return {
            inv: {
              url: "http://app.test/",
              title: "App",
              viewport: { width: 1280, height: 720 },
              scrollHeight: 720,
              elements: elements.map((el) => ({ ...el })),
              ambiguous: [],
              truncated: false,
            },
            gist: {
              headings: [...headings],
              alerts: [],
              body,
              focus: "",
              values: "",
            },
            domRev,
          };
        }
        return undefined;
      },
    } as unknown as Page;

    const daemonLayer = layerServe.pipe(
      Layer.provide(makeCommandsLive({ stateDir, journalPath })),
      Layer.provide(CommandQueue.layer((w, ms) => `timeout ${w} ${ms}`)),
      Layer.provide(Layer.succeed(SessionFile, SessionFile.of({ publish: () => Effect.void }))),
      Layer.provide(
        Layer.succeed(
          PageHealth,
          PageHealth.of({
            watch: () => {},
            drain: () => [],
            crashed: () => false,
            networkBusy: () => false,
          }),
        ),
      ),
      Layer.provide(
        Layer.succeed(
          Views,
          Views.of({
            dir: stateDir,
            write: () => {
              viewWriteCalls++;
              return Effect.succeed(join(stateDir, `v-${viewWriteCalls}.jpg`));
            },
            writeBuffer: () => {
              viewWriteCalls++;
              return Effect.succeed(join(stateDir, `vb-${viewWriteCalls}.jpg`));
            },
          }),
        ),
      ),
      Layer.provide(
        Layer.succeed(
          DaemonBrowser,
          DaemonBrowser.of({
            cfg: resolveConfig({}),
            context: {} as BrowserContext,
            page: mockPage,
            warnings: [],
            cdpPort: 0,
          }),
        ),
      ),
      Layer.provideMerge(layerHttp),
    );

    return {
      daemonLayer,
      cleanup: () => rmSync(stateDir, { recursive: true, force: true }),
      bumpRev: () => ++domRev,
      setPageState: (next: { elements?: typeof elements; headings?: string[]; body?: string }) => {
        if (next.elements) elements = next.elements;
        if (next.headings) headings = next.headings;
        if (next.body !== undefined) body = next.body;
      },
      setOnPress: (fn: (() => void) | undefined) => {
        onPress = fn;
      },
      counts: () => ({ snapshotCalls, quietCalls, viewWriteCalls }),
    };
  };

  it.live(
    "honors DoRequest view: false, settle: false, and caches observations across Look/Do",
    () => {
      const h = makeDaemonHarness();
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => h.cleanup()));
        const controlPort = yield* serverPort;
        const client = yield* makeSessionClient(controlPort);

        // 1. Five consecutive Look({ view: false }) calls while domRev is unchanged => only 1 full observe()!
        for (let i = 0; i < 5; i++) {
          const res = yield* client.Look({ view: false });
          assert.isTrue(res.ok);
          assert.isUndefined(res.view);
        }
        assert.strictEqual(h.counts().snapshotCalls, 1, "expected cached observation for Look");
        assert.strictEqual(h.counts().viewWriteCalls, 0);

        // Bumping __spDomRev invalidates the cache on the very next Look.
        h.bumpRev();
        yield* client.Look({ view: false });
        assert.strictEqual(h.counts().snapshotCalls, 2);

        // 2. DoRequest press with view: false & settle: false:
        //    - reuses cached `before` (0 extra walk for `before`, 1 walk for `after`)
        //    - skips settle (`pageQuiet` stays 0)
        //    - skips unchanged-press poll (<200ms)
        //    - skips Views.write (viewWriteCalls stays 0)
        const t0 = Date.now();
        const fast = yield* client.Do({
          verb: "press",
          args: ["Enter"],
          view: false,
          settle: false,
        });
        assert.isTrue(fast.ok);
        assert.isUndefined(fast.view);
        assert.isBelow(Date.now() - t0, 300);
        assert.strictEqual(h.counts().quietCalls, 0);
        assert.strictEqual(h.counts().viewWriteCalls, 0);
        assert.strictEqual(h.counts().snapshotCalls, 3, "reused cached before, walked after once");

        // 3. DoRequest press with default settle on unchanged page:
        //    - runs settle (quietCalls increases)
        //    - polls up to ~900ms (never 3000ms) AND skips full observe() on ticks where domRev is unchanged!
        //    - draws view (viewWriteCalls becomes 1)
        const t1 = Date.now();
        const normal = yield* client.Do({ verb: "press", args: ["Enter"] });
        const elapsed = Date.now() - t1;
        assert.isTrue(normal.ok);
        assert.isDefined(normal.view);
        assert.isAbove(elapsed, 750);
        assert.isBelow(elapsed, 2000, "unchanged poll should be capped at ~900ms, not 3000ms");
        assert.strictEqual(h.counts().quietCalls, 1);
        assert.strictEqual(h.counts().viewWriteCalls, 1);
        // 1 fresh snapshot for `after` + 1 mandatory final fresh look before declaring unchanged
        // (intermediate poll ticks still skipped full observe() while __spDomRev stayed flat).
        assert.strictEqual(h.counts().snapshotCalls, 5);
      }).pipe(Effect.provide(h.daemonLayer), Effect.scoped);
    },
  );

  it("DOM_REV_SCRIPT observes existing/added/attached shadow roots and CSS/layout/visibility events", () => {
    interface MockNode {
      shadowRoot?: MockNode | null;
      children: MockNode[];
      querySelectorAll: (sel: string) => MockNode[];
      attachShadow?: (init: { mode: string }) => MockNode;
    }
    const makeNode = (children: MockNode[] = [], shadowRoot: MockNode | null = null): MockNode => {
      const node: MockNode = {
        shadowRoot,
        children,
        querySelectorAll: () => {
          const out: MockNode[] = [];
          const walk = (list: MockNode[]) => {
            for (const c of list) {
              out.push(c);
              walk(c.children);
            }
          };
          walk(node.children);
          return out;
        },
      };
      return node;
    };

    const observers = new Map<
      MockNode,
      Array<(records: Array<{ addedNodes: MockNode[] }>) => void>
    >();
    class MockMutationObserver {
      private readonly cb: (records: Array<{ addedNodes: MockNode[] }>) => void;
      constructor(cb: (records: Array<{ addedNodes: MockNode[] }>) => void) {
        this.cb = cb;
      }
      observe(target: MockNode) {
        const list = observers.get(target) ?? [];
        list.push(this.cb);
        observers.set(target, list);
      }
    }
    const triggerMutation = (target: MockNode, addedNodes: MockNode[] = []) => {
      for (const cb of observers.get(target) ?? []) cb([{ addedNodes }]);
    };

    const windowListeners = new Map<string, Array<() => void>>();
    const documentListeners = new Map<string, Array<() => void>>();
    const dispatch = (map: Map<string, Array<() => void>>, event: string) => {
      for (const fn of map.get(event) ?? []) fn();
    };

    const nestedShadow = makeNode();
    const innerHost = makeNode([], nestedShadow);
    const existingShadow = makeNode([innerHost]);
    const existingHost = makeNode([], existingShadow);
    const docEl = makeNode([existingHost]);

    class MockElement {
      shadowRoot: MockNode | null = null;
      attachShadow() {
        const sr = makeNode();
        this.shadowRoot = sr;
        return sr;
      }
    }

    const sandbox: Record<string, unknown> = {
      MutationObserver: MockMutationObserver,
      Element: MockElement,
      document: {
        documentElement: docEl,
        addEventListener: (ev: string, fn: () => void) => {
          const list = documentListeners.get(ev) ?? [];
          list.push(fn);
          documentListeners.set(ev, list);
        },
      },
      window: {
        addEventListener: (ev: string, fn: () => void) => {
          const list = windowListeners.get(ev) ?? [];
          list.push(fn);
          windowListeners.set(ev, list);
        },
      },
    };
    vm.runInNewContext(DOM_REV_SCRIPT, sandbox);
    const win = sandbox.window as { __spDomRev: number };
    assert.strictEqual(win.__spDomRev, 0);

    // Mutation inside an existing open shadow root and its nested shadow root bumps __spDomRev.
    triggerMutation(existingShadow);
    assert.strictEqual(win.__spDomRev, 1);
    triggerMutation(nestedShadow);
    assert.strictEqual(win.__spDomRev, 2);

    // Dynamically added node with an open shadow root gets watched automatically.
    const lateShadow = makeNode();
    const lateHost = makeNode([], lateShadow);
    triggerMutation(docEl, [lateHost]);
    assert.strictEqual(win.__spDomRev, 3);
    triggerMutation(lateShadow);
    assert.strictEqual(win.__spDomRev, 4);

    // Calling Element.prototype.attachShadow() bumps __spDomRev and watches the new shadow root.
    const dynEl = new MockElement();
    const attached = dynEl.attachShadow();
    assert.strictEqual(win.__spDomRev, 5);
    triggerMutation(attached);
    assert.strictEqual(win.__spDomRev, 6);

    // CSS transition/animation, resize, and visibilitychange all bump __spDomRev.
    for (const ev of ["transitionend", "animationend", "animationstart", "resize"]) {
      const before = win.__spDomRev;
      dispatch(windowListeners, ev);
      assert.strictEqual(win.__spDomRev, before + 1, `${ev} should bump __spDomRev`);
    }
    const beforeVis = win.__spDomRev;
    dispatch(documentListeners, "visibilitychange");
    assert.strictEqual(win.__spDomRev, beforeVis + 1, "visibilitychange should bump __spDomRev");
  });

  it.live(
    "expires cachedObs after TTL, refreshes doCommand on stale/missing target, and runs final fresh look on unchanged press",
    () => {
      const h = makeDaemonHarness();
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => h.cleanup()));
        const controlPort = yield* serverPort;
        const client = yield* makeSessionClient(controlPort);

        // 1. Look caches within OBS_CACHE_TTL_MS, then expires after TTL even if __spDomRev never changes.
        yield* client.Look({ view: false });
        yield* client.Look({ view: false });
        assert.strictEqual(h.counts().snapshotCalls, 1);

        yield* Effect.sleep(OBS_CACHE_TTL_MS + 40);
        yield* client.Look({ view: false });
        assert.strictEqual(h.counts().snapshotCalls, 2, "expired cachedObs must force fresh walk");

        // 2. doCommand refreshes cachedObs if older than DO_OBS_CACHE_TTL_MS (200ms), even within 500ms.
        yield* Effect.sleep(DO_OBS_CACHE_TTL_MS + 40);
        const staleDo = yield* client.Do({
          verb: "press",
          args: ["Enter"],
          view: false,
          settle: false,
        });
        assert.isTrue(staleDo.ok);
        // 1 refresh for `before` (>200ms) + 1 fresh walk for `after` = +2 snapshots (total 4).
        assert.strictEqual(h.counts().snapshotCalls, 4);

        // 3. doCommand immediately refreshes if target is missing from cachedObs (e.g. silent shadow reveal).
        h.setPageState({
          elements: [
            {
              handle: "@e1",
              tag: "button",
              role: "button",
              name: "Ping",
              nameFrom: "text",
              disabled: false,
              x: 100,
              y: 100,
              width: 80,
              height: 32,
              region: "main",
            },
            {
              handle: "@e2",
              tag: "button",
              role: "button",
              name: "ShadowSave",
              nameFrom: "text",
              disabled: false,
              x: 240,
              y: 100,
              width: 90,
              height: 32,
              region: "main",
            },
          ],
          body: "App Ping ShadowSave",
        });
        const foundAfterRefresh = yield* client.Do({
          verb: "click",
          args: ["ShadowSave"],
          view: false,
          settle: false,
        });
        assert.isTrue(
          foundAfterRefresh.ok,
          `expected click to refresh and find ShadowSave: ${foundAfterRefresh.lines.join("\n")}`,
        );
        // Missed in cachedObs -> refreshed `before` (5) -> fresh `after` (6).
        assert.strictEqual(h.counts().snapshotCalls, 6);

        // 4. Unchanged-press polling loop ALWAYS runs a final fresh look before declaring "no visible change",
        //    catching a silent CSS/closed-shadow change that never bumped __spDomRev!
        h.setOnPress(() => {
          setTimeout(() => {
            // Mutate visible page state WITHOUT bumping __spDomRev!
            h.setPageState({
              headings: ["App", "Transition Done"],
              body: "App Ping ShadowSave Transition Done",
            });
          }, 150);
        });
        const silentReveal = yield* client.Do({
          verb: "press",
          args: ["Enter"],
          view: false,
        });
        assert.isTrue(silentReveal.ok);
        assert.notInclude(
          silentReveal.lines.join("\n"),
          "no visible change",
          "final fresh look must detect silent change without __spDomRev bump",
        );
        assert.include(silentReveal.lines.join("\n"), "Transition Done");
      }).pipe(Effect.provide(h.daemonLayer), Effect.scoped);
    },
  );
});

describe("export streamlining: replaceStepsBlock force and exportScenario pacing", () => {
  it("replaceStepsBlock refuses hand-edited block unless force: true", () => {
    const initialBlock = stepsBlock("http://app.test/", [
      {
        id: 1,
        step: { verb: "click", target: { role: "button", name: "Go" } },
        code: stepToCode({ verb: "click", target: { role: "button", name: "Go" } }),
        urlBefore: "http://app.test/",
        urlAfter: "http://app.test/",
        stateBefore: "a",
        stateAfter: "b",
        ok: true,
      },
    ]);
    const file = exportScenario({
      name: "demo",
      startUrl: "http://app.test/",
      block: initialBlock,
      pkg: "screenplay-video",
    });
    const handEdited = file.replace('name: "Go"', 'name: "HandEdited"');
    const nextBlock = stepsBlock("http://app.test/", [
      {
        id: 1,
        step: { verb: "click", target: { role: "button", name: "Updated" } },
        code: stepToCode({ verb: "click", target: { role: "button", name: "Updated" } }),
        urlBefore: "http://app.test/",
        urlAfter: "http://app.test/",
        stateBefore: "a",
        stateAfter: "b",
        ok: true,
      },
    ]);

    const refused = replaceStepsBlock(handEdited, nextBlock);
    assert.isUndefined(refused.source);
    assert.include(refused.refused ?? "", "edited by hand");

    const forced = replaceStepsBlock(handEdited, nextBlock, "steps", { force: true });
    assert.isDefined(forced.source);
    assert.include(forced.source!, 'name: "Updated"');
    assert.include(forced.source!, 'name: "demo"');
  });

  it("exportScenario avoids stacked waits around leading wait/zoom and trailing wait", () => {
    const zoomedBlock = stepsBlock("http://app.test/", [
      {
        id: 1,
        step: { verb: "zoom", target: { role: "group", name: "Chart" } },
        code: stepToCode({ verb: "zoom", target: { role: "group", name: "Chart" } }),
        urlBefore: "http://app.test/",
        urlAfter: "http://app.test/",
        stateBefore: "a",
        stateAfter: "a",
        ok: true,
      },
    ]);
    const out = exportScenario({
      name: "zoomed",
      startUrl: "http://app.test/",
      block: zoomedBlock,
      pkg: "screenplay-video",
    });
    assert.notInclude(out, "await s.startRecording();\n    await s.wait(800);");
    assert.include(out, "await s.wait(1400);");
    assert.notInclude(out, "await s.wait(1200);\n    await s.stopRecording();");
  });
});
