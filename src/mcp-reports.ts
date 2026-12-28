import { Schema } from "effect";
import { Edit } from "./schema/config.js";

const opt = Schema.optionalKey;
const strings = Schema.Array(Schema.String);
const size = { width: Schema.Finite, height: Schema.Finite };
const box = Schema.Struct({ x: Schema.Finite, y: Schema.Finite, ...size });
const span = { at: Schema.Finite, until: Schema.Finite, edit: opt(Schema.String) };
const frames = Schema.Array(Schema.Struct({ t: Schema.Finite, label: Schema.String }));
const timeline = {
  timeline: opt(Schema.Array(Schema.Struct({ at: Schema.Finite, name: Schema.String }))),
  temporal: opt(Schema.Array(Schema.Struct({ edit: Schema.String, kind: Schema.String }))),
  zooms: opt(Schema.Array(Schema.Struct({ ...span, scale: Schema.Finite, box }))),
  captions: opt(Schema.Array(Schema.Struct({ ...span, text: Schema.String }))),
  spotlights: opt(Schema.Array(Schema.Struct({ ...span, box }))),
  callouts: opt(Schema.Array(Schema.Struct({ ...span, text: Schema.String, box: opt(box) }))),
};
const outputs = Schema.Array(
  Schema.Struct({
    video: Schema.String,
    preset: opt(Schema.String),
    format: opt(Schema.String),
    size: Schema.String,
    fps: Schema.Finite,
    bytes: Schema.Finite,
    keyframes: opt(Schema.String),
  }),
);
const video = {
  ...timeline,
  keyframes: opt(Schema.String),
  subtitles: opt(
    Schema.Array(
      Schema.Struct({ file: Schema.String, format: Schema.String, cues: Schema.Finite }),
    ),
  ),
  chapters: opt(
    Schema.Array(
      Schema.Struct({
        chapter: Schema.Finite,
        name: Schema.String,
        at: opt(Schema.Finite),
        steps: opt(Schema.String),
        frames: opt(Schema.Finite),
      }),
    ),
  ),
  youtube: opt(
    Schema.Struct({
      file: opt(Schema.String),
      list: opt(Schema.String),
      skipped: opt(Schema.String),
    }),
  ),
};

const common = {
  ok: Schema.Boolean,
  resources: opt(strings),
  warnings: opt(strings),
  error: opt(Schema.Struct({ message: Schema.String })),
};

export const reports = {
  record: Schema.Struct({
    ...common,
    ...video,
    outDir: Schema.String,
    scenarioFile: opt(Schema.String),
    manifest: opt(Schema.String),
    take: opt(Schema.String),
    frames: opt(Schema.Finite),
    steps: opt(Schema.String),
    sheets: opt(strings),
    video: opt(Schema.String),
    outputs: opt(outputs),
    durationMs: opt(Schema.Finite),
  }),
  edits: Schema.Struct({
    ...common,
    ...timeline,
    dir: Schema.String,
    saved: Schema.Boolean,
    edits: Schema.Array(Schema.Struct({ ...Edit.fields, index: Schema.Finite })),
    duration: opt(Schema.Finite),
    previewSheet: opt(Schema.String),
    frames: opt(frames),
  }),
  preview_sheet: Schema.Struct({
    ...common,
    ...timeline,
    path: Schema.String,
    duration: Schema.Finite,
    elapsedMs: Schema.Finite,
    frames,
  }),
  frame: Schema.Struct({
    ...common,
    ...timeline,
    image: Schema.String,
    at: Schema.Finite,
    page: Schema.Struct(size),
    camera: Schema.NullOr(
      Schema.Struct({
        scale: Schema.Finite,
        box,
        zoom: opt(Schema.Finite),
        edit: opt(Schema.String),
      }),
    ),
    elements: opt(strings),
  }),
  render: Schema.Struct({
    ...common,
    ...video,
    dir: Schema.String,
    video: Schema.String,
    outputs,
    durationMs: Schema.Finite,
    renderMs: Schema.Finite,
    renderer: Schema.String,
    frames: Schema.Finite,
  }),
  dry_run: Schema.Struct({
    ...common,
    outDir: Schema.String,
    contactSheet: opt(Schema.String),
    steps: Schema.Array(
      Schema.Struct({
        index: Schema.Finite,
        name: Schema.String,
        detail: opt(Schema.String),
        file: Schema.String,
      }),
    ),
  }),
  stop: Schema.Struct({ ...common, stopped: Schema.Boolean }),
};

export const jobError = Schema.Struct({
  code: Schema.String,
  failedStep: Schema.NullOr(Schema.String),
  partialTakeDir: Schema.NullOr(Schema.String),
  logTail: Schema.String,
  suggestedRetry: Schema.String,
  failureFrame: opt(Schema.String),
});

export type StudioReport =
  | (typeof reports)[keyof typeof reports]["Type"]
  | ({ ok: false; error: { message: string }; resources?: string[] } & Partial<
      typeof jobError.Type
    >);

const objectSchema = Schema.decodeUnknownSync(
  Schema.Struct({
    properties: Schema.Record(Schema.String, Schema.Unknown),
    required: strings,
  }),
);

/** A successful call requires its result fields. A refusal only has the error to report. */
export function outputSchema(name: keyof typeof reports) {
  const job = name === "record" || name === "render";
  const schema = objectSchema(Schema.toJsonSchemaDocument(reports[name]).schema);
  const failure = objectSchema(Schema.toJsonSchemaDocument(jobError).schema);
  return {
    type: "object",
    properties: { ...schema.properties, ...(job ? failure.properties : {}) },
    required: ["ok"],
    anyOf: [
      { properties: { ok: { const: true } }, required: schema.required },
      {
        properties: { ok: { const: false } },
        required: ["error", ...(job ? failure.required : [])],
      },
    ],
  };
}
