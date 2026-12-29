#import "bn_internal.h"
#include <libproc.h>
#include <sys/proc_info.h>
#include <unistd.h>

void bn_screen_pump(void) {
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.0, false);
}

static BOOL bn_dict_num(NSDictionary *d, NSString *k, double *out) {
    id v = d[k];
    if ([v isKindOfClass:[NSNumber class]]) {
        *out = [(NSNumber *)v doubleValue];
        return YES;
    }
    return NO;
}

NSArray<BnCgWin *> *bn_screen_list(uint32_t option) {
    CFArrayRef raw = CGWindowListCopyWindowInfo(option, kCGNullWindowID);
    if (!raw) {
        return @[];
    }
    NSArray *arr = CFBridgingRelease(raw);
    NSMutableArray<BnCgWin *> *out = [NSMutableArray arrayWithCapacity:arr.count];
    for (id item in arr) {
        if (![item isKindOfClass:[NSDictionary class]]) {
            continue;
        }
        NSDictionary *d = (NSDictionary *)item;
        NSDictionary *b = [d[@"kCGWindowBounds"] isKindOfClass:[NSDictionary class]] ? d[@"kCGWindowBounds"] : nil;
        double wid = 0, pid = 0;
        if (!b || !bn_dict_num(d, @"kCGWindowNumber", &wid) || !bn_dict_num(d, @"kCGWindowOwnerPID", &pid)) {
            continue;
        }
        double layer = 0, onscreen = 0, bx = 0, by = 0, bw = 0, bh = 0;
        bn_dict_num(d, @"kCGWindowLayer", &layer);
        bn_dict_num(d, @"kCGWindowIsOnscreen", &onscreen);
        bn_dict_num(b, @"X", &bx);
        bn_dict_num(b, @"Y", &by);
        bn_dict_num(b, @"Width", &bw);
        bn_dict_num(b, @"Height", &bh);
        BnCgWin *w = [[BnCgWin alloc] init];
        w.windowId = (uint32_t)wid;
        w.pid = (int32_t)pid;
        w.layer = (int32_t)layer;
        w.onScreen = (onscreen != 0.0);
        w.bounds = CGRectMake(bx, by, bw, bh);
        [out addObject:w];
    }
    return out;
}

NSString *bn_screen_title_of(uint32_t windowId) {
    CFArrayRef raw = CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, windowId);
    if (!raw) {
        return @"";
    }
    NSArray *arr = CFBridgingRelease(raw);
    if (arr.count == 0) {
        return @"";
    }
    NSDictionary *d = [arr[0] isKindOfClass:[NSDictionary class]] ? arr[0] : nil;
    id name = d[@"kCGWindowName"];
    return [name isKindOfClass:[NSString class]] ? (NSString *)name : @"";
}

BnCgWin *bn_screen_window(uint32_t windowId) {
    for (BnCgWin *w in bn_screen_list(kCGWindowListOptionAll)) {
        if (w.windowId == windowId) {
            return w;
        }
    }
    return nil;
}

BOOL bn_screen_locked(void) {
    CFDictionaryRef raw = CGSessionCopyCurrentDictionary();
    if (!raw) {
        return NO;
    }
    NSDictionary *d = CFBridgingRelease(raw);
    id v = d[@"CGSSessionScreenIsLocked"];
    if ([v isKindOfClass:[NSNumber class]]) {
        return [(NSNumber *)v boolValue];
    }
    return NO;
}

double bn_screen_scale_at(double x, double y) {
    CGDirectDisplayID ids[8];
    uint32_t count = 0;
    CGGetDisplaysWithPoint(CGPointMake(x, y), 8, ids, &count);
    CGDirectDisplayID d = (count > 0) ? ids[0] : CGMainDisplayID();
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(d);
    if (!mode) {
        return 1.0;
    }
    size_t pw = CGDisplayModeGetPixelWidth(mode);
    size_t w = CGDisplayModeGetWidth(mode);
    CGDisplayModeRelease(mode);
    double s = (double)pw / (double)(w > 0 ? w : 1);
    return (s > 0.0) ? s : 1.0;
}

void bn_screen_display_at(double x, double y, uint32_t *outDisplayId, CGRect *outBounds) {
    CGDirectDisplayID ids[8];
    uint32_t count = 0;
    CGGetDisplaysWithPoint(CGPointMake(x, y), 8, ids, &count);
    CGDirectDisplayID d = (count > 0) ? ids[0] : CGMainDisplayID();
    if (outDisplayId) {
        *outDisplayId = d;
    }
    if (outBounds) {
        *outBounds = CGDisplayBounds(d);
    }
}

static BnApp *bn_app_of(NSRunningApplication *a) {
    BnApp *app = [[BnApp alloc] init];
    app.pid = a.processIdentifier;
    app.bundleId = a.bundleIdentifier ?: @"";
    app.name = a.localizedName ?: @"";
    app.exe = a.executableURL.path ?: @"";
    app.path = a.bundleURL.path ?: @"";
    return app;
}

NSArray<BnApp *> *bn_screen_running(void) {
    bn_screen_pump();
    NSArray<NSRunningApplication *> *list = [NSWorkspace sharedWorkspace].runningApplications;
    NSMutableArray<BnApp *> *out = [NSMutableArray arrayWithCapacity:list.count];
    for (NSRunningApplication *a in list) {
        [out addObject:bn_app_of(a)];
    }
    return out;
}

BnApp *bn_screen_app_by_pid(int32_t pid) {
    NSRunningApplication *a = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
    return a ? bn_app_of(a) : nil;
}

static BOOL bn_parent_pid(int32_t pid, int32_t *outPpid) {
    struct proc_bsdshortinfo info;
    memset(&info, 0, sizeof(info));
    int n = proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &info, (int)sizeof(info));
    if (n >= (int)sizeof(info) && info.pbsi_ppid > 0 && (int32_t)info.pbsi_ppid != pid) {
        *outPpid = (int32_t)info.pbsi_ppid;
        return YES;
    }
    return NO;
}

BnApp *bn_screen_permission_host(void) {
    bn_screen_pump();
    int32_t pid = getpid();
    BnApp *fallback = nil;
    BnApp *outer = nil;
    for (int i = 0; i < 32; i++) {
        int32_t ppid = 0;
        if (!bn_parent_pid(pid, &ppid) || ppid <= 1) {
            break;
        }
        BnApp *app = bn_screen_app_by_pid(ppid);
        if (app) {
            if (app.path.length > 0 && [app.path hasSuffix:@".app"] && ![app.path containsString:@".app/Contents/"]) {
                outer = app;
            } else if (!fallback && (app.name.length > 0 || app.bundleId.length > 0)) {
                fallback = app;
            }
        }
        pid = ppid;
    }
    return outer ?: fallback;
}

static NSString *bn_strip_trailing_slashes(NSString *p) {
    NSString *s = p;
    while (s.length > 1 && [s hasSuffix:@"/"]) {
        s = [s substringToIndex:s.length - 1];
    }
    return s;
}

BOOL bn_screen_matches(BnApp *app, NSDictionary *sel) {
    NSNumber *pid = bn_json_num(sel, @"pid");
    if (pid && (int64_t)app.pid != pid.longLongValue) {
        return NO;
    }
    NSString *bundleId = bn_json_str(sel, @"bundleId");
    if (bundleId && ![app.bundleId isEqualToString:bundleId]) {
        return NO;
    }
    NSString *name = bn_json_str(sel, @"name");
    if (name && [app.name caseInsensitiveCompare:name] != NSOrderedSame) {
        return NO;
    }
    NSString *exe = bn_json_str(sel, @"exe");
    if (exe) {
        NSString *file = app.exe.lastPathComponent ?: @"";
        if (![app.exe isEqualToString:exe] && ![file isEqualToString:exe]) {
            return NO;
        }
    }
    NSString *path = bn_json_str(sel, @"path");
    if (path) {
        if (![bn_strip_trailing_slashes(app.path) isEqualToString:bn_strip_trailing_slashes(path)]) {
            return NO;
        }
    }
    return YES;
}

BOOL bn_screen_launch_inactive(NSDictionary *sel, NSArray<NSString *> *args, NSArray<NSString *> *urls, int32_t *outPid, BnErr **outErr) {
    NSWorkspace *ws = [NSWorkspace sharedWorkspace];
    NSURL *appURL = nil;
    NSString *path = bn_json_str(sel, @"path");
    NSString *bundleId = bn_json_str(sel, @"bundleId");
    if (path) {
        appURL = [NSURL fileURLWithPath:path];
    } else if (bundleId) {
        appURL = [ws URLForApplicationWithBundleIdentifier:bundleId];
        if (!appURL) {
            if (outErr) {
                *outErr = bn_err(@"app_not_found", [NSString stringWithFormat:@"No app has bundle id %@.", bundleId]);
            }
            return NO;
        }
    } else {
        if (outErr) {
            *outErr = bn_err(@"bad_params", @"launch takes app.bundleId or app.path");
        }
        return NO;
    }

    NSMutableSet<NSNumber *> *before = [NSMutableSet set];
    for (BnApp *a in bn_screen_running()) {
        [before addObject:@(a.pid)];
    }

    NSWorkspaceOpenConfiguration *cfg = [NSWorkspaceOpenConfiguration configuration];
    cfg.activates = NO;
    cfg.addsToRecentItems = NO;
    cfg.arguments = args ?: @[];

    if (urls.count == 0) {
        [ws openApplicationAtURL:appURL configuration:cfg completionHandler:nil];
    } else {
        NSMutableArray<NSURL *> *docURLs = [NSMutableArray arrayWithCapacity:urls.count];
        for (NSString *u in urls) {
            [docURLs addObject:[NSURL fileURLWithPath:u]];
        }
        [ws openURLs:docURLs withApplicationAtURL:appURL configuration:cfg completionHandler:nil];
    }

    NSString *want = bn_strip_trailing_slashes(appURL.path ?: @"");
    for (int i = 0; i < 100; i++) {
        usleep(50000);
        for (BnApp *a in bn_screen_running()) {
            if ([bn_strip_trailing_slashes(a.path) isEqualToString:want] && ![before containsObject:@(a.pid)]) {
                if (outPid) {
                    *outPid = a.pid;
                }
                return YES;
            }
        }
    }
    if (outErr) {
        *outErr = bn_err(@"launch_failed", @"The app did not start within 5 s.");
    }
    return NO;
}
