#include "bn_win_internal.h"

#ifdef _WIN32

char *bn_win_dup_n(const char *s, size_t n) {
    char *p = (char *)malloc(n + 1);
    if (!p) return NULL;
    if (n > 0 && s) memcpy(p, s, n);
    p[n] = '\0';
    return p;
}

char *bn_win_dup(const char *s) {
    return s ? bn_win_dup_n(s, strlen(s)) : bn_win_dup_n("", 0);
}

void bn_win_result_reset(BnWinHost *host) {
    host->result.len = 0;
    if (host->result.data) host->result.data[0] = '\0';
}

int32_t bn_win_set_error(BnWinHost *host, const char *code, const char *message) {
    if (!bn_json_build_error(&host->result, code, message)) return -1;
    return 1;
}

int32_t bn_win_set_error_fmt(BnWinHost *host, const char *code, const char *fmt, ...) {
    char stack_buf[512];
    va_list ap, ap2;
    va_start(ap, fmt);
    va_copy(ap2, ap);
    int needed = vsnprintf(stack_buf, sizeof(stack_buf), fmt, ap);
    va_end(ap);
    if (needed < 0) {
        va_end(ap2);
        return bn_win_set_error(host, code, "Internal formatting error.");
    }
    if ((size_t)needed < sizeof(stack_buf)) {
        va_end(ap2);
        return bn_win_set_error(host, code, stack_buf);
    }
    char *heap_buf = (char *)malloc((size_t)needed + 1);
    if (!heap_buf) {
        va_end(ap2);
        return -1;
    }
    vsnprintf(heap_buf, (size_t)needed + 1, fmt, ap2);
    va_end(ap2);
    int32_t rc = bn_win_set_error(host, code, heap_buf);
    free(heap_buf);
    return rc;
}

int32_t bn_win_set_os_error(BnWinHost *host, const char *context, HRESULT hr) {
    return bn_win_set_error_fmt(
        host,
        "os_error",
        "A Windows call failed (%s: 0x%08lx): check that the target window is responsive and accessible at the same integrity level.",
        context ? context : "API",
        (unsigned long)hr
    );
}

int32_t bn_win_set_no_safe_route(BnWinHost *host, const char *what) {
    return bn_win_set_error_fmt(
        host,
        "no_safe_route",
        "%s, and there is no fallback to real input in your session: record this step in isolated mode (a VM) instead.",
        what ? what : "This verb has no safe background route"
    );
}

int32_t bn_win_set_screen_locked(BnWinHost *host) {
    return bn_win_set_error(
        host,
        "screen_locked",
        "The workstation is locked, and Windows shows the lock screen instead of the desktop: unlock it, or record in isolated mode."
    );
}

double bn_win_now_ms(void) {
    FILETIME ft;
    GetSystemTimePreciseAsFileTime(&ft);
    ULARGE_INTEGER ui;
    ui.LowPart = ft.dwLowDateTime;
    ui.HighPart = ft.dwHighDateTime;
    /* FILETIME epoch 1601-01-01 to Unix epoch 1970-01-01 is 11644473600 seconds. */
    return ((double)ui.QuadPart / 10000.0) - 11644473600000.0;
}

double bn_win_qpc_ms(void) {
    static LARGE_INTEGER freq = {0};
    if (freq.QuadPart == 0) {
        QueryPerformanceFrequency(&freq);
    }
    LARGE_INTEGER now;
    QueryPerformanceCounter(&now);
    if (freq.QuadPart <= 0) return 0.0;
    return (double)now.QuadPart * 1000.0 / (double)freq.QuadPart;
}

bool bn_win_utf8_to_wide(const char *s, size_t len, wchar_t **out, size_t *out_len) {
    *out = NULL;
    if (out_len) *out_len = 0;
    if (len == 0) {
        wchar_t *empty = (wchar_t *)calloc(1, sizeof(wchar_t));
        if (!empty) return false;
        *out = empty;
        return true;
    }
    if (len > (size_t)INT_MAX) return false;
    int needed = MultiByteToWideChar(CP_UTF8, 0, s, (int)len, NULL, 0);
    if (needed <= 0) return false;
    wchar_t *buf = (wchar_t *)malloc(((size_t)needed + 1) * sizeof(wchar_t));
    if (!buf) return false;
    int written = MultiByteToWideChar(CP_UTF8, 0, s, (int)len, buf, needed);
    if (written <= 0) {
        free(buf);
        return false;
    }
    buf[written] = L'\0';
    *out = buf;
    if (out_len) *out_len = (size_t)written;
    return true;
}

bool bn_win_wide_to_utf8(const wchar_t *w, int wlen, char **out, size_t *out_len) {
    *out = NULL;
    if (out_len) *out_len = 0;
    if (!w || wlen == 0) {
        char *empty = bn_win_dup_n("", 0);
        if (!empty) return false;
        *out = empty;
        return true;
    }
    int needed = WideCharToMultiByte(CP_UTF8, 0, w, wlen, NULL, 0, NULL, NULL);
    if (needed < 0) return false;
    char *buf = (char *)malloc((size_t)needed + 1);
    if (!buf) return false;
    if (needed > 0) {
        int written = WideCharToMultiByte(CP_UTF8, 0, w, wlen, buf, needed, NULL, NULL);
        if (written < 0) {
            free(buf);
            return false;
        }
        buf[written] = '\0';
        if (out_len) *out_len = (size_t)written;
    } else {
        buf[0] = '\0';
    }
    *out = buf;
    return true;
}

bool bn_win_bstr_to_utf8(BSTR bstr, char **out, size_t *out_len) {
    if (!bstr) return bn_win_wide_to_utf8(L"", 0, out, out_len);
    UINT wlen = SysStringLen(bstr);
    if (wlen > (UINT)INT_MAX) return false;
    return bn_win_wide_to_utf8(bstr, (int)wlen, out, out_len);
}

static void bn_win_set_dpi_awareness(void) {
    typedef BOOL (WINAPI *SetCtxFn)(HANDLE);
    HMODULE user32 = GetModuleHandleW(L"user32.dll");
    if (user32) {
        SetCtxFn fn = (SetCtxFn)(void *)GetProcAddress(user32, "SetProcessDpiAwarenessContext");
        if (fn) {
            /* DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4, fallback PER_MONITOR_AWARE = -3. */
            if (fn((HANDLE)(intptr_t)-4)) return;
            if (fn((HANDLE)(intptr_t)-3)) return;
        }
    }
    SetProcessDPIAware();
}

bool bn_win_parse_hwnd(BnWinHost *host, const char *window_id, HWND *out_hwnd) {
    *out_hwnd = NULL;
    if (!window_id || window_id[0] == '\0') {
        bn_win_set_error(host, "window_not_found", "No window : call windows again, the app may have closed it.");
        return false;
    }
    const char *digits = (window_id[0] == '-') ? (window_id + 1) : window_id;
    if (*digits == '\0') {
        bn_win_set_error_fmt(
            host,
            "window_not_found",
            "No window %s: call windows again, the app may have closed it.",
            window_id
        );
        return false;
    }
    for (const char *p = digits; *p != '\0'; p++) {
        if (*p < '0' || *p > '9') {
            bn_win_set_error_fmt(
                host,
                "window_not_found",
                "No window %s: call windows again, the app may have closed it.",
                window_id
            );
            return false;
        }
    }
    errno = 0;
    char *end = NULL;
    long long v = strtoll(window_id, &end, 10);
    if (errno == ERANGE || end == window_id || *end != '\0' || v == 0) {
        bn_win_set_error_fmt(
            host,
            "window_not_found",
            "No window %s: call windows again, the app may have closed it.",
            window_id
        );
        return false;
    }
    HWND h = (HWND)(intptr_t)v;
    if (!IsWindow(h)) {
        bn_win_set_error_fmt(
            host,
            "window_not_found",
            "No window %s: call windows again, the app may have closed it.",
            window_id
        );
        return false;
    }
    *out_hwnd = h;
    return true;
}

bool bn_win_screen_locked(void) {
    LPWSTR buf = NULL;
    DWORD len = 0;
    BOOL ok = WTSQuerySessionInformationW(
        WTS_CURRENT_SERVER_HANDLE,
        WTS_CURRENT_SESSION,
        WTSSessionInfoEx,
        &buf,
        &len
    );
    if (!ok || !buf) return false;
    bool locked = false;
    if ((size_t)len >= sizeof(WTSINFOEXW)) {
        const WTSINFOEXW *info = (const WTSINFOEXW *)(const void *)buf;
        if (info->Level == 1 && info->Data.WTSInfoExLevel1.SessionFlags == BN_WTS_SESSIONSTATE_LOCK) {
            locked = true;
        }
    }
    WTSFreeMemory(buf);
    return locked;
}

RECT bn_win_window_bounds(HWND hwnd) {
    RECT r;
    memset(&r, 0, sizeof(r));
    if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof(r)))) {
        GetWindowRect(hwnd, &r);
    }
    return r;
}

double bn_win_window_scale(HWND hwnd) {
    typedef UINT (WINAPI *GetDpiFn)(HWND);
    static GetDpiFn get_dpi_fn = NULL;
    static bool resolved = false;
    if (!resolved) {
        HMODULE user32 = GetModuleHandleW(L"user32.dll");
        if (user32) {
            get_dpi_fn = (GetDpiFn)(void *)GetProcAddress(user32, "GetDpiForWindow");
        }
        resolved = true;
    }
    UINT dpi = get_dpi_fn ? get_dpi_fn(hwnd) : 96u;
    double s = (double)dpi / 96.0;
    return s < 1.0 ? 1.0 : s;
}

void bn_win_logical_bounds(HWND hwnd, double *x, double *y, double *w, double *h) {
    RECT r = bn_win_window_bounds(hwnd);
    double s = bn_win_window_scale(hwnd);
    long pw = r.right - r.left;
    long ph = r.bottom - r.top;
    *x = (double)r.left / s;
    *y = (double)r.top / s;
    *w = (double)(pw > 0 ? pw : 0) / s;
    *h = (double)(ph > 0 ? ph : 0) / s;
}

void bn_win_stage_rect(HWND hwnd, RECT r, double *x, double *y, double *w, double *h) {
    RECT origin = bn_win_window_bounds(hwnd);
    double s = bn_win_window_scale(hwnd);
    long pw = r.right - r.left;
    long ph = r.bottom - r.top;
    *x = (double)(r.left - origin.left) / s;
    *y = (double)(r.top - origin.top) / s;
    *w = (double)(pw > 0 ? pw : 0) / s;
    *h = (double)(ph > 0 ? ph : 0) / s;
}

bool bn_win_append_rect_json(BnStrBuf *sb, double x, double y, double w, double h) {
    return bn_sb_append(sb, "{\"x\":") &&
           bn_sb_append_f64_precise(sb, x) &&
           bn_sb_append(sb, ",\"y\":") &&
           bn_sb_append_f64_precise(sb, y) &&
           bn_sb_append(sb, ",\"width\":") &&
           bn_sb_append_f64_precise(sb, w) &&
           bn_sb_append(sb, ",\"height\":") &&
           bn_sb_append_f64_precise(sb, h) &&
           bn_sb_append_char(sb, '}');
}

bool bn_win_is_minimized(HWND hwnd) {
    return IsIconic(hwnd) != 0;
}

bool bn_win_is_cloaked(HWND hwnd) {
    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked)))) {
        return cloaked != 0;
    }
    return false;
}

bool bn_win_edit_class(HWND hwnd) {
    if (!hwnd) return false;
    wchar_t wbuf[256];
    int wlen = GetClassNameW(hwnd, wbuf, 256);
    if (wlen <= 0) return false;
    char *cls = NULL;
    size_t clen = 0;
    if (!bn_win_wide_to_utf8(wbuf, wlen, &cls, &clen)) return false;
    for (size_t i = 0; i < clen; i++) {
        if (cls[i] >= 'A' && cls[i] <= 'Z') cls[i] = (char)(cls[i] + ('a' - 'A'));
    }
    bool match = (clen == 4 && memcmp(cls, "edit", 4) == 0) ||
                 (clen >= 8 && memcmp(cls, "richedit", 8) == 0) ||
                 (clen >= 20 && memcmp(cls, "windowsforms10.edit.", 20) == 0);
    free(cls);
    return match;
}

bool bn_win_is_edit(HWND hwnd, HWND parent) {
    return hwnd != NULL && (hwnd == parent || IsChild(parent, hwnd) != 0) && bn_win_edit_class(hwnd);
}

int32_t bn_win_send_msg_timeout(BnWinHost *host, HWND hwnd, UINT msg, WPARAM wp, LPARAM lp, LRESULT *out) {
    DWORD_PTR result = 0;
    LRESULT ok = SendMessageTimeoutW(hwnd, msg, wp, lp, BN_SMTO_FLAGS, BN_SMTO_TIMEOUT_MS, &result);
    if (ok == 0) {
        return bn_win_set_error(
            host,
            "message_timeout",
            "The control did not answer in 1.5 s: choose a responsive control at the same integrity level."
        );
    }
    if (out) *out = (LRESULT)result;
    return 0;
}

int32_t bn_win_send_text(BnWinHost *host, HWND hwnd, UINT msg, WPARAM wp, const BnJsonVal *text_val) {
    if (!bn_json_is_str(text_val)) {
        return bn_win_set_error(host, "bad_params", "Expected a string value.");
    }
    if (bn_json_str_has_nul(text_val)) {
        return bn_win_set_error(host, "bad_params", "Remove embedded NUL characters from the text.");
    }
    wchar_t *wtext = NULL;
    size_t wlen = 0;
    if (!bn_win_utf8_to_wide(text_val->u.str.ptr, text_val->u.str.len, &wtext, &wlen)) {
        return bn_win_set_error(host, "os_error", "Failed to encode text as UTF-16.");
    }
    (void)wlen;
    int32_t rc = bn_win_send_msg_timeout(host, hwnd, msg, wp, (LPARAM)wtext, NULL);
    free(wtext);
    return rc;
}

int32_t bn_win_edit_text(BnWinHost *host, HWND hwnd, char **out_utf8, size_t *out_len) {
    *out_utf8 = NULL;
    if (out_len) *out_len = 0;
    LRESULT raw_len = 0;
    int32_t rc = bn_win_send_msg_timeout(host, hwnd, BN_WM_GETTEXTLENGTH, 0, 0, &raw_len);
    if (rc != 0) return rc;
    size_t len = raw_len > 0 ? (size_t)raw_len : 0;
    if (len > 1000000u) len = 1000000u;
    wchar_t *buf = (wchar_t *)calloc(len + 1, sizeof(wchar_t));
    if (!buf) return -1;
    LRESULT raw_copied = 0;
    rc = bn_win_send_msg_timeout(host, hwnd, BN_WM_GETTEXT, (WPARAM)(len + 1), (LPARAM)buf, &raw_copied);
    if (rc != 0) {
        free(buf);
        return rc;
    }
    size_t copied = raw_copied > 0 ? (size_t)raw_copied : 0;
    if (copied > len) copied = len;
    bool ok = bn_win_wide_to_utf8(buf, (int)copied, out_utf8, out_len);
    free(buf);
    if (!ok) return -1;
    return 0;
}

int32_t bn_win_edit_selection(BnWinHost *host, HWND hwnd, DWORD *out_start, DWORD *out_end) {
    DWORD a = 0;
    DWORD b = 0;
    int32_t rc = bn_win_send_msg_timeout(host, hwnd, BN_EM_GETSEL, (WPARAM)&a, (LPARAM)&b, NULL);
    if (rc != 0) return rc;
    *out_start = a;
    *out_end = b;
    return 0;
}

void bn_win_capture_guard(BnWinGuard *out) {
    memset(out, 0, sizeof(*out));
    out->foreground = GetForegroundWindow();
    DWORD pid = 0;
    DWORD tid = GetWindowThreadProcessId(out->foreground, &pid);
    GUITHREADINFO gui;
    memset(&gui, 0, sizeof(gui));
    gui.cbSize = sizeof(gui);
    GetGUIThreadInfo(tid, &gui);
    out->focus = gui.hwndFocus;
    GetCursorPos(&out->cursor);
    LASTINPUTINFO lii;
    memset(&lii, 0, sizeof(lii));
    lii.cbSize = sizeof(lii);
    GetLastInputInfo(&lii);
    out->last_input = lii.dwTime;
}

bool bn_win_guard_eq(const BnWinGuard *a, const BnWinGuard *b) {
    return a->foreground == b->foreground &&
           a->focus == b->focus &&
           a->cursor.x == b->cursor.x &&
           a->cursor.y == b->cursor.y &&
           a->last_input == b->last_input;
}

static bool bn_win_menu_caption_matches(const wchar_t *wcap, int wlen, const BnJsonVal *part) {
    if (!bn_json_is_str(part)) return false;
    /* Strip '&' mnemonics and stop at first '\t' accelerator, matching win32.rs. */
    wchar_t cleaned[1024];
    int out_n = 0;
    for (int i = 0; i < wlen && out_n < 1023; i++) {
        if (wcap[i] == L'\t') break;
        if (wcap[i] == L'&') continue;
        cleaned[out_n++] = wcap[i];
    }
    char *utf8 = NULL;
    size_t ulen = 0;
    if (!bn_win_wide_to_utf8(cleaned, out_n, &utf8, &ulen)) return false;
    bool eq = (ulen == part->u.str.len) && (ulen == 0 || memcmp(utf8, part->u.str.ptr, ulen) == 0);
    free(utf8);
    return eq;
}

static int32_t bn_win_menu_unmeasured(BnWinHost *host, const BnJsonVal *path_arr) {
    BnStrBuf joined;
    bn_sb_init(&joined);
    bool ok = bn_sb_append_char(&joined, '"');
    for (size_t i = 0; ok && i < path_arr->u.arr.len; i++) {
        if (i > 0) ok = bn_sb_append(&joined, " > ");
        const BnJsonVal *p = &path_arr->u.arr.items[i];
        if (bn_json_is_str(p)) {
            ok = bn_sb_append_n(&joined, p->u.str.ptr, p->u.str.len);
        }
    }
    ok = ok && bn_sb_append(&joined, "\" is not a command in this window's classic menu, and opening a menu shows it on screen");
    int32_t rc = ok ? bn_win_set_no_safe_route(host, joined.data) : -1;
    bn_sb_free(&joined);
    return rc;
}

int32_t bn_win_menu_command(BnWinHost *host, HWND hwnd, const BnJsonVal *path_arr, UINT *out_cmd_id) {
    if (!bn_json_is_arr(path_arr) || path_arr->u.arr.len == 0) {
        return bn_win_set_error(host, "bad_params", "Supply a nonempty menu path.");
    }
    HMENU menu = GetMenu(hwnd);
    if (!menu) return bn_win_menu_unmeasured(host, path_arr);

    for (size_t depth = 0; depth < path_arr->u.arr.len; depth++) {
        const BnJsonVal *part = &path_arr->u.arr.items[depth];
        int count = GetMenuItemCount(menu);
        int found = -1;
        for (int pos = 0; pos < count; pos++) {
            wchar_t text[1024];
            int len = GetMenuStringW(menu, (UINT)pos, text, 1024, MF_BYPOSITION);
            if (len < 0) len = 0;
            if (bn_win_menu_caption_matches(text, len, part)) {
                found = pos;
                break;
            }
        }
        if (found < 0) return bn_win_menu_unmeasured(host, path_arr);
        if (depth + 1 == path_arr->u.arr.len) {
            UINT id = GetMenuItemID(menu, found);
            if (id == (UINT)-1) return bn_win_menu_unmeasured(host, path_arr);
            *out_cmd_id = id;
            return 0;
        }
        menu = GetSubMenu(menu, found);
        if (!menu) return bn_win_menu_unmeasured(host, path_arr);
    }
    return bn_win_menu_unmeasured(host, path_arr);
}

typedef struct {
    HWND *items;
    size_t len;
    size_t cap;
} BnHwndVec;

static BOOL CALLBACK bn_win_enum_proc(HWND hwnd, LPARAM lp) {
    BnHwndVec *v = (BnHwndVec *)(intptr_t)lp;
    if (v->len == v->cap) {
        size_t next = v->cap ? v->cap * 2 : 64;
        HWND *tmp = (HWND *)realloc(v->items, next * sizeof(HWND));
        if (!tmp) return FALSE;
        v->items = tmp;
        v->cap = next;
    }
    v->items[v->len++] = hwnd;
    return TRUE;
}

static bool bn_win_query_exe_path(DWORD pid, wchar_t *wbuf, DWORD wcap, char **out_utf8, size_t *out_len) {
    *out_utf8 = NULL;
    if (out_len) *out_len = 0;
    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!proc) return false;
    DWORD len = wcap;
    BOOL ok = QueryFullProcessImageNameW(proc, 0, wbuf, &len);
    CloseHandle(proc);
    if (!ok || len == 0) return false;
    return bn_win_wide_to_utf8(wbuf, (int)len, out_utf8, out_len);
}

static const char *bn_win_basename(const char *path, size_t len, size_t *out_len) {
    const char *base = path;
    for (size_t i = 0; i < len; i++) {
        if (path[i] == '\\' || path[i] == '/') base = path + i + 1;
    }
    *out_len = (size_t)((path + len) - base);
    return base;
}

int32_t bn_win_cmd_hello(BnWinHost *host) {
#if defined(_M_ARM64) || defined(__aarch64__)
    const char *arch = "aarch64";
#elif defined(_M_IX86) || defined(__i386__)
    const char *arch = "x86";
#else
    const char *arch = "x86_64";
#endif
    bool locked = bn_win_screen_locked();
    BnStrBuf *sb = &host->result;
    bn_win_result_reset(host);
    bool ok = bn_sb_append(sb, "{\"os\":\"windows\",\"arch\":") &&
              bn_sb_append_json_str(sb, arch) &&
              bn_sb_append(sb, ",\"version\":") &&
              bn_sb_append_json_str(sb, host->version ? host->version : "") &&
              bn_sb_append(sb, ",\"permissions\":{\"accessibility\":true,\"screenRecording\":true},\"screenLocked\":") &&
              bn_sb_append(sb, locked ? "true" : "false") &&
              bn_sb_append_char(sb, '}');
    return ok ? 0 : -1;
}

int32_t bn_win_cmd_launch(BnWinHost *host) {
    return bn_win_set_error(
        host,
        "no_background_launch",
        "Windows has no measured launch route that keeps a new app's window under yours: start the app yourself, then call windows, or record in isolated mode."
    );
}

int32_t bn_win_cmd_windows(BnWinHost *host, const BnJsonVal *req) {
    const BnJsonVal *app = bn_json_get(req, "app");
    if (!bn_json_is_obj(app)) {
        return bn_win_set_error(host, "bad_params", "app is required: { bundleId, name, pid or exe }");
    }
    const BnJsonVal *j_pid = bn_json_get(app, "pid");
    const BnJsonVal *j_exe = bn_json_get(app, "exe");
    const BnJsonVal *j_path = bn_json_get(app, "path");
    const BnJsonVal *j_name = bn_json_get(app, "name");

    bool has_pid = !bn_json_is_null(j_pid);
    bool has_exe = !bn_json_is_null(j_exe);
    bool has_path = !bn_json_is_null(j_path);
    bool has_name = !bn_json_is_null(j_name);

    if (!has_pid && !has_exe && !has_path && !has_name) {
        return bn_win_set_error(
            host,
            "bad_params",
            "On Windows, name the app by pid, exe, path or name (the executable's file name)."
        );
    }
    int64_t filter_pid = 0;
    if (has_pid && !bn_json_as_i64(j_pid, &filter_pid)) {
        return bn_win_set_error(host, "bad_params", "app.pid must be an integer.");
    }
    if ((has_exe && !bn_json_is_str(j_exe)) ||
        (has_path && !bn_json_is_str(j_path)) ||
        (has_name && !bn_json_is_str(j_name))) {
        return bn_win_set_error(host, "bad_params", "app.exe, app.path and app.name must be strings.");
    }

    BnHwndVec handles;
    memset(&handles, 0, sizeof(handles));
    EnumWindows(bn_win_enum_proc, (LPARAM)(intptr_t)&handles);

    wchar_t *path_wbuf = NULL;
    if (has_exe || has_path || has_name) {
        path_wbuf = (wchar_t *)malloc(32768u * sizeof(wchar_t));
        if (!path_wbuf) {
            free(handles.items);
            return -1;
        }
    }

    BnStrBuf *sb = &host->result;
    bn_win_result_reset(host);
    bool ok = bn_sb_append_char(sb, '[');
    size_t emitted = 0;

    for (size_t i = 0; ok && i < handles.len; i++) {
        HWND h = handles.items[i];
        DWORD pid = 0;
        GetWindowThreadProcessId(h, &pid);
        if (has_pid && (int64_t)pid != filter_pid) continue;

        if (has_exe || has_path || has_name) {
            char *exe_path = NULL;
            size_t exe_len = 0;
            if (!bn_win_query_exe_path(pid, path_wbuf, 32768u, &exe_path, &exe_len)) {
                continue;
            }
            size_t base_len = 0;
            const char *base = bn_win_basename(exe_path, exe_len, &base_len);
            bool matched = true;
            if (matched && has_exe) {
                matched = bn_ascii_eq_i_n(exe_path, exe_len, j_exe->u.str.ptr, j_exe->u.str.len) ||
                          bn_ascii_eq_i_n(base, base_len, j_exe->u.str.ptr, j_exe->u.str.len);
            }
            if (matched && has_path) {
                matched = bn_ascii_eq_i_n(exe_path, exe_len, j_path->u.str.ptr, j_path->u.str.len) ||
                          bn_ascii_eq_i_n(base, base_len, j_path->u.str.ptr, j_path->u.str.len);
            }
            if (matched && has_name) {
                size_t nb = bn_trim_exe_suffix_len(base, base_len);
                size_t nf = bn_trim_exe_suffix_len(j_name->u.str.ptr, j_name->u.str.len);
                matched = bn_ascii_eq_i_n(base, nb, j_name->u.str.ptr, nf);
            }
            free(exe_path);
            if (!matched) continue;
        }

        wchar_t wtitle[4096];
        int tlen = GetWindowTextW(h, wtitle, 4096);
        RECT r = bn_win_window_bounds(h);
        if (tlen <= 0 || r.right <= r.left || r.bottom <= r.top) continue;

        char *title = NULL;
        size_t title_len = 0;
        if (!bn_win_wide_to_utf8(wtitle, tlen, &title, &title_len)) {
            ok = false;
            break;
        }

        double s = bn_win_window_scale(h);
        double bx = (double)r.left / s;
        double by = (double)r.top / s;
        double bw = (double)(r.right - r.left) / s;
        double bh = (double)(r.bottom - r.top) / s;
        bool minimized = bn_win_is_minimized(h);
        bool cloaked = bn_win_is_cloaked(h);
        bool on_screen = (IsWindowVisible(h) != 0) && !minimized && !cloaked;

        char wid_buf[32];
        snprintf(wid_buf, sizeof(wid_buf), "%lld", (long long)(intptr_t)h);

        if (emitted > 0) ok = ok && bn_sb_append_char(sb, ',');
        ok = ok &&
             bn_sb_append(sb, "{\"windowId\":") &&
             bn_sb_append_json_str(sb, wid_buf) &&
             bn_sb_append(sb, ",\"pid\":") &&
             bn_sb_append_u64(sb, (uint64_t)pid) &&
             bn_sb_append(sb, ",\"title\":") &&
             bn_sb_append_json_str_n(sb, title, title_len) &&
             bn_sb_append(sb, ",\"bounds\":") &&
             bn_win_append_rect_json(sb, bx, by, bw, bh) &&
             bn_sb_append(sb, ",\"scale\":") &&
             bn_sb_append_f64_precise(sb, s) &&
             bn_sb_append(sb, ",\"onScreen\":") &&
             bn_sb_append(sb, on_screen ? "true" : "false") &&
             bn_sb_append(sb, ",\"minimized\":") &&
             bn_sb_append(sb, minimized ? "true" : "false") &&
             bn_sb_append_char(sb, '}');
        free(title);
        emitted++;
    }

    ok = ok && bn_sb_append_char(sb, ']');
    free(path_wbuf);
    free(handles.items);
    return ok ? 0 : -1;
}

/* Frozen 5-function C-ABI declared in include/bn_host.h. */

uint64_t bn_create(const uint8_t *version_ptr, size_t version_len) {
    BnWinHost *host = (BnWinHost *)calloc(1, sizeof(BnWinHost));
    if (!host) return 0;
    host->version = bn_win_dup_n((const char *)version_ptr, version_len);
    if (!host->version) {
        free(host);
        return 0;
    }
    bn_sb_init(&host->result);
    host->init_thread_id = GetCurrentThreadId();

    bn_win_set_dpi_awareness();

    HRESULT com_hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    if (com_hr == S_OK || com_hr == S_FALSE) {
        host->com_initialized = true;
    } else if (FAILED(com_hr) && com_hr != RPC_E_CHANGED_MODE) {
        char msg[128];
        snprintf(msg, sizeof(msg), "CoInitializeEx failed: 0x%08lx", (unsigned long)com_hr);
        host->init_error = bn_win_dup(msg);
        return (uint64_t)(uintptr_t)host;
    }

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
        return (uint64_t)(uintptr_t)host;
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
            return (uint64_t)(uintptr_t)host;
        }
    }

    IUIAutomation6 *uia6 = NULL;
    if (FAILED(IUIAutomation_QueryInterface(uia, &IID_IUIAutomation6, (void **)&uia6))) {
        uia6 = NULL;
    }

    host->uia = uia;
    host->uia2 = uia2;
    host->uia6 = uia6;
    return (uint64_t)(uintptr_t)host;
}

void bn_destroy(uint64_t host_handle) {
    if (host_handle == 0) return;
    BnWinHost *host = (BnWinHost *)(uintptr_t)host_handle;
    if (host->capture) {
        bn_win_capture_destroy(host->capture);
        host->capture = NULL;
    }
    bn_win_refs_free(&host->refs);
    if (host->uia6) IUIAutomation6_Release(host->uia6);
    if (host->uia2) IUIAutomation2_Release(host->uia2);
    if (host->uia) IUIAutomation_Release(host->uia);
    if (host->com_initialized && GetCurrentThreadId() == host->init_thread_id) {
        CoUninitialize();
    }
    free(host->init_error);
    free(host->version);
    bn_sb_free(&host->result);
    free(host);
}

int32_t bn_dispatch(uint64_t host_handle, uint32_t cmd_id, const uint8_t *req_json, size_t req_len) {
    if (host_handle == 0) return -1;
    BnWinHost *host = (BnWinHost *)(uintptr_t)host_handle;
    bn_win_result_reset(host);

    const char *src = (req_json && req_len > 0) ? (const char *)req_json : "{}";
    size_t slen = (req_json && req_len > 0) ? req_len : 2;
    BnJsonVal req;
    const char *parse_err = NULL;
    if (!bn_json_parse(src, slen, &req, &parse_err)) {
        return bn_win_set_error_fmt(
            host,
            "bad_json",
            "The request payload is not valid JSON (%s).",
            parse_err ? parse_err : "parse error"
        );
    }
    if (!bn_json_is_obj(&req)) {
        bn_json_free(&req);
        return bn_win_set_error(host, "bad_json", "The request payload is not a JSON object.");
    }

    int32_t rc = 0;
    switch (cmd_id) {
        case BN_CMD_HELLO:
            rc = bn_win_cmd_hello(host);
            break;
        case BN_CMD_WINDOWS:
            rc = bn_win_cmd_windows(host, &req);
            break;
        case BN_CMD_LAUNCH:
            rc = bn_win_cmd_launch(host);
            break;
        case BN_CMD_INVENTORY:
            rc = bn_win_cmd_inventory(host, &req);
            break;
        case BN_CMD_ACT:
            rc = bn_win_cmd_act(host, &req);
            break;
        case BN_CMD_RECTS:
            rc = bn_win_cmd_rects(host, &req);
            break;
        case BN_CMD_SCREENSHOT:
            rc = bn_win_cmd_screenshot(host, &req);
            break;
        case BN_CMD_CAPTURE_START:
            rc = bn_win_cmd_capture_start(host, &req);
            break;
        case BN_CMD_CAPTURE_STOP:
            rc = bn_win_cmd_capture_stop(host);
            break;
        default:
            rc = bn_win_set_error_fmt(host, "unknown_cmd", "Unknown command id %u.", (unsigned int)cmd_id);
            break;
    }

    bn_json_free(&req);
    return rc;
}

uint64_t bn_result_len(uint64_t host_handle) {
    if (host_handle == 0) return 0;
    const BnWinHost *host = (const BnWinHost *)(uintptr_t)host_handle;
    return (uint64_t)host->result.len;
}

int32_t bn_result_copy(uint64_t host_handle, uint8_t *dst, size_t dst_len) {
    if (host_handle == 0) return -1;
    const BnWinHost *host = (const BnWinHost *)(uintptr_t)host_handle;
    if (host->result.len == 0) return 0;
    if (!dst || dst_len < host->result.len) return -1;
    memcpy(dst, host->result.data, host->result.len);
    return 0;
}

#endif /* _WIN32 */
