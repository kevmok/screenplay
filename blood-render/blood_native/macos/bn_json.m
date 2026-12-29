#import "bn_internal.h"
#include <mach/mach_time.h>
#include <sys/time.h>

@implementation BnErr
+ (instancetype)code:(NSString *)code message:(NSString *)message {
    BnErr *e = [[BnErr alloc] init];
    e.code = code;
    e.message = message;
    e.status = 1;
    return e;
}
+ (instancetype)internal:(NSString *)code message:(NSString *)message {
    BnErr *e = [[BnErr alloc] init];
    e.code = code;
    e.message = message;
    e.status = -1;
    return e;
}
@end

@implementation BnApp
@end

@implementation BnCgWin
@end

@implementation BnWin
- (CGRect)stageRect:(CGRect)r {
    return CGRectMake(r.origin.x - self.bounds.origin.x,
                      r.origin.y - self.bounds.origin.y,
                      r.size.width,
                      r.size.height);
}
@end

NSDictionary *bn_parse_json_object(const uint8_t *ptr, size_t len, BnErr **outErr) {
    NSData *data = (ptr && len > 0) ? [NSData dataWithBytes:ptr length:len] : [NSData data];
    if (data.length == 0) {
        return @{};
    }
    NSError *err = nil;
    id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:&err];
    if (!obj || ![obj isKindOfClass:[NSDictionary class]]) {
        if (outErr) {
            *outErr = bn_err(@"bad_json", @"Invalid canonical request JSON object.");
        }
        return nil;
    }
    return (NSDictionary *)obj;
}

NSData *bn_json_data(id obj, BnErr **outErr) {
    NSError *err = nil;
    NSJSONWritingOptions opts = 0;
    if (@available(macOS 10.15, *)) {
        opts |= NSJSONWritingWithoutEscapingSlashes;
    }
    NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:opts error:&err];
    if (!data) {
        if (outErr) {
            *outErr = [BnErr internal:@"os_error" message:[NSString stringWithFormat:@"Failed to serialize JSON: %@", err.localizedDescription ?: @"unknown"]];
        }
        return nil;
    }
    return data;
}

NSData *bn_err_json_data(NSString *code, NSString *message) {
    BnStrBuf sb;
    bn_sb_init(&sb);
    const char *cs = code.UTF8String ?: "os_error";
    const char *ms = message.UTF8String ?: "Unexpected error.";
    bn_sb_append(&sb, "{\"code\":");
    bn_sb_append_json_str(&sb, cs);
    bn_sb_append(&sb, ",\"message\":");
    bn_sb_append_json_str(&sb, ms);
    bn_sb_append_char(&sb, '}');
    NSData *d = [NSData dataWithBytes:sb.data length:sb.len];
    bn_sb_free(&sb);
    return d;
}

NSString *bn_json_str(NSDictionary *dict, NSString *key) {
    id v = dict[key];
    return [v isKindOfClass:[NSString class]] ? (NSString *)v : nil;
}

NSNumber *bn_json_num(NSDictionary *dict, NSString *key) {
    id v = dict[key];
    return ([v isKindOfClass:[NSNumber class]] && !bn_cf_is_bool(v)) ? (NSNumber *)v : nil;
}

BOOL bn_json_bool(NSDictionary *dict, NSString *key, BOOL fallback) {
    id v = dict[key];
    if ([v isKindOfClass:[NSNumber class]]) {
        return [(NSNumber *)v boolValue];
    }
    return fallback;
}

NSDictionary *bn_json_dict(NSDictionary *dict, NSString *key) {
    id v = dict[key];
    return [v isKindOfClass:[NSDictionary class]] ? (NSDictionary *)v : nil;
}

NSArray *bn_json_arr(NSDictionary *dict, NSString *key) {
    id v = dict[key];
    return [v isKindOfClass:[NSArray class]] ? (NSArray *)v : nil;
}

NSDictionary *bn_rect_dict(CGRect r) {
    return @{
        @"x": @(r.origin.x),
        @"y": @(r.origin.y),
        @"width": @(r.size.width),
        @"height": @(r.size.height),
    };
}

double bn_now_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (double)tv.tv_sec * 1000.0 + (double)tv.tv_usec / 1000.0;
}

double bn_host_seconds(void) {
    mach_timebase_info_data_t tb = {0, 0};
    mach_timebase_info(&tb);
    if (tb.denom == 0) {
        return 0.0;
    }
    uint64_t ticks = mach_absolute_time();
    return (double)ticks * (double)tb.numer / (double)tb.denom / 1e9;
}
