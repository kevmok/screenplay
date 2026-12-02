/**
 * Writes a take's layout log (see src/layout-log.ts) while it records: after each step, the
 * role, name and box of every named element on screen.
 *
 * A read is queued and the step goes on without waiting for it, so it never holds up the next
 * click or keystroke. Reads run one after another, in the order they were asked for.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { Effect, type Scope } from "effect";
import type { JSHandle, Page } from "playwright";
import { collectInventory, type InventoryPage } from "../inventory.js";
import {
  entryKey,
  LAYOUT_VERSION,
  toEntry,
  type LayoutElement,
  type LayoutEntry,
} from "../layout-log.js";
import { inkRect } from "./session.js";

/** The most elements a snapshot keeps, in reading order from the top. */
export const LAYOUT_MAX = 500;

/**
 * Runs inside the page, as built source: `collectInventory` in its layout mode, given the
 * session's `inkRect` so each element's drawn box is the one a recorded zoom frames. Also says
 * how long the read held the page's main thread.
 */
const READER = `() => {
  const start = performance.now();
  const page = (${collectInventory.toString()})({ max: ${LAYOUT_MAX}, scroll: false, layout: true, ink: ${inkRect.toString()} });
  return { page, ms: performance.now() - start };
}`;

type Read = { page: InventoryPage; ms: number };

/**
 * Reads the named elements on screen. The reader is compiled once for each document and kept as
 * a handle, not set on the page's window, so the app sees nothing; a navigation drops the handle
 * and the next read compiles it again.
 */
export function layoutReader(
  page: Page,
): () => Promise<{ elements: LayoutElement[]; ms: number } | null> {
  let reader: JSHandle<() => Read> | null = null;
  const run = async () => {
    reader ??= (await page.evaluateHandle(READER)) as JSHandle<() => Read>;
    return reader.evaluate((fn) => fn());
  };
  return async () => {
    // Null while the page has no document to read, mid-navigation.
    const read = await run()
      .catch(() => ((reader = null), run()))
      .catch(() => null);
    if (!read) return null;
    const nth = new Map<string, number>();
    const elements = read.page.elements.map((e): LayoutElement => {
      const key = `${e.role}\u0000${e.name}`;
      const n = (nth.get(key) ?? 0) + 1;
      nth.set(key, n);
      return {
        role: e.role,
        name: e.name,
        nth: n,
        box: { x: e.x, y: e.y, width: e.width, height: e.height },
        ...(e.ink ? { ink: e.ink } : {}),
      };
    });
    return { elements, ms: read.ms };
  };
}

/** Steps that only draw over the video or move its camera, after which the page is as it was. */
export const leavesPageAsItWas = (step: string) =>
  /^(zoom|zoomOut|caption|say|sound|spotlight|spotlightOff|mark)$/.test(step);

export interface LayoutWriter {
  /** Queue a snapshot of the page as it is now, read after the step named `why`. */
  snapshot(why: string): void;
  /** What the log took: how many snapshots it wrote, its size, and its slowest read. */
  stats(): { reads: number; written: number; bytes: number; largest: number; slowestMs: number };
}

/**
 * Start `file` and return the writer. Closing the scope waits for the reads still queued, so the
 * log is whole before the tab closes.
 */
export const layoutWriter = Effect.fnUntraced(function* (
  page: Page,
  file: string,
  now: () => number,
  viewport: { width: number; height: number },
): Effect.fn.Return<LayoutWriter, never, Scope.Scope> {
  const header =
    JSON.stringify({
      layout: LAYOUT_VERSION,
      viewport: { width: viewport.width, height: viewport.height },
    }) + "\n";
  writeFileSync(file, header);
  const stats = { reads: 0, written: 0, bytes: header.length, largest: 0, slowestMs: 0 };
  let last = new Map<string, string>();
  let queue: Promise<void> = Promise.resolve();
  const readLayout = layoutReader(page);

  const write = async (why: string) => {
    // Timed as the read starts, which is a moment after the step when reads queue up.
    const t = now();
    const read = await readLayout();
    if (!read) return;
    stats.reads++;
    stats.slowestMs = Math.max(stats.slowestMs, read.ms);
    const next = new Map<string, string>();
    const set: LayoutEntry[] = [];
    for (const el of read.elements) {
      const entry = toEntry(el);
      const key = entryKey(el.role, el.name, el.nth);
      const json = JSON.stringify(entry);
      next.set(key, json);
      if (last.get(key) !== json) set.push(entry);
    }
    const gone = [...last.keys()]
      .filter((k) => !next.has(k))
      .map((k) => {
        const [role, name, nth] = k.split("\u0000");
        return [role, name, Number(nth)] as const;
      });
    last = next;
    // The page as it was: nothing to write.
    if (!set.length && !gone.length && stats.written) return;
    const line = JSON.stringify({ t: Math.round(t), why, set, gone }) + "\n";
    appendFileSync(file, line);
    stats.written++;
    stats.bytes += line.length;
    stats.largest = Math.max(stats.largest, line.length);
  };

  yield* Effect.addFinalizer(() => Effect.promise(() => queue));
  return {
    snapshot: (why) => {
      // A read that fails leaves the log as it was; the next step reads again.
      queue = queue.then(() => write(why)).catch(() => {});
    },
    stats: () => ({ ...stats }),
  };
});
