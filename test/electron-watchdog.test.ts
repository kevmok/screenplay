import { assert, describe, it } from "@effect/vitest";
import { createRequire } from "node:module";

const { violationsOf } = createRequire(import.meta.url)("./fixtures/electron/watchdog.cjs");

describe("the external Electron watchdog", () => {
  it("detects foreground descendants, windows, and runner consoles", () => {
    assert.deepStrictEqual(violationsOf({ tree: [10, 11], front: 11 }, 10), ["frontmost"]);
    assert.deepStrictEqual(violationsOf({ front: 12, electronWindows: [{}] }, 10), [
      "a window on screen",
    ]);
    assert.deepStrictEqual(violationsOf({ consoleWindows: [{}] }, 10), ["a console on screen"]);
    assert.deepStrictEqual(violationsOf({ event: "activate", pid: 10 }, 10), ["frontmost"]);
    assert.deepStrictEqual(violationsOf({ eventName: "fired" }, 10), ["watchdog fired"]);
    assert.deepStrictEqual(
      violationsOf({ tree: [10, 11], front: 12, electronWindows: [], consoleWindows: [] }, 10),
      [],
    );
  });
});
