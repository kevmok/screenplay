#ifndef BN_INTERNAL_H
#define BN_INTERNAL_H

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <stdint.h>
#include "bn_frames_util.h"
#include "bn_host.h"

/* Private HIServices call used read-only to map an AX window to its CGWindowID. */
extern AXError _AXUIElementGetWindow(AXUIElementRef element, uint32_t *wid);

@interface BnErr : NSObject
@property (nonatomic, copy) NSString *code;
@property (nonatomic, copy) NSString *message;
@property (nonatomic, assign) int32_t status; /* 1 = protocol error, -1 = internal error */
+ (instancetype)code:(NSString *)code message:(NSString *)message;
+ (instancetype)internal:(NSString *)code message:(NSString *)message;
@end

static inline BnErr *bn_err(NSString *code, NSString *message) {
    return [BnErr code:code message:message];
}

static inline BnErr *bn_no_safe_route(NSString *what) {
    return bn_err(@"no_safe_route",
                  [NSString stringWithFormat:@"%@, and there is no fallback to real input in your session: record this step in isolated mode (a VM) instead.", what]);
}

@interface BnApp : NSObject
@property (nonatomic, assign) int32_t pid;
@property (nonatomic, copy) NSString *bundleId;
@property (nonatomic, copy) NSString *name;
@property (nonatomic, copy) NSString *exe;
@property (nonatomic, copy) NSString *path;
@end

@interface BnCgWin : NSObject
@property (nonatomic, assign) uint32_t windowId;
@property (nonatomic, assign) int32_t pid;
@property (nonatomic, assign) int32_t layer;
@property (nonatomic, assign) CGRect bounds;
@property (nonatomic, assign) BOOL onScreen;
@end

@interface BnWin : NSObject
@property (nonatomic, copy) NSString *key;
@property (nonatomic, assign) uint32_t windowId;
@property (nonatomic, assign) int32_t pid;
@property (nonatomic, strong) id appEl; /* AXUIElementRef bridged */
@property (nonatomic, strong) id winEl; /* AXUIElementRef bridged */
@property (nonatomic, assign) CGRect bounds;
- (CGRect)stageRect:(CGRect)r;
@end

@interface BnAxInfo : NSObject
@property (nonatomic, copy) NSString *role;
@property (nonatomic, copy) NSString *subrole;
@property (nonatomic, copy) NSString *title;
@property (nonatomic, copy) NSString *desc;
@property (nonatomic, strong) id value; /* NSString, NSNumber, AXValue, etc., or nil */
@property (nonatomic, copy) NSString *identifier;
@property (nonatomic, assign) BOOL hasRect;
@property (nonatomic, assign) CGRect rect;
@property (nonatomic, assign) BOOL enabled;
@property (nonatomic, assign) BOOL focused;
@property (nonatomic, assign) BOOL hasSelected;
@property (nonatomic, assign) BOOL selected;
@property (nonatomic, strong) NSArray *children; /* AXUIElementRef bridged objects */
@property (nonatomic, copy) NSString *placeholder;
@property (nonatomic, strong) id titleUI; /* AXUIElementRef bridged or nil */
- (NSString *)displayName;
- (NSString *)ariaRole;
@end

@interface BnWalked : NSObject
@property (nonatomic, strong) id el;
@property (nonatomic, strong) BnAxInfo *info;
@end

@interface BnCuaClient : NSObject
- (instancetype)initWithVersion:(NSString *)version error:(BnErr **)outErr;
- (id)callTool:(NSString *)tool args:(NSDictionary *)args error:(BnErr **)outErr;
- (void)close;
@end

@interface BnCaptureRunning : NSObject
- (NSData *)stopWithError:(BnErr **)outErr;
@end

@interface BnHost : NSObject
@property (nonatomic, copy) NSString *version;
@property (nonatomic, assign) uint32_t refGen;
@property (nonatomic, copy) NSString *refWindow;
@property (nonatomic, strong) NSMutableArray *refs;
@property (nonatomic, strong) BnCaptureRunning *capture;
@property (nonatomic, strong) BnCuaClient *cua;
@property (nonatomic, strong) NSData *lastResult;

- (instancetype)initWithVersion:(NSString *)version;
- (void)beginRefs:(NSString *)windowKey;
- (NSString *)pushRef:(id)el;
- (id)getRef:(NSString *)windowKey ref:(NSString *)ref error:(BnErr **)outErr;
- (BnWin *)findWindow:(NSString *)windowId error:(BnErr **)outErr;
- (id)resolveTarget:(NSDictionary *)target inWindow:(BnWin *)win error:(BnErr **)outErr;
- (BnCuaClient *)ensureCua:(BnErr **)outErr;
@end

/* bn_json.m */
NSDictionary *bn_parse_json_object(const uint8_t *ptr, size_t len, BnErr **outErr);
NSData *bn_json_data(id obj, BnErr **outErr);
NSData *bn_err_json_data(NSString *code, NSString *message);
NSString *bn_json_str(NSDictionary *dict, NSString *key);
NSNumber *bn_json_num(NSDictionary *dict, NSString *key);
BOOL bn_json_bool(NSDictionary *dict, NSString *key, BOOL fallback);
NSDictionary *bn_json_dict(NSDictionary *dict, NSString *key);
NSArray *bn_json_arr(NSDictionary *dict, NSString *key);
NSDictionary *bn_rect_dict(CGRect r);
double bn_now_ms(void);
double bn_host_seconds(void);

/* bn_screen.m */
void bn_screen_pump(void);
NSArray<BnCgWin *> *bn_screen_list(uint32_t option);
NSString *bn_screen_title_of(uint32_t windowId);
BnCgWin *bn_screen_window(uint32_t windowId);
BOOL bn_screen_locked(void);
double bn_screen_scale_at(double x, double y);
void bn_screen_display_at(double x, double y, uint32_t *outDisplayId, CGRect *outBounds);
NSArray<BnApp *> *bn_screen_running(void);
BnApp *bn_screen_app_by_pid(int32_t pid);
BnApp *bn_screen_permission_host(void);
BOOL bn_screen_matches(BnApp *app, NSDictionary *sel);
BOOL bn_screen_launch_inactive(NSDictionary *sel, NSArray<NSString *> *args, NSArray<NSString *> *urls, int32_t *outPid, BnErr **outErr);

/* bn_ax.m */
id bn_ax_app_element(int32_t pid);
id bn_ax_attr(id el, NSString *name, AXError *outErr);
id bn_ax_attr_or_nil(id el, NSString *name);
NSArray *bn_ax_attrs(id el, NSArray<NSString *> *names);
AXError bn_ax_set(id el, NSString *name, id value);
BOOL bn_ax_settable(id el, NSString *name);
AXError bn_ax_perform(id el, NSString *action);
NSArray<NSString *> *bn_ax_actions(id el);
uint32_t bn_ax_window_number(id el);
BnAxInfo *bn_ax_info(id el);
NSString *bn_ax_norm_role(NSString *role, NSString *subrole);
NSArray<BnWalked *> *bn_ax_walk(id root, NSUInteger maxCount, BOOL *outComplete);
NSArray<NSDictionary *> *bn_ax_app_windows(id appEl); /* @{@"el": el, @"wid": @(wid) or NSNull} */
BOOL bn_ax_rect_of(id el, CGRect *outRect);
id bn_ax_parent(id el);
NSString *bn_ax_err_name(AXError err);
id bn_ax_value_range(CFRange range);
id bn_ax_value_point(CGPoint pt);
BOOL bn_cf_is_bool(id val);
BOOL bn_cf_is_number(id val);
BOOL bn_cf_is_ax_error(id val, AXError *outErr);
BOOL bn_cf_as_point(id val, CGPoint *outPt);
BOOL bn_cf_as_size(id val, CGSize *outSize);
BOOL bn_cf_as_range(id val, CFRange *outRange);
BOOL bn_cf_is_ax_element(id val);
NSString *bn_ax_val_text(id val);
NSArray<NSString *> *bn_ax_verbs_for(BnAxInfo *info, id el);
NSDictionary *bn_ax_node_dict(BnWin *win, NSString *ref, BnAxInfo *info, id el, BOOL withVerbs);

/* bn_act.m */
BnErr *bn_ax_failed(NSString *what, AXError err);
BnErr *bn_no_effect(NSString *route, NSString *what);
id bn_wait_for(double verifyMs, id (^check)(void));
NSArray<NSString *> *bn_digest(BnWin *win);
NSString *bn_describe(NSArray<NSString *> *before, NSArray<NSString *> *after);
NSDictionary *bn_receipt(NSString *route, double ms, BOOL verified, NSString *effect);
NSDictionary *bn_act_dispatch(BnHost *host, NSDictionary *req, BnErr **outErr);

/* bn_menu.m */
BOOL bn_menu_run(BnHost *host,
                 BnWin *win,
                 NSArray<NSString *> *path,
                 NSString *routeOpt,
                 BOOL allowCua,
                 double verifyMs,
                 NSString **outRoute,
                 NSString **outEffect,
                 BnErr **outErr);

/* bn_capture.m */
NSDictionary *bn_capture_screenshot(NSDictionary *req, BnErr **outErr);
BnCaptureRunning *bn_capture_start(NSDictionary *req, NSDictionary **outResult, BnErr **outErr);

#endif /* BN_INTERNAL_H */
