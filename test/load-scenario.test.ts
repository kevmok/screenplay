import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importScenario, loadScenario } from "../src/load-scenario.js";

const dir = mkdtempSync(join(tmpdir(), "screenplay-load-"));
const file = (name: string, src: string) => {
  const path = join(dir, name);
  writeFileSync(path, src);
  return path;
};

describe("loadScenario", () => {
  it.effect("a missing file fails with the path it looked for", () =>
    Effect.gen(function* () {
      const e = yield* Effect.flip(importScenario(join(dir, "nope.mjs")));
      assert.strictEqual(e._tag, "ScenarioLoadError");
      assert.strictEqual(e.message, `Scenario file not found: ${join(dir, "nope.mjs")}`);
    }));

  it.effect("a file without a scenario says what to export", () =>
    Effect.gen(function* () {
      const path = file("empty.mjs", "export const nothing = 1;\n");
      const e = yield* Effect.flip(importScenario(path));
      assert.strictEqual(e._tag, "ScenarioLoadError");
      assert.strictEqual(e.message, `${path} must export a scenario created with defineScenario().`);
    }));

  it.effect("a .ts scenario outside an ESM package loads, though tsx loads it as CommonJS", () =>
    Effect.gen(function* () {
      // The temp dir has no package.json, as many app repos have no {"type":"module"}.
      const path = file("cjs.ts", "export default { config: { name: 'cjs' }, run: async (s: unknown) => {} };\n");
      const scenario = yield* importScenario(path);
      assert.deepStrictEqual(scenario.config, { name: "cjs" });
      assert.isFunction(scenario.run);
    }));

  it.effect("a misspelled session method fails before any browser starts", () =>
    Effect.gen(function* () {
      const path = file("typo.mjs", "export default { config: {}, run: async (s) => { await s.waitForUrl('/x'); } };\n");
      const e = yield* Effect.flip(importScenario(path));
      assert.strictEqual(e._tag, "ScenarioLoadError");
      assert.include(e.message, "line 1: s.waitForUrl() is not a session method. Did you mean s.waitForURL()?");
    }));

  it.effect("a module that throws while loading fails with its own message", () =>
    Effect.gen(function* () {
      const path = file("throws.mjs", "throw new Error('no app url set');\n");
      const e = yield* Effect.flip(importScenario(path));
      assert.strictEqual(e._tag, "ScenarioLoadError");
      assert.strictEqual(e.message, "no app url set");
    }));

  it.effect("a scenario's config is checked against the config schema", () =>
    Effect.gen(function* () {
      const path = file("bad-config.mjs", "export default { config: { viewport: { width: 'wide' } }, run: async () => {} };\n");
      const e = yield* Effect.flip(importScenario(path));
      assert.strictEqual(e._tag, "ConfigError");
      assert.strictEqual(e.message, `The config in ${path} is not valid: viewport.width must be number, not "wide".`);
    }));

  it("the Promise facade rejects with the tagged error, message and all", async () => {
    const path = file("good.mjs", "export default { config: { name: 'demo', nope: 1 }, run: async (s) => { await s.wait(1); } };\n");
    const scenario = await loadScenario(path);
    // Decoded: unknown keys are dropped, the run function is the file's own.
    assert.deepStrictEqual(scenario.config, { name: "demo" });
    assert.isFunction(scenario.run);
    const e = await loadScenario(join(dir, "nope.mjs")).catch((e: unknown) => e);
    assert.instanceOf(e, Error);
    assert.strictEqual((e as { _tag?: string })._tag, "ScenarioLoadError");
  });
});
