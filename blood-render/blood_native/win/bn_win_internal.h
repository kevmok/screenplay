#ifndef BN_WIN_INTERNAL_H
#define BN_WIN_INTERNAL_H

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef WINVER
#define WINVER 0x0A00
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#ifndef COBJMACROS
#define COBJMACROS
#endif

#include <windows.h>
#include <objbase.h>
#include <oleauto.h>
#include <dwmapi.h>
#include <wtsapi32.h>
#ifdef BN_WIN_INCLUDE_UIA
/* Windows SDK uiautomationclient.h emits non-static const UIA_* symbols in C mode, so only
 * bn_win_uia.c includes it to avoid duplicate-symbol link errors across translation units. */
#include <uiautomation.h>
#else
typedef struct IUIAutomation IUIAutomation;
typedef struct IUIAutomation2 IUIAutomation2;
typedef struct IUIAutomation6 IUIAutomation6;
typedef struct IUIAutomationElement IUIAutomationElement;
#endif
#ifdef BN_WIN_INCLUDE_CAPTURE
#include <d3d11.h>
#include <dxgi.h>
#include <wincodec.h>
#include <roapi.h>
#include <winstring.h>
#include <inspectable.h>
#include <process.h>
#endif

#include <math.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "bn_host.h"
#include "bn_frames_util.h"
#include "bn_win_json.h"

#ifndef DWMWA_EXTENDED_FRAME_BOUNDS
#define DWMWA_EXTENDED_FRAME_BOUNDS 9
#endif
#ifndef DWMWA_CLOAKED
#define DWMWA_CLOAKED 14
#endif
#ifndef BN_WTS_SESSIONSTATE_LOCK
#define BN_WTS_SESSIONSTATE_LOCK 0
#endif

/* Win32 Edit/Command message constants. */
#define BN_WM_SETTEXT       0x000Cu
#define BN_WM_GETTEXT       0x000Du
#define BN_WM_GETTEXTLENGTH 0x000Eu
#define BN_EM_GETSEL        0x00B0u
#define BN_EM_SETSEL        0x00B1u
#define BN_EM_REPLACESEL    0x00C2u
#define BN_WM_COMMAND       0x0111u
#define BN_SMTO_FLAGS       0x0022u /* SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT */
#define BN_SMTO_TIMEOUT_MS  1500u

#define BN_INVENTORY_DEFAULT_MAX 500u
#define BN_INVENTORY_MAX_LIMIT   20000u
#define BN_STATE_TREE_MAX_NODES  1000
#define BN_DEFAULT_VERIFY_MS     1000u

typedef struct BnWinCapture BnWinCapture;

typedef struct {
    uint32_t generation;
    char *window_id;
    IUIAutomationElement **items;
    size_t len;
    size_t cap;
} BnWinRefTable;

typedef struct {
    char *version;
    IUIAutomation *uia;
    IUIAutomation2 *uia2;
    IUIAutomation6 *uia6;
    char *init_error;
    DWORD init_thread_id;
    bool com_initialized;
    BnStrBuf result;
    BnWinRefTable refs;
    BnWinCapture *capture;
} BnWinHost;

typedef struct {
    HWND foreground;
    HWND focus;
    POINT cursor;
    DWORD last_input;
} BnWinGuard;

/* Shared utility helpers (bn_win_windows.c). */
char *bn_win_dup_n(const char *s, size_t n);
char *bn_win_dup(const char *s);
void bn_win_result_reset(BnWinHost *host);
int32_t bn_win_set_error(BnWinHost *host, const char *code, const char *message);
int32_t bn_win_set_error_fmt(BnWinHost *host, const char *code, const char *fmt, ...);
int32_t bn_win_set_os_error(BnWinHost *host, const char *context, HRESULT hr);
int32_t bn_win_set_no_safe_route(BnWinHost *host, const char *what);
int32_t bn_win_set_screen_locked(BnWinHost *host);

double bn_win_now_ms(void);
double bn_win_qpc_ms(void);

bool bn_win_utf8_to_wide(const char *s, size_t len, wchar_t **out, size_t *out_len);
bool bn_win_wide_to_utf8(const wchar_t *w, int wlen, char **out, size_t *out_len);
bool bn_win_bstr_to_utf8(BSTR bstr, char **out, size_t *out_len);

bool bn_win_parse_hwnd(BnWinHost *host, const char *window_id, HWND *out_hwnd);
bool bn_win_screen_locked(void);
RECT bn_win_window_bounds(HWND hwnd);
double bn_win_window_scale(HWND hwnd);
void bn_win_logical_bounds(HWND hwnd, double *x, double *y, double *w, double *h);
void bn_win_stage_rect(HWND hwnd, RECT r, double *x, double *y, double *w, double *h);
bool bn_win_append_rect_json(BnStrBuf *sb, double x, double y, double w, double h);
bool bn_win_is_minimized(HWND hwnd);
bool bn_win_is_cloaked(HWND hwnd);

bool bn_win_edit_class(HWND hwnd);
bool bn_win_is_edit(HWND hwnd, HWND parent);
int32_t bn_win_send_msg_timeout(BnWinHost *host, HWND hwnd, UINT msg, WPARAM wp, LPARAM lp, LRESULT *out);
int32_t bn_win_send_text(BnWinHost *host, HWND hwnd, UINT msg, WPARAM wp, const BnJsonVal *text_val);
int32_t bn_win_edit_text(BnWinHost *host, HWND hwnd, char **out_utf8, size_t *out_len);
int32_t bn_win_edit_selection(BnWinHost *host, HWND hwnd, DWORD *out_start, DWORD *out_end);

void bn_win_capture_guard(BnWinGuard *out);
bool bn_win_guard_eq(const BnWinGuard *a, const BnWinGuard *b);
int32_t bn_win_menu_command(BnWinHost *host, HWND hwnd, const BnJsonVal *path_arr, UINT *out_cmd_id);

/* UIA lifecycle & ref table (bn_win_uia.c). */
void bn_win_uia_init(BnWinHost *host);
void bn_win_uia_shutdown(BnWinHost *host);
void bn_win_refs_begin(BnWinRefTable *refs, const char *window_id);
bool bn_win_refs_push(BnWinRefTable *refs, IUIAutomationElement *elem, char out_ref[64]);
int32_t bn_win_refs_get(
    BnWinHost *host,
    const char *window_id,
    const char *ref_str,
    IUIAutomationElement **out_elem
);
void bn_win_refs_free(BnWinRefTable *refs);

/* Command handlers. */
int32_t bn_win_cmd_hello(BnWinHost *host);
int32_t bn_win_cmd_windows(BnWinHost *host, const BnJsonVal *req);
int32_t bn_win_cmd_launch(BnWinHost *host);
int32_t bn_win_cmd_inventory(BnWinHost *host, const BnJsonVal *req);
int32_t bn_win_cmd_rects(BnWinHost *host, const BnJsonVal *req);
int32_t bn_win_cmd_act(BnWinHost *host, const BnJsonVal *req);
int32_t bn_win_cmd_screenshot(BnWinHost *host, const BnJsonVal *req);
int32_t bn_win_cmd_capture_start(BnWinHost *host, const BnJsonVal *req);
int32_t bn_win_cmd_capture_stop(BnWinHost *host);
void bn_win_capture_destroy(BnWinCapture *cap);

#endif /* BN_WIN_INTERNAL_H */
