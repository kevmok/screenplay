# Benchmarks and the Blood GPU engine

On Apple silicon Macs, screenplay uses `screenplay-gpu` by default. This native binary is written in Blood (`v0.0.21`) and ships inside `@screenplay-video/native-darwin-arm64`.

![Benchmark comparison of Blood Metal and VideoToolbox against Skia on Apple M5 Pro](media/bench-chart.png)

![Real-time 4K60 render race comparing screenplay-gpu and Skia on Apple M5 Pro](media/speed-race.gif)

## Why Blood

Most screen-recording tools render frames on the CPU with Skia or Chromium, convert pixels to YUV in software, and pipe raw video to FFmpeg. That pipeline saturates memory bandwidth on 4K takes and stalls during 16-sample motion blur.

Blood gives screenplay native machine code, explicit SIMD, zero-overhead Objective-C and Metal FFI, and fast incremental builds in one 9-package workspace under [`blood-render/`](../blood-render):

| Package            | Role                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `blood_plan`       | Parses and validates the versioned render plan exported from TypeScript                                                        |
| `blood_metal`      | Metal shader pipeline: backdrops, rounded windows, 3D tilt, redactions, spotlights, cursors, ripples, and 1 to 16x motion blur |
| `blood_backdrops`  | Parallel CoreGraphics CSS gradients, shadows, and phone or tablet device frames                                                |
| `blood_overlays`   | CoreText sprite rasterizer for browser bars, captions, callouts, key HUDs, Electron menus, progress bars, and title cards      |
| `blood_yuv`        | Pure-Blood SIMD RGBA to BT.709 I420 and NV12 conversion                                                                        |
| `blood_encode`     | Zero-copy `IOSurface` NV12 pool feeding Apple VideoToolbox H.264 and HEVC, plus FFmpeg and gifski pipes                        |
| `blood_gif`        | Pure-Blood SIMD GIF89a encoder with median-cut quantization, exact flat-UI fast path, and dirty-rect temporal compression      |
| `blood_preview_ui` | Native Metal GUI editor powering `screenplay preview`                                                                          |
| `screenplay_gpu`   | CLI entry point with 8-thread GCD JPEG prefetching, adaptive 128 MiB source cache, and pipelined GPU submission                |

## How the pipeline works

1. TypeScript plans every frame from `manifest.json` and writes a JSON render plan. CSS Color 4 values (`oklch`, `oklab`, `color-mix`) resolve to sRGB here.
2. `screenplay-gpu` decodes unique source JPEGs on 8 concurrent GCD workers straight into recycled shared Metal buffers. Drafts decode at thumbnail resolution through ImageIO.
3. Metal composites the page, 3D tilt, motion blur, redactions, logos, GPU-rendered chapter progress bars, GPU-masked `AVAssetReader` PiP, and GPU-faded overlays in one pass, and captures keyframe thumbnails in pass.
4. Output encoding runs directly from the GPU stage:
   - **H.264 and HEVC MP4:** Metal renders NV12 directly into a VideoToolbox pixel buffer with zero CPU copy and muxes AAC audio directly in `AVAssetWriter`. Lossless MP4 and software `x264`/`x265` keep the Metal compositor.
   - **GIF:** `blood_gif` encodes RGBA frames in process without spawning FFmpeg. Size-limit retries reuse cached frames.
   - **VP9 WebM and animated WebP:** Metal supplies frames to FFmpeg.
   - **Incremental segment cache:** Localized caption, zoom, timing, or single-chapter edits re-render only dirty segments and stream-copy unchanged segments from `<take>/.render-cache/`.
5. On Intel Macs, Windows, and Linux, screenplay falls back automatically to Skia worker threads and FFmpeg.

Set `SCREENPLAY_RENDERER=auto|blood|blood-only|skia` to override renderer choice. Use `--encoder auto|videotoolbox|x264` to choose hardware or software MP4 encoding. Run `npx screenplay doctor` to check which renderer is active.

## Apple M5 Pro results

Hardware: Apple M5 Pro (18 CPU cores, 24 GiB RAM, Darwin 25.6.0, Node 22.22.2, Blood 0.0.21, FFmpeg 6.0). All times are medians of 3 interleaved fresh-process runs, startup and encoding included. Skia already includes the single-layer backdrop cache and interior clip optimizations.

### MP4 and draft renders

| Take                           | Format | Engine         | Frames |       Wall ms [min-max] | Render ms |       FPS |      Peak RSS |   File size |      SSIM |
| ------------------------------ | ------ | -------------- | -----: | ----------------------: | --------: | --------: | ------------: | ----------: | --------: |
| `stress-4k60` (4K60, 16x blur) | MP4    | `skia-x264`    |    180 |  13,604 [13,367-13,947] |    13,245 |      13.2 |     4,929 MiB |     6.71 MB |     1.000 |
| `stress-4k60` (4K60, 16x blur) | MP4    | `blood-x264`   |    180 |     3,519 [3,514-3,734] |     3,154 |      51.2 |     3,300 MiB |     6.31 MB |     0.994 |
| `stress-4k60` (4K60, 16x blur) | MP4    | **`blood-vt`** |    180 | **2,873** [2,860-2,895] | **2,543** |  **62.6** | **1,605 MiB** | **4.83 MB** | **0.994** |
| `spotlight` (1080p60)          | MP4    | `skia-x264`    |    731 |     1,981 [1,950-1,994] |     1,650 |     368.9 |     1,396 MiB |     1.53 MB |     1.000 |
| `spotlight` (1080p60)          | MP4    | **`blood-vt`** |    731 |     **999** [981-1,004] |   **673** | **731.5** |   **209 MiB** |     1.74 MB | **0.995** |
| `secrets` (1080p60)            | MP4    | `skia-x264`    |    676 |     1,876 [1,855-1,955] |     1,544 |     360.3 |     1,988 MiB |     2.05 MB |     1.000 |
| `secrets` (1080p60)            | MP4    | **`blood-vt`** |    676 | **1,313** [1,300-1,343] |   **996** | **514.8** |   **721 MiB** |     2.21 MB | **0.996** |
| `phone` (1080x1920)            | MP4    | `skia-x264`    |    671 |     2,061 [2,016-2,115] |     1,718 |     325.6 |     1,957 MiB |     2.33 MB |     1.000 |
| `phone` (1080x1920)            | MP4    | **`blood-vt`** |    671 | **1,729** [1,722-1,773] | **1,406** | **388.0** |   **656 MiB** | **2.29 MB** | **0.996** |
| `hero` (1080p60)               | MP4    | `skia-x264`    |    630 |     2,100 [2,015-2,196] |     1,764 |     300.0 |     2,159 MiB |     2.88 MB |     1.000 |
| `hero` (1080p60)               | MP4    | **`blood-vt`** |    630 | **1,842** [1,839-1,852] | **1,534** | **342.1** |   **729 MiB** |     3.06 MB | **0.996** |
| `hero` (540p30)                | Draft  | `skia-x264`    |    315 |           681 [676-700] |       360 |     462.9 |     2,075 MiB |     2.83 MB |     0.978 |
| `hero` (540p30)                | Draft  | **`blood-vt`** |    315 |       **656** [639-674] |   **337** | **480.0** |   **208 MiB** |  **685 KB** |     0.964 |
| `stress-4k60` (1080p30)        | Draft  | `skia-x264`    |     90 |           841 [833-842] |       507 |     107.0 |     2,918 MiB |     6.58 MB |     0.885 |
| `stress-4k60` (1080p30)        | Draft  | **`blood-vt`** |     90 |       **807** [781-824] |   **435** | **111.6** |   **514 MiB** | **1.88 MB** | **0.896** |

### GIF, HEVC, WebP, and WebM

| Take                       | Format   | Engine          |   Wall ms |       FPS |    Peak RSS |                     File size | SSIM vs 1080p |
| -------------------------- | -------- | --------------- | --------: | --------: | ----------: | ----------------------------: | ------------: |
| `hero` (540p20, 210f)      | GIF      | `skia-ffmpeg`   |     1,511 |     139.0 |   2,011 MiB |                       5.12 MB |         0.970 |
| `hero` (540p20, 210f)      | GIF      | **`blood-gif`** |   **866** | **242.6** | **710 MiB** |                   **3.82 MB** |     **0.972** |
| `hero` (540p20, 210f)      | GIF      | `blood-gifski`  |     1,427 |     147.1 |     682 MiB |                       5.32 MB |         0.972 |
| `spotlight` (540p20, 244f) | GIF      | `skia-ffmpeg`   |     1,363 |     179.0 |     723 MiB |                       3.10 MB |         0.980 |
| `spotlight` (540p20, 244f) | GIF      | **`blood-gif`** |   **700** | **348.6** | **208 MiB** |                   **2.02 MB** |     **0.985** |
| `stress-4k60` (4K60, 180f) | HEVC MP4 | **`blood-vt`**  | **2,969** |      60.6 |   1,605 MiB | **4.31 MB** (-10.8% vs H.264) |             - |
| `hero` (540p20, 210f)      | WebP     | `skia`          |     2,089 |     100.5 |   1,994 MiB |                       1.55 MB |             - |
| `hero` (540p20, 210f)      | WebP     | **`blood`**     | **1,716** | **122.4** | **691 MiB** |                       1.62 MB |             - |
| `hero` (1080p60, 630f)     | WebM VP9 | `skia`          |     8,847 |      71.2 |   1,947 MiB |                       4.86 MB |             - |
| `hero` (1080p60, 630f)     | WebM VP9 | **`blood`**     | **8,471** |  **74.4** | **695 MiB** |                   **4.75 MB** |             - |

### Fast capture and editing-loop latency

Measured on an Apple M1 Pro with fresh Chromium processes (`--no-session --no-render`) and `screenplay-gpu` (`0.7.0`):

| Workload                                            | `capture.pacing: "realtime"` | Default `capture.pacing: "fast"` |          Speedup / Savings |
| --------------------------------------------------- | ---------------------------: | -------------------------------: | -------------------------: |
| `spotlight.ts` (9.2 s video)                        |                      11.04 s |                       **3.21 s** |           **3.44× faster** |
| `secrets.ts` (13.2 s video, redactions + callouts)  |                      16.21 s |                       **8.06 s** |           **2.01× faster** |
| `hero.ts` (28.6 s video incl. 18 s simulated build) |                      30.76 s |                      **24.56 s** | **−6.2 s** scenario pacing |
| `settings.ts` (36.1 s multi-step form)              |                      39.64 s |                      **30.08 s** | **−9.6 s** scenario pacing |

Editing-moment loop (`Apple M1 Pro`, Blood GPU):

- **9-tile 1080p `preview-sheet`:** **47–63 ms** in-process / **987 ms** cold CLI (zero video encode)
- **Single-caption incremental re-render (10 s 720p30):** **241 ms** in-process (4/5 segments cached) / **3 ms** exact cache hit
- **Preview Studio 4K decode + upload (`preview --bench`):** **6.6–7.0 ms** via thumbnail-sized decode + prefetch; **Peak RSS 117–119 MiB** (−35% vs pre-0.7)

### Interactive Metal preview

Measured with `screenplay-gpu preview --bench` on the built-in 4K synthetic demo (960x540 stage, Apple M5 Pro baseline):

- **Cold Metal init:** 28.5 ms
- **CoreGraphics backdrop bake:** 2.6 ms
- **4K JPEG decode and upload:** 22.5 ms
- **GPU scrub frame time (120 frames):** 0.12 ms p50, 0.23 ms p95, 1.51 ms p99
- **GPU frame time with 8x motion blur:** 0.31 ms p50, 0.35 ms p95
- **VideoToolbox export (60 frames):** 185 ms (324 fps)
- **Peak RSS:** 182 MiB

Every scrubbed frame stays well inside the 8.33 ms budget for 120 fps playback.

## Pre-optimization baseline and `fframes` comparison

- **Pre-optimization M1 Pro baseline.** Before the Skia backdrop cache and Blood GPU engine, `stress-4k60` took 33.7 s (5.3 fps, 5,019 MiB RSS) on an Apple M1 Pro. Against 2.87 s on M5 Pro `blood-vt`, total speedup is 11.7x (this includes the hardware jump).
- **Comparison against [`fframes`](https://github.com/dmtrKovalenko/fframes) (Rust, Skia on Metal):** In a separate 5-trial M5 Pro test with matched single-pass GPU shaders, `screenplay-gpu` led on all four workloads:
  - `stress-4k60` (16x blur): 70.6 fps (`screenplay-gpu`) vs 64.5 fps (`fframes` Metal + VT)
  - `stress-4k60` (no blur): 71.0 fps vs 65.0 fps
  - `hero` (1080p60): 419 fps vs 247 fps (VT) and 417 fps (18-way x264 at 5.6 GiB RSS)
  - `spotlight` (1080p60): 1,159 fps vs 251 fps (VT) and 630 fps (x264), driven by static-hold collapse and zero-copy VideoToolbox

## Reproduce on your Mac

Install dependencies and Chromium, build the project, and run [`scripts/bench-renderers.mjs`](../scripts/bench-renderers.mjs):

```bash
bun run build
node dist/cli.js doctor
node scripts/bench-renderers.mjs --trials 3 --preview
```

The script checks that `screenplay-gpu` is available and reuses cached takes when present. It interleaves all engines in fresh processes, then checks every output file for duration, codec, and SSIM.
