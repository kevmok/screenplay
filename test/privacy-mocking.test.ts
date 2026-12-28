import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { Effect, Schema } from "effect";
import { test } from "vitest";
import { resolveConfig } from "../src/config.js";
import { decodeUserConfigSync } from "../src/schema/config.js";
import { createScanner, scanUrl } from "../src/privacy/auto-pii.js";
import { synthetic } from "../src/privacy/synthetic.js";
import { scrubHeaders } from "../src/privacy/har.js";
import { seedNumber } from "../src/privacy/seed.js";
import { mulberry32 } from "../src/motion.js";
import { auditTake, redactionReport, sanitizeTake } from "../src/privacy/audit.js";
import { readLayoutLog } from "../src/layout-log.js";
import type { RecordingManifest } from "../src/types.js";

const { scan } = createScanner();
for (const [id, samples] of Object.entries({
  email: ["ada+tag@team.example.org"],
  jwt: ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.aB-c_d12"],
  apiKey: [
    "sk_live_abcdef123456",
    "sk_test_12345678",
    "ghp_123456789abc",
    "gho_123456789abc",
    "AKIAIOSFODNN7EXAMPLE",
  ],
  stripe: ["cus_12345678", "pi_ABCDefgh012345_secret_12345", "sub_98765432"],
  creditCard: ["4242 4242 4242 4242", "378282246310005", "4111-1111-1111-1111"],
  phone: ["+1 (415) 555-0101", "+442079460958", "312-555-0199"],
  ssn: ["123-45-6789"],
  ip: ["192.168.0.1", "255.255.255.255"],
  connectionString: [
    "postgres://app@db.internal:5432/dashboard",
    "postgresql://admin:s3cr3t@10.0.0.5:5432/prod",
    "mongodb+srv://svc:pass@cluster0.acme.net/app",
    "redis://:token@cache.internal:6379/0",
  ],
})) {
  test("detect " + id, () => {
    for (const value of samples)
      assert.deepEqual(scan("(" + value + ")"), [{ id, value, index: 1 }]);
  });
}
test("invalid checksums, malformed addresses and ordinary numbers stay visible", () => {
  for (const value of [
    "4242 4242 4242 4243",
    "0000000000000000",
    "000-12-1234",
    "123-00-1234",
    "999-11-2222",
    "111-22-0000",
    "name@host",
    "a@b..com",
    "sk_live_x",
    "eyJfoo.bar",
    "2026-12-01",
    "1234567890",
    "256.1.2.3",
    "1.2.3",
    "v1.2.3.4",
  ])
    assert.deepEqual(scan(value), [], value);
});
test("custom expressions, exact exceptions, rule selection, and encoded URLs", () => {
  const d = createScanner({
    rules: ["email"],
    allowlist: ["public@example.org"],
    custom: [{ id: "customer", pattern: "ACCT-\\d+" }],
  });
  assert.deepEqual(
    d.scan("public@example.org 123-45-6789 ACCT-42").map((m) => m.id),
    ["customer"],
  );
  assert.deepEqual(
    scanUrl("https://site.test/?u=private%40example.org", d.scan).map((m) => m.id),
    ["email"],
  );
  assert.deepEqual(createScanner(false).scan("test@example.org"), []);
  assert.throws(
    () => decodeUserConfigSync({ redact: { auto: { custom: [{ id: "bad", pattern: "[" }] } } }),
    /regular expression/,
  );
  assert.throws(() => decodeUserConfigSync({ network: { mode: "replay" } }), /har/);
  const config = {
    clean: { seed: "fixed" },
    redact: { style: "replace", auto: { rules: ["email"], mode: "blur" } },
    network: { mode: "replay", har: "sample.har", clampLatencyMs: 5, scrubHeaders: ["x-id"] },
  };
  assert.deepEqual(decodeUserConfigSync(config), config);
});
test("personas are stable across fields, order and remounts", () => {
  const email = "private@example.org";
  const name = synthetic("name", "Person", 12, email);
  const address = synthetic("email", email, 12);
  assert.ok(address.startsWith(name.toLowerCase().replace(" ", ".") + "@"));
  assert.equal(address, synthetic("email", email.toUpperCase(), 12));
  assert.notEqual(address, synthetic("email", email, 78));
  assert.ok(address.endsWith(synthetic("domain", email, 12)));
  assert.match(synthetic("company", email), /^\w+ \w+$/);
  assert.match(synthetic("currency", "£12.50"), /^£\d+\.\d{2}$/);
  assert.match(synthetic("apiKey", "secret"), /^sk_demo_••••[a-f0-9]{4}$/);
  const avatar = decodeURIComponent(synthetic("avatar", email));
  assert.match(avatar, /^data:image\/svg\+xml,<svg/);
  assert.ok(!avatar.includes(email));
});
test("seeded Mulberry32 matches a numeric reference sequence and distinguishes text seeds", () => {
  const sequence = (seed: string | number) => {
    const next = mulberry32(seedNumber(seed));
    return [next(), next(), next()];
  };
  assert.equal(sequence(1)[0], 0.6270739405881613);
  assert.deepEqual(sequence("run"), sequence("run"));
  assert.notDeepEqual(sequence("run"), sequence("next"));
});
test("fixture headers remove credentials and caller-selected names regardless of case", () => {
  assert.deepEqual(
    scrubHeaders(
      {
        Authorization: "Basic x",
        Cookie: "id=x",
        "sEt-CoOkie": "token=v",
        "Proxy-Authorization": "secret",
        "X-Api-Key": "private",
        "x-Custom": "drop",
        Note: "Bearer secret.abc",
        Accept: "text/html",
      },
      ["X-custom"],
    ),
    { Note: "[redacted]", Accept: "text/html" },
  );
});

function take(): RecordingManifest {
  const config = resolveConfig({
    viewport: { width: 80, height: 60, deviceScaleFactor: 1 },
    redact: { auto: { rules: ["email"] } },
  });
  return {
    version: 1,
    createdAt: "2026-12-01",
    config,
    viewport: config.viewport,
    frameSize: { width: 80, height: 60 },
    frames: [
      { t: 0, file: "a.jpg" },
      { t: 100, file: "b.jpg" },
    ],
    duration: 200,
    events: [
      { type: "url", t: 0, url: "https://example.org/u/person%40example.org" },
      { type: "redact", id: "r1", t: 0, target: "Person" },
      { type: "track", id: "r1", t: 0, rects: [{ x: 10, y: 10, width: 20, height: 20 }] },
      { type: "unredact", id: "r1", t: 50 },
    ],
  };
}
test("reports use inclusive frame ranges, never matched values", () => {
  const m = take();
  const report = redactionReport(m, m.config);
  assert.deepEqual(report.matches, [
    { id: "email", count: 1, frameRanges: [] },
    { id: "r1", count: 1, frameRanges: [[0, 0]] },
  ]);
  assert.equal(report.rawFramesRedacted, false);
  assert.ok(!JSON.stringify(report).includes("person"));
});
test("fail mode identifies only a rule in metadata", async () => {
  const dir = mkdtempSync(join(tmpdir(), "privacy-"));
  try {
    const m = take();
    await assert.rejects(
      Effect.runPromise(
        auditTake(
          dir,
          m,
          resolveConfig(m.config, { redact: { auto: { mode: "fail" } } }),
          null,
          () => {},
        ),
      ),
      { _tag: "RenderError", message: "Privacy rule matched: email" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("sanitizing burns tracked and layout masks, preserves outside pixels and scrubs gone entries and URLs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "privacy-"));
  try {
    const m = take();
    mkdirSync(join(dir, "frames"));
    const canvas = createCanvas(80, 60);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, 80, 60);
    for (const f of m.frames)
      writeFileSync(join(dir, "frames", f.file), canvas.toBuffer("image/jpeg"));
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
    const name = "person@example.org";
    const layout = [
      { layout: 1, viewport: m.viewport },
      { t: 0, why: "start", set: [["button", name, 1, 45, 10, 20, 20]], gone: [] },
      { t: 150, why: "wait", set: [], gone: [["button", name, 1]] },
    ];
    writeFileSync(join(dir, "layout.jsonl"), layout.map((l) => JSON.stringify(l)).join("\n"));
    const [report] = await sanitizeTake(dir);
    assert.equal(report.rawFramesRedacted, true);
    assert.ok(
      Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ rawFramesRedacted: Schema.Boolean })),
      )(readFileSync(join(dir, "redactions.report.json"), "utf8")).rawFramesRedacted,
    );
    const log = await Effect.runPromise(readLayoutLog(dir));
    assert.equal(log?.snapshots[1].elements.length, 0);
    for (const file of ["manifest.json", "layout.jsonl", "redactions.report.json"])
      assert.doesNotMatch(readFileSync(join(dir, file), "utf8"), /person/i);
    for (const [i, f] of m.frames.entries()) {
      const img = await loadImage(join(dir, "frames", f.file));
      ctx.drawImage(img, 0, 0);
      const pixel = (x: number, y: number) => ctx.getImageData(x, y, 1, 1).data[0];
      assert.equal(pixel(20, 20) < 60, i === 0);
      assert.ok(pixel(55, 20) < 60);
      assert.ok(pixel(40, 50) > 240);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("warn mode reports matches without exposing their values or creating masks", async () => {
  const m = take();
  const dir = mkdtempSync(join(tmpdir(), "privacy-"));
  try {
    const warnings: string[] = [];
    await Effect.runPromise(
      auditTake(
        dir,
        m,
        resolveConfig(m.config, { redact: { auto: { mode: "warn", rules: ["email"] } } }),
        null,
        (s) => warnings.push(s),
      ),
    );
    assert.deepEqual(warnings, ["Privacy rule matched: email"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("audit includes a mask over a held frame and the lifetime of a replacement", () => {
  const m = take();
  m.events = [
    { type: "redact", t: 30, id: "r1", target: "card" },
    { type: "track", t: 30, id: "r1", rects: [{ x: 0, y: 0, width: 30, height: 10 }] },
    { type: "unredact", t: 60, id: "r1" },
    { type: "privacy", t: 50, id: "substitute.name", replaced: true, count: 1 },
  ];
  assert.deepEqual(redactionReport(m, m.config).matches, [
    { id: "substitute.name", count: 1, frameRanges: [[1, 1]] },
    { id: "r1", count: 1, frameRanges: [[0, 0]] },
  ]);
});
