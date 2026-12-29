#define BN_WIN_INCLUDE_CAPTURE
#include "bn_win_internal.h"

#ifdef _WIN32

/* Explicit declaration for d3d11.dll export (avoids C++ interop header). */
STDAPI CreateDirect3D11DeviceFromDXGIDevice(IDXGIDevice *dxgiDevice, IInspectable **graphicsDevice);

/* --- WinRT / DXGI GUIDs defined locally to avoid extra GUID import libs --- */

static const GUID BN_IID_IClosable = {
    0x30D5A829, 0x7FA4, 0x4026, {0x83, 0xBB, 0xD7, 0x5B, 0xAE, 0x4E, 0xA9, 0x9E}
};
static const GUID BN_IID_IDXGIDevice = {
    0x54EC77FA, 0x1377, 0x44E6, {0x8C, 0x32, 0x88, 0xFD, 0x5F, 0x44, 0xC8, 0x4C}
};
static const GUID BN_IID_ID3D11Texture2D = {
    0x6F15AAF2, 0xD208, 0x4E89, {0x9A, 0xB4, 0x48, 0x95, 0x35, 0xD3, 0x4F, 0x9C}
};
static const GUID BN_IID_IDirect3DDevice = {
    0xA37624AB, 0x8D5F, 0x4650, {0x9D, 0x3E, 0x9E, 0xAE, 0x3D, 0x9B, 0xC6, 0x70}
};
static const GUID BN_IID_IDirect3DDxgiInterfaceAccess = {
    0xA9B3D012, 0x3DF2, 0x4EE3, {0xB8, 0xD1, 0x86, 0x95, 0xF4, 0x57, 0xD3, 0xC1}
};
static const GUID BN_IID_IGraphicsCaptureItemInterop = {
    0x3628E81B, 0x3CAC, 0x4C60, {0xB7, 0xF4, 0x23, 0xCE, 0x0E, 0x0C, 0x33, 0x56}
};
static const GUID BN_IID_IGraphicsCaptureItem = {
    0x79C3F95B, 0x31F7, 0x4EC2, {0xA4, 0x64, 0x63, 0x2E, 0xF5, 0xD3, 0x07, 0x60}
};
static const GUID BN_IID_IDirect3D11CaptureFramePoolStatics2 = {
    0x589B103F, 0x6BBC, 0x5DF5, {0xA9, 0x91, 0x02, 0xE2, 0x8B, 0x3B, 0x66, 0xD5}
};
static const GUID BN_IID_IGraphicsCaptureSessionStatics = {
    0x2224A540, 0x5974, 0x49AA, {0xB2, 0x32, 0x08, 0x82, 0x53, 0x6F, 0x4C, 0xB5}
};
static const GUID BN_IID_IGraphicsCaptureSession2 = {
    0x2C39AE40, 0x7D2E, 0x5044, {0x80, 0x4E, 0x8B, 0x67, 0x99, 0xD4, 0xCF, 0x9E}
};
static const GUID BN_IID_IGraphicsCaptureSession3 = {
    0xF2CDD966, 0x22AE, 0x5EA1, {0x95, 0x96, 0x3A, 0x28, 0x93, 0x44, 0xC3, 0xBE}
};

/* DirectXPixelFormat::B8G8R8A8UIntNormalized == DXGI_FORMAT_B8G8R8A8_UNORM == 87. */
#define BN_DXGI_FORMAT_B8G8R8A8_UNORM_VAL 87

/* --- Pure C WinRT ABI vtable definitions --- */

typedef struct {
    int32_t Width;
    int32_t Height;
} BnSizeInt32;

typedef struct BnIClosable BnIClosable;
typedef struct {
    HRESULT (STDMETHODCALLTYPE *QueryInterface)(BnIClosable *This, REFIID riid, void **ppv);
    ULONG   (STDMETHODCALLTYPE *AddRef)(BnIClosable *This);
    ULONG   (STDMETHODCALLTYPE *Release)(BnIClosable *This);
    HRESULT (STDMETHODCALLTYPE *GetIids)(BnIClosable *This, ULONG *iidCount, IID **iids);
    HRESULT (STDMETHODCALLTYPE *GetRuntimeClassName)(BnIClosable *This, HSTRING *className);
    HRESULT (STDMETHODCALLTYPE *GetTrustLevel)(BnIClosable *This, TrustLevel *trustLevel);
    HRESULT (STDMETHODCALLTYPE *Close)(BnIClosable *This);
} BnIClosableVtbl;
struct BnIClosable { const BnIClosableVtbl *lpVtbl; };

typedef struct BnIDirect3DDxgiInterfaceAccess BnIDirect3DDxgiInterfaceAccess;
typedef struct {
    HRESULT (STDMETHODCALLTYPE *QueryInterface)(BnIDirect3DDxgiInterfaceAccess *This, REFIID riid, void **ppv);
    ULONG   (STDMETHODCALLTYPE *AddRef)(BnIDirect3DDxgiInterfaceAccess *This);
    ULONG   (STDMETHODCALLTYPE *Release)(BnIDirect3DDxgiInterfaceAccess *This);
    HRESULT (STDMETHODCALLTYPE *GetInterface)(BnIDirect3DDxgiInterfaceAccess *This, REFIID riid, void **ppv);
} BnIDirect3DDxgiInterfaceAccessVtbl;
struct BnIDirect3DDxgiInterfaceAccess { const BnIDirect3DDxgiInterfaceAccessVtbl *lpVtbl; };

typedef struct BnIGraphicsCaptureItemInterop BnIGraphicsCaptureItemInterop;
typedef struct {
    HRESULT (STDMETHODCALLTYPE *QueryInterface)(BnIGraphicsCaptureItemInterop *This, REFIID riid, void **ppv);
    ULONG   (STDMETHODCALLTYPE *AddRef)(BnIGraphicsCaptureItemInterop *This);
    ULONG   (STDMETHODCALLTYPE *Release)(BnIGraphicsCaptureItemInterop *This);
    HRESULT (STDMETHODCALLTYPE *CreateForWindow)(BnIGraphicsCaptureItemInterop *This, HWND window, REFIID riid, void **result);
    HRESULT (STDMETHODCALLTYPE *CreateForMonitor)(BnIGraphicsCaptureItemInterop *This, HMONITOR monitor, REFIID riid, void **result);
} BnIGraphicsCaptureItemInteropVtbl;
struct BnIGraphicsCaptureItemInterop { const BnIGraphicsCaptureItemInteropVtbl *lpVtbl; };

typedef struct BnIGraphicsCaptureItem BnIGraphicsCaptureItem;
typedef struct {
    HRESULT (STDMETHODCALLTYPE *QueryInterface)(BnIGraphicsCaptureItem *This, REFIID riid, void **ppv);
    ULONG   (STDMETHODCALLTYPE *AddRef)(BnIGraphicsCaptureItem *This);
    ULONG   (STDMETHODCALLTYPE *Release)(BnIGraphicsCaptureItem *This);
    HRESULT (STDMETHODCALLTYPE *GetIids)(BnIGraphicsCaptureItem *This, ULONG *iidCount, IID **iids);
    HRESULT (STDMETHODCALLTYPE *GetRuntimeClassName)(BnIGraphicsCaptureItem *This, HSTRING *className);
    HRESULT (STDMETHODCALLTYPE *GetTrustLevel)(BnIGraphicsCaptureItem *This, TrustLevel *trustLevel);
    HRESULT (STDMETHODCALLTYPE *get_DisplayName)(BnIGraphicsCaptureItem *This, HSTRING *value);
    HRESULT (STDMETHODCALLTYPE *get_Size)(BnIGraphicsCaptureItem *This, BnSizeInt32 *value);
    HRESULT (STDMETHODCALLTYPE *add_Closed)(BnIGraphicsCaptureItem *This, void *handler, int64_t *token);
    HRESULT (STDMETHODCALLTYPE *remove_Closed)(BnIGraphicsCaptureItem *This, int64_t token);
} BnIGraphicsCaptureItemVtbl;
struct BnIGraphicsCaptureItem { const BnIGraphicsCaptureItemVtbl *lpVtbl; };

typedef struct BnIDirect3D11CaptureFrame BnIDirect3D11CaptureFrame;
typedef struct {
    HRESULT (STDMETHODCALLTYPE *QueryInterface)(BnIDirect3D11CaptureFrame *This, REFIID riid, void **ppv);
    ULONG   (STDMETHODCALLTYPE *AddRef)(BnIDirect3D11CaptureFrame *This);
    ULONG   (STDMETHODCALLTYPE *Release)(BnIDirect3D11CaptureFrame *This);
    HRESULT (STDMETHODCALLTYPE *GetIids)(BnIDirect3D11CaptureFrame *This, ULONG *iidCount, IID **iids);
    HRESULT (STDMETHODCALLTYPE *GetRuntimeClassName)(BnIDirect3D11CaptureFrame *This, HSTRING *className);
    HRESULT (STDMETHODCALLTYPE *GetTrustLevel)(BnIDirect3D11CaptureFrame *This, TrustLevel *trustLevel);
    HRESULT (STDMETHODCALLTYPE *get_Surface)(BnIDirect3D11CaptureFrame *This, IInspectable **value);
    HRESULT (STDMETHODCALLTYPE *get_SystemRelativeTime)(BnIDirect3D11CaptureFrame *This, int64_t *value);
    HRESULT (STDMETHODCALLTYPE *get_ContentSize)(BnIDirect3D11CaptureFrame *This, BnSizeInt32 *value);
} BnIDirect3D11CaptureFrameVtbl;
struct BnIDirect3D11CaptureFrame { const BnIDirect3D11CaptureFrameVtbl *lpVtbl; };

typedef struct BnIGraphicsCaptureSession BnIGraphicsCaptureSession;
typedef struct {
    HRESULT (STDMETHODCALLTYPE *QueryInterface)(BnIGraphicsCaptureSession *This, REFIID riid, void **ppv);
    ULONG   (STDMETHODCALLTYPE *AddRef)(BnIGraphicsCaptureSession *This);
    ULONG   (STDMETHODCALLTYPE *Release)(BnIGraphicsCaptureSession *This);
    HRESULT (STDMETHODCALLTYPE *GetIids)(BnIGraphicsCaptureSession *This, ULONG *iidCount, IID **iids);
    HRESULT (STDMETHODCALLTYPE *GetRuntimeClassName)(BnIGraphicsCaptureSession *This, HSTRING *className);
    HRESULT (STDMETHODCALLTYPE *GetTrustLevel)(BnIGraphicsCaptureSession *This, TrustLevel *trustLevel);
    HRESULT (STDMETHODCALLTYPE *StartCapture)(BnIGraphicsCaptureSession *This);
} BnIGraphicsCaptureSessionVtbl;
struct BnIGraphicsCaptureSession { const BnIGraphicsCaptureSessionVtbl *lpVtbl; };

typedef struct BnIGraphicsCaptureSession2 BnIGraphicsCaptureSession2;
typedef struct {
    HRESULT (STDMETHODCALLTYPE *QueryInterface)(BnIGraphicsCaptureSession2 *This, REFIID riid, void **ppv);
    ULONG   (STDMETHODCALLTYPE *AddRef)(BnIGraphicsCaptureSession2 *This);
    ULONG   (STDMETHODCALLTYPE *Release)(BnIGraphicsCaptureSession2 *This);
    HRESULT (STDMETHODCALLTYPE *GetIids)(BnIGraphicsCaptureSession2 *This, ULONG *iidCount, IID **iids);
    HRESULT (STDMETHODCALLTYPE *GetRuntimeClassName)(BnIGraphicsCaptureSession2 *This, HSTRING *className);
    HRESULT (STDMETHODCALLTYPE *GetTrustLevel)(BnIGraphicsCaptureSession2 *This, TrustLevel *trustLevel);
    HRESULT (STDMETHODCALLTYPE *get_IsCursorCaptureEnabled)(BnIGraphicsCaptureSession2 *This, uint8_t *value);
    HRESULT (STDMETHODCALLTYPE *put_IsCursorCaptureEnabled)(BnIGraphicsCaptureSession2 *This, uint8_t value);
} BnIGraphicsCaptureSession2Vtbl;
struct BnIGraphicsCaptureSession2 { const BnIGraphicsCaptureSession2Vtbl *lpVtbl; };

typedef struct BnIGraphicsCaptureSession3 BnIGraphicsCaptureSession3;
typedef struct {
    HRESULT (STDMETHODCALLTYPE *QueryInterface)(BnIGraphicsCaptureSession3 *This, REFIID riid, void **ppv);
    ULONG   (STDMETHODCALLTYPE *AddRef)(BnIGraphicsCaptureSession3 *This);
    ULONG   (STDMETHODCALLTYPE *Release)(BnIGraphicsCaptureSession3 *This);
    HRESULT (STDMETHODCALLTYPE *GetIids)(BnIGraphicsCaptureSession3 *This, ULONG *iidCount, IID **iids);
    HRESULT (STDMETHODCALLTYPE *GetRuntimeClassName)(BnIGraphicsCaptureSession3 *This, HSTRING *className);
    HRESULT (STDMETHODCALLTYPE *GetTrustLevel)(BnIGraphicsCaptureSession3 *This, TrustLevel *trustLevel);
    HRESULT (STDMETHODCALLTYPE *get_IsBorderRequired)(BnIGraphicsCaptureSession3 *This, uint8_t *value);
    HRESULT (STDMETHODCALLTYPE *put_IsBorderRequired)(BnIGraphicsCaptureSession3 *This, uint8_t value);
} BnIGraphicsCaptureSession3Vtbl;
struct BnIGraphicsCaptureSession3 { const BnIGraphicsCaptureSession3Vtbl *lpVtbl; };

typedef struct BnIGraphicsCaptureSessionStatics BnIGraphicsCaptureSessionStatics;
typedef struct {
    HRESULT (STDMETHODCALLTYPE *QueryInterface)(BnIGraphicsCaptureSessionStatics *This, REFIID riid, void **ppv);
    ULONG   (STDMETHODCALLTYPE *AddRef)(BnIGraphicsCaptureSessionStatics *This);
    ULONG   (STDMETHODCALLTYPE *Release)(BnIGraphicsCaptureSessionStatics *This);
    HRESULT (STDMETHODCALLTYPE *GetIids)(BnIGraphicsCaptureSessionStatics *This, ULONG *iidCount, IID **iids);
    HRESULT (STDMETHODCALLTYPE *GetRuntimeClassName)(BnIGraphicsCaptureSessionStatics *This, HSTRING *className);
    HRESULT (STDMETHODCALLTYPE *GetTrustLevel)(BnIGraphicsCaptureSessionStatics *This, TrustLevel *trustLevel);
    HRESULT (STDMETHODCALLTYPE *IsSupported)(BnIGraphicsCaptureSessionStatics *This, uint8_t *result);
} BnIGraphicsCaptureSessionStaticsVtbl;
struct BnIGraphicsCaptureSessionStatics { const BnIGraphicsCaptureSessionStaticsVtbl *lpVtbl; };

typedef struct BnIDirect3D11CaptureFramePool BnIDirect3D11CaptureFramePool;
typedef struct {
    HRESULT (STDMETHODCALLTYPE *QueryInterface)(BnIDirect3D11CaptureFramePool *This, REFIID riid, void **ppv);
    ULONG   (STDMETHODCALLTYPE *AddRef)(BnIDirect3D11CaptureFramePool *This);
    ULONG   (STDMETHODCALLTYPE *Release)(BnIDirect3D11CaptureFramePool *This);
    HRESULT (STDMETHODCALLTYPE *GetIids)(BnIDirect3D11CaptureFramePool *This, ULONG *iidCount, IID **iids);
    HRESULT (STDMETHODCALLTYPE *GetRuntimeClassName)(BnIDirect3D11CaptureFramePool *This, HSTRING *className);
    HRESULT (STDMETHODCALLTYPE *GetTrustLevel)(BnIDirect3D11CaptureFramePool *This, TrustLevel *trustLevel);
    HRESULT (STDMETHODCALLTYPE *Recreate)(
        BnIDirect3D11CaptureFramePool *This,
        IInspectable *device,
        int32_t pixelFormat,
        int32_t numberOfBuffers,
        BnSizeInt32 size
    );
    HRESULT (STDMETHODCALLTYPE *TryGetNextFrame)(BnIDirect3D11CaptureFramePool *This, BnIDirect3D11CaptureFrame **value);
    HRESULT (STDMETHODCALLTYPE *add_FrameArrived)(BnIDirect3D11CaptureFramePool *This, void *handler, int64_t *token);
    HRESULT (STDMETHODCALLTYPE *remove_FrameArrived)(BnIDirect3D11CaptureFramePool *This, int64_t token);
    HRESULT (STDMETHODCALLTYPE *CreateCaptureSession)(
        BnIDirect3D11CaptureFramePool *This,
        BnIGraphicsCaptureItem *item,
        BnIGraphicsCaptureSession **result
    );
    HRESULT (STDMETHODCALLTYPE *get_DispatcherQueue)(BnIDirect3D11CaptureFramePool *This, IInspectable **value);
} BnIDirect3D11CaptureFramePoolVtbl;
struct BnIDirect3D11CaptureFramePool { const BnIDirect3D11CaptureFramePoolVtbl *lpVtbl; };

typedef struct BnIDirect3D11CaptureFramePoolStatics2 BnIDirect3D11CaptureFramePoolStatics2;
typedef struct {
    HRESULT (STDMETHODCALLTYPE *QueryInterface)(BnIDirect3D11CaptureFramePoolStatics2 *This, REFIID riid, void **ppv);
    ULONG   (STDMETHODCALLTYPE *AddRef)(BnIDirect3D11CaptureFramePoolStatics2 *This);
    ULONG   (STDMETHODCALLTYPE *Release)(BnIDirect3D11CaptureFramePoolStatics2 *This);
    HRESULT (STDMETHODCALLTYPE *GetIids)(BnIDirect3D11CaptureFramePoolStatics2 *This, ULONG *iidCount, IID **iids);
    HRESULT (STDMETHODCALLTYPE *GetRuntimeClassName)(BnIDirect3D11CaptureFramePoolStatics2 *This, HSTRING *className);
    HRESULT (STDMETHODCALLTYPE *GetTrustLevel)(BnIDirect3D11CaptureFramePoolStatics2 *This, TrustLevel *trustLevel);
    HRESULT (STDMETHODCALLTYPE *CreateFreeThreaded)(
        BnIDirect3D11CaptureFramePoolStatics2 *This,
        IInspectable *device,
        int32_t pixelFormat,
        int32_t numberOfBuffers,
        BnSizeInt32 size,
        BnIDirect3D11CaptureFramePool **result
    );
} BnIDirect3D11CaptureFramePoolStatics2Vtbl;
struct BnIDirect3D11CaptureFramePoolStatics2 { const BnIDirect3D11CaptureFramePoolStatics2Vtbl *lpVtbl; };

/* --- Helpers --- */

static HRESULT bn_wgc_get_factory(const wchar_t *class_name, REFIID riid, void **out_factory) {
    *out_factory = NULL;
    HSTRING_HEADER hdr;
    HSTRING hstr = NULL;
    size_t len = wcslen(class_name);
    HRESULT hr = WindowsCreateStringReference(class_name, (UINT32)len, &hdr, &hstr);
    if (FAILED(hr)) return hr;
    return RoGetActivationFactory(hstr, riid, out_factory);
}

static HRESULT bn_wgc_close(void *obj) {
    if (!obj) return S_OK;
    IUnknown *unk = (IUnknown *)obj;
    BnIClosable *closable = NULL;
    HRESULT hr = IUnknown_QueryInterface(unk, &BN_IID_IClosable, (void **)&closable);
    if (FAILED(hr) || !closable) return hr;
    hr = closable->lpVtbl->Close(closable);
    closable->lpVtbl->Release(closable);
    return hr;
}

static bool bn_win_mkdir_p(const wchar_t *path_w) {
    if (!path_w || path_w[0] == L'\0') return false;
    size_t len = wcslen(path_w);
    wchar_t *tmp = (wchar_t *)malloc((len + 1) * sizeof(wchar_t));
    if (!tmp) return false;
    memcpy(tmp, path_w, (len + 1) * sizeof(wchar_t));

    size_t start = 0;
    if (len >= 2 && tmp[1] == L':') {
        start = (len >= 3 && (tmp[2] == L'\\' || tmp[2] == L'/')) ? 3 : 2;
    } else if (len >= 2 && (tmp[0] == L'\\' || tmp[0] == L'/') && (tmp[1] == L'\\' || tmp[1] == L'/')) {
        /* UNC path \\server\share\... skip server and share components. */
        size_t i = 2;
        int slashes = 0;
        while (i < len && slashes < 2) {
            if (tmp[i] == L'\\' || tmp[i] == L'/') slashes++;
            i++;
        }
        start = i;
    }

    for (size_t i = start; i <= len; i++) {
        if (tmp[i] == L'\\' || tmp[i] == L'/' || tmp[i] == L'\0') {
            if (i == 0) continue;
            wchar_t saved = tmp[i];
            tmp[i] = L'\0';
            DWORD attr = GetFileAttributesW(tmp);
            if (attr == INVALID_FILE_ATTRIBUTES) {
                if (!CreateDirectoryW(tmp, NULL)) {
                    DWORD err = GetLastError();
                    if (err != ERROR_ALREADY_EXISTS) {
                        free(tmp);
                        return false;
                    }
                }
            } else if ((attr & FILE_ATTRIBUTE_DIRECTORY) == 0) {
                free(tmp);
                return false;
            }
            tmp[i] = saved;
        }
    }
    free(tmp);
    return true;
}

static bool bn_win_dir_is_empty(const wchar_t *dir_w, bool *out_empty) {
    *out_empty = true;
    size_t len = wcslen(dir_w);
    wchar_t *pattern = (wchar_t *)malloc((len + 3) * sizeof(wchar_t));
    if (!pattern) return false;
    memcpy(pattern, dir_w, len * sizeof(wchar_t));
    size_t pos = len;
    if (pos > 0 && pattern[pos - 1] != L'\\' && pattern[pos - 1] != L'/') {
        pattern[pos++] = L'\\';
    }
    pattern[pos++] = L'*';
    pattern[pos] = L'\0';

    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW(pattern, &fd);
    free(pattern);
    if (h == INVALID_HANDLE_VALUE) {
        return GetLastError() == ERROR_FILE_NOT_FOUND;
    }
    bool empty = true;
    do {
        if (wcscmp(fd.cFileName, L".") != 0 && wcscmp(fd.cFileName, L"..") != 0) {
            empty = false;
            break;
        }
    } while (FindNextFileW(h, &fd));
    FindClose(h);
    *out_empty = empty;
    return true;
}

static bool bn_win_write_all(
    const wchar_t *path_w,
    const uint8_t *data,
    size_t len,
    bool create_new,
    bool *out_created
) {
    if (out_created) *out_created = false;
    HANDLE h = CreateFileW(
        path_w,
        GENERIC_WRITE,
        0,
        NULL,
        create_new ? CREATE_NEW : CREATE_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        NULL
    );
    if (h == INVALID_HANDLE_VALUE) return false;
    if (out_created) *out_created = true;

    size_t off = 0;
    bool ok = true;
    while (off < len) {
        size_t rem = len - off;
        DWORD chunk = rem > 0x10000000u ? 0x10000000u : (DWORD)rem;
        DWORD written = 0;
        if (!WriteFile(h, data + off, chunk, &written, NULL) || written != chunk) {
            ok = false;
            break;
        }
        off += written;
    }
    if (!CloseHandle(h)) ok = false;
    return ok;
}

static bool bn_win_join_path_w(const wchar_t *dir_w, const wchar_t *name_w, wchar_t **out) {
    size_t dlen = wcslen(dir_w);
    size_t nlen = wcslen(name_w);
    bool need_sep = (dlen > 0 && dir_w[dlen - 1] != L'\\' && dir_w[dlen - 1] != L'/');
    wchar_t *p = (wchar_t *)malloc((dlen + (need_sep ? 1 : 0) + nlen + 1) * sizeof(wchar_t));
    if (!p) return false;
    memcpy(p, dir_w, dlen * sizeof(wchar_t));
    size_t pos = dlen;
    if (need_sep) p[pos++] = L'\\';
    memcpy(p + pos, name_w, nlen * sizeof(wchar_t));
    p[pos + nlen] = L'\0';
    *out = p;
    return true;
}

static bool bn_win_stats_enabled(void) {
    wchar_t buf[16];
    DWORD n = GetEnvironmentVariableW(L"SCREENPLAY_NATIVE_CAPTURE_STATS", buf, 16);
    return n == 1 && buf[0] == L'1';
}

/* --- Capture state & error reporting --- */

typedef struct {
    char code[64];
    char message[512];
} BnCapErr;

static void bn_cap_err_set(BnCapErr *err, const char *code, const char *msg) {
    snprintf(err->code, sizeof(err->code), "%s", code ? code : "capture_failed");
    snprintf(err->message, sizeof(err->message), "%s", msg ? msg : "Capture failed.");
}

static void bn_cap_err_os(BnCapErr *err, const char *ctx, HRESULT hr) {
    snprintf(err->code, sizeof(err->code), "%s", "os_error");
    snprintf(
        err->message,
        sizeof(err->message),
        "A Windows call failed (%s: 0x%08lx): check that the target window is responsive and accessible at the same integrity level.",
        ctx ? ctx : "WGC",
        (unsigned long)hr
    );
}

typedef struct {
    double t;
    uint64_t hash;
    double mean_rgb[3];
} BnCapDiag;

typedef struct {
    ID3D11Device *d3d_device;
    ID3D11DeviceContext *d3d_ctx;
    IInspectable *d3d_rt_device;
    BnIDirect3D11CaptureFramePool *pool;
    BnIGraphicsCaptureSession *session;
    IWICImagingFactory *wic;
    ID3D11Texture2D *staging;
    UINT staging_w;
    UINT staging_h;
    DXGI_FORMAT staging_fmt;
    int32_t width;
    int32_t height;
    double qpc_offset_ms;
} BnWgcCtx;

static void bn_wgc_ctx_destroy(BnWgcCtx *ctx, bool close_rt) {
    if (ctx->staging) ID3D11Texture2D_Release(ctx->staging);
    if (ctx->wic) IWICImagingFactory_Release(ctx->wic);
    if (ctx->session) {
        if (close_rt) (void)bn_wgc_close(ctx->session);
        ctx->session->lpVtbl->Release(ctx->session);
    }
    if (ctx->pool) {
        if (close_rt) (void)bn_wgc_close(ctx->pool);
        ctx->pool->lpVtbl->Release(ctx->pool);
    }
    if (ctx->d3d_rt_device) {
        if (close_rt) (void)bn_wgc_close(ctx->d3d_rt_device);
        IInspectable_Release(ctx->d3d_rt_device);
    }
    if (ctx->d3d_ctx) ID3D11DeviceContext_Release(ctx->d3d_ctx);
    if (ctx->d3d_device) ID3D11Device_Release(ctx->d3d_device);
    memset(ctx, 0, sizeof(*ctx));
}

static bool bn_wgc_setup(HWND hwnd, BnWgcCtx *ctx, BnCapErr *err) {
    memset(ctx, 0, sizeof(*ctx));

    /* Check GraphicsCaptureSession::IsSupported(). */
    BnIGraphicsCaptureSessionStatics *sess_statics = NULL;
    HRESULT hr = bn_wgc_get_factory(
        L"Windows.Graphics.Capture.GraphicsCaptureSession",
        &BN_IID_IGraphicsCaptureSessionStatics,
        (void **)&sess_statics
    );
    if (FAILED(hr) || !sess_statics) {
        bn_cap_err_os(err, "GraphicsCaptureSession statics", hr);
        return false;
    }
    uint8_t supported = 0;
    hr = sess_statics->lpVtbl->IsSupported(sess_statics, &supported);
    sess_statics->lpVtbl->Release(sess_statics);
    if (FAILED(hr)) {
        bn_cap_err_os(err, "GraphicsCaptureSession.IsSupported", hr);
        return false;
    }
    if (!supported) {
        bn_cap_err_set(
            err,
            "capture_unavailable",
            "Use a Windows build and graphics device supporting Windows.Graphics.Capture."
        );
        return false;
    }

    /* Create D3D11 hardware device with BGRA support, falling back to WARP on headless VMs. */
    hr = D3D11CreateDevice(
        NULL,
        D3D_DRIVER_TYPE_HARDWARE,
        NULL,
        D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        NULL,
        0,
        D3D11_SDK_VERSION,
        &ctx->d3d_device,
        NULL,
        &ctx->d3d_ctx
    );
    if (FAILED(hr) || !ctx->d3d_device || !ctx->d3d_ctx) {
        if (ctx->d3d_ctx) {
            ID3D11DeviceContext_Release(ctx->d3d_ctx);
            ctx->d3d_ctx = NULL;
        }
        if (ctx->d3d_device) {
            ID3D11Device_Release(ctx->d3d_device);
            ctx->d3d_device = NULL;
        }
        hr = D3D11CreateDevice(
            NULL,
            D3D_DRIVER_TYPE_WARP,
            NULL,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            NULL,
            0,
            D3D11_SDK_VERSION,
            &ctx->d3d_device,
            NULL,
            &ctx->d3d_ctx
        );
    }
    if (FAILED(hr) || !ctx->d3d_device || !ctx->d3d_ctx) {
        bn_cap_err_os(err, "D3D11CreateDevice", hr);
        bn_wgc_ctx_destroy(ctx, false);
        return false;
    }

    /* Wrap IDXGIDevice into WinRT IDirect3DDevice. */
    IDXGIDevice *dxgi = NULL;
    hr = ID3D11Device_QueryInterface(ctx->d3d_device, &BN_IID_IDXGIDevice, (void **)&dxgi);
    if (FAILED(hr) || !dxgi) {
        bn_cap_err_os(err, "QueryInterface(IDXGIDevice)", hr);
        bn_wgc_ctx_destroy(ctx, false);
        return false;
    }
    IInspectable *rt_insp = NULL;
    hr = CreateDirect3D11DeviceFromDXGIDevice(dxgi, &rt_insp);
    IDXGIDevice_Release(dxgi);
    if (FAILED(hr) || !rt_insp) {
        bn_cap_err_os(err, "CreateDirect3D11DeviceFromDXGIDevice", hr);
        bn_wgc_ctx_destroy(ctx, false);
        return false;
    }
    hr = IInspectable_QueryInterface(rt_insp, &BN_IID_IDirect3DDevice, (void **)&ctx->d3d_rt_device);
    IInspectable_Release(rt_insp);
    if (FAILED(hr) || !ctx->d3d_rt_device) {
        bn_cap_err_os(err, "QueryInterface(IDirect3DDevice)", hr);
        bn_wgc_ctx_destroy(ctx, false);
        return false;
    }

    /* Create GraphicsCaptureItem for target HWND without picker/consent prompt. */
    BnIGraphicsCaptureItemInterop *interop = NULL;
    hr = bn_wgc_get_factory(
        L"Windows.Graphics.Capture.GraphicsCaptureItem",
        &BN_IID_IGraphicsCaptureItemInterop,
        (void **)&interop
    );
    if (FAILED(hr) || !interop) {
        bn_cap_err_os(err, "GraphicsCaptureItem interop factory", hr);
        bn_wgc_ctx_destroy(ctx, true);
        return false;
    }
    BnIGraphicsCaptureItem *item = NULL;
    hr = interop->lpVtbl->CreateForWindow(interop, hwnd, &BN_IID_IGraphicsCaptureItem, (void **)&item);
    interop->lpVtbl->Release(interop);
    if (FAILED(hr) || !item) {
        bn_cap_err_os(err, "IGraphicsCaptureItemInterop.CreateForWindow", hr);
        bn_wgc_ctx_destroy(ctx, true);
        return false;
    }

    BnSizeInt32 size = {0, 0};
    hr = item->lpVtbl->get_Size(item, &size);
    if (FAILED(hr) || size.Width <= 0 || size.Height <= 0) {
        item->lpVtbl->Release(item);
        bn_cap_err_os(err, "GraphicsCaptureItem.get_Size", hr);
        bn_wgc_ctx_destroy(ctx, true);
        return false;
    }
    ctx->width = size.Width;
    ctx->height = size.Height;

    /* Create free-threaded frame pool (3 buffers). */
    BnIDirect3D11CaptureFramePoolStatics2 *pool_statics = NULL;
    hr = bn_wgc_get_factory(
        L"Windows.Graphics.Capture.Direct3D11CaptureFramePool",
        &BN_IID_IDirect3D11CaptureFramePoolStatics2,
        (void **)&pool_statics
    );
    if (FAILED(hr) || !pool_statics) {
        item->lpVtbl->Release(item);
        bn_cap_err_os(err, "Direct3D11CaptureFramePool statics2", hr);
        bn_wgc_ctx_destroy(ctx, true);
        return false;
    }
    hr = pool_statics->lpVtbl->CreateFreeThreaded(
        pool_statics,
        ctx->d3d_rt_device,
        BN_DXGI_FORMAT_B8G8R8A8_UNORM_VAL,
        3,
        size,
        &ctx->pool
    );
    pool_statics->lpVtbl->Release(pool_statics);
    if (FAILED(hr) || !ctx->pool) {
        item->lpVtbl->Release(item);
        bn_cap_err_os(err, "CreateFreeThreaded", hr);
        bn_wgc_ctx_destroy(ctx, true);
        return false;
    }

    hr = ctx->pool->lpVtbl->CreateCaptureSession(ctx->pool, item, &ctx->session);
    item->lpVtbl->Release(item);
    if (FAILED(hr) || !ctx->session) {
        bn_cap_err_os(err, "CreateCaptureSession", hr);
        bn_wgc_ctx_destroy(ctx, true);
        return false;
    }

    /* Require cursor capture and yellow capture border to be disabled. */
    BnIGraphicsCaptureSession2 *sess2 = NULL;
    BnIGraphicsCaptureSession3 *sess3 = NULL;
    HRESULT hq2 = ctx->session->lpVtbl->QueryInterface(ctx->session, &BN_IID_IGraphicsCaptureSession2, (void **)&sess2);
    HRESULT hq3 = ctx->session->lpVtbl->QueryInterface(ctx->session, &BN_IID_IGraphicsCaptureSession3, (void **)&sess3);
    if (FAILED(hq2) || !sess2 || FAILED(hq3) || !sess3) {
        if (sess2) sess2->lpVtbl->Release(sess2);
        if (sess3) sess3->lpVtbl->Release(sess3);
        bn_cap_err_set(
            err,
            "capture_unsafe",
            "Use isolated mode because cursor or border suppression was not accepted."
        );
        bn_wgc_ctx_destroy(ctx, true);
        return false;
    }
    uint8_t cur_enabled = 1;
    uint8_t border_req = 1;
    HRESULT hc1 = sess2->lpVtbl->put_IsCursorCaptureEnabled(sess2, 0);
    HRESULT hc2 = sess2->lpVtbl->get_IsCursorCaptureEnabled(sess2, &cur_enabled);
    HRESULT hb1 = sess3->lpVtbl->put_IsBorderRequired(sess3, 0);
    HRESULT hb2 = sess3->lpVtbl->get_IsBorderRequired(sess3, &border_req);
    sess2->lpVtbl->Release(sess2);
    sess3->lpVtbl->Release(sess3);
    if (FAILED(hc1) || FAILED(hc2) || FAILED(hb1) || FAILED(hb2) || cur_enabled != 0 || border_req != 0) {
        bn_cap_err_set(
            err,
            "capture_unsafe",
            "Use isolated mode because cursor or border suppression was not accepted."
        );
        bn_wgc_ctx_destroy(ctx, true);
        return false;
    }

    /* Create WIC factory for JPEG encoding. */
    hr = CoCreateInstance(
        &CLSID_WICImagingFactory,
        NULL,
        CLSCTX_INPROC_SERVER,
        &IID_IWICImagingFactory,
        (void **)&ctx->wic
    );
    if (FAILED(hr) || !ctx->wic) {
        bn_cap_err_os(err, "CoCreateInstance(WICImagingFactory)", hr);
        bn_wgc_ctx_destroy(ctx, true);
        return false;
    }

    /* Calibrate QPC ticks to Unix epoch ms using midpoint of two reads. */
    LARGE_INTEGER freq, q0, q1;
    if (!QueryPerformanceFrequency(&freq) || freq.QuadPart <= 0 ||
        !QueryPerformanceCounter(&q0)) {
        bn_cap_err_set(err, "os_error", "QueryPerformanceCounter failed during capture calibration.");
        bn_wgc_ctx_destroy(ctx, true);
        return false;
    }
    double wall = bn_win_now_ms();
    QueryPerformanceCounter(&q1);
    ctx->qpc_offset_ms = wall - ((double)q0.QuadPart + (double)q1.QuadPart) * 500.0 / (double)freq.QuadPart;
    return true;
}

static bool bn_wgc_encode_frame(
    BnWgcCtx *ctx,
    BnIDirect3D11CaptureFrame *frame,
    double quality,
    bool compute_stats,
    uint8_t **bgr_buf,
    size_t *bgr_cap,
    uint64_t *out_hash,
    double out_mean_rgb[3],
    IStream **out_stream,
    const uint8_t **out_jpeg_ptr,
    size_t *out_jpeg_len,
    HGLOBAL *out_hmem,
    BnCapErr *err
) {
    *out_stream = NULL;
    *out_jpeg_ptr = NULL;
    *out_jpeg_len = 0;
    *out_hmem = NULL;

    IInspectable *surface = NULL;
    HRESULT hr = frame->lpVtbl->get_Surface(frame, &surface);
    if (FAILED(hr) || !surface) {
        bn_cap_err_os(err, "frame.get_Surface", hr);
        return false;
    }

    BnIDirect3DDxgiInterfaceAccess *access = NULL;
    hr = IInspectable_QueryInterface(surface, &BN_IID_IDirect3DDxgiInterfaceAccess, (void **)&access);
    IInspectable_Release(surface);
    if (FAILED(hr) || !access) {
        bn_cap_err_os(err, "QueryInterface(IDirect3DDxgiInterfaceAccess)", hr);
        return false;
    }

    ID3D11Texture2D *src_tex = NULL;
    hr = access->lpVtbl->GetInterface(access, &BN_IID_ID3D11Texture2D, (void **)&src_tex);
    access->lpVtbl->Release(access);
    if (FAILED(hr) || !src_tex) {
        bn_cap_err_os(err, "GetInterface(ID3D11Texture2D)", hr);
        return false;
    }

    D3D11_TEXTURE2D_DESC desc;
    ID3D11Texture2D_GetDesc(src_tex, &desc);
    if (desc.Width < (UINT)ctx->width || desc.Height < (UINT)ctx->height) {
        ID3D11Texture2D_Release(src_tex);
        bn_cap_err_set(err, "capture_failed", "The frame surface is too small: retry capture.");
        return false;
    }

    if (!ctx->staging || ctx->staging_w != desc.Width || ctx->staging_h != desc.Height || ctx->staging_fmt != desc.Format) {
        if (ctx->staging) {
            ID3D11Texture2D_Release(ctx->staging);
            ctx->staging = NULL;
        }
        D3D11_TEXTURE2D_DESC sdesc = desc;
        sdesc.MipLevels = 1;
        sdesc.ArraySize = 1;
        sdesc.SampleDesc.Count = 1;
        sdesc.SampleDesc.Quality = 0;
        sdesc.Usage = D3D11_USAGE_STAGING;
        sdesc.BindFlags = 0;
        sdesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        sdesc.MiscFlags = 0;
        hr = ID3D11Device_CreateTexture2D(ctx->d3d_device, &sdesc, NULL, &ctx->staging);
        if (FAILED(hr) || !ctx->staging) {
            ID3D11Texture2D_Release(src_tex);
            bn_cap_err_os(err, "CreateTexture2D(staging)", hr);
            return false;
        }
        ctx->staging_w = desc.Width;
        ctx->staging_h = desc.Height;
        ctx->staging_fmt = desc.Format;
    }

    ID3D11DeviceContext_CopyResource(ctx->d3d_ctx, (ID3D11Resource *)ctx->staging, (ID3D11Resource *)src_tex);
    ID3D11Texture2D_Release(src_tex);

    D3D11_MAPPED_SUBRESOURCE mapped;
    memset(&mapped, 0, sizeof(mapped));
    hr = ID3D11DeviceContext_Map(ctx->d3d_ctx, (ID3D11Resource *)ctx->staging, 0, D3D11_MAP_READ, 0, &mapped);
    if (FAILED(hr) || !mapped.pData) {
        bn_cap_err_os(err, "ID3D11DeviceContext.Map", hr);
        return false;
    }

    size_t w = (size_t)ctx->width;
    size_t h = (size_t)ctx->height;
    size_t bgr_stride = w * 3;
    size_t bgr_len = bgr_stride * h;
    if ((size_t)mapped.RowPitch < w * 4) {
        ID3D11DeviceContext_Unmap(ctx->d3d_ctx, (ID3D11Resource *)ctx->staging, 0);
        bn_cap_err_set(err, "capture_failed", "The frame surface pitch is too small: retry capture.");
        return false;
    }
    if (*bgr_cap < bgr_len) {
        uint8_t *tmp = (uint8_t *)realloc(*bgr_buf, bgr_len);
        if (!tmp) {
            ID3D11DeviceContext_Unmap(ctx->d3d_ctx, (ID3D11Resource *)ctx->staging, 0);
            bn_cap_err_set(err, "capture_failed", "Out of memory allocating frame buffer.");
            return false;
        }
        *bgr_buf = tmp;
        *bgr_cap = bgr_len;
    }

    uint64_t hash = 14695981039346656037ULL;
    uint64_t sum_r = 0, sum_g = 0, sum_b = 0;
    const uint8_t *src_base = (const uint8_t *)mapped.pData;
    uint8_t *dst_base = *bgr_buf;
    for (size_t y = 0; y < h; y++) {
        const uint8_t *sr = src_base + y * (size_t)mapped.RowPitch;
        uint8_t *dr = dst_base + y * bgr_stride;
        for (size_t x = 0; x < w; x++) {
            uint8_t b = sr[x * 4 + 0];
            uint8_t g = sr[x * 4 + 1];
            uint8_t r = sr[x * 4 + 2];
            dr[x * 3 + 0] = b;
            dr[x * 3 + 1] = g;
            dr[x * 3 + 2] = r;
            if (compute_stats) {
                sum_r += r;
                sum_g += g;
                sum_b += b;
                hash = (hash ^ (uint64_t)r) * 1099511628211ULL;
                hash = (hash ^ (uint64_t)g) * 1099511628211ULL;
                hash = (hash ^ (uint64_t)b) * 1099511628211ULL;
            }
        }
    }
    ID3D11DeviceContext_Unmap(ctx->d3d_ctx, (ID3D11Resource *)ctx->staging, 0);

    if (compute_stats) {
        double pixels = (double)(w * h);
        *out_hash = hash;
        out_mean_rgb[0] = (double)sum_r / pixels;
        out_mean_rgb[1] = (double)sum_g / pixels;
        out_mean_rgb[2] = (double)sum_b / pixels;
    }

    /* Encode BGR24 pixels to JPEG via WIC into an in-memory IStream. */
    IStream *mem_stream = NULL;
    hr = CreateStreamOnHGlobal(NULL, TRUE, &mem_stream);
    if (FAILED(hr) || !mem_stream) {
        bn_cap_err_os(err, "CreateStreamOnHGlobal", hr);
        return false;
    }

    IWICBitmapEncoder *encoder = NULL;
    /* Instantiates CLSID_WICJpegEncoder via the JPEG container format GUID. */
    hr = IWICImagingFactory_CreateEncoder(ctx->wic, &GUID_ContainerFormatJpeg, NULL, &encoder);
    if (FAILED(hr) || !encoder) {
        IStream_Release(mem_stream);
        bn_cap_err_os(err, "CreateEncoder(JPEG)", hr);
        return false;
    }

    hr = IWICBitmapEncoder_Initialize(encoder, mem_stream, WICBitmapEncoderNoCache);
    IWICBitmapFrameEncode *frame_enc = NULL;
    IPropertyBag2 *props = NULL;
    if (SUCCEEDED(hr)) {
        hr = IWICBitmapEncoder_CreateNewFrame(encoder, &frame_enc, &props);
    }
    if (SUCCEEDED(hr) && props) {
        wchar_t qname[] = L"ImageQuality";
        PROPBAG2 opt;
        memset(&opt, 0, sizeof(opt));
        opt.pstrName = qname;
        VARIANT val;
        memset(&val, 0, sizeof(val));
        val.vt = VT_R4;
        val.fltVal = (FLOAT)(quality / 100.0);
        hr = IPropertyBag2_Write(props, 1, &opt, &val);
    }
    if (SUCCEEDED(hr)) hr = IWICBitmapFrameEncode_Initialize(frame_enc, props);
    if (SUCCEEDED(hr)) hr = IWICBitmapFrameEncode_SetSize(frame_enc, (UINT)w, (UINT)h);

    WICPixelFormatGUID fmt = GUID_WICPixelFormat24bppBGR;
    if (SUCCEEDED(hr)) hr = IWICBitmapFrameEncode_SetPixelFormat(frame_enc, &fmt);
    if (SUCCEEDED(hr) && !IsEqualGUID(&fmt, &GUID_WICPixelFormat24bppBGR)) {
        hr = WINCODEC_ERR_UNSUPPORTEDPIXELFORMAT;
    }
    if (SUCCEEDED(hr)) {
        hr = IWICBitmapFrameEncode_WritePixels(frame_enc, (UINT)h, (UINT)bgr_stride, (UINT)bgr_len, dst_base);
    }
    if (SUCCEEDED(hr)) hr = IWICBitmapFrameEncode_Commit(frame_enc);
    if (SUCCEEDED(hr)) hr = IWICBitmapEncoder_Commit(encoder);

    if (props) IPropertyBag2_Release(props);
    if (frame_enc) IWICBitmapFrameEncode_Release(frame_enc);
    IWICBitmapEncoder_Release(encoder);

    if (FAILED(hr)) {
        IStream_Release(mem_stream);
        bn_cap_err_os(err, "WIC JPEG encode", hr);
        return false;
    }

    STATSTG stat;
    memset(&stat, 0, sizeof(stat));
    hr = IStream_Stat(mem_stream, &stat, STATFLAG_NONAME);
    if (FAILED(hr)) {
        IStream_Release(mem_stream);
        bn_cap_err_os(err, "IStream.Stat", hr);
        return false;
    }
    HGLOBAL hmem = NULL;
    hr = GetHGlobalFromStream(mem_stream, &hmem);
    if (FAILED(hr) || !hmem) {
        IStream_Release(mem_stream);
        bn_cap_err_os(err, "GetHGlobalFromStream", hr);
        return false;
    }
    const uint8_t *jptr = (const uint8_t *)GlobalLock(hmem);
    if (!jptr) {
        IStream_Release(mem_stream);
        bn_cap_err_set(err, "capture_failed", "GlobalLock failed for encoded JPEG buffer.");
        return false;
    }

    *out_stream = mem_stream;
    *out_jpeg_ptr = jptr;
    *out_jpeg_len = (size_t)stat.cbSize.QuadPart;
    *out_hmem = hmem;
    return true;
}

static bool bn_wgc_run_loop(
    BnWgcCtx *ctx,
    bool is_screenshot,
    const wchar_t *target_w,
    double quality,
    double origin,
    double started,
    volatile LONG *stop_flag,
    BnStrBuf *out_json,
    BnCapErr *err
) {
    BnFrameRec *frames = NULL;
    size_t frames_len = 0, frames_cap = 0;
    BnCapDiag *diags = NULL;
    size_t diags_len = 0, diags_cap = 0;
    uint64_t dropped = 0;
    bool write_stats = !is_screenshot && bn_win_stats_enabled();
    double deadline_ms = bn_win_qpc_ms() + 5000.0;
    uint8_t *bgr_buf = NULL;
    size_t bgr_cap = 0;
    bool ok = true;

    for (;;) {
        if (!is_screenshot && stop_flag && InterlockedCompareExchange(stop_flag, 0, 0) != 0) {
            break;
        }
        if (is_screenshot && bn_win_qpc_ms() >= deadline_ms) {
            bn_cap_err_set(
                err,
                "capture_failed",
                "No frame arrived within five seconds: check the window is visible and retry."
            );
            ok = false;
            break;
        }

        BnIDirect3D11CaptureFrame *frame = NULL;
        HRESULT hr = ctx->pool->lpVtbl->TryGetNextFrame(ctx->pool, &frame);
        if ((hr == S_OK && !frame) || hr == E_POINTER) {
            Sleep(2);
            continue;
        }
        if (FAILED(hr) || !frame) {
            bn_cap_err_os(err, "TryGetNextFrame", hr);
            ok = false;
            break;
        }

        BnSizeInt32 fsize = {0, 0};
        hr = frame->lpVtbl->get_ContentSize(frame, &fsize);
        if (FAILED(hr)) {
            (void)bn_wgc_close(frame);
            frame->lpVtbl->Release(frame);
            bn_cap_err_os(err, "frame.get_ContentSize", hr);
            ok = false;
            break;
        }
        if (fsize.Width != ctx->width || fsize.Height != ctx->height) {
            dropped++;
            (void)bn_wgc_close(frame);
            frame->lpVtbl->Release(frame);
            continue;
        }

        double arrived = bn_win_now_ms();
        int64_t rel_ticks = 0;
        hr = frame->lpVtbl->get_SystemRelativeTime(frame, &rel_ticks);
        if (FAILED(hr)) {
            (void)bn_wgc_close(frame);
            frame->lpVtbl->Release(frame);
            bn_cap_err_os(err, "frame.get_SystemRelativeTime", hr);
            ok = false;
            break;
        }
        double t = ctx->qpc_offset_ms + (double)rel_ticks / 10000.0;
        double enc_start = bn_win_qpc_ms();

        uint64_t hash = 0;
        double mean_rgb[3] = {0.0, 0.0, 0.0};
        IStream *mem_stream = NULL;
        const uint8_t *jptr = NULL;
        size_t jlen = 0;
        HGLOBAL hmem = NULL;
        bool enc_ok = bn_wgc_encode_frame(
            ctx, frame, quality, write_stats,
            &bgr_buf, &bgr_cap, &hash, mean_rgb,
            &mem_stream, &jptr, &jlen, &hmem, err
        );
        (void)bn_wgc_close(frame);
        frame->lpVtbl->Release(frame);
        if (!enc_ok) {
            ok = false;
            break;
        }

        if (is_screenshot) {
            static volatile LONG shot_seq = 0;
            LONG seq = InterlockedIncrement(&shot_seq);
            size_t plen = wcslen(target_w);
            wchar_t tmp_suffix[80];
            swprintf(
                tmp_suffix,
                80,
                L".%lu.%ld.part",
                (unsigned long)GetCurrentProcessId(),
                (long)seq
            );
            size_t slen = wcslen(tmp_suffix);
            wchar_t *tmp_w = (wchar_t *)malloc((plen + slen + 1) * sizeof(wchar_t));
            if (!tmp_w) {
                GlobalUnlock(hmem);
                IStream_Release(mem_stream);
                bn_cap_err_set(err, "capture_failed", "Out of memory.");
                ok = false;
                break;
            }
            memcpy(tmp_w, target_w, plen * sizeof(wchar_t));
            memcpy(tmp_w + plen, tmp_suffix, (slen + 1) * sizeof(wchar_t));

            bool tmp_created = false;
            bool wrote = bn_win_write_all(tmp_w, jptr, jlen, true, &tmp_created);
            DWORD write_err = wrote ? 0 : GetLastError();
            GlobalUnlock(hmem);
            IStream_Release(mem_stream);
            bool linked = wrote && (CreateHardLinkW(target_w, tmp_w, NULL) != 0);
            DWORD link_err = linked ? 0 : (wrote ? GetLastError() : write_err);
            if (tmp_created) DeleteFileW(tmp_w);
            free(tmp_w);
            if (!linked) {
                snprintf(err->code, sizeof(err->code), "%s", "capture_failed");
                snprintf(
                    err->message,
                    sizeof(err->message),
                    "Could not save the screenshot (Win32 error %lu): choose a new writable path.",
                    (unsigned long)link_err
                );
                ok = false;
                break;
            }
            ok = bn_sb_append(out_json, "{\"width\":") &&
                 bn_sb_append_i64(out_json, (int64_t)ctx->width) &&
                 bn_sb_append(out_json, ",\"height\":") &&
                 bn_sb_append_i64(out_json, (int64_t)ctx->height) &&
                 bn_sb_append_char(out_json, '}');
            break;
        }

        /* Recording frame: write to .<file>.part and atomically rename. */
        char file_name[64];
        bn_format_frame_file(file_name, (uint64_t)frames_len, t, origin);
        wchar_t *file_w = NULL;
        size_t file_wlen = 0;
        bool name_ok = bn_win_utf8_to_wide(file_name, strlen(file_name), &file_w, &file_wlen);
        wchar_t *tmp_name_w = NULL;
        wchar_t *tmp_w = NULL;
        wchar_t *dst_w = NULL;
        if (name_ok) {
            tmp_name_w = (wchar_t *)malloc((file_wlen + 7) * sizeof(wchar_t));
            if (tmp_name_w) {
                tmp_name_w[0] = L'.';
                memcpy(tmp_name_w + 1, file_w, file_wlen * sizeof(wchar_t));
                memcpy(tmp_name_w + 1 + file_wlen, L".part", 6 * sizeof(wchar_t));
            }
            name_ok = tmp_name_w &&
                      bn_win_join_path_w(target_w, tmp_name_w, &tmp_w) &&
                      bn_win_join_path_w(target_w, file_w, &dst_w);
        }
        bool tmp_created = false;
        bool wrote = name_ok && bn_win_write_all(tmp_w, jptr, jlen, false, &tmp_created);
        GlobalUnlock(hmem);
        IStream_Release(mem_stream);
        bool moved = wrote && (MoveFileExW(tmp_w, dst_w, MOVEFILE_REPLACE_EXISTING) != 0);
        if (!moved && tmp_created && tmp_w) DeleteFileW(tmp_w);
        free(file_w);
        free(tmp_name_w);
        free(tmp_w);
        free(dst_w);

        if (!moved) {
            bn_cap_err_set(
                err,
                "capture_failed",
                "The frames could not be written: choose an empty writable capture directory with enough free space."
            );
            ok = false;
            break;
        }

        double encode_ms = bn_win_qpc_ms() - enc_start;
        if (frames_len == frames_cap) {
            size_t next = frames_cap ? frames_cap * 2 : 128;
            BnFrameRec *tmp = (BnFrameRec *)realloc(frames, next * sizeof(BnFrameRec));
            if (!tmp) {
                bn_cap_err_set(err, "capture_failed", "Out of memory recording frame index.");
                ok = false;
                break;
            }
            frames = tmp;
            frames_cap = next;
        }
        frames[frames_len].t = t;
        memcpy(frames[frames_len].file, file_name, sizeof(file_name));
        frames[frames_len].arrived = arrived;
        frames[frames_len].encode_ms = encode_ms;
        frames_len++;

        if (write_stats) {
            if (diags_len == diags_cap) {
                size_t next = diags_cap ? diags_cap * 2 : 128;
                BnCapDiag *tmp = (BnCapDiag *)realloc(diags, next * sizeof(BnCapDiag));
                if (!tmp) {
                    bn_cap_err_set(err, "capture_failed", "Out of memory recording frame stats.");
                    ok = false;
                    break;
                }
                diags = tmp;
                diags_cap = next;
            }
            diags[diags_len].t = t;
            diags[diags_len].hash = hash;
            diags[diags_len].mean_rgb[0] = mean_rgb[0];
            diags[diags_len].mean_rgb[1] = mean_rgb[1];
            diags[diags_len].mean_rgb[2] = mean_rgb[2];
            diags_len++;
        }
    }

    if (ok && !is_screenshot) {
        double stopped = bn_win_now_ms();
        if (write_stats) {
            BnStrBuf stats;
            bn_sb_init(&stats);
            bool sok = bn_sb_append(&stats, "{\"width\":") &&
                       bn_sb_append_i64(&stats, (int64_t)ctx->width) &&
                       bn_sb_append(&stats, ",\"height\":") &&
                       bn_sb_append_i64(&stats, (int64_t)ctx->height) &&
                       bn_sb_append(&stats, ",\"frames\":[");
            for (size_t i = 0; sok && i < diags_len; i++) {
                char hbuf[24];
                snprintf(hbuf, sizeof(hbuf), "%016llx", (unsigned long long)diags[i].hash);
                if (i > 0) sok = bn_sb_append_char(&stats, ',');
                sok = sok &&
                      bn_sb_append(&stats, "{\"t\":") &&
                      bn_sb_append_f64_precise(&stats, diags[i].t) &&
                      bn_sb_append(&stats, ",\"fnv1a64\":") &&
                      bn_sb_append_json_str(&stats, hbuf) &&
                      bn_sb_append(&stats, ",\"meanRgb\":[") &&
                      bn_sb_append_f64_precise(&stats, diags[i].mean_rgb[0]) &&
                      bn_sb_append_char(&stats, ',') &&
                      bn_sb_append_f64_precise(&stats, diags[i].mean_rgb[1]) &&
                      bn_sb_append_char(&stats, ',') &&
                      bn_sb_append_f64_precise(&stats, diags[i].mean_rgb[2]) &&
                      bn_sb_append(&stats, "]}");
            }
            sok = sok &&
                  bn_sb_append(&stats, "],\"dropped\":") &&
                  bn_sb_append_u64(&stats, dropped) &&
                  bn_sb_append(&stats, ",\"cursor\":false,\"border\":false}");
            wchar_t *stats_w = NULL;
            if (sok && bn_win_join_path_w(target_w, L"capture-stats.json", &stats_w)) {
                (void)bn_win_write_all(stats_w, (const uint8_t *)stats.data, stats.len, false, NULL);
                free(stats_w);
            }
            bn_sb_free(&stats);
        }
        ok = bn_build_capture_stop_json(
            out_json,
            frames,
            frames_len,
            origin,
            started,
            stopped,
            0,
            dropped,
            (size_t)ctx->width,
            (size_t)ctx->height
        );
        if (!ok) {
            bn_cap_err_set(err, "capture_failed", "Out of memory building captureStop response.");
        }
    }

    free(bgr_buf);
    free(frames);
    free(diags);
    return ok;
}

/* --- Background recording worker --- */

struct BnWinCapture {
    HWND hwnd;
    wchar_t *dir_w;
    double quality;
    HANDLE ready_event;
    HANDLE thread;
    volatile LONG stop_flag;

    bool init_ok;
    double origin;
    double started;
    int32_t width;
    int32_t height;

    bool run_ok;
    BnStrBuf stop_json;
    BnCapErr err;
};

static unsigned __stdcall bn_win_capture_thread(void *arg) {
    BnWinCapture *cap = (BnWinCapture *)arg;
    HRESULT ro_hr = RoInitialize(RO_INIT_MULTITHREADED);
    bool ro_init = SUCCEEDED(ro_hr);

    if (!ro_init && ro_hr != RPC_E_CHANGED_MODE) {
        bn_cap_err_os(&cap->err, "RoInitialize", ro_hr);
        SetEvent(cap->ready_event);
        return 1;
    }

    BnWgcCtx ctx;
    if (!bn_wgc_setup(cap->hwnd, &ctx, &cap->err)) {
        SetEvent(cap->ready_event);
        if (ro_init) RoUninitialize();
        return 1;
    }

    cap->origin = bn_win_now_ms();
    HRESULT hr = ctx.session->lpVtbl->StartCapture(ctx.session);
    if (FAILED(hr)) {
        bn_cap_err_os(&cap->err, "StartCapture", hr);
        bn_wgc_ctx_destroy(&ctx, true);
        SetEvent(cap->ready_event);
        if (ro_init) RoUninitialize();
        return 1;
    }
    cap->started = bn_win_now_ms();
    cap->width = ctx.width;
    cap->height = ctx.height;
    cap->init_ok = true;
    SetEvent(cap->ready_event);

    cap->run_ok = bn_wgc_run_loop(
        &ctx,
        false,
        cap->dir_w,
        cap->quality,
        cap->origin,
        cap->started,
        &cap->stop_flag,
        &cap->stop_json,
        &cap->err
    );
    bn_wgc_ctx_destroy(&ctx, true);
    if (ro_init) RoUninitialize();
    return cap->run_ok ? 0 : 1;
}

static void bn_win_capture_free(BnWinCapture *cap) {
    if (!cap) return;
    if (cap->thread) CloseHandle(cap->thread);
    if (cap->ready_event) CloseHandle(cap->ready_event);
    free(cap->dir_w);
    bn_sb_free(&cap->stop_json);
    free(cap);
}

void bn_win_capture_destroy(BnWinCapture *cap) {
    if (!cap) return;
    InterlockedExchange(&cap->stop_flag, 1);
    if (cap->thread) WaitForSingleObject(cap->thread, INFINITE);
    bn_win_capture_free(cap);
}

/* --- Shared capture parameter validation --- */

static int32_t bn_win_parse_capture_params(
    BnWinHost *host,
    const BnJsonVal *req,
    HWND *out_hwnd,
    double *out_quality
) {
    if (host->capture) {
        return bn_win_set_error(host, "capture_running", "A capture is already running: stop it first.");
    }
    const BnJsonVal *fmt = bn_json_get(req, "format");
    if (!bn_json_is_null(fmt)) {
        if (!bn_json_is_str(fmt)) {
            return bn_win_set_error(host, "bad_params", "format must be \"jpeg\".");
        }
        if (!bn_json_str_eq(fmt, "jpeg")) {
            return bn_win_set_error_fmt(
                host,
                "unsupported_format",
                "format \"%s\" is not supported: use \"jpeg\".",
                fmt->u.str.ptr
            );
        }
    }
    double quality = 92.0;
    const BnJsonVal *jq = bn_json_get(req, "quality");
    if (!bn_json_is_null(jq)) {
        if (!bn_json_as_f64(jq, &quality)) {
            return bn_win_set_error(host, "bad_params", "quality must be a number from 1 to 100");
        }
    }
    if (!isfinite(quality) || quality < 1.0 || quality > 100.0) {
        return bn_win_set_error(host, "bad_params", "quality is 1 to 100");
    }
    const BnJsonVal *jcursor = bn_json_get(req, "cursor");
    if (!bn_json_is_null(jcursor)) {
        if (!bn_json_is_bool(jcursor)) {
            return bn_win_set_error(host, "bad_params", "cursor must be a boolean.");
        }
        if (jcursor->u.b) {
            return bn_win_set_error(
                host,
                "bad_params",
                "cursor: true is not supported on Windows: the capture always leaves the pointer out, and screenplay draws its own."
            );
        }
    }
    const BnJsonVal *jfilter = bn_json_get(req, "filter");
    if (!bn_json_is_null(jfilter)) {
        if (!bn_json_is_str(jfilter)) {
            return bn_win_set_error(host, "bad_params", "filter must be a string.");
        }
        if (!bn_json_str_eq(jfilter, "window")) {
            return bn_win_set_error_fmt(
                host,
                "bad_params",
                "No capture filter \"%s\" on Windows: only \"window\".",
                jfilter->u.str.ptr
            );
        }
    }
    const BnJsonVal *wid_val = bn_json_get(req, "windowId");
    if (!bn_json_is_str(wid_val) || wid_val->u.str.len == 0) {
        return bn_win_set_error(host, "bad_params", "windowId is required: the string the windows command gave");
    }
    if (!bn_win_parse_hwnd(host, wid_val->u.str.ptr, out_hwnd)) return 1;
    *out_quality = quality;
    return 0;
}

/* --- Command entrypoints --- */

int32_t bn_win_cmd_screenshot(BnWinHost *host, const BnJsonVal *req) {
    HWND hwnd = NULL;
    double quality = 92.0;
    int32_t rc = bn_win_parse_capture_params(host, req, &hwnd, &quality);
    if (rc != 0) return rc;

    const BnJsonVal *path_val = bn_json_get(req, "path");
    if (!bn_json_is_str(path_val) || path_val->u.str.len == 0) {
        return bn_win_set_error(host, "bad_params", "path is required: the file the screenshot goes in");
    }
    if (bn_json_str_has_nul(path_val)) {
        return bn_win_set_error(host, "bad_params", "Remove embedded NUL characters from path.");
    }
    wchar_t *path_w = NULL;
    size_t path_wlen = 0;
    if (!bn_win_utf8_to_wide(path_val->u.str.ptr, path_val->u.str.len, &path_w, &path_wlen)) {
        return bn_win_set_error(host, "bad_params", "Invalid UTF-8 path.");
    }
    (void)path_wlen;

    HRESULT ro_hr = RoInitialize(RO_INIT_MULTITHREADED);
    bool ro_init = SUCCEEDED(ro_hr);
    BnCapErr err;
    memset(&err, 0, sizeof(err));
    if (!ro_init && ro_hr != RPC_E_CHANGED_MODE) {
        free(path_w);
        return bn_win_set_os_error(host, "RoInitialize", ro_hr);
    }

    BnWgcCtx ctx;
    if (!bn_wgc_setup(hwnd, &ctx, &err)) {
        free(path_w);
        if (ro_init) RoUninitialize();
        return bn_win_set_error(host, err.code, err.message);
    }

    double origin = bn_win_now_ms();
    HRESULT hr = ctx.session->lpVtbl->StartCapture(ctx.session);
    if (FAILED(hr)) {
        bn_wgc_ctx_destroy(&ctx, true);
        free(path_w);
        if (ro_init) RoUninitialize();
        return bn_win_set_os_error(host, "StartCapture", hr);
    }
    double started = bn_win_now_ms();
    bool ok = bn_wgc_run_loop(&ctx, true, path_w, quality, origin, started, NULL, &host->result, &err);
    bn_wgc_ctx_destroy(&ctx, true);
    free(path_w);
    if (ro_init) RoUninitialize();
    if (!ok) return bn_win_set_error(host, err.code, err.message);
    return 0;
}

int32_t bn_win_cmd_capture_start(BnWinHost *host, const BnJsonVal *req) {
    HWND hwnd = NULL;
    double quality = 92.0;
    int32_t rc = bn_win_parse_capture_params(host, req, &hwnd, &quality);
    if (rc != 0) return rc;

    const BnJsonVal *dir_val = bn_json_get(req, "dir");
    if (!bn_json_is_str(dir_val)) {
        return bn_win_set_error(host, "bad_params", "dir is required: the folder the frames go in");
    }
    if (bn_json_str_has_nul(dir_val)) {
        return bn_win_set_error(host, "bad_params", "Remove embedded NUL characters from dir.");
    }
    wchar_t *dir_w = NULL;
    size_t dir_wlen = 0;
    if (!bn_win_utf8_to_wide(dir_val->u.str.ptr, dir_val->u.str.len, &dir_w, &dir_wlen) || dir_wlen == 0) {
        free(dir_w);
        return bn_win_set_error(host, "bad_params", "dir is required: the folder the frames go in");
    }

    if (!bn_win_mkdir_p(dir_w)) {
        free(dir_w);
        return bn_win_set_error(
            host,
            "capture_failed",
            "The frames could not be written: choose an empty writable capture directory with enough free space."
        );
    }
    bool empty = false;
    if (!bn_win_dir_is_empty(dir_w, &empty)) {
        free(dir_w);
        return bn_win_set_error(
            host,
            "capture_failed",
            "The frames could not be written: choose an empty writable capture directory with enough free space."
        );
    }
    if (!empty) {
        free(dir_w);
        return bn_win_set_error(
            host,
            "directory_not_empty",
            "Choose an empty capture directory to preserve existing files."
        );
    }

    BnWinCapture *cap = (BnWinCapture *)calloc(1, sizeof(BnWinCapture));
    if (!cap) {
        free(dir_w);
        return -1;
    }
    cap->hwnd = hwnd;
    cap->dir_w = dir_w;
    cap->quality = quality;
    bn_sb_init(&cap->stop_json);
    cap->ready_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!cap->ready_event) {
        bn_win_capture_free(cap);
        return -1;
    }

    uintptr_t th = _beginthreadex(NULL, 0, bn_win_capture_thread, cap, 0, NULL);
    if (th == 0) {
        bn_win_capture_free(cap);
        return bn_win_set_error(
            host,
            "capture_failed",
            "Restart the helper because capture initialization stopped unexpectedly."
        );
    }
    cap->thread = (HANDLE)th;
    WaitForSingleObject(cap->ready_event, INFINITE);

    if (!cap->init_ok) {
        WaitForSingleObject(cap->thread, INFINITE);
        int32_t erc = bn_win_set_error(
            host,
            cap->err.code[0] ? cap->err.code : "capture_failed",
            cap->err.message[0] ? cap->err.message : "Restart the helper because capture initialization stopped unexpectedly."
        );
        bn_win_capture_free(cap);
        return erc;
    }

    double s = bn_win_window_scale(hwnd);
    double bx = 0, by = 0, bw = 0, bh = 0;
    bn_win_logical_bounds(hwnd, &bx, &by, &bw, &bh);

    BnStrBuf *sb = &host->result;
    bn_win_result_reset(host);
    bool ok = bn_sb_append(sb, "{\"origin\":") &&
              bn_sb_append_f64_precise(sb, cap->origin) &&
              bn_sb_append(sb, ",\"width\":") &&
              bn_sb_append_i64(sb, (int64_t)cap->width) &&
              bn_sb_append(sb, ",\"height\":") &&
              bn_sb_append_i64(sb, (int64_t)cap->height) &&
              bn_sb_append(sb, ",\"scale\":") &&
              bn_sb_append_f64_precise(sb, s) &&
              bn_sb_append(sb, ",\"stage\":{\"width\":") &&
              bn_sb_append_f64_precise(sb, (double)cap->width / s) &&
              bn_sb_append(sb, ",\"height\":") &&
              bn_sb_append_f64_precise(sb, (double)cap->height / s) &&
              bn_sb_append(sb, "},\"bounds\":") &&
              bn_win_append_rect_json(sb, bx, by, bw, bh) &&
              bn_sb_append(sb, ",\"filter\":\"window\",\"startMs\":") &&
              bn_sb_append_f64_precise(sb, cap->started - cap->origin) &&
              bn_sb_append_char(sb, '}');
    if (!ok) {
        bn_win_capture_destroy(cap);
        return -1;
    }
    host->capture = cap;
    return 0;
}

int32_t bn_win_cmd_capture_stop(BnWinHost *host) {
    if (!host->capture) {
        return bn_win_set_error(host, "capture_not_running", "No capture is running: call captureStart first.");
    }
    BnWinCapture *cap = host->capture;
    host->capture = NULL;

    InterlockedExchange(&cap->stop_flag, 1);
    WaitForSingleObject(cap->thread, INFINITE);

    int32_t rc = 0;
    if (cap->run_ok) {
        bn_sb_free(&host->result);
        host->result = cap->stop_json;
        bn_sb_init(&cap->stop_json);
    } else {
        rc = bn_win_set_error(
            host,
            cap->err.code[0] ? cap->err.code : "capture_failed",
            cap->err.message[0] ? cap->err.message : "Capture failed."
        );
    }
    bn_win_capture_free(cap);
    return rc;
}

#endif /* _WIN32 */
