/* Windows UIA bridge unit tests matching the removed Rust windows/mod.rs unit tests,
 * plus IEEE-754 double round-trip verification for range value comparisons.
 * Compiled on Windows alongside bn_win_windows.c and bn_win_capture.c. */
#include "bn_win_uia.c"

#ifdef _WIN32

#include <assert.h>

static void test_rejects_unknown_routes(void) {
    static const BnVerbKind verbs[] = {
        BN_VERB_TYPE,
        BN_VERB_PRESS,
        BN_VERB_SELECT_ALL,
        BN_VERB_SCROLL,
        BN_VERB_MENU
    };
    for (size_t i = 0; i < sizeof(verbs) / sizeof(verbs[0]); i++) {
        assert(!bn_win_validate_route(verbs[i], false, "unknown"));
        assert(bn_win_validate_route(verbs[i], false, NULL));
    }
    assert(bn_win_validate_route(BN_VERB_TYPE, false, "EM_REPLACESEL"));
    assert(bn_win_validate_route(BN_VERB_SET_VALUE, false, "WM_SETTEXT"));
    assert(bn_win_validate_route(BN_VERB_PRESS, false, "UIA.Invoke"));
    assert(bn_win_validate_route(BN_VERB_PRESS, false, "UIA.Toggle"));
    assert(bn_win_validate_route(BN_VERB_SELECT_ALL, false, "EM_SETSEL"));
    assert(bn_win_validate_route(BN_VERB_SELECT_ALL, false, "UIA.TextPattern.DocumentRange.Select"));
    assert(bn_win_validate_route(BN_VERB_SCROLL, false, "UIA.Scroll.Scroll"));
    assert(bn_win_validate_route(BN_VERB_SCROLL, true, "UIA.ScrollItem.ScrollIntoView"));
    assert(!bn_win_validate_route(BN_VERB_SCROLL, true, "UIA.Scroll.Scroll"));
    assert(bn_win_validate_route(BN_VERB_MENU, false, "WM_COMMAND(GetMenu/GetMenuItemID)"));
    assert(!bn_win_validate_route(BN_VERB_PRESS, false, "WM_SETTEXT"));
}

static void test_roles_match_macos_names(void) {
    assert(strcmp(bn_uia_role(50000), "button") == 0 && strcmp(bn_uia_native_role(50000), "Button") == 0);
    assert(strcmp(bn_uia_role(50004), "textbox") == 0 && strcmp(bn_uia_native_role(50004), "Edit") == 0);
    assert(strcmp(bn_uia_role(50002), "checkbox") == 0 && strcmp(bn_uia_native_role(50002), "CheckBox") == 0);
    assert(strcmp(bn_uia_role(50015), "slider") == 0 && strcmp(bn_uia_native_role(50015), "Slider") == 0);
    assert(strcmp(bn_uia_role(50011), "menuitem") == 0 && strcmp(bn_uia_native_role(50011), "MenuItem") == 0);
    assert(strcmp(bn_uia_role(50040), "toolbar") == 0 && strcmp(bn_uia_native_role(50040), "AppBar") == 0);
    assert(strcmp(bn_uia_role(49999), "generic") == 0 && strcmp(bn_uia_native_role(49999), "Custom") == 0);
    assert(strcmp(bn_uia_role(60000), "generic") == 0 && strcmp(bn_uia_native_role(60000), "Custom") == 0);
}

static void test_scroll_steps_follow_distance(void) {
    assert(bn_scroll_amount(0.0) == ScrollAmount_NoAmount);
    assert(bn_scroll_amount(40.0) == ScrollAmount_SmallIncrement);
    assert(bn_scroll_amount(120.0) == ScrollAmount_LargeIncrement);
    assert(bn_scroll_amount(-40.0) == ScrollAmount_SmallDecrement);
    assert(bn_scroll_amount(-100.0) == ScrollAmount_LargeDecrement);
    assert(strcmp(bn_step_name(40.0), "a small step") == 0);
    assert(strcmp(bn_step_name(120.0), "a large step") == 0);
}

static void test_first_change_and_double_roundtrip(void) {
    BnStateItem b1_items[1] = {{
        .raw_json = "{\"id\":\"\",\"name\":\"Presses: 0\",\"value\":null}",
        .id = "",
        .name = "Presses: 0",
        .value_json = "null"
    }};
    BnStateItem a1_items[1] = {{
        .raw_json = "{\"id\":\"\",\"name\":\"Presses: 1\",\"value\":null}",
        .id = "",
        .name = "Presses: 1",
        .value_json = "null"
    }};
    BnStateTree b1 = {.items = b1_items, .len = 1};
    BnStateTree a1 = {.items = a1_items, .len = 1};
    BnStrBuf sb;
    bn_sb_init(&sb);
    bn_append_first_change(&sb, &b1, &a1);
    assert(strcmp(sb.data, "\"Presses: 0\" -> \"Presses: 1\"") == 0);
    bn_sb_free(&sb);

    BnStateItem b2_items[1] = {{
        .raw_json = "{\"id\":\"Intensity\",\"name\":\"\",\"value\":50}",
        .id = "Intensity",
        .name = "",
        .value_json = "50"
    }};
    BnStateItem a2_items[1] = {{
        .raw_json = "{\"id\":\"Intensity\",\"name\":\"\",\"value\":65}",
        .id = "Intensity",
        .name = "",
        .value_json = "65"
    }};
    BnStateTree b2 = {.items = b2_items, .len = 1};
    BnStateTree a2 = {.items = a2_items, .len = 1};
    bn_sb_init(&sb);
    bn_append_first_change(&sb, &b2, &a2);
    assert(strcmp(sb.data, "Intensity \"50\" -> \"65\"") == 0);
    bn_sb_free(&sb);

    BnStateItem more_items[2] = {
        b2_items[0],
        {.raw_json = "{\"id\":\"x\",\"name\":\"\",\"value\":null}", .id = "x", .name = "", .value_json = "null"}
    };
    BnStateTree more = {.items = more_items, .len = 2};
    bn_sb_init(&sb);
    bn_append_first_change(&sb, &b2, &more);
    assert(strcmp(sb.data, "1 new elements") == 0);
    bn_sb_free(&sb);

    /* IEEE-754 round-trip: 0.1 + 0.2 serialized via bn_sb_append_f64_precise matches double 0.1 + 0.2. */
    double expected_sum = 0.1 + 0.2;
    BnStrBuf num_sb;
    bn_sb_init(&num_sb);
    assert(bn_sb_append_f64_precise(&num_sb, expected_sum));
    BnJsonVal parsed;
    const char *perr = NULL;
    assert(bn_json_parse(num_sb.data, num_sb.len, &parsed, &perr));
    BnJsonVal expected = {0};
    expected.type = BN_JSON_NUM;
    expected.u.num.f64 = expected_sum;
    expected.u.num.is_int = false;
    assert(bn_values_equal(&expected, &parsed));
    bn_json_free(&parsed);
    bn_sb_free(&num_sb);
}

int main(void) {
    test_rejects_unknown_routes();
    test_roles_match_macos_names();
    test_scroll_steps_follow_distance();
    test_first_change_and_double_roundtrip();
    printf("PASS: all Windows UIA bridge unit tests succeeded\n");
    return 0;
}

#else
int main(void) { return 0; }
#endif
