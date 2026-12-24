# `blood_gif`

Pure-Blood, zero-FFI, zero-dependency streaming animated GIF89a encoder.

Built as a standalone Blood library targeting macOS, Linux, and WebAssembly (`wasm32-unknown-unknown` with SIMD128).

## Usage

```blood
let enc = blood_gif.GifEncoder.new(blood_gif.GifConfig {
    width: 960,
    height: 540,
    max_colors: 256,
    loop_count: 0,                  // 0 = infinite Netscape 2.0 loop
    dither: .Ordered4x4,            // .None | .Ordered4x4 | .FloydSteinberg
    palette_mode: .PerFrame,        // .PerFrame | .GlobalFirst
    delta_crop: true,
})?

enc.add_frame_rgba(frame_0, 4)?     // 4 centiseconds (40 ms), tight width*height*4 RGBA8
enc.add_frame_rgba(frame_1, 4)?
let gif_bytes: Vec<u8> = enc.finish()
```

To append directly into an existing `std.bytes.Bytes` buffer:

```blood
let out: std.bytes.Bytes = std.bytes.Bytes.new()
enc.finish_into(mut out)
```

## Public API

- `GifConfig` — `width: u16`, `height: u16`, `max_colors: u16 = 256` (`2..=256`), `loop_count: u16 = 0`, `dither: DitherMode = .None`, `palette_mode: PaletteMode = .PerFrame`, `delta_crop: bool = true`.
- `DitherMode` — `.None`, `.Ordered4x4` (flicker-free 4×4 Bayer), `.FloydSteinberg` (serpentine error diffusion).
- `PaletteMode` — `.PerFrame` (local color table per frame for crisp gradients), `.GlobalFirst` (global color table built from frame 0 for maximum speed on flat UI).
- `GifError` — `InvalidDimensions`, `InvalidMaxColors`, `InvalidBufferLength`.
- `GifEncoder`:
  - `GifEncoder.new(cfg: GifConfig) -> GifEncoder fails { GifError }`
  - `GifEncoder.add_frame_rgba(mut enc: GifEncoder, rgba: [u8], delay_cs: u16) fails { GifError }`
  - `GifEncoder.finish(move enc: GifEncoder) -> Vec<u8>`
  - `GifEncoder.finish_into(move enc: GifEncoder, mut out: std.bytes.Bytes)`

## Design Notes

- **Exact-color fast path + 5-bit median cut** (`src/quant.blood`):
  - Before histogramming, an open-addressing hash table checks if unique RGB colors fit within `max_colors` (or `max_colors - 1` when reserving a transparency slot). Flat UI frames with ≤255 unique colors are preserved with **0 RGB error** — even when distinct colors fall in the same 5-bit bucket — and skip dithering.
  - Frames exceeding the exact color budget fall back to a `32×32×32` (32,768-bucket) 5-bit RGB histogram accumulating exact 8-bit RGB sums, followed by non-recursive median-cut using an O(N) 32-bin counting partition weighted by perceptual channel spread (`R:3, G:4, B:2`).
  - Per-pixel mapping uses a **lazy 3D 5-bit lookup cache** (`32,768` `i16` entries) for O(1) nearest-palette lookup after first touch per cell. `.GlobalFirst` keeps the LUT hot across all subsequent frames.
- **Dithering** (`src/quant.blood`):
  - `Ordered4x4`: 4×4 Bayer matrix with amplitude adapted to palette size; avoids temporal flicker on UI recordings.
  - `FloydSteinberg`: serpentine 7/3/5/1 error diffusion with 1-pixel row padding; transparent pixels are skipped without diffusing error.
- **SIMD delta-crop & temporal transparency** (`src/gif.blood`):
  - Scans rows with `std.simd.u8x16` (and `std.simd.u8x32` for full-frame equality checks) to compute the tight dirty `(x0, y0, x1, y1)` bounding box against the previous RGBA frame.
  - Unchanged pixels inside the dirty rect are emitted with the frame's transparent index (`disposal = 1`, Do Not Dispose) so LZW collapses long runs.
  - Consecutive identical frames merge `delay_cs` directly into the previous Graphic Control Extension (up to `65535`); overflows emit a 1×1 transparent continuation frame preserving exact total duration.
- **GIF89a LZW encoder** (`src/lzw.blood`):
  - Variable-width 2..=12-bit LSB-first LZW encoder with `min_code_size >= 2` per GIF89a spec.
  - Generation-stamped 8,192-slot open-addressing hash table gives O(1) resets on `CLEAR` codes (`4096` entries).
  - Sub-blocked into ≤255-byte chunks with `0x00` terminator.

## Measured Performance & Compression

Observed with `blood run --release` on Apple Silicon (macOS arm64), synthetic 960×540 RGBA8 sequences:

| Workload                                | Mode                                         | Time   | Size                                |
| --------------------------------------- | -------------------------------------------- | ------ | ----------------------------------- |
| 30f 960×540 UI (moving cursor + button) | `PerFrame`, `delta_crop: true`               | 7 ms   | 7,717 B                             |
| 30f 960×540 UI (moving cursor + button) | `PerFrame`, `delta_crop: false`              | 85 ms  | 139,802 B                           |
| 30f 960×540 UI (moving cursor + button) | `GlobalFirst`, `delta_crop: true`            | 5 ms   | 7,427 B                             |
| 30f 960×540 shifting RGB gradient       | `PerFrame`, `Ordered4x4`, `delta_crop: true` | 173 ms | 3,983,073 B                         |
| 10f 960×540 UI delta-crop vs full       | `PerFrame`                                   | —      | 5,591 B vs 46,589 B (88.0% smaller) |

All three 30-frame outputs were verified by `ffprobe` (`codec_name=gif`, `960×540`, `nb_read_frames=30`) and decoded cleanly with `ffmpeg`.

## Verification

```sh
cd blood-render/blood_gif
blood test
blood check
blood lint src/
```

The test suite (`src/gif_tests.blood`) includes an in-Blood GIF89a parser and variable-width LZW decoder verifying headers, Netscape 2.0 loop extensions, GCE timing/disposal, delta-crop compression (>50% savings with identical composited pixels), delay merging & `>65535` overflow, exact 0-error flat UI colors, 2-color `min_code_size == 2`, `GlobalFirst`, all three `DitherMode`s, LZW `CLEAR` code resets, and `finish_into`.

## WebAssembly Status

Zero FFI and zero OS/host dependencies. `blood build <entry> --target wasm32-unknown-unknown --emit ir` compiles cleanly to `wasm32-unknown-unknown` LLVM IR (32 shards). Full `.wasm` linking via `--emit cdylib` requires `wasm-ld` and `@export` wrapper functions.
