# blood_plan

The contract between screenplay and `screenplay-gpu`, its GPU renderer in Blood. screenplay plans every frame in TypeScript, writes the plan to one JSON file and runs `screenplay-gpu render <plan.json>`. This package reads that file, checks it, and formats what the renderer answers on stdout. It is pure Blood: no FFI, and `std.sys.Fs` only to load a plan.

The other side is [`src/compositor/blood-bridge.ts`](../../src/compositor/blood-bridge.ts), whose `RenderPlanV1` has every field.

```blood
let plan = blood_plan.load(path)?            // fails { blood_plan.PlanError }, needs { std.sys.Fs }
let files = plan.source_files()              // each source frame once, in the order it is needed
for frame in plan.frames { .. }              // draw frame.instruction, show it frame.repeat times
std.sys.Stdio.write_out(blood_plan.format_progress(done, plan.total_frames()))?
std.sys.Stdio.write_out(blood_plan.format_done(stats))?
```

## The plan

- **Unknown keys are refused**, at any depth, since leaving one out would draw a wrong picture. So a new key needs a change on both sides, and a change of meaning a new `version`. The version is read first: a plan of another one fails with `plan_version`, whatever else is in it.
- **Paths are absolute**, but for each instruction's `file`, which is in `framesDir`. A take in chapters has files such as `chapters/01/frames/f000001.jpg`.
- **Time.** Output frame `n` comes on at `floor(n * 1e9 / fps)` ns. `fps` counts as the exact fraction its decimal text names (23.976 is 23976/1000). A frame's `ptsNs` is that for the frames shown before it, and its `durationNs` runs to the next one's, so durations differ by 1 ns and add up exactly. `load` checks every one.
- **Repeats.** Neighbouring frames that would come out the same are one entry with a `repeat`. The file still has every output frame, or one frame of that duration.
- **`false` and `null`.** `setup.shadow` and `device.shadow` are a shadow or `false`. `cursor`, `hud`, `bar` and `maxBytes` are `null` for none. Optional keys (`url`, `redact`, `blur`, ...) are left out, or `null` for `device`, `spotlight`, `caption` and `card`.
- **`background`** is `{"css"}` or `{"image", "fit"?}`. The CSS is a colour or layered `linear-gradient`s and `radial-gradient`s, as `src/compositor/background.ts` reads them. screenplay rasterises anything else to an image first.
- **Colours** are CSS text as the look gives them. The defaults are hex and `rgba()`, but a theme, cursor or shadow can have any CSS colour.
- **`blur`** counts only with 2 samples or more (`Instruction.is_blurred`). The frame is then their average, each drawn with its own cursor, and `cam` and `cursor` are not drawn.
- **`fade.from`** is drawn whole, then this frame over it at `alpha`. It is never a crossfade itself.
- **Encoders.** `mp4` takes `videotoolbox` or `x264`, and `gif` takes `blood_gif` or `gifski`. `yuv420p` and `rgba` are raw frames and ignore the encoder. `lossless` never comes with `videotoolbox` or a `maxBytes`.
- **`maxBytes`** is for this file alone: room for the sound screenplay muxes in later is already taken off. The renderer keeps the plan's size and frame rate, and screenplay warns about a file that ends up over.

## The answer

One JSON object a line on stdout, and nothing else there; logs go to stderr. Any number of `progress`, then one `done` or one `error`:

```json
{"event":"progress","frame":120,"total":600}
{"event":"done","frames":600,"drawn":210,"decoded":84,"wallMs":412,"decodeMs":85,"drawMs":110,"encodeMs":217,"bytes":2451020}
{"event":"error","code":"plan_version","message":"..."}
```

`format_progress`, `format_done` and `format_error` end their line with a newline. screenplay takes a render as done only when the exit status is 0, `frames` is the plan's total with repeats, and `bytes` is the size of the file at `outputPath`. A refused plan has the code `plan_unreadable`, `plan_malformed`, `plan_version`, `plan_invalid` or `plan_timing` (`PlanError.format_event`).

## Try it from screenplay

`SCREENPLAY_RENDERER=blood` renders with the binary `SCREENPLAY_GPU_BINARY` names, or the one in `@screenplay-video/native-darwin-arm64`, or a build at `blood-render/target/{release,debug}/screenplay-gpu` or `blood-render/target/screenplay-gpu`. Where it can't (a WebM or WebP, a GIF with `loop: false` or fewer colours, no binary) it says so and draws with Skia. `SCREENPLAY_RENDERER=blood-only` fails instead. A render that starts and then fails is an error either way.

## Tests

```sh
blood test && blood check && blood lint src/
```

`src/exported_plans_tests.blood` is written by `test/blood-bridge.test.ts` from the real exporter, and that test fails when the two differ. After a change to the plan, run `bunx vitest run -u test/blood-bridge.test.ts`, then `blood test`.
