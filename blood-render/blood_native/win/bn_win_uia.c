#define BN_WIN_INCLUDE_UIA
#include "bn_win_internal.h"

#ifdef _WIN32

void bn_win_uia_init(BnWinHost *host) {
    IUIAutomation *uia = NULL;
    HRESULT hr = CoCreateInstance(
        &CLSID_CUIAutomation8,
        NULL,
        CLSCTX_INPROC_SERVER,
        &IID_IUIAutomation,
        (void **)&uia
    );
    if (FAILED(hr) || !uia) {
        char msg[128];
        snprintf(msg, sizeof(msg), "CoCreateInstance(CUIAutomation8) failed: 0x%08lx", (unsigned long)hr);
        host->init_error = bn_win_dup(msg);
        return;
    }

    IUIAutomation2 *uia2 = NULL;
    hr = IUIAutomation_QueryInterface(uia, &IID_IUIAutomation2, (void **)&uia2);
    if (SUCCEEDED(hr) && uia2) {
        HRESULT h1 = IUIAutomation2_put_AutoSetFocus(uia2, FALSE);
        HRESULT h2 = IUIAutomation2_put_ConnectionTimeout(uia2, 2000u);
        HRESULT h3 = IUIAutomation2_put_TransactionTimeout(uia2, 3000u);
        if (FAILED(h1) || FAILED(h2) || FAILED(h3)) {
            IUIAutomation2_Release(uia2);
            IUIAutomation_Release(uia);
            char msg[160];
            snprintf(
                msg,
                sizeof(msg),
                "IUIAutomation2 configuration failed (focus=0x%08lx conn=0x%08lx txn=0x%08lx)",
                (unsigned long)h1,
                (unsigned long)h2,
                (unsigned long)h3
            );
            host->init_error = bn_win_dup(msg);
            return;
        }
    }

    IUIAutomation6 *uia6 = NULL;
    if (FAILED(IUIAutomation_QueryInterface(uia, &IID_IUIAutomation6, (void **)&uia6))) {
        uia6 = NULL;
    }

    host->uia = uia;
    host->uia2 = uia2;
    host->uia6 = uia6;
}

void bn_win_uia_shutdown(BnWinHost *host) {
    if (host->uia6) {
        IUIAutomation6_Release(host->uia6);
        host->uia6 = NULL;
    }
    if (host->uia2) {
        IUIAutomation2_Release(host->uia2);
        host->uia2 = NULL;
    }
    if (host->uia) {
        IUIAutomation_Release(host->uia);
        host->uia = NULL;
    }
}

/* --- Role mapping matching windows/mod.rs verbatim --- */

static const char *bn_uia_native_role(CONTROLTYPEID id) {
    static const char *const NAMES[41] = {
        "Button",
        "Calendar",
        "CheckBox",
        "ComboBox",
        "Edit",
        "Hyperlink",
        "Image",
        "ListItem",
        "List",
        "Menu",
        "MenuBar",
        "MenuItem",
        "ProgressBar",
        "RadioButton",
        "ScrollBar",
        "Slider",
        "Spinner",
        "StatusBar",
        "Tab",
        "TabItem",
        "Text",
        "ToolBar",
        "ToolTip",
        "Tree",
        "TreeItem",
        "Custom",
        "Group",
        "Thumb",
        "DataGrid",
        "DataItem",
        "Document",
        "SplitButton",
        "Window",
        "Pane",
        "Header",
        "HeaderItem",
        "Table",
        "TitleBar",
        "Separator",
        "SemanticZoom",
        "AppBar"
    };
    int idx = (int)id - 50000;
    if (idx < 0 || idx >= 41) return "Custom";
    return NAMES[idx];
}

static const char *bn_uia_role(CONTROLTYPEID id) {
    const char *nr = bn_uia_native_role(id);
    if (strcmp(nr, "Button") == 0 || strcmp(nr, "SplitButton") == 0) return "button";
    if (strcmp(nr, "CheckBox") == 0) return "checkbox";
    if (strcmp(nr, "RadioButton") == 0) return "radio";
    if (strcmp(nr, "Edit") == 0) return "textbox";
    if (strcmp(nr, "ComboBox") == 0) return "combobox";
    if (strcmp(nr, "Text") == 0) return "text";
    if (strcmp(nr, "Slider") == 0) return "slider";
    if (strcmp(nr, "Spinner") == 0) return "spinbutton";
    if (strcmp(nr, "ScrollBar") == 0) return "scrollbar";
    if (strcmp(nr, "Image") == 0) return "img";
    if (strcmp(nr, "Hyperlink") == 0) return "link";
    if (strcmp(nr, "List") == 0) return "list";
    if (strcmp(nr, "ListItem") == 0) return "listitem";
    if (strcmp(nr, "DataGrid") == 0 || strcmp(nr, "Table") == 0 || strcmp(nr, "Calendar") == 0) return "grid";
    if (strcmp(nr, "DataItem") == 0) return "row";
    if (strcmp(nr, "Header") == 0) return "rowgroup";
    if (strcmp(nr, "HeaderItem") == 0) return "columnheader";
    if (strcmp(nr, "Tree") == 0) return "tree";
    if (strcmp(nr, "TreeItem") == 0) return "treeitem";
    if (strcmp(nr, "Tab") == 0) return "tablist";
    if (strcmp(nr, "TabItem") == 0) return "tab";
    if (strcmp(nr, "ToolBar") == 0 || strcmp(nr, "AppBar") == 0) return "toolbar";
    if (strcmp(nr, "MenuBar") == 0) return "menubar";
    if (strcmp(nr, "Menu") == 0) return "menu";
    if (strcmp(nr, "MenuItem") == 0) return "menuitem";
    if (strcmp(nr, "ProgressBar") == 0) return "progressbar";
    if (strcmp(nr, "Separator") == 0) return "separator";
    if (strcmp(nr, "Document") == 0) return "document";
    if (strcmp(nr, "Window") == 0) return "window";
    if (strcmp(nr, "StatusBar") == 0) return "status";
    if (strcmp(nr, "ToolTip") == 0) return "tooltip";
    if (strcmp(nr, "Group") == 0 || strcmp(nr, "Pane") == 0 || strcmp(nr, "TitleBar") == 0) return "group";
    return "generic";
}

/* --- Ref table --- */

void bn_win_refs_begin(BnWinRefTable *refs, const char *window_id) {
    refs->generation += 1u;
    for (size_t i = 0; i < refs->len; i++) {
        if (refs->items[i]) IUIAutomationElement_Release(refs->items[i]);
    }
    refs->len = 0;
    free(refs->window_id);
    refs->window_id = bn_win_dup(window_id ? window_id : "");
}

bool bn_win_refs_push(BnWinRefTable *refs, IUIAutomationElement *elem, char out_ref[64]) {
    if (refs->len == refs->cap) {
        size_t next = refs->cap ? refs->cap * 2 : 64;
        IUIAutomationElement **tmp = (IUIAutomationElement **)realloc(
            refs->items,
            next * sizeof(IUIAutomationElement *)
        );
        if (!tmp) return false;
        refs->items = tmp;
        refs->cap = next;
    }
    IUIAutomationElement_AddRef(elem);
    size_t idx = refs->len;
    refs->items[refs->len++] = elem;
    snprintf(out_ref, 64, "%u.%llu", (unsigned int)refs->generation, (unsigned long long)idx);
    return true;
}

static bool bn_win_parse_ref(const char *s, uint32_t *out_gen, size_t *out_idx) {
    if (!s || s[0] == '\0') return false;
    const char *dot = strchr(s, '.');
    if (!dot || dot == s || dot[1] == '\0') return false;
    uint64_t g = 0;
    for (const char *p = s; p < dot; p++) {
        if (*p < '0' || *p > '9') return false;
        g = g * 10u + (uint64_t)(*p - '0');
        if (g > UINT32_MAX) return false;
    }
    uint64_t idx = 0;
    for (const char *p = dot + 1; *p != '\0'; p++) {
        if (*p < '0' || *p > '9') return false;
        uint64_t prev = idx;
        idx = idx * 10u + (uint64_t)(*p - '0');
        if (idx < prev) return false;
    }
    *out_gen = (uint32_t)g;
    *out_idx = (size_t)idx;
    return true;
}

int32_t bn_win_refs_get(
    BnWinHost *host,
    const char *window_id,
    const char *ref_str,
    IUIAutomationElement **out_elem
) {
    *out_elem = NULL;
    uint32_t gen = 0;
    size_t idx = 0;
    if (!bn_win_parse_ref(ref_str, &gen, &idx)) {
        return bn_win_set_error_fmt(
            host,
            "bad_params",
            "ref \"%s\" is not one an inventory gave",
            ref_str ? ref_str : ""
        );
    }
    if (gen != host->refs.generation ||
        !host->refs.window_id ||
        strcmp(host->refs.window_id, window_id) != 0) {
        return bn_win_set_error_fmt(
            host,
            "stale_ref",
            "ref %s is from an earlier inventory: call inventory again and use its refs.",
            ref_str
        );
    }
    if (idx >= host->refs.len || !host->refs.items[idx]) {
        return bn_win_set_error_fmt(
            host,
            "stale_ref",
            "ref %s is not in the last inventory.",
            ref_str
        );
    }
    IUIAutomationElement_AddRef(host->refs.items[idx]);
    *out_elem = host->refs.items[idx];
    return 0;
}

void bn_win_refs_free(BnWinRefTable *refs) {
    for (size_t i = 0; i < refs->len; i++) {
        if (refs->items[i]) IUIAutomationElement_Release(refs->items[i]);
    }
    free(refs->items);
    free(refs->window_id);
    memset(refs, 0, sizeof(*refs));
}

/* --- UIA helpers --- */

static int32_t bn_win_require_uia(BnWinHost *host) {
    if (!host->uia) {
        return bn_win_set_error_fmt(
            host,
            "accessibility_unavailable",
            "Restart the helper after resolving UI Automation initialization: %s.",
            host->init_error ? host->init_error : "unknown error"
        );
    }
    return 0;
}

static int32_t bn_win_require_window(BnWinHost *host, const char *window_id, HWND *out_hwnd) {
    if (!bn_win_parse_hwnd(host, window_id, out_hwnd)) return 1;
    if (bn_win_screen_locked()) return bn_win_set_screen_locked(host);
    return 0;
}

static int32_t bn_win_root_elem(BnWinHost *host, HWND hwnd, IUIAutomationElement **out_root) {
    *out_root = NULL;
    int32_t rc = bn_win_require_uia(host);
    if (rc != 0) return rc;
    HRESULT hr = IUIAutomation_ElementFromHandle(host->uia, hwnd, out_root);
    if (FAILED(hr) || !*out_root) return bn_win_set_os_error(host, "ElementFromHandle", hr);
    return 0;
}

static bool bn_win_get_cached_pattern(
    IUIAutomationElement *e,
    PATTERNID pat_id,
    REFIID riid,
    void **out_pat
) {
    *out_pat = NULL;
    IUnknown *unk = NULL;
    HRESULT hr = IUIAutomationElement_GetCachedPattern(e, pat_id, &unk);
    if (FAILED(hr) || !unk) return false;
    hr = IUnknown_QueryInterface(unk, riid, out_pat);
    IUnknown_Release(unk);
    if (FAILED(hr) || !*out_pat) {
        *out_pat = NULL;
        return false;
    }
    return true;
}

static bool bn_win_get_current_pattern(
    IUIAutomationElement *e,
    PATTERNID pat_id,
    REFIID riid,
    void **out_pat
) {
    *out_pat = NULL;
    IUnknown *unk = NULL;
    HRESULT hr = IUIAutomationElement_GetCurrentPattern(e, pat_id, &unk);
    if (FAILED(hr) || !unk) return false;
    hr = IUnknown_QueryInterface(unk, riid, out_pat);
    IUnknown_Release(unk);
    if (FAILED(hr) || !*out_pat) {
        *out_pat = NULL;
        return false;
    }
    return true;
}

static int32_t bn_win_value_cache(BnWinHost *host, IUIAutomationCacheRequest **out_cache) {
    *out_cache = NULL;
    IUIAutomationCacheRequest *cache = NULL;
    HRESULT hr = IUIAutomation_CreateCacheRequest(host->uia, &cache);
    if (FAILED(hr) || !cache) return bn_win_set_os_error(host, "CreateCacheRequest", hr);

    static const PROPERTYID props[] = {
        UIA_AutomationIdPropertyId,
        UIA_NamePropertyId,
        UIA_NativeWindowHandlePropertyId,
        UIA_RangeValueValuePropertyId,
        UIA_ValueValuePropertyId,
        UIA_ToggleToggleStatePropertyId
    };
    for (size_t i = 0; i < sizeof(props) / sizeof(props[0]); i++) {
        hr = IUIAutomationCacheRequest_AddProperty(cache, props[i]);
        if (FAILED(hr)) {
            IUIAutomationCacheRequest_Release(cache);
            return bn_win_set_os_error(host, "AddProperty", hr);
        }
    }
    static const PATTERNID pats[] = {
        UIA_RangeValuePatternId,
        UIA_ValuePatternId,
        UIA_TextPatternId,
        UIA_TogglePatternId
    };
    for (size_t i = 0; i < sizeof(pats) / sizeof(pats[0]); i++) {
        hr = IUIAutomationCacheRequest_AddPattern(cache, pats[i]);
        if (FAILED(hr)) {
            IUIAutomationCacheRequest_Release(cache);
            return bn_win_set_os_error(host, "AddPattern", hr);
        }
    }
    *out_cache = cache;
    return 0;
}

/* Serialize UIA value (RangeValue > Value > Text > Toggle) into `sb`. Returns true if present. */
static bool bn_win_append_elem_value(IUIAutomationElement *e, bool cached, BnStrBuf *sb) {
    IUIAutomationRangeValuePattern *rp = NULL;
    bool got_rp = cached
        ? bn_win_get_cached_pattern(e, UIA_RangeValuePatternId, &IID_IUIAutomationRangeValuePattern, (void **)&rp)
        : bn_win_get_current_pattern(e, UIA_RangeValuePatternId, &IID_IUIAutomationRangeValuePattern, (void **)&rp);
    if (got_rp) {
        double v = 0.0;
        HRESULT hr = cached
            ? IUIAutomationRangeValuePattern_get_CachedValue(rp, &v)
            : IUIAutomationRangeValuePattern_get_CurrentValue(rp, &v);
        IUIAutomationRangeValuePattern_Release(rp);
        if (SUCCEEDED(hr)) {
            bn_sb_append_f64_precise(sb, v);
            return true;
        }
    }

    IUIAutomationValuePattern *vp = NULL;
    bool got_vp = cached
        ? bn_win_get_cached_pattern(e, UIA_ValuePatternId, &IID_IUIAutomationValuePattern, (void **)&vp)
        : bn_win_get_current_pattern(e, UIA_ValuePatternId, &IID_IUIAutomationValuePattern, (void **)&vp);
    if (got_vp) {
        BSTR b = NULL;
        HRESULT hr = cached
            ? IUIAutomationValuePattern_get_CachedValue(vp, &b)
            : IUIAutomationValuePattern_get_CurrentValue(vp, &b);
        IUIAutomationValuePattern_Release(vp);
        if (SUCCEEDED(hr)) {
            char *utf8 = NULL;
            size_t ulen = 0;
            bool ok = bn_win_bstr_to_utf8(b, &utf8, &ulen);
            if (b) SysFreeString(b);
            if (ok) {
                bn_sb_append_json_str_n(sb, utf8, ulen);
                free(utf8);
                return true;
            }
        }
    }

    IUIAutomationTextPattern *tp = NULL;
    bool got_tp = cached
        ? bn_win_get_cached_pattern(e, UIA_TextPatternId, &IID_IUIAutomationTextPattern, (void **)&tp)
        : bn_win_get_current_pattern(e, UIA_TextPatternId, &IID_IUIAutomationTextPattern, (void **)&tp);
    if (got_tp) {
        IUIAutomationTextRange *range = NULL;
        HRESULT hr = IUIAutomationTextPattern_get_DocumentRange(tp, &range);
        IUIAutomationTextPattern_Release(tp);
        if (SUCCEEDED(hr) && range) {
            BSTR b = NULL;
            hr = IUIAutomationTextRange_GetText(range, -1, &b);
            IUIAutomationTextRange_Release(range);
            if (SUCCEEDED(hr)) {
                char *utf8 = NULL;
                size_t ulen = 0;
                bool ok = bn_win_bstr_to_utf8(b, &utf8, &ulen);
                if (b) SysFreeString(b);
                if (ok) {
                    bn_sb_append_json_str_n(sb, utf8, ulen);
                    free(utf8);
                    return true;
                }
            }
        }
    }

    IUIAutomationTogglePattern *tog = NULL;
    bool got_tog = cached
        ? bn_win_get_cached_pattern(e, UIA_TogglePatternId, &IID_IUIAutomationTogglePattern, (void **)&tog)
        : bn_win_get_current_pattern(e, UIA_TogglePatternId, &IID_IUIAutomationTogglePattern, (void **)&tog);
    if (got_tog) {
        enum ToggleState st = 0;
        HRESULT hr = cached
            ? IUIAutomationTogglePattern_get_CachedToggleState(tog, &st)
            : IUIAutomationTogglePattern_get_CurrentToggleState(tog, &st);
        IUIAutomationTogglePattern_Release(tog);
        if (SUCCEEDED(hr)) {
            bn_sb_append_i64(sb, (int64_t)st);
            return true;
        }
    }

    return false;
}

static bool bn_win_read_elem_value_json(IUIAutomationElement *e, bool cached, BnJsonVal *out_val, char **out_raw) {
    memset(out_val, 0, sizeof(*out_val));
    if (out_raw) *out_raw = NULL;
    BnStrBuf sb;
    bn_sb_init(&sb);
    bool has = bn_win_append_elem_value(e, cached, &sb);
    if (!has || sb.len == 0) {
        bn_sb_free(&sb);
        return false;
    }
    const char *err = NULL;
    if (!bn_json_parse(sb.data, sb.len, out_val, &err)) {
        bn_sb_free(&sb);
        return false;
    }
    if (out_raw) *out_raw = sb.data;
    else bn_sb_free(&sb);
    return true;
}

static bool bn_win_append_actions(IUIAutomationElement *e, HWND native, BnStrBuf *sb) {
    bool ok = bn_sb_append_char(sb, '[');
    size_t count = 0;
    CONTROLTYPEID ctrl = 0;
    IUIAutomationElement_get_CachedControlType(e, &ctrl);

    IUIAutomationInvokePattern *inv = NULL;
    IUIAutomationTogglePattern *tog = NULL;
    bool has_inv = bn_win_get_cached_pattern(e, UIA_InvokePatternId, &IID_IUIAutomationInvokePattern, (void **)&inv);
    bool has_tog = bn_win_get_cached_pattern(e, UIA_TogglePatternId, &IID_IUIAutomationTogglePattern, (void **)&tog);
    if (inv) IUIAutomationInvokePattern_Release(inv);
    if (tog) IUIAutomationTogglePattern_Release(tog);
    if ((ctrl == UIA_ButtonControlTypeId && has_inv) || has_tog) {
        ok = ok && bn_sb_append(sb, "\"press\"");
        count++;
    }

    if (native && bn_win_edit_class(native)) {
        if (count > 0) ok = ok && bn_sb_append_char(sb, ',');
        ok = ok && bn_sb_append(sb, "\"type\",\"setValue\",\"selectAll\"");
        count += 3;
    } else {
        IUIAutomationTextPattern *tp = NULL;
        if (bn_win_get_cached_pattern(e, UIA_TextPatternId, &IID_IUIAutomationTextPattern, (void **)&tp)) {
            IUIAutomationTextPattern_Release(tp);
            if (count > 0) ok = ok && bn_sb_append_char(sb, ',');
            ok = ok && bn_sb_append(sb, "\"selectAll\"");
            count++;
        }
    }

    IUIAutomationRangeValuePattern *rp = NULL;
    if (bn_win_get_cached_pattern(e, UIA_RangeValuePatternId, &IID_IUIAutomationRangeValuePattern, (void **)&rp)) {
        IUIAutomationRangeValuePattern_Release(rp);
        if (count > 0) ok = ok && bn_sb_append_char(sb, ',');
        ok = ok && bn_sb_append(sb, "\"setRange\",\"increment\",\"decrement\"");
        count += 3;
    }

    IUIAutomationScrollPattern *sp = NULL;
    IUIAutomationScrollItemPattern *sip = NULL;
    bool has_sp = bn_win_get_cached_pattern(e, UIA_ScrollPatternId, &IID_IUIAutomationScrollPattern, (void **)&sp);
    bool has_sip = bn_win_get_cached_pattern(e, UIA_ScrollItemPatternId, &IID_IUIAutomationScrollItemPattern, (void **)&sip);
    if (sp) IUIAutomationScrollPattern_Release(sp);
    if (sip) IUIAutomationScrollItemPattern_Release(sip);
    if (has_sp || has_sip) {
        if (count > 0) ok = ok && bn_sb_append_char(sb, ',');
        ok = ok && bn_sb_append(sb, "\"scroll\"");
    }

    return ok && bn_sb_append_char(sb, ']');
}

/* --- Target resolution --- */

typedef struct {
    bool is_ref;
    bool is_id;
    const BnJsonVal *ref_val;
    const BnJsonVal *id_val;
    const BnJsonVal *role_val;
    const BnJsonVal *name_val; /* NULL if omitted/null */
    bool has_nth;
    size_t nth;
} BnTargetSpec;

static int32_t bn_win_parse_target(BnWinHost *host, const BnJsonVal *v, BnTargetSpec *out) {
    memset(out, 0, sizeof(*out));
    if (!bn_json_is_obj(v)) {
        return bn_win_set_error(host, "bad_params", "target must be an object: {ref}, {id} or {role, name, nth?}");
    }
    const BnJsonVal *r = bn_json_get(v, "ref");
    if (r) {
        if (!bn_json_is_str(r)) {
            return bn_win_set_error(host, "bad_params", "target.ref must be the string an inventory gave");
        }
        out->is_ref = true;
        out->ref_val = r;
        return 0;
    }
    const BnJsonVal *id = bn_json_get(v, "id");
    if (id) {
        if (!bn_json_is_str(id)) {
            return bn_win_set_error(host, "bad_params", "target.id must be a string");
        }
        out->is_id = true;
        out->id_val = id;
        return 0;
    }
    const BnJsonVal *role = bn_json_get(v, "role");
    if (role) {
        if (!bn_json_is_str(role)) {
            return bn_win_set_error(host, "bad_params", "target.role must be a string");
        }
        const BnJsonVal *name = bn_json_get(v, "name");
        if (!bn_json_is_null(name) && !bn_json_is_str(name)) {
            return bn_win_set_error(host, "bad_params", "target.name must be a string");
        }
        const BnJsonVal *nth = bn_json_get(v, "nth");
        if (!bn_json_is_null(nth)) {
            uint64_t n = 0;
            if (!bn_json_as_u64(nth, &n)) {
                return bn_win_set_error(host, "bad_params", "target.nth must be a whole number from 0");
            }
            out->has_nth = true;
            out->nth = (size_t)n;
        }
        out->role_val = role;
        out->name_val = bn_json_is_str(name) ? name : NULL;
        return 0;
    }
    return bn_win_set_error(host, "bad_params", "target needs one of ref, id or role");
}

static int32_t bn_win_resolve(
    BnWinHost *host,
    const char *window_id,
    HWND hwnd,
    const BnTargetSpec *spec,
    IUIAutomationElement **out_elem
) {
    *out_elem = NULL;
    if (spec->is_ref) {
        return bn_win_refs_get(host, window_id, spec->ref_val->u.str.ptr, out_elem);
    }

    IUIAutomationElement *root = NULL;
    int32_t rc = bn_win_root_elem(host, hwnd, &root);
    if (rc != 0) return rc;

    IUIAutomationCacheRequest *cache = NULL;
    HRESULT hr = IUIAutomation_CreateCacheRequest(host->uia, &cache);
    if (FAILED(hr) || !cache) {
        IUIAutomationElement_Release(root);
        return bn_win_set_os_error(host, "CreateCacheRequest", hr);
    }
    if (spec->is_id) {
        hr = IUIAutomationCacheRequest_AddProperty(cache, UIA_AutomationIdPropertyId);
    } else {
        hr = IUIAutomationCacheRequest_AddProperty(cache, UIA_ControlTypePropertyId);
        if (SUCCEEDED(hr) && spec->name_val) {
            hr = IUIAutomationCacheRequest_AddProperty(cache, UIA_NamePropertyId);
        }
    }
    if (FAILED(hr)) {
        IUIAutomationCacheRequest_Release(cache);
        IUIAutomationElement_Release(root);
        return bn_win_set_os_error(host, "AddProperty", hr);
    }

    IUIAutomationCondition *cond = NULL;
    hr = IUIAutomation_CreateTrueCondition(host->uia, &cond);
    if (FAILED(hr) || !cond) {
        IUIAutomationCacheRequest_Release(cache);
        IUIAutomationElement_Release(root);
        return bn_win_set_os_error(host, "CreateTrueCondition", hr);
    }

    IUIAutomationElementArray *all = NULL;
    hr = IUIAutomationElement_FindAllBuildCache(root, TreeScope_Subtree, cond, cache, &all);
    IUIAutomationCondition_Release(cond);
    IUIAutomationCacheRequest_Release(cache);
    IUIAutomationElement_Release(root);
    if (FAILED(hr) || !all) {
        return bn_win_set_os_error(host, "FindAllBuildCache", hr);
    }

    int count = 0;
    hr = IUIAutomationElementArray_get_Length(all, &count);
    if (FAILED(hr)) {
        IUIAutomationElementArray_Release(all);
        return bn_win_set_os_error(host, "get_Length", hr);
    }

    size_t matches = 0;
    IUIAutomationElement *first_match = NULL;
    for (int i = 0; i < count; i++) {
        IUIAutomationElement *e = NULL;
        hr = IUIAutomationElementArray_GetElement(all, i, &e);
        if (FAILED(hr) || !e) {
            if (first_match) IUIAutomationElement_Release(first_match);
            IUIAutomationElementArray_Release(all);
            return bn_win_set_os_error(host, "GetElement", hr);
        }

        bool matched = false;
        if (spec->is_id) {
            BSTR b = NULL;
            hr = IUIAutomationElement_get_CachedAutomationId(e, &b);
            if (SUCCEEDED(hr)) {
                char *utf8 = NULL;
                size_t ulen = 0;
                if (bn_win_bstr_to_utf8(b, &utf8, &ulen)) {
                    matched = (ulen == spec->id_val->u.str.len) &&
                              (ulen == 0 || memcmp(utf8, spec->id_val->u.str.ptr, ulen) == 0);
                    free(utf8);
                }
                if (b) SysFreeString(b);
            }
        } else {
            CONTROLTYPEID ctrl = 0;
            hr = IUIAutomationElement_get_CachedControlType(e, &ctrl);
            if (SUCCEEDED(hr)) {
                const char *ar = bn_uia_role(ctrl);
                const char *nr = bn_uia_native_role(ctrl);
                bool role_ok = bn_ascii_eq_i_n(ar, strlen(ar), spec->role_val->u.str.ptr, spec->role_val->u.str.len) ||
                               bn_ascii_eq_i_n(nr, strlen(nr), spec->role_val->u.str.ptr, spec->role_val->u.str.len);
                if (role_ok) {
                    if (!spec->name_val) {
                        matched = true;
                    } else {
                        BSTR b = NULL;
                        hr = IUIAutomationElement_get_CachedName(e, &b);
                        if (SUCCEEDED(hr)) {
                            char *utf8 = NULL;
                            size_t ulen = 0;
                            if (bn_win_bstr_to_utf8(b, &utf8, &ulen)) {
                                matched = (ulen == spec->name_val->u.str.len) &&
                                          (ulen == 0 || memcmp(utf8, spec->name_val->u.str.ptr, ulen) == 0);
                                free(utf8);
                            }
                            if (b) SysFreeString(b);
                        }
                    }
                }
            }
        }

        if (matched) {
            if (!spec->is_id && spec->has_nth && matches == spec->nth) {
                if (first_match) IUIAutomationElement_Release(first_match);
                IUIAutomationElementArray_Release(all);
                *out_elem = e;
                return 0;
            }
            if (!first_match) {
                first_match = e;
                e = NULL;
            }
            matches++;
        }
        if (e) IUIAutomationElement_Release(e);
    }

    IUIAutomationElementArray_Release(all);

    if (spec->is_id) {
        if (matches == 0) {
            return bn_win_set_error_fmt(
                host,
                "target_not_found",
                "No element has id \"%s\" in window %s: check the inventory.",
                spec->id_val->u.str.ptr,
                window_id
            );
        }
        if (matches == 1 && first_match) {
            *out_elem = first_match;
            return 0;
        }
        if (first_match) IUIAutomationElement_Release(first_match);
        return bn_win_set_error_fmt(
            host,
            "target_ambiguous",
            "%llu elements have id \"%s\": name it by role and name with nth instead.",
            (unsigned long long)matches,
            spec->id_val->u.str.ptr
        );
    }

    BnStrBuf what;
    bn_sb_init(&what);
    bn_sb_append_n(&what, spec->role_val->u.str.ptr, spec->role_val->u.str.len);
    if (spec->name_val) {
        bn_sb_append(&what, " \"");
        bn_sb_append_n(&what, spec->name_val->u.str.ptr, spec->name_val->u.str.len);
        bn_sb_append_char(&what, '"');
    }
    const char *what_s = what.data ? what.data : "";

    int32_t ret = 0;
    if (matches == 0) {
        ret = bn_win_set_error_fmt(host, "target_not_found", "No %s in window %s: check the inventory.", what_s, window_id);
    } else if (spec->has_nth) {
        ret = bn_win_set_error_fmt(
            host,
            "target_not_found",
            "Only %llu of %s: nth %llu is past the end.",
            (unsigned long long)matches,
            what_s,
            (unsigned long long)spec->nth
        );
    } else if (matches == 1 && first_match) {
        *out_elem = first_match;
        first_match = NULL;
        ret = 0;
    } else {
        ret = bn_win_set_error_fmt(
            host,
            "target_ambiguous",
            "%llu elements match %s: add nth, or name it by id.",
            (unsigned long long)matches,
            what_s
        );
    }
    if (first_match) IUIAutomationElement_Release(first_match);
    bn_sb_free(&what);
    return ret;
}

/* --- inventory --- */

int32_t bn_win_cmd_inventory(BnWinHost *host, const BnJsonVal *req) {
    const BnJsonVal *wid_val = bn_json_get(req, "windowId");
    if (!bn_json_is_str(wid_val) || wid_val->u.str.len == 0) {
        return bn_win_set_error(host, "bad_params", "windowId is required: the string the windows command gave");
    }
    const char *window_id = wid_val->u.str.ptr;

    size_t max_nodes = BN_INVENTORY_DEFAULT_MAX;
    const BnJsonVal *max_val = bn_json_get(req, "max");
    if (!bn_json_is_null(max_val)) {
        uint64_t m = 0;
        if (!bn_json_as_u64(max_val, &m)) {
            return bn_win_set_error(host, "bad_params", "max must be a whole number.");
        }
        if (m < 1) m = 1;
        if (m > BN_INVENTORY_MAX_LIMIT) m = BN_INVENTORY_MAX_LIMIT;
        max_nodes = (size_t)m;
    }

    /* Every inventory call retires previous refs first, even if it fails. */
    bn_win_refs_begin(&host->refs, window_id);

    HWND hwnd = NULL;
    int32_t rc = bn_win_require_window(host, window_id, &hwnd);
    if (rc != 0) return rc;

    IUIAutomationElement *root_raw = NULL;
    rc = bn_win_root_elem(host, hwnd, &root_raw);
    if (rc != 0) return rc;

    IUIAutomationCacheRequest *cache = NULL;
    rc = bn_win_value_cache(host, &cache);
    if (rc != 0) {
        IUIAutomationElement_Release(root_raw);
        return rc;
    }

    static const PROPERTYID extra_props[] = {
        UIA_ControlTypePropertyId,
        UIA_BoundingRectanglePropertyId,
        UIA_IsEnabledPropertyId,
        UIA_HasKeyboardFocusPropertyId
    };
    static const PATTERNID extra_pats[] = {
        UIA_InvokePatternId,
        UIA_ScrollPatternId,
        UIA_ScrollItemPatternId
    };
    HRESULT hr = S_OK;
    for (size_t i = 0; i < sizeof(extra_props) / sizeof(extra_props[0]); i++) {
        hr = IUIAutomationCacheRequest_AddProperty(cache, extra_props[i]);
        if (FAILED(hr)) break;
    }
    if (SUCCEEDED(hr)) {
        for (size_t i = 0; i < sizeof(extra_pats) / sizeof(extra_pats[0]); i++) {
            hr = IUIAutomationCacheRequest_AddPattern(cache, extra_pats[i]);
            if (FAILED(hr)) break;
        }
    }
    if (SUCCEEDED(hr)) {
        hr = IUIAutomationCacheRequest_put_TreeScope(cache, TreeScope_Element);
    }
    if (FAILED(hr)) {
        IUIAutomationCacheRequest_Release(cache);
        IUIAutomationElement_Release(root_raw);
        return bn_win_set_os_error(host, "inventory cache", hr);
    }

    IUIAutomationTreeWalker *walker = NULL;
    hr = IUIAutomation_get_ControlViewWalker(host->uia, &walker);
    if (FAILED(hr) || !walker) {
        IUIAutomationCacheRequest_Release(cache);
        IUIAutomationElement_Release(root_raw);
        return bn_win_set_os_error(host, "get_ControlViewWalker", hr);
    }

    IUIAutomationElement *root = NULL;
    hr = IUIAutomationElement_BuildUpdatedCache(root_raw, cache, &root);
    IUIAutomationElement_Release(root_raw);
    if (FAILED(hr) || !root) {
        IUIAutomationTreeWalker_Release(walker);
        IUIAutomationCacheRequest_Release(cache);
        return bn_win_set_os_error(host, "BuildUpdatedCache", hr);
    }

    IUIAutomationElement **stack = (IUIAutomationElement **)malloc(64 * sizeof(IUIAutomationElement *));
    size_t stack_len = 0, stack_cap = 64;
    IUIAutomationElement **found = (IUIAutomationElement **)malloc(64 * sizeof(IUIAutomationElement *));
    size_t found_len = 0, found_cap = 64;
    if (!stack || !found) {
        free(stack);
        free(found);
        IUIAutomationElement_Release(root);
        IUIAutomationTreeWalker_Release(walker);
        IUIAutomationCacheRequest_Release(cache);
        return -1;
    }

    stack[stack_len++] = root;
    while (stack_len > 0) {
        IUIAutomationElement *e = stack[--stack_len];
        if (found_len == max_nodes) {
            stack[stack_len++] = e;
            break;
        }
        if (found_len > 0) {
            IUIAutomationElement *sib = NULL;
            if (SUCCEEDED(IUIAutomationTreeWalker_GetNextSiblingElementBuildCache(walker, e, cache, &sib)) && sib) {
                if (stack_len == stack_cap) {
                    size_t next = stack_cap * 2;
                    IUIAutomationElement **tmp = (IUIAutomationElement **)realloc(stack, next * sizeof(*stack));
                    if (!tmp) {
                        IUIAutomationElement_Release(sib);
                        IUIAutomationElement_Release(e);
                        rc = -1;
                        break;
                    }
                    stack = tmp;
                    stack_cap = next;
                }
                stack[stack_len++] = sib;
            }
        }
        IUIAutomationElement *child = NULL;
        if (SUCCEEDED(IUIAutomationTreeWalker_GetFirstChildElementBuildCache(walker, e, cache, &child)) && child) {
            if (stack_len == stack_cap) {
                size_t next = stack_cap * 2;
                IUIAutomationElement **tmp = (IUIAutomationElement **)realloc(stack, next * sizeof(*stack));
                if (!tmp) {
                    IUIAutomationElement_Release(child);
                    IUIAutomationElement_Release(e);
                    rc = -1;
                    break;
                }
                stack = tmp;
                stack_cap = next;
            }
            stack[stack_len++] = child;
        }
        if (found_len == found_cap) {
            size_t next = found_cap * 2;
            IUIAutomationElement **tmp = (IUIAutomationElement **)realloc(found, next * sizeof(*found));
            if (!tmp) {
                IUIAutomationElement_Release(e);
                rc = -1;
                break;
            }
            found = tmp;
            found_cap = next;
        }
        found[found_len++] = e;
    }

    bool complete = (stack_len == 0) && (rc == 0);
    for (size_t i = 0; i < stack_len; i++) IUIAutomationElement_Release(stack[i]);
    free(stack);
    IUIAutomationTreeWalker_Release(walker);
    IUIAutomationCacheRequest_Release(cache);

    if (rc != 0) {
        for (size_t i = 0; i < found_len; i++) IUIAutomationElement_Release(found[i]);
        free(found);
        return rc;
    }

    BnStrBuf out;
    bn_sb_init(&out);
    bool ok = bn_sb_append(&out, "{\"nodes\":[");

    for (size_t i = 0; ok && i < found_len; i++) {
        IUIAutomationElement *e = found[i];
        CONTROLTYPEID ctrl = 0;
        RECT rect = {0};
        BOOL enabled = FALSE;
        BOOL focused = FALSE;
        BSTR b_name = NULL;
        BSTR b_id = NULL;
        UIA_HWND u_native = NULL;

        hr = IUIAutomationElement_get_CachedControlType(e, &ctrl);
        if (SUCCEEDED(hr)) hr = IUIAutomationElement_get_CachedName(e, &b_name);
        if (SUCCEEDED(hr)) hr = IUIAutomationElement_get_CachedBoundingRectangle(e, &rect);
        if (SUCCEEDED(hr)) hr = IUIAutomationElement_get_CachedIsEnabled(e, &enabled);
        if (SUCCEEDED(hr)) hr = IUIAutomationElement_get_CachedHasKeyboardFocus(e, &focused);
        if (SUCCEEDED(hr)) hr = IUIAutomationElement_get_CachedAutomationId(e, &b_id);
        if (FAILED(hr)) {
            if (b_name) SysFreeString(b_name);
            if (b_id) SysFreeString(b_id);
            for (size_t j = i; j < found_len; j++) IUIAutomationElement_Release(found[j]);
            free(found);
            bn_sb_free(&out);
            return bn_win_set_os_error(host, "Cached property read", hr);
        }
        IUIAutomationElement_get_CachedNativeWindowHandle(e, &u_native);
        HWND native = (HWND)(intptr_t)u_native;

        char *name = NULL, *aid = NULL;
        size_t name_len = 0, aid_len = 0;
        ok = bn_win_bstr_to_utf8(b_name, &name, &name_len) &&
             bn_win_bstr_to_utf8(b_id, &aid, &aid_len);
        if (b_name) SysFreeString(b_name);
        if (b_id) SysFreeString(b_id);

        double rx = 0, ry = 0, rw = 0, rh = 0;
        bn_win_stage_rect(hwnd, rect, &rx, &ry, &rw, &rh);

        char ref_buf[64];
        if (ok && !bn_win_refs_push(&host->refs, e, ref_buf)) ok = false;

        if (i > 0) ok = ok && bn_sb_append_char(&out, ',');
        ok = ok &&
             bn_sb_append(&out, "{\"ref\":") &&
             bn_sb_append_json_str(&out, ref_buf) &&
             bn_sb_append(&out, ",\"role\":") &&
             bn_sb_append_json_str(&out, bn_uia_role(ctrl)) &&
             bn_sb_append(&out, ",\"nativeRole\":") &&
             bn_sb_append_json_str(&out, bn_uia_native_role(ctrl)) &&
             bn_sb_append(&out, ",\"name\":") &&
             bn_sb_append_json_str_n(&out, name, name_len);
        if (ok && aid_len > 0) {
            ok = bn_sb_append(&out, ",\"id\":") && bn_sb_append_json_str_n(&out, aid, aid_len);
        }
        if (ok) {
            BnStrBuf val_sb;
            bn_sb_init(&val_sb);
            if (bn_win_append_elem_value(e, true, &val_sb) && val_sb.len > 0) {
                ok = bn_sb_append(&out, ",\"value\":") && bn_sb_append_n(&out, val_sb.data, val_sb.len);
            }
            bn_sb_free(&val_sb);
        }
        if (ok && native && bn_win_edit_class(native)) {
            DWORD sel_a = 0, sel_b = 0;
            if (bn_win_edit_selection(host, native, &sel_a, &sel_b) == 0) {
                DWORD sel_len = sel_b >= sel_a ? sel_b - sel_a : 0;
                ok = bn_sb_append(&out, ",\"selection\":{\"start\":") &&
                     bn_sb_append_u64(&out, (uint64_t)sel_a) &&
                     bn_sb_append(&out, ",\"length\":") &&
                     bn_sb_append_u64(&out, (uint64_t)sel_len) &&
                     bn_sb_append_char(&out, '}');
            } else {
                bn_win_result_reset(host);
            }
        }
        ok = ok &&
             bn_sb_append(&out, ",\"rect\":") &&
             bn_win_append_rect_json(&out, rx, ry, rw, rh) &&
             bn_sb_append(&out, ",\"enabled\":") &&
             bn_sb_append(&out, enabled ? "true" : "false") &&
             bn_sb_append(&out, ",\"focused\":") &&
             bn_sb_append(&out, focused ? "true" : "false") &&
             bn_sb_append(&out, ",\"actions\":") &&
             bn_win_append_actions(e, native, &out) &&
             bn_sb_append_char(&out, '}');

        free(name);
        free(aid);
        IUIAutomationElement_Release(e);
    }
    free(found);

    if (!ok) {
        bn_sb_free(&out);
        return -1;
    }
    ok = bn_sb_append(&out, "],\"complete\":") &&
         bn_sb_append(&out, complete ? "true" : "false") &&
         bn_sb_append_char(&out, '}');
    if (!ok) {
        bn_sb_free(&out);
        return -1;
    }
    bn_sb_free(&host->result);
    host->result = out;
    return 0;
}

/* --- rects --- */

int32_t bn_win_cmd_rects(BnWinHost *host, const BnJsonVal *req) {
    const BnJsonVal *wid_val = bn_json_get(req, "windowId");
    if (!bn_json_is_str(wid_val) || wid_val->u.str.len == 0) {
        return bn_win_set_error(host, "bad_params", "windowId is required: the string the windows command gave");
    }
    const BnJsonVal *targets = bn_json_get(req, "targets");
    if (!bn_json_is_arr(targets)) {
        return bn_win_set_error(host, "bad_params", "targets is required: a list of targets");
    }
    const char *window_id = wid_val->u.str.ptr;

    HWND hwnd = NULL;
    int32_t rc = bn_win_require_window(host, window_id, &hwnd);
    if (rc != 0) return rc;

    BnStrBuf out;
    bn_sb_init(&out);
    bool ok = bn_sb_append(&out, "{\"t\":") &&
              bn_sb_append_f64_precise(&out, bn_win_now_ms()) &&
              bn_sb_append(&out, ",\"rects\":[");

    for (size_t i = 0; ok && i < targets->u.arr.len; i++) {
        if (i > 0) ok = bn_sb_append_char(&out, ',');
        BnTargetSpec spec;
        int32_t prc = bn_win_parse_target(host, &targets->u.arr.items[i], &spec);
        if (prc != 0) {
            bn_sb_free(&out);
            return prc;
        }
        IUIAutomationElement *e = NULL;
        int32_t rrc = bn_win_resolve(host, window_id, hwnd, &spec, &e);
        if (rrc == 0 && e) {
            RECT r = {0};
            if (SUCCEEDED(IUIAutomationElement_get_CurrentBoundingRectangle(e, &r))) {
                double rx = 0, ry = 0, rw = 0, rh = 0;
                bn_win_stage_rect(hwnd, r, &rx, &ry, &rw, &rh);
                ok = ok && bn_win_append_rect_json(&out, rx, ry, rw, rh);
            } else {
                ok = ok && bn_sb_append(&out, "null");
            }
            IUIAutomationElement_Release(e);
        } else {
            /* Unresolved targets yield null without failing rects. */
            bn_win_result_reset(host);
            ok = ok && bn_sb_append(&out, "null");
        }
    }

    double bx = 0, by = 0, bw = 0, bh = 0;
    bn_win_logical_bounds(hwnd, &bx, &by, &bw, &bh);
    bool min = bn_win_is_minimized(hwnd);
    ok = ok &&
         bn_sb_append(&out, "],\"bounds\":") &&
         bn_win_append_rect_json(&out, bx, by, bw, bh) &&
         bn_sb_append(&out, ",\"minimized\":") &&
         bn_sb_append(&out, min ? "true" : "false") &&
         bn_sb_append_char(&out, '}');
    if (!ok) {
        bn_sb_free(&out);
        return -1;
    }
    bn_sb_free(&host->result);
    host->result = out;
    return 0;
}

/* --- act helpers: state tree, route validation, diffs, effects --- */

typedef struct {
    char *raw_json;
    char *id;
    char *name;
    char *value_json;
} BnStateItem;

typedef struct {
    BnStateItem *items;
    size_t len;
} BnStateTree;

static void bn_state_tree_free(BnStateTree *t) {
    for (size_t i = 0; i < t->len; i++) {
        free(t->items[i].raw_json);
        free(t->items[i].id);
        free(t->items[i].name);
        free(t->items[i].value_json);
    }
    free(t->items);
    t->items = NULL;
    t->len = 0;
}

static bool bn_state_tree_eq(const BnStateTree *a, const BnStateTree *b) {
    if (a->len != b->len) return false;
    for (size_t i = 0; i < a->len; i++) {
        if (strcmp(a->items[i].raw_json, b->items[i].raw_json) != 0) return false;
    }
    return true;
}

static int32_t bn_win_capture_state_tree(BnWinHost *host, IUIAutomationElement *root, BnStateTree *out) {
    memset(out, 0, sizeof(*out));
    IUIAutomationCacheRequest *cache = NULL;
    int32_t rc = bn_win_value_cache(host, &cache);
    if (rc != 0) return rc;

    HRESULT hr = IUIAutomationCacheRequest_AddPattern(cache, UIA_ScrollPatternId);
    if (SUCCEEDED(hr)) hr = IUIAutomationCacheRequest_AddPattern(cache, UIA_SelectionItemPatternId);
    if (SUCCEEDED(hr)) hr = IUIAutomationCacheRequest_AddProperty(cache, UIA_ScrollHorizontalScrollPercentPropertyId);
    if (SUCCEEDED(hr)) hr = IUIAutomationCacheRequest_AddProperty(cache, UIA_ScrollVerticalScrollPercentPropertyId);
    if (SUCCEEDED(hr)) hr = IUIAutomationCacheRequest_AddProperty(cache, UIA_SelectionItemIsSelectedPropertyId);
    if (FAILED(hr)) {
        IUIAutomationCacheRequest_Release(cache);
        return bn_win_set_os_error(host, "state_tree cache", hr);
    }

    IUIAutomationCondition *cond = NULL;
    hr = IUIAutomation_CreateTrueCondition(host->uia, &cond);
    if (FAILED(hr) || !cond) {
        IUIAutomationCacheRequest_Release(cache);
        return bn_win_set_os_error(host, "CreateTrueCondition", hr);
    }

    IUIAutomationElementArray *all = NULL;
    hr = IUIAutomationElement_FindAllBuildCache(root, TreeScope_Subtree, cond, cache, &all);
    IUIAutomationCondition_Release(cond);
    IUIAutomationCacheRequest_Release(cache);
    if (FAILED(hr) || !all) return bn_win_set_os_error(host, "FindAllBuildCache", hr);

    int total = 0;
    hr = IUIAutomationElementArray_get_Length(all, &total);
    if (FAILED(hr)) {
        IUIAutomationElementArray_Release(all);
        return bn_win_set_os_error(host, "get_Length", hr);
    }
    if (total > BN_STATE_TREE_MAX_NODES) total = BN_STATE_TREE_MAX_NODES;
    if (total <= 0) {
        IUIAutomationElementArray_Release(all);
        return 0;
    }

    out->items = (BnStateItem *)calloc((size_t)total, sizeof(BnStateItem));
    if (!out->items) {
        IUIAutomationElementArray_Release(all);
        return -1;
    }

    for (int i = 0; i < total; i++) {
        IUIAutomationElement *e = NULL;
        hr = IUIAutomationElementArray_GetElement(all, i, &e);
        if (FAILED(hr) || !e) {
            bn_state_tree_free(out);
            IUIAutomationElementArray_Release(all);
            return bn_win_set_os_error(host, "GetElement", hr);
        }

        BSTR b_id = NULL, b_name = NULL;
        UIA_HWND u_native = NULL;
        HRESULT h_id = IUIAutomationElement_get_CachedAutomationId(e, &b_id);
        HRESULT h_name = IUIAutomationElement_get_CachedName(e, &b_name);
        HRESULT h_native = IUIAutomationElement_get_CachedNativeWindowHandle(e, &u_native);
        if (FAILED(h_id) || FAILED(h_name) || FAILED(h_native)) {
            if (b_id) SysFreeString(b_id);
            if (b_name) SysFreeString(b_name);
            IUIAutomationElement_Release(e);
            bn_state_tree_free(out);
            IUIAutomationElementArray_Release(all);
            HRESULT first_err = FAILED(h_id) ? h_id : (FAILED(h_name) ? h_name : h_native);
            return bn_win_set_os_error(host, "state_tree cached property", first_err);
        }

        char *id = NULL, *name = NULL;
        size_t id_len = 0, name_len = 0;
        bool ok = bn_win_bstr_to_utf8(b_id, &id, &id_len) &&
                  bn_win_bstr_to_utf8(b_name, &name, &name_len);
        if (b_id) SysFreeString(b_id);
        if (b_name) SysFreeString(b_name);

        BnStrBuf val_sb;
        bn_sb_init(&val_sb);
        if (!bn_win_append_elem_value(e, true, &val_sb) || val_sb.len == 0) {
            val_sb.len = 0;
            bn_sb_append(&val_sb, "null");
        }

        BnStrBuf row;
        bn_sb_init(&row);
        ok = ok &&
             bn_sb_append(&row, "{\"id\":") &&
             bn_sb_append_json_str_n(&row, id, id_len) &&
             bn_sb_append(&row, ",\"name\":") &&
             bn_sb_append_json_str_n(&row, name, name_len) &&
             bn_sb_append(&row, ",\"value\":") &&
             bn_sb_append_n(&row, val_sb.data, val_sb.len);

        IUIAutomationTextPattern *tp = NULL;
        if (ok && bn_win_get_cached_pattern(e, UIA_TextPatternId, &IID_IUIAutomationTextPattern, (void **)&tp)) {
            IUIAutomationTextRangeArray *sels = NULL;
            if (SUCCEEDED(IUIAutomationTextPattern_GetSelection(tp, &sels)) && sels) {
                int slen = 0;
                IUIAutomationTextRangeArray_get_Length(sels, &slen);
                ok = ok && bn_sb_append(&row, ",\"selection\":[");
                for (int j = 0; ok && j < slen; j++) {
                    IUIAutomationTextRange *tr = NULL;
                    if (SUCCEEDED(IUIAutomationTextRangeArray_GetElement(sels, j, &tr)) && tr) {
                        BSTR tb = NULL;
                        if (SUCCEEDED(IUIAutomationTextRange_GetText(tr, -1, &tb))) {
                            char *tu = NULL;
                            size_t tul = 0;
                            if (bn_win_bstr_to_utf8(tb, &tu, &tul)) {
                                if (j > 0) ok = ok && bn_sb_append_char(&row, ',');
                                ok = ok && bn_sb_append_json_str_n(&row, tu, tul);
                                free(tu);
                            }
                            if (tb) SysFreeString(tb);
                        }
                        IUIAutomationTextRange_Release(tr);
                    }
                }
                ok = ok && bn_sb_append_char(&row, ']');
                IUIAutomationTextRangeArray_Release(sels);
            }
            IUIAutomationTextPattern_Release(tp);
        }

        IUIAutomationScrollPattern *sp = NULL;
        if (ok && bn_win_get_cached_pattern(e, UIA_ScrollPatternId, &IID_IUIAutomationScrollPattern, (void **)&sp)) {
            double hp = 0.0, vp = 0.0;
            if (SUCCEEDED(IUIAutomationScrollPattern_get_CachedHorizontalScrollPercent(sp, &hp)) &&
                SUCCEEDED(IUIAutomationScrollPattern_get_CachedVerticalScrollPercent(sp, &vp))) {
                ok = ok &&
                     bn_sb_append(&row, ",\"scroll\":[") &&
                     bn_sb_append_f64_precise(&row, hp) &&
                     bn_sb_append_char(&row, ',') &&
                     bn_sb_append_f64_precise(&row, vp) &&
                     bn_sb_append_char(&row, ']');
            }
            IUIAutomationScrollPattern_Release(sp);
        }

        IUIAutomationSelectionItemPattern *sip = NULL;
        if (ok && bn_win_get_cached_pattern(e, UIA_SelectionItemPatternId, &IID_IUIAutomationSelectionItemPattern, (void **)&sip)) {
            BOOL selected = FALSE;
            if (SUCCEEDED(IUIAutomationSelectionItemPattern_get_CachedIsSelected(sip, &selected))) {
                ok = ok &&
                     bn_sb_append(&row, ",\"selected\":") &&
                     bn_sb_append(&row, selected ? "true" : "false");
            }
            IUIAutomationSelectionItemPattern_Release(sip);
        }

        HWND native = (HWND)(intptr_t)u_native;
        if (ok && native && bn_win_edit_class(native)) {
            char *ntext = NULL;
            size_t nlen = 0;
            DWORD sa = 0, sb_end = 0;
            rc = bn_win_edit_text(host, native, &ntext, &nlen);
            if (rc == 0) rc = bn_win_edit_selection(host, native, &sa, &sb_end);
            if (rc != 0) {
                free(ntext);
                bn_sb_free(&row);
                bn_sb_free(&val_sb);
                free(id);
                free(name);
                IUIAutomationElement_Release(e);
                bn_state_tree_free(out);
                IUIAutomationElementArray_Release(all);
                return rc;
            }
            ok = ok &&
                 bn_sb_append(&row, ",\"nativeText\":") &&
                 bn_sb_append_json_str_n(&row, ntext, nlen) &&
                 bn_sb_append(&row, ",\"nativeSelection\":[") &&
                 bn_sb_append_u64(&row, (uint64_t)sa) &&
                 bn_sb_append_char(&row, ',') &&
                 bn_sb_append_u64(&row, (uint64_t)sb_end) &&
                 bn_sb_append_char(&row, ']');
            free(ntext);
        }

        ok = ok && bn_sb_append_char(&row, '}');
        IUIAutomationElement_Release(e);

        if (!ok) {
            bn_sb_free(&row);
            bn_sb_free(&val_sb);
            free(id);
            free(name);
            bn_state_tree_free(out);
            IUIAutomationElementArray_Release(all);
            return -1;
        }

        out->items[out->len].raw_json = row.data;
        out->items[out->len].id = id;
        out->items[out->len].name = name;
        out->items[out->len].value_json = val_sb.data;
        out->len++;
    }

    IUIAutomationElementArray_Release(all);
    return 0;
}

typedef enum {
    BN_VERB_PRESS = 1,
    BN_VERB_TYPE = 2,
    BN_VERB_SET_VALUE = 3,
    BN_VERB_SELECT_ALL = 4,
    BN_VERB_MENU = 5,
    BN_VERB_SCROLL = 6,
    BN_VERB_INCREMENT = 7,
    BN_VERB_DECREMENT = 8,
    BN_VERB_SET_RANGE = 9
} BnVerbKind;

static const char *bn_verb_name(BnVerbKind v) {
    switch (v) {
        case BN_VERB_PRESS: return "press";
        case BN_VERB_TYPE: return "type";
        case BN_VERB_SET_VALUE: return "setValue";
        case BN_VERB_SELECT_ALL: return "selectAll";
        case BN_VERB_MENU: return "menu";
        case BN_VERB_SCROLL: return "scroll";
        case BN_VERB_INCREMENT: return "increment";
        case BN_VERB_DECREMENT: return "decrement";
        case BN_VERB_SET_RANGE: return "setRange";
    }
    return "unknown";
}

static bool bn_win_validate_route(BnVerbKind verb, bool to_visible, const char *route) {
    if (!route) return true;
    switch (verb) {
        case BN_VERB_TYPE: return strcmp(route, "EM_REPLACESEL") == 0;
        case BN_VERB_SET_VALUE: return strcmp(route, "WM_SETTEXT") == 0;
        case BN_VERB_SELECT_ALL:
            return strcmp(route, "EM_SETSEL") == 0 ||
                   strcmp(route, "UIA.TextPattern.DocumentRange.Select") == 0;
        case BN_VERB_PRESS:
            return strcmp(route, "UIA.Invoke") == 0 || strcmp(route, "UIA.Toggle") == 0;
        case BN_VERB_INCREMENT:
        case BN_VERB_DECREMENT:
        case BN_VERB_SET_RANGE:
            return strcmp(route, "UIA.RangeValue.SetValue") == 0;
        case BN_VERB_SCROLL:
            return to_visible
                ? strcmp(route, "UIA.ScrollItem.ScrollIntoView") == 0
                : strcmp(route, "UIA.Scroll.Scroll") == 0;
        case BN_VERB_MENU:
            return strcmp(route, "WM_COMMAND(GetMenu/GetMenuItemID)") == 0;
    }
    return false;
}

static enum ScrollAmount bn_scroll_amount(double delta) {
    if (delta == 0.0) return ScrollAmount_NoAmount;
    if (delta > 0.0) return delta >= 100.0 ? ScrollAmount_LargeIncrement : ScrollAmount_SmallIncrement;
    return delta <= -100.0 ? ScrollAmount_LargeDecrement : ScrollAmount_SmallDecrement;
}

static const char *bn_step_name(double delta) {
    return fabs(delta) >= 100.0 ? "a large step" : "a small step";
}

static void bn_trim_trailing_crlf(const char *s, size_t n, size_t *out_n) {
    while (n > 0 && (s[n - 1] == '\r' || s[n - 1] == '\n')) n--;
    *out_n = n;
}

static bool bn_values_equal(const BnJsonVal *a, const BnJsonVal *b) {
    if (bn_json_is_str(a) && bn_json_is_str(b)) {
        size_t al = 0, bl = 0;
        bn_trim_trailing_crlf(a->u.str.ptr, a->u.str.len, &al);
        bn_trim_trailing_crlf(b->u.str.ptr, b->u.str.len, &bl);
        return al == bl && (al == 0 || memcmp(a->u.str.ptr, b->u.str.ptr, al) == 0);
    }
    if (bn_json_is_null(a) && bn_json_is_null(b)) return true;
    return bn_json_eq(a, b);
}

static void bn_append_val_text60(BnStrBuf *sb, const BnJsonVal *v) {
    if (!v || v->type == BN_JSON_NULL) return;
    if (v->type == BN_JSON_STR) {
        bn_sb_append_utf8_take_chars(sb, v->u.str.ptr, v->u.str.len, 60);
        return;
    }
    bn_json_append_val(sb, v);
}

static void bn_append_state_val_text60(BnStrBuf *sb, const char *val_json) {
    if (!val_json || strcmp(val_json, "null") == 0) return;
    BnJsonVal parsed;
    if (bn_json_parse(val_json, strlen(val_json), &parsed, NULL)) {
        bn_append_val_text60(sb, &parsed);
        bn_json_free(&parsed);
    }
}

static void bn_append_first_change(BnStrBuf *sb, const BnStateTree *before, const BnStateTree *after) {
    size_t n = before->len < after->len ? before->len : after->len;
    for (size_t i = 0; i < n; i++) {
        const BnStateItem *x = &before->items[i];
        const BnStateItem *y = &after->items[i];
        if (strcmp(x->raw_json, y->raw_json) == 0) continue;
        if (strcmp(x->name, y->name) != 0) {
            bn_sb_append_char(sb, '"');
            bn_sb_append_utf8_take_chars(sb, x->name, strlen(x->name), 60);
            bn_sb_append(sb, "\" -> \"");
            bn_sb_append_utf8_take_chars(sb, y->name, strlen(y->name), 60);
            bn_sb_append_char(sb, '"');
            return;
        }
        if (strcmp(x->value_json, y->value_json) != 0) {
            if (x->id[0] != '\0') {
                bn_sb_append(sb, x->id);
            } else {
                bn_sb_append_char(sb, '"');
                bn_sb_append(sb, x->name);
                bn_sb_append_char(sb, '"');
            }
            bn_sb_append(sb, " \"");
            bn_append_state_val_text60(sb, x->value_json);
            bn_sb_append(sb, "\" -> \"");
            bn_append_state_val_text60(sb, y->value_json);
            bn_sb_append_char(sb, '"');
            return;
        }
        if (y->id[0] != '\0') {
            bn_sb_append(sb, y->id);
        } else {
            bn_sb_append_char(sb, '"');
            bn_sb_append(sb, y->name);
            bn_sb_append_char(sb, '"');
        }
        bn_sb_append(sb, " changed");
        return;
    }
    if (after->len > before->len) {
        bn_sb_append_u64(sb, (uint64_t)(after->len - before->len));
        bn_sb_append(sb, " new elements");
    } else {
        bn_sb_append_u64(sb, (uint64_t)(before->len - after->len));
        bn_sb_append(sb, " elements gone");
    }
}

static bool bn_win_selection_proof(
    BnWinHost *host,
    IUIAutomationElement *e,
    HWND hwnd,
    char **out_json,
    size_t *out_utf16_len
) {
    *out_json = NULL;
    *out_utf16_len = 0;

    UIA_HWND u_native = NULL;
    if (SUCCEEDED(IUIAutomationElement_get_CurrentNativeWindowHandle(e, &u_native))) {
        HWND native = (HWND)(intptr_t)u_native;
        if (bn_win_is_edit(native, hwnd)) {
            char *text = NULL;
            size_t tlen = 0;
            DWORD a = 0, b = 0;
            if (bn_win_edit_text(host, native, &text, &tlen) == 0 &&
                bn_win_edit_selection(host, native, &a, &b) == 0) {
                size_t u16 = bn_utf8_utf16_len(text, tlen);
                if (u16 > 0 && a == 0 && (size_t)b >= u16) {
                    BnStrBuf sb;
                    bn_sb_init(&sb);
                    bool ok = bn_sb_append(&sb, "{\"start\":") &&
                              bn_sb_append_u64(&sb, (uint64_t)a) &&
                              bn_sb_append(&sb, ",\"end\":") &&
                              bn_sb_append_u64(&sb, (uint64_t)b) &&
                              bn_sb_append(&sb, ",\"text\":") &&
                              bn_sb_append_json_str_n(&sb, text, tlen) &&
                              bn_sb_append_char(&sb, '}');
                    free(text);
                    if (ok) {
                        *out_json = sb.data;
                        *out_utf16_len = u16;
                        return true;
                    }
                    bn_sb_free(&sb);
                } else {
                    free(text);
                }
            } else {
                free(text);
                bn_win_result_reset(host);
            }
        }
    }

    IUIAutomationTextPattern *tp = NULL;
    if (!bn_win_get_current_pattern(e, UIA_TextPatternId, &IID_IUIAutomationTextPattern, (void **)&tp)) {
        return false;
    }
    IUIAutomationTextRange *doc = NULL;
    HRESULT hr = IUIAutomationTextPattern_get_DocumentRange(tp, &doc);
    if (FAILED(hr) || !doc) {
        IUIAutomationTextPattern_Release(tp);
        return false;
    }
    BSTR b_doc = NULL;
    hr = IUIAutomationTextRange_GetText(doc, -1, &b_doc);
    IUIAutomationTextRange_Release(doc);
    if (FAILED(hr)) {
        IUIAutomationTextPattern_Release(tp);
        return false;
    }
    char *doc_u8 = NULL;
    size_t doc_len = 0;
    bool ok_doc = bn_win_bstr_to_utf8(b_doc, &doc_u8, &doc_len);
    if (b_doc) SysFreeString(b_doc);

    IUIAutomationTextRangeArray *sels = NULL;
    hr = IUIAutomationTextPattern_GetSelection(tp, &sels);
    IUIAutomationTextPattern_Release(tp);
    if (!ok_doc || FAILED(hr) || !sels) {
        free(doc_u8);
        return false;
    }
    int slen = 0;
    IUIAutomationTextRangeArray_get_Length(sels, &slen);
    bool matched = false;
    if (slen == 1) {
        IUIAutomationTextRange *r0 = NULL;
        if (SUCCEEDED(IUIAutomationTextRangeArray_GetElement(sels, 0, &r0)) && r0) {
            BSTR b_sel = NULL;
            if (SUCCEEDED(IUIAutomationTextRange_GetText(r0, -1, &b_sel))) {
                char *sel_u8 = NULL;
                size_t sel_len = 0;
                if (bn_win_bstr_to_utf8(b_sel, &sel_u8, &sel_len)) {
                    if (doc_len > 0 && sel_len == doc_len && memcmp(sel_u8, doc_u8, doc_len) == 0) {
                        BnStrBuf sb;
                        bn_sb_init(&sb);
                        if (bn_sb_append(&sb, "{\"text\":") &&
                            bn_sb_append_json_str_n(&sb, sel_u8, sel_len) &&
                            bn_sb_append_char(&sb, '}')) {
                            *out_json = sb.data;
                            *out_utf16_len = bn_utf8_utf16_len(sel_u8, sel_len);
                            matched = true;
                        } else {
                            bn_sb_free(&sb);
                        }
                    }
                    free(sel_u8);
                }
                if (b_sel) SysFreeString(b_sel);
            }
            IUIAutomationTextRange_Release(r0);
        }
    }
    IUIAutomationTextRangeArray_Release(sels);
    free(doc_u8);
    return matched;
}

static bool bn_win_splice_utf16(
    const char *orig_u8,
    size_t orig_len,
    DWORD sel_a,
    DWORD sel_b,
    const char *ins_u8,
    size_t ins_len,
    char **out_u8,
    size_t *out_len
) {
    *out_u8 = NULL;
    if (out_len) *out_len = 0;
    wchar_t *w_orig = NULL, *w_ins = NULL;
    size_t w_orig_len = 0, w_ins_len = 0;
    if (!bn_win_utf8_to_wide(orig_u8, orig_len, &w_orig, &w_orig_len)) return false;
    if (!bn_win_utf8_to_wide(ins_u8, ins_len, &w_ins, &w_ins_len)) {
        free(w_orig);
        return false;
    }
    size_t a = (size_t)sel_a;
    size_t b = (size_t)sel_b;
    if (a > w_orig_len) a = w_orig_len;
    if (b > w_orig_len) b = w_orig_len;
    if (b < a) b = a;

    size_t total = a + w_ins_len + (w_orig_len - b);
    wchar_t *w_out = (wchar_t *)malloc((total + 1) * sizeof(wchar_t));
    if (!w_out) {
        free(w_orig);
        free(w_ins);
        return false;
    }
    if (a > 0) memcpy(w_out, w_orig, a * sizeof(wchar_t));
    if (w_ins_len > 0) memcpy(w_out + a, w_ins, w_ins_len * sizeof(wchar_t));
    if (w_orig_len > b) memcpy(w_out + a + w_ins_len, w_orig + b, (w_orig_len - b) * sizeof(wchar_t));
    w_out[total] = L'\0';
    free(w_orig);
    free(w_ins);
    bool ok = bn_win_wide_to_utf8(w_out, (int)total, out_u8, out_len);
    free(w_out);
    return ok;
}

/* --- act --- */

int32_t bn_win_cmd_act(BnWinHost *host, const BnJsonVal *req) {
    double start_ms = bn_win_qpc_ms();

    const BnJsonVal *wid_val = bn_json_get(req, "windowId");
    if (!bn_json_is_str(wid_val) || wid_val->u.str.len == 0) {
        return bn_win_set_error(host, "bad_params", "windowId is required: the string the windows command gave");
    }
    const char *window_id = wid_val->u.str.ptr;

    const BnJsonVal *verb_val = bn_json_get(req, "verb");
    if (!bn_json_is_str(verb_val)) {
        return bn_win_set_error(host, "bad_params", "verb is required");
    }
    const BnJsonVal *args = bn_json_get(req, "args");
    if (!bn_json_is_null(args) && !bn_json_is_obj(args)) {
        return bn_win_set_error(host, "bad_params", "args must be an object");
    }

    BnVerbKind verb = 0;
    const BnJsonVal *type_text_val = NULL;
    const BnJsonVal *set_value_val = NULL;
    const BnJsonVal *menu_path_val = NULL;
    double scroll_dx = 0.0, scroll_dy = 0.0;
    bool scroll_to_visible = false;
    double range_target_val = 0.0;

    if (bn_json_str_eq(verb_val, "press")) {
        verb = BN_VERB_PRESS;
    } else if (bn_json_str_eq(verb_val, "type")) {
        verb = BN_VERB_TYPE;
        type_text_val = bn_json_get(args, "text");
        if (!bn_json_is_str(type_text_val)) {
            return bn_win_set_error(host, "bad_params", "type needs args.text, a string");
        }
    } else if (bn_json_str_eq(verb_val, "setValue")) {
        verb = BN_VERB_SET_VALUE;
        set_value_val = bn_json_get(args, "value");
        if (!set_value_val) {
            return bn_win_set_error(host, "bad_params", "setValue needs args.value");
        }
    } else if (bn_json_str_eq(verb_val, "selectAll")) {
        verb = BN_VERB_SELECT_ALL;
    } else if (bn_json_str_eq(verb_val, "menu")) {
        verb = BN_VERB_MENU;
        menu_path_val = bn_json_get(args, "path");
        if (!bn_json_is_arr(menu_path_val) || menu_path_val->u.arr.len < 2) {
            return bn_win_set_error(host, "bad_params", "menu args.path names a menu and an item, at least two labels");
        }
        for (size_t i = 0; i < menu_path_val->u.arr.len; i++) {
            if (!bn_json_is_str(&menu_path_val->u.arr.items[i])) {
                return bn_win_set_error(host, "bad_params", "menu args.path must hold strings");
            }
        }
    } else if (bn_json_str_eq(verb_val, "scroll")) {
        verb = BN_VERB_SCROLL;
        const BnJsonVal *j_tv = bn_json_get(args, "toVisible");
        if (bn_json_is_bool(j_tv)) scroll_to_visible = j_tv->u.b;
        const BnJsonVal *j_dx = bn_json_get(args, "dx");
        const BnJsonVal *j_dy = bn_json_get(args, "dy");
        if (!bn_json_is_null(j_dx) && !bn_json_as_f64(j_dx, &scroll_dx)) {
            return bn_win_set_error(host, "bad_params", "args.dx must be a number");
        }
        if (!bn_json_is_null(j_dy) && !bn_json_as_f64(j_dy, &scroll_dy)) {
            return bn_win_set_error(host, "bad_params", "args.dy must be a number");
        }
        if (!scroll_to_visible && scroll_dx == 0.0 && scroll_dy == 0.0) {
            return bn_win_set_error(host, "bad_params", "scroll needs args.dx or args.dy, or args.toVisible: true");
        }
    } else if (bn_json_str_eq(verb_val, "increment")) {
        verb = BN_VERB_INCREMENT;
    } else if (bn_json_str_eq(verb_val, "decrement")) {
        verb = BN_VERB_DECREMENT;
    } else if (bn_json_str_eq(verb_val, "setRange")) {
        verb = BN_VERB_SET_RANGE;
        const BnJsonVal *j_rv = bn_json_get(args, "value");
        if (!bn_json_as_f64(j_rv, &range_target_val)) {
            return bn_win_set_error(host, "bad_params", "setRange needs args.value, a number");
        }
    } else {
        return bn_win_set_error_fmt(
            host,
            "unknown_verb",
            "No verb \"%s\": use press, type, setValue, selectAll, menu, scroll, increment, decrement or setRange.",
            verb_val->u.str.ptr
        );
    }

    const BnJsonVal *req_route_val = bn_json_get(req, "route");
    if (bn_json_is_null(req_route_val)) req_route_val = bn_json_get(args, "route");
    const char *req_route = NULL;
    if (!bn_json_is_null(req_route_val)) {
        if (!bn_json_is_str(req_route_val)) {
            return bn_win_set_error(host, "bad_params", "route must be a string");
        }
        req_route = req_route_val->u.str.ptr;
    }
    if (!bn_win_validate_route(verb, scroll_to_visible, req_route)) {
        return bn_win_set_error_fmt(
            host,
            "bad_params",
            "No Windows route \"%s\" for %s: drop args.route or name a supported route.",
            req_route,
            bn_verb_name(verb)
        );
    }

    uint64_t verify_ms = BN_DEFAULT_VERIFY_MS;
    const BnJsonVal *v_ms = bn_json_get(req, "verifyMs");
    if (bn_json_is_null(v_ms)) v_ms = bn_json_get(args, "verifyMs");
    if (!bn_json_is_null(v_ms) && !bn_json_as_u64(v_ms, &verify_ms)) {
        return bn_win_set_error(host, "bad_params", "verifyMs must be a non-negative integer");
    }

    const BnJsonVal *target_val = bn_json_get(req, "target");
    bool has_target = !bn_json_is_null(target_val);
    if (!has_target && verb != BN_VERB_MENU) {
        return bn_win_set_error_fmt(host, "bad_params", "%s needs a target", bn_verb_name(verb));
    }

    HWND hwnd = NULL;
    int32_t rc = bn_win_require_window(host, window_id, &hwnd);
    if (rc != 0) return rc;

    IUIAutomationElement *elem = NULL;
    if (has_target) {
        BnTargetSpec spec;
        rc = bn_win_parse_target(host, target_val, &spec);
        if (rc != 0) return rc;
        rc = bn_win_resolve(host, window_id, hwnd, &spec, &elem);
        if (rc != 0) return rc;
    }

    BnWinGuard before_guard;
    bn_win_capture_guard(&before_guard);

    bool use_tree = (verb == BN_VERB_PRESS || verb == BN_VERB_SELECT_ALL ||
                     verb == BN_VERB_MENU || (verb == BN_VERB_SCROLL && scroll_to_visible));
    IUIAutomationElement *tree_root = NULL;
    BnStateTree before_tree = {0};
    BnStateTree after_tree = {0};
    IUIAutomationScrollPattern *scroll_pat = NULL;
    double scroll_at[2] = {0.0, 0.0};
    double scroll_cur[2] = {0.0, 0.0};
    bool has_scroll_after = false;

    BnJsonVal old_val = {0};
    bool has_old = false;
    BnJsonVal expected_val = {0};
    bool has_expected = false;
    BnJsonVal observed_val = {0};
    bool has_observed = false;
    char *expected_str_alloc = NULL;
    char *proof_json = NULL;
    size_t proof_utf16_len = 0;

    if (use_tree) {
        rc = bn_win_root_elem(host, hwnd, &tree_root);
        if (rc == 0) rc = bn_win_capture_state_tree(host, tree_root, &before_tree);
        if (rc != 0) goto cleanup;
    }

    HWND native = NULL;
    bool is_edit = false;
    CONTROLTYPEID control = UIA_WindowControlTypeId;
    if (elem) {
        BOOL enabled = FALSE;
        HRESULT hr = IUIAutomationElement_get_CurrentIsEnabled(elem, &enabled);
        if (FAILED(hr)) {
            rc = bn_win_set_os_error(host, "get_CurrentIsEnabled", hr);
            goto cleanup;
        }
        if (!enabled) {
            rc = bn_win_set_error(host, "disabled", "Enable the target before acting on it.");
            goto cleanup;
        }
        UIA_HWND u_native = NULL;
        hr = IUIAutomationElement_get_CurrentNativeWindowHandle(elem, &u_native);
        if (FAILED(hr)) {
            rc = bn_win_set_os_error(host, "get_CurrentNativeWindowHandle", hr);
            goto cleanup;
        }
        native = (HWND)(intptr_t)u_native;
        is_edit = bn_win_is_edit(native, hwnd);
        hr = IUIAutomationElement_get_CurrentControlType(elem, &control);
        if (FAILED(hr)) {
            rc = bn_win_set_os_error(host, "get_CurrentControlType", hr);
            goto cleanup;
        }
    }

    const char *route = NULL;
    switch (verb) {
        case BN_VERB_TYPE:
            if (!is_edit) {
                rc = bn_win_set_no_safe_route(
                    host,
                    "This element is not a native Edit or RichEdit control, and UIA ValuePattern writes have no measured background route"
                );
                goto cleanup;
            }
            route = "EM_REPLACESEL";
            break;
        case BN_VERB_SET_VALUE:
            if (!is_edit) {
                rc = bn_win_set_no_safe_route(
                    host,
                    "This element is not a native Edit or RichEdit control, and UIA ValuePattern writes have no measured background route"
                );
                goto cleanup;
            }
            route = "WM_SETTEXT";
            break;
        case BN_VERB_SELECT_ALL:
            route = is_edit ? "EM_SETSEL" : "UIA.TextPattern.DocumentRange.Select";
            break;
        case BN_VERB_PRESS:
            if (control == UIA_CheckBoxControlTypeId) {
                route = "UIA.Toggle";
            } else if (control == UIA_ButtonControlTypeId) {
                route = "UIA.Invoke";
            } else {
                rc = bn_win_set_no_safe_route(
                    host,
                    "Only buttons (UIA Invoke) and checkboxes (UIA Toggle) have a measured background press"
                );
                goto cleanup;
            }
            break;
        case BN_VERB_INCREMENT:
        case BN_VERB_DECREMENT:
        case BN_VERB_SET_RANGE:
            route = "UIA.RangeValue.SetValue";
            break;
        case BN_VERB_SCROLL:
            route = scroll_to_visible ? "UIA.ScrollItem.ScrollIntoView" : "UIA.Scroll.Scroll";
            break;
        case BN_VERB_MENU:
            route = "WM_COMMAND(GetMenu/GetMenuItemID)";
            break;
    }

    if (req_route && strcmp(req_route, route) != 0) {
        rc = bn_win_set_error_fmt(
            host,
            "bad_params",
            "%s on this element has one route on Windows, %s: drop args.route or name that one.",
            bn_verb_name(verb),
            route
        );
        goto cleanup;
    }

    switch (verb) {
        case BN_VERB_TYPE: {
            char *cur_text = NULL;
            size_t cur_len = 0;
            rc = bn_win_edit_text(host, native, &cur_text, &cur_len);
            if (rc != 0) goto cleanup;
            DWORD sa = 0, sb_end = 0;
            rc = bn_win_edit_selection(host, native, &sa, &sb_end);
            if (rc != 0) {
                free(cur_text);
                goto cleanup;
            }
            old_val.type = BN_JSON_STR;
            old_val.u.str.ptr = cur_text;
            old_val.u.str.len = cur_len;
            has_old = true;

            size_t exp_len = 0;
            if (!bn_win_splice_utf16(
                    cur_text, cur_len, sa, sb_end,
                    type_text_val->u.str.ptr, type_text_val->u.str.len,
                    &expected_str_alloc, &exp_len)) {
                rc = -1;
                goto cleanup;
            }
            expected_val.type = BN_JSON_STR;
            expected_val.u.str.ptr = expected_str_alloc;
            expected_val.u.str.len = exp_len;
            expected_str_alloc = NULL;
            has_expected = true;

            rc = bn_win_send_text(host, native, BN_EM_REPLACESEL, 1, type_text_val);
            if (rc != 0) goto cleanup;
            break;
        }
        case BN_VERB_SET_VALUE: {
            if (!bn_json_is_str(set_value_val)) {
                rc = bn_win_set_error(host, "bad_params", "setValue on a Windows text field takes a string value.");
                goto cleanup;
            }
            has_old = bn_win_read_elem_value_json(elem, false, &old_val, NULL);
            expected_str_alloc = bn_win_dup_n(set_value_val->u.str.ptr, set_value_val->u.str.len);
            if (!expected_str_alloc) {
                rc = -1;
                goto cleanup;
            }
            expected_val.type = BN_JSON_STR;
            expected_val.u.str.ptr = expected_str_alloc;
            expected_val.u.str.len = set_value_val->u.str.len;
            expected_str_alloc = NULL;
            has_expected = true;

            rc = bn_win_send_text(host, native, BN_WM_SETTEXT, 0, set_value_val);
            if (rc != 0) goto cleanup;
            break;
        }
        case BN_VERB_SELECT_ALL: {
            if (is_edit) {
                rc = bn_win_send_msg_timeout(host, native, BN_EM_SETSEL, 0, -1, NULL);
                if (rc != 0) goto cleanup;
            } else {
                IUIAutomationTextPattern *tp = NULL;
                if (!bn_win_get_current_pattern(elem, UIA_TextPatternId, &IID_IUIAutomationTextPattern, (void **)&tp)) {
                    rc = bn_win_set_no_safe_route(host, "This element has neither an Edit control nor a UIA TextPattern");
                    goto cleanup;
                }
                IUIAutomationTextRange *doc = NULL;
                HRESULT hr = IUIAutomationTextPattern_get_DocumentRange(tp, &doc);
                IUIAutomationTextPattern_Release(tp);
                if (FAILED(hr) || !doc) {
                    rc = bn_win_set_os_error(host, "get_DocumentRange", hr);
                    goto cleanup;
                }
                hr = IUIAutomationTextRange_Select(doc);
                IUIAutomationTextRange_Release(doc);
                if (FAILED(hr)) {
                    rc = bn_win_set_os_error(host, "Select", hr);
                    goto cleanup;
                }
            }
            break;
        }
        case BN_VERB_PRESS: {
            if (strcmp(route, "UIA.Toggle") == 0) {
                IUIAutomationTogglePattern *tog = NULL;
                if (!bn_win_get_current_pattern(elem, UIA_TogglePatternId, &IID_IUIAutomationTogglePattern, (void **)&tog)) {
                    rc = bn_win_set_no_safe_route(host, "This checkbox has no UIA TogglePattern");
                    goto cleanup;
                }
                HRESULT hr = IUIAutomationTogglePattern_Toggle(tog);
                IUIAutomationTogglePattern_Release(tog);
                if (FAILED(hr)) {
                    rc = bn_win_set_os_error(host, "Toggle", hr);
                    goto cleanup;
                }
            } else {
                if (!host->uia2) {
                    rc = bn_win_set_no_safe_route(host, "UI Automation would move focus to the button (AutoSetFocus could not be disabled)");
                    goto cleanup;
                }
                HRESULT hr = IUIAutomation2_put_AutoSetFocus(host->uia2, FALSE);
                if (FAILED(hr)) {
                    rc = bn_win_set_os_error(host, "put_AutoSetFocus", hr);
                    goto cleanup;
                }
                BOOL asf = TRUE;
                hr = IUIAutomation2_get_AutoSetFocus(host->uia2, &asf);
                if (FAILED(hr)) {
                    rc = bn_win_set_os_error(host, "get_AutoSetFocus", hr);
                    goto cleanup;
                }
                if (asf) {
                    rc = bn_win_set_no_safe_route(host, "UI Automation would move focus to the button (AutoSetFocus stayed on)");
                    goto cleanup;
                }
                IUIAutomationInvokePattern *inv = NULL;
                if (!bn_win_get_current_pattern(elem, UIA_InvokePatternId, &IID_IUIAutomationInvokePattern, (void **)&inv)) {
                    rc = bn_win_set_no_safe_route(host, "This button has no UIA InvokePattern");
                    goto cleanup;
                }
                hr = IUIAutomationInvokePattern_Invoke(inv);
                IUIAutomationInvokePattern_Release(inv);
                if (FAILED(hr)) {
                    rc = bn_win_set_os_error(host, "Invoke", hr);
                    goto cleanup;
                }
            }
            break;
        }
        case BN_VERB_INCREMENT:
        case BN_VERB_DECREMENT:
        case BN_VERB_SET_RANGE: {
            IUIAutomationRangeValuePattern *rp = NULL;
            if (!bn_win_get_current_pattern(elem, UIA_RangeValuePatternId, &IID_IUIAutomationRangeValuePattern, (void **)&rp)) {
                rc = bn_win_set_no_safe_route(host, "This element has no UIA RangeValuePattern");
                goto cleanup;
            }
            BOOL ro = FALSE;
            double cur = 0.0, small_step = 0.0, mn = 0.0, mx = 0.0;
            HRESULT hr = IUIAutomationRangeValuePattern_get_CurrentIsReadOnly(rp, &ro);
            if (SUCCEEDED(hr) && ro) {
                IUIAutomationRangeValuePattern_Release(rp);
                rc = bn_win_set_no_safe_route(host, "This element's UIA RangeValue is read-only");
                goto cleanup;
            }
            if (SUCCEEDED(hr)) hr = IUIAutomationRangeValuePattern_get_CurrentValue(rp, &cur);
            if (SUCCEEDED(hr)) hr = IUIAutomationRangeValuePattern_get_CurrentSmallChange(rp, &small_step);
            if (SUCCEEDED(hr)) hr = IUIAutomationRangeValuePattern_get_CurrentMinimum(rp, &mn);
            if (SUCCEEDED(hr)) hr = IUIAutomationRangeValuePattern_get_CurrentMaximum(rp, &mx);
            if (FAILED(hr)) {
                IUIAutomationRangeValuePattern_Release(rp);
                rc = bn_win_set_os_error(host, "RangeValue read", hr);
                goto cleanup;
            }
            double val = (verb == BN_VERB_SET_RANGE) ? range_target_val
                       : (verb == BN_VERB_INCREMENT) ? (cur + small_step)
                                                     : (cur - small_step);
            if (!isfinite(val) || val < mn || val > mx) {
                IUIAutomationRangeValuePattern_Release(rp);
                rc = bn_win_set_error(host, "out_of_range", "Choose a value within the target's minimum and maximum.");
                goto cleanup;
            }
            hr = IUIAutomationRangeValuePattern_SetValue(rp, val);
            IUIAutomationRangeValuePattern_Release(rp);
            if (FAILED(hr)) {
                rc = bn_win_set_os_error(host, "RangeValue.SetValue", hr);
                goto cleanup;
            }
            old_val.type = BN_JSON_NUM;
            old_val.u.num.f64 = cur;
            old_val.u.num.is_int = false;
            has_old = true;
            expected_val.type = BN_JSON_NUM;
            expected_val.u.num.f64 = val;
            expected_val.u.num.is_int = false;
            has_expected = true;
            break;
        }
        case BN_VERB_SCROLL: {
            if (scroll_to_visible) {
                IUIAutomationScrollItemPattern *sip = NULL;
                if (!bn_win_get_current_pattern(elem, UIA_ScrollItemPatternId, &IID_IUIAutomationScrollItemPattern, (void **)&sip)) {
                    rc = bn_win_set_no_safe_route(host, "This element has no UIA ScrollItemPattern");
                    goto cleanup;
                }
                HRESULT hr = IUIAutomationScrollItemPattern_ScrollIntoView(sip);
                IUIAutomationScrollItemPattern_Release(sip);
                if (FAILED(hr)) {
                    rc = bn_win_set_os_error(host, "ScrollIntoView", hr);
                    goto cleanup;
                }
            } else {
                if (!bn_win_get_current_pattern(elem, UIA_ScrollPatternId, &IID_IUIAutomationScrollPattern, (void **)&scroll_pat)) {
                    rc = bn_win_set_no_safe_route(host, "This element has no UIA ScrollPattern");
                    goto cleanup;
                }
                HRESULT hr = IUIAutomationScrollPattern_get_CurrentHorizontalScrollPercent(scroll_pat, &scroll_at[0]);
                if (SUCCEEDED(hr)) hr = IUIAutomationScrollPattern_get_CurrentVerticalScrollPercent(scroll_pat, &scroll_at[1]);
                if (FAILED(hr)) {
                    rc = bn_win_set_os_error(host, "get_CurrentScrollPercent", hr);
                    goto cleanup;
                }
                hr = IUIAutomationScrollPattern_Scroll(scroll_pat, bn_scroll_amount(scroll_dx), bn_scroll_amount(scroll_dy));
                if (FAILED(hr)) {
                    rc = bn_win_set_os_error(host, "Scroll", hr);
                    goto cleanup;
                }
            }
            break;
        }
        case BN_VERB_MENU: {
            UINT cmd_id = 0;
            rc = bn_win_menu_command(host, hwnd, menu_path_val, &cmd_id);
            if (rc != 0) goto cleanup;
            rc = bn_win_send_msg_timeout(host, hwnd, BN_WM_COMMAND, (WPARAM)cmd_id, 0, NULL);
            if (rc != 0) goto cleanup;
            break;
        }
    }

    /* Poll read-back until observed change or verifyMs deadline. */
    double deadline_ms = bn_win_qpc_ms() + (double)verify_ms;
    bool changed = false;
    if (use_tree) {
        rc = bn_win_capture_state_tree(host, tree_root, &after_tree);
        if (rc != 0) goto cleanup;
        while (bn_state_tree_eq(&before_tree, &after_tree) && bn_win_qpc_ms() < deadline_ms) {
            Sleep(25);
            bn_state_tree_free(&after_tree);
            rc = bn_win_capture_state_tree(host, tree_root, &after_tree);
            if (rc != 0) goto cleanup;
        }
        if (elem) has_observed = bn_win_read_elem_value_json(elem, false, &observed_val, NULL);
        changed = !bn_state_tree_eq(&before_tree, &after_tree);
    } else if (scroll_pat) {
        for (;;) {
            double h_now = 0.0, v_now = 0.0;
            if (SUCCEEDED(IUIAutomationScrollPattern_get_CurrentHorizontalScrollPercent(scroll_pat, &h_now)) &&
                SUCCEEDED(IUIAutomationScrollPattern_get_CurrentVerticalScrollPercent(scroll_pat, &v_now))) {
                scroll_cur[0] = h_now;
                scroll_cur[1] = v_now;
                has_scroll_after = true;
                if (fabs(h_now - scroll_at[0]) > 1e-4 || fabs(v_now - scroll_at[1]) > 1e-4) {
                    changed = true;
                    break;
                }
            }
            if (bn_win_qpc_ms() >= deadline_ms) break;
            Sleep(12);
        }
    } else {
        for (;;) {
            bn_json_free(&observed_val);
            has_observed = elem ? bn_win_read_elem_value_json(elem, false, &observed_val, NULL) : false;
            const BnJsonVal *oa = has_old ? &old_val : NULL;
            const BnJsonVal *ob = has_observed ? &observed_val : NULL;
            bool diff = !bn_values_equal(oa, ob);
            bool matches = !has_expected || bn_values_equal(&expected_val, ob);
            if (diff && matches) {
                changed = true;
                break;
            }
            if (bn_win_qpc_ms() >= deadline_ms) {
                changed = diff && matches;
                break;
            }
            Sleep(12);
        }
    }

    BnWinGuard after_guard;
    bn_win_capture_guard(&after_guard);
    if (!bn_win_guard_eq(&before_guard, &after_guard)) {
        rc = bn_win_set_error(
            host,
            "disturbance",
            "Foreground, focus, pointer or input state changed during the action: stop using this route and record in isolated mode."
        );
        goto cleanup;
    }

    bool expected_matches = !has_expected || bn_values_equal(&expected_val, has_observed ? &observed_val : NULL);
    bool has_proof = false;
    if (verb == BN_VERB_SELECT_ALL && elem) {
        has_proof = bn_win_selection_proof(host, elem, hwnd, &proof_json, &proof_utf16_len);
    }
    if (!changed || !expected_matches || (verb == BN_VERB_SELECT_ALL && !has_proof)) {
        rc = bn_win_set_error_fmt(
            host,
            "no_effect",
            "%s reported success but the read-back did not show the effect: this app ignores that route here, so the step can't run in the background.",
            route
        );
        goto cleanup;
    }

    BnStrBuf eff;
    bn_sb_init(&eff);
    switch (verb) {
        case BN_VERB_TYPE: {
            size_t u16 = (has_observed && bn_json_is_str(&observed_val))
                ? bn_utf8_utf16_len(observed_val.u.str.ptr, observed_val.u.str.len)
                : 0;
            bn_sb_append_char(&eff, '"');
            bn_sb_append_n(&eff, type_text_val->u.str.ptr, type_text_val->u.str.len);
            bn_sb_append(&eff, "\" inserted, text now ");
            bn_sb_append_u64(&eff, (uint64_t)u16);
            bn_sb_append(&eff, " characters");
            break;
        }
        case BN_VERB_SET_VALUE:
        case BN_VERB_INCREMENT:
        case BN_VERB_DECREMENT:
        case BN_VERB_SET_RANGE:
            bn_sb_append(&eff, "value \"");
            bn_append_val_text60(&eff, has_old ? &old_val : NULL);
            bn_sb_append(&eff, "\" -> \"");
            bn_append_val_text60(&eff, has_observed ? &observed_val : NULL);
            bn_sb_append_char(&eff, '"');
            break;
        case BN_VERB_SELECT_ALL:
            bn_sb_append(&eff, "selected all ");
            bn_sb_append_u64(&eff, (uint64_t)proof_utf16_len);
            bn_sb_append(&eff, " characters");
            break;
        case BN_VERB_SCROLL:
            if (scroll_to_visible) {
                bn_sb_append(&eff, "scrolled into view: ");
                bn_append_first_change(&eff, &before_tree, &after_tree);
            } else if (has_scroll_after) {
                bn_sb_append(&eff, "scrolled ");
                bool need_comma = false;
                if (scroll_dy != 0.0) {
                    bn_sb_append(&eff, scroll_dy > 0.0 ? "down " : "up ");
                    bn_sb_append(&eff, bn_step_name(scroll_dy));
                    bn_sb_append(&eff, ": vertical ");
                    bn_sb_append_f64_1dp(&eff, scroll_at[1]);
                    bn_sb_append(&eff, "% -> ");
                    bn_sb_append_f64_1dp(&eff, scroll_cur[1]);
                    bn_sb_append_char(&eff, '%');
                    need_comma = true;
                }
                if (scroll_dx != 0.0) {
                    if (need_comma) bn_sb_append(&eff, ", ");
                    bn_sb_append(&eff, scroll_dx > 0.0 ? "right " : "left ");
                    bn_sb_append(&eff, bn_step_name(scroll_dx));
                    bn_sb_append(&eff, ": horizontal ");
                    bn_sb_append_f64_1dp(&eff, scroll_at[0]);
                    bn_sb_append(&eff, "% -> ");
                    bn_sb_append_f64_1dp(&eff, scroll_cur[0]);
                    bn_sb_append_char(&eff, '%');
                }
            } else {
                bn_sb_append(&eff, "scrolled: ");
                bn_append_first_change(&eff, &before_tree, &after_tree);
            }
            break;
        case BN_VERB_PRESS:
        case BN_VERB_MENU:
            bn_append_first_change(&eff, &before_tree, &after_tree);
            break;
    }

    double elapsed = round((bn_win_qpc_ms() - start_ms) * 10.0) / 10.0;
    BnStrBuf *sb = &host->result;
    bn_win_result_reset(host);
    bool ok = bn_sb_append(sb, "{\"route\":") &&
              bn_sb_append_json_str(sb, route) &&
              bn_sb_append(sb, ",\"ms\":") &&
              bn_sb_append_f64_precise(sb, elapsed) &&
              bn_sb_append(sb, ",\"verified\":true,\"effect\":") &&
              bn_sb_append_json_str_n(sb, eff.data ? eff.data : "", eff.len) &&
              bn_sb_append(sb, ",\"state\":{\"value\":") &&
              (has_observed ? bn_json_append_val(sb, &observed_val) : bn_sb_append(sb, "null")) &&
              bn_sb_append(sb, ",\"selection\":") &&
              (proof_json ? bn_sb_append(sb, proof_json) : bn_sb_append(sb, "null")) &&
              bn_sb_append(sb, ",\"changes\":[");
    size_t diff_count = 0;
    for (size_t i = 0; ok && i < after_tree.len; i++) {
        bool same = (i < before_tree.len) &&
                    (strcmp(before_tree.items[i].raw_json, after_tree.items[i].raw_json) == 0);
        if (same) continue;
        if (diff_count > 0) ok = ok && bn_sb_append_char(sb, ',');
        ok = ok &&
             bn_sb_append(sb, "{\"index\":") &&
             bn_sb_append_u64(&host->result, (uint64_t)i) &&
             bn_sb_append(sb, ",\"before\":") &&
             (i < before_tree.len ? bn_sb_append(sb, before_tree.items[i].raw_json) : bn_sb_append(sb, "null")) &&
             bn_sb_append(sb, ",\"after\":") &&
             bn_sb_append(sb, after_tree.items[i].raw_json) &&
             bn_sb_append_char(sb, '}');
        diff_count++;
    }
    ok = ok && bn_sb_append(sb, "]}}");
    bn_sb_free(&eff);
    rc = ok ? 0 : -1;

cleanup:
    free(proof_json);
    free(expected_str_alloc);
    bn_json_free(&old_val);
    bn_json_free(&expected_val);
    bn_json_free(&observed_val);
    bn_state_tree_free(&before_tree);
    bn_state_tree_free(&after_tree);
    if (scroll_pat) IUIAutomationScrollPattern_Release(scroll_pat);
    if (tree_root) IUIAutomationElement_Release(tree_root);
    if (elem) IUIAutomationElement_Release(elem);
    return rc;
}

#endif /* _WIN32 */
