# blood_metal

A synchronous, headless Metal compositor for Apple Silicon macOS. Blood builds the Objective-C bridge with ARC. The device compiles the embedded shaders at renderer creation. No shader build step or Skia dependency is required.

Use a direct dependency with `allow_ffi: true`. Create one renderer per worker and reuse it across frames.

```blood
provide { blood_metal.Metal } {
    let r = blood_metal.MetalRenderer.new(1920, 1080)?
    defer r.close()
    let window = blood_metal.Rect { x: 80.0, y: 80.0, w: 1760.0, h: 920.0 }
    r.set_backdrop_solid_or_linear(blood_metal.Backdrop {
        color: 0xe8ecf4ff, window, radius: 16.0, shadow_blur: 32.0,
        shadow_y: 8.0, shadow_color: 0x00000066
    })?
    r.load_source_image(path)?
    let scene = blood_metal.Scene { window, content: window, radius: 16.0 }
    let frame = blood_metal.Frame { source: path, scene }
    r.render_to_cvpixelbuffer(frame, pixel_buffer_ref)?
}
```

## Frame contract

- Colors are packed as `0xRRGGBBAA`. Raw uploads and RGBA readback use tightly packed, premultiplied RGBA8 in top-to-bottom row order. Gradient endpoints and the shadow caster are in composition pixels. Rebuild the backdrop when the window geometry changes.
- `load_source_image(path)` decodes the first ImageIO image on a cache miss. File paths and `upload_source_rgba` keys share an LRU capped at 24 entries and 128 MiB by default (always keeping at least 2 entries for crossfades; override with `set_source_cache_limit(max_entries, max_bytes)`). `prefetch_source(path)` adapts its lookahead window (`workerCount..=16`, inspected via `prefetch_limit()`) to a 128 MiB budget based on source dimensions and recycles decoded Metal buffers after GPU completion. Use a new key when a file changes. An empty source renders the backdrop and overlays.
- Window, content and spotlight rectangles use composition pixels. The spotlight rectangle already includes any padding. A camera places its composition point `(px, py)` at the output center. Zero samples selects identity. Supply up to 16 equally weighted samples with optional output-space cursors.
- Supply up to 16 redactions in **source image pixels**. The renderer clips each rectangle to the source and rejects empty intersections, unknown styles and excess entries. Blur uses three horizontal and vertical box-filter pairs. Later rectangles win in overlaps. Treat any render error as a failed frame.
- With `Scene.device = 1`, the backdrop stays fixed. The camera centers on the page in `window`, whose edges round out to whole pixels. The device overlay supplies the rounded screen corners.
- Supply up to 16 sprite draws in stage order. `BAR` and `MENU` use composition pixels before and after the spotlight. `DEVICE` covers each sample in output pixels. `CALLOUT` and `OUTPUT` use output pixels after motion blur, before and after the sharp cursor. `OUTPUT` is the default.
- Ripples (up to 32) and trail cursors (up to 32) use output pixels. Set each trail cursor's alpha explicitly. Multiple camera samples draw their own cursors and skip the trail. Sprite slots persist until overwritten or the renderer closes. A `fade_alpha` below 1 mixes the full-frame sprite in `fade_slot` with the completed composition. At zero only that sprite is visible.

## Outputs

All calls wait for GPU completion. Keep external objects live through the call. Raw handles must be valid native pointers.

| Method                    | Destination                                                                                                 |
| ------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `render_to_rgba`          | At least `4 * width * height` writable bytes                                                                |
| `render_to_yuv420p`       | Contiguous Y, U, V planes totaling `3 * width * height / 2` bytes                                           |
| `render_to_cvpixelbuffer` | Same-size, Metal-compatible IOSurface-backed 420v buffer, written directly on the GPU                       |
| `render_to_metal_texture` | Same-size 2D RGBA8Unorm or BGRA8Unorm render target on the default device. The caller presents the drawable |

Both YUV paths require even dimensions and use BT.709 limited range. The caller owns encoder color metadata. `last_gpu_ns()` measures the last completed command buffer.

`MetalError.code` is 1 for initialization failure, 2 for invalid inputs, 3 for missing sources or sprites, 4 for allocation or encoding failure, and 5 for GPU execution failure.

Run `blood test --show-output` for headless pixel tests and one 1080p timing sample, then `blood check` and `blood lint src/`.
