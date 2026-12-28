import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { createCanvas, Image } from "@napi-rs/canvas";
import { afterAll, beforeAll, test } from "vitest";
import { renderRecording, readManifest, type RenderResult } from "../src/compositor/render.js";
import { readLayoutLog } from "../src/layout-log.js";
import { recordScenario, type RecordResult } from "../src/runner/index.js";
import { defineScenario } from "../src/scenario.js";
import { readTake } from "../src/schema/take.js";

const outDir = mkdtempSync(join(tmpdir(), "screenplay-stage-"));
const closed: string[] = [];
const secret = "only-alice-has-this-token";
let result: RecordResult;
let video: RenderResult;

beforeAll(async () => {
  let clicked = false;
  const server = createServer((req, res) => {
    if (req.url === "/click") clicked = true;
    if (req.url === "/status" || req.url === "/click") return res.end(String(clicked));
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html>
    <style>body {background:#1960bf} @media(prefers-color-scheme:dark){body{background:#951e35}}</style>
    <button onclick="fetch('/click')">Send</button><div id="message"></div>
    <script>
    async function check(){
      const done = await (await fetch('/status')).text();
      if(done === "true") document.querySelector("#message").textContent="Received";
      else requestAnimationFrame(check);
    }
    check();
    </script>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}`;
    result = await recordScenario(
      defineScenario(
        {
          viewport: { width: 400, height: 300, deviceScaleFactor: 1 },
          output: { width: 640, height: 320, fps: 12 },
          frame: { padding: 12, window: "macos", background: "#141723" },
        },
        async (s) => {
          const browser = s.page.context().browser()!;
          const count = browser.contexts().length;
          await assert.rejects(s.actor("alice", { url: "invalid://missing" }), /goto|navigat|URL/i);
          assert.equal(browser.contexts().length, count);
          const [alice, bob] = await Promise.all([
            s.actor("alice", {
              url,
              color: "#c84c33",
              colorScheme: "dark",
              storageState: {
                cookies: [],
                origins: [{ origin: url, localStorage: [{ name: "token", value: secret }] }],
              },
            }),
            s.actor("bob", { url, label: "Bob", colorScheme: "light", viewport: { width: 384 } }),
          ]);
          alice.page.context().on("close", () => closed.push("alice"));
          bob.page.context().on("close", () => closed.push("bob"));
          assert.notEqual(alice.page.context(), bob.page.context());
          assert.equal(alice.stage, s.stage);
          assert.equal(bob.stage, s.stage);
          assert.equal(await alice.page.evaluate(() => localStorage.getItem("token")), secret);
          assert.equal(await bob.page.evaluate(() => localStorage.getItem("token")), null);
          assert.equal(
            await alice.page.evaluate(() => matchMedia("(prefers-color-scheme:dark)").matches),
            true,
          );
          assert.equal(await bob.page.evaluate(() => innerWidth), 384);
          await assert.rejects(s.actor("Alice"), /unique/);
          await assert.rejects(s.actor("../bob"), /valid surface/);
          await s.layout("split");
          await s.startRecording();
          await Promise.all([alice.click("button"), bob.waitFor("text=Received")]);
          await s.pauseRecording();
          await s.resumeRecording();
          await bob.focus("bob", { duration: 180, easing: "spring" });
          await s.caption("Message delivered");
          await Promise.all([alice.waitFor("text=Received"), bob.move("#message")]);
        },
      ),
      { outDir, session: false },
    );
    video = await renderRecording({ recordingDir: outDir });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}, 60000);

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

test("two isolated contexts exchange a message and close with the root", () => {
  assert.deepEqual(closed.sort(), ["alice", "bob"]);
  assert.equal(result.manifestPath, join(outDir, "take.json"));
  assert.equal(video.renderer, "native");
  assert.ok(video.frames > 1);
  assert.equal(readFileSync(video.outFile).toString("ascii", 4, 8), "ftyp");
  assert.ok(video.contactSheet && existsSync(video.contactSheet));
  assert.equal(video.captions[0].text, "Message delivered");
  const sheet = new Image();
  sheet.src = readFileSync(video.contactSheet);
  const ctx = createCanvas(sheet.width, sheet.height).getContext("2d");
  ctx.drawImage(sheet, 0, 0);
  // Sample a settled tile below the button, away from either cursor and the caption.
  const tile = Math.min(video.frames, 12) - 1;
  const x = 12 + (tile % 4) * 492,
    y = 12 + Math.floor(tile / 4) * 280 + 150;
  const left = ctx.getImageData(x + 60, y, 1, 1).data,
    right = ctx.getImageData(x + 410, y, 1, 1).data;
  assert.ok(left[0] > left[2] * 2 && right[2] > right[0] * 2);
});

test("every actor's frames, actions, layout log and director cues use the master clock", async () => {
  const take = await Effect.runPromise(readTake(outDir));
  assert.ok(take && take.version === 2);
  assert.deepEqual(
    take.surfaces.map((s) => s.id),
    ["alice", "bob"],
  );
  assert.deepEqual(
    take.stageEvents.map((e) => [e.layout, e.focus]),
    [
      ["split", undefined],
      ["split", "bob"],
    ],
  );
  const master = result.manifest;
  const start = master.events.find((e) => e.type === "recording" && e.state === "start")!.t;
  for (const track of take.surfaces) {
    const dir = join(outDir, track.dir);
    const file = join(dir, "manifest.json");
    const { manifest } = await Effect.runPromise(readManifest(file));
    assert.ok(!readFileSync(file, "utf8").includes(secret));
    assert.equal(manifest.duration, master.duration);
    assert.deepEqual(
      manifest.events.filter((e) => e.type === "recording"),
      master.events.filter((e) => e.type === "recording"),
    );
    assert.ok(
      manifest.events.some(
        (e) =>
          e.type === "step" && e.t >= start && e.name === (track.id === "alice" ? "click" : "move"),
      ),
    );
    assert.ok(manifest.frames.length);
    assert.ok(
      manifest.frames.every(
        (f) => f.t <= master.duration && existsSync(join(dir, "frames", f.file)),
      ),
    );
    const layout = await Effect.runPromise(readLayoutLog(dir));
    assert.ok(layout?.snapshots.some((s) => s.t >= 0 && s.elements.length > 0));
  }
});
