#import <Accelerate/Accelerate.h>
#import <AVFoundation/AVFoundation.h>
#import <compression.h>
#import <CoreMedia/CoreMedia.h>
#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreVideo/CoreVideo.h>
#import <ImageIO/ImageIO.h>
#import <Metal/Metal.h>

// The first records mirror @repr(C) in metal.blood. Keep scalar alignment on both sides.
#define BM_RECORDS \
    typedef struct { float x, y, w, h; } BMRect; \
    typedef struct { float x, y, size, alpha; uint style, color; float angle, press; } Cursor; \
    typedef struct { float px, py, scale; Cursor cursor; float rx, ry, invPersp; } Camera; \
    typedef struct { float x, y, radius, thickness, alpha; uint color; } Ripple; \
    typedef struct { uint stage, slot; BMRect rect; float alpha; } Sprite; \
    typedef struct { BMRect rect; uint style; float amount; } Redaction; \
    typedef struct { uint slot; BMRect source, rect; float progress, radius, backdropBlur, dim, shadowY, shadowBlur, specularPhase; } Lift; \
    typedef struct { BMRect window, content; float radius; uint color; BMRect spot; \
                     float spotRadius, spotAlpha; uint fixedPage, motion; float parallax, grain; uint mesh; float time; \
                     uint dynamicShadow, shadow; float shadowBlur, shadowY; uint transition; float travelBlur; \
                     uint wordSlot; BMRect word; float wordScale; uint accent, titleSlot; \
                     float split, titleY, titleAlpha, subY, subAlpha; Lift lift; } Scene; \
    typedef struct { BMRect box, region; uint blur; } Patch; \
    typedef struct { Scene scene; uint fadeSlot; float fadeAlpha; uint width, height, hasSource; \
                     uint samples, patches, rings, ghosts, quads; uint ends[4]; \
                     Camera cameras[16]; Patch patch[16]; Ripple ripple[32]; \
                     Cursor trail[32]; Sprite sprite[16]; } Uniforms; \
    typedef struct { float x0, x1, start, end; } ProgressSeg; \
    typedef struct { uint hasProgress, segCount; float progY, progH, progRadius, progress; \
                     uint fillColor, trackColor; ProgressSeg segs[64]; \
                     uint hasPip, pipSlot, pipShape, pipShadow; \
                     float pipSize, pipPad, pipBorder; uint pipBorderColor; uint taps; float weight[360]; } ExtraUniforms;

BM_RECORDS
typedef struct {
    uint hasProgress, segCount;
    float progY, progH, progRadius, progress;
    uint fillColor, trackColor;
} ProgressConfig;
typedef struct {
    uint slot, shape, shadow, borderColor;
    float size, pad, border;
} PipConfig;

typedef struct {
    uint color, endColor;
    float x0, y0, x1, y1;
    BMRect window;
    float radius, blur, offset;
    uint shadow;
} Backdrop;

#define STRINGIFY(...) #__VA_ARGS__ "\n"
#define MSL(...) STRINGIFY(__VA_ARGS__)
static NSString *const shaders = @"#include <metal_stdlib>\nusing namespace metal;\n"
MSL(BM_RECORDS)
STRINGIFY(
    constant bool hasTilt [[function_constant(0)]];
    constexpr sampler linearClamp(filter::linear, address::clamp_to_edge);
    constexpr sampler nearestClamp(filter::nearest, address::clamp_to_edge);

    float2 origin(BMRect r) { return float2(r.x, r.y); }
    float2 extent(BMRect r) { return float2(r.w, r.h); }
    float2 uv(float2 p, BMRect r) { return (p - origin(r)) / extent(r); }
    bool inside(float2 p, BMRect r) {
        return all(p >= origin(r)) && all(p < origin(r) + extent(r));
    }
    float rounded(float2 p, BMRect r, float radius, float scale, bool tilted, float2x2 jacobian) {
        float2 h = extent(r) * 0.5;
        float rad = clamp(radius, 0.f, min(h.x, h.y));
        float2 edge = h - abs(p - origin(r) - h);
        float d = min(edge.x, edge.y);
        float2 normal = edge.x < edge.y ? float2(1,0) : float2(0,1);
        // draw.ts uses quadratic Beziers. In coordinates measured inward from
        // the corner, x = r*t*t and y = r*(1-t)*(1-t). Normalize by the gradient.
        if (rad > 0 && max(edge.x, edge.y) < rad) {
            float t = clamp((edge.x - edge.y) / rad, -1.f, 1.f);
            d = (edge.x + edge.y - 0.5f * rad * (1 + t*t)) * rsqrt(2.f * (1 + t*t));
            normal = normalize(float2(1-t, 1+t));
        }
        if (hasTilt && tilted) {
            // Distance along the local normal is measured in composition pixels.
            // Convert its gradient to screen pixels with the inverse map's Jacobian.
            normal = copysign(normal, p - origin(r) - h);
            scale = 1.f / length(normal * jacobian);
        }
        return saturate(0.5 + d * scale);
    }
    float4 color(uint c) {
        float4 v = float4((uint4(c) >> uint4(24,16,8,0)) & 255u) / 255.f;
        return float4(v.rgb * v.a, v.a);
    }
    float4 over(float4 base, float4 ink) { return ink + base * (1.f - ink.a); }

    // Partition the region with shared integer boundaries so every texel contributes.
    kernel void redact_kernel(texture2d<float, access::read> src [[texture(0)]],
                              texture2d<float, access::write> dst [[texture(1)]],
                              constant BMRect& region [[buffer(0)]],
                              uint2 cell [[threadgroup_position_in_grid]],
                              uint lane [[thread_index_in_threadgroup]],
                              uint2 lanes [[threads_per_threadgroup]]) {
        uint2 grid(dst.get_width(), dst.get_height());
        uint2 lo = uint2(origin(region)) + cell * uint2(extent(region)) / grid;
        uint2 hi = uint2(origin(region)) + (cell + 1) * uint2(extent(region)) / grid;
        uint w = hi.x - lo.x, count = w * (hi.y - lo.y);
        float4 sum = 0;
        for (uint i = lane; i < count; i += lanes.x)
            sum += src.read(lo + uint2(i % w, i / w));
        // One SIMD group per cell, including a single cell for solid.
        sum = simd_sum(sum);
        if (lane == 0) dst.write(sum / float(count), cell);
    }
    kernel void box_blur(texture2d<float, access::read> src [[texture(0)]],
                         texture2d<float, access::write> dst [[texture(1)]],
                         constant int2& step [[buffer(0)]], uint2 p [[thread_position_in_grid]]) {
        int2 last = int2(src.get_width(), src.get_height()) - 1;
        int radius = max(step.x, step.y);
        int2 axis = step / radius;
        float4 sum = 0;
        for (int i = -radius; i <= radius; ++i)
            sum += src.read(uint2(clamp(int2(p) + i * axis, int2(0), last)));
        dst.write(sum / float(2 * radius + 1), p);
    }
)
STRINGIFY(
    float contour(float2 p, thread const float2 *points, uint n) {
        float d = 1e6;
        bool inPath = false;
        for (uint i = 0; i < n; ++i) {
            float2 a = points[i], b = points[(i+1)%n], edge = b-a, v = p-a;
            float2 q = v - edge * saturate(dot(v,edge)/dot(edge,edge));
            d = min(d, dot(q,q));
            if ((a.y > p.y) != (b.y > p.y) && v.x < edge.x * v.y / edge.y)
                inPath = !inPath;
        }
        return (inPath ? -1.f : 1.f) * sqrt(d);
    }
    // Hotspot-relative paths in draw.ts. Keep the original arrow for V1 plans.
    float cursorDistance(float2 p, uint style) {
        if (style == 1) {
            const float2 points[] = {
                float2(0,0), float2(0,17), float2(4.5,13), float2(7.5,19.5),
                float2(10,18.5), float2(7,12.5), float2(12.5,12.5)};
            return contour(p, points, 7);
        }
        if (style == 4) {
            const float2 points[] = {
                float2(-1.5,11), float2(-1.5,1), float2(0,0), float2(1.5,1),
                float2(1.5,7), float2(3,6), float2(5,7), float2(6.5,6.5),
                float2(8,8), float2(9.5,8), float2(11,10), float2(11,14),
                float2(9,19.5), float2(0,19.5), float2(-5.5,12), float2(-5,10),
                float2(-3.5,10)};
            return contour(p, points, 17);
        }
        if (style == 5) {
            const float2 points[] = {
                float2(-4,-9.75), float2(0,-9), float2(4,-9.75), float2(4,-7.75),
                float2(1,-7), float2(1,7), float2(4,7.75), float2(4,9.75),
                float2(0,9), float2(-4,9.75), float2(-4,7.75), float2(-1,7),
                float2(-1,-7), float2(-4,-7.75)};
            return contour(p, points, 14);
        }
        if (style == 6) {
            const float2 points[] = {
                float2(-8,3), float2(-10,-2), float2(-9,-3.5), float2(-7,-3),
                float2(-5,0), float2(-7,-7), float2(-6,-8.5), float2(-4.5,-8),
                float2(-2,-2), float2(-2,-9), float2(0,-10), float2(1,-9),
                float2(1,-2), float2(3,-8), float2(5,-8), float2(6,-7),
                float2(4,-1), float2(7,-5), float2(9,-4), float2(9,-2),
                float2(6,6), float2(4,9.5), float2(-4,9.5)};
            return contour(p, points, 23);
        }
        if (style == 7) {
            const float2 points[] = {
                float2(-7,4), float2(-9,0), float2(-8,-2), float2(-6,-2),
                float2(-6,-5), float2(-4,-6), float2(-2,-5), float2(-2,-6),
                float2(0,-7), float2(2,-6), float2(2,-5), float2(4,-6),
                float2(6,-5), float2(6,-3), float2(8,-3), float2(9,-1),
                float2(8,5), float2(5,9), float2(-4,9)};
            return contour(p, points, 19);
        }
        return 1e6;
    }
    float4 cursor(float4 base, float2 p, Cursor c) {
        float2 v = p - float2(c.x, c.y);
        if (!c.style || c.size <= 0 || any(abs(v) > 1.35f*c.size + 3)) return base;
        float4 ink;
        if (c.style == 1 || c.style >= 4) {
            float s = c.size / 19.5;
            float co;
            float si = sincos(c.angle,co);
            float2 local = float2(co*v.x+si*v.y, co*v.y-si*v.x);
            local /= float2(1.f+0.08f*c.press,1.f-0.19f*c.press);
            float d = cursorDistance(local / s, c.style) * s;
            ink = mix(float4(0,0,0,1), float4(1), saturate(d + 0.7*s + 0.5))
                 * saturate(0.5 + 0.7*s - d);
        } else if (c.style == 2) {
            ink = color(c.color) * saturate(0.5 + c.size * 0.35 - length(v));
        } else {
            float d = length(v) - c.size * 0.62;
            ink = over(color(0x7878806b) * saturate(0.5 - d),
                       color(0xffffffe6) * saturate(0.5 + max(0.75f,c.size*0.028f) - abs(d)));
        }
        return over(base, ink * saturate(c.alpha));
    }

    // Texture samples are premultiplied already. Global opacity scales all four channels.
    float4 stamp(float4 base, float2 p, Sprite sprite, texture2d<float> tex) {
        if (!inside(p, sprite.rect)) return base;
        return over(base, tex.sample(linearClamp, uv(p, sprite.rect)) * saturate(sprite.alpha));
    }

    float pip_dist(float2 d, float2 flat, float radius) {
        float2 q = abs(d) - flat;
        return length(max(q, 0.f)) + min(max(q.x, q.y), 0.f) - radius;
    }

    // GPU picture-in-picture rounded/circle mask + border ring + shadow + center-crop cover fit.
    float4 stamp_pip(float4 base, float2 p, Sprite sprite, texture2d<float> tex, constant ExtraUniforms& ex) {
        if (!inside(p, sprite.rect)) return base;
        float size = ex.pipSize;
        float halfSize = size * 0.5f;
        float radius = ex.pipShape == 0 ? halfSize : size * 0.24f;
        float flat = halfSize - radius;
        float2 center = origin(sprite.rect) + ex.pipPad + halfSize;
        float2 delta = p - center;
        float d = pip_dist(delta, flat, radius);
        float clip = saturate(0.5f - d);
        float stroke = ex.pipBorder * 0.5f;
        float4 bCol = color(ex.pipBorderColor);
        float ringCov = stroke > 0.f ? (saturate(0.5f - (d - stroke)) - saturate(0.5f - (d + stroke))) : 0.f;
        float ring = ringCov * bCol.a;
        float under = 0.f;
        if (ex.pipShadow != 0) {
            float offset = pip_dist(float2(delta.x, delta.y - size * 0.035f), flat, radius);
            float falloff = 1.f / (1.f + exp(offset * 1.7f / max(1e-4f, size * 0.05f)));
            under = clip + (1.f - clip) * 0.28f * falloff;
        }
        float videoAlpha = clip * (1.f - ring);
        float finalAlpha = ring + videoAlpha + (1.f - ring) * (1.f - clip) * under;
        if (finalAlpha <= 0.0005f) return base;
        float2 uvImg = (p - (origin(sprite.rect) + ex.pipPad)) / max(1.f, size);
        float tw = float(tex.get_width()), th = float(tex.get_height());
        float minDim = min(tw, th);
        float2 cropUv = (uvImg - 0.5f) * (minDim / max(float2(1.f), float2(tw, th))) + 0.5f;
        float3 vidRgb = (all(uvImg >= 0.f) && all(uvImg <= 1.f)) ? tex.sample(linearClamp, cropUv).rgb : float3(0.f);
        float3 outRgb = bCol.rgb * ringCov + vidRgb * videoAlpha;
        return over(base, float4(outRgb, finalAlpha) * saturate(sprite.alpha));
    }

    float round_rect_cov(float2 p, float x, float y, float w, float h, float r) {
        if (w <= 0.f || h <= 0.f) return 0.f;
        float2 hs = float2(w, h) * 0.5f;
        float rad = clamp(r, 0.f, min(hs.x, hs.y));
        float2 d = abs(p - float2(x, y) - hs) - (hs - rad);
        float dist = length(max(d, 0.f)) + min(max(d.x, d.y), 0.f) - rad;
        return saturate(0.5f - dist);
    }

    float4 draw_progress_bar(float4 base, float2 p, constant ExtraUniforms& ex) {
        if (!ex.hasProgress || p.y < ex.progY - 2.f || p.y > ex.progY + ex.progH + 2.f) return base;
        float4 trackCol = color(ex.trackColor);
        float4 fillCol = color(ex.fillColor);
        for (uint i = 0; i < ex.segCount; ++i) {
            ProgressSeg seg = ex.segs[i];
            float sw = seg.x1 - seg.x0;
            if (sw <= 0.f || p.x < seg.x0 - 2.f || p.x > seg.x1 + 2.f) continue;
            float sr = min(ex.progRadius, min(sw * 0.5f, ex.progH * 0.5f));
            float tcov = round_rect_cov(p, seg.x0, ex.progY, sw, ex.progH, sr);
            if (tcov <= 0.f) continue;
            base = over(base, trackCol * tcov);
            float span = seg.end - seg.start;
            float segP = span <= 0.f ? (ex.progress >= seg.end ? 1.f : 0.f) : saturate((ex.progress - seg.start) / span);
            if (segP > 0.001f) {
                float fw = sw * segP;
                float fcov = round_rect_cov(p, seg.x0, ex.progY, fw, ex.progH, min(sr, fw * 0.5f));
                base = over(base, fillCol * (tcov * fcov));
            }
        }
        return base;
    }

    vertex float4 fullscreen(uint i [[vertex_id]]) {
        return float4(i == 1 ? 3 : -1, i == 2 ? 3 : -1, 0, 1);
    }

    float triangular(uint pixel) {
        uint n = (pixel ^ 0x9e3779b9u) * 0x7feb352du;
        n = (n ^ (n >> 15)) * 0x846ca68bu;
        return (float(n & 65535u) - float(n >> 16)) / 65535.f;
    }

    float4 plate(texture2d<float> bg, Scene s, Camera cam, float2 dims, float2 p, float2 q, bool hit) {
        if (s.fixedPage || !s.motion) return bg.sample(linearClamp, (s.fixedPage ? p : q)/dims);
        float2 coords = mix(p, q, s.parallax) / dims;
        if (s.mesh) {
            coords += 0.045f * sin(p.yx/dims.yx * float2(5,4) + s.time * float2(0.73,-0.61));
        }
        float4 base = bg.sample(linearClamp, coords);
        if (s.grain > 0) {
            float noise = triangular(uint(p.y) * uint(dims.x) + uint(p.x));
            base.rgb += noise * (6.f / 255.f) * s.grain;
        }
        if (s.shadow && hit) {
            float lift = s.dynamicShadow ? max(0.f,cam.scale-1.f)*0.35f + 2*length(float2(cam.rx,cam.ry)) : 0.f;
            float2 shift = float2(0,s.shadowY * (1 + lift));
            if (s.dynamicShadow) shift += float2(sin(cam.ry),-sin(cam.rx)) * (0.28f*dims.y);
            float2 halfSize = extent(s.window)*0.5f;
            float r = clamp(s.radius,0.f,min(halfSize.x,halfSize.y));
            float d = pip_dist(q-origin(s.window)-halfSize-shift,halfSize-r,r);
            float blur = max(0.5f, s.shadowBlur * (1 + lift));
            base = over(base, color(s.shadow) * (1.f - smoothstep(-blur,blur,d)));
        }
        return base;
    }

    // Only the text mask moves. Keep the glass pill still and reuse both sprites throughout the cue.
    float4 animatedText(float4 base, float2 p, Sprite sprite, texture2d<float> tex, Scene s) {
        if (s.wordSlot && sprite.slot == s.wordSlot) {
            float2 mid = origin(s.word) + 0.5f*extent(s.word);
            float2 q = mid + (p-mid)/s.wordScale;
            if (inside(q,s.word)) {
                if (!inside(q,sprite.rect)) return base;
                return over(base, color(s.accent)*tex.sample(linearClamp,uv(q,sprite.rect)).a*sprite.alpha);
            }
            if (inside(p,s.word)) return base;
        }
        if (s.titleSlot && sprite.slot == s.titleSlot) {
            float2 title = p - float2(0,s.titleY);
            float2 sub = p - float2(0,s.subY);
            if (title.y < s.split && inside(title,sprite.rect))
                base = over(base,tex.sample(linearClamp,uv(title,sprite.rect))*sprite.alpha*s.titleAlpha);
            if (sub.y >= s.split && inside(sub,sprite.rect))
                base = over(base,tex.sample(linearClamp,uv(sub,sprite.rect))*sprite.alpha*s.subAlpha);
            return base;
        }
        return stamp(base,p,sprite,tex);
    }

    // A separate pass samples the two completed live scenes, including their overlays.
    fragment float4 transition_fs(float4 pos [[position]], constant Uniforms& u [[buffer(0)]],
        texture2d<float> outgoing [[texture(0)]], texture2d<float> incoming [[texture(1)]]) {
        float2 dims(u.width,u.height);
        float2 st = pos.xy/dims;
        float4 sum = 0;
        uint count = u.scene.travelBlur*dims.x > 1.f ? 9 : 1;
        for (uint i=0; i<count; ++i) {
            float t = saturate(u.fadeAlpha + (count==1 ? 0.f : float(i)/8.f - 0.5f)*u.scene.travelBlur);
            if (u.scene.transition == 2) {
                float2 d = st-0.5f;
                sum += mix(outgoing.sample(linearClamp,0.5f+d/(1.f+0.85f*t)),
                           incoming.sample(linearClamp,0.5f+d/(1.f+0.3f*(1.f-t))),t);
            } else {
                float2 q = st + float2(floor(t*dims.x+0.5f)/dims.x,0);
                sum += q.x < 1 ? outgoing.sample(linearClamp,q) : incoming.sample(linearClamp,q-float2(1,0));
            }
        }
        return sum/float(count);
    }

    // Apply the horizontal half of the page blur once, before any camera samples.
    // A raw texel underneath a mask must never bleed out of its patch.
    kernel void lift_horizontal(texture2d<float, access::read> src [[texture(0)]],
        texture2d<float, access::write> dst [[texture(1)]],
        constant Uniforms& u [[buffer(0)]], constant ExtraUniforms& ex [[buffer(1)]],
        uint2 p [[thread_position_in_grid]]) {
        float4 sum = 0;
        for (uint i = 0; i < ex.taps; ++i) {
            int x = clamp(int(p.x) + int(i) - int(ex.taps / 2), 0, int(src.get_width()) - 1);
            float4 sample = src.read(uint2(x, p.y));
            for (uint j = 0; j < u.patches; ++j) {
                BMRect b = u.patch[j].box;
                float2 coord(x, p.y);
                if (all(coord >= floor(origin(b))) && all(coord < ceil(origin(b) + extent(b))))
                    sample = color(0x202124ff);
            }
            sum += sample * ex.weight[i];
        }
        dst.write(sum, p);
    }

    float4 raised(float4 page, float2 p, texture2d<float> card, constant Uniforms& u,
                  float2 imageSize, float scale) {
        Lift l = u.scene.lift;
        page.rgb *= 1.f - l.dim;
        float2 h = extent(l.rect) * 0.5f;
        float r = min(l.radius, min(h.x, h.y));
        float2 d = p - origin(l.rect) - h;
        if (l.shadowBlur > 0) {
            float distance = pip_dist(d - float2(0,l.shadowY), h-r, r);
            float shade = 1.f - smoothstep(-l.shadowBlur,l.shadowBlur,distance);
            page.rgb *= 1.f - 0.32f * l.progress * shade;
        }
        float coverage = saturate(0.5f - pip_dist(d,h-r,r) * scale);
        if (coverage == 0) return page;
        float2 st = uv(p, l.rect);
        float4 ink = card.sample(linearClamp, st);
        // Sample masks at the pre-lift position, even when tilt separates the two centres.
        float2 pixel = uv(origin(l.source) + st * extent(l.source), u.scene.content) * imageSize;
        for (uint j = 0; j < u.patches; ++j)
            if (inside(pixel, u.patch[j].box)) ink = color(0x202124ff);
        if (l.specularPhase >= 0.f) {
            float phase = l.specularPhase * 1.5f - 0.25f;
            float sweep = saturate(1.f - abs(dot(st, float2(0.78,0.22)) - phase) * 5.f);
            ink = mix(ink, float4(1), sweep * (0.14f * l.progress));
        }
        return over(page, ink * coverage);
    }

    fragment float4 composite_fs(float4 pos [[position]], constant Uniforms& u [[buffer(0)]],
        constant ExtraUniforms& ex [[buffer(1)]],
        texture2d<float> bg [[texture(0)]], texture2d<float> src [[texture(1)]],
        texture2d<float> fade [[texture(2)]], array<texture2d<float>,16> patches [[texture(3)]],
        array<texture2d<float>,16> sprites [[texture(19)]],
        texture2d<float> card [[texture(35)]], texture2d<float> defocused [[texture(36)]]) {
        Scene s = u.scene;
        float2 dims(u.width, u.height), p = pos.xy;
        float2 center = s.fixedPage ? origin(s.window) + extent(s.window)*0.5 : dims*0.5;
        bool visible = !s.fixedPage || (all(p >= floor(origin(s.window))) &&
                                        all(p < ceil(origin(s.window) + extent(s.window))));
        float4 sum = 0;
        for (uint i = 0; i < u.samples; ++i) {
            Camera cam = u.cameras[i];
            bool tilted = hasTilt && cam.invPersp > 0 && (cam.rx != 0 || cam.ry != 0);
            bool hit = true;
            float2x2 jacobian = float2x2(0.f);
            float2 offset = p - center;
            if (tilted) {
                // Intersect the eye ray (offset, D) with the plane rotated by Ry * Rx.
                // Its normal is (sy*cx, -sx, cy*cx). Undo the rotation in that plane.
                float cx, cy;
                float sx = sincos(cam.rx, cx), sy = sincos(cam.ry, cy);
                float2 slope = float2(sy*cx, -sx) * cam.invPersp;
                float denom = cx*cy + dot(slope, offset);
                hit = denom > 0; // Beyond the horizon the ray only sees the backdrop.
                float inv = 1.f / max(1e-6f, denom);
                float2x2 basis(float2(cx, 0), float2(-sx*sy, cy));
                offset = (basis * offset) * inv;
                jacobian = (basis - float2x2(offset*slope.x, offset*slope.y)) * (inv / cam.scale);
            }
            float2 q = offset / cam.scale + float2(cam.px, cam.py);
            float4 layer = plate(bg,s,cam,dims,p,q,hit);
            if (visible && hit && u.hasSource) {
                float coverage = s.fixedPage ? 1.f : rounded(q, s.window, s.radius, cam.scale, tilted, jacobian);
                // The SDF alone sets coverage. Even a partially covered pixel whose
                // centre missed the window needs colour from inside its edge.
                float2 ink = tilted ? clamp(q, origin(s.window),
                    origin(s.window) + extent(s.window) - 0.001f) : q;
                float4 window = color(s.color);
                for (uint j = 0; j < u.ends[0]; ++j)
                    window = stamp(window, ink, u.sprite[j], sprites[j]);
                if (coverage > 0 && (s.fixedPage || inside(ink, s.content))) {
                    float2 st = uv(ink, s.content);
                    float2 pixel = st * float2(src.get_width(), src.get_height());
                    float4 page = 0;
                    if (ex.taps) {
                        float dy = 1.f / float(src.get_height());
                        for (uint k = 0; k < ex.taps; ++k) {
                            float2 delta(0, (int(k) - int(ex.taps / 2)) * dy);
                            page += defocused.sample(linearClamp,st+delta) * ex.weight[k];
                        }
                    } else page = src.sample(linearClamp, st);
                    for (uint j = 0; j < u.patches; ++j) {
                        Patch patch = u.patch[j];
                        if (inside(pixel, patch.box)) {
                            float2 coord = uv(pixel, patch.region);
                            page = patch.blur ? patches[j].sample(linearClamp, coord)
                                              : patches[j].sample(nearestClamp, coord);
                        }
                    }
                    if (s.lift.slot)
                        page = raised(page,ink,card,u,float2(src.get_width(),src.get_height()),cam.scale);
                    window = over(window, page);
                }
                layer = over(layer, window * coverage);
            }
            if (visible && s.spotAlpha > 0) {
                float dim = 0.55 * saturate(s.spotAlpha) * (1 - rounded(q,s.spot,s.spotRadius,cam.scale,tilted,jacobian));
                layer = over(layer, float4(0,0,0,dim));
            }
            if (visible) {
                for (uint j = u.ends[0]; j < u.ends[1]; ++j)
                    layer = stamp(layer, q, u.sprite[j], sprites[j]);
            }
            for (uint j = u.ends[1]; j < u.ends[2]; ++j)
                layer = stamp(layer, p, u.sprite[j], sprites[j]);
            if (u.samples > 1) layer = cursor(layer, p, cam.cursor);
            sum += layer;
        }
        float4 result = sum / float(u.samples);
        if (u.samples == 1)
            for (uint j = 0; j < u.ghosts; ++j) result = cursor(result, p, u.trail[j]);
        for (uint j = 0; j < u.rings; ++j) {
            Ripple r = u.ripple[j];
            float d = abs(length(p - float2(r.x,r.y)) - r.radius);
            result = over(result, color(r.color) * saturate(r.alpha) * saturate(0.5 + r.thickness*0.5 - d));
        }
        for (uint j = u.ends[2]; j < u.ends[3]; ++j)
            result = stamp(result, p, u.sprite[j], sprites[j]);
        if (u.samples == 1) result = cursor(result, p, u.cameras[0].cursor);
        for (uint j = u.ends[3]; j < u.quads; ++j) {
            if (ex.hasPip && u.sprite[j].slot == ex.pipSlot)
                result = stamp_pip(result, p, u.sprite[j], sprites[j], ex);
            else
                result = animatedText(result, p, u.sprite[j], sprites[j], s);
        }
        if (ex.hasProgress) result = draw_progress_bar(result, p, ex);
        if (!s.transition && u.fadeAlpha < 1) result = mix(fade.sample(linearClamp,p/dims),result,saturate(u.fadeAlpha));
        return result;
    }
)
STRINGIFY(
    // Both outputs round only once, after summing chroma across the 2x2 block.
    struct Block { int4 y; int2 uv; };
    Block bt709(texture2d<float, access::read> rgba, uint2 p) {
        int3 rgb = 0;
        Block b;
        for (uint i = 0; i < 4; ++i) {
            int3 c = int3(round(rgba.read(p + uint2(i%2,i/2)).rgb * 255.f));
            b.y[i] = (16*1024 + 512 + 187*c.r + 629*c.g + 63*c.b) >> 10;
            rgb += c;
        }
        b.uv.x = (128*4096 + 2048 - 103*rgb.r - 346*rgb.g + 449*rgb.b) >> 12;
        b.uv.y = (128*4096 + 2048 + 449*rgb.r - 408*rgb.g - 41*rgb.b) >> 12;
        return b;
    }
    kernel void rgba_to_nv12_bt709(texture2d<float, access::read> rgba [[texture(0)]],
        texture2d<float, access::write> y [[texture(1)]], texture2d<float, access::write> uvOut [[texture(2)]],
        uint2 p [[thread_position_in_grid]]) {
        Block b = bt709(rgba, p*2);
        for (uint i = 0; i < 4; ++i)
            y.write(float4(b.y[i]) / 255.f, p*2 + uint2(i%2,i/2));
        uvOut.write(float4(float2(b.uv),0,0) / 255.f, p);
    }
    kernel void rgba_to_i420_bt709(texture2d<float, access::read> rgba [[texture(0)]],
        device uchar* out [[buffer(0)]], uint2 p [[thread_position_in_grid]]) {
        Block b = bt709(rgba, p*2);
        uint w = rgba.get_width(), n = w*rgba.get_height();
        uint offset = 2*(p.y*w + p.x), chroma = n + p.y*(w/2) + p.x;
        for (uint i = 0; i < 4; ++i)
            out[offset + i%2 + (i/2)*w] = uchar(b.y[i]);
        out[chroma] = uchar(b.uv.x);
        out[chroma + n/4] = uchar(b.uv.y);
    }
);

enum { OK, InitFailed, Invalid, Missing, ResourceFailed, GPUFailed };
enum { RGBA, I420, NV12, External, AsyncNV12, SpriteSlot };
enum {
    MaxPrefetch = 16,
    MaxSourceEntries = 24,
    MinSourceEntries = 2,
    SubmissionLimit = 3,
    MaxRecycledBuffers = 2,
};
static const size_t PrefetchByteBudget = 128UL * 1024 * 1024;
static const size_t DefaultSourceByteBudget = 128UL * 1024 * 1024;
typedef id<MTLTexture> Texture;
typedef id<MTLComputePipelineState> Compute;

static size_t textureBytes(Texture t) {
    if (!t) return 0;
    return t.buffer ? t.buffer.length : (size_t)t.width * t.height * 4;
}

// Only the render thread touches the dictionaries and LRU. Each worker publishes
// one result to its reader via the dispatch group, even on an ImageIO failure.
@interface BMDecode : NSObject {
@public
    dispatch_group_t ready;
    Texture image;
    int status;
}
@end
@implementation BMDecode
@end

@interface BMRenderer : NSObject {
@public
    id<MTLDevice> device;
    id<MTLCommandQueue> queue;
    id<MTLRenderPipelineState> rgbaPipeline[2], bgraPipeline[2], travelPipeline[2];
    Compute reduce, blur, i420, nv12, horizontal;
    Texture defocused;
    Texture target, background, incoming, patch[16], temp[16];
    Uniforms uniforms;
    ExtraUniforms extra;
    id<MTLBuffer> readback;
    NSMutableArray<id<MTLCommandBuffer>> *submissions;
    NSMutableArray<NSMutableArray<id<MTLBuffer>> *> *retiredPerSubmission;
    NSMutableArray<id<MTLBuffer>> *freeBuffers;
    NSUInteger freeBufferLength;
    dispatch_queue_t decodeQueue;
    uint decodeMaxPixels;
    dispatch_semaphore_t workers;
    NSUInteger workerCount;
    NSMutableDictionary<NSString *, BMDecode *> *prefetched;
    CVMetalTextureCacheRef cache;
    uint64_t lastGPUTime;
    NSMutableDictionary<NSString *, id<MTLTexture>> *sources;
    NSMutableOrderedSet<NSString *> *recent;
    NSUInteger maxSourceEntries;
    size_t maxSourceBytes;
    size_t sourceBytes;
    size_t sourceBytesEstimate;
    NSMutableDictionary<NSNumber *, id<MTLTexture>> *sprites;
    NSString *pipVideoPath;
    AVAsset *pipAsset;
    AVAssetReader *pipReader;
    AVAssetReaderTrackOutput *pipOutput;
    double pipLastMs;
    CMSampleBufferRef pipCurrentSample;
    double pipCurrentPtsMs;
    CMSampleBufferRef pipNextSample;
    double pipNextPtsMs;
    CVMetalTextureRef pipCurrentTex;
    uint pipTexSlot;
    BOOL pipHasTexSlot;
}
@end

static void clearPipSamples(BMRenderer *r) {
    if (r->pipCurrentTex) { CFRelease(r->pipCurrentTex); r->pipCurrentTex = NULL; }
    if (r->pipCurrentSample) { CFRelease(r->pipCurrentSample); r->pipCurrentSample = NULL; }
    if (r->pipNextSample) { CFRelease(r->pipNextSample); r->pipNextSample = NULL; }
    r->pipCurrentPtsMs = -1.0;
    r->pipNextPtsMs = -1.0;
    if (r->pipHasTexSlot) {
        [r->sprites removeObjectForKey:@(r->pipTexSlot)];
        r->pipHasTexSlot = NO;
    }
}

static Texture texture(BMRenderer *r, NSUInteger w, NSUInteger h, MTLTextureUsage usage) {
    MTLTextureDescriptor *d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm
        width:w height:h mipmapped:NO];
    d.storageMode = usage == MTLTextureUsageShaderRead ? MTLStorageModeShared : MTLStorageModePrivate;
    d.usage = usage;
    return [r->device newTextureWithDescriptor:d];
}

static Compute compute(id<MTLDevice> device, id<MTLLibrary> lib, NSString *name) {
    NSError *error = nil;
    Compute pipeline = [device newComputePipelineStateWithFunction:[lib newFunctionWithName:name] error:&error];
    if (!pipeline) NSLog(@"blood_metal %@: %@", name, error);
    return pipeline;
}

static BOOL dimensions(size_t w, size_t h) {
    return w && h && w <= 16384 && h <= 16384;
}

@implementation BMRenderer
- (instancetype)initWithWidth:(uint)w height:(uint)h {
    if (!(self = [super init])) return nil;
    device = MTLCreateSystemDefaultDevice();
    queue = [device newCommandQueue];
    if (!queue || CVMetalTextureCacheCreate(NULL,NULL,device,NULL,&cache) != kCVReturnSuccess) return nil;
    NSError *error = nil;
    id<MTLLibrary> lib = [device newLibraryWithSource:shaders options:nil error:&error];
    if (!lib) {
        NSLog(@"blood_metal MSL: %@", error);
        return nil;
    }
    MTLRenderPipelineDescriptor *d = [MTLRenderPipelineDescriptor new];
    d.vertexFunction = [lib newFunctionWithName:@"fullscreen"];
    // Specialize the flat pipeline so even the per-sample tilt check compiles away.
    for (int i = 0; i < 2; ++i) {
        MTLFunctionConstantValues *constants = [MTLFunctionConstantValues new];
        bool tilted = i != 0;
        [constants setConstantValue:&tilted type:MTLDataTypeBool atIndex:0];
        d.fragmentFunction = [lib newFunctionWithName:@"composite_fs" constantValues:constants error:&error];
        if (!d.fragmentFunction) {
            NSLog(@"blood_metal composite: %@", error);
            return nil;
        }
        d.colorAttachments[0].pixelFormat = MTLPixelFormatRGBA8Unorm;
        rgbaPipeline[i] = [device newRenderPipelineStateWithDescriptor:d error:&error];
        d.colorAttachments[0].pixelFormat = MTLPixelFormatBGRA8Unorm;
        bgraPipeline[i] = [device newRenderPipelineStateWithDescriptor:d error:&error];
        if (!rgbaPipeline[i] || !bgraPipeline[i]) {
            NSLog(@"blood_metal pipeline: %@", error);
            return nil;
        }
    }
    d.fragmentFunction = [lib newFunctionWithName:@"transition_fs"];
    for (int i = 0; i < 2; ++i) {
        d.colorAttachments[0].pixelFormat = i ? MTLPixelFormatBGRA8Unorm : MTLPixelFormatRGBA8Unorm;
        travelPipeline[i] = [device newRenderPipelineStateWithDescriptor:d error:&error];
        if (!travelPipeline[i]) {
            NSLog(@"blood_metal transition: %@", error);
            return nil;
        }
    }
    reduce = compute(device,lib,@"redact_kernel");
    blur = compute(device,lib,@"box_blur");
    nv12 = compute(device,lib,@"rgba_to_nv12_bt709");
    i420 = compute(device,lib,@"rgba_to_i420_bt709");
    horizontal = compute(device,lib,@"lift_horizontal");
    if (!reduce || !blur || !nv12 || !i420 || !horizontal) return nil;

    sources = [NSMutableDictionary dictionary];
    recent = [NSMutableOrderedSet orderedSet];
    maxSourceEntries = MaxSourceEntries;
    maxSourceBytes = DefaultSourceByteBudget;
    sprites = [NSMutableDictionary dictionary];
    submissions = [NSMutableArray array];
    retiredPerSubmission = [NSMutableArray array];
    freeBuffers = [NSMutableArray array];
    prefetched = [NSMutableDictionary dictionary];
    decodeQueue = dispatch_queue_create("screenplay.imageio", DISPATCH_QUEUE_CONCURRENT);
    workerCount = MAX((NSUInteger)1, MIN((NSUInteger)8, NSProcessInfo.processInfo.activeProcessorCount));
    workers = dispatch_semaphore_create(workerCount);
    target = texture(self,w,h,MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead);
    background = texture(self,1,1,MTLTextureUsageShaderRead);
    if (!target || !background) return nil;
    uint black = 0xff000000;
    [background replaceRegion:MTLRegionMake2D(0,0,1,1) mipmapLevel:0 withBytes:&black bytesPerRow:4];
    return self;
}
- (void)dealloc {
    clearPipSamples(self);
    if (pipReader) [pipReader cancelReading];
    if (cache) CFRelease(cache);
}
- (id<MTLBuffer>)acquireBuffer:(NSUInteger)length {
    @synchronized(freeBuffers) {
        if (freeBufferLength == length && freeBuffers.count > 0) {
            id<MTLBuffer> buf = freeBuffers.lastObject;
            [freeBuffers removeLastObject];
            return buf;
        }
    }
    return [device newBufferWithLength:length options:MTLResourceStorageModeShared];
}
- (void)recycleBuffer:(id<MTLBuffer>)buf {
    if (!buf) return;
    NSUInteger len = buf.length;
    @synchronized(freeBuffers) {
        if (freeBufferLength != len) {
            [freeBuffers removeAllObjects];
            freeBufferLength = len;
        }
        if (freeBuffers.count < MaxRecycledBuffers) {
            [freeBuffers addObject:buf];
        }
    }
}
- (void)retireBuffer:(id<MTLBuffer>)buf {
    if (!buf) return;
    if (retiredPerSubmission.count > 0) {
        [retiredPerSubmission.lastObject addObject:buf];
    } else {
        [self recycleBuffer:buf];
    }
}
- (NSUInteger)prefetchLimit {
    size_t unit = sourceBytesEstimate ?: (size_t)target.width * target.height * 4;
    if (!unit) return MaxPrefetch;
    NSUInteger limit = (NSUInteger)(PrefetchByteBudget / unit);
    if (limit < workerCount) return workerCount;
    if (limit > MaxPrefetch) return MaxPrefetch;
    return limit;
}
- (void)evictSources {
    while (recent.count > maxSourceEntries ||
           (recent.count > MinSourceEntries && sourceBytes > maxSourceBytes)) {
        id<MTLBuffer> buf = nil;
        @autoreleasepool {
            NSString *evictedKey = recent.firstObject;
            Texture evicted = sources[evictedKey];
            sourceBytes -= textureBytes(evicted);
            buf = evicted.buffer;
            [sources removeObjectForKey:evictedKey];
            [recent removeObjectAtIndex:0];
        }
        [self retireBuffer:buf];
    }
}
- (BMDecode *)takePrefetched:(NSString *)key {
    BMDecode *job = prefetched[key];
    if (job) {
        dispatch_group_wait(job->ready, DISPATCH_TIME_FOREVER);
        [prefetched removeObjectForKey:key];
    }
    return job;
}
- (Texture)source:(NSString *)key {
    Texture t = sources[key];
    if (t) {
        [recent removeObject:key];
        [recent addObject:key];
    }
    return t;
}
- (void)store:(Texture)t key:(NSString *)key {
    size_t bytes = textureBytes(t);
    if (bytes) sourceBytesEstimate = bytes;
    id<MTLBuffer> replacedBuf = nil;
    @autoreleasepool {
        Texture previous = sources[key];
        if (previous) {
            sourceBytes -= textureBytes(previous);
            replacedBuf = previous.buffer;
            [sources removeObjectForKey:key];
        }
    }
    [self retireBuffer:replacedBuf];
    sources[key] = t;
    sourceBytes += bytes;
    [recent removeObject:key];
    [recent addObject:key];
    [self evictSources];
}
@end

void *bm_create(uint w, uint h) {
    @autoreleasepool {
        if (!dimensions(w,h)) return NULL;
        return (__bridge_retained void *)[[BMRenderer alloc] initWithWidth:w height:h];
    }
}
void bm_destroy(void *ptr) {
    @autoreleasepool {
        BMRenderer *r = (__bridge_transfer BMRenderer *)ptr;
        if (!r) return;
        for (id<MTLCommandBuffer> cmd in r->submissions) [cmd waitUntilCompleted];
        dispatch_barrier_sync(r->decodeQueue, ^{});
    }
}

void bm_set_decode_max_pixels(void *ptr, uint maxDim) {
    BMRenderer *r = (__bridge BMRenderer *)ptr;
    // Source keys identify a single resolution for the lifetime of a batch.
    if (r && !r->sources.count && !r->prefetched.count) r->decodeMaxPixels = maxDim;
}

void bm_set_source_cache(void *ptr, uint maxEntries, uint64_t maxBytes) {
    @autoreleasepool {
        BMRenderer *r = (__bridge BMRenderer *)ptr;
        if (!r) return;
        if (maxEntries) {
            if (maxEntries < MinSourceEntries) maxEntries = MinSourceEntries;
            if (maxEntries > MaxSourceEntries) maxEntries = MaxSourceEntries;
            r->maxSourceEntries = maxEntries;
        }
        if (maxBytes) r->maxSourceBytes = (size_t)maxBytes;
        [r evictSources];
    }
}

uint bm_prefetch_limit(void *ptr) {
    @autoreleasepool {
        BMRenderer *r = (__bridge BMRenderer *)ptr;
        return r ? (uint)[r prefetchLimit] : 0;
    }
}

static NSString *stringKey(const void *bytes, size_t len) {
    if (!len || memchr(bytes,0,len)) return nil;
    return [[NSString alloc] initWithBytes:bytes length:len encoding:NSUTF8StringEncoding];
}

static Texture upload(BMRenderer *r, const void *pixels, size_t w, size_t h) {
    Texture t = texture(r,w,h,MTLTextureUsageShaderRead);
    [t replaceRegion:MTLRegionMake2D(0,0,w,h) mipmapLevel:0 withBytes:pixels bytesPerRow:w*4];
    return t;
}

int bm_upload(void *ptr, const void *bytes, size_t len, uint kind, uint slot,
              const void *pixels, size_t count, uint w, uint h) {
    @autoreleasepool {
        BMRenderer *r = (__bridge BMRenderer *)ptr;
        NSString *key = stringKey(bytes,len);
        if (!dimensions(w,h) || count != 4*w*h || (!kind && !key) || kind > 2) return Invalid;
        Texture t = upload(r,pixels,w,h);
        if (!t) return ResourceFailed;
        if (!kind) {
            // An explicit upload supersedes a pending file load, even after LRU eviction.
            [r takePrefetched:key];
            [r store:t key:key];
        } else if (kind == 1) r->background = t;
        else {
            if (r->pipHasTexSlot && r->pipTexSlot == slot) r->pipHasTexSlot = NO;
            r->sprites[@(slot)] = t;
        }
        return OK;
    }
}

// Capped animations replay lossless RGBA readbacks. Store uncompressible frames verbatim.
size_t bm_pack_rgba(const uint8_t *src, size_t n, uint8_t *dst, size_t capacity) {
    if (capacity < n || !n) return 0;
    size_t len = compression_encode_buffer(dst, n - 1, src, n, NULL, COMPRESSION_LZ4);
    if (len) return len;
    memcpy(dst, src, n);
    return n;
}

int bm_resize_packed(const uint8_t *src, size_t n, uint w, uint h, uint8_t *scratch, size_t size,
                     uint8_t *out, size_t count, uint width, uint height) {
    if (!dimensions(w,h) || !dimensions(width,height) || size != w*h*4 || count != width*height*4)
        return Invalid;
    if (n == size) memcpy(scratch, src, size);
    else if (compression_decode_buffer(scratch, size, src, n, NULL, COMPRESSION_LZ4) != size)
        return Invalid;
    vImage_Buffer input = {scratch, h, w, w*4}, output = {out, height, width, width*4};
    if (w == width && h == height) memcpy(out, scratch, size);
    else if (vImageScale_ARGB8888(&input, &output, NULL, kvImageHighQualityResampling) != kvImageNoError)
        return ResourceFailed;
    return OK;
}

static CGContextRef bitmap(size_t w, size_t h, void *pixels, size_t stride) {
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef ctx = CGBitmapContextCreate(pixels,w,h,8,stride,space,
        kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    CGColorSpaceRelease(space);
    return ctx;
}

static size_t probeSourceBytes(NSString *path) {
    NSURL *url = [NSURL fileURLWithPath:path];
    CGImageSourceRef src = CGImageSourceCreateWithURL((__bridge CFURLRef)url, NULL);
    if (!src) return 0;
    CFDictionaryRef props = CGImageSourceCopyPropertiesAtIndex(src, 0, NULL);
    CFRelease(src);
    if (!props) return 0;
    NSNumber *pw = CFDictionaryGetValue(props, kCGImagePropertyPixelWidth);
    NSNumber *ph = CFDictionaryGetValue(props, kCGImagePropertyPixelHeight);
    size_t w = pw.unsignedLongValue, h = ph.unsignedLongValue;
    CFRelease(props);
    return dimensions(w, h) ? w * h * 4 : 0;
}

static int decodeImage(BMRenderer *r, NSString *path, Texture __strong *result) {
    NSURL *url = [NSURL fileURLWithPath:path];
    CGImageSourceRef src = CGImageSourceCreateWithURL((__bridge CFURLRef)url,NULL);
    if (!src) return Missing;
    CGImageRef img;
    if (r->decodeMaxPixels) {
        NSDictionary *options = @{
            (__bridge NSString *)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
            (__bridge NSString *)kCGImageSourceCreateThumbnailWithTransform: @YES,
            (__bridge NSString *)kCGImageSourceThumbnailMaxPixelSize: @(r->decodeMaxPixels)
        };
        img = CGImageSourceCreateThumbnailAtIndex(src, 0, (__bridge CFDictionaryRef)options);
    } else {
        img = CGImageSourceCreateImageAtIndex(src,0,NULL);
    }
    CFRelease(src);
    if (!img) return Missing;
    size_t w = CGImageGetWidth(img), h = CGImageGetHeight(img);
    if (!dimensions(w,h)) {
        CGImageRelease(img);
        return ResourceFailed;
    }
    // Draw into the texture's backing store, avoiding a second full-size RGBA copy.
    MTLPixelFormat format = MTLPixelFormatRGBA8Unorm;
    NSUInteger alignment = [r->device minimumLinearTextureAlignmentForPixelFormat:format];
    NSUInteger stride = (w*4 + alignment-1) / alignment * alignment;
    id<MTLBuffer> buffer = [r acquireBuffer:stride*h];
    CGContextRef ctx = buffer ? bitmap(w,h,buffer.contents,stride) : NULL;
    // The staging buffer may have held an opaque frame. Preserve transparent PNG texels.
    if (ctx) {
        CGContextSetBlendMode(ctx, kCGBlendModeCopy);
        CGContextDrawImage(ctx,CGRectMake(0,0,w,h),img);
    }
    CGImageRelease(img);
    if (!ctx) return ResourceFailed;
    CGContextRelease(ctx);
    MTLTextureDescriptor *d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:format
        width:w height:h mipmapped:NO];
    d.storageMode = MTLStorageModeShared;
    d.usage = MTLTextureUsageShaderRead;
    Texture t = [buffer newTextureWithDescriptor:d offset:0 bytesPerRow:stride];
    if (!t) return ResourceFailed;
    *result = t;
    return OK;
}

// Return false only when the caller should retry this path after consuming a slot.
int bm_prefetch(void *ptr, const void *bytes, size_t len) {
    @autoreleasepool {
        BMRenderer *r = (__bridge BMRenderer *)ptr;
        NSString *path = stringKey(bytes,len);
        if (!path || r->sources[path] || r->prefetched[path]) return 1;
        if (!r->sourceBytesEstimate && !r->decodeMaxPixels) {
            size_t probed = probeSourceBytes(path);
            if (probed) r->sourceBytesEstimate = probed;
        }
        if (r->prefetched.count >= [r prefetchLimit]) return 0;
        BMDecode *job = [BMDecode new];
        job->ready = dispatch_group_create();
        r->prefetched[path] = job;
        dispatch_group_async(job->ready, r->decodeQueue, ^{
            dispatch_semaphore_wait(r->workers, DISPATCH_TIME_FOREVER);
            @autoreleasepool {
                job->status = decodeImage(r,path,&job->image);
            }
            dispatch_semaphore_signal(r->workers);
        });
        return 1;
    }
}

int bm_load_info(void *ptr, const void *bytes, size_t len, uint *width, uint *height, uint *decoded) {
    @autoreleasepool {
        BMRenderer *r = (__bridge BMRenderer *)ptr;
        NSString *path = stringKey(bytes,len);
        if (!path) return Invalid;
        Texture cached = [r source:path];
        if (cached) {
            *width = (uint)cached.width;
            *height = (uint)cached.height;
            *decoded = 0;
            return OK;
        }
        BMDecode *job = [r takePrefetched:path];
        Texture t = nil;
        if (job) {
            if (job->status) return job->status;
            t = job->image;
        } else {
            int status = decodeImage(r,path,&t);
            if (status) return status;
        }
        [r store:t key:path];
        *width = (uint)t.width;
        *height = (uint)t.height;
        *decoded = 1;
        return OK;
    }
}

int bm_source_rgba(void *ptr, const void *bytes, size_t len, void *pixels, size_t count) {
    @autoreleasepool {
        BMRenderer *r = (__bridge BMRenderer *)ptr;
        NSString *key = stringKey(bytes,len);
        Texture t = key ? [r source:key] : nil;
        if (!t || count != t.width*t.height*4) return Invalid;
        [t getBytes:pixels bytesPerRow:t.width*4 fromRegion:MTLRegionMake2D(0,0,t.width,t.height) mipmapLevel:0];
        return OK;
    }
}

int bm_source_region_rgba(void *ptr, const void *bytes, size_t len,
                          uint x, uint y, uint w, uint h, void *pixels, size_t count) {
    @autoreleasepool {
        BMRenderer *r = (__bridge BMRenderer *)ptr;
        NSString *key = stringKey(bytes,len);
        Texture t = key ? [r source:key] : nil;
        if (!t || !w || !h || (size_t)x + w > t.width || (size_t)y + h > t.height) return Invalid;
        size_t need = (size_t)w * (size_t)h * 4;
        if (count != need) return Invalid;
        [t getBytes:pixels bytesPerRow:(size_t)w*4 fromRegion:MTLRegionMake2D(x,y,w,h) mipmapLevel:0];
        return OK;
    }
}

void bm_set_progress(void *ptr, const ProgressConfig *cfg, size_t cfgCount,
                     const ProgressSeg *segs, size_t segCount) {
    BMRenderer *r = (__bridge BMRenderer *)ptr;
    if (!r) return;
    if (!cfg || cfgCount != 1 || !cfg->hasProgress || segCount == 0 || segCount > 64) {
        r->extra.hasProgress = 0;
        r->extra.segCount = 0;
        return;
    }
    uint n = (uint)segCount;
    r->extra.hasProgress = 1;
    r->extra.segCount = n;
    r->extra.progY = cfg->progY;
    r->extra.progH = cfg->progH;
    r->extra.progRadius = cfg->progRadius;
    r->extra.progress = cfg->progress;
    r->extra.fillColor = cfg->fillColor;
    r->extra.trackColor = cfg->trackColor;
    memcpy(r->extra.segs, segs, n * sizeof(ProgressSeg));
}

void bm_set_pip(void *ptr, const PipConfig *cfg, size_t cfgCount) {
    BMRenderer *r = (__bridge BMRenderer *)ptr;
    if (!r) return;
    if (!cfg || cfgCount != 1) {
        r->extra.hasPip = 0;
        return;
    }
    r->extra.hasPip = 1;
    r->extra.pipSlot = cfg->slot;
    r->extra.pipShape = cfg->shape;
    r->extra.pipShadow = cfg->shadow;
    r->extra.pipSize = cfg->size;
    r->extra.pipPad = cfg->pad;
    r->extra.pipBorder = cfg->border;
    r->extra.pipBorderColor = cfg->borderColor;
}

uint64_t bm_create_present_texture(void *ptr, uint w, uint h) {
    @autoreleasepool {
        BMRenderer *r = (__bridge BMRenderer *)ptr;
        if (!r || !dimensions(w, h)) return 0;
        MTLTextureDescriptor *d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
            width:w height:h mipmapped:NO];
        d.storageMode = MTLStorageModePrivate;
        d.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
        id<MTLTexture> tex = [r->device newTextureWithDescriptor:d];
        if (!tex) return 0;
        return (uint64_t)(__bridge_retained void *)tex;
    }
}

void bm_release_present_texture(uint64_t texPtr) {
    if (!texPtr) return;
    @autoreleasepool {
        id<MTLTexture> __unused tex = (__bridge_transfer id<MTLTexture>)(void *)texPtr;
    }
}

static BOOL openPipReader(BMRenderer *r, NSString *path, double startMs) {
    if (r->pipReader) {
        [r->pipReader cancelReading];
        r->pipReader = nil;
        r->pipOutput = nil;
    }
    clearPipSamples(r);
    if (![r->pipVideoPath isEqualToString:path] || !r->pipAsset) {
        NSURL *url = [NSURL fileURLWithPath:path];
        r->pipAsset = [AVURLAsset URLAssetWithURL:url options:nil];
        r->pipVideoPath = [path copy];
    }
    __block AVAssetTrack *track = nil;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    [r->pipAsset loadTracksWithMediaType:AVMediaTypeVideo completionHandler:^(NSArray<AVAssetTrack *> *tracks, NSError *__unused loadErr) {
        track = [tracks firstObject];
        dispatch_semaphore_signal(sem);
    }];
    dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
    if (!track) return NO;
    NSError *err = nil;
    AVAssetReader *reader = [[AVAssetReader alloc] initWithAsset:r->pipAsset error:&err];
    if (!reader) {
        if (err) NSLog(@"blood_metal PiP reader create failed: %@", err);
        return NO;
    }
    if (startMs > 0.0) {
        reader.timeRange = CMTimeRangeMake(CMTimeMakeWithSeconds(startMs / 1000.0, 60000), kCMTimePositiveInfinity);
    }
    NSDictionary *settings = @{
        (__bridge NSString *)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
        (__bridge NSString *)kCVPixelBufferMetalCompatibilityKey: @YES,
        (__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{},
    };
    AVAssetReaderTrackOutput *output = [[AVAssetReaderTrackOutput alloc] initWithTrack:track outputSettings:settings];
    output.alwaysCopiesSampleData = NO;
    if (![reader canAddOutput:output]) return NO;
    [reader addOutput:output];
    if (![reader startReading]) {
        if (reader.error) NSLog(@"blood_metal PiP reader start failed: %@", reader.error);
        return NO;
    }
    r->pipReader = reader;
    r->pipOutput = output;
    r->pipLastMs = startMs;
    return YES;
}

static int readNextPipSample(BMRenderer *r, CMSampleBufferRef *outSample, double *outPtsMs) {
    *outSample = NULL;
    *outPtsMs = -1.0;
    if (!r->pipOutput || !r->pipReader) return Missing;
    CMSampleBufferRef sb = [r->pipOutput copyNextSampleBuffer];
    if (!sb) {
        if (r->pipReader.status == AVAssetReaderStatusFailed) {
            NSLog(@"blood_metal PiP reader failed: %@", r->pipReader.error);
            return ResourceFailed;
        }
        return OK;
    }
    double pts = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sb)) * 1000.0;
    if (!isfinite(pts)) pts = 0.0;
    *outSample = sb;
    *outPtsMs = pts;
    return OK;
}

int bm_load_pip_video_frame(void *ptr, uint slot, const void *bytes, size_t len, double timeMs) {
    @autoreleasepool {
        BMRenderer *r = (__bridge BMRenderer *)ptr;
        NSString *path = stringKey(bytes, len);
        if (!r || !path || !isfinite(timeMs) || timeMs < 0.0) return Invalid;
        BOOL pathChanged = !r->pipVideoPath || ![r->pipVideoPath isEqualToString:path];
        BOOL seekBack = !pathChanged && r->pipCurrentSample && r->pipCurrentPtsMs >= 0.0 &&
                        timeMs + 1.0 < r->pipCurrentPtsMs && timeMs < r->pipLastMs;
        if (pathChanged || seekBack || !r->pipReader) {
            if (!openPipReader(r, path, timeMs)) return Missing;
        }
        if (!r->pipCurrentSample) {
            CMSampleBufferRef first = NULL;
            double firstPts = -1.0;
            int st = readNextPipSample(r, &first, &firstPts);
            if (st != OK) return st;
            if (!first) return Missing;
            r->pipCurrentSample = first;
            r->pipCurrentPtsMs = firstPts;
            r->pipCurrentTex = NULL;
        }
        if (!r->pipNextSample && r->pipReader.status == AVAssetReaderStatusReading) {
            CMSampleBufferRef nxt = NULL;
            double nxtPts = -1.0;
            int st = readNextPipSample(r, &nxt, &nxtPts);
            if (st != OK) return st;
            r->pipNextSample = nxt;
            r->pipNextPtsMs = nxtPts;
        }
        while (r->pipNextSample && timeMs >= r->pipNextPtsMs) {
            if (r->pipCurrentTex) { CFRelease(r->pipCurrentTex); r->pipCurrentTex = NULL; }
            if (r->pipCurrentSample) { CFRelease(r->pipCurrentSample); }
            r->pipCurrentSample = r->pipNextSample;
            r->pipCurrentPtsMs = r->pipNextPtsMs;
            r->pipNextSample = NULL;
            r->pipNextPtsMs = -1.0;
            if (r->pipReader.status == AVAssetReaderStatusReading) {
                CMSampleBufferRef nxt = NULL;
                double nxtPts = -1.0;
                int st = readNextPipSample(r, &nxt, &nxtPts);
                if (st != OK) return st;
                r->pipNextSample = nxt;
                r->pipNextPtsMs = nxtPts;
            }
        }
        if (!r->pipNextSample && r->pipReader.status == AVAssetReaderStatusFailed) {
            NSLog(@"blood_metal PiP reader failed: %@", r->pipReader.error);
            return ResourceFailed;
        }
        if (!r->pipCurrentTex) {
            CVPixelBufferRef pb = CMSampleBufferGetImageBuffer(r->pipCurrentSample);
            if (!pb) return ResourceFailed;
            size_t pw = CVPixelBufferGetWidth(pb), ph = CVPixelBufferGetHeight(pb);
            CVMetalTextureRef cvTex = NULL;
            CVReturn st = CVMetalTextureCacheCreateTextureFromImage(
                NULL, r->cache, pb, NULL, MTLPixelFormatBGRA8Unorm, pw, ph, 0, &cvTex);
            if (st != kCVReturnSuccess || !cvTex) return ResourceFailed;
            r->pipCurrentTex = cvTex;
            r->sprites[@(slot)] = CVMetalTextureGetTexture(cvTex);
            r->pipTexSlot = slot;
            r->pipHasTexSlot = YES;
        } else if (!r->pipHasTexSlot || r->pipTexSlot != slot || !r->sprites[@(slot)]) {
            r->sprites[@(slot)] = CVMetalTextureGetTexture(r->pipCurrentTex);
            r->pipTexSlot = slot;
            r->pipHasTexSlot = YES;
        }
        r->pipLastMs = timeMs;
        return OK;
    }
}

int bm_read_target_rgba(void *ptr, void *pixels, size_t count) {
    @autoreleasepool {
        BMRenderer *r = (__bridge BMRenderer *)ptr;
        if (!r || !r->target) return Invalid;
        NSUInteger w = r->target.width, h = r->target.height;
        size_t need = (size_t)w * (size_t)h * 4;
        if (count != need) return Invalid;
        if (!r->readback || r->readback.length < need) {
            r->readback = [r->device newBufferWithLength:need options:MTLResourceStorageModeShared];
            if (!r->readback) return ResourceFailed;
        }
        id<MTLCommandBuffer> cmd = [r->queue commandBuffer];
        if (!cmd) return ResourceFailed;
        id<MTLBlitCommandEncoder> e = [cmd blitCommandEncoder];
        if (!e) return ResourceFailed;
        [e copyFromTexture:r->target sourceSlice:0 sourceLevel:0 sourceOrigin:MTLOriginMake(0,0,0)
            sourceSize:MTLSizeMake(w,h,1) toBuffer:r->readback destinationOffset:0
            destinationBytesPerRow:w*4 destinationBytesPerImage:need];
        [e endEncoding];
        [cmd commit];
        [cmd waitUntilCompleted];
        if (cmd.status != MTLCommandBufferStatusCompleted) return GPUFailed;
        memcpy(pixels, r->readback.contents, need);
        return OK;
    }
}

int bm_write_jpeg(const void *rgba, size_t count, uint w, uint h, float quality,
                  const void *pathBytes, size_t pathLen) {
    @autoreleasepool {
        NSString *path = stringKey(pathBytes, pathLen);
        if (!rgba || !path || !dimensions(w, h) || count != (size_t)w * (size_t)h * 4) return Invalid;
        CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        CGDataProviderRef prov = CGDataProviderCreateWithData(NULL, rgba, count, NULL);
        CGImageRef img = CGImageCreate(w, h, 8, 32, (size_t)w * 4, cs,
            kCGImageAlphaNoneSkipLast | kCGBitmapByteOrder32Big, prov, NULL, false, kCGRenderingIntentDefault);
        CGDataProviderRelease(prov);
        CGColorSpaceRelease(cs);
        if (!img) return ResourceFailed;
        NSURL *url = [NSURL fileURLWithPath:path];
        CGImageDestinationRef dst = CGImageDestinationCreateWithURL((__bridge CFURLRef)url,
            CFSTR("public.jpeg"), 1, NULL);
        if (!dst) { CGImageRelease(img); return ResourceFailed; }
        NSDictionary *props = @{ (__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @(fmaxf(0.1f, fminf(1.0f, quality))) };
        CGImageDestinationAddImage(dst, img, (__bridge CFDictionaryRef)props);
        BOOL ok = CGImageDestinationFinalize(dst);
        CFRelease(dst);
        CGImageRelease(img);
        return ok ? OK : ResourceFailed;
    }
}

int bm_load(void *ptr, const void *bytes, size_t len) {
    uint width, height, decoded;
    return bm_load_info(ptr, bytes, len, &width, &height, &decoded);
}

static void components(uint color, CGFloat *out) {
    for (int i=0; i<4; ++i) out[i] = ((color >> (24-8*i)) & 255) / 255.0;
}

int bm_backdrop(void *ptr, const Backdrop *b, size_t count) {
    @autoreleasepool {
        if (count != 1) return Invalid;
        BMRenderer *r = (__bridge BMRenderer *)ptr;
        size_t w = r->target.width, h = r->target.height;
        CGContextRef ctx = bitmap(w,h,NULL,w*4);
        if (!ctx) return ResourceFailed;
        CGContextTranslateCTM(ctx,0,h);
        CGContextScaleCTM(ctx,1,-1);
        CGFloat colors[8];
        components(b->color,colors);
        if (b->endColor && (b->x0 != b->x1 || b->y0 != b->y1)) {
            components(b->endColor,colors+4);
            CGGradientRef grad = CGGradientCreateWithColorComponents(CGBitmapContextGetColorSpace(ctx),colors,NULL,2);
            CGContextDrawLinearGradient(ctx,grad,CGPointMake(b->x0,b->y0),CGPointMake(b->x1,b->y1),
                kCGGradientDrawsBeforeStartLocation | kCGGradientDrawsAfterEndLocation);
            CGGradientRelease(grad);
        } else {
            CGContextSetRGBFillColor(ctx,colors[0],colors[1],colors[2],colors[3]);
            CGContextFillRect(ctx,CGRectMake(0,0,w,h));
        }
        BMRect box = b->window;
        if ((b->shadow & 255) && box.w > 0 && box.h > 0) {
            components(b->shadow,colors);
            CGColorRef shadow = CGColorCreate(CGBitmapContextGetColorSpace(ctx),colors);
            CGFloat rad = fmax(0,fmin(b->radius,fmin(box.w,box.h)*0.5));
            CGPathRef path = CGPathCreateWithRoundedRect(CGRectMake(box.x,box.y,box.w,box.h),rad,rad,NULL);
            // Shadow offsets use device space even under the top-left CTM. Cast from offscreen
            // so the opaque caster cannot darken the window's antialiased edge.
            CGFloat dx = w + fabs(box.x) + box.w + 1;
            CGContextTranslateCTM(ctx,-dx,0);
            CGContextSetShadowWithColor(ctx,CGSizeMake(dx,-b->offset),fmax(0,b->blur),shadow);
            CGContextSetRGBFillColor(ctx,0,0,0,1);
            CGContextAddPath(ctx,path);
            CGContextFillPath(ctx);
            CGPathRelease(path);
            CGColorRelease(shadow);
        }
        Texture t = upload(r,CGBitmapContextGetData(ctx),w,h);
        CGContextRelease(ctx);
        if (!t) return ResourceFailed;
        r->background = t;
        return OK;
    }
}

static void dispatch(id<MTLComputeCommandEncoder> e, size_t w, size_t h) {
    [e dispatchThreads:MTLSizeMake(w,h,1) threadsPerThreadgroup:MTLSizeMake(16,16,1)];
}

static Texture scratch(BMRenderer *r, Texture old, uint w, uint h) {
    if (old.width == w && old.height == h) return old;
    return texture(r,w,h,MTLTextureUsageShaderRead | MTLTextureUsageShaderWrite);
}

// Match redact-pixels.ts in source space. Never drop a bad patch and continue with exposed pixels.
static int redact(BMRenderer *r, id<MTLCommandBuffer> cmd, Texture src, Redaction red, uint index) {
    BMRect b = red.rect;
    if (!isfinite(b.x) || !isfinite(b.y) || !isfinite(b.w) || !isfinite(b.h) ||
        !isfinite(red.amount) || red.style > 2 || b.w <= 0 || b.h <= 0) return Invalid;
    float left = fmaxf(0,b.x), top = fmaxf(0,b.y);
    float right = fminf(src.width,b.x+b.w), bottom = fminf(src.height,b.y+b.h);
    if (right <= left || bottom <= top) return Invalid;
    float size = fmaxf(1,fmaxf(red.amount,(bottom-top)/3));
    BOOL smooth = red.style == 0;
    float margin = smooth ? ceilf(size*2) : 0;
    float x = fmaxf(0,floorf(left-margin)), y = fmaxf(0,floorf(top-margin));
    BMRect region = {x,y,fminf(src.width,ceilf(right+margin))-x,fminf(src.height,ceilf(bottom+margin))-y};
    float k = smooth ? fmaxf(1,size/4) : size;
    uint w = red.style == 2 ? 1 : fmaxf(1,roundf(region.w/k));
    uint h = red.style == 2 ? 1 : fmaxf(1,roundf(region.h/k));
    Uniforms *u = &r->uniforms;
    u->patch[index] = (Patch){b,region,smooth};
    Texture t = r->patch[index] = scratch(r,r->patch[index],w,h);
    if (!t) return ResourceFailed;
    id<MTLComputeCommandEncoder> e = [cmd computeCommandEncoder];
    if (!e) return ResourceFailed;
    [e setComputePipelineState:r->reduce];
    [e setTexture:src atIndex:0];
    [e setTexture:t atIndex:1];
    [e setBytes:&region length:sizeof(region) atIndex:0];
    [e dispatchThreadgroups:MTLSizeMake(w,h,1)
        threadsPerThreadgroup:MTLSizeMake(r->reduce.threadExecutionWidth,1,1)];
    if (smooth) {
        Texture other = r->temp[index] = scratch(r,r->temp[index],w,h);
        if (!other) {
            [e endEncoding];
            return ResourceFailed;
        }
        int radius = fmaxf(1,roundf(size/k/1.7f));
        [e setComputePipelineState:r->blur];
        for (int pass=0; pass<6; ++pass) {
            int axis[2] = {0,0};
            axis[pass%2] = radius;
            [e setTexture:(pass%2 ? other : t) atIndex:0];
            [e setTexture:(pass%2 ? t : other) atIndex:1];
            [e setBytes:axis length:sizeof(axis) atIndex:0];
            dispatch(e,w,h);
        }
    }
    [e endEncoding];
    return OK;
}

static int transition(BMRenderer *r, id<MTLCommandBuffer> cmd, Texture dest) {
    Texture outgoing = r->sprites[@(r->uniforms.fadeSlot)];
    if (!outgoing) return Missing;
    MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
    pass.colorAttachments[0].texture = dest;
    pass.colorAttachments[0].loadAction = MTLLoadActionDontCare;
    pass.colorAttachments[0].storeAction = MTLStoreActionStore;
    id<MTLRenderCommandEncoder> e = [cmd renderCommandEncoderWithDescriptor:pass];
    if (!e) return ResourceFailed;
    [e setRenderPipelineState:r->travelPipeline[dest.pixelFormat == MTLPixelFormatBGRA8Unorm]];
    [e setFragmentBytes:&r->uniforms length:sizeof(r->uniforms) atIndex:0];
    [e setFragmentTexture:outgoing atIndex:0];
    [e setFragmentTexture:r->incoming atIndex:1];
    [e drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:3];
    [e endEncoding];
    return OK;
}

// Skia approximates the Gaussian by convolving three boxes. Collapse them into
// one normalized kernel per axis, with a centred third box for even widths.
static int defocus(BMRenderer *r, id<MTLCommandBuffer> cmd, Texture source) {
    Scene s = r->uniforms.scene;
    ExtraUniforms *ex = &r->extra;
    ex->taps = 0;
    if (!s.lift.slot || !source || s.lift.backdropBlur <= 0) return OK;
    float sigma = fminf(64.f, s.lift.backdropBlur * source.width / s.content.w);
    uint width = lroundf(sigma * 1.8799712f);
    if (width < 2) return OK;
    uint last = width + (width % 2 == 0);
    ex->taps = 2 * width + last - 2;
    int sum = 0;
    for (int i = 0; i < ex->taps; ++i) {
        sum += MAX(0, (int)width - abs(i - (int)width + 1));
        sum -= MAX(0, (int)width - abs(i - (int)last - (int)width + 1));
        ex->weight[i] = (float)sum / (width * width * last);
    }
    r->defocused = scratch(r,r->defocused,source.width,source.height);
    if (!r->defocused) return ResourceFailed;
    id<MTLComputeCommandEncoder> e = [cmd computeCommandEncoder];
    if (!e) return ResourceFailed;
    [e setComputePipelineState:r->horizontal];
    [e setTexture:source atIndex:0];
    [e setTexture:r->defocused atIndex:1];
    [e setBytes:&r->uniforms length:sizeof(r->uniforms) atIndex:0];
    [e setBytes:ex length:sizeof(*ex) atIndex:1];
    dispatch(e,source.width,source.height);
    [e endEncoding];
    return OK;
}

static int composite(BMRenderer *r, id<MTLCommandBuffer> cmd, Texture src, Texture dest, bool tilted) {
    Uniforms *u = &r->uniforms;
    Texture fade = u->fadeAlpha < 1 ? r->sprites[@(u->fadeSlot)] : r->background;
    Texture card = u->scene.lift.slot ? r->sprites[@(u->scene.lift.slot)] : r->background;
    if (!fade || !card) return Missing;
    int status = defocus(r,cmd,src);
    if (status) return status;
    MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
    pass.colorAttachments[0].texture = dest;
    pass.colorAttachments[0].loadAction = MTLLoadActionDontCare;
    pass.colorAttachments[0].storeAction = MTLStoreActionStore;
    id<MTLRenderCommandEncoder> e = [cmd renderCommandEncoderWithDescriptor:pass];
    if (!e) return ResourceFailed;
    [e setRenderPipelineState:dest.pixelFormat == MTLPixelFormatBGRA8Unorm ? r->bgraPipeline[tilted] : r->rgbaPipeline[tilted]];
    // The queue orders GPU accesses to target and patch textures. CPU uniforms
    // must instead be copied into each command before the next frame changes them.
    _Static_assert(sizeof(Uniforms) < 4096, "Metal inline uniform limit");
    _Static_assert(sizeof(ExtraUniforms) < 4096, "Metal inline extra uniform limit");
    [e setFragmentBytes:u length:sizeof(*u) atIndex:0];
    [e setFragmentBytes:&r->extra length:sizeof(r->extra) atIndex:1];
    [e setFragmentTexture:r->background atIndex:0];
    [e setFragmentTexture:src ?: r->background atIndex:1];
    [e setFragmentTexture:fade atIndex:2];
    [e setFragmentTexture:card atIndex:35];
    [e setFragmentTexture:r->extra.taps ? r->defocused : r->background atIndex:36];
    // Bind valid fallbacks for unused array elements under Metal API validation.
    for (uint i=0; i<16; ++i) {
        Texture sprite = i < u->quads ? r->sprites[@(u->sprite[i].slot)] : r->background;
        if (!sprite) {
            [e endEncoding];
            return Missing;
        }
        [e setFragmentTexture:i < u->patches ? r->patch[i] : r->background atIndex:3+i];
        [e setFragmentTexture:sprite atIndex:19+i];
    }
    [e drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:3];
    [e endEncoding];
    return OK;
}

static BOOL wrapPlanes(BMRenderer *r, CVPixelBufferRef pb, CVMetalTextureRef planes[2]) {
    if (!pb || CVPixelBufferGetPixelFormatType(pb) != kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange ||
        CVPixelBufferGetWidth(pb) != r->target.width || CVPixelBufferGetHeight(pb) != r->target.height ||
        CVPixelBufferGetPlaneCount(pb) != 2 || !CVPixelBufferGetIOSurface(pb)) return NO;
    NSDictionary *attrs = @{(__bridge NSString *)kCVMetalTextureUsage: @(MTLTextureUsageShaderWrite)};
    for (uint i=0; i<2; ++i) {
        CVReturn status = CVMetalTextureCacheCreateTextureFromImage(NULL,r->cache,pb,
            (__bridge CFDictionaryRef)attrs,i ? MTLPixelFormatRG8Unorm : MTLPixelFormatR8Unorm,
            r->target.width >> i,r->target.height >> i,i,&planes[i]);
        if (status != kCVReturnSuccess || !CVMetalTextureGetTexture(planes[i])) return NO;
    }
    return YES;
}

static int waitForGPU(BMRenderer *r, id<MTLCommandBuffer> cmd) {
    [cmd waitUntilCompleted];
    if (cmd.status != MTLCommandBufferStatusCompleted) {
        NSLog(@"blood_metal render: %@", cmd.error);
        return GPUFailed;
    }
    r->lastGPUTime = llround((cmd.GPUEndTime - cmd.GPUStartTime)*1e9);
    return OK;
}

int bm_wait_submission(void *ptr) {
    @autoreleasepool {
        BMRenderer *r = (__bridge BMRenderer *)ptr;
        if (!r->submissions.count) return Invalid;
        NSMutableArray<id<MTLBuffer>> *retired = r->retiredPerSubmission.firstObject;
        [r->retiredPerSubmission removeObjectAtIndex:0];
        int status;
        @autoreleasepool {
            id<MTLCommandBuffer> cmd = r->submissions.firstObject;
            [r->submissions removeObjectAtIndex:0];
            status = waitForGPU(r,cmd);
        }
        for (id<MTLBuffer> buf in retired) [r recycleBuffer:buf];
        return status;
    }
}

static int finish(BMRenderer *r, id<MTLCommandBuffer> cmd, uint mode, CVMetalTextureRef planes[2],
                  void *out, size_t length, BOOL async,
                  CVMetalTextureRef *retainedPipTex, CMSampleBufferRef *retainedPipSample) {
    NSUInteger w = r->target.width, h = r->target.height;
    if ((mode == RGBA || mode == I420) && (!r->readback || r->readback.length < length)) {
        r->readback = [r->device newBufferWithLength:length options:MTLResourceStorageModeShared];
        if (!r->readback) return ResourceFailed;
    }
    if (mode == RGBA) {
        id<MTLBlitCommandEncoder> e = [cmd blitCommandEncoder];
        if (!e) return ResourceFailed;
        [e copyFromTexture:r->target sourceSlice:0 sourceLevel:0 sourceOrigin:MTLOriginMake(0,0,0)
            sourceSize:MTLSizeMake(w,h,1) toBuffer:r->readback destinationOffset:0
            destinationBytesPerRow:w*4 destinationBytesPerImage:w*h*4];
        [e endEncoding];
    } else if (mode == I420 || mode == NV12) {
        id<MTLComputeCommandEncoder> e = [cmd computeCommandEncoder];
        if (!e) return ResourceFailed;
        [e setTexture:r->target atIndex:0];
        if (mode == NV12) {
            [e setComputePipelineState:r->nv12];
            [e setTexture:CVMetalTextureGetTexture(planes[0]) atIndex:1];
            [e setTexture:CVMetalTextureGetTexture(planes[1]) atIndex:2];
        } else {
            [e setComputePipelineState:r->i420];
            [e setBuffer:r->readback offset:0 atIndex:0];
        }
        dispatch(e,w/2,h/2);
        [e endEncoding];
    }
    CFTypeRef y = NULL, uv = NULL;
    CFTypeRef pipTex = NULL, pipSample = NULL;
    if (async) {
        // CoreVideo requires the wrappers to stay alive until GPU completion.
        y = CFRetain(planes[0]);
        uv = CFRetain(planes[1]);
    }
    if (retainedPipTex && *retainedPipTex) {
        pipTex = *retainedPipTex;
        *retainedPipTex = NULL;
    }
    if (retainedPipSample && *retainedPipSample) {
        pipSample = *retainedPipSample;
        *retainedPipSample = NULL;
    }
    if (y || uv || pipTex || pipSample) {
        [cmd addCompletedHandler:^(id<MTLCommandBuffer> __unused completed) {
            if (y) CFRelease(y);
            if (uv) CFRelease(uv);
            if (pipTex) CFRelease(pipTex);
            if (pipSample) CFRelease(pipSample);
        }];
    }
    [cmd commit];
    if (async) {
        [r->submissions addObject:cmd];
        [r->retiredPerSubmission addObject:[NSMutableArray array]];
        return OK;
    }
    int status = waitForGPU(r,cmd);
    if (status) return status;
    if (length) memcpy(out,r->readback.contents,length);
    return OK;
}

int bm_render(void *ptr, const void *bytes, size_t len, const Scene *scene, size_t sceneCount,
              const Camera *cameras, size_t samples, const Redaction *reds, size_t patches,
              const Ripple *rings, size_t ringCount, const Cursor *trail, size_t ghosts,
              const Sprite *sprites, size_t quads, uint fadeSlot, float fadeAlpha,
              uint mode, void *external, void *out, size_t capacity) {
    @autoreleasepool {
        BMRenderer *r = (__bridge BMRenderer *)ptr;
        BOOL async = mode == AsyncNV12;
        if (async) {
            if (r->submissions.count >= SubmissionLimit) return Invalid;
            mode = NV12;
        }
        Texture dest = r->target;
        uint w = (uint)dest.width, h = (uint)dest.height;
        size_t length = mode == RGBA ? w*h*4 : mode == I420 ? w*h*3/2 : 0;
        if (sceneCount != 1 || samples > 16 || patches > 16 || ringCount > 32 || ghosts > 32 ||
            quads > 16 || mode > SpriteSlot || capacity < length || (patches && !len) ||
            ((mode == I420 || mode == NV12) && ((w|h)&1))) return Invalid;
        if (mode == External) {
            dest = (__bridge Texture)external;
            if (!dest || dest.width != w || dest.height != h || dest.device != r->device ||
                dest.textureType != MTLTextureType2D || dest.sampleCount != 1 ||
                (dest.usage && !(dest.usage & MTLTextureUsageRenderTarget)) ||
                (dest.pixelFormat != MTLPixelFormatRGBA8Unorm && dest.pixelFormat != MTLPixelFormatBGRA8Unorm))
                return Invalid;
        } else if (mode == SpriteSlot) {
            uint slot = (uint)(uintptr_t)external;
            Texture slotTex = r->sprites[@(slot)];
            if (!slotTex || slotTex.width != w || slotTex.height != h ||
                !(slotTex.usage & MTLTextureUsageRenderTarget) ||
                slotTex.pixelFormat != MTLPixelFormatRGBA8Unorm) {
                slotTex = texture(r, w, h, MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead);
                if (!slotTex) return ResourceFailed;
                r->sprites[@(slot)] = slotTex;
            }
            dest = slotTex;
        }
        Texture src = nil;
        if (len) {
            NSString *key = stringKey(bytes,len);
            if (!key || !(src = [r source:key])) return Missing;
        }
        Uniforms *u = &r->uniforms;
        u->width = w;
        u->height = h;
        u->hasSource = src != nil;
        u->scene = *scene;
        u->fadeSlot = fadeSlot;
        u->fadeAlpha = fadeAlpha;
        u->samples = samples ?: 1;
        u->patches = patches;
        u->rings = ringCount;
        u->ghosts = ghosts;
        u->quads = quads;
        u->cameras[0] = (Camera){.px=w*0.5f, .py=h*0.5f, .scale=1};
        bool tilted = false;
        for (uint i=0; i<samples; ++i) {
            Camera c = cameras[i];
            if (!(c.scale > 0) || !isfinite(c.scale) || !isfinite(c.px) || !isfinite(c.py)) return Invalid;
            if (!isfinite(c.rx) || !isfinite(c.ry) || !isfinite(c.invPersp)) return Invalid;
            tilted |= c.invPersp > 0 && (c.rx != 0 || c.ry != 0);
            u->cameras[i] = c;
        }
        if (ringCount) memcpy(u->ripple,rings,ringCount*sizeof(Ripple));
        if (ghosts) memcpy(u->trail,trail,ghosts*sizeof(Cursor));
        // Contiguous stages in the shared sprite list: bar, menus, device, callouts, output.
        uint next = 0;
        for (uint stage = 0; stage < 4; ++stage) {
            while (next < quads && sprites[next].stage == stage) ++next;
            u->ends[stage] = next;
        }
        for (; next < quads; ++next) if (sprites[next].stage != 4) return Invalid;
        if (quads) memcpy(u->sprite,sprites,quads*sizeof(Sprite));

        id<MTLCommandBuffer> cmd = [r->queue commandBuffer];
        if (!cmd) return ResourceFailed;
        // Retain bound PiP CoreVideo resources until this command buffer completes on the GPU.
        CVMetalTextureRef retainedPipTex = NULL;
        CMSampleBufferRef retainedPipSample = NULL;
        if (r->extra.hasPip && r->pipHasTexSlot && r->extra.pipSlot == r->pipTexSlot &&
            r->pipCurrentTex && r->pipCurrentSample) {
            for (uint i = 0; i < quads; ++i) {
                if (sprites[i].slot == r->extra.pipSlot) {
                    retainedPipTex = (CVMetalTextureRef)CFRetain(r->pipCurrentTex);
                    retainedPipSample = (CMSampleBufferRef)CFRetain(r->pipCurrentSample);
                    break;
                }
            }
        }
        for (uint i=0; i<patches; ++i) {
            int status = redact(r,cmd,src,reds[i],i);
            if (status) {
                if (retainedPipTex) CFRelease(retainedPipTex);
                if (retainedPipSample) CFRelease(retainedPipSample);
                return status;
            }
        }
        if (scene->transition && !r->incoming)
            r->incoming = texture(r, w, h, MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead);
        Texture canvas = scene->transition ? r->incoming : dest;
        int status = canvas ? composite(r,cmd,src,canvas,tilted && !scene->fixedPage) : ResourceFailed;
        if (!status && scene->transition) status = transition(r,cmd,dest);
        r->extra.hasProgress = 0;
        r->extra.segCount = 0;
        r->extra.hasPip = 0;
        if (status) {
            if (retainedPipTex) CFRelease(retainedPipTex);
            if (retainedPipSample) CFRelease(retainedPipSample);
            return status;
        }
        CVMetalTextureRef planes[2] = {NULL,NULL};
        if (mode == NV12 && !wrapPlanes(r,external,planes)) status = Invalid;
        else status = finish(r,cmd,mode,planes,out,length,async,&retainedPipTex,&retainedPipSample);
        for (uint i=0; i<2; ++i) if (planes[i]) CFRelease(planes[i]);
        if (retainedPipTex) CFRelease(retainedPipTex);
        if (retainedPipSample) CFRelease(retainedPipSample);
        return status;
    }
}

uint64_t bm_last_gpu_ns(void *ptr) {
    return ((__bridge BMRenderer *)ptr)->lastGPUTime;
}
