/** What the end-to-end tests share: the CLI to start, and a session port of their own. */
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { profileFor } from "../src/runner/session-store.js";

/** When a file under `dir` last changed. */
const newest = (dir: string): number =>
  Math.max(
    0,
    ...readdirSync(dir, { withFileTypes: true }).map((e) =>
      e.isDirectory() ? newest(join(dir, e.name)) : statSync(join(dir, e.name)).mtimeMs,
    ),
  );

const built = resolve("dist/cli.js");

/**
 * The `node` arguments that start the CLI: the build, as an agent runs it, when it is newer than
 * every file in src/, and otherwise the source under tsx. tsx compiles the CLI on every start,
 * which takes seconds, and a file that starts many at once holds every core for as long.
 * `bun run validate` builds before it tests.
 */
export const CLI: readonly string[] =
  existsSync(built) && statSync(built).mtimeMs >= newest(resolve("src"))
    ? [built]
    : ["--import", import.meta.resolve("tsx"), resolve("src/cli.ts")];

/**
 * A debugging port for a session of the test's own, which nothing listens on now. A fixed one is
 * shared by every run of the suite on the machine, and so is the profile named after it: two
 * checkouts testing at once would drive each other's browser, or fail to start one.
 */
export const sessionPort = () =>
  new Promise<number>((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => done(typeof address === "object" && address ? address.port : 0));
    });
  });

/** The profile a session on `port` left in /tmp, once it has stopped: the next run picks another port. */
export const dropProfile = (port: number | string) =>
  rmSync(profileFor(Number(port)), { recursive: true, force: true });
