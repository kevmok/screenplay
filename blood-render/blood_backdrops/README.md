# blood_backdrops

Everything in a frame that stays still behind and around the page, drawn once per look with CoreGraphics, Accelerate, CoreText and ImageIO. This includes the CSS background, the window's shadow, and a phone or tablet around the page. It replaces `src/compositor/background.ts`, `device.ts` and the shadow in `draw.ts`, without Skia. macOS only.

Every texture is `width * height * 4` bytes: rows from the top, sRGB RGBA8, **premultiplied**. Backdrops are opaque.

## API

Provide `blood_backdrops.CoreGraphics` around the calls. They fail with `BackdropError`.

| Function                                                                         | Returns                                                                                          |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `render_backdrop_css(css, width, height, shadow, window, border_radius)`         | A CSS background, with the window's shadow on it when `shadow` is `.Some`                        |
| `render_backdrop_image(path, fit, width, height, shadow, window, border_radius)` | The same over an image file, `.Cover` or `.Contain`                                              |
| `render_device_layers(backdrop, device, width, height, font_family)`             | `DeviceLayers`: `layout`, `backdrop_with_body`, `foreground_overlay`                             |
| `render_device_overlay(body, device, width, height, font_family)`                | Only the overlay, for when `device.tint` changed                                                 |
| `device_layout(device, width, height)`                                           | `DeviceLayout`: where the body, screen, page and the rest sit                                    |
| `page_tint(page, page_width, page_height, layout)`                               | `PageTint`: the status bar's colour and the home indicator's contrast, read from a captured page |
| `register_font(path, family)`                                                    | Loads a font file under a family name of your choice                                             |
| `parse_background(css, width, height)`, `parse_color(css)`                       | The parsed layers or colour, without drawing                                                     |

```blood
provide { blood_backdrops.CoreGraphics } {
    let shadow = blood_backdrops.Shadow { blur: 60.0, offset_y: 24.0, color: "rgba(0,0,0,0.45)" }
    let window = blood_backdrops.Rect { x: 96.0, y: 54.0, w: 1728.0, h: 972.0 }
    let backdrop = blood_backdrops.render_backdrop_css("linear-gradient(135deg, #1e1b4b, #be185d)", 1920, 1080, .Some(shadow), window, 16.0)?
}
```

`BackdropError.UnsupportedCss { css, reason }` means the background needs another renderer, as `paintBackground` returning false did. Nothing has been drawn. Rasterise it elsewhere and pass the file to `render_backdrop_image`.

## Plugging into blood_metal

With a window, upload the backdrop once. For each frame, draw it with the camera's transform, then the window and page.

With a device:

1. Render the backdrop with `shadow: .None`. The device draws its own, from `DeviceSpec.shadow`.
2. Call `register_font` for each overlay font file, then `render_device_layers`. Upload both textures.
3. For each frame, draw `backdrop_with_body` without the camera.
4. Draw the zoomed page over the whole pixels `layout.page` touches (its box, rounded outwards), as an opaque rectangle. Don't round or antialias its edges: the overlay covers the corners and blends the edges.
5. Draw `foreground_overlay` over it with premultiplied source-over (`one`, `oneMinusSourceAlpha`).

`page_tint` is cheap. Call it when the source frame changes and compare the result with the last one. When it differs, render the overlay again with `DeviceSpec { tint, ..spec }`.

## Rasterization

Gradient rows run in parallel with Grand Central Dispatch. Stop positions retain double precision for sharp transitions. A window or device shadow with a blur from 12 through 512 pixels uses three vImage box filters on a padded 8-bit alpha mask. The padding lets a partly offscreen window cast a shadow back into the frame. CoreGraphics handles tighter contact shadows, larger blurs and allocation failures.

On an M5 Pro with Blood 0.0.21, the 1920×1080 three-stop gradient with a 60 px blur and 24 px vertical offset took 8.49 ms to rasterize, down from 16.30 ms. These are medians of seven interleaved runs after warmup, timed around the first `raster` call in the renderer. Font registration, Metal setup and video encoder startup are separate.

## Parity with the TypeScript

Compared pixel by pixel with `@napi-rs/canvas` 1.2.1 on the same inputs:

- **Gradients:** within 1 level, or 3 where translucent gradients stack.
- **Shadows:** within 2 levels at the points the tests sample.
- **Device geometry:** the same numbers. Flat areas are within 3 levels at the points the tests sample.
- **Curved edges:** single antialiased pixels differ, by up to 88 levels on a white bezel's corner. Skia flattens curves and snaps edges to quarter pixels.
- **Text:** the same font, advances and baseline. CoreText doesn't hint the glyphs, so they look slightly lighter.
- **Images:** when scaled up, edges blend over slightly different pixels, by up to 49 levels across a hard edge.

It differs on purpose here:

- `radial-gradient` also takes `closest-side`, a position without a shape (`at 20% 30%`) and position keywords (`at top left`). `background.ts` refuses these, except `at center top`, which it draws at the centre.
- `rgb(0 0 0)` and upper-case colour functions are read. `hwb()`, `lab()`, `lch()`, `oklab()`, `oklch()` and `color()` are refused.
- A photo with an EXIF orientation is drawn upright. Skia squashes it.
- The home indicator's contrast comes from the captured page, not from the zoomed frame under it.
- `Silver` and `Midnight` are other names for `Light` and `Dark`. `device.ts` has only those two palettes.

## Checks

```sh
blood test && blood check && blood lint src/
```
