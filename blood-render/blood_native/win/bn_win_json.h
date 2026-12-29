#ifndef BN_WIN_JSON_H
#define BN_WIN_JSON_H

#include "bn_frames_util.h"

#include <errno.h>
#include <limits.h>
#include <math.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define BN_JSON_MAX_DEPTH 64

typedef enum {
    BN_JSON_NULL = 0,
    BN_JSON_BOOL = 1,
    BN_JSON_NUM = 2,
    BN_JSON_STR = 3,
    BN_JSON_ARR = 4,
    BN_JSON_OBJ = 5
} BnJsonType;

typedef struct BnJsonVal BnJsonVal;

typedef struct {
    char *key;
    size_t key_len;
    BnJsonVal *val;
} BnJsonPair;

struct BnJsonVal {
    BnJsonType type;
    const char *raw_start;
    size_t raw_len;
    union {
        bool b;
        struct {
            double f64;
            int64_t i64;
            bool is_int;
        } num;
        struct {
            char *ptr;
            size_t len;
        } str;
        struct {
            BnJsonVal *items;
            size_t len;
        } arr;
        struct {
            BnJsonPair *pairs;
            size_t len;
        } obj;
    } u;
};

typedef struct {
    const char *src;
    size_t len;
    size_t pos;
    const char *err;
} BnJsonParser;

static inline void bn_json_free(BnJsonVal *v) {
    if (!v) return;
    switch (v->type) {
        case BN_JSON_STR:
            free(v->u.str.ptr);
            v->u.str.ptr = NULL;
            v->u.str.len = 0;
            break;
        case BN_JSON_ARR:
            for (size_t i = 0; i < v->u.arr.len; i++) {
                bn_json_free(&v->u.arr.items[i]);
            }
            free(v->u.arr.items);
            v->u.arr.items = NULL;
            v->u.arr.len = 0;
            break;
        case BN_JSON_OBJ:
            for (size_t i = 0; i < v->u.obj.len; i++) {
                free(v->u.obj.pairs[i].key);
                if (v->u.obj.pairs[i].val) {
                    bn_json_free(v->u.obj.pairs[i].val);
                    free(v->u.obj.pairs[i].val);
                }
            }
            free(v->u.obj.pairs);
            v->u.obj.pairs = NULL;
            v->u.obj.len = 0;
            break;
        default:
            break;
    }
    v->type = BN_JSON_NULL;
    v->raw_start = NULL;
    v->raw_len = 0;
}

static inline void bn_json_skip_ws(BnJsonParser *p) {
    while (p->pos < p->len) {
        char c = p->src[p->pos];
        if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
            p->pos++;
        } else {
            break;
        }
    }
}

static inline bool bn_json_hex_digit(char c, uint32_t *out) {
    if (c >= '0' && c <= '9') {
        *out = (uint32_t)(c - '0');
        return true;
    }
    if (c >= 'a' && c <= 'f') {
        *out = (uint32_t)(c - 'a' + 10);
        return true;
    }
    if (c >= 'A' && c <= 'F') {
        *out = (uint32_t)(c - 'A' + 10);
        return true;
    }
    return false;
}

static inline bool bn_json_parse_hex4(BnJsonParser *p, uint32_t *out) {
    if (p->pos + 4 > p->len) {
        p->err = "truncated unicode escape";
        return false;
    }
    uint32_t val = 0;
    for (int i = 0; i < 4; i++) {
        uint32_t d = 0;
        if (!bn_json_hex_digit(p->src[p->pos + (size_t)i], &d)) {
            p->err = "invalid unicode escape";
            return false;
        }
        val = (val << 4) | d;
    }
    p->pos += 4;
    *out = val;
    return true;
}

static inline bool bn_json_append_utf8_cp(BnStrBuf *sb, uint32_t cp) {
    char buf[4];
    size_t n = 0;
    if (cp <= 0x7Fu) {
        buf[0] = (char)cp;
        n = 1;
    } else if (cp <= 0x7FFu) {
        buf[0] = (char)(0xC0u | (cp >> 6));
        buf[1] = (char)(0x80u | (cp & 0x3Fu));
        n = 2;
    } else if (cp <= 0xFFFFu) {
        buf[0] = (char)(0xE0u | (cp >> 12));
        buf[1] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
        buf[2] = (char)(0x80u | (cp & 0x3Fu));
        n = 3;
    } else if (cp <= 0x10FFFFu) {
        buf[0] = (char)(0xF0u | (cp >> 18));
        buf[1] = (char)(0x80u | ((cp >> 12) & 0x3Fu));
        buf[2] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
        buf[3] = (char)(0x80u | (cp & 0x3Fu));
        n = 4;
    } else {
        return false;
    }
    return bn_sb_append_n(sb, buf, n);
}

static inline bool bn_json_parse_str_raw(BnJsonParser *p, char **out_ptr, size_t *out_len) {
    if (p->pos >= p->len || p->src[p->pos] != '"') {
        p->err = "expected string";
        return false;
    }
    p->pos++;

    BnStrBuf sb;
    bn_sb_init(&sb);
    /* Always ensure non-NULL NUL-terminated buffer even for empty string. */
    if (!bn_sb_reserve(&sb, 0)) {
        p->err = "out of memory";
        return false;
    }
    sb.data[0] = '\0';

    while (p->pos < p->len) {
        unsigned char c = (unsigned char)p->src[p->pos++];
        if (c == '"') {
            *out_ptr = sb.data;
            *out_len = sb.len;
            return true;
        }
        if (c < 0x20u) {
            p->err = "unescaped control character in string";
            bn_sb_free(&sb);
            return false;
        }
        if (c != '\\') {
            if (!bn_sb_append_char(&sb, (char)c)) {
                p->err = "out of memory";
                bn_sb_free(&sb);
                return false;
            }
            continue;
        }
        if (p->pos >= p->len) {
            p->err = "unterminated escape sequence";
            bn_sb_free(&sb);
            return false;
        }
        char esc = p->src[p->pos++];
        bool ok = true;
        switch (esc) {
            case '"':  ok = bn_sb_append_char(&sb, '"'); break;
            case '\\': ok = bn_sb_append_char(&sb, '\\'); break;
            case '/':  ok = bn_sb_append_char(&sb, '/'); break;
            case 'b':  ok = bn_sb_append_char(&sb, '\b'); break;
            case 'f':  ok = bn_sb_append_char(&sb, '\f'); break;
            case 'n':  ok = bn_sb_append_char(&sb, '\n'); break;
            case 'r':  ok = bn_sb_append_char(&sb, '\r'); break;
            case 't':  ok = bn_sb_append_char(&sb, '\t'); break;
            case 'u': {
                uint32_t hi = 0;
                if (!bn_json_parse_hex4(p, &hi)) {
                    bn_sb_free(&sb);
                    return false;
                }
                if (hi >= 0xDC00u && hi <= 0xDFFFu) {
                    p->err = "unexpected low surrogate";
                    bn_sb_free(&sb);
                    return false;
                }
                uint32_t cp = hi;
                if (hi >= 0xD800u && hi <= 0xDBFFu) {
                    if (p->pos + 2 > p->len || p->src[p->pos] != '\\' || p->src[p->pos + 1] != 'u') {
                        p->err = "missing low surrogate";
                        bn_sb_free(&sb);
                        return false;
                    }
                    p->pos += 2;
                    uint32_t lo = 0;
                    if (!bn_json_parse_hex4(p, &lo)) {
                        bn_sb_free(&sb);
                        return false;
                    }
                    if (lo < 0xDC00u || lo > 0xDFFFu) {
                        p->err = "invalid low surrogate";
                        bn_sb_free(&sb);
                        return false;
                    }
                    cp = 0x10000u + (((hi - 0xD800u) << 10) | (lo - 0xDC00u));
                }
                ok = bn_json_append_utf8_cp(&sb, cp);
                break;
            }
            default:
                p->err = "invalid escape sequence";
                bn_sb_free(&sb);
                return false;
        }
        if (!ok) {
            p->err = "out of memory";
            bn_sb_free(&sb);
            return false;
        }
    }

    p->err = "unterminated string";
    bn_sb_free(&sb);
    return false;
}

static inline bool bn_json_parse_number(BnJsonParser *p, BnJsonVal *out) {
    size_t start = p->pos;
    bool is_float = false;

    if (p->pos < p->len && p->src[p->pos] == '-') p->pos++;
    if (p->pos >= p->len) {
        p->err = "invalid number";
        return false;
    }

    if (p->src[p->pos] == '0') {
        p->pos++;
        if (p->pos < p->len && p->src[p->pos] >= '0' && p->src[p->pos] <= '9') {
            p->err = "leading zero in number";
            return false;
        }
    } else if (p->src[p->pos] >= '1' && p->src[p->pos] <= '9') {
        p->pos++;
        while (p->pos < p->len && p->src[p->pos] >= '0' && p->src[p->pos] <= '9') p->pos++;
    } else {
        p->err = "invalid number";
        return false;
    }

    if (p->pos < p->len && p->src[p->pos] == '.') {
        is_float = true;
        p->pos++;
        if (p->pos >= p->len || p->src[p->pos] < '0' || p->src[p->pos] > '9') {
            p->err = "invalid fraction in number";
            return false;
        }
        while (p->pos < p->len && p->src[p->pos] >= '0' && p->src[p->pos] <= '9') p->pos++;
    }

    if (p->pos < p->len && (p->src[p->pos] == 'e' || p->src[p->pos] == 'E')) {
        is_float = true;
        p->pos++;
        if (p->pos < p->len && (p->src[p->pos] == '+' || p->src[p->pos] == '-')) p->pos++;
        if (p->pos >= p->len || p->src[p->pos] < '0' || p->src[p->pos] > '9') {
            p->err = "invalid exponent in number";
            return false;
        }
        while (p->pos < p->len && p->src[p->pos] >= '0' && p->src[p->pos] <= '9') p->pos++;
    }

    size_t n = p->pos - start;
    char stack_buf[128];
    char *buf = stack_buf;
    if (n >= sizeof(stack_buf)) {
        buf = (char *)malloc(n + 1);
        if (!buf) {
            p->err = "out of memory";
            return false;
        }
    }
    memcpy(buf, p->src + start, n);
    buf[n] = '\0';

    errno = 0;
    char *end = NULL;
    double dv = strtod(buf, &end);
    if (end != buf + n || !isfinite(dv)) {
        if (buf != stack_buf) free(buf);
        p->err = "number out of range";
        return false;
    }

    bool is_int = false;
    int64_t iv = 0;
    if (!is_float && !(n == 2 && buf[0] == '-' && buf[1] == '0')) {
        errno = 0;
        char *iend = NULL;
        long long llv = strtoll(buf, &iend, 10);
        if (errno == 0 && iend == buf + n) {
            is_int = true;
            iv = (int64_t)llv;
        }
    }

    if (buf != stack_buf) free(buf);
    out->type = BN_JSON_NUM;
    out->u.num.f64 = dv;
    out->u.num.i64 = iv;
    out->u.num.is_int = is_int;
    return true;
}

static inline bool bn_json_parse_value(BnJsonParser *p, BnJsonVal *out, int depth);

static inline bool bn_json_parse_array(BnJsonParser *p, BnJsonVal *out, int depth) {
    p->pos++; /* '[' */
    bn_json_skip_ws(p);

    BnJsonVal *items = NULL;
    size_t len = 0;
    size_t cap = 0;

    if (p->pos < p->len && p->src[p->pos] == ']') {
        p->pos++;
        out->type = BN_JSON_ARR;
        out->u.arr.items = NULL;
        out->u.arr.len = 0;
        return true;
    }

    for (;;) {
        bn_json_skip_ws(p);
        BnJsonVal item;
        memset(&item, 0, sizeof(item));
        if (!bn_json_parse_value(p, &item, depth + 1)) {
            goto fail;
        }
        if (len == cap) {
            size_t next = cap ? cap * 2 : 8;
            BnJsonVal *tmp = (BnJsonVal *)realloc(items, next * sizeof(BnJsonVal));
            if (!tmp) {
                bn_json_free(&item);
                p->err = "out of memory";
                goto fail;
            }
            items = tmp;
            cap = next;
        }
        items[len++] = item;

        bn_json_skip_ws(p);
        if (p->pos >= p->len) {
            p->err = "unterminated array";
            goto fail;
        }
        if (p->src[p->pos] == ']') {
            p->pos++;
            out->type = BN_JSON_ARR;
            out->u.arr.items = items;
            out->u.arr.len = len;
            return true;
        }
        if (p->src[p->pos] != ',') {
            p->err = "expected ',' or ']' in array";
            goto fail;
        }
        p->pos++;
    }

fail:
    for (size_t i = 0; i < len; i++) bn_json_free(&items[i]);
    free(items);
    return false;
}

static inline bool bn_json_parse_object(BnJsonParser *p, BnJsonVal *out, int depth) {
    p->pos++; /* '{' */
    bn_json_skip_ws(p);

    BnJsonPair *pairs = NULL;
    size_t len = 0;
    size_t cap = 0;

    if (p->pos < p->len && p->src[p->pos] == '}') {
        p->pos++;
        out->type = BN_JSON_OBJ;
        out->u.obj.pairs = NULL;
        out->u.obj.len = 0;
        return true;
    }

    for (;;) {
        bn_json_skip_ws(p);
        char *key = NULL;
        size_t key_len = 0;
        if (!bn_json_parse_str_raw(p, &key, &key_len)) {
            goto fail;
        }
        bn_json_skip_ws(p);
        if (p->pos >= p->len || p->src[p->pos] != ':') {
            free(key);
            p->err = "expected ':' after object key";
            goto fail;
        }
        p->pos++;
        bn_json_skip_ws(p);

        BnJsonVal *val = (BnJsonVal *)calloc(1, sizeof(BnJsonVal));
        if (!val) {
            free(key);
            p->err = "out of memory";
            goto fail;
        }
        if (!bn_json_parse_value(p, val, depth + 1)) {
            free(key);
            free(val);
            goto fail;
        }

        if (len == cap) {
            size_t next = cap ? cap * 2 : 8;
            BnJsonPair *tmp = (BnJsonPair *)realloc(pairs, next * sizeof(BnJsonPair));
            if (!tmp) {
                free(key);
                bn_json_free(val);
                free(val);
                p->err = "out of memory";
                goto fail;
            }
            pairs = tmp;
            cap = next;
        }
        pairs[len].key = key;
        pairs[len].key_len = key_len;
        pairs[len].val = val;
        len++;

        bn_json_skip_ws(p);
        if (p->pos >= p->len) {
            p->err = "unterminated object";
            goto fail;
        }
        if (p->src[p->pos] == '}') {
            p->pos++;
            out->type = BN_JSON_OBJ;
            out->u.obj.pairs = pairs;
            out->u.obj.len = len;
            return true;
        }
        if (p->src[p->pos] != ',') {
            p->err = "expected ',' or '}' in object";
            goto fail;
        }
        p->pos++;
    }

fail:
    for (size_t i = 0; i < len; i++) {
        free(pairs[i].key);
        if (pairs[i].val) {
            bn_json_free(pairs[i].val);
            free(pairs[i].val);
        }
    }
    free(pairs);
    return false;
}

static inline bool bn_json_parse_value(BnJsonParser *p, BnJsonVal *out, int depth) {
    if (depth > BN_JSON_MAX_DEPTH) {
        p->err = "JSON nesting too deep";
        return false;
    }
    bn_json_skip_ws(p);
    if (p->pos >= p->len) {
        p->err = "unexpected end of JSON";
        return false;
    }

    size_t start = p->pos;
    char c = p->src[p->pos];
    bool ok = false;

    if (c == '"') {
        char *s = NULL;
        size_t slen = 0;
        ok = bn_json_parse_str_raw(p, &s, &slen);
        if (ok) {
            out->type = BN_JSON_STR;
            out->u.str.ptr = s;
            out->u.str.len = slen;
        }
    } else if (c == '{') {
        ok = bn_json_parse_object(p, out, depth);
    } else if (c == '[') {
        ok = bn_json_parse_array(p, out, depth);
    } else if (c == 't') {
        if (p->pos + 4 <= p->len && memcmp(p->src + p->pos, "true", 4) == 0) {
            p->pos += 4;
            out->type = BN_JSON_BOOL;
            out->u.b = true;
            ok = true;
        } else {
            p->err = "invalid literal";
        }
    } else if (c == 'f') {
        if (p->pos + 5 <= p->len && memcmp(p->src + p->pos, "false", 5) == 0) {
            p->pos += 5;
            out->type = BN_JSON_BOOL;
            out->u.b = false;
            ok = true;
        } else {
            p->err = "invalid literal";
        }
    } else if (c == 'n') {
        if (p->pos + 4 <= p->len && memcmp(p->src + p->pos, "null", 4) == 0) {
            p->pos += 4;
            out->type = BN_JSON_NULL;
            ok = true;
        } else {
            p->err = "invalid literal";
        }
    } else if (c == '-' || (c >= '0' && c <= '9')) {
        ok = bn_json_parse_number(p, out);
    } else {
        p->err = "unexpected character";
    }

    if (ok) {
        out->raw_start = p->src + start;
        out->raw_len = p->pos - start;
    }
    return ok;
}

static inline bool bn_json_parse(const char *src, size_t len, BnJsonVal *out, const char **err_msg) {
    memset(out, 0, sizeof(*out));
    if (!src) {
        if (err_msg) *err_msg = "null input";
        return false;
    }
    BnJsonParser p;
    p.src = src;
    p.len = len;
    p.pos = 0;
    p.err = NULL;

    if (!bn_json_parse_value(&p, out, 0)) {
        bn_json_free(out);
        if (err_msg) *err_msg = p.err ? p.err : "invalid JSON";
        return false;
    }
    bn_json_skip_ws(&p);
    if (p.pos != p.len) {
        bn_json_free(out);
        if (err_msg) *err_msg = "trailing characters after JSON value";
        return false;
    }
    if (err_msg) *err_msg = NULL;
    return true;
}

/* Object lookup (last key wins, matching serde_json). */
static inline const BnJsonVal *bn_json_get(const BnJsonVal *obj, const char *key) {
    if (!obj || obj->type != BN_JSON_OBJ || !key) return NULL;
    size_t klen = strlen(key);
    for (size_t i = obj->u.obj.len; i > 0; i--) {
        const BnJsonPair *pair = &obj->u.obj.pairs[i - 1];
        if (pair->key_len == klen && memcmp(pair->key, key, klen) == 0) {
            return pair->val;
        }
    }
    return NULL;
}

static inline bool bn_json_is_null(const BnJsonVal *v) { return !v || v->type == BN_JSON_NULL; }
static inline bool bn_json_is_bool(const BnJsonVal *v) { return v && v->type == BN_JSON_BOOL; }
static inline bool bn_json_is_num(const BnJsonVal *v)  { return v && v->type == BN_JSON_NUM; }
static inline bool bn_json_is_str(const BnJsonVal *v)  { return v && v->type == BN_JSON_STR; }
static inline bool bn_json_is_arr(const BnJsonVal *v)  { return v && v->type == BN_JSON_ARR; }
static inline bool bn_json_is_obj(const BnJsonVal *v)  { return v && v->type == BN_JSON_OBJ; }

static inline bool bn_json_as_i64(const BnJsonVal *v, int64_t *out) {
    if (!v || v->type != BN_JSON_NUM || !v->u.num.is_int) return false;
    *out = v->u.num.i64;
    return true;
}

static inline bool bn_json_as_u64(const BnJsonVal *v, uint64_t *out) {
    if (!v || v->type != BN_JSON_NUM || !v->u.num.is_int || v->u.num.i64 < 0) return false;
    *out = (uint64_t)v->u.num.i64;
    return true;
}

static inline bool bn_json_as_f64(const BnJsonVal *v, double *out) {
    if (!v || v->type != BN_JSON_NUM) return false;
    *out = v->u.num.f64;
    return true;
}

static inline bool bn_json_str_has_nul(const BnJsonVal *v) {
    if (!v || v->type != BN_JSON_STR) return false;
    return memchr(v->u.str.ptr, '\0', v->u.str.len) != NULL;
}

static inline bool bn_json_str_eq(const BnJsonVal *v, const char *s) {
    if (!v || v->type != BN_JSON_STR || !s) return false;
    size_t n = strlen(s);
    return v->u.str.len == n && (n == 0 || memcmp(v->u.str.ptr, s, n) == 0);
}

static inline bool bn_json_eq(const BnJsonVal *a, const BnJsonVal *b) {
    if (a == b) return true;
    if (!a || !b || a->type != b->type) return false;
    switch (a->type) {
        case BN_JSON_NULL:
            return true;
        case BN_JSON_BOOL:
            return a->u.b == b->u.b;
        case BN_JSON_NUM:
            if (a->u.num.is_int && b->u.num.is_int) return a->u.num.i64 == b->u.num.i64;
            return a->u.num.f64 == b->u.num.f64;
        case BN_JSON_STR:
            return a->u.str.len == b->u.str.len &&
                   (a->u.str.len == 0 || memcmp(a->u.str.ptr, b->u.str.ptr, a->u.str.len) == 0);
        case BN_JSON_ARR:
            if (a->u.arr.len != b->u.arr.len) return false;
            for (size_t i = 0; i < a->u.arr.len; i++) {
                if (!bn_json_eq(&a->u.arr.items[i], &b->u.arr.items[i])) return false;
            }
            return true;
        case BN_JSON_OBJ: {
            if (a->u.obj.len != b->u.obj.len) return false;
            for (size_t i = 0; i < a->u.obj.len; i++) {
                const BnJsonPair *pa = &a->u.obj.pairs[i];
                const BnJsonVal *vb = bn_json_get(b, pa->key);
                if (!vb || !bn_json_eq(pa->val, vb)) return false;
            }
            return true;
        }
    }
    return false;
}

static inline bool bn_json_append_val(BnStrBuf *sb, const BnJsonVal *v) {
    if (!v) return bn_sb_append(sb, "null");
    switch (v->type) {
        case BN_JSON_NULL:
            return bn_sb_append(sb, "null");
        case BN_JSON_BOOL:
            return bn_sb_append(sb, v->u.b ? "true" : "false");
        case BN_JSON_NUM:
            if (v->u.num.is_int) return bn_sb_append_i64(sb, v->u.num.i64);
            return bn_sb_append_f64_precise(sb, v->u.num.f64);
        case BN_JSON_STR:
            return bn_sb_append_json_str_n(sb, v->u.str.ptr, v->u.str.len);
        case BN_JSON_ARR:
            if (!bn_sb_append_char(sb, '[')) return false;
            for (size_t i = 0; i < v->u.arr.len; i++) {
                if (i > 0 && !bn_sb_append_char(sb, ',')) return false;
                if (!bn_json_append_val(sb, &v->u.arr.items[i])) return false;
            }
            return bn_sb_append_char(sb, ']');
        case BN_JSON_OBJ:
            if (!bn_sb_append_char(sb, '{')) return false;
            for (size_t i = 0; i < v->u.obj.len; i++) {
                if (i > 0 && !bn_sb_append_char(sb, ',')) return false;
                if (!bn_sb_append_json_str_n(sb, v->u.obj.pairs[i].key, v->u.obj.pairs[i].key_len)) return false;
                if (!bn_sb_append_char(sb, ':')) return false;
                if (!bn_json_append_val(sb, v->u.obj.pairs[i].val)) return false;
            }
            return bn_sb_append_char(sb, '}');
    }
    return false;
}

static inline bool bn_sb_append_f64_1dp(BnStrBuf *sb, double v) {
    if (!isfinite(v)) return bn_sb_append(sb, "null");
    char tmp[64];
    int n = snprintf(tmp, sizeof(tmp), "%.1f", v);
    if (n < 0) return false;
    return bn_sb_append_n(sb, tmp, (size_t)n);
}

static inline bool bn_json_build_error(BnStrBuf *sb, const char *code, const char *message) {
    sb->len = 0;
    if (sb->data) sb->data[0] = '\0';
    return bn_sb_append(sb, "{\"code\":") &&
           bn_sb_append_json_str(sb, code ? code : "os_error") &&
           bn_sb_append(sb, ",\"message\":") &&
           bn_sb_append_json_str(sb, message ? message : "") &&
           bn_sb_append_char(sb, '}');
}

/* Count UTF-16 code units represented by a UTF-8 byte sequence. */
static inline size_t bn_utf8_utf16_len(const char *s, size_t n) {
    if (!s || n == 0) return 0;
    size_t units = 0;
    size_t i = 0;
    while (i < n) {
        unsigned char c = (unsigned char)s[i];
        if (c < 0x80u) {
            units += 1;
            i += 1;
        } else if ((c & 0xE0u) == 0xC0u && i + 1 < n) {
            units += 1;
            i += 2;
        } else if ((c & 0xF0u) == 0xE0u && i + 2 < n) {
            units += 1;
            i += 3;
        } else if ((c & 0xF8u) == 0xF0u && i + 3 < n) {
            units += 2;
            i += 4;
        } else {
            units += 1;
            i += 1;
        }
    }
    return units;
}

/* Append at most `max_chars` Unicode scalar values from UTF-8 string `s[0..n]`. */
static inline bool bn_sb_append_utf8_take_chars(BnStrBuf *sb, const char *s, size_t n, size_t max_chars) {
    if (!s || n == 0 || max_chars == 0) return true;
    size_t i = 0;
    size_t chars = 0;
    while (i < n && chars < max_chars) {
        unsigned char c = (unsigned char)s[i];
        size_t step = 1;
        if (c < 0x80u) step = 1;
        else if ((c & 0xE0u) == 0xC0u && i + 1 < n) step = 2;
        else if ((c & 0xF0u) == 0xE0u && i + 2 < n) step = 3;
        else if ((c & 0xF8u) == 0xF0u && i + 3 < n) step = 4;
        if (!bn_sb_append_n(sb, s + i, step)) return false;
        i += step;
        chars++;
    }
    return true;
}

static inline bool bn_ascii_eq_i_n(const char *a, size_t alen, const char *b, size_t blen) {
    if (alen != blen) return false;
    for (size_t i = 0; i < alen; i++) {
        unsigned char ca = (unsigned char)a[i];
        unsigned char cb = (unsigned char)b[i];
        if (ca >= 'A' && ca <= 'Z') ca = (unsigned char)(ca + ('a' - 'A'));
        if (cb >= 'A' && cb <= 'Z') cb = (unsigned char)(cb + ('a' - 'A'));
        if (ca != cb) return false;
    }
    return true;
}

static inline bool bn_ascii_eq_i(const char *a, const char *b) {
    if (!a || !b) return false;
    return bn_ascii_eq_i_n(a, strlen(a), b, strlen(b));
}

static inline size_t bn_trim_exe_suffix_len(const char *s, size_t len) {
    if (len >= 4 && bn_ascii_eq_i_n(s + len - 4, 4, ".exe", 4)) {
        return len - 4;
    }
    return len;
}

#endif /* BN_WIN_JSON_H */
