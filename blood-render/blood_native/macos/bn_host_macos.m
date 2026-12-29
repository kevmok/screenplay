#import "bn_internal.h"
#include <string.h>

static NSString *bn_no_window_msg(NSString *wid) {
    return [NSString stringWithFormat:@"No window %@: call windows again, the app may have closed it.", wid ?: @""];
}

static NSString *bn_host_arch(void) {
#if defined(__aarch64__) || defined(__arm64__)
    return @"arm64";
#elif defined(__x86_64__)
    return @"x86_64";
#else
    return @"unknown";
#endif
}

@implementation BnHost

- (instancetype)initWithVersion:(NSString *)version {
    self = [super init];
    if (self) {
        _version = [version copy] ?: @"0.8.1";
        _refGen = 0;
        _refWindow = @"";
        _refs = [NSMutableArray array];
        _lastResult = [NSData dataWithBytes:"{}" length:2];
    }
    return self;
}

- (void)beginRefs:(NSString *)windowKey {
    _refGen = (uint32_t)(_refGen + 1u);
    _refWindow = [windowKey copy] ?: @"";
    [_refs removeAllObjects];
}

- (NSString *)pushRef:(id)el {
    [_refs addObject:el];
    NSUInteger idx = _refs.count - 1;
    return [NSString stringWithFormat:@"%u.%lu", _refGen, (unsigned long)idx];
}

- (id)getRef:(NSString *)windowKey ref:(NSString *)ref error:(BnErr **)outErr {
    NSRange dot = [ref rangeOfString:@"."];
    if (dot.location == NSNotFound || dot.location == 0 || dot.location + 1 >= ref.length) {
        if (outErr) *outErr = bn_err(@"bad_params", [NSString stringWithFormat:@"ref \"%@\" is not one an inventory gave", ref ?: @""]);
        return nil;
    }
    NSString *gs = [ref substringToIndex:dot.location];
    NSString *is = [ref substringFromIndex:dot.location + 1];
    char *gEnd = NULL, *iEnd = NULL;
    unsigned long gVal = strtoul(gs.UTF8String ?: "", &gEnd, 10);
    unsigned long iVal = strtoul(is.UTF8String ?: "", &iEnd, 10);
    if (!gEnd || *gEnd != '\0' || !iEnd || *iEnd != '\0') {
        if (outErr) *outErr = bn_err(@"bad_params", [NSString stringWithFormat:@"ref \"%@\" is not one an inventory gave", ref ?: @""]);
        return nil;
    }
    if ((uint32_t)gVal != _refGen || ![_refWindow isEqualToString:windowKey ?: @""]) {
        if (outErr) {
            *outErr = bn_err(@"stale_ref",
                             [NSString stringWithFormat:@"ref %@ is from an earlier inventory: call inventory again and use its refs.", ref]);
        }
        return nil;
    }
    if (iVal >= _refs.count) {
        if (outErr) {
            *outErr = bn_err(@"stale_ref",
                             [NSString stringWithFormat:@"ref %@ is not in the last inventory.", ref]);
        }
        return nil;
    }
    return _refs[iVal];
}

- (BOOL)requireAx:(BnErr **)outErr {
    if (AXIsProcessTrusted()) {
        return YES;
    }
    if (outErr) {
        *outErr = bn_err(@"permission_denied",
                         @"Accessibility is off for the app that started screenplay: turn it on in System Settings > Privacy & Security > Accessibility.");
    }
    return NO;
}

- (BnWin *)findWindow:(NSString *)windowId error:(BnErr **)outErr {
    if (![self requireAx:outErr]) return nil;
    if (bn_screen_locked()) {
        if (outErr) {
            *outErr = bn_err(@"screen_locked",
                             @"The screen is locked, and macOS hides every app's windows from accessibility until it's unlocked: unlock the Mac, or record in isolated mode.");
        }
        return nil;
    }
    char *endp = NULL;
    unsigned long widVal = strtoul(windowId.UTF8String ?: "", &endp, 10);
    if (!windowId || windowId.length == 0 || !endp || *endp != '\0' || widVal > UINT32_MAX) {
        if (outErr) *outErr = bn_err(@"window_not_found", bn_no_window_msg(windowId));
        return nil;
    }
    BnCgWin *cg = bn_screen_window((uint32_t)widVal);
    if (!cg) {
        if (outErr) *outErr = bn_err(@"window_not_found", bn_no_window_msg(windowId));
        return nil;
    }
    id appEl = bn_ax_app_element(cg.pid);
    NSArray<NSDictionary *> *wins = bn_ax_app_windows(appEl);
    id foundEl = nil;
    for (NSDictionary *entry in wins) {
        id widObj = entry[@"wid"];
        if ([widObj isKindOfClass:[NSNumber class]] && [(NSNumber *)widObj unsignedIntValue] == cg.windowId) {
            foundEl = entry[@"el"];
            break;
        }
    }
    if (!foundEl) {
        for (NSDictionary *entry in wins) {
            id wEl = entry[@"el"];
            CGRect r = CGRectZero;
            if (bn_ax_rect_of(wEl, &r) &&
                fabs(r.origin.x - cg.bounds.origin.x) < 1.0 &&
                fabs(r.origin.y - cg.bounds.origin.y) < 1.0 &&
                fabs(r.size.width - cg.bounds.size.width) < 1.0 &&
                fabs(r.size.height - cg.bounds.size.height) < 1.0) {
                foundEl = wEl;
                break;
            }
        }
    }
    if (!foundEl) {
        if (outErr) {
            *outErr = bn_err(@"window_not_accessible",
                             [NSString stringWithFormat:@"Window %@ has no accessibility element: it may be minimized, on another Space or not a document window.", windowId]);
        }
        return nil;
    }
    BnWin *win = [[BnWin alloc] init];
    win.key = windowId;
    win.windowId = cg.windowId;
    win.pid = cg.pid;
    win.appEl = appEl;
    win.winEl = foundEl;
    win.bounds = cg.bounds;
    return win;
}

- (id)resolveTarget:(NSDictionary *)target inWindow:(BnWin *)win error:(BnErr **)outErr {
    NSString *ref = bn_json_str(target, @"ref");
    if (ref) {
        return [self getRef:win.key ref:ref error:outErr];
    }
    NSString *ident = bn_json_str(target, @"id");
    if (ident) {
        NSArray<BnWalked *> *walked = bn_ax_walk(win.winEl, 5000, NULL);
        NSMutableArray *found = [NSMutableArray array];
        for (BnWalked *w in walked) {
            if ([w.info.identifier isEqualToString:ident]) {
                [found addObject:w.el];
            }
        }
        if (found.count == 0) {
            if (outErr) {
                *outErr = bn_err(@"target_not_found",
                                 [NSString stringWithFormat:@"No element has id \"%@\" in window %u: check the inventory.", ident, win.windowId]);
            }
            return nil;
        }
        if (found.count > 1) {
            if (outErr) {
                *outErr = bn_err(@"target_ambiguous",
                                 [NSString stringWithFormat:@"%lu elements have id \"%@\": name it by role and name with nth instead.", (unsigned long)found.count, ident]);
            }
            return nil;
        }
        return found[0];
    }
    NSString *role = bn_json_str(target, @"role");
    if (role) {
        NSString *name = bn_json_str(target, @"name");
        NSNumber *nthNum = bn_json_num(target, @"nth");
        NSArray<BnWalked *> *walked = bn_ax_walk(win.winEl, 5000, NULL);
        NSMutableArray *found = [NSMutableArray array];
        for (BnWalked *w in walked) {
            NSString *raw = w.info.role ?: @"";
            NSString *stripped = [raw hasPrefix:@"AX"] ? [raw substringFromIndex:2] : raw;
            BOOL roleOk = [[w.info ariaRole] isEqualToString:role] ||
                          [raw isEqualToString:role] ||
                          [stripped caseInsensitiveCompare:role] == NSOrderedSame;
            BOOL nameOk = (name == nil) || [[w.info displayName] isEqualToString:name];
            if (roleOk && nameOk) {
                [found addObject:w.el];
            }
        }
        NSString *what = name
            ? [NSString stringWithFormat:@"%@ \"%@\"", role, name]
            : role;
        if (found.count == 0) {
            if (outErr) {
                *outErr = bn_err(@"target_not_found",
                                 [NSString stringWithFormat:@"No %@ in window %u: check the inventory.", what, win.windowId]);
            }
            return nil;
        }
        if (nthNum) {
            NSUInteger k = nthNum.unsignedIntegerValue;
            if (k >= found.count) {
                if (outErr) {
                    *outErr = bn_err(@"target_not_found",
                                     [NSString stringWithFormat:@"Only %lu of %@: nth %lu is past the end.", (unsigned long)found.count, what, (unsigned long)k]);
                }
                return nil;
            }
            return found[k];
        }
        if (found.count == 1) {
            return found[0];
        }
        if (outErr) {
            *outErr = bn_err(@"target_ambiguous",
                             [NSString stringWithFormat:@"%lu elements match %@: add nth, or name it by id.", (unsigned long)found.count, what]);
        }
        return nil;
    }
    if (outErr) *outErr = bn_err(@"bad_params", @"target needs one of ref, id or role");
    return nil;
}

- (BnCuaClient *)ensureCua:(BnErr **)outErr {
    if (!_cua) {
        _cua = [[BnCuaClient alloc] initWithVersion:_version error:outErr];
    }
    return _cua;
}

- (NSData *)handleHello:(BnErr **)outErr {
    BnApp *permHost = bn_screen_permission_host();
    id hostVal = permHost ? @{
        @"name": permHost.name ?: @"",
        @"bundleId": permHost.bundleId ?: @"",
        @"path": permHost.path ?: @"",
        @"pid": @(permHost.pid),
    } : [NSNull null];
    NSDictionary *res = @{
        @"os": @"macos",
        @"arch": bn_host_arch(),
        @"version": _version ?: @"0.8.1",
        @"permissions": @{
            @"accessibility": AXIsProcessTrusted() ? @YES : @NO,
            @"screenRecording": CGPreflightScreenCaptureAccess() ? @YES : @NO,
        },
        @"permissionHost": hostVal,
        @"screenLocked": bn_screen_locked() ? @YES : @NO,
    };
    return bn_json_data(res, outErr);
}

- (NSData *)handleWindows:(NSDictionary *)req error:(BnErr **)outErr {
    NSDictionary *sel = bn_json_dict(req, @"app") ?: @{};
    NSArray<BnApp *> *allApps = bn_screen_running();
    NSMutableSet<NSNumber *> *pids = [NSMutableSet set];
    for (BnApp *a in allApps) {
        if (bn_screen_matches(a, sel)) {
            [pids addObject:@(a.pid)];
        }
    }
    if (pids.count == 0) {
        if (outErr) {
            *outErr = bn_err(@"app_not_found", @"No running app matches: launch it first, or check the bundle id, name or pid.");
        }
        return nil;
    }
    BOOL trusted = AXIsProcessTrusted();
    NSMutableArray *out = [NSMutableArray array];
    for (BnCgWin *w in bn_screen_list(kCGWindowListOptionAll)) {
        if (![pids containsObject:@(w.pid)] || w.layer != 0 || w.bounds.size.width < 2.0 || w.bounds.size.height < 2.0) {
            continue;
        }
        NSString *title = bn_screen_title_of(w.windowId);
        BOOL minimized = NO;
        if (trusted) {
            id appEl = bn_ax_app_element(w.pid);
            for (NSDictionary *entry in bn_ax_app_windows(appEl)) {
                id widObj = entry[@"wid"];
                if ([widObj isKindOfClass:[NSNumber class]] && [(NSNumber *)widObj unsignedIntValue] == w.windowId) {
                    NSArray *v = bn_ax_attrs(entry[@"el"], @[@"AXTitle", @"AXMinimized"]);
                    if (title.length == 0 && v.count > 0) {
                        title = bn_ax_val_text(v[0]);
                    }
                    if (v.count > 1 && bn_cf_is_bool(v[1])) {
                        minimized = CFBooleanGetValue((__bridge CFBooleanRef)v[1]);
                    }
                    break;
                }
            }
        }
        double cx = w.bounds.origin.x + w.bounds.size.width / 2.0;
        double cy = w.bounds.origin.y + w.bounds.size.height / 2.0;
        [out addObject:@{
            @"windowId": [NSString stringWithFormat:@"%u", w.windowId],
            @"pid": @(w.pid),
            @"title": title ?: @"",
            @"bounds": bn_rect_dict(w.bounds),
            @"scale": @(bn_screen_scale_at(cx, cy)),
            @"onScreen": w.onScreen ? @YES : @NO,
            @"minimized": minimized ? @YES : @NO,
        }];
    }
    return bn_json_data(out, outErr);
}

- (NSData *)handleLaunch:(NSDictionary *)req error:(BnErr **)outErr {
    const char *env = getenv("SCREENPLAY_NATIVE_LAUNCH");
    if (!env || strcmp(env, "nsworkspace") != 0) {
        if (outErr) {
            *outErr = bn_err(@"no_background_launch",
                             @"macOS has no launch route that keeps a new app's window under yours: start the app yourself, or with Cua Driver's launch_app, then call windows.");
        }
        return nil;
    }
    NSDictionary *sel = bn_json_dict(req, @"app") ?: @{};
    NSArray<NSString *> *args = bn_json_arr(req, @"args") ?: @[];
    NSArray<NSString *> *urls = bn_json_arr(req, @"urls") ?: @[];
    int32_t pid = 0;
    if (!bn_screen_launch_inactive(sel, args, urls, &pid, outErr)) {
        return nil;
    }
    return bn_json_data(@{@"pid": @(pid), @"route": @"NSWorkspace.openApplication(activates: false)"}, outErr);
}

- (NSData *)handleInventory:(NSDictionary *)req error:(BnErr **)outErr {
    NSString *windowId = bn_json_str(req, @"windowId") ?: @"";
    NSUInteger maxCount = bn_json_num(req, @"max") ? bn_json_num(req, @"max").unsignedIntegerValue : 500;
    /* Every inventory call retires the refs before it, even one that fails. */
    [self beginRefs:windowId];
    BnWin *win = [self findWindow:windowId error:outErr];
    if (!win) return nil;
    BOOL complete = YES;
    NSArray<BnWalked *> *walked = bn_ax_walk(win.winEl, maxCount, &complete);
    NSMutableArray *nodes = [NSMutableArray arrayWithCapacity:walked.count];
    for (BnWalked *w in walked) {
        NSString *ref = [self pushRef:w.el];
        [nodes addObject:bn_ax_node_dict(win, ref, w.info, w.el, YES)];
    }
    return bn_json_data(@{@"nodes": nodes, @"complete": complete ? @YES : @NO}, outErr);
}

- (NSData *)handleRects:(NSDictionary *)req error:(BnErr **)outErr {
    NSString *windowId = bn_json_str(req, @"windowId") ?: @"";
    NSArray *targets = bn_json_arr(req, @"targets") ?: @[];
    BnWin *win = [self findWindow:windowId error:outErr];
    if (!win) return nil;
    double t = bn_now_ms();
    NSMutableArray *rects = [NSMutableArray arrayWithCapacity:targets.count];
    for (id tg in targets) {
        if (![tg isKindOfClass:[NSDictionary class]]) {
            [rects addObject:[NSNull null]];
            continue;
        }
        id el = [self resolveTarget:(NSDictionary *)tg inWindow:win error:nil];
        CGRect r = CGRectZero;
        if (el && bn_ax_rect_of(el, &r)) {
            [rects addObject:bn_rect_dict([win stageRect:r])];
        } else {
            [rects addObject:[NSNull null]];
        }
    }
    id minObj = bn_ax_attr_or_nil(win.winEl, @"AXMinimized");
    BOOL minimized = (bn_cf_is_bool(minObj) && CFBooleanGetValue((__bridge CFBooleanRef)minObj));
    return bn_json_data(@{
        @"t": @(t),
        @"rects": rects,
        @"bounds": bn_rect_dict(win.bounds),
        @"minimized": minimized ? @YES : @NO,
    }, outErr);
}

@end

uint64_t bn_create(const uint8_t *version_ptr, size_t version_len) {
    @autoreleasepool {
        if ([NSThread isMainThread]) {
            (void)[NSApplication sharedApplication];
        }
        NSString *version = @"0.8.1";
        if (version_ptr && version_len > 0) {
            NSString *s = [[NSString alloc] initWithBytes:version_ptr length:version_len encoding:NSUTF8StringEncoding];
            if (s && s.length > 0) version = s;
        }
        BnHost *host = [[BnHost alloc] initWithVersion:version];
        if (!host) return 0;
        return (uint64_t)(uintptr_t)CFBridgingRetain(host);
    }
}

void bn_destroy(uint64_t host_handle) {
    if (host_handle == 0) return;
    @autoreleasepool {
        BnHost *host = CFBridgingRelease((CFTypeRef)(uintptr_t)host_handle);
        if (host.capture) {
            BnCaptureRunning *cap = host.capture;
            host.capture = nil;
            [cap stopWithError:nil];
        }
        if (host.cua) {
            [host.cua close];
            host.cua = nil;
        }
    }
}

int32_t bn_dispatch(uint64_t host_handle, uint32_t cmd_id, const uint8_t *req_json, size_t req_len) {
    if (host_handle == 0) return -1;
    @autoreleasepool {
        BnHost *host = (__bridge BnHost *)(void *)(uintptr_t)host_handle;
        BnErr *err = nil;
        NSDictionary *req = bn_parse_json_object(req_json, req_len, &err);
        NSData *res = nil;

        if (!err) {
            switch (cmd_id) {
                case BN_CMD_HELLO:
                    res = [host handleHello:&err];
                    break;
                case BN_CMD_WINDOWS:
                    res = [host handleWindows:req error:&err];
                    break;
                case BN_CMD_LAUNCH:
                    res = [host handleLaunch:req error:&err];
                    break;
                case BN_CMD_INVENTORY:
                    res = [host handleInventory:req error:&err];
                    break;
                case BN_CMD_ACT: {
                    NSDictionary *receipt = bn_act_dispatch(host, req, &err);
                    if (receipt) res = bn_json_data(receipt, &err);
                    break;
                }
                case BN_CMD_RECTS:
                    res = [host handleRects:req error:&err];
                    break;
                case BN_CMD_SCREENSHOT:
                    if (host.capture) {
                        err = bn_err(@"capture_running", @"A capture is already running: stop it first.");
                    } else {
                        NSDictionary *still = bn_capture_screenshot(req, &err);
                        if (still) res = bn_json_data(still, &err);
                    }
                    break;
                case BN_CMD_CAPTURE_START:
                    if (host.capture) {
                        err = bn_err(@"capture_running", @"A capture is already running: stop it first.");
                    } else {
                        NSDictionary *startRes = nil;
                        BnCaptureRunning *cap = bn_capture_start(req, &startRes, &err);
                        if (cap && startRes) {
                            host.capture = cap;
                            res = bn_json_data(startRes, &err);
                        }
                    }
                    break;
                case BN_CMD_CAPTURE_STOP:
                    if (!host.capture) {
                        err = bn_err(@"capture_not_running", @"No capture is running: call captureStart first.");
                    } else {
                        BnCaptureRunning *cap = host.capture;
                        host.capture = nil;
                        res = [cap stopWithError:&err];
                    }
                    break;
                default:
                    err = bn_err(@"unknown_cmd", [NSString stringWithFormat:@"Unknown command id %u.", cmd_id]);
                    break;
            }
        }

        if (err || !res) {
            NSString *code = err ? err.code : @"os_error";
            NSString *msg = err ? err.message : @"Unexpected host error.";
            host.lastResult = bn_err_json_data(code, msg);
            return err ? err.status : -1;
        }
        host.lastResult = res;
        return 0;
    }
}

uint64_t bn_result_len(uint64_t host_handle) {
    if (host_handle == 0) return 0;
    BnHost *host = (__bridge BnHost *)(void *)(uintptr_t)host_handle;
    return (uint64_t)host.lastResult.length;
}

int32_t bn_result_copy(uint64_t host_handle, uint8_t *dst, size_t dst_len) {
    if (host_handle == 0) return -1;
    BnHost *host = (__bridge BnHost *)(void *)(uintptr_t)host_handle;
    size_t n = host.lastResult.length;
    if (n == 0) return 0;
    if (!dst || dst_len < n) return -1;
    memcpy(dst, host.lastResult.bytes, n);
    return 0;
}
