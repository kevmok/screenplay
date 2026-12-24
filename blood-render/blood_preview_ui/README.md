# `blood_preview_ui`

GPU-backed native macOS look-preview, timeline scrubber, and VideoToolbox export UI for `screenplay` takes.

Upgrades Spike B (`spikes/blood-preview`) from CPU bilinear cropping to the full Apple Silicon GPU stack in `blood-render/`:

- **`blood_backdrops`** — CoreGraphics CSS gradient & rounded-window drop-shadow baking (cached per theme/padding/radius/shadow)
- **`blood_metal`** — Single-pass Metal compositor (24-entry ImageIO source LRU, camera zoom/pan, optional multi-sample motion blur, rounded-rect clipping, cursor, click ripples, and overlay sprite blending)
- **`blood_overlays`** — CoreText/CoreGraphics macOS browser bar and live caption pill sprites (LRU-cached via `SpriteCache`)
- **`blood_encode`** — Zero-copy `render_to_cvpixelbuffer` → hardware VideoToolbox H.264 MP4 export

## Entrypoints

Designed to be called directly by `screenplay_gpu` (and runnable standalone via `blood_preview_ui.main`):

```blood
pub fn run_preview(args: [str]) -> u8
    needs { std.sys.Host, blood_metal.Metal, blood_backdrops.CoreGraphics, blood_overlays.CoreTextBridge, blood_encode.VideoToolbox, ui.WindowHost }

pub fn run_bench(args: [str]) -> u8
    needs { std.sys.Host, blood_metal.Metal, blood_backdrops.CoreGraphics, blood_overlays.CoreTextBridge, blood_encode.VideoToolbox }
```

## Usage

```sh
# Launch native GPU preview (opens built-in 120-frame demo take when no dir is passed)
blood_preview_ui
blood_preview_ui /path/to/take-dir

# Headless smoke check (GPU render of frame 0 + 3 outline UI passes, no window left open)
blood_preview_ui --smoke
blood_preview_ui /path/to/take-dir --smoke

# Headless micro-benchmark (CoreGraphics backdrop bake, 60-frame Metal GPU scrub,
# 8-sample motion blur, and 60-frame VideoToolbox H.264 MP4 export; prints JSON + summary)
blood_preview_ui --bench
blood_preview_ui /path/to/take-dir --bench
```

## Companion Actions & Controls

- **Save Look** — Atomically merges `renderConfig.frame` (`background`, `padding`, `borderRadius`, `shadow`) into `<take_dir>/manifest.json` via `std.sys.Fs.write_atomic`, preserving all other top-level, `renderConfig`, and `frame` fields. Shows a toast warning in built-in demo mode.
- **Export MP4** — Exports `<take_dir>/preview-export.mp4` using the current look settings via `blood_metal.render_to_cvpixelbuffer` + `blood_encode.PixelBufferPool` + `blood_encode.VideoEncoder` (hardware H.264), updating the toast with frame count, output bytes, and wall time.
- **Look Inspector** — Background theme presets (`Midnight`, `Sunset`, `Ocean`, `Emerald`, `Graphite`), padding, corner radius, macOS window bar, CoreGraphics drop shadow, auto zoom keyframes, inspect zoom multiplier, cursor & click ripples, 100 px CSS coordinate grid, plus live `Metal GPU` and `Backdrop` timing telemetry.
- **Keyboard Shortcuts** — `Space` Play/Pause, `←`/`→` Step Frame, `Home`/`End` Jump Start/End, `Z` Toggle Auto Zoom, `G` Toggle CSS Grid, `Esc` Quit.

## Layout

| File                         | Purpose                                                                                                                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.blood`              | Blood manifest referencing sibling `.Path` packages (`blood_metal`, `blood_backdrops`, `blood_overlays`, `blood_encode`) and Blood packages (`ui`, `ui.app`, `image`, `color`, `motion`, `timeline`) |
| `src/manifest.blood`         | `screenplay` v1 `manifest.json` parser (including `shadow` and `renderConfig`), lossless `merge_render_config_json` / `save_look_to_take`, `load_take`, and `demo_take()`                            |
| `src/timeline_math.blood`    | Theme CSS presets, `pkg/motion` camera zoom interpolation, composition-space camera/coordinate projection, cursor/ripple/caption evaluators, `pkg/timeline` timebase conversion, formatters          |
| `src/state.blood`            | Pure GPU-free `AppState`, `Msg`, and `update` state machine                                                                                                                                          |
| `src/gpu_stage.blood`        | `PreviewPipeline` (`MetalRenderer` + `SpriteCache` + cached `blood_backdrops` bake), `render_preview_rgba`, `export_take_mp4`, and `run_benchmark`                                                   |
| `src/view.blood`             | Dark studio desktop UI over `ui.View<Msg>`, `ui.kit`, and `ui.canvas`                                                                                                                                |
| `src/main.blood`             | `run_preview`, `run_bench`, `main`, `--smoke`/`--bench`, and `ui.app.Runner` outer loop                                                                                                              |
| `src/preview_ui_tests.blood` | Unit tests covering manifest parsing, `MemFs` load & Save Look JSON merge, camera/cursor math, GPU Metal render, state machine, and headless UI draw                                                 |

## Benchmark (Apple Silicon, 960x540 Demo Take)

- Binary: `2.1 MB` arm64 Mach-O (Metal, CoreGraphics, CoreText, VideoToolbox, AppKit)
- Backdrop CoreGraphics bake: `4.07 ms` (cached across frames)
- Metal GPU scrub (60 frames): `p50=0.09 ms`, `p95=0.21 ms`, `p99=1.05 ms`
- CPU+GPU wall scrub (60 frames): `p50=2.67 ms`, `p95=3.06 ms`, `p99=3.29 ms`
- Motion blur (8 samples): `p50=0.15 ms`, `p95=0.17 ms`
- VideoToolbox H.264 export (60 frames, zero-copy `render_to_cvpixelbuffer`): `202 ms` (`297.03 fps`, `59 KB`)
