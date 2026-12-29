#ifndef BN_FRAMES_UTIL_H
#define BN_FRAMES_UTIL_H

#include <math.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    double t;
    char file[64];
    double arrived;
    double encode_ms;
} BnFrameRec;

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} BnStrBuf;

static inline void bn_sb_init(BnStrBuf *sb) {
    sb->data = NULL;
    sb->len = 0;
    sb->cap = 0;
}

static inline void bn_sb_free(BnStrBuf *sb) {
    free(sb->data);
    sb->data = NULL;
    sb->len = 0;
    sb->cap = 0;
}

static inline bool bn_sb_reserve(BnStrBuf *sb, size_t extra) {
    if (sb->len + extra + 1 <= sb->cap) return true;
    size_t next = sb->cap ? sb->cap * 2 : 256;
    while (next < sb->len + extra + 1) next *= 2;
    char *p = (char *)realloc(sb->data, next);
    if (!p) return false;
    sb->data = p;
    sb->cap = next;
    return true;
}

static inline bool bn_sb_append_n(BnStrBuf *sb, const char *s, size_t n) {
    if (!bn_sb_reserve(sb, n)) return false;
    if (n > 0) memcpy(sb->data + sb->len, s, n);
    sb->len += n;
    sb->data[sb->len] = '\0';
    return true;
}

static inline bool bn_sb_append(BnStrBuf *sb, const char *s) {
    return bn_sb_append_n(sb, s, strlen(s));
}

static inline bool bn_sb_append_char(BnStrBuf *sb, char c) {
    return bn_sb_append_n(sb, &c, 1);
}

static inline bool bn_sb_append_f64(BnStrBuf *sb, double v) {
    if (!isfinite(v)) return bn_sb_append(sb, "null");
    char tmp[64];
    int n = snprintf(tmp, sizeof(tmp), "%.6g", v);
    if (n < 0) return false;
    return bn_sb_append_n(sb, tmp, (size_t)n);
}

static inline bool bn_sb_append_f64_precise(BnStrBuf *sb, double v) {
    if (!isfinite(v)) return bn_sb_append(sb, "null");
    char tmp[64];
    int n = snprintf(tmp, sizeof(tmp), "%.17g", v);
    if (n < 0) return false;
    return bn_sb_append_n(sb, tmp, (size_t)n);
}

static inline bool bn_sb_append_i64(BnStrBuf *sb, int64_t v) {
    char tmp[32];
    int n = snprintf(tmp, sizeof(tmp), "%lld", (long long)v);
    if (n < 0) return false;
    return bn_sb_append_n(sb, tmp, (size_t)n);
}

static inline bool bn_sb_append_u64(BnStrBuf *sb, uint64_t v) {
    char tmp[32];
    int n = snprintf(tmp, sizeof(tmp), "%llu", (unsigned long long)v);
    if (n < 0) return false;
    return bn_sb_append_n(sb, tmp, (size_t)n);
}

static inline bool bn_sb_append_json_str_n(BnStrBuf *sb, const char *s, size_t n) {
    if (!bn_sb_append_char(sb, '"')) return false;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        switch (c) {
            case '"':  if (!bn_sb_append(sb, "\\\"")) return false; break;
            case '\\': if (!bn_sb_append(sb, "\\\\")) return false; break;
            case '\b': if (!bn_sb_append(sb, "\\b")) return false; break;
            case '\f': if (!bn_sb_append(sb, "\\f")) return false; break;
            case '\n': if (!bn_sb_append(sb, "\\n")) return false; break;
            case '\r': if (!bn_sb_append(sb, "\\r")) return false; break;
            case '\t': if (!bn_sb_append(sb, "\\t")) return false; break;
            default:
                if (c < 0x20) {
                    char esc[8];
                    snprintf(esc, sizeof(esc), "\\u%04x", (unsigned int)c);
                    if (!bn_sb_append(sb, esc)) return false;
                } else {
                    if (!bn_sb_append_char(sb, (char)c)) return false;
                }
                break;
        }
    }
    return bn_sb_append_char(sb, '"');
}

static inline bool bn_sb_append_json_str(BnStrBuf *sb, const char *s) {
    return bn_sb_append_json_str_n(sb, s ? s : "", s ? strlen(s) : 0);
}

/* Format screenplay's canonical frame filename: f%06llu-t%lld.jpg */
static inline void bn_format_frame_file(char out[64], uint64_t index, double t, double origin) {
    long long rel_ms = (long long)llround(t - origin);
    snprintf(out, 64, "f%06llu-t%lld.jpg", (unsigned long long)index, rel_ms);
}

static inline int bn_cmp_f64(const void *a, const void *b) {
    double da = *(const double *)a;
    double db = *(const double *)b;
    if (da < db) return -1;
    if (da > db) return 1;
    return 0;
}

static inline int bn_cmp_frame_t(const void *a, const void *b) {
    const BnFrameRec *fa = (const BnFrameRec *)a;
    const BnFrameRec *fb = (const BnFrameRec *)b;
    if (fa->t < fb->t) return -1;
    if (fa->t > fb->t) return 1;
    return 0;
}

static inline double bn_percentile(double *vals, size_t n, double q) {
    if (n == 0) return NAN;
    qsort(vals, n, sizeof(double), bn_cmp_f64);
    size_t idx = (size_t)llround((double)(n - 1) * q);
    if (idx >= n) idx = n - 1;
    return vals[idx];
}

static inline bool bn_append_spread(BnStrBuf *sb, double *vals, size_t n) {
    double p50 = bn_percentile(vals, n, 0.5);
    double p95 = bn_percentile(vals, n, 0.95);
    double mx = bn_percentile(vals, n, 1.0);
    if (!bn_sb_append(sb, "{\"p50\":")) return false;
    if (!bn_sb_append_f64_precise(sb, p50)) return false;
    if (!bn_sb_append(sb, ",\"p95\":")) return false;
    if (!bn_sb_append_f64_precise(sb, p95)) return false;
    if (!bn_sb_append(sb, ",\"max\":")) return false;
    if (!bn_sb_append_f64_precise(sb, mx)) return false;
    return bn_sb_append_char(sb, '}');
}

/* Build the exact `captureStop` result JSON matching blood-render/blood_native/PROTOCOL.md. */
static inline bool bn_build_capture_stop_json(
    BnStrBuf *sb,
    BnFrameRec *frames,
    size_t count,
    double origin,
    double started,
    double stopped,
    uint64_t idle,
    uint64_t dropped,
    size_t width,
    size_t height
) {
    if (count > 1) qsort(frames, count, sizeof(BnFrameRec), bn_cmp_frame_t);
    double span = (count > 1) ? (frames[count - 1].t - frames[0].t) : 0.0;
    double fps = (span > 0.0) ? ((double)(count - 1) / span * 1000.0) : 0.0;

    if (!bn_sb_append(sb, "{\"frames\":[")) return false;
    for (size_t i = 0; i < count; i++) {
        if (i > 0 && !bn_sb_append_char(sb, ',')) return false;
        if (!bn_sb_append(sb, "{\"t\":")) return false;
        if (!bn_sb_append_f64_precise(sb, frames[i].t)) return false;
        if (!bn_sb_append(sb, ",\"file\":")) return false;
        if (!bn_sb_append_json_str(sb, frames[i].file)) return false;
        if (!bn_sb_append(sb, ",\"arrived\":")) return false;
        if (!bn_sb_append_f64_precise(sb, frames[i].arrived)) return false;
        if (!bn_sb_append_char(sb, '}')) return false;
    }
    if (!bn_sb_append(sb, "],\"frameSize\":{\"width\":")) return false;
    if (!bn_sb_append_u64(sb, (uint64_t)width)) return false;
    if (!bn_sb_append(sb, ",\"height\":")) return false;
    if (!bn_sb_append_u64(sb, (uint64_t)height)) return false;
    if (!bn_sb_append(sb, "},\"dropped\":")) return false;
    if (!bn_sb_append_u64(sb, dropped)) return false;
    if (!bn_sb_append(sb, ",\"stats\":{\"origin\":")) return false;
    if (!bn_sb_append_f64_precise(sb, origin)) return false;
    if (!bn_sb_append(sb, ",\"seconds\":")) return false;
    if (!bn_sb_append_f64_precise(sb, (stopped - started) / 1000.0)) return false;
    if (!bn_sb_append(sb, ",\"complete\":")) return false;
    if (!bn_sb_append_u64(sb, (uint64_t)count)) return false;
    if (!bn_sb_append(sb, ",\"idle\":")) return false;
    if (!bn_sb_append_u64(sb, idle)) return false;
    if (!bn_sb_append(sb, ",\"fps\":")) return false;
    if (!bn_sb_append_f64_precise(sb, fps)) return false;

    double *gaps = (count > 1) ? (double *)malloc((count - 1) * sizeof(double)) : NULL;
    double *pts = (count > 0) ? (double *)malloc(count * sizeof(double)) : NULL;
    double *enc = (count > 0) ? (double *)malloc(count * sizeof(double)) : NULL;
    if ((count > 1 && !gaps) || (count > 0 && (!pts || !enc))) {
        free(gaps);
        free(pts);
        free(enc);
        return false;
    }
    for (size_t i = 0; i + 1 < count; i++) gaps[i] = frames[i + 1].t - frames[i].t;
    for (size_t i = 0; i < count; i++) {
        pts[i] = frames[i].arrived - frames[i].t;
        enc[i] = frames[i].encode_ms;
    }
    bool ok = bn_sb_append(sb, ",\"gapMs\":") &&
              bn_append_spread(sb, gaps, count > 1 ? count - 1 : 0) &&
              bn_sb_append(sb, ",\"ptsToArrivalMs\":") &&
              bn_append_spread(sb, pts, count) &&
              bn_sb_append(sb, ",\"encodeMs\":") &&
              bn_append_spread(sb, enc, count) &&
              bn_sb_append(sb, "}}");
    free(gaps);
    free(pts);
    free(enc);
    return ok;
}

#endif /* BN_FRAMES_UTIL_H */
