#include "bn_host.h"
#include <stdlib.h>
#include <string.h>

typedef struct {
    char *buf;
    size_t len;
} BnLinuxStub;

static const char *BN_LINUX_ERR =
    "{\"code\":\"os_error\",\"message\":\"Native desktop automation is supported on macOS and Windows only.\"}";

uint64_t bn_create(const uint8_t *version_ptr, size_t version_len) {
    (void)version_ptr;
    (void)version_len;
    BnLinuxStub *h = (BnLinuxStub *)calloc(1, sizeof(BnLinuxStub));
    return (uint64_t)(uintptr_t)h;
}

void bn_destroy(uint64_t host) {
    BnLinuxStub *h = (BnLinuxStub *)(uintptr_t)host;
    if (!h) return;
    free(h->buf);
    free(h);
}

int32_t bn_dispatch(uint64_t host, uint32_t cmd_id, const uint8_t *req_json, size_t req_len) {
    (void)cmd_id;
    (void)req_json;
    (void)req_len;
    BnLinuxStub *h = (BnLinuxStub *)(uintptr_t)host;
    if (!h) return -1;
    size_t n = strlen(BN_LINUX_ERR);
    free(h->buf);
    h->buf = (char *)malloc(n + 1);
    if (!h->buf) {
        h->len = 0;
        return -1;
    }
    memcpy(h->buf, BN_LINUX_ERR, n + 1);
    h->len = n;
    return 1;
}

uint64_t bn_result_len(uint64_t host) {
    BnLinuxStub *h = (BnLinuxStub *)(uintptr_t)host;
    return h ? (uint64_t)h->len : 0;
}

int32_t bn_result_copy(uint64_t host, uint8_t *dst, size_t dst_len) {
    BnLinuxStub *h = (BnLinuxStub *)(uintptr_t)host;
    if (!h || !dst || dst_len < h->len) return -1;
    if (h->len > 0) memcpy(dst, h->buf, h->len);
    return 0;
}
