import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { defaultConfig, resolveConfig } from "../src/config.js";
import { SessionError, SessionTimeout } from "../src/errors.js";
import { decodeUserConfig, ScenarioConfig } from "../src/schema/config.js";
import { decodeManifest, decodeManifestSync } from "../src/schema/manifest.js";
import { decodeSessionInfo } from "../src/schema/session.js";
import { manifest } from "./helpers.js";

describe("config", () => {
  it("the defaults are a valid config", () => {
    assert.isTrue(Schema.is(ScenarioConfig)(defaultConfig));
    assert.isTrue(
      Schema.is(ScenarioConfig)(
        resolveConfig({ frame: { window: { dark: true } }, cards: { intro: { title: "Acme" } } }),
      ),
    );
  });

  it("resolveConfig merges key by key, and replaces arrays and non-objects whole", () => {
    const cfg = resolveConfig(
      {
        output: { motionBlur: { enabled: false } },
        browser: { args: ["--a"] },
        frame: { window: "macos" },
      },
      {
        output: { fps: 30 },
        browser: { args: ["--b"], executablePath: undefined },
        frame: { window: { dark: true } },
      },
    );
    assert.deepStrictEqual(cfg.output.motionBlur, { enabled: false, samples: 16, shutter: 0.35 });
    assert.strictEqual(cfg.output.fps, 30);
    assert.strictEqual(cfg.output.width, 1920);
    assert.deepStrictEqual(cfg.browser.args, ["--b"]);
    assert.isFalse("executablePath" in cfg.browser);
    assert.deepStrictEqual(cfg.frame.window, { dark: true });
    // A fresh copy, so editing a resolved config never edits the defaults.
    const fresh = resolveConfig();
    assert.deepStrictEqual(fresh, defaultConfig);
    fresh.frame.padding = 1;
    assert.strictEqual(defaultConfig.frame.padding, 96);
  });

  it.effect("decoding drops unknown keys and keeps the rest", () =>
    Effect.gen(function* () {
      const config = yield* decodeUserConfig({
        output: { fps: 30, nope: 1 },
        zoom: { easing: [0.2, 0, 0, 1] },
      });
      assert.deepStrictEqual(config, { output: { fps: 30 }, zoom: { easing: [0.2, 0, 0, 1] } });
    }),
  );

  it.effect("bad config names the key, what it must be and what it was", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        decodeUserConfig(
          { output: { fps: "60" }, frame: { window: { style: "linux" } } },
          "--config",
        ),
      );
      assert.strictEqual(error._tag, "ConfigError");
      assert.strictEqual(error.path, "output.fps");
      assert.strictEqual(
        error.message,
        `--config is not valid: output.fps must be number, not "60"; frame.window.style must be "macos" or "minimal", not "linux".`,
      );
    }),
  );

  it.effect(
    "a look's camera list, the name edits had before its release, is refused by its new name",
    () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          decodeUserConfig({ camera: [{ zoom: 1, remove: true }] }, "--config"),
        );
        assert.strictEqual(error.path, "camera");
        assert.strictEqual(
          error.message,
          `--config is not valid: camera is now called "edits": rename the key and keep the list as it is.`,
        );
        assert.deepStrictEqual(yield* decodeUserConfig({ edits: [{ zoom: 1, remove: true }] }), {
          edits: [{ zoom: 1, remove: true }],
        });
        // A phone's camera cutout is another key, and keeps its name.
        assert.deepStrictEqual(yield* decodeUserConfig({ frame: { device: { camera: "pill" } } }), {
          frame: { device: { camera: "pill" } },
        });
      }),
  );

  it.effect("capture takes a mode and a frame rate, and names a mode it lacks", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(resolveConfig().capture, {
        format: "jpeg",
        quality: 92,
        mode: "screencast",
        fps: 60,
        pacing: "fast",
      });
      const capture = yield* decodeUserConfig({ capture: { mode: "deterministic", fps: 30 } });
      assert.deepStrictEqual(resolveConfig(capture).capture, {
        format: "jpeg",
        quality: 92,
        mode: "deterministic",
        fps: 30,
        pacing: "fast",
      });
      const realtime = yield* decodeUserConfig({ capture: { pacing: "realtime" } });
      assert.strictEqual(resolveConfig(realtime).capture.pacing, "realtime");
      const error = yield* Effect.flip(decodeUserConfig({ capture: { mode: "frames" } }));
      assert.strictEqual(error.path, "capture.mode");
      assert.include(
        error.message,
        `capture.mode must be "screencast" or "deterministic", not "frames"`,
      );
      assert.strictEqual(
        (yield* Effect.flip(decodeUserConfig({ capture: { fps: 0 } }))).path,
        "capture.fps",
      );
    }),
  );

  it.effect(
    "a shadow given in part keeps the rest of the default shadow, even over shadow: false",
    () =>
      Effect.gen(function* () {
        const look = yield* decodeUserConfig({ frame: { shadow: { blur: 10 } } });
        assert.deepStrictEqual(look, { frame: { shadow: { blur: 10 } } });
        assert.deepStrictEqual(resolveConfig(look).frame.shadow, {
          ...defaultConfig.frame.shadow,
          blur: 10,
        });
        assert.deepStrictEqual(resolveConfig({ frame: { shadow: false } }, look).frame.shadow, {
          ...defaultConfig.frame.shadow,
          blur: 10,
        });
        assert.isFalse(resolveConfig(look, { frame: { shadow: false } }).frame.shadow);
      }),
  );

  it.effect(
    "a storage state given as an object is kept, and a bad value is cut short in the message",
    () =>
      Effect.gen(function* () {
        const state = {
          cookies: [{ name: "sid", value: "abc", domain: "localhost", path: "/" }],
          origins: [],
        };
        assert.deepStrictEqual(yield* decodeUserConfig({ browser: { storageState: state } }), {
          browser: { storageState: state },
        });
        const error = yield* Effect.flip(
          decodeUserConfig({ browser: { storageState: 5, args: "x".repeat(200) } }),
        );
        assert.include(error.message, "browser.storageState must be string or ");
        assert.notInclude(error.message, "x".repeat(60));
      }),
  );
});

describe("manifest", () => {
  it.effect("a recorded manifest decodes to itself", () =>
    Effect.gen(function* () {
      const m = manifest([
        {
          type: "zoom",
          t: 100,
          target: { cx: 1, cy: 2, scale: 2 },
          duration: 700,
          easing: [0.2, 0, 0, 1],
          source: "manual",
        },
        { type: "idle", t: 1000, end: 3000, reason: "wait", edit: 4 },
        { type: "spotlight", t: 1200, rect: null },
        { type: "caption", t: 1300, text: "Hi", hold: 900 },
      ]);
      assert.deepStrictEqual(yield* decodeManifest(JSON.parse(JSON.stringify(m))), m);
    }),
  );

  it("a manifest from before a config key existed gets today's default for it", () => {
    const m = JSON.parse(JSON.stringify(manifest([])));
    delete m.config.captions;
    m.config.output = { fps: 30 };
    const decoded = decodeManifestSync(m);
    assert.deepStrictEqual(decoded.config.captions, defaultConfig.captions);
    assert.strictEqual(decoded.config.output.fps, 30);
    assert.strictEqual(decoded.config.output.width, defaultConfig.output.width);
  });

  it("keeps the encoder a look saved, and gives an older take auto", () => {
    const m = JSON.parse(JSON.stringify(manifest([])));
    delete m.config.output.encoder;
    m.renderConfig = { output: { encoder: "x264" } };
    const decoded = decodeManifestSync(m);
    assert.strictEqual(decoded.config.output.encoder, "auto");
    assert.deepStrictEqual(decoded.renderConfig, { output: { encoder: "x264" } });
    assert.strictEqual(resolveConfig(decoded.config, decoded.renderConfig).output.encoder, "x264");
  });

  it("an easing name the list lacks, recorded before 0.3.0, renders as smooth", () => {
    const m = JSON.parse(
      JSON.stringify(
        manifest([{ type: "zoomOut", t: 100, duration: 700, easing: "smooth", source: "manual" }]),
      ),
    );
    m.events[1].easing = "easeInOut";
    assert.strictEqual(
      decodeManifestSync(m).events[1].type === "zoomOut" && decodeManifestSync(m).events[1].easing,
      "smooth",
    );
  });

  it.effect("a look saved with a camera list says the key is now edits", () =>
    Effect.gen(function* () {
      const m = JSON.parse(JSON.stringify(manifest([])));
      m.renderConfig = { camera: [{ zoom: 1, remove: true }] };
      const error = yield* Effect.flip(decodeManifest(m, "rec/manifest.json"));
      assert.strictEqual(
        error.message,
        `rec/manifest.json is not valid: renderConfig.camera is now called "edits": rename the key and keep the list as it is.`,
      );
    }),
  );

  it.effect("a hand edit that breaks an event is named by its index", () =>
    Effect.gen(function* () {
      const m = JSON.parse(
        JSON.stringify(manifest([{ type: "idle", t: 1000, end: 3000, reason: "wait" }])),
      );
      m.events[1].edit = "fast";
      m.events.push({ type: "bogus", t: 5 });
      const error = yield* Effect.flip(decodeManifest(m, "rec/manifest.json"));
      assert.strictEqual(error._tag, "RenderError");
      assert.strictEqual(
        error.message,
        `rec/manifest.json is not valid: events[1].edit must be "trim", "keep" or a number, not "fast"; events[3] must be an event with a known type, not {"type":"bogus","t":5}.`,
      );
    }),
  );
});

describe("session file", () => {
  const info = {
    pid: 42,
    port: 9222,
    cdpUrl: "http://127.0.0.1:9222",
    userDataDir: "/tmp/p",
    startedAt: "2026-12-01T00:00:00.000Z",
    ready: true,
    browser: { headless: true, args: [], deviceScaleFactor: 2 },
  };

  it.effect("a session file the daemon wrote decodes", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* decodeSessionInfo(info), info);
    }),
  );

  it.effect("a broken one fails with a reason that can be caught on its own", () =>
    Effect.gen(function* () {
      const broken = decodeSessionInfo({ ...info, pid: "42" }, ".screenplay/session.json");
      const error = yield* Effect.flip(broken);
      assert.strictEqual(error.reason._tag, "SessionFileInvalid");
      assert.strictEqual(
        error.message,
        `.screenplay/session.json is not valid: pid must be number, not "42". Delete it to start a new session.`,
      );
      const file = yield* broken.pipe(
        Effect.catchReason("SessionError", "SessionFileInvalid", (r) => Effect.succeed(r.file)),
      );
      assert.strictEqual(file, ".screenplay/session.json");
    }),
  );
});

describe("errors", () => {
  it("a session error reads as its reason", () => {
    const error = new SessionError({
      reason: new SessionTimeout({
        message: "Session did not become ready within 90s.",
        timeoutMs: 90000,
      }),
    });
    assert.instanceOf(error, Error);
    assert.strictEqual(error.message, "Session did not become ready within 90s.");
    assert.strictEqual(error.reason._tag, "SessionTimeout");
  });

  it("a failed Promise facade rejects with the tagged error itself", async () => {
    const failed = await Effect.runPromise(decodeUserConfig({ output: { fps: "60" } })).catch(
      (e: unknown) => e,
    );
    assert.instanceOf(failed, Error);
    assert.strictEqual((failed as { _tag?: string })._tag, "ConfigError");
  });
});
