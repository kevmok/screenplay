import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { createCanvas, Image } from "@napi-rs/canvas";
import { afterAll, beforeAll, test } from "vitest";
import {
  defineScenario,
  planDirectedStage,
  recordScenario,
  renderRecording,
  type RecordResult,
  type RenderResult,
} from "../src/index.js";
import { readLayoutLog } from "../src/layout-log.js";
import { readManifest } from "../src/compositor/render.js";
import { readTake } from "../src/schema/take.js";

const dir = mkdtempSync(join(tmpdir(), "screenplay-devflow-"));
const secret = "violet-deploy-secret-930";
const closed: string[] = [];
let recording: RecordResult, movie: RenderResult;
let terminal = "",
  diff = "",
  webText = "";
let pty = false;
const logs: string[] = [];
beforeAll(async () => {
  let subscriber: ServerResponse | undefined;
  const subscribed = Promise.withResolvers<void>();
  const server = createServer((req, res) => {
    if (req.url === "/status") {
      subscriber = res;
      subscribed.resolve();
      return;
    }
    if (req.url === "/deploy" && req.method === "POST") {
      subscriber?.setHeader("X-Request-Id", "req-42");
      subscriber?.end("Online");
      return res.end("deployed");
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><body style="background:#dde7ff">
      <button onclick="subscribe()">Subscribe</button>
      <div role="status" style="padding:30px"></div><p>${secret}</p>
      <script>async function subscribe() {
        const status = document.querySelector('[role=status]');
        status.setAttribute("aria-busy", "true");
        status.textContent = "Waiting";
        status.textContent = await (await fetch('/status', { headers: { 'X-Request-Id': 'watch-7' } })).text();
        status.removeAttribute("aria-busy");
      }</script>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}`;
    recording = await recordScenario(
      defineScenario(
        {
          viewport: { width: 480, height: 288, deviceScaleFactor: 1 },
          output: { width: 640, height: 360, fps: 15 },
          frame: { padding: 16, window: "minimal", background: "#182137" },
          terminal: { env: { TOKEN: secret }, secrets: { env: ["TOKEN"] } },
        },
        async (s) => {
          s.director.enable({ transitionMs: 100, pulseMs: 480 });
          const [cli, code, web] = await Promise.all([
            s.surface("cli", { kind: "terminal", cols: 64, rows: 16, match: /PTY-ready/ }),
            s.surface("code", { kind: "code", lang: "ts", code: "const live = false;" }),
            s.actor("web", { correlationHeader: "X-Request-Id" }),
          ]);
          for (const [id, handle] of [
            ["cli", cli],
            ["code", code],
            ["web", web],
          ] as const) {
            assert.equal(handle.stage, s.stage);
            handle.page.context().on("close", () => closed.push(id));
          }
          assert.equal(new Set([cli.page, code.page, web.page]).size, 3);
          const skipped = await s.surface("desktop", {
            kind: "native",
            app: { name: "Unattached" },
          });
          assert.equal(skipped, undefined);
          await s.startRecording();
          await web.goto(url);
          await web.click("button");
          await subscribed.promise;
          await web.waitFor("text=Waiting");
          assert.ok(subscriber);
          // This shell blocks on real PTY input while the other two pages keep working.
          await cli.terminal.run(
            `test -t 1 && printf 'PTY-%s\\n' ready; printf '%s\\n' "$TOKEN"; read action; curl -fsS -X POST ${url}/deploy`,
          );
          await cli.terminal.waitFor(/PTY-ready/);
          pty = cli.terminal.snapshot().lines.join("\n").includes("PTY-ready");
          await code.code({
            title: "release.ts",
            lang: "ts",
            highlightLines: [2],
            reveal: 120,
            diff: `-const live = false;\n+const live = true;\n+const key = "${secret}";`,
          });
          const change = await code.page.locator("main").innerText();
          assert.match(change, /\[secret:TOKEN\]/);
          assert.ok(!change.includes(secret));
          s.emit("deploy", {
            from: "cli",
            to: "web",
            correlationId: "req-42",
            detail: { credential: secret },
          });
          await cli.terminal.type("publish");
          await Promise.all([cli.terminal.key("Enter"), web.waitFor("text=Online")]);
          assert.equal(await cli.terminal.waitForExit(), 0);
          await web.move('[role="status"]');
          await code.code({
            lang: "ts",
            diff: "+export const published = true;\n+export const status = 'Online';",
            reveal: 180,
          });
          terminal = await cli.page.locator("main").innerText();
          diff = await code.page.locator("main").innerHTML();
          webText = await web.page.locator("body").innerText();
          await s.pauseRecording();
          s.emit("offstage", { from: "web" });
          await s.resumeRecording();
          await web.move("button");
          // A reading beat on the master immediately follows an actor-only repaint.
          // Fast capture must show the result for that beat, even without a root step.
          await web.page.evaluate(() => {
            document.body.style.background = "#19c045";
          });
          await s.wait(s.director.rules!.pulseMs!);
        },
      ),
      { outDir: dir, session: false, log: (msg) => logs.push(msg) },
    );
    movie = await renderRecording({ recordingDir: dir, noSaveLook: true });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}, 60000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a real PTY drives a live browser subscription alongside an independent highlighted diff", () => {
  assert.ok(pty);
  assert.match(terminal, /deployed/);
  assert.match(terminal, /\[secret:TOKEN\]/);
  assert.match(diff, /line added/);
  assert.match(diff, /class="keyword"/);
  assert.match(webText, /Online/);
  for (const text of [terminal, diff, webText, ...logs]) assert.ok(!text.includes(secret));
  assert.deepEqual(closed.sort(), ["cli", "code", "web"]);
  assert.ok(logs.some((msg) => msg.includes("Skipping native surface")));
  assert.equal(movie.renderer, "native");
  assert.ok(movie.frames > 10 && movie.contactSheet && existsSync(movie.contactSheet));
  assert.equal(readFileSync(movie.outFile).toString("ascii", 4, 8), "ftyp");
});

test("all captured artifacts share a clock and only masked signals inside recorded segments survive", async () => {
  const take = await Effect.runPromise(readTake(dir));
  assert.ok(take && take.version === 2);
  assert.deepEqual(take.director, { transitionMs: 100, pulseMs: 480 });
  assert.deepEqual(
    take.surfaces.map((s) => [s.id, s.kind]),
    [
      ["cli", "terminal"],
      ["code", "code"],
      ["web", "browser"],
    ],
  );
  assert.equal(take.stageEvents.length, 0);
  assert.ok(!readFileSync(recording.manifestPath, "utf8").includes(secret));
  const start = recording.manifest.events.find(
    (e) => e.type === "recording" && e.state === "start",
  )!.t;
  assert.ok(
    take.signals.every(
      (s, i) =>
        s.t >= start && s.t <= recording.manifest.duration && (!i || take.signals[i - 1].t <= s.t),
    ),
  );
  const names = new Set(take.signals.map((s) => s.name));
  for (const name of [
    "terminal.run",
    "terminal.match",
    "terminal.exit",
    "code.reveal",
    "browser.click",
    "browser.dom",
    "browser.nav",
    "browser.response",
    "deploy",
  ])
    assert.ok(names.has(name), name);
  assert.ok(!names.has("offstage"));
  assert.equal(take.signals.filter((s) => s.name === "terminal.match").length, 1);
  assert.ok(
    take.signals.some((s) => s.name === "browser.request" && s.correlationId === "watch-7"),
  );
  assert.ok(
    take.signals.some(
      (s) =>
        s.name === "browser.response" &&
        s.correlationId === "req-42" &&
        s.detail === "GET /status → 200",
    ),
  );
  assert.ok(take.signals.some((s) => s.name === "browser.dom" && s.rect && s.rect.height > 0));
  assert.deepEqual(take.signals.find((s) => s.name === "deploy")?.detail, {
    credential: "[secret:TOKEN]",
  });
  const direction = planDirectedStage({ take, durationMs: recording.manifest.duration });
  assert.ok(
    direction.links.some((l) => l.from === "cli" && l.to === "web" && l.badge === "req-42"),
  );
  for (const surface of take.surfaces) {
    const path = join(dir, surface.dir);
    const { manifest } = await Effect.runPromise(readManifest(join(path, "manifest.json")));
    assert.equal(manifest.duration, recording.manifest.duration);
    if (surface.id === "web") {
      const last = manifest.frames.at(-1)!;
      const image = new Image();
      image.src = readFileSync(join(path, "frames", last.file));
      const ctx = createCanvas(image.width, image.height).getContext("2d");
      ctx.drawImage(image, 0, 0);
      const [r, g, b] = ctx.getImageData(image.width - 10, image.height - 10, 1, 1).data;
      assert.ok(g > r * 2 && g > b * 2, "the final actor repaint must reach the take");
      assert.ok(last.t < manifest.duration - 200, "the repaint must precede the reading beat");
      assert.ok(
        manifest.events.some(
          (e) => e.type === "loading" && e.what === "role=status" && e.end > e.t,
        ),
      );
    }
    assert.ok(manifest.frames.length > 1);
    assert.ok(
      manifest.frames.every(
        (f) => f.t <= manifest.duration && existsSync(join(path, "frames", f.file)),
      ),
    );
    assert.deepEqual(
      manifest.events.filter((e) => e.type === "recording"),
      recording.manifest.events.filter((e) => e.type === "recording"),
    );
    assert.ok((await Effect.runPromise(readLayoutLog(path)))?.snapshots.length);
    for (const file of ["manifest.json", "layout.jsonl"])
      assert.ok(!readFileSync(join(path, file), "utf8").includes(secret));
  }
});
