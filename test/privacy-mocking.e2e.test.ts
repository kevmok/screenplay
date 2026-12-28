import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, test } from "vitest";
import { renderRecording } from "../src/compositor/render.js";
import { defineScenario } from "../src/scenario.js";
import { recordScenario, type RecordResult } from "../src/runner/index.js";
import { synthetic } from "../src/privacy/synthetic.js";

const dir = mkdtempSync(join(tmpdir(), "privacy-e2e-"));
const har = join(dir, "traffic.har");
const server = createServer((req, res) => {
  if (req.url?.startsWith("/api")) {
    res.writeHead(200, {
      "content-type": "application/json",
      "set-cookie": "id=private-cookie",
      "x-hidden": "private-header",
    });
    res.end(
      JSON.stringify({
        echo: req.headers.authorization?.split(" ")[1],
        access_token: "private-token",
        data: "offline result",
      }),
    );
  } else {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><p id="name">Original Name</p><p id="mail">person@example.org</p><input id="key"><script>
  window.values = [Math.random(),crypto.randomUUID(),...crypto.getRandomValues(new Uint8Array(8))];
  document.querySelector("input").value="sk_live_example123456";
  requestAnimationFrame(()=>document.title=document.querySelector("#name").textContent);
  </script>`);
  }
});
const samples: {
  values: (string | number)[];
  name: string;
  email: string;
  key: string;
  data: string;
}[] = [];
let captured: RecordResult;
let replaced: RecordResult;
let failure: unknown;
let renderFailure: unknown;
beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const url = "http://127.0.0.1:" + addr.port + "/";
  const shoot = (mode: "record" | "replay", fail = false) =>
    recordScenario(
      defineScenario(
        {
          viewport: { width: 480, height: 320, deviceScaleFactor: 1 },
          dryRun: { contactSheet: false },
          clean: { seed: "e2e", clock: false },
          network: { mode, har, scrubHeaders: ["x-hidden"], clampLatencyMs: 1 },
          redact: {
            auto: { mode: fail ? "fail" : "blur", rules: ["email", "apiKey"] },
            style: mode === "record" ? "blur" : "replace",
          },
        },
        async (s) => {
          await s.substitute([{ selector: "#name", kind: "name" }]);
          await s.startRecording();
          await s.goto(url);
          await s.page.waitForFunction(() => document.title !== "");
          const data = await s.page.evaluate(async () => {
            const response = await fetch("/api?token=private-query", {
              headers: { Authorization: "Bearer private-auth" },
            });
            return (await response.json()).data;
          });
          await s.page.evaluate(() => {
            const mail = document.querySelector("#mail")!;
            mail.textContent = "person@example.org";
            document.querySelector("input")!.value = "sk_live_example123456";
          });
          samples.push(
            await s.page.evaluate(
              (data) => ({
                values: (window as Window & { values: (string | number)[] }).values,
                name: document.title,
                email: document.querySelector("#mail")!.textContent!,
                key: document.querySelector("input")!.value,
                data,
              }),
              data,
            ),
          );
          const frames = join(dir, mode, "frames");
          while (!readdirSync(frames).length)
            await s.page.evaluate(
              () =>
                new Promise<void>((done) =>
                  requestAnimationFrame(() => {
                    document.body.style.backgroundColor =
                      "rgb(" + Math.floor(Math.random() * 255) + ", 0, 0)";
                    done();
                  }),
                ),
            );
          await s.stopRecording();
        },
      ),
      { outDir: join(dir, fail ? "failure" : mode), session: false },
    );
  captured = await shoot("record");
  server.close();
  await once(server, "close");
  replaced = await shoot("replay");
  try {
    await renderRecording({
      recordingDir: captured.outDir,
      config: { redact: { auto: { mode: "fail", rules: ["email"] } } },
    });
  } catch (error) {
    renderFailure = error;
  }
  try {
    await shoot("replay", true);
  } catch (error) {
    failure = error;
  }
}, 30000);
afterAll(() => {
  if (server.listening) server.close();
  rmSync(dir, { recursive: true, force: true });
});
test("initial text and script-driven input values register moving masks", () => {
  const events = captured.manifest.events;
  for (const id of ["auto.email", "auto.apiKey"])
    assert.ok(
      events.some((e) => e.type === "track" && e.id === id && e.rects.some((r) => r.width > 0)),
    );
  assert.ok(captured.manifest.frames.length);
  const report = readFileSync(join(dir, "record", "redactions.report.json"), "utf8");
  assert.match(report, /email/);
  assert.doesNotMatch(report, /person@|sk_live_/);
});
test("the first animation frame, remount and fresh replay use consistent synthetic identities and randomness", () => {
  assert.equal(samples[0].name, synthetic("name", "Original Name", "e2e"));
  assert.equal(samples[0].name, samples[1].name);
  assert.deepEqual(samples[0].values, samples[1].values);
  assert.match(String(samples[1].values[1]), /^[a-f0-9-]{14}4[a-f0-9]{3}-[89ab]/);
  assert.equal(samples[1].email, synthetic("email", "person@example.org", "e2e"));
  assert.match(samples[1].key, /^sk_demo_••••/);
  assert.ok(replaced.manifest.frames.length);
});
test("offline replay survives server shutdown and the fixture omits credentials", () => {
  assert.equal(samples[1].data, "offline result");
  assert.doesNotMatch(readFileSync(har, "utf8"), /private-(?:auth|cookie|query|token|header)/);
});
test("failure mode rejects capture without exposing the match", () => {
  assert.ok(failure instanceof Error && "_tag" in failure && failure._tag === "CaptureError");
  assert.match(failure.message, /^Privacy rule matched: (email|apiKey)$/);
});
test("render preflight refuses an existing take by rule id", () => {
  assert.ok(
    renderFailure instanceof Error &&
      "_tag" in renderFailure &&
      renderFailure._tag === "RenderError",
  );
  assert.equal(renderFailure.message, "Privacy rule matched: email");
});
