import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Effect, Schema } from "effect";
import type { Locator, Page } from "playwright";
import { StepError, messageOf } from "../errors.js";
import type { RecordedEvent, Rect, ScenarioConfig } from "../types.js";
import type { RecordResult } from "./index.js";
import { LiftSettings } from "../schema/config.js";

export const LIFT_IN = 360;
export const LIFT_OUT = 280;
export type LiftRole = { role: Parameters<Page["getByRole"]>[0] };

export interface LiftOptions extends Partial<typeof LiftSettings.Type> {
  /** Milliseconds to hold at full height before lowering automatically. Omit to stay up until unlift(). */
  hold?: number;
}

// A session has no take path. Scope it to the public recording call so concurrent
// takes cannot share plates. Chapter folders are assigned when the capture splits.
type PendingPlate = { chapter: number; file: string; png: string };
const destination = new AsyncLocalStorage<{ dir: string; pending: PendingPlate[] }>();

export async function withLiftDirectory(dir: string, record: () => Promise<RecordResult>) {
  const pending: PendingPlate[] = [];
  const result = await destination.run({ dir: resolve(dir), pending }, record);
  for (const plate of pending) {
    const chapter = result.chapters?.find((c) => c.chapter === plate.chapter);
    if (chapter) writePlate(chapter.dir, plate.file, Buffer.from(plate.png, "base64"));
  }
  return result;
}

const settings = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...LiftSettings.fields,
    hold: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
);

export const liftOptions = (opts: LiftOptions) =>
  settings({
    elevation: 56,
    backdropBlur: 4,
    dim: 0.16,
    scale: 1.08,
    specular: true,
    ...opts,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new StepError({ step: "lift", message: `Invalid lift settings. ${cause.message}`, cause }),
    ),
  );

export function writePlate(dir: string, file: string, png: Buffer) {
  const layers = join(dir, "layers");
  mkdirSync(layers, { recursive: true });
  if (!lstatSync(layers).isDirectory() || !/^layers\/lift-\d+\.png$/.test(file))
    throw new StepError({
      step: "lift",
      message: "Expected a PNG in the take's layers directory.",
    });
  const temp = join(layers, randomUUID());
  writeFileSync(temp, png, { flag: "wx", mode: 0o600 });
  renameSync(temp, join(dir, file));
}

/** Mask before writing or serializing any pixels. Round outwards at device density, with
 * three CSS pixels of bleed for glyph overhangs, as in the frame redaction planner. */
export async function maskPlate(png: Buffer, rect: Rect, radius: number, masks: readonly Rect[]) {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(png);
  const { width, height } = image;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  ctx.fillStyle = "#202124";
  for (const r of masks) {
    const x = Math.floor(((r.x - rect.x - 3) * width) / rect.width);
    const y = Math.floor(((r.y - rect.y - 3) * height) / rect.height);
    const right = Math.ceil(((r.x + r.width - rect.x + 3) * width) / rect.width);
    const bottom = Math.ceil(((r.y + r.height - rect.y + 3) * height) / rect.height);
    if (![x, y, right, bottom].every(Number.isFinite) || r.width < 0 || r.height < 0)
      throw new StepError({
        step: "lift",
        message: "Cannot measure a redaction on the lifted element.",
      });
    ctx.fillRect(x, y, right - x, bottom - y);
  }
  // Clip only after all sensitive pixels have been replaced. Otherwise the
  // antialiased edge of the rounded clip can retain pixels underneath a mask.
  if (radius > 0) {
    ctx.globalCompositeOperation = "destination-in";
    ctx.scale(width / rect.width, height / rect.height);
    ctx.beginPath();
    ctx.roundRect(0, 0, rect.width, rect.height, radius);
    ctx.fill();
  }
  return canvas.toBuffer("image/png");
}

const failure = (cause: unknown) =>
  new StepError({
    step: "lift",
    message: `Could not isolate the lifted element. ${messageOf(cause)}`,
    cause,
  });

const isolate = (loc: Locator, writing: (on: boolean) => Promise<void>, cfg: ScenarioConfig) =>
  Effect.tryPromise({
    try: async () => {
      const mark = "data-screenplay-lift-" + randomUUID();
      const el = await loc.elementHandle();
      try {
        // Let a newly mounted target paint on the ordinary page before isolating it.
        if (cfg.capture.mode === "screencast")
          await el.evaluate(
            () =>
              new Promise<void>((done) =>
                requestAnimationFrame(() => requestAnimationFrame(() => done())),
              ),
          );
        const rect = await el.boundingBox();
        const { width, height } = cfg.viewport;
        // Trackers only cover visible pixels. A full element screenshot of a larger
        // node could include sensitive content outside their viewport.
        if (
          !rect ||
          !rect.width ||
          !rect.height ||
          rect.x < 0 ||
          rect.y < 0 ||
          rect.x + rect.width > width ||
          rect.y + rect.height > height
        )
          throw new Error("The lifted element must fit inside the viewport.");
        await writing(false);
        try {
          const radius = await el.evaluate((node, attr) => {
            const value = getComputedStyle(node).borderTopLeftRadius.split(" ")[0];
            const box = node.getBoundingClientRect();
            node.setAttribute(attr, "");
            return Math.min(
              box.width / 2,
              box.height / 2,
              value.endsWith("%") ? (parseFloat(value) * box.width) / 100 : parseFloat(value) || 0,
            );
          }, mark);
          // Visibility leaves layout intact. The temporary sheet is removed by Playwright,
          // including for failures. Never record the page with its other elements hidden.
          const png = await el.screenshot({
            omitBackground: true,
            scale: "device",
            style: `
            html, body { background: transparent !important }
            *:not([${mark}], [${mark}] *) { visibility: hidden !important }
            [${mark}] { visibility: visible !important; box-shadow: none !important }
            ::backdrop { background: transparent !important }
          `,
          });
          const end = await el.boundingBox();
          if (
            !end ||
            rect.x !== end.x ||
            rect.y !== end.y ||
            rect.width !== end.width ||
            rect.height !== end.height
          )
            throw new Error(
              "The element moved during capture. Wait for it to settle before lifting it.",
            );
          return { png, radius, rect };
        } finally {
          try {
            await el.evaluate(
              (node, { mark, screencast }) => {
                node.removeAttribute(mark);
                // Keep the writer paused through the last isolated compositor paint.
                if (screencast)
                  return new Promise<void>((done) =>
                    requestAnimationFrame(() => requestAnimationFrame(() => done())),
                  );
              },
              { mark, screencast: cfg.capture.mode === "screencast" },
            );
          } finally {
            await writing(true);
          }
        }
      } finally {
        await el.dispose();
      }
    },
    catch: failure,
  });

export const savePlate = (
  dir: string | undefined,
  id: string,
  png: Buffer,
  rect: Rect,
  radius: number,
  masks: Rect[],
) =>
  Effect.tryPromise({
    try: async (): Promise<Pick<Extract<RecordedEvent, { type: "lift" }>, "file" | "png">> => {
      const bytes = await maskPlate(png, rect, radius, masks);
      const file = `layers/${id}.png`;
      // Chapter directories are assigned after the session ends. Keep the masked PNG
      // with the event for recorders that do not yet have a destination.
      if (!dir) return { file, png: bytes.toString("base64") };
      writePlate(dir, file, bytes);
      return { file };
    },
    catch: failure,
  });

export const capturePlate = Effect.fn("lift.capturePlate")(function* <E>(input: {
  loc: Locator;
  id: string;
  chapter?: number;
  cfg: ScenarioConfig;
  writing: (on: boolean) => Promise<void>;
  masks: Effect.Effect<Rect[], E>;
  events: RecordedEvent[];
  isRedaction: (id: string) => boolean;
}) {
  const { loc, cfg, id, events } = input;
  const first = events.length;
  const before = yield* input.masks;
  const { png, radius, rect } = yield* isolate(loc, input.writing, cfg);
  const after = yield* input.masks;
  // Include every observed position during capture, even if a moving target
  // returned to its original location by the time the screenshot resolved.
  const during = events
    .slice(first)
    .flatMap((e) =>
      e.type === "track" && (e.id.startsWith("auto.") || input.isRedaction(e.id)) ? e.rects : [],
    );
  // Box times are resolved at render time. A saved plate must be safe for any retiming.
  const r = cfg.redact;
  const boxes = r && !Array.isArray(r) ? (r.boxes?.map((b) => b.box) ?? []) : [];
  const take = destination.getStore();
  const dir = input.chapter === undefined ? take?.dir : undefined;
  const saved = yield* savePlate(dir, id, png, rect, radius, [
    ...before,
    ...during,
    ...after,
    ...boxes,
  ]);
  if (input.chapter !== undefined && saved.png)
    take?.pending.push({ chapter: input.chapter, file: saved.file, png: saved.png });
  return { ...saved, rect, radius, id };
});
