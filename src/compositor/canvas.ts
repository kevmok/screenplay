import { Effect } from "effect";
import { RenderError } from "../errors.js";

type Canvas = typeof import("@napi-rs/canvas");

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

let loaded: Promise<{ canvas: Canvas } | { error: string }> | undefined;

/** Load the Skia canvas once, and remember why it did not load. */
function load() {
  loaded ??= import("@napi-rs/canvas").then(
    (m) => {
      try {
        // Loading is not enough: the platform binary is fetched separately and can be missing.
        m.createCanvas(2, 2).getContext("2d").fillRect(0, 0, 1, 1);
        return { canvas: m };
      } catch (e) {
        return { error: message(e) };
      }
    },
    (e) => ({ error: message(e) }),
  );
  return loaded;
}

/** The Skia canvas module, or a `RenderError` saying why it does not load on this machine. */
export const nativeCanvas: Effect.Effect<Canvas, RenderError> = Effect.flatMap(
  Effect.promise(load),
  (r) =>
    "canvas" in r
      ? Effect.succeed(r.canvas)
      : Effect.fail(new RenderError({ message: `The native renderer is not available on this machine: ${r.error}` })),
);

/** Null when the native canvas module loads here, otherwise why it does not. */
export function nativeRendererError(): Promise<string | null> {
  return load().then((r) => ("error" in r ? r.error : null));
}
