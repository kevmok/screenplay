#include "../include/bn_frames_util.h"
#include "bn_win_json.h"

#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

static void test_json_primitives_and_escapes(void) {
    BnJsonVal v;
    const char *err = NULL;

    assert(bn_json_parse("{}", 2, &v, &err));
    assert(bn_json_is_obj(&v) && v.u.obj.len == 0);
    bn_json_free(&v);

    const char *s =
        "{\"str\":\"a\\\"b\\\\c\\/d\\b\\f\\n\\r\\t\\u0041\\uD83D\\uDE00\","
        "\"nul\":\"x\\u0000y\","
        "\"i\":42,\"neg\":-7,\"f\":92.5,\"e\":1.5e2,\"mz\":-0,"
        "\"huge\":99999999999999999999999999,"
        "\"t\":true,\"fa\":false,\"n\":null,"
        "\"arr\":[1,\"two\",{\"k\":3}],"
        "\"dup\":1,\"dup\":2}";
    assert(bn_json_parse(s, strlen(s), &v, &err));
    assert(bn_json_is_obj(&v));

    const BnJsonVal *jv = bn_json_get(&v, "str");
    assert(bn_json_is_str(jv));
    const char *expect_str = "a\"b\\c/d\b\f\n\r\tA\xF0\x9F\x98\x80";
    assert(bn_json_str_eq(jv, expect_str));
    /* UTF-16 length: 13 BMP chars + 1 surrogate pair (2 units) = 15. */
    assert(bn_utf8_utf16_len(jv->u.str.ptr, jv->u.str.len) == 15);

    const BnJsonVal *jnul = bn_json_get(&v, "nul");
    assert(bn_json_is_str(jnul));
    assert(jnul->u.str.len == 3);
    assert(bn_json_str_has_nul(jnul));
    assert(!bn_json_str_eq(jnul, "x"));

    int64_t iv = 0;
    uint64_t uv = 0;
    double fv = 0.0;
    assert(bn_json_as_i64(bn_json_get(&v, "i"), &iv) && iv == 42);
    assert(bn_json_as_u64(bn_json_get(&v, "i"), &uv) && uv == 42);
    assert(bn_json_as_i64(bn_json_get(&v, "neg"), &iv) && iv == -7);
    assert(!bn_json_as_u64(bn_json_get(&v, "neg"), &uv));
    assert(bn_json_as_f64(bn_json_get(&v, "f"), &fv) && fabs(fv - 92.5) < 1e-12);
    assert(!bn_json_as_i64(bn_json_get(&v, "f"), &iv));
    assert(bn_json_as_f64(bn_json_get(&v, "e"), &fv) && fabs(fv - 150.0) < 1e-12);
    assert(!bn_json_as_i64(bn_json_get(&v, "mz"), &iv));
    assert(bn_json_as_f64(bn_json_get(&v, "mz"), &fv) && fv == 0.0);
    assert(!bn_json_as_i64(bn_json_get(&v, "huge"), &iv));
    assert(bn_json_as_f64(bn_json_get(&v, "huge"), &fv) && isfinite(fv));

    assert(bn_json_is_bool(bn_json_get(&v, "t")) && bn_json_get(&v, "t")->u.b == true);
    assert(bn_json_is_bool(bn_json_get(&v, "fa")) && bn_json_get(&v, "fa")->u.b == false);
    assert(bn_json_is_null(bn_json_get(&v, "n")));
    assert(bn_json_is_null(bn_json_get(&v, "missing")));

    const BnJsonVal *arr = bn_json_get(&v, "arr");
    assert(bn_json_is_arr(arr) && arr->u.arr.len == 3);
    assert(arr->u.arr.items[2].raw_len == 7);
    assert(memcmp(arr->u.arr.items[2].raw_start, "{\"k\":3}", 7) == 0);

    /* Duplicate key: last wins. */
    assert(bn_json_as_i64(bn_json_get(&v, "dup"), &iv) && iv == 2);

    /* UTF-8 char truncation never splits a multibyte sequence. */
    BnStrBuf trunc;
    bn_sb_init(&trunc);
    assert(bn_sb_append_utf8_take_chars(&trunc, "a\xF0\x9F\x98\x80z", 6, 2));
    assert(trunc.len == 5 && memcmp(trunc.data, "a\xF0\x9F\x98\x80", 5) == 0);
    bn_sb_free(&trunc);

    /* ASCII case-insensitive matching and .exe trimming. */
    assert(bn_ascii_eq_i("Notepad.EXE", "notepad.exe"));
    assert(!bn_ascii_eq_i("calc", "notepad"));
    assert(bn_trim_exe_suffix_len("notepad.EXE", 11) == 7);
    assert(bn_trim_exe_suffix_len("notepad", 7) == 7);

    bn_json_free(&v);
}

static void test_json_rejects_malformed(void) {
    static const char *const bad_inputs[] = {
        "",
        "   ",
        "{",
        "{\"a\":}",
        "{\"a\" 1}",
        "{\"a\":1,}",
        "[1,2,]",
        "[01]",
        "[-01]",
        "[+1]",
        "[.5]",
        "[1.]",
        "[1e]",
        "[1e+]",
        "\"\\uD800\"",
        "\"\\uDC00\"",
        "\"\\uD800\\u0041\"",
        "\"\\x20\"",
        "\"raw\nnewline\"",
        "true false",
        "tru",
        "NaN",
        "Infinity"
    };
    for (size_t i = 0; i < sizeof(bad_inputs) / sizeof(bad_inputs[0]); i++) {
        BnJsonVal v;
        const char *err = NULL;
        assert(!bn_json_parse(bad_inputs[i], strlen(bad_inputs[i]), &v, &err));
        assert(err != NULL);
        bn_json_free(&v);
    }

    /* Deep nesting rejection (no stack overflow, no leak). */
    char deep[256];
    memset(deep, '[', 100);
    memset(deep + 100, ']', 100);
    deep[200] = '\0';
    BnJsonVal v;
    const char *err = NULL;
    assert(!bn_json_parse(deep, 200, &v, &err));
    bn_json_free(&v);
}

static void test_protocol_payloads_and_error_builder(void) {
    static const char *const payloads[] = {
        "{}",
        "{\"app\":{\"name\":\"notepad\",\"pid\":1234}}",
        "{\"app\":{\"exe\":\"C:\\\\Windows\\\\notepad.exe\"},\"args\":[],\"urls\":[]}",
        "{\"windowId\":\"65538\",\"max\":500}",
        "{\"windowId\":\"65538\",\"target\":{\"role\":\"button\",\"name\":\"Save\",\"nth\":0},\"verb\":\"press\",\"args\":{},\"route\":\"UIA.Invoke\",\"verifyMs\":1000,\"allowCua\":false}",
        "{\"windowId\":\"65538\",\"targets\":[{\"ref\":\"1.0\"},{\"id\":\"edit1\"}]}",
        "{\"windowId\":\"65538\",\"path\":\"C:\\\\tmp\\\\still.jpg\",\"quality\":92.0,\"cursor\":false,\"filter\":\"window\"}",
        "{\"windowId\":\"65538\",\"dir\":\"C:\\\\tmp\\\\frames\",\"quality\":92.0,\"cursor\":false,\"fps\":60,\"filter\":\"window\"}"
    };
    for (size_t i = 0; i < sizeof(payloads) / sizeof(payloads[0]); i++) {
        BnJsonVal v;
        BnJsonVal v2;
        const char *err = NULL;
        assert(bn_json_parse(payloads[i], strlen(payloads[i]), &v, &err));
        BnStrBuf out;
        bn_sb_init(&out);
        assert(bn_json_append_val(&out, &v));
        assert(bn_json_parse(out.data, out.len, &v2, &err));
        assert(bn_json_eq(&v, &v2));
        bn_sb_free(&out);
        bn_json_free(&v);
        bn_json_free(&v2);
    }

    BnStrBuf esb;
    bn_sb_init(&esb);
    assert(bn_json_build_error(&esb, "no_safe_route", "Line \"1\"\nLine 2"));
    BnJsonVal ev;
    const char *err = NULL;
    assert(bn_json_parse(esb.data, esb.len, &ev, &err));
    assert(bn_json_str_eq(bn_json_get(&ev, "code"), "no_safe_route"));
    assert(bn_json_str_eq(bn_json_get(&ev, "message"), "Line \"1\"\nLine 2"));
    bn_json_free(&ev);
    bn_sb_free(&esb);
}

static void test_frames_util_and_capture_stop_roundtrip(void) {
    char name[64];
    bn_format_frame_file(name, 0, 1000.0, 1000.0);
    assert(strcmp(name, "f000000-t0.jpg") == 0);
    bn_format_frame_file(name, 12, 1480.4, 1000.0);
    assert(strcmp(name, "f000012-t480.jpg") == 0);
    bn_format_frame_file(name, 3, 997.0, 1000.0);
    assert(strcmp(name, "f000003-t-3.jpg") == 0);
    bn_format_frame_file(name, 1234567, 2000.0, 1000.0);
    assert(strcmp(name, "f1234567-t1000.jpg") == 0);

    /* Zero frames: spread stats must serialize as JSON null and parse back cleanly. */
    BnStrBuf empty_sb;
    bn_sb_init(&empty_sb);
    assert(bn_build_capture_stop_json(&empty_sb, NULL, 0, 1000.0, 1000.0, 2000.0, 0, 2, 1280, 720));
    BnJsonVal ej;
    const char *err = NULL;
    assert(bn_json_parse(empty_sb.data, empty_sb.len, &ej, &err));
    assert(bn_json_is_arr(bn_json_get(&ej, "frames")) && bn_json_get(&ej, "frames")->u.arr.len == 0);
    assert(bn_json_is_null(bn_json_get(bn_json_get(bn_json_get(&ej, "stats"), "gapMs"), "p50")));
    uint64_t dropped = 0;
    assert(bn_json_as_u64(bn_json_get(&ej, "dropped"), &dropped) && dropped == 2);
    bn_json_free(&ej);
    bn_sb_free(&empty_sb);

    /* Unsorted 3 frames: sorted by t, exact stats round-trip. */
    BnFrameRec frames[3];
    frames[0] = (BnFrameRec){.t = 1050.0, .arrived = 1060.0, .encode_ms = 3.0};
    bn_format_frame_file(frames[0].file, 1, 1050.0, 1000.0);
    frames[1] = (BnFrameRec){.t = 1016.0, .arrived = 1026.0, .encode_ms = 1.0};
    bn_format_frame_file(frames[1].file, 0, 1016.0, 1000.0);
    frames[2] = (BnFrameRec){.t = 1083.0, .arrived = 1093.0, .encode_ms = 2.0};
    bn_format_frame_file(frames[2].file, 2, 1083.0, 1000.0);

    BnStrBuf sb;
    bn_sb_init(&sb);
    assert(bn_build_capture_stop_json(&sb, frames, 3, 1000.0, 1001.0, 3001.0, 4, 1, 640, 480));
    BnJsonVal j;
    assert(bn_json_parse(sb.data, sb.len, &j, &err));

    const BnJsonVal *jf = bn_json_get(&j, "frames");
    assert(bn_json_is_arr(jf) && jf->u.arr.len == 3);
    assert(bn_json_str_eq(bn_json_get(&jf->u.arr.items[0], "file"), "f000000-t16.jpg"));
    assert(bn_json_str_eq(bn_json_get(&jf->u.arr.items[2], "file"), "f000002-t83.jpg"));

    const BnJsonVal *fs = bn_json_get(&j, "frameSize");
    uint64_t w = 0, h = 0;
    assert(bn_json_as_u64(bn_json_get(fs, "width"), &w) && w == 640);
    assert(bn_json_as_u64(bn_json_get(fs, "height"), &h) && h == 480);

    const BnJsonVal *st = bn_json_get(&j, "stats");
    double fps = 0.0, sec = 0.0, p50 = 0.0, enc_max = 0.0;
    assert(bn_json_as_f64(bn_json_get(st, "seconds"), &sec) && fabs(sec - 2.0) < 1e-12);
    assert(bn_json_as_f64(bn_json_get(st, "fps"), &fps) && fabs(fps - (2.0 / 67.0 * 1000.0)) < 1e-9);
    assert(bn_json_as_f64(bn_json_get(bn_json_get(st, "ptsToArrivalMs"), "p50"), &p50) && fabs(p50 - 10.0) < 1e-12);
    assert(bn_json_as_f64(bn_json_get(bn_json_get(st, "encodeMs"), "max"), &enc_max) && fabs(enc_max - 3.0) < 1e-12);

    printf("PASS: captureStop JSON = %s\n", sb.data);
    bn_json_free(&j);
    bn_sb_free(&sb);
}

int main(void) {
    test_json_primitives_and_escapes();
    test_json_rejects_malformed();
    test_protocol_payloads_and_error_builder();
    test_frames_util_and_capture_stop_roundtrip();
    printf("PASS: all bn_win_json.h + bn_frames_util.h tests succeeded\n");
    return 0;
}
