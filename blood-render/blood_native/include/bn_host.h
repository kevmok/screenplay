#ifndef BN_HOST_H
#define BN_HOST_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Canonical command IDs dispatched from pure Blood protocol.blood into the OS host bridge. */
enum {
    BN_CMD_HELLO = 1,
    BN_CMD_WINDOWS = 2,
    BN_CMD_LAUNCH = 3,
    BN_CMD_INVENTORY = 4,
    BN_CMD_ACT = 5,
    BN_CMD_RECTS = 6,
    BN_CMD_SCREENSHOT = 7,
    BN_CMD_CAPTURE_START = 8,
    BN_CMD_CAPTURE_STOP = 9
};

/*
 * Allocate one OS host instance (macOS: NSApplication + AX/ScreenCaptureKit state;
 * Windows: DPI awareness + COM MTA + IUIAutomation6 + WGC state).
 * `version` is the release version string (e.g. "0.8.1") reported by `hello`.
 * Returns an opaque non-zero handle, or 0 on allocation failure.
 */
uint64_t bn_create(const uint8_t *version_ptr, size_t version_len);

/* Stop any active capture and release all OS resources owned by `host`. */
void bn_destroy(uint64_t host);

/*
 * Execute one already-validated command.
 * `req_json` is canonical UTF-8 JSON matching blood-render/blood_native/PROTOCOL.md:
 *   BN_CMD_HELLO         {}
 *   BN_CMD_WINDOWS       {"app":{"bundleId"?:...,"name"?:...,"pid"?:...,"exe"?:...,"path"?:...}}
 *   BN_CMD_LAUNCH        {"app":{...},"args":[...],"urls":[...]}
 *   BN_CMD_INVENTORY     {"windowId":"...","max":500}
 *   BN_CMD_ACT           {"windowId":"...","target"?:{...},"verb":"...","args":{...},"route"?:...,"verifyMs"?:1000,"allowCua":false}
 *   BN_CMD_RECTS         {"windowId":"...","targets":[...]}
 *   BN_CMD_SCREENSHOT    {"windowId":"...","path":"...","quality":92.0,"cursor":false,"filter":"window"}
 *   BN_CMD_CAPTURE_START {"windowId":"...","dir":"...","quality":92.0,"cursor":false,"fps":60,"filter":"window"}
 *   BN_CMD_CAPTURE_STOP  {}
 *
 * Return value:
 *   0  -> success; host response buffer holds the UTF-8 JSON value for `"result"`.
 *   1  -> protocol error; host response buffer holds `{"code":"...","message":"..."}`.
 *  <0  -> internal failure; host response buffer holds `{"code":"os_error","message":"..."}`.
 */
int32_t bn_dispatch(uint64_t host, uint32_t cmd_id, const uint8_t *req_json, size_t req_len);

/* Byte length of the UTF-8 JSON response produced by the most recent `bn_dispatch` call. */
uint64_t bn_result_len(uint64_t host);

/* Copy the response bytes into `dst` (`dst_len >= bn_result_len(host)`). Returns 0 on success. */
int32_t bn_result_copy(uint64_t host, uint8_t *dst, size_t dst_len);

#ifdef __cplusplus
}
#endif

#endif /* BN_HOST_H */
