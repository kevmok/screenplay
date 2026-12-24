// A small canvas over a CoreGraphics bitmap for src/canvas.blood: paths, paints, shadows, images
// and text, in top-left coordinates and premultiplied sRGB RGBA8. All layout lives in Blood.
//
// Paths arrive as a flat list of doubles, each segment an op followed by its operands:
//   0 move x y | 1 line x y | 2 quad cx cy x y | 3 arcTo x1 y1 x2 y2 r | 4 arc cx cy r from to | 5 close
// Paints are doubles too, with colour channels in 0..1, not premultiplied:
//   0 r g b a                                    a solid colour
//   1 x0 y0 x1 y1 (pos r g b a)...               a linear gradient
//   2 fx fy cx cy rx ry (pos r g b a)...         a radial gradient from the focus f to the ellipse at c
#import <Accelerate/Accelerate.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreText/CoreText.h>
#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>

enum { BB_OK = 0, BB_BAD_INPUT = 1, BB_NO_CONTEXT = 2, BB_NO_IMAGE = 3, BB_NO_FONT = 4 };

typedef struct {
    CGContextRef ctx;
    CGColorSpaceRef srgb;
    size_t width, height;
} Canvas;

#define CANVAS(handle) ((Canvas *)(uintptr_t)(handle))

static NSString *text_of(const uint8_t *bytes, size_t len) {
    return [[NSString alloc] initWithBytes:bytes length:len encoding:NSUTF8StringEncoding];
}

void bb_close(uint64_t handle) {
    Canvas *c = CANVAS(handle);
    if (!c) return;
    CGContextRelease(c->ctx);
    CGColorSpaceRelease(c->srgb);
    free(c);
}

int32_t bb_open(uint32_t width, uint32_t height, uint64_t *out) {
    Canvas *c = calloc(1, sizeof(Canvas));
    if (!c) return BB_NO_CONTEXT;
    c->width = width;
    c->height = height;
    c->srgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    c->ctx = CGBitmapContextCreate(NULL, width, height, 8, (size_t)width * 4, c->srgb,
                                   (uint32_t)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    if (!c->ctx) {
        bb_close((uint64_t)(uintptr_t)c);
        return BB_NO_CONTEXT;
    }
    CGContextTranslateCTM(c->ctx, 0, height);
    CGContextScaleCTM(c->ctx, 1, -1);
    // Of CoreGraphics' filters, the closest to the canvas' "high" when an image is scaled down.
    CGContextSetInterpolationQuality(c->ctx, kCGInterpolationMedium);
    *out = (uint64_t)(uintptr_t)c;
    return BB_OK;
}

int32_t bb_load(uint64_t handle, const uint8_t *rgba, size_t len) {
    Canvas *c = CANVAS(handle);
    if (len != c->width * c->height * 4) return BB_BAD_INPUT;
    memcpy(CGBitmapContextGetData(c->ctx), rgba, len);
    return BB_OK;
}

int32_t bb_read(uint64_t handle, uint8_t *rgba, size_t len) {
    Canvas *c = CANVAS(handle);
    if (len != c->width * c->height * 4) return BB_BAD_INPUT;
    CGContextFlush(c->ctx);
    memcpy(rgba, CGBitmapContextGetData(c->ctx), len);
    return BB_OK;
}

static bool add_path(CGContextRef ctx, const double *p, size_t n) {
    static const size_t operands[] = {2, 2, 4, 5, 5, 0};
    CGContextBeginPath(ctx);
    size_t i = 0;
    while (i < n) {
        int op = (int)p[i++];
        if (op < 0 || op > 5 || operands[op] > n - i) return false;
        const double *a = p + i;
        i += operands[op];
        switch (op) {
            case 0: CGContextMoveToPoint(ctx, a[0], a[1]); break;
            case 1: CGContextAddLineToPoint(ctx, a[0], a[1]); break;
            case 2: CGContextAddQuadCurveToPoint(ctx, a[0], a[1], a[2], a[3]); break;
            case 3: CGContextAddArcToPoint(ctx, a[0], a[1], a[2], a[3], a[4]); break;
            // Clockwise in CoreGraphics means increasing angles once the y axis points down.
            case 4: CGContextAddArc(ctx, a[0], a[1], a[2], a[3], a[4], 0); break;
            default: CGContextClosePath(ctx);
        }
    }
    return true;
}

/// How far along a gradient a point lies: 0 at its start, 1 at its end, unclamped.
static double gradient_at(const double *p, bool radial, double x, double y) {
    if (!radial) {
        double dx = p[2] - p[0], dy = p[3] - p[1], len2 = dx * dx + dy * dy;
        return len2 > 0 ? ((x - p[0]) * dx + (y - p[1]) * dy) / len2 : 1;
    }
    // In units of the radii, the end circle is the unit circle and the focus f sits inside it.
    // Every point is f + t * (edge - f), and t solves |q - t * c| = t, with q and c measured from f.
    double qx = (x - p[0]) / p[4], qy = (y - p[1]) / p[5];
    double cx = (p[2] - p[0]) / p[4], cy = (p[3] - p[1]) / p[5];
    double a = 1 - cx * cx - cy * cy, b = qx * cx + qy * cy, qq = qx * qx + qy * qy;
    return (sqrt(b * b + a * qq) - b) / a;
}

/// CoreGraphics' own gradients are two levels off Skia's in places, so each pixel is evaluated here,
/// at its centre, blending colours before alpha is multiplied in, as a canvas gradient does.
static bool fill_gradient(Canvas *c, const double *p, size_t n, bool radial) {
    size_t geometry = radial ? 6 : 4;
    if (n < geometry + 10 || (n - geometry) % 5 != 0) return false;
    const double *stops = p + geometry;
    size_t count = (n - geometry) / 5;

    CGRect box = CGRectIntersection(CGRectIntegral(CGContextGetClipBoundingBox(c->ctx)),
                                    CGRectMake(0, 0, c->width, c->height));
    if (CGRectIsEmpty(box)) return true;
    size_t w = (size_t)box.size.width, h = (size_t)box.size.height;
    CGContextRef layer = CGBitmapContextCreate(NULL, w, h, 8, w * 4, c->srgb,
                                               (uint32_t)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    if (!layer) return false;
    // Keep the positions in double precision: adjacent stops can share an exact hard edge.
    typedef struct {
        double pos, span, rgba[4], delta[4];
    } Stop;
    Stop *segments = calloc(count, sizeof(Stop));
    if (!segments) {
        CGContextRelease(layer);
        return false;
    }
    for (size_t i = 0; i < count; i++) {
        const double *from = stops + i * 5;
        const double *to = i + 1 < count ? from + 5 : from;
        segments[i].pos = from[0];
        segments[i].span = to[0] - from[0];
        for (int j = 0; j < 4; j++) {
            segments[i].rgba[j] = from[j + 1];
            segments[i].delta[j] = to[j + 1] - from[j + 1];
        }
    }
    uint8_t *pixels = CGBitmapContextGetData(layer);
    dispatch_apply(h, DISPATCH_APPLY_AUTO, ^(size_t y) {
        uint8_t *px = pixels + y * w * 4;
        for (size_t x = 0; x < w; x++, px += 4) {
            double t = gradient_at(p, radial, box.origin.x + x + 0.5, box.origin.y + y + 0.5);
            size_t i = 0;
            while (i + 1 < count && segments[i + 1].pos <= t) i++;
            const Stop *s = segments + i;
            double k = s->span > 0 && t > s->pos ? (t - s->pos) / s->span : 0;
            double alpha = s->rgba[3] + s->delta[3] * k;
            for (int j = 0; j < 3; j++) px[j] = (uint8_t)((s->rgba[j] + s->delta[j] * k) * alpha * 255 + 0.5);
            px[3] = (uint8_t)(alpha * 255 + 0.5);
        }
    });
    free(segments);
    CGImageRef image = CGBitmapContextCreateImage(layer);
    CGContextRelease(layer);
    if (!image) return false;
    CGContextTranslateCTM(c->ctx, box.origin.x, box.origin.y + h);
    CGContextScaleCTM(c->ctx, 1, -1);
    CGContextSetInterpolationQuality(c->ctx, kCGInterpolationNone);
    CGContextDrawImage(c->ctx, CGRectMake(0, 0, w, h), image);
    CGImageRelease(image);
    return true;
}

/// Paints the current path. The caller saves and restores the state around it.
static int32_t paint_path(Canvas *c, const double *paint, size_t n) {
    if (n == 5 && paint[0] == 0) {
        CGContextSetRGBFillColor(c->ctx, paint[1], paint[2], paint[3], paint[4]);
        CGContextFillPath(c->ctx);
        return BB_OK;
    }
    if (n == 0 || (paint[0] != 1 && paint[0] != 2)) return BB_BAD_INPUT;
    CGContextClip(c->ctx);
    return fill_gradient(c, paint + 1, n - 1, paint[0] == 2) ? BB_OK : BB_BAD_INPUT;
}

int32_t bb_fill(uint64_t handle, const double *path, size_t path_len, const double *paint, size_t paint_len) {
    Canvas *c = CANVAS(handle);
    CGContextSaveGState(c->ctx);
    int32_t status = add_path(c->ctx, path, path_len) ? paint_path(c, paint, paint_len) : BB_BAD_INPUT;
    CGContextRestoreGState(c->ctx);
    return status;
}

int32_t bb_stroke(uint64_t handle, const double *path, size_t path_len, const double *paint, size_t paint_len,
                  double width, uint32_t round_caps) {
    Canvas *c = CANVAS(handle);
    CGContextSaveGState(c->ctx);
    CGContextSetLineWidth(c->ctx, width);
    CGContextSetLineCap(c->ctx, round_caps ? kCGLineCapRound : kCGLineCapButt);
    int32_t status = BB_BAD_INPUT;
    if (add_path(c->ctx, path, path_len)) {
        CGContextReplacePathWithStrokedPath(c->ctx);
        status = paint_path(c, paint, paint_len);
    }
    CGContextRestoreGState(c->ctx);
    return status;
}

// Three box filters approximate the canvas Gaussian (sigma = blur / 2). For an even
// box width d, use d-1, d+1, d+1 to keep each vImage kernel centred on a pixel.
static bool blur_shadow(Canvas *c, double blur, double offset_y, double r, double g, double b, double a) {
    // Keep CoreGraphics for tight contact shadows and avoid unbounded mask padding.
    if (!(blur >= 12 && blur <= 512)) return false;
    uint32_t d = (uint32_t)round(blur * 0.5 * 3 * sqrt(2 * M_PI) / 4);
    uint32_t large = d | 1, small = (d - 1) | 1;
    // Include offscreen casters and the full horizontal and vertical filter support.
    size_t pad = small / 2 + large - 1;
    size_t w = c->width + 2 * pad, h = c->height + 2 * pad;
    CGContextRef mask = CGBitmapContextCreate(NULL, w, h, 8, 0, NULL, kCGImageAlphaOnly);
    if (!mask) return false;
    CGContextTranslateCTM(mask, pad, h - pad - offset_y);
    CGContextScaleCTM(mask, 1, -1);
    CGPathRef path = CGContextCopyPath(c->ctx);
    if (!path) {
        CGContextRelease(mask);
        return false;
    }
    CGContextAddPath(mask, path);
    CGPathRelease(path);
    CGContextFillPath(mask);
    CGContextFlush(mask);
    vImage_Buffer src = { CGBitmapContextGetData(mask), h, w, CGBitmapContextGetBytesPerRow(mask) };
    vImage_Buffer dst = { calloc(h, src.rowBytes), h, w, src.rowBytes };
    bool ok = dst.data &&
        !vImageBoxConvolve_Planar8(&src, &dst, NULL, 0, 0, small, small, 0, kvImageBackgroundColorFill) &&
        !vImageBoxConvolve_Planar8(&dst, &src, NULL, 0, 0, large, large, 0, kvImageBackgroundColorFill) &&
        !vImageBoxConvolve_Planar8(&src, &dst, NULL, 0, 0, large, large, 0, kvImageBackgroundColorFill);
    CGContextRelease(mask);
    if (ok) {
        CGContextFlush(c->ctx);
        uint8_t *pixels = CGBitmapContextGetData(c->ctx);
        // Source-over in premultiplied RGBA. Leave the original path for the opaque caster.
        unsigned red = round(r * 255), green = round(g * 255), blue = round(b * 255), alpha = round(a * 255);
        dispatch_apply(c->height, DISPATCH_APPLY_AUTO, ^(size_t y) {
            const uint8_t *row = (const uint8_t *)dst.data + (y + pad) * dst.rowBytes + pad;
            uint8_t *px = pixels + y * c->width * 4;
            for (size_t x = 0; x < c->width; x++, px += 4) {
                unsigned coverage = (alpha * row[x] + 127) / 255, inv = 255 - coverage;
                px[0] = (red * coverage + px[0] * inv + 127) / 255;
                px[1] = (green * coverage + px[1] * inv + 127) / 255;
                px[2] = (blue * coverage + px[2] * inv + 127) / 255;
                px[3] = coverage + (px[3] * inv + 127) / 255;
            }
        });
    }
    free(dst.data);
    return ok;
}

int32_t bb_shadow(uint64_t handle, const double *path, size_t path_len, double blur, double offset_y,
                  double r, double g, double b, double a) {
    Canvas *c = CANVAS(handle);
    if (!add_path(c->ctx, path, path_len)) return BB_BAD_INPUT;
    CGContextSaveGState(c->ctx);
    if (a > 0 && !blur_shadow(c, blur, offset_y, r, g, b, a)) {
        CGColorRef color = CGColorCreate(c->srgb, (CGFloat[]){r, g, b, a});
        // CoreGraphics shadow offsets ignore the flipped axis, so down is negative.
        CGContextSetShadowWithColor(c->ctx, CGSizeMake(0, -offset_y), blur, color);
        CGColorRelease(color);
    }
    CGContextSetRGBFillColor(c->ctx, 0, 0, 0, 1);
    CGContextFillPath(c->ctx);
    CGContextRestoreGState(c->ctx);
    return BB_OK;
}

/// Draws a canvas-sized pixel buffer over the canvas, only inside the path (even-odd).
int32_t bb_pixels(uint64_t handle, const uint8_t *rgba, size_t len, const double *path, size_t path_len) {
    Canvas *c = CANVAS(handle);
    if (len != c->width * c->height * 4) return BB_BAD_INPUT;
    CGDataProviderRef data = CGDataProviderCreateWithData(NULL, rgba, len, NULL);
    CGImageRef image = CGImageCreate(c->width, c->height, 8, 32, c->width * 4, c->srgb,
                                     (uint32_t)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big,
                                     data, NULL, false, kCGRenderingIntentDefault);
    CGDataProviderRelease(data);
    if (!image) return BB_NO_IMAGE;
    CGContextSaveGState(c->ctx);
    int32_t status = add_path(c->ctx, path, path_len) ? BB_OK : BB_BAD_INPUT;
    if (status == BB_OK) {
        CGContextEOClip(c->ctx);
        CGContextTranslateCTM(c->ctx, 0, c->height);
        CGContextScaleCTM(c->ctx, 1, -1);
        CGContextSetInterpolationQuality(c->ctx, kCGInterpolationNone);
        CGContextDrawImage(c->ctx, CGRectMake(0, 0, c->width, c->height), image);
    }
    CGContextRestoreGState(c->ctx);
    CGImageRelease(image);
    return status;
}

/// The first image in a source, turned the way its EXIF orientation says.
static CGImageRef upright_image(CGImageSourceRef source) CF_RETURNS_RETAINED {
    NSDictionary *info = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(source, 0, NULL));
    if ([info[(id)kCGImagePropertyOrientation] intValue] <= 1) return CGImageSourceCreateImageAtIndex(source, 0, NULL);
    // Only a thumbnail applies the orientation, so ask for one at full size.
    NSNumber *w = info[(id)kCGImagePropertyPixelWidth], *h = info[(id)kCGImagePropertyPixelHeight];
    return CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)@{
        (id)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
        (id)kCGImageSourceCreateThumbnailWithTransform: @YES,
        (id)kCGImageSourceThumbnailMaxPixelSize: @(MAX(w.intValue, h.intValue))});
}

/// Draws the first image in a file over the whole canvas, centred, covering it or fitting inside it.
int32_t bb_image(uint64_t handle, const uint8_t *path, size_t path_len, uint32_t contain) {
    @autoreleasepool {
        Canvas *c = CANVAS(handle);
        NSString *file = text_of(path, path_len);
        if (!file) return BB_NO_IMAGE;
        CGImageSourceRef source = CGImageSourceCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:file], NULL);
        if (!source) return BB_NO_IMAGE;
        CGImageRef image = upright_image(source);
        CFRelease(source);
        if (!image) return BB_NO_IMAGE;
        double iw = CGImageGetWidth(image), ih = CGImageGetHeight(image);
        double kx = c->width / iw, ky = c->height / ih, k = contain ? fmin(kx, ky) : fmax(kx, ky);
        double w = iw * k, h = ih * k;
        CGContextSaveGState(c->ctx);
        CGContextTranslateCTM(c->ctx, (c->width - w) / 2, (c->height + h) / 2);
        CGContextScaleCTM(c->ctx, 1, -1);
        CGContextDrawImage(c->ctx, CGRectMake(0, 0, w, h), image);
        CGContextRestoreGState(c->ctx);
        CGImageRelease(image);
        return BB_OK;
    }
}

/// Font files by the family name the caller gave them: an array of descriptors, one per face. They are
/// read from their files, not installed, so another version of the font on the machine is never used.
static NSMutableDictionary<NSString *, NSMutableArray *> *registered_faces(void) {
    static NSMutableDictionary *faces;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ faces = [NSMutableDictionary dictionary]; });
    return faces;
}

int32_t bb_register_font(const uint8_t *path, size_t path_len, const uint8_t *family, size_t family_len) {
    @autoreleasepool {
        NSString *file = text_of(path, path_len), *name = text_of(family, family_len);
        if (!file || !name) return BB_NO_FONT;
        NSArray *found = CFBridgingRelease(
            CTFontManagerCreateFontDescriptorsFromURL((__bridge CFURLRef)[NSURL fileURLWithPath:file]));
        if (found.count == 0) return BB_NO_FONT;
        NSMutableDictionary *faces = registered_faces();
        @synchronized(faces) {
            if (!faces[name]) faces[name] = [NSMutableArray array];
            for (id face in found) {
                if (![faces[name] containsObject:face]) [faces[name] addObject:face];
            }
        }
        return BB_OK;
    }
}

/// A CSS font-weight as CoreText's -1..1 weight trait, at the steps AppKit names.
static double weight_trait(uint32_t weight) {
    static const double traits[] = {-0.8, -0.6, -0.4, 0, 0.23, 0.3, 0.4, 0.56, 0.62};
    uint32_t step = weight < 100 ? 1 : weight > 900 ? 9 : (weight + 50) / 100;
    return traits[step - 1];
}

static bool is_system_family(NSString *family) {
    return [@[@"-apple-system", @"BlinkMacSystemFont", @"system-ui", @"ui-sans-serif", @"sans-serif"]
        containsObject:family];
}

/// The registered face of a family nearest a weight. A variable font takes the weight from its axis.
static CTFontRef registered_font(NSString *family, double size, uint32_t weight) CF_RETURNS_RETAINED {
    NSMutableDictionary *faces = registered_faces();
    id best = nil;
    @synchronized(faces) {
        double nearest = INFINITY;
        for (id face in faces[family]) {
            NSDictionary *traits = CFBridgingRelease(
                CTFontDescriptorCopyAttribute((__bridge CTFontDescriptorRef)face, kCTFontTraitsAttribute));
            double off = fabs([traits[(id)kCTFontWeightTrait] doubleValue] - weight_trait(weight));
            if (off < nearest) {
                nearest = off;
                best = face;
            }
        }
    }
    if (!best) return NULL;
    CTFontRef font = CTFontCreateWithFontDescriptor((__bridge CTFontDescriptorRef)best, size, NULL);
    NSArray *axes = CFBridgingRelease(CTFontCopyVariationAxes(font));
    for (NSDictionary *axis in axes) {
        NSNumber *tag = axis[(id)kCTFontVariationAxisIdentifierKey];
        if (tag.unsignedIntValue != 'wght') continue;
        double value = fmin(fmax(weight, [axis[(id)kCTFontVariationAxisMinimumValueKey] doubleValue]),
                            [axis[(id)kCTFontVariationAxisMaximumValueKey] doubleValue]);
        CTFontDescriptorRef varied = CTFontDescriptorCreateCopyWithVariation(
            (__bridge CTFontDescriptorRef)best, (__bridge CFNumberRef)tag, value);
        CFRelease(font);
        font = CTFontCreateWithFontDescriptor(varied, size, NULL);
        CFRelease(varied);
    }
    return font;
}

/// The first registered or installed family of a newline-separated list, or the system face.
static CTFontRef font_of(NSString *families, double size, uint32_t weight) CF_RETURNS_RETAINED {
    NSDictionary *traits = @{(id)kCTFontWeightTrait: @(weight_trait(weight))};
    for (NSString *family in [families componentsSeparatedByString:@"\n"]) {
        CTFontRef loaded = registered_font(family, size, weight);
        if (loaded) return loaded;
        if (is_system_family(family)) break;
        CTFontDescriptorRef want = CTFontDescriptorCreateWithAttributes((__bridge CFDictionaryRef)@{
            (id)kCTFontFamilyNameAttribute: family, (id)kCTFontTraitsAttribute: traits});
        CTFontDescriptorRef found = CTFontDescriptorCreateMatchingFontDescriptor(
            want, (__bridge CFSetRef)[NSSet setWithObject:(id)kCTFontFamilyNameAttribute]);
        CFRelease(want);
        if (!found) continue;
        CTFontRef font = CTFontCreateWithFontDescriptor(found, size, NULL);
        CFRelease(found);
        return font;
    }
    CTFontRef base = CTFontCreateUIFontForLanguage(kCTFontUIFontSystem, size, NULL);
    CTFontDescriptorRef heavier = CTFontDescriptorCreateWithAttributes(
        (__bridge CFDictionaryRef)@{(id)kCTFontTraitsAttribute: traits});
    CTFontRef font = CTFontCreateCopyWithAttributes(base, size, NULL, heavier);
    CFRelease(heavier);
    CFRelease(base);
    return font;
}

/// How far below its middle a font's baseline lies, as a fraction of the em: the middle of the em box
/// split in the proportions of the typographic ascent and descent.
static double middle_to_baseline(CTFontRef font) {
    double ascent = CTFontGetAscent(font), descent = CTFontGetDescent(font);
    NSData *os2 = CFBridgingRelease(CTFontCopyTable(font, kCTFontTableOS2, kCTFontTableOptionNoOptions));
    if (os2.length >= 72) {
        const uint8_t *t = os2.bytes;
        int16_t up = (int16_t)(t[68] << 8 | t[69]), down = (int16_t)(t[70] << 8 | t[71]);
        if (up > 0 && down <= 0) {
            ascent = up;
            descent = -down;
        }
    }
    return ascent / (ascent + descent) - 0.5;
}

/// One line of text starting at x, its middle on y as canvas' textBaseline "middle" puts it, with the
/// baseline on a whole pixel.
int32_t bb_text(uint64_t handle, const uint8_t *text, size_t text_len, const uint8_t *families, size_t families_len,
                double size, uint32_t weight, double x, double y, double r, double g, double b, double a) {
    @autoreleasepool {
        Canvas *c = CANVAS(handle);
        NSString *string = text_of(text, text_len), *list = text_of(families, families_len);
        if (!string || !list) return BB_BAD_INPUT;
        CTFontRef font = font_of(list, size, weight);
        if (!font) return BB_NO_FONT;
        double baseline = floor(y + middle_to_baseline(font) * size + 0.5);
        NSAttributedString *run = [[NSAttributedString alloc] initWithString:string attributes:@{
            (id)kCTFontAttributeName: (__bridge id)font, (id)kCTForegroundColorFromContextAttributeName: @YES}];
        CFRelease(font);
        CTLineRef line = CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)run);
        CGContextSaveGState(c->ctx);
        CGContextSetShouldSmoothFonts(c->ctx, false);
        CGContextSetShouldSubpixelPositionFonts(c->ctx, true);
        CGContextSetShouldSubpixelQuantizeFonts(c->ctx, false);
        CGContextSetRGBFillColor(c->ctx, r, g, b, a);
        CGContextSetTextMatrix(c->ctx, CGAffineTransformMakeScale(1, -1));
        CGContextSetTextPosition(c->ctx, x, baseline);
        CTLineDraw(line, c->ctx);
        CGContextRestoreGState(c->ctx);
        CFRelease(line);
        return BB_OK;
    }
}
