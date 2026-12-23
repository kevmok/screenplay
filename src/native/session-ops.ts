/**
 * Native app operations used by `Session`, the runner, and the rehearsal daemon:
 * target resolution, inventory conversion, layout logging, fail-closed redaction measurement,
 * and still-frame capture for dry runs and rehearsal views.
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result, type Scope } from "effect";
import { BrowserError, StepError, TargetAmbiguous, TargetNotFound } from "../errors.js";
import type { InventoryElement, InventoryPage } from "../inventory.js";
import {
  entryKey,
  LAYOUT_VERSION,
  toEntry,
  type LayoutElement,
  type LayoutEntry,
} from "../layout-log.js";
import {
  isRoleTarget,
  isTextTarget,
  type Match,
  type RoleTarget,
  type TextTarget,
} from "../resolver.js";
import type { LayoutWriter } from "../runner/layout-writer.js";

const NATIVE_LAYOUT_MAX = 500;
import type { Rect } from "../types.js";
import {
  NativeProtocolError,
  type NativeNode,
  type NativeReceipt,
  type NativeTarget,
  type NativeVerb,
} from "./client.js";
import { boundsEqual, type NativeAppHandle } from "./driver.js";

export interface IdTarget {
  id: string;
}

export const isIdTarget = (t: unknown): t is IdTarget =>
  typeof t === "object" && t !== null && "id" in t && typeof (t as { id: unknown }).id === "string";

export type NativeResolvableTarget = string | IdTarget | RoleTarget | TextTarget;

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** Describe a native node briefly for error messages. */
function describeNode(n: NativeNode): string {
  const id = n.id ? ` id=${JSON.stringify(n.id)}` : "";
  const name = n.name ? ` ${JSON.stringify(n.name)}` : "";
  return `${n.role}${name}${id}`;
}

/** Map a `NativeProtocolError` to screenplay's typed step/target errors. */
export function mapNativeError(
  e: NativeProtocolError | BrowserError,
  step: string,
): TargetNotFound | TargetAmbiguous | StepError | BrowserError {
  if (e instanceof BrowserError) return e;
  switch (e.code) {
    case "target_not_found":
      return new TargetNotFound({ message: e.message, cause: e });
    case "target_ambiguous":
      return new TargetAmbiguous({ message: e.message, count: 2 });
    case "no_safe_route":
    case "no_effect":
    case "disabled":
    case "out_of_range":
    case "menu_not_found":
    case "menu_item_disabled":
    case "cua_disabled":
    case "cua_unavailable":
    case "cua_refused":
    case "disturbance":
    case "bad_params":
      return new StepError({ step, message: e.message, cause: e });
    default:
      return new BrowserError({ message: e.message, cause: e });
  }
}

/** Match nodes in an inventory snapshot against a screenplay target. */
export function matchNativeNodes(
  nodes: readonly NativeNode[],
  target: NativeResolvableTarget,
): NativeNode[] {
  if (isIdTarget(target)) {
    return nodes.filter((n) => n.id === target.id);
  }
  if (isRoleTarget(target)) {
    const roleWant = target.role.toLowerCase();
    const ofRole = nodes.filter(
      (n) =>
        n.role.toLowerCase() === roleWant ||
        n.nativeRole.toLowerCase() === roleWant ||
        n.nativeRole.replace(/^AX/i, "").toLowerCase() === roleWant,
    );
    const name = target.name;
    if (name instanceof RegExp) {
      return ofRole.filter((n) => name.test(n.name));
    }
    const want = norm(name);
    if (!want) return ofRole;
    if (target.exact) {
      return ofRole.filter((n) => norm(n.name) === want);
    }
    const exact = ofRole.filter((n) => norm(n.name) === want);
    return exact.length ? exact : ofRole.filter((n) => norm(n.name).includes(want));
  }
  if (isTextTarget(target)) {
    const text = target.text;
    const textOf = (n: NativeNode) => n.name || (typeof n.value === "string" ? n.value : "");
    if (text instanceof RegExp) {
      return nodes.filter((n) => text.test(textOf(n)));
    }
    const want = norm(text);
    if (target.exact) {
      return nodes.filter((n) => norm(textOf(n)) === want);
    }
    const exact = nodes.filter((n) => norm(textOf(n)) === want);
    return exact.length ? exact : nodes.filter((n) => norm(textOf(n)).includes(want));
  }
  // String target: `id=foo`, `text=foo`, `#foo`, or plain id/name match.
  if (target.startsWith("id=")) {
    const id = target.slice(3);
    return nodes.filter((n) => n.id === id);
  }
  if (target.startsWith("text=")) {
    return matchNativeNodes(nodes, { text: target.slice(5) });
  }
  if (target.startsWith("#")) {
    const id = target.slice(1);
    const byId = nodes.filter((n) => n.id === id);
    if (byId.length) return byId;
  }
  const byId = nodes.filter((n) => n.id === target);
  if (byId.length) return byId;
  const want = norm(target);
  const exactName = nodes.filter((n) => norm(n.name) === want);
  if (exactName.length) return exactName;
  return nodes.filter((n) => norm(n.name).includes(want));
}

export interface ResolvedNativeElement {
  /** Durable selector to pass to the helper (`{ id }`, `{ role, name, nth }`, or `{ ref }`). */
  target: NativeTarget;
  node: NativeNode;
  rect: Rect;
}

/** Pick the durable helper selector for a matched node. */
export function durableNativeSelector(
  node: NativeNode,
  allNodes: readonly NativeNode[],
): NativeTarget {
  if (node.id && allNodes.filter((n) => n.id === node.id).length === 1) {
    return { id: node.id };
  }
  if (node.name) {
    const same = allNodes.filter((n) => n.role === node.role && n.name === node.name);
    const idx = same.indexOf(node);
    if (same.length === 1) return { role: node.role, name: node.name };
    if (idx >= 0) return { role: node.role, name: node.name, nth: idx };
  }
  return { ref: node.ref };
}

/** Resolve a screenplay target to a single element in the native window's accessibility tree. */
export const resolveNativeElement = Effect.fnUntraced(function* (
  handle: NativeAppHandle,
  target: NativeResolvableTarget,
  step: string,
  opts: { allowScrollIntoView?: boolean } = {},
): Effect.fn.Return<
  ResolvedNativeElement,
  TargetNotFound | TargetAmbiguous | StepError | BrowserError
> {
  const inv = yield* handle.client
    .inventory(handle.window.windowId, 2000)
    .pipe(Effect.mapError((e) => mapNativeError(e, step)));
  const matches = matchNativeNodes(inv.nodes, target);
  const nth =
    (isRoleTarget(target) || isTextTarget(target)) && target.nth !== undefined
      ? target.nth
      : undefined;

  let picked: NativeNode;
  if (matches.length === 0) {
    const sample = inv.nodes
      .filter((n) => n.name || n.id)
      .slice(0, 8)
      .map(describeNode)
      .join(", ");
    return yield* new TargetNotFound({
      message: `No element matching ${JSON.stringify(target)} in ${handle.label}.${sample ? ` Visible elements include: ${sample}.` : ""}`,
    });
  }
  if (nth !== undefined) {
    const idx = nth - 1;
    if (idx < 0 || idx >= matches.length) {
      return yield* new TargetNotFound({
        message: `Only ${matches.length} element${matches.length === 1 ? "" : "s"} match ${JSON.stringify(target)}: nth ${nth} is out of range (1-based).`,
      });
    }
    picked = matches[idx];
  } else if (matches.length > 1) {
    // Prefer an actionable/enabled node with a rect if only one is actionable, else report ambiguous.
    const withRect = matches.filter((n) => n.rect && n.rect.width > 0 && n.rect.height > 0);
    if (withRect.length === 1) {
      picked = withRect[0];
    } else {
      const list = matches.slice(0, 5).map(describeNode).join(", ");
      return yield* new TargetAmbiguous({
        message: `${matches.length} elements match ${JSON.stringify(target)} in ${handle.label} (${list}). Pass nth (1-based) or use { id } to pick one.`,
        count: matches.length,
      });
    }
  } else {
    picked = matches[0];
  }

  let rect = picked.rect;
  if (
    (!rect || rect.width <= 0 || rect.height <= 0) &&
    opts.allowScrollIntoView &&
    picked.actions.includes("scroll")
  ) {
    yield* handle.client
      .act({
        windowId: handle.window.windowId,
        target: { ref: picked.ref },
        verb: "scroll",
        args: { toVisible: true },
      })
      .pipe(Effect.ignore);
    const refreshed = yield* handle.client
      .rects(handle.window.windowId, [{ ref: picked.ref }])
      .pipe(Effect.mapError((e) => mapNativeError(e, step)));
    rect = refreshed.rects[0] ?? null;
  }

  if (!rect) {
    return yield* new TargetNotFound({
      message: `Matched ${describeNode(picked)} in ${handle.label}, but it has no bounding box on screen.`,
    });
  }

  return {
    target: { ref: picked.ref },
    node: picked,
    rect,
  };
});

/** Run a verb on the native helper and map errors cleanly. */
export const runNativeVerb = Effect.fnUntraced(function* (
  handle: NativeAppHandle,
  verb: NativeVerb,
  step: string,
  target?: NativeTarget,
  args?: Record<string, unknown>,
): Effect.fn.Return<NativeReceipt, TargetNotFound | TargetAmbiguous | StepError | BrowserError> {
  const mergedArgs: Record<string, unknown> = {
    ...args,
    ...(handle.allowCua ? { allowCua: true } : {}),
  };
  const receipt = yield* handle.client
    .act({
      windowId: handle.window.windowId,
      target,
      verb,
      args: Object.keys(mergedArgs).length ? mergedArgs : undefined,
    })
    .pipe(Effect.mapError((e) => mapNativeError(e, step)));
  yield* handle.assertPinned;
  return receipt;
});

/** Convert a native helper inventory into screenplay's `InventoryPage` shape. */
export const nativeInventoryPage = Effect.fnUntraced(function* (
  handle: NativeAppHandle,
  max = 500,
): Effect.fn.Return<InventoryPage, BrowserError> {
  const inv = yield* handle.client
    .inventory(handle.window.windowId, max)
    .pipe(
      Effect.mapError((e) =>
        e instanceof BrowserError ? e : new BrowserError({ message: e.message, cause: e }),
      ),
    );
  const w = Math.round(handle.window.bounds.width);
  const h = Math.round(handle.window.bounds.height);
  const elements: InventoryElement[] = [];
  for (const n of inv.nodes) {
    if (!n.rect || n.rect.width <= 0 || n.rect.height <= 0) continue;
    // Skip unnamed structural containers with no actions and no developer id.
    if (!n.name && !n.id && !n.actions.length) continue;
    const x = Math.round(n.rect.x);
    const y = Math.round(n.rect.y);
    const width = Math.round(n.rect.width);
    const height = Math.round(n.rect.height);
    const cx = x + width / 2;
    const cy = y + height / 2;
    const offscreen =
      cy < 0 ? "above" : cy > h ? "below" : cx < 0 ? "left" : cx > w ? "right" : undefined;
    elements.push({
      handle: `@e${elements.length + 1}`,
      tag: n.nativeRole,
      role: n.role,
      name: n.name || n.id || n.nativeRole,
      nameFrom: n.name ? "accessibility" : n.id ? "id" : "role",
      disabled: !n.enabled,
      x,
      y,
      width,
      height,
      ...(n.id ? { stable: { kind: "id", value: n.id } } : {}),
      ...(n.value !== undefined && n.value !== null ? { state: String(n.value).slice(0, 80) } : {}),
      ...(offscreen ? { offscreen } : {}),
    });
  }
  return {
    url: `native://${handle.label}`,
    title: handle.window.title || handle.label,
    viewport: { width: w, height: h },
    scrollHeight: h,
    elements,
    ambiguous: [],
    truncated: !inv.complete,
  };
});

/** Find all elements matching a `RoleTarget` in the native window. */
export const findNativeRoleTargets = Effect.fnUntraced(function* (
  handle: NativeAppHandle,
  target: RoleTarget,
): Effect.fn.Return<Match[], BrowserError> {
  const inv = yield* handle.client
    .inventory(handle.window.windowId, 1000)
    .pipe(
      Effect.mapError((e) =>
        e instanceof BrowserError ? e : new BrowserError({ message: e.message, cause: e }),
      ),
    );
  const matched = matchNativeNodes(inv.nodes, target);
  return matched
    .filter((n): n is NativeNode & { rect: Rect } => n.rect !== null)
    .map((n, i) => ({
      nth: i + 1,
      role: n.role,
      name: n.name,
      x: Math.round(n.rect.x),
      y: Math.round(n.rect.y),
      width: Math.round(n.rect.width),
      height: Math.round(n.rect.height),
    }));
});

/** Write `layout.jsonl` snapshots for a native take so render-time edits and callouts work. */
export const nativeLayoutWriter = Effect.fnUntraced(function* (
  handle: NativeAppHandle,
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
  const services = yield* Effect.context();

  const write = async (why: string) => {
    const t = now();
    const t0 = performance.now();
    const inv = await Effect.runPromiseWith(services)(
      handle.client.inventory(handle.window.windowId, NATIVE_LAYOUT_MAX).pipe(Effect.option),
    );
    if (inv._tag === "None") return;
    const ms = performance.now() - t0;
    stats.reads++;
    stats.slowestMs = Math.max(stats.slowestMs, ms);

    const visible = inv.value.nodes
      .filter((n): n is NativeNode & { rect: Rect } =>
        Boolean(n.name && n.rect && n.rect.width > 0 && n.rect.height > 0),
      )
      .sort((a, b) =>
        Math.abs(a.rect.y - b.rect.y) > 8 ? a.rect.y - b.rect.y : a.rect.x - b.rect.x,
      );

    const nthMap = new Map<string, number>();
    const elements: LayoutElement[] = visible.map((n) => {
      const name = n.name.slice(0, 80);
      const k = `${n.role}\u0000${name}`;
      const nth = (nthMap.get(k) ?? 0) + 1;
      nthMap.set(k, nth);
      return {
        role: n.role,
        name,
        nth,
        box: {
          x: Math.round(n.rect.x),
          y: Math.round(n.rect.y),
          width: Math.round(n.rect.width),
          height: Math.round(n.rect.height),
        },
      };
    });

    const next = new Map<string, string>();
    const set: LayoutEntry[] = [];
    for (const el of elements) {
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
      queue = queue.then(() => write(why)).catch(() => {});
    },
    stats: () => ({ ...stats }),
  };
});

/** Fail-closed padding applied when a tracked native redaction box temporarily cannot be resolved. */
const FAIL_CLOSED_PAD = 32;

export function expandFailClosed(
  last: readonly Rect[] | undefined,
  stage: { width: number; height: number },
): Rect[] {
  if (!last || !last.length) {
    return [{ x: 0, y: 0, width: stage.width, height: stage.height }];
  }
  return last.map((r) => {
    const x = Math.max(0, r.x - FAIL_CLOSED_PAD);
    const y = Math.max(0, r.y - FAIL_CLOSED_PAD);
    const right = Math.min(stage.width, r.x + r.width + FAIL_CLOSED_PAD);
    const bottom = Math.min(stage.height, r.y + r.height + FAIL_CLOSED_PAD);
    return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
  });
}

/** Measure tracked native targets in one RPC call, also checking pinned window bounds. */
export const measureNativeTargets = Effect.fnUntraced(function* (
  handle: NativeAppHandle,
  entries: readonly {
    id: string;
    target: NativeTarget;
    kind: "redact" | "callout";
    last?: Rect[];
  }[],
): Effect.fn.Return<{ rects: Record<string, Rect[]>; moved?: string }, BrowserError> {
  if (!entries.length) return { rects: {} };
  const res = yield* handle.client
    .rects(
      handle.window.windowId,
      entries.map((e) => e.target),
    )
    .pipe(
      Effect.mapError((e) =>
        e instanceof BrowserError ? e : new BrowserError({ message: e.message, cause: e }),
      ),
    );
  const stage = { width: handle.window.bounds.width, height: handle.window.bounds.height };
  let moved: string | undefined;
  if (res.minimized) {
    moved = `${handle.label}'s window was minimized during the take.`;
  } else if (res.bounds && !boundsEqual(handle.pinnedBounds, res.bounds)) {
    moved = `${handle.label}'s window moved or resized during the take.`;
  }
  const rects: Record<string, Rect[]> = {};
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const r = res.rects[i];
    if (r && r.width > 0 && r.height > 0) {
      rects[e.id] = [r];
    } else if (e.kind === "redact") {
      // Fail closed: widen the last known redaction box (or cover stage) rather than reveal a secret.
      rects[e.id] = expandFailClosed(e.last, stage);
    } else {
      rects[e.id] = [];
    }
  }
  return { rects, moved };
});

/** Capture a single still JPEG of the native window (for dry runs and rehearsal views). */
export const captureNativeStill = Effect.fnUntraced(function* (
  handle: NativeAppHandle,
  quality = 88,
): Effect.fn.Return<Buffer | null, never> {
  const options = {
    windowId: handle.window.windowId,
    format: "jpeg",
    quality,
    cursor: false,
    filter: "window",
  } as const;
  return yield* Effect.acquireUseRelease(
    Effect.try(() => mkdtempSync(join(tmpdir(), "screenplay-native-still-"))),
    (dir) =>
      Effect.gen(function* () {
        const path = join(dir, "still.jpg");
        const shot = yield* Effect.result(handle.client.screenshot({ ...options, path }));
        if (Result.isSuccess(shot)) return yield* Effect.try(() => readFileSync(path));

        // Older helpers only support recording. Never retry permission or capture failures.
        const error = shot.failure;
        if (
          !(error instanceof NativeProtocolError) ||
          (error.code !== "unknown_cmd" && error.code !== "unknown_command")
        )
          return null;
        yield* handle.client.captureStart({ ...options, dir, fps: 30 });
        yield* Effect.sleep("120 millis");
        const stopped = yield* handle.client.captureStop;
        const latest = stopped.frames.at(-1);
        return latest ? yield* Effect.try(() => readFileSync(join(dir, latest.file))) : null;
      }),
    (dir) => Effect.try(() => rmSync(dir, { recursive: true, force: true })).pipe(Effect.ignore),
  ).pipe(Effect.orElseSucceed(() => null));
});
