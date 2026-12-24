# `blood_overlays`

Self-contained Blood + macOS CoreText/CoreGraphics overlay sprite rasterizer for `screenplay`'s Option B (Skia-free macOS) GPU rendering pipeline.

## Layout & Dependencies

- `package.blood` — links `objc/blood_overlays_bridge.m` (`-fobjc-arc`) against `CoreGraphics`, `CoreText`, `CoreFoundation`, and `Foundation` (`bo_*` symbols).
- `objc/blood_overlays_bridge.m` — process-scoped font registry (`CTFontManagerRegisterFontsForURL`, supporting `.ttf`, `.otf`, `.woff`, `.woff2` including variable font `wght` axes) with automatic CoreText system symbol fallback (`⌘ ⇧ ⌃ ⌥ ✓ › …`), sRGB premultiplied RGBA8 bitmap rendering, and tight alpha-bounds cropping.
- `src/overlays.blood` — `CoreTextBridge` extern service and public rasterization API.
- `src/cache.blood` — pure-Blood content-hash LRU `SpriteCache` (dual 64-bit FNV-1a keys, bounded `slot_id` reuse for `blood_metal.upload_sprite_rgba(...)`).
- `src/overlays_tests.blood` — unit tests covering all 6 overlay kinds, font registration, `cap_top` stacking, clamping, premultiplied RGBA8 invariant, and cache LRU eviction.

## Public API

All rasterization functions require `needs { CoreTextBridge }` and return tightly-cropped premultiplied RGBA8 sprites (`SpriteOutput { x, y, width, height, rgba }`):

- `register_font(path: str, family: str, weight: str) -> bool`
- `render_caption(spec: CaptionSpec) -> CaptionResult` (returns `sprite` + `cap_top: Option<f32>` for bottom captions)
- `render_hud(spec: HudSpec) -> SpriteOutput` (keycap boxes for `.Shortcut`, clean pill for `.Text`; avoids overlapping `cap_top`)
- `render_callout(spec: CalloutSpec) -> SpriteOutput` (`.Arrow` / `.Box`, `.Top` / `.Bottom` / `.Left` / `.Right`, clamped to frame with `0.8 * font_size` edge margin)
- `render_menu(spec: MenuSpec) -> SpriteOutput` (native Electron context menus: light panel, shadow, `#2f6feb` lit row, `✓`, `›`, right-aligned shortcuts, separators)
- `render_browser_bar(spec: BrowserBarSpec) -> SpriteOutput` (`.Macos` traffic lights or `.Minimal`, light/dark, top-only border radius, truncated URL pill)
- `render_title_card(spec: TitleCardSpec) -> SpriteOutput` (centered 700-weight `0.07 * H` title + 500-weight `0.032 * H` subtitle over transparent background for compositing onto `blood_backdrop`)
- `SpriteCache`: `new(capacity)`, `lookup(key)`, `insert(key, move sprite, cap_top)`, `get_or_render_*`, `len()`, `capacity()`, `clear()`

## Parity Notes

Constants and geometry match `screenplay`'s compositor sources:

- `src/compositor/draw.ts` (`drawBar`, `drawCaption`, `drawHud`, `drawCard`, `wrap`)
- `src/compositor/callouts.ts` (`drawCallouts`, `drawArrow`, `labelBox`, `EDGE = 0.8`)
- `src/compositor/menus.ts` & `src/menu-layout.ts` (`drawMenus`, `MENU_LOOK`)
- `src/compositor/theme.ts` (`LabelLook`, default callout color `#ffb020`)
- `src/compositor/fonts.ts` (`Screenplay Inter` family alias + CSS fallback list)

Key macOS/GPU details:

- CoreGraphics uses a Y-flipped CTM with `CGContextSetTextMatrix(ctx, CGAffineTransformMakeScale(1, -1))` and negated shadow `offsetY` in device space to match Canvas2D (`+Y` down).
- `render_title_card` renders transparent-background text so the GPU compositor blends it directly over the GPU-rendered backdrop.
- `SpriteCache.lookup` returns `is_new: false` with empty `rgba` on cache hits so callers reuse the existing GPU texture in `slot_id` without re-uploading.

## Validation

```sh
blood check
blood test
blood lint src/
```
