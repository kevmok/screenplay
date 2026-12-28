#import <CoreFoundation/CoreFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreText/CoreText.h>
#import <Foundation/Foundation.h>
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

// ---------------------------------------------------------------------------
// C ABI structs shared with Blood (must match @repr(C) layout in src/overlays.blood)
// ---------------------------------------------------------------------------

typedef struct BoColor {
    float r;
    float g;
    float b;
    float a;
} BoColor;

typedef struct BoMeta {
    float x;
    float y;
    uint32_t width;
    uint32_t height;
    float extra;
    uint32_t byte_len;
} BoMeta;

typedef struct BoKeySpan {
    uint32_t off;
    uint32_t len;
    uint32_t group_idx;
    uint32_t pad;
} BoKeySpan;

typedef struct BoMenuRow {
    uint32_t label_off;
    uint32_t label_len;
    uint32_t shortcut_off;
    uint32_t shortcut_len;
    int32_t kind;     // 0=normal, 1=separator, 2=submenu, 3=checkbox, 4=radio
    int32_t enabled;  // 0/1
    int32_t checked;  // 0/1
    int32_t lit;      // 0/1
    float y;
    float h;
} BoMenuRow;

typedef struct BoProgressSegment {
    float start;
    float end;
} BoProgressSegment;

typedef struct BoSprite {
    uint8_t *rgba;
    uint32_t byte_len;
} BoSprite;

// ---------------------------------------------------------------------------
// Font registry (process-scoped CoreText registration + family alias table)
// ---------------------------------------------------------------------------

@interface BoFontEntry : NSObject
@property (nonatomic, copy) NSString *alias;
@property (nonatomic, copy) NSString *postScriptName;
@property (nonatomic, copy) NSString *realFamily;
@property (nonatomic, assign) double minWeight;
@property (nonatomic, assign) double maxWeight;
@end

@implementation BoFontEntry
@end

static NSMutableArray<BoFontEntry *> *bo_font_registry(void) {
    static NSMutableArray<BoFontEntry *> *registry = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        registry = [[NSMutableArray alloc] init];
    });
    return registry;
}

static NSString *bo_string_from_bytes(const uint8_t *ptr, size_t len) {
    if (ptr == NULL || len == 0) return @"";
    NSString *s = [[NSString alloc] initWithBytes:ptr length:len encoding:NSUTF8StringEncoding];
    return s != nil ? s : @"";
}

// ---------------------------------------------------------------------------
// Thread-local locale/direction hints (optional additive C ABI)
// ---------------------------------------------------------------------------

static NSString * const kBoTextLocaleKey = @"screenplay.bo.textLocale";
static NSString * const kBoTextDirKey = @"screenplay.bo.textDir";

static NSString *bo_current_locale(void) {
    NSString *loc = NSThread.currentThread.threadDictionary[kBoTextLocaleKey];
    return (loc != nil && loc.length > 0) ? loc : nil;
}

static int32_t bo_current_dir_override(void) {
    NSNumber *num = NSThread.currentThread.threadDictionary[kBoTextDirKey];
    return num != nil ? [num intValue] : 0; // 0=auto, 1=ltr, 2=rtl
}

void bo_set_text_locale(const uint8_t *locale_ptr, size_t locale_len) {
    @autoreleasepool {
        NSString *loc = bo_string_from_bytes(locale_ptr, locale_len);
        NSMutableDictionary *dict = NSThread.currentThread.threadDictionary;
        if (loc.length == 0) [dict removeObjectForKey:kBoTextLocaleKey];
        else dict[kBoTextLocaleKey] = loc;
    }
}

void bo_set_text_direction(int32_t dir) {
    @autoreleasepool {
        NSMutableDictionary *dict = NSThread.currentThread.threadDictionary;
        if (dir == 1 || dir == 2) dict[kBoTextDirKey] = @(dir);
        else [dict removeObjectForKey:kBoTextDirKey];
    }
}

// ---------------------------------------------------------------------------
// Script, language, and BiDi detection helpers
// ---------------------------------------------------------------------------

static BOOL bo_cp_is_cjk(uint32_t cp) {
    return (cp >= 0x2E80 && cp <= 0x303F) || // CJK radicals / symbols / punctuation
           (cp >= 0x3040 && cp <= 0x30FF) || // Hiragana & Katakana
           (cp >= 0x3400 && cp <= 0x4DBF) || // CJK Unified Ext A
           (cp >= 0x4E00 && cp <= 0x9FFF) || // CJK Unified Ideographs
           (cp >= 0xAC00 && cp <= 0xD7AF) || // Hangul Syllables
           (cp >= 0xF900 && cp <= 0xFAFF) || // CJK Compatibility Ideographs
           (cp >= 0xFF00 && cp <= 0xFFEF) || // Fullwidth Forms
           (cp >= 0x20000 && cp <= 0x3FFFF); // CJK Ext B-H
}

static BOOL bo_cp_is_kana(uint32_t cp) {
    return (cp >= 0x3040 && cp <= 0x30FF) || (cp >= 0x31F0 && cp <= 0x31FF);
}

static BOOL bo_cp_is_hangul(uint32_t cp) {
    return (cp >= 0x1100 && cp <= 0x11FF) || (cp >= 0x3130 && cp <= 0x318F) || (cp >= 0xAC00 && cp <= 0xD7AF);
}

static BOOL bo_cp_is_rtl(uint32_t cp) {
    return (cp >= 0x0590 && cp <= 0x05FF) || // Hebrew
           (cp >= 0x0600 && cp <= 0x06FF) || // Arabic
           (cp >= 0x0700 && cp <= 0x074F) || // Syriac
           (cp >= 0x0750 && cp <= 0x077F) || // Arabic Supplement
           (cp >= 0x0780 && cp <= 0x07BF) || // Thaana
           (cp >= 0x07C0 && cp <= 0x07FF) || // NKo
           (cp >= 0x08A0 && cp <= 0x08FF) || // Arabic Extended-A
           (cp >= 0xFB1D && cp <= 0xFDFF) || // Hebrew/Arabic Presentation Forms-A
           (cp >= 0xFE70 && cp <= 0xFEFC);   // Arabic Presentation Forms-B
}

static BOOL bo_cp_is_strong_ltr(uint32_t cp) {
    return (cp >= 'A' && cp <= 'Z') ||
           (cp >= 'a' && cp <= 'z') ||
           (cp >= 0x00C0 && cp <= 0x024F) ||
           (cp >= 0x0370 && cp <= 0x052F);
}

static uint32_t bo_next_codepoint(NSString *text, NSUInteger *index) {
    unichar c = [text characterAtIndex:*index];
    (*index)++;
    if (CFStringIsSurrogateHighCharacter(c) && *index < text.length) {
        unichar lo = [text characterAtIndex:*index];
        if (CFStringIsSurrogateLowCharacter(lo)) {
            (*index)++;
            return (uint32_t)CFStringGetLongCharacterForSurrogatePair(c, lo);
        }
    }
    return (uint32_t)c;
}

static BOOL bo_text_contains_cjk(NSString *text) {
    if (text == nil) return NO;
    NSUInteger i = 0;
    while (i < text.length) {
        if (bo_cp_is_cjk(bo_next_codepoint(text, &i))) return YES;
    }
    return NO;
}

static BOOL bo_text_contains_rtl(NSString *text) {
    if (text == nil) return NO;
    NSUInteger i = 0;
    while (i < text.length) {
        if (bo_cp_is_rtl(bo_next_codepoint(text, &i))) return YES;
    }
    return NO;
}

static BOOL bo_locale_is_rtl(NSString *loc) {
    if (loc == nil || loc.length == 0) return NO;
    NSString *lower = [loc lowercaseString];
    NSString *primary = [[lower componentsSeparatedByCharactersInSet:
        [NSCharacterSet characterSetWithCharactersInString:@"-_"]] firstObject];
    return [primary isEqualToString:@"ar"] ||
           [primary isEqualToString:@"he"] ||
           [primary isEqualToString:@"iw"] ||
           [primary isEqualToString:@"fa"] ||
           [primary isEqualToString:@"ur"] ||
           [primary isEqualToString:@"yi"] ||
           [primary isEqualToString:@"ps"] ||
           [primary isEqualToString:@"sd"] ||
           [primary isEqualToString:@"ug"] ||
           [primary isEqualToString:@"ku"] ||
           [primary isEqualToString:@"dv"];
}

static BOOL bo_text_is_rtl(NSString *text) {
    int32_t ov = bo_current_dir_override();
    if (ov == 2) return YES;
    if (ov == 1) return NO;
    NSString *loc = bo_current_locale();
    if (loc != nil) return bo_locale_is_rtl(loc);
    if (text == nil) return NO;
    NSUInteger i = 0;
    while (i < text.length) {
        uint32_t cp = bo_next_codepoint(text, &i);
        if (cp == 0x2067 || cp == 0x200F) return YES; // RLI / RLM
        if (cp == 0x2066 || cp == 0x200E) return NO;  // LRI / LRM
        if (bo_cp_is_rtl(cp)) return YES;
        if (bo_cp_is_strong_ltr(cp) || bo_cp_is_cjk(cp)) return NO;
    }
    return NO;
}

static NSString *bo_text_language(NSString *text) {
    NSString *loc = bo_current_locale();
    if (loc != nil) return loc;
    if (text == nil || text.length == 0) return nil;
    BOOL hasHan = NO;
    NSUInteger i = 0;
    while (i < text.length) {
        uint32_t cp = bo_next_codepoint(text, &i);
        if (bo_cp_is_kana(cp)) return @"ja";
        if (bo_cp_is_hangul(cp)) return @"ko";
        if (bo_cp_is_cjk(cp)) hasHan = YES;
    }
    return hasHan ? @"zh-Hans" : nil;
}

static void bo_parse_weight_range(NSString *weight, double *outMin, double *outMax) {
    NSString *trimmed = [weight stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (trimmed.length == 0) {
        *outMin = 400.0;
        *outMax = 400.0;
        return;
    }
    NSArray<NSString *> *parts = [trimmed componentsSeparatedByCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
    NSMutableArray<NSNumber *> *vals = [NSMutableArray array];
    for (NSString *p in parts) {
        if (p.length == 0) continue;
        double v = [p doubleValue];
        if (v > 0.0) [vals addObject:@(v)];
    }
    if (vals.count == 0) {
        *outMin = 400.0;
        *outMax = 400.0;
    } else if (vals.count == 1) {
        *outMin = [vals[0] doubleValue];
        *outMax = *outMin;
    } else {
        double a = [vals[0] doubleValue];
        double b = [vals[1] doubleValue];
        *outMin = a <= b ? a : b;
        *outMax = a <= b ? b : a;
    }
}

int32_t bo_register_font(
    const uint8_t *path_ptr, size_t path_len,
    const uint8_t *family_ptr, size_t family_len,
    const uint8_t *weight_ptr, size_t weight_len
) {
    @autoreleasepool {
        NSString *path = bo_string_from_bytes(path_ptr, path_len);
        NSString *family = bo_string_from_bytes(family_ptr, family_len);
        NSString *weightStr = bo_string_from_bytes(weight_ptr, weight_len);
        if (path.length == 0) return 0;

        NSFileManager *fm = [NSFileManager defaultManager];
        if (![fm fileExistsAtPath:path]) return 0;

        NSURL *url = [NSURL fileURLWithPath:path];
        CFErrorRef cfErr = NULL;
        BOOL ok = CTFontManagerRegisterFontsForURL(
            (__bridge CFURLRef)url,
            kCTFontManagerScopeProcess,
            &cfErr
        );
        if (!ok && cfErr != NULL) {
            CFIndex code = CFErrorGetCode(cfErr);
            // Already registered in this process is success.
            if (code == kCTFontManagerErrorAlreadyRegistered) {
                ok = YES;
            }
            CFRelease(cfErr);
        }
        if (!ok) return 0;

        CFArrayRef descs = CTFontManagerCreateFontDescriptorsFromURL((__bridge CFURLRef)url);
        if (descs == NULL || CFArrayGetCount(descs) == 0) {
            if (descs != NULL) CFRelease(descs);
            return 0;
        }

        double minW = 400.0, maxW = 400.0;
        bo_parse_weight_range(weightStr, &minW, &maxW);

        NSMutableArray<BoFontEntry *> *reg = bo_font_registry();
        @synchronized(reg) {
            CFIndex count = CFArrayGetCount(descs);
            for (CFIndex i = 0; i < count; i++) {
                CTFontDescriptorRef d = (CTFontDescriptorRef)CFArrayGetValueAtIndex(descs, i);
                NSString *psName = (__bridge_transfer NSString *)CTFontDescriptorCopyAttribute(d, kCTFontNameAttribute);
                NSString *realFam = (__bridge_transfer NSString *)CTFontDescriptorCopyAttribute(d, kCTFontFamilyNameAttribute);
                if (psName.length == 0) continue;

                NSString *alias = family.length > 0 ? family : (realFam.length > 0 ? realFam : psName);
                BoFontEntry *existing = nil;
                for (BoFontEntry *e in reg) {
                    if ([e.alias caseInsensitiveCompare:alias] == NSOrderedSame &&
                        [e.postScriptName isEqualToString:psName]) {
                        existing = e;
                        break;
                    }
                }
                if (existing != nil) {
                    existing.minWeight = minW;
                    existing.maxWeight = maxW;
                    existing.realFamily = realFam;
                } else {
                    BoFontEntry *entry = [[BoFontEntry alloc] init];
                    entry.alias = alias;
                    entry.postScriptName = psName;
                    entry.realFamily = realFam != nil ? realFam : @"";
                    entry.minWeight = minW;
                    entry.maxWeight = maxW;
                    [reg addObject:entry];
                }
            }
        }
        CFRelease(descs);
        return 1;
    }
}

static CGFloat bo_css_weight_to_ct(int32_t weight) {
    if (weight <= 100) return -0.8;
    if (weight <= 200) return -0.6;
    if (weight <= 300) return -0.4;
    if (weight <= 400) return 0.0;
    if (weight <= 500) return 0.23;
    if (weight <= 600) return 0.30;
    if (weight <= 700) return 0.40;
    if (weight <= 800) return 0.56;
    return 0.62;
}

static NSString *bo_strip_quotes(NSString *s) {
    NSString *t = [s stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (t.length >= 2) {
        unichar first = [t characterAtIndex:0];
        unichar last = [t characterAtIndex:t.length - 1];
        if ((first == '"' && last == '"') || (first == '\'' && last == '\'')) {
            return [t substringWithRange:NSMakeRange(1, t.length - 2)];
        }
    }
    return t;
}

static NSArray<NSString *> *bo_parse_family_list(NSString *fontSpec) {
    if (fontSpec.length == 0) {
        return @[@"Screenplay Inter", @"Inter", @"SF Pro Text", @"Helvetica Neue"];
    }
    NSMutableArray<NSString *> *out = [NSMutableArray array];
    NSArray<NSString *> *parts = [fontSpec componentsSeparatedByString:@","];
    for (NSString *raw in parts) {
        NSString *name = bo_strip_quotes(raw);
        if (name.length == 0) continue;
        if ([name isEqualToString:@"-apple-system"] ||
            [name isEqualToString:@"BlinkMacSystemFont"] ||
            [name isEqualToString:@"system-ui"] ||
            [name isEqualToString:@"sans-serif"]) {
            continue;
        }
        [out addObject:name];
    }
    if (out.count == 0) {
        [out addObject:@"Screenplay Inter"];
        [out addObject:@"Inter"];
    }
    return out;
}

static CTFontRef bo_try_registry_font(NSString *family, int32_t weight, CGFloat size) {
    NSMutableArray<BoFontEntry *> *reg = bo_font_registry();
    BoFontEntry *best = nil;
    double bestDist = 1e9;
    @synchronized(reg) {
        for (BoFontEntry *e in reg) {
            if ([e.alias caseInsensitiveCompare:family] != NSOrderedSame &&
                [e.realFamily caseInsensitiveCompare:family] != NSOrderedSame) {
                continue;
            }
            double w = (double)weight;
            double dist = 0.0;
            if (w < e.minWeight) dist = e.minWeight - w;
            else if (w > e.maxWeight) dist = w - e.maxWeight;
            if (dist < bestDist) {
                bestDist = dist;
                best = e;
            }
        }
    }
    if (best == nil) return NULL;

    // For variable fonts covering a weight range, set the 'wght' axis.
    if (best.maxWeight > best.minWeight) {
        CTFontRef base = CTFontCreateWithName((__bridge CFStringRef)best.postScriptName, size, NULL);
        if (base == NULL) return NULL;
        CFNumberRef wghtTag = CFNumberCreate(kCFAllocatorDefault, kCFNumberSInt32Type, &(int32_t){'wght'});
        double clamped = (double)weight;
        if (clamped < best.minWeight) clamped = best.minWeight;
        if (clamped > best.maxWeight) clamped = best.maxWeight;
        CFNumberRef wghtVal = CFNumberCreate(kCFAllocatorDefault, kCFNumberDoubleType, &clamped);
        const void *vKeys[] = { wghtTag };
        const void *vVals[] = { wghtVal };
        CFDictionaryRef varDict = CFDictionaryCreate(
            kCFAllocatorDefault, vKeys, vVals, 1,
            &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
        );
        const void *aKeys[] = { kCTFontVariationAttribute };
        const void *aVals[] = { varDict };
        CFDictionaryRef attrs = CFDictionaryCreate(
            kCFAllocatorDefault, aKeys, aVals, 1,
            &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
        );
        CTFontDescriptorRef desc = CTFontDescriptorCreateWithAttributes(attrs);
        CTFontRef varFont = CTFontCreateCopyWithAttributes(base, size, NULL, desc);
        CFRelease(desc);
        CFRelease(attrs);
        CFRelease(varDict);
        CFRelease(wghtVal);
        CFRelease(wghtTag);
        CFRelease(base);
        return varFont;
    }

    return CTFontCreateWithName((__bridge CFStringRef)best.postScriptName, size, NULL);
}

static CTFontRef bo_try_system_font(NSString *family, int32_t weight, CGFloat size) {
    CGFloat ctWeight = bo_css_weight_to_ct(weight);
    CFNumberRef weightNum = CFNumberCreate(kCFAllocatorDefault, kCFNumberCGFloatType, &ctWeight);
    const void *tKeys[] = { kCTFontWeightTrait };
    const void *tVals[] = { weightNum };
    CFDictionaryRef traits = CFDictionaryCreate(
        kCFAllocatorDefault, tKeys, tVals, 1,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
    );
    const void *aKeys[] = { kCTFontFamilyNameAttribute, kCTFontTraitsAttribute };
    const void *aVals[] = { (__bridge CFStringRef)family, traits };
    CFDictionaryRef attrs = CFDictionaryCreate(
        kCFAllocatorDefault, aKeys, aVals, 2,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
    );
    CTFontDescriptorRef desc = CTFontDescriptorCreateWithAttributes(attrs);
    CTFontDescriptorRef matched = CTFontDescriptorCreateMatchingFontDescriptor(desc, NULL);
    CFRelease(desc);
    CFRelease(attrs);
    CFRelease(traits);
    CFRelease(weightNum);

    if (matched != NULL) {
        NSString *matchedFam = (__bridge_transfer NSString *)CTFontDescriptorCopyAttribute(matched, kCTFontFamilyNameAttribute);
        if (matchedFam != nil && [matchedFam caseInsensitiveCompare:family] == NSOrderedSame) {
            CTFontRef f = CTFontCreateWithFontDescriptor(matched, size, NULL);
            CFRelease(matched);
            return f;
        }
        CFRelease(matched);
    }
    return NULL;
}

static CTFontRef bo_attach_symbol_cascade(CTFontRef base, NSArray<NSString *> *families, int32_t weight, CGFloat size) {
    if (base == NULL) return NULL;
    NSMutableArray *cascade = [NSMutableArray array];
    for (NSString *fam in families) {
        CTFontRef cand = bo_try_registry_font(fam, weight, size);
        if (cand == NULL) cand = bo_try_system_font(fam, weight, size);
        if (cand != NULL) {
            CTFontDescriptorRef cd = CTFontCopyFontDescriptor(cand);
            if (cd != NULL) {
                [cascade addObject:(__bridge id)cd];
                CFRelease(cd);
            }
            CFRelease(cand);
        }
    }
    // Guarantee crisp symbol glyphs (⌘ ⇧ ⌃ ⌥ ✓ › …).
    CTFontRef sysUi = CTFontCreateUIFontForLanguage(kCTFontUIFontSystem, size, NULL);
    if (sysUi != NULL) {
        CTFontDescriptorRef sd = CTFontCopyFontDescriptor(sysUi);
        if (sd != NULL) {
            [cascade addObject:(__bridge id)sd];
            CFRelease(sd);
        }
        CFRelease(sysUi);
    }
    NSString *loc = bo_current_locale();
    NSString *lowerLoc = loc != nil ? [loc lowercaseString] : @"";
    NSArray<NSString *> *cjkFallbacks;
    if ([lowerLoc hasPrefix:@"ja"]) {
        cjkFallbacks = @[@"Hiragino Sans", @"PingFang SC", @"PingFang TC", @"Apple SD Gothic Neo", @"Noto Sans CJK JP", @"Noto Sans CJK SC"];
    } else if ([lowerLoc hasPrefix:@"zh-hant"] || [lowerLoc hasPrefix:@"zh-tw"] || [lowerLoc hasPrefix:@"zh-hk"]) {
        cjkFallbacks = @[@"PingFang TC", @"Hiragino Sans", @"PingFang SC", @"Apple SD Gothic Neo", @"Noto Sans CJK TC", @"Noto Sans CJK SC"];
    } else if ([lowerLoc hasPrefix:@"ko"]) {
        cjkFallbacks = @[@"Apple SD Gothic Neo", @"Hiragino Sans", @"PingFang SC", @"PingFang TC", @"Noto Sans CJK KR"];
    } else {
        cjkFallbacks = @[@"Hiragino Sans", @"PingFang SC", @"PingFang TC", @"Apple SD Gothic Neo", @"Noto Sans CJK SC", @"Noto Sans CJK JP"];
    }
    NSArray<NSString *> *scriptFallbacks = @[
        @"Geeza Pro",
        @"Arial Hebrew",
        @"SF Arabic",
        @"Noto Sans Arabic",
        @"Noto Sans Hebrew",
        @"Apple Symbols",
        @"Helvetica Neue",
        @"Menlo",
    ];
    NSMutableArray<NSString *> *allFallbacks = [NSMutableArray arrayWithArray:cjkFallbacks];
    [allFallbacks addObjectsFromArray:scriptFallbacks];
    for (NSString *sf in allFallbacks) {
        const void *fk[] = { kCTFontFamilyNameAttribute };
        const void *fv[] = { (__bridge CFStringRef)sf };
        CFDictionaryRef fa = CFDictionaryCreate(
            kCFAllocatorDefault, fk, fv, 1,
            &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
        );
        CTFontDescriptorRef raw = CTFontDescriptorCreateWithAttributes(fa);
        CFRelease(fa);
        if (raw != NULL) {
            CTFontDescriptorRef matched = CTFontDescriptorCreateMatchingFontDescriptor(raw, NULL);
            CFRelease(raw);
            if (matched != NULL) {
                NSString *mf = (__bridge_transfer NSString *)CTFontDescriptorCopyAttribute(matched, kCTFontFamilyNameAttribute);
                if (mf != nil && [mf caseInsensitiveCompare:sf] == NSOrderedSame) {
                    [cascade addObject:(__bridge id)matched];
                }
                CFRelease(matched);
            }
        }
    }
    if (cascade.count == 0) return base;

    const void *keys[] = { kCTFontCascadeListAttribute };
    const void *vals[] = { (__bridge CFArrayRef)cascade };
    CFDictionaryRef attrs = CFDictionaryCreate(
        kCFAllocatorDefault, keys, vals, 1,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
    );
    CTFontDescriptorRef desc = CTFontDescriptorCreateWithAttributes(attrs);
    CTFontRef withCascade = CTFontCreateCopyWithAttributes(base, size, NULL, desc);
    CFRelease(desc);
    CFRelease(attrs);
    if (withCascade != NULL) {
        CFRelease(base);
        return withCascade;
    }
    return base;
}

static CTFontRef bo_create_font(NSString *fontSpec, int32_t weight, CGFloat size) {
    if (size < 1.0) size = 1.0;
    NSArray<NSString *> *families = bo_parse_family_list(fontSpec);
    CTFontRef primary = NULL;
    for (NSString *fam in families) {
        primary = bo_try_registry_font(fam, weight, size);
        if (primary != NULL) break;
        primary = bo_try_system_font(fam, weight, size);
        if (primary != NULL) break;
    }
    if (primary == NULL) {
        CTFontRef sysBase = CTFontCreateUIFontForLanguage(kCTFontUIFontSystem, size, NULL);
        CGFloat ctW = bo_css_weight_to_ct(weight);
        CFNumberRef weightNum = CFNumberCreate(kCFAllocatorDefault, kCFNumberCGFloatType, &ctW);
        const void *tKeys[] = { kCTFontWeightTrait };
        const void *tVals[] = { weightNum };
        CFDictionaryRef traits = CFDictionaryCreate(
            kCFAllocatorDefault, tKeys, tVals, 1,
            &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
        );
        const void *aKeys[] = { kCTFontTraitsAttribute };
        const void *aVals[] = { traits };
        CFDictionaryRef attrs = CFDictionaryCreate(
            kCFAllocatorDefault, aKeys, aVals, 1,
            &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
        );
        CTFontDescriptorRef desc = CTFontDescriptorCreateWithAttributes(attrs);
        primary = CTFontCreateCopyWithAttributes(sysBase, size, NULL, desc);
        CFRelease(desc);
        CFRelease(attrs);
        CFRelease(traits);
        CFRelease(weightNum);
        CFRelease(sysBase);
    }
    return bo_attach_symbol_cascade(primary, families, weight, size);
}

// ---------------------------------------------------------------------------
// Text measurement, wrapping, truncation, and drawing helpers
// ---------------------------------------------------------------------------

static CFAttributedStringRef bo_make_attr_string(NSString *text, CTFontRef font, CGColorRef color) {
    NSString *safeText = text != nil ? text : @"";
    BOOL isRTL = bo_text_is_rtl(safeText);
    NSString *lang = bo_text_language(safeText);

    CTWritingDirection baseDir = isRTL ? kCTWritingDirectionRightToLeft : kCTWritingDirectionLeftToRight;
    CTParagraphStyleSetting pSettings[] = {
        { kCTParagraphStyleSpecifierBaseWritingDirection, sizeof(CTWritingDirection), &baseDir }
    };
    CTParagraphStyleRef pStyle = CTParagraphStyleCreate(pSettings, 1);

    NSMutableDictionary *attrs = [NSMutableDictionary dictionaryWithCapacity:5];
    attrs[(__bridge NSString *)kCTFontAttributeName] = (__bridge id)font;
    attrs[(__bridge NSString *)kCTParagraphStyleAttributeName] = (__bridge id)pStyle;
    if (color != NULL) {
        attrs[(__bridge NSString *)kCTForegroundColorAttributeName] = (__bridge id)color;
    }
    if (lang != nil) {
        attrs[(__bridge NSString *)kCTLanguageAttributeName] = lang;
    }
    if (isRTL) {
        // Explicit BiDi embedding direction ensures mixed RTL+LTR segments shape correctly in CoreText.
        attrs[(__bridge NSString *)kCTWritingDirectionAttributeName] = @[
            @(kCTWritingDirectionRightToLeft | kCTWritingDirectionEmbedding)
        ];
    }

    CFAttributedStringRef astr = CFAttributedStringCreate(
        kCFAllocatorDefault,
        (__bridge CFStringRef)safeText,
        (__bridge CFDictionaryRef)attrs
    );
    CFRelease(pStyle);
    return astr;
}

static CTLineRef bo_make_line(NSString *text, CTFontRef font, CGColorRef color) {
    CFAttributedStringRef astr = bo_make_attr_string(text, font, color);
    CTLineRef line = CTLineCreateWithAttributedString(astr);
    CFRelease(astr);
    return line;
}

static CGFloat bo_measure_text(NSString *text, CTFontRef font) {
    if (text == nil || text.length == 0) return 0.0;
    CFAttributedStringRef astr = bo_make_attr_string(text, font, NULL);
    CTLineRef line = CTLineCreateWithAttributedString(astr);
    double w = CTLineGetTypographicBounds(line, NULL, NULL, NULL);
    CFRelease(line);
    CFRelease(astr);
    return (CGFloat)w;
}

static NSArray<NSString *> *bo_wrap_typesetter(NSString *para, CTFontRef font, CGFloat maxW) {
    if (para.length == 0) return @[@""];
    if (maxW <= 0.0) return @[para];
    NSMutableArray<NSString *> *out = [NSMutableArray array];
    CFAttributedStringRef astr = bo_make_attr_string(para, font, NULL);
    CTTypesetterRef ts = CTTypesetterCreateWithAttributedString(astr);
    CFIndex len = (CFIndex)para.length;
    CFIndex start = 0;
    NSCharacterSet *ws = [NSCharacterSet whitespaceCharacterSet];
    while (start < len) {
        CFIndex count = CTTypesetterSuggestLineBreak(ts, start, (double)maxW);
        if (count <= 0) {
            NSRange seq = [para rangeOfComposedCharacterSequenceAtIndex:(NSUInteger)start];
            count = (CFIndex)(seq.length > 0 ? seq.length : 1);
        }
        // Prevent overflow if CoreText keeps a single oversized run intact when we can still advance safely.
        NSRange range = NSMakeRange((NSUInteger)start, (NSUInteger)count);
        NSString *piece = [[para substringWithRange:range] stringByTrimmingCharactersInSet:ws];
        [out addObject:piece];
        start += count;
    }
    CFRelease(ts);
    CFRelease(astr);
    return out.count > 0 ? out : @[@""];
}

static NSArray<NSString *> *bo_wrap_text(NSString *text, CTFontRef font, CGFloat maxW) {
    NSMutableArray<NSString *> *lines = [NSMutableArray array];
    NSArray<NSString *> *paras = [text componentsSeparatedByString:@"\n"];
    NSCharacterSet *ws = [NSCharacterSet whitespaceCharacterSet];
    for (NSString *para in paras) {
        if (para.length == 0) {
            [lines addObject:@""];
            continue;
        }
        // Use CoreText CTTypesetter for CJK, RTL, or any paragraph containing an oversized token.
        if (bo_text_contains_cjk(para) || bo_text_contains_rtl(para)) {
            [lines addObjectsFromArray:bo_wrap_typesetter(para, font, maxW)];
            continue;
        }
        NSArray<NSString *> *rawWords = [para componentsSeparatedByCharactersInSet:ws];
        NSMutableArray<NSString *> *words = [NSMutableArray array];
        BOOL oversized = NO;
        for (NSString *w in rawWords) {
            if (w.length > 0) {
                [words addObject:w];
                if (maxW > 0.0 && bo_measure_text(w, font) > maxW) oversized = YES;
            }
        }
        if (words.count == 0) {
            [lines addObject:@""];
            continue;
        }
        if (oversized) {
            [lines addObjectsFromArray:bo_wrap_typesetter(para, font, maxW)];
            continue;
        }
        NSString *line = @"";
        for (NSString *word in words) {
            NSString *next = line.length > 0 ? [NSString stringWithFormat:@"%@ %@", line, word] : word;
            if (line.length > 0 && bo_measure_text(next, font) > maxW) {
                [lines addObject:line];
                line = word;
            } else {
                line = next;
            }
        }
        [lines addObject:line];
    }
    return lines;
}

static NSString *bo_truncate_text(NSString *text, CTFontRef font, CGFloat maxW, NSUInteger minLen) {
    if (text == nil || text.length == 0) return @"";
    if (maxW <= 0.0) return @"";
    if (bo_measure_text(text, font) <= maxW) return text;
    NSString *cur = text;
    NSString *ellipsis = @"\u2026";
    while (cur.length > minLen) {
        NSString *withEllipsis = [cur stringByAppendingString:ellipsis];
        if (bo_measure_text(withEllipsis, font) <= maxW) break;
        NSRange lastChar = [cur rangeOfComposedCharacterSequenceAtIndex:cur.length - 1];
        if (lastChar.location == 0 && minLen > 0) break;
        cur = [cur substringToIndex:lastChar.location];
    }
    return [cur stringByAppendingString:ellipsis];
}

// align: 0=left, 1=center, 2=right; textBaseline = middle at midY
static void bo_draw_text(
    CGContextRef ctx,
    NSString *text,
    CTFontRef font,
    CGColorRef color,
    CGFloat x,
    CGFloat midY,
    int align
) {
    if (text == nil || text.length == 0) return;
    CTLineRef line = bo_make_line(text, font, color);
    CGFloat w = (CGFloat)CTLineGetTypographicBounds(line, NULL, NULL, NULL);
    CGFloat drawX = x;
    if (align == 1) drawX = x - w * 0.5;
    else if (align == 2) drawX = x - w;

    CGFloat ascent = CTFontGetAscent(font);
    CGFloat descent = CTFontGetDescent(font);
    // Canvas centers the em box, not the full line height. Use the font's
    // typographic metrics when available, as for the device clock.
    NSData *os2 = CFBridgingRelease(CTFontCopyTable(font, kCTFontTableOS2, kCTFontTableOptionNoOptions));
    if (os2.length >= 72) {
        const uint8_t *t = os2.bytes;
        int16_t up = (int16_t)(t[68] << 8 | t[69]), down = (int16_t)(t[70] << 8 | t[71]);
        if (up > 0 && down <= 0) {
            ascent = up;
            descent = -down;
        }
    }
    CGFloat baselineY = round(midY + (ascent / (ascent + descent) - 0.5) * CTFontGetSize(font));

    CGContextSetTextMatrix(ctx, CGAffineTransformMakeScale(1.0, -1.0));
    CGContextSetTextPosition(ctx, drawX, baselineY);
    CTLineDraw(line, ctx);
    CFRelease(line);
}

// ---------------------------------------------------------------------------
// CoreGraphics drawing helpers
// ---------------------------------------------------------------------------

static CGFloat bo_clamp(CGFloat v, CGFloat lo, CGFloat hi) {
    if (hi < lo) return lo;
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

static CGColorRef bo_cg_color(CGColorSpaceRef cs, BoColor c) {
    CGFloat comps[4] = { c.r, c.g, c.b, c.a };
    return CGColorCreate(cs, comps);
}

static CGColorRef bo_rgba(CGColorSpaceRef cs, CGFloat r, CGFloat g, CGFloat b, CGFloat a) {
    CGFloat comps[4] = { r, g, b, a };
    return CGColorCreate(cs, comps);
}

static void bo_set_shadow(CGContextRef ctx, CGColorSpaceRef cs, CGFloat blur, CGFloat offsetY, CGFloat r, CGFloat g, CGFloat b, CGFloat a) {
    if (blur <= 0.0 && offsetY == 0.0) {
        CGContextSetShadowWithColor(ctx, CGSizeZero, 0.0, NULL);
        return;
    }
    CGColorRef sc = bo_rgba(cs, r, g, b, a);
    // In a Y-flipped CGContext, shadow offset height is in device space (+Y up),
    // so negate offsetY to match Canvas2D (+Y down).
    CGContextSetShadowWithColor(ctx, CGSizeMake(0.0, -offsetY), blur, sc);
    CGColorRelease(sc);
}

static void bo_clear_shadow(CGContextRef ctx) {
    CGContextSetShadowWithColor(ctx, CGSizeZero, 0.0, NULL);
}

static void bo_add_round_rect(
    CGContextRef ctx,
    CGFloat x, CGFloat y, CGFloat w, CGFloat h,
    CGFloat tl, CGFloat tr, CGFloat br, CGFloat bl
) {
    if (w <= 0.0 || h <= 0.0) return;
    tl = fmax(0.0, tl);
    tr = fmax(0.0, tr);
    br = fmax(0.0, br);
    bl = fmax(0.0, bl);
    CGFloat scale = 1.0;
    if (tl + tr > w && tl + tr > 0.0) scale = fmin(scale, w / (tl + tr));
    if (bl + br > w && bl + br > 0.0) scale = fmin(scale, w / (bl + br));
    if (tl + bl > h && tl + bl > 0.0) scale = fmin(scale, h / (tl + bl));
    if (tr + br > h && tr + br > 0.0) scale = fmin(scale, h / (tr + br));
    tl *= scale;
    tr *= scale;
    br *= scale;
    bl *= scale;

    CGContextBeginPath(ctx);
    CGContextMoveToPoint(ctx, x + tl, y);
    CGContextAddLineToPoint(ctx, x + w - tr, y);
    CGContextAddQuadCurveToPoint(ctx, x + w, y, x + w, y + tr);
    CGContextAddLineToPoint(ctx, x + w, y + h - br);
    CGContextAddQuadCurveToPoint(ctx, x + w, y + h, x + w - br, y + h);
    CGContextAddLineToPoint(ctx, x + bl, y + h);
    CGContextAddQuadCurveToPoint(ctx, x, y + h, x, y + h - bl);
    CGContextAddLineToPoint(ctx, x, y + tl);
    CGContextAddQuadCurveToPoint(ctx, x, y, x + tl, y);
    CGContextClosePath(ctx);
}

static void bo_add_round_rect_uniform(CGContextRef ctx, CGFloat x, CGFloat y, CGFloat w, CGFloat h, CGFloat r) {
    bo_add_round_rect(ctx, x, y, w, h, r, r, r, r);
}

// ---------------------------------------------------------------------------
// Bitmap allocation and tight alpha cropping
// ---------------------------------------------------------------------------

typedef struct BoCanvas {
    uint8_t *buf;
    uint32_t width;
    uint32_t height;
    int32_t origin_x;
    int32_t origin_y;
    CGColorSpaceRef cs;
    CGContextRef ctx;
} BoCanvas;

static int bo_canvas_init(BoCanvas *c, int32_t ox, int32_t oy, int32_t w, int32_t h) {
    memset(c, 0, sizeof(*c));
    if (w <= 0 || h <= 0) return 0;
    if (w > 8192) w = 8192;
    if (h > 8192) h = 8192;
    size_t byte_len = (size_t)w * (size_t)h * 4;
    uint8_t *buf = (uint8_t *)calloc(byte_len, 1);
    if (buf == NULL) return 0;
    CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef ctx = CGBitmapContextCreate(
        buf, (size_t)w, (size_t)h, 8, (size_t)w * 4, cs,
        kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big
    );
    if (ctx == NULL) {
        CGColorSpaceRelease(cs);
        free(buf);
        return 0;
    }
    CGContextSetAllowsAntialiasing(ctx, true);
    CGContextSetShouldAntialias(ctx, true);
    CGContextSetAllowsFontSmoothing(ctx, false);
    CGContextSetShouldSmoothFonts(ctx, false);
    CGContextSetAllowsFontSubpixelPositioning(ctx, true);
    CGContextSetShouldSubpixelPositionFonts(ctx, true);
    CGContextSetAllowsFontSubpixelQuantization(ctx, false);
    CGContextSetShouldSubpixelQuantizeFonts(ctx, false);

    // Flip to top-left origin (+Y down) shifted so screen coord (ox, oy) maps to pixel (0, 0).
    CGContextTranslateCTM(ctx, (CGFloat)(-ox), (CGFloat)(h + oy));
    CGContextScaleCTM(ctx, 1.0, -1.0);

    c->buf = buf;
    c->width = (uint32_t)w;
    c->height = (uint32_t)h;
    c->origin_x = ox;
    c->origin_y = oy;
    c->cs = cs;
    c->ctx = ctx;
    return 1;
}

static void *bo_empty_meta(BoMeta *out_meta, float extra) {
    out_meta->x = 0.0f;
    out_meta->y = 0.0f;
    out_meta->width = 0;
    out_meta->height = 0;
    out_meta->extra = extra;
    out_meta->byte_len = 0;
    return NULL;
}

static void *bo_canvas_finish_cropped(BoCanvas *c, float extra, BoMeta *out_meta) {
    if (c->ctx != NULL) {
        CGContextFlush(c->ctx);
        CGContextRelease(c->ctx);
        c->ctx = NULL;
    }
    if (c->cs != NULL) {
        CGColorSpaceRelease(c->cs);
        c->cs = NULL;
    }

    uint32_t w = c->width;
    uint32_t h = c->height;
    uint8_t *buf = c->buf;
    c->buf = NULL;

    uint32_t minX = w, minY = h, maxX = 0, maxY = 0;
    int found = 0;
    for (uint32_t y = 0; y < h; y++) {
        const uint8_t *row = buf + (size_t)y * (size_t)w * 4;
        for (uint32_t x = 0; x < w; x++) {
            if (row[x * 4 + 3] != 0) {
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
                found = 1;
            }
        }
    }

    if (!found) {
        free(buf);
        return bo_empty_meta(out_meta, extra);
    }

    uint32_t outW = maxX - minX + 1;
    uint32_t outH = maxY - minY + 1;
    uint32_t outBytes = outW * outH * 4;
    uint8_t *outBuf = buf;

    if (outW != w || outH != h) {
        outBuf = (uint8_t *)malloc(outBytes);
        if (outBuf == NULL) {
            free(buf);
            return bo_empty_meta(out_meta, extra);
        }
        for (uint32_t y = 0; y < outH; y++) {
            memcpy(
                outBuf + (size_t)y * (size_t)outW * 4,
                buf + ((size_t)(minY + y) * (size_t)w + (size_t)minX) * 4,
                (size_t)outW * 4
            );
        }
        free(buf);
    }

    BoSprite *sprite = (BoSprite *)malloc(sizeof(BoSprite));
    if (sprite == NULL) {
        free(outBuf);
        return bo_empty_meta(out_meta, extra);
    }
    sprite->rgba = outBuf;
    sprite->byte_len = outBytes;

    out_meta->x = (float)(c->origin_x + (int32_t)minX);
    out_meta->y = (float)(c->origin_y + (int32_t)minY);
    out_meta->width = outW;
    out_meta->height = outH;
    out_meta->extra = extra;
    out_meta->byte_len = outBytes;
    return sprite;
}

int32_t bo_sprite_copy_rgba(void *handle, uint8_t *dst, size_t dst_len) {
    if (handle == NULL || dst == NULL) return 0;
    BoSprite *sprite = (BoSprite *)handle;
    if (dst_len < sprite->byte_len) return 0;
    memcpy(dst, sprite->rgba, sprite->byte_len);
    return 1;
}

void bo_sprite_free(void *handle) {
    if (handle == NULL) return;
    BoSprite *sprite = (BoSprite *)handle;
    free(sprite->rgba);
    free(sprite);
}

// ---------------------------------------------------------------------------
// 1. Caption pill (src/compositor/draw.ts: drawCaption)
// ---------------------------------------------------------------------------

void *bo_render_caption(
    const uint8_t *text_ptr, size_t text_len,
    const uint8_t *font_ptr, size_t font_len,
    float frame_w, float frame_h,
    float font_size,
    int32_t position_top, // 0 = bottom, 1 = top
    float offset,
    float max_width_ratio,
    float alpha,
    const BoColor *surface,
    const BoColor *text_color,
    float radius, // < 0 means default (fs * 0.6)
    BoMeta *out_meta
) {
    @autoreleasepool {
        NSString *text = bo_string_from_bytes(text_ptr, text_len);
        float a = (float)bo_clamp(alpha, 0.0, 1.0);
        if (a <= 0.001f || text.length == 0) {
            return bo_empty_meta(out_meta, -1.0f);
        }

        NSString *fontSpec = bo_string_from_bytes(font_ptr, font_len);
        CGFloat fs = font_size;
        CGFloat padX = fs * 0.8;
        CGFloat padY = fs * 0.5;
        CGFloat lh = fs * 1.3;

        CTFontRef font = bo_create_font(fontSpec, 600, fs);
        CGFloat wrapW = fmax(fs, (CGFloat)frame_w * (CGFloat)max_width_ratio - 2.0 * padX);
        NSArray<NSString *> *lines = bo_wrap_text(text, font, wrapW);

        CGFloat maxLineW = 0.0;
        for (NSString *l in lines) {
            CGFloat lw = bo_measure_text(l, font);
            if (lw > maxLineW) maxLineW = lw;
        }
        CGFloat bw = maxLineW + 2.0 * padX;
        CGFloat bh = (CGFloat)lines.count * lh + 2.0 * padY;
        CGFloat bx = ((CGFloat)frame_w - bw) * 0.5;
        CGFloat by = position_top != 0
            ? (CGFloat)frame_h * (CGFloat)offset
            : (CGFloat)frame_h - (CGFloat)frame_h * (CGFloat)offset - bh;

        CGFloat shadowBlur = fs * 0.8;
        CGFloat shadowOffY = fs * 0.15;
        CGFloat pad = ceil(shadowBlur * 1.8 + fabs(shadowOffY) + 4.0);

        int32_t ox = (int32_t)floor(bx - pad);
        int32_t oy = (int32_t)floor(by - pad);
        int32_t cw = (int32_t)ceil(bx + bw + pad) - ox;
        int32_t ch = (int32_t)ceil(by + bh + pad) - oy;

        BoCanvas canvas;
        if (!bo_canvas_init(&canvas, ox, oy, cw, ch)) {
            CFRelease(font);
            return bo_empty_meta(out_meta, -1.0f);
        }

        CGContextRef ctx = canvas.ctx;
        if (a < 0.999f) {
            CGContextSetAlpha(ctx, a);
            CGContextBeginTransparencyLayer(ctx, NULL);
        }

        CGFloat cr = radius >= 0.0f ? (CGFloat)radius : fs * 0.6;
        cr = fmin(bh * 0.5, cr);

        bo_set_shadow(ctx, canvas.cs, shadowBlur, shadowOffY, 0.0, 0.0, 0.0, 0.35);
        bo_add_round_rect_uniform(ctx, bx, by, bw, bh, cr);
        CGColorRef surfCol = bo_cg_color(canvas.cs, *surface);
        CGContextSetFillColorWithColor(ctx, surfCol);
        CGContextFillPath(ctx);
        CGColorRelease(surfCol);
        bo_clear_shadow(ctx);

        CGColorRef txtCol = bo_cg_color(canvas.cs, *text_color);
        for (NSUInteger i = 0; i < lines.count; i++) {
            CGFloat midY = by + padY + lh * ((CGFloat)i + 0.5) + fs * 0.05;
            bo_draw_text(ctx, lines[i], font, txtCol, (CGFloat)frame_w * 0.5, midY, 1);
        }
        CGColorRelease(txtCol);

        if (a < 0.999f) {
            CGContextEndTransparencyLayer(ctx);
        }

        CFRelease(font);
        float capTop = position_top == 0 ? (float)by : -1.0f;
        return bo_canvas_finish_cropped(&canvas, capTop, out_meta);
    }
}

// ---------------------------------------------------------------------------
// 2. Key HUD (src/compositor/draw.ts: drawHud)
// ---------------------------------------------------------------------------

void *bo_render_hud(
    int32_t is_shortcut, // 1 = Shortcut, 0 = Text
    const uint8_t *text_buf, size_t text_len,
    const BoKeySpan *spans, size_t span_count,
    const uint8_t *font_ptr, size_t font_len,
    float frame_w, float frame_h,
    float font_size,
    int32_t position_top, // 0 = bottom, 1 = top
    float offset,
    int32_t has_cap_top,
    float cap_top,
    float alpha,
    const BoColor *surface,
    const BoColor *text_color,
    float radius, // < 0 means default (pillH/2 for pill, fs*0.4 for cap)
    BoMeta *out_meta
) {
    @autoreleasepool {
        float a = (float)bo_clamp(alpha, 0.0, 1.0);
        if (a <= 0.001f || span_count == 0 || spans == NULL) {
            return bo_empty_meta(out_meta, 0.0f);
        }

        NSString *fontSpec = bo_string_from_bytes(font_ptr, font_len);
        CGFloat fs = font_size;
        CGFloat pad = fs * 0.8;
        CGFloat capPad = fs * 0.65;
        CGFloat gapKeys = fs * 0.3;
        CGFloat gapGroups = fs * 0.8;
        CGFloat defaultCapR = fs * 0.4;
        CGFloat capH = fs * 1.7;

        CTFontRef font = bo_create_font(fontSpec, 600, fs);

        NSMutableArray<NSString *> *labels = [NSMutableArray arrayWithCapacity:span_count];
        CGFloat *widths = (CGFloat *)calloc(span_count, sizeof(CGFloat));
        uint32_t *groups = (uint32_t *)calloc(span_count, sizeof(uint32_t));
        if (widths == NULL || groups == NULL) {
            free(widths);
            free(groups);
            CFRelease(font);
            return bo_empty_meta(out_meta, 0.0f);
        }

        CGFloat total = 0.0;
        for (size_t i = 0; i < span_count; i++) {
            uint32_t off = spans[i].off;
            uint32_t len = spans[i].len;
            NSString *lbl = (off <= text_len && len <= text_len - off)
                ? bo_string_from_bytes(text_buf + off, len)
                : @"";
            [labels addObject:lbl];
            widths[i] = bo_measure_text(lbl, font) + capPad * 2.0;
            groups[i] = spans[i].group_idx;
            if (i > 0) {
                total += (groups[i] != groups[i - 1]) ? gapGroups : gapKeys;
            }
            total += widths[i];
        }

        CGFloat pillW = total + pad * 2.0;
        CGFloat pillH = capH + pad * 2.0;
        CGFloat px = ((CGFloat)frame_w - pillW) * 0.5;
        CGFloat py = position_top != 0
            ? (CGFloat)frame_h * (CGFloat)offset
            : (CGFloat)frame_h - (CGFloat)frame_h * (CGFloat)offset - pillH;
        if (has_cap_top != 0 && position_top == 0) {
            CGFloat limit = (CGFloat)cap_top - pillH - fs * 0.5;
            if (limit < py) py = limit;
        }

        CGFloat shadowBlur = fs * 0.8;
        CGFloat shadowOffY = fs * 0.15;
        CGFloat margin = ceil(shadowBlur * 1.8 + fabs(shadowOffY) + 4.0);

        int32_t ox = (int32_t)floor(px - margin);
        int32_t oy = (int32_t)floor(py - margin);
        int32_t cw = (int32_t)ceil(px + pillW + margin) - ox;
        int32_t ch = (int32_t)ceil(py + pillH + margin) - oy;

        BoCanvas canvas;
        if (!bo_canvas_init(&canvas, ox, oy, cw, ch)) {
            free(widths);
            free(groups);
            CFRelease(font);
            return bo_empty_meta(out_meta, 0.0f);
        }

        CGContextRef ctx = canvas.ctx;
        if (a < 0.999f) {
            CGContextSetAlpha(ctx, a);
            CGContextBeginTransparencyLayer(ctx, NULL);
        }

        CGFloat pillR = radius >= 0.0f ? (CGFloat)radius : pillH * 0.5;
        pillR = fmin(pillH * 0.5, pillR);

        bo_set_shadow(ctx, canvas.cs, shadowBlur, shadowOffY, 0.0, 0.0, 0.0, 0.35);
        bo_add_round_rect_uniform(ctx, px, py, pillW, pillH, pillR);
        CGColorRef surfCol = bo_cg_color(canvas.cs, *surface);
        CGContextSetFillColorWithColor(ctx, surfCol);
        CGContextFillPath(ctx);
        CGColorRelease(surfCol);
        bo_clear_shadow(ctx);

        CGFloat capR = radius >= 0.0f ? fmin(defaultCapR, (CGFloat)radius) : defaultCapR;
        CGColorRef txtCol = bo_cg_color(canvas.cs, *text_color);
        BoColor capFillSpec = { text_color->r, text_color->g, text_color->b, text_color->a * 0.14f };
        BoColor capStrokeSpec = { text_color->r, text_color->g, text_color->b, text_color->a * 0.18f };
        CGColorRef capFillCol = bo_cg_color(canvas.cs, capFillSpec);
        CGColorRef capStrokeCol = bo_cg_color(canvas.cs, capStrokeSpec);

        CGFloat cx = px + pad;
        for (size_t i = 0; i < span_count; i++) {
            if (i > 0) {
                cx += (groups[i] != groups[i - 1]) ? gapGroups : gapKeys;
            }
            CGFloat kw = widths[i];
            if (is_shortcut != 0) {
                bo_add_round_rect_uniform(ctx, cx, py + pad, kw, capH, capR);
                CGContextSetFillColorWithColor(ctx, capFillCol);
                CGContextFillPath(ctx);
                bo_add_round_rect_uniform(ctx, cx, py + pad, kw, capH, capR);
                CGContextSetStrokeColorWithColor(ctx, capStrokeCol);
                CGContextSetLineWidth(ctx, 1.0);
                CGContextStrokePath(ctx);
            }
            CGFloat midY = py + pad + capH * 0.5 + fs * 0.05;
            bo_draw_text(ctx, labels[i], font, txtCol, cx + capPad, midY, 0);
            cx += kw;
        }

        CGColorRelease(capStrokeCol);
        CGColorRelease(capFillCol);
        CGColorRelease(txtCol);

        if (a < 0.999f) {
            CGContextEndTransparencyLayer(ctx);
        }

        free(widths);
        free(groups);
        CFRelease(font);
        return bo_canvas_finish_cropped(&canvas, (float)py, out_meta);
    }
}

// ---------------------------------------------------------------------------
// 3. Callouts (src/compositor/callouts.ts: drawCallouts)
// ---------------------------------------------------------------------------

// side: 0=top, 1=bottom, 2=left, 3=right
// style: 0=arrow, 1=box
void *bo_render_callout(
    const uint8_t *text_ptr, size_t text_len,
    int32_t style,
    int32_t side,
    float shift,
    float el_x, float el_y, float el_w, float el_h,
    float frame_w, float frame_h,
    const BoColor *accent,
    float font_size,
    float max_width,
    float alpha,
    const uint8_t *font_ptr, size_t font_len,
    const BoColor *surface,
    const BoColor *text_color,
    float radius, // < 0 means default (fs * 0.6 pill, fs * 0.35 box)
    BoMeta *out_meta
) {
    @autoreleasepool {
        NSString *text = bo_string_from_bytes(text_ptr, text_len);
        float a = (float)bo_clamp(alpha, 0.0, 1.0);
        if (a <= 0.001f || text.length == 0) {
            return bo_empty_meta(out_meta, 0.0f);
        }

        NSString *fontSpec = bo_string_from_bytes(font_ptr, font_len);
        CGFloat fs = font_size;
        CGFloat padX = fs * 0.7;
        CGFloat padY = fs * 0.42;
        CGFloat lh = fs * 1.3;
        CGFloat edge = fs * 0.8;

        CTFontRef font = bo_create_font(fontSpec, 600, fs);
        CGFloat wrapW = fmax(fs, (CGFloat)max_width - 2.0 * padX);
        NSArray<NSString *> *lines = bo_wrap_text(text, font, wrapW);

        CGFloat maxLineW = 0.0;
        for (NSString *l in lines) {
            CGFloat lw = bo_measure_text(l, font);
            if (lw > maxLineW) maxLineW = lw;
        }
        CGFloat sw = maxLineW + 2.0 * padX;
        CGFloat sh = (CGFloat)lines.count * lh + 2.0 * padY;

        CGFloat ringPad = style == 1 ? fs * 0.28 : 0.0;
        CGFloat rx = (CGFloat)el_x - ringPad;
        CGFloat ry = (CGFloat)el_y - ringPad;
        CGFloat rw = (CGFloat)el_w + 2.0 * ringPad;
        CGFloat rh = (CGFloat)el_h + 2.0 * ringPad;
        CGFloat gap = style == 0 ? fs * 2.1 : fs * 0.45;

        CGFloat rcx = rx + rw * 0.5;
        CGFloat rcy = ry + rh * 0.5;
        CGFloat bx, by;
        if (side == 0) {
            bx = rcx - sw * 0.5 + (CGFloat)shift;
            by = ry - gap - sh;
        } else if (side == 1) {
            bx = rcx - sw * 0.5 + (CGFloat)shift;
            by = ry + rh + gap;
        } else if (side == 2) {
            bx = rx - gap - sw;
            by = rcy - sh * 0.5 + (CGFloat)shift;
        } else {
            bx = rx + rw + gap;
            by = rcy - sh * 0.5 + (CGFloat)shift;
        }

        CGFloat slide = (1.0 - (CGFloat)a) * fs * 0.35;
        if (side == 0) by -= slide;
        else if (side == 1) by += slide;
        else if (side == 2) bx -= slide;
        else bx += slide;

        bx = bo_clamp(bx, edge, (CGFloat)frame_w - edge - sw);
        by = bo_clamp(by, edge, (CGFloat)frame_h - edge - sh);

        // Compute bounding union of pill + ring/arrow + shadow halos.
        CGFloat minX = bx;
        CGFloat minY = by;
        CGFloat maxX = bx + sw;
        CGFloat maxY = by + sh;

        if (style == 1) {
            if (rx < minX) minX = rx;
            if (ry < minY) minY = ry;
            if (rx + rw > maxX) maxX = rx + rw;
            if (ry + rh > maxY) maxY = ry + rh;
        } else {
            if ((CGFloat)el_x < minX) minX = (CGFloat)el_x;
            if ((CGFloat)el_y < minY) minY = (CGFloat)el_y;
            if ((CGFloat)el_x + (CGFloat)el_w > maxX) maxX = (CGFloat)el_x + (CGFloat)el_w;
            if ((CGFloat)el_y + (CGFloat)el_h > maxY) maxY = (CGFloat)el_y + (CGFloat)el_h;
        }

        CGFloat margin = ceil(fs * 1.8 + 6.0);
        int32_t ox = (int32_t)floor(minX - margin);
        int32_t oy = (int32_t)floor(minY - margin);
        int32_t cw = (int32_t)ceil(maxX + margin) - ox;
        int32_t ch = (int32_t)ceil(maxY + margin) - oy;

        BoCanvas canvas;
        if (!bo_canvas_init(&canvas, ox, oy, cw, ch)) {
            CFRelease(font);
            return bo_empty_meta(out_meta, 0.0f);
        }

        CGContextRef ctx = canvas.ctx;
        if (a < 0.999f) {
            CGContextSetAlpha(ctx, a);
            CGContextBeginTransparencyLayer(ctx, NULL);
        }

        CGColorRef accentCol = bo_cg_color(canvas.cs, *accent);
        CGContextSetStrokeColorWithColor(ctx, accentCol);
        CGContextSetFillColorWithColor(ctx, accentCol);
        CGContextSetLineCap(ctx, kCGLineCapRound);
        CGContextSetLineJoin(ctx, kCGLineJoinRound);
        bo_set_shadow(ctx, canvas.cs, fs * 0.35, 0.0, 0.0, 0.0, 0.0, 0.45);

        if (style == 1) {
            CGFloat boxR = radius >= 0.0f ? (CGFloat)radius : fs * 0.35;
            boxR = fmin(boxR, fmin(rw * 0.5, rh * 0.5));
            CGContextSetLineWidth(ctx, fs * 0.12);
            bo_add_round_rect_uniform(ctx, rx, ry, rw, rh, boxR);
            CGContextStrokePath(ctx);
        } else {
            CGFloat inset = fmin(fs * 0.4, fmin((CGFloat)el_w * 0.5, (CGFloat)el_h * 0.5));
            CGFloat off = fs * 0.22;
            CGFloat fx, fy, tx, ty;
            if (side == 0 || side == 1) {
                CGFloat ax = bo_clamp(bx + sw * 0.5, (CGFloat)el_x + inset, (CGFloat)el_x + (CGFloat)el_w - inset);
                fx = bo_clamp(ax, bx + fs * 0.6, bx + sw - fs * 0.6);
                fy = side == 0 ? by + sh : by;
                tx = ax;
                ty = side == 0 ? (CGFloat)el_y - off : (CGFloat)el_y + (CGFloat)el_h + off;
            } else {
                CGFloat ay = bo_clamp(by + sh * 0.5, (CGFloat)el_y + inset, (CGFloat)el_y + (CGFloat)el_h - inset);
                fx = side == 2 ? bx + sw : bx;
                fy = bo_clamp(ay, by + fs * 0.4, by + sh - fs * 0.4);
                tx = side == 2 ? (CGFloat)el_x - off : (CGFloat)el_x + (CGFloat)el_w + off;
                ty = ay;
            }
            CGFloat len = hypot(tx - fx, ty - fy);
            if (len >= fs * 0.9) {
                CGFloat ux = (tx - fx) / len;
                CGFloat uy = (ty - fy) / len;
                CGFloat head = fs * 0.5;
                CGContextSetLineWidth(ctx, fs * 0.12);
                CGContextBeginPath(ctx);
                CGContextMoveToPoint(ctx, fx, fy);
                CGContextAddLineToPoint(ctx, tx - ux * head * 0.6, ty - uy * head * 0.6);
                CGContextStrokePath(ctx);

                CGContextBeginPath(ctx);
                CGContextMoveToPoint(ctx, tx, ty);
                CGContextAddLineToPoint(ctx, tx - ux * head - uy * head * 0.55, ty - uy * head + ux * head * 0.55);
                CGContextAddLineToPoint(ctx, tx - ux * head + uy * head * 0.55, ty - uy * head - ux * head * 0.55);
                CGContextClosePath(ctx);
                CGContextFillPath(ctx);
            }
        }
        CGColorRelease(accentCol);

        CGFloat pillR = radius >= 0.0f ? (CGFloat)radius : fs * 0.6;
        pillR = fmin(sh * 0.5, pillR);
        bo_set_shadow(ctx, canvas.cs, fs * 0.8, fs * 0.15, 0.0, 0.0, 0.0, 0.35);
        bo_add_round_rect_uniform(ctx, bx, by, sw, sh, pillR);
        CGColorRef surfCol = bo_cg_color(canvas.cs, *surface);
        CGContextSetFillColorWithColor(ctx, surfCol);
        CGContextFillPath(ctx);
        CGColorRelease(surfCol);
        bo_clear_shadow(ctx);

        CGColorRef txtCol = bo_cg_color(canvas.cs, *text_color);
        for (NSUInteger i = 0; i < lines.count; i++) {
            CGFloat midY = by + padY + lh * ((CGFloat)i + 0.5) + fs * 0.05;
            bo_draw_text(ctx, lines[i], font, txtCol, bx + sw * 0.5, midY, 1);
        }
        CGColorRelease(txtCol);

        if (a < 0.999f) {
            CGContextEndTransparencyLayer(ctx);
        }

        CFRelease(font);
        return bo_canvas_finish_cropped(&canvas, (float)by, out_meta);
    }
}

// ---------------------------------------------------------------------------
// 4. Native Electron context menu (src/compositor/menus.ts: drawMenus)
// ---------------------------------------------------------------------------

void *bo_render_menu(
    float panel_x, float panel_y, float panel_w, float panel_h,
    float scale,
    float alpha,
    const uint8_t *text_buf, size_t text_len,
    const BoMenuRow *rows, size_t row_count,
    const uint8_t *font_ptr, size_t font_len,
    BoMeta *out_meta
) {
    @autoreleasepool {
        float a = (float)bo_clamp(alpha, 0.0, 1.0);
        if (a <= 0.001f || panel_w <= 0.0f || panel_h <= 0.0f) {
            return bo_empty_meta(out_meta, 0.0f);
        }

        CGFloat s = (CGFloat)(scale > 0.0f ? scale : 1.0f);
        CGFloat padding = 5.0 * s;
        CGFloat gutter = 22.0 * s;
        CGFloat arrowWidth = 16.0 * s;
        CGFloat fontPx = 13.0 * s;
        CGFloat radius = 7.0 * s;
        CGFloat shadowBlur = 18.0 * s;
        CGFloat shadowOffY = 6.0 * s;
        CGFloat margin = ceil(shadowBlur * 1.6 + fabs(shadowOffY) + 4.0);

        int32_t ox = (int32_t)floor((CGFloat)panel_x - margin);
        int32_t oy = (int32_t)floor((CGFloat)panel_y - margin);
        int32_t cw = (int32_t)ceil((CGFloat)panel_x + (CGFloat)panel_w + margin) - ox;
        int32_t ch = (int32_t)ceil((CGFloat)panel_y + (CGFloat)panel_h + margin) - oy;

        BoCanvas canvas;
        if (!bo_canvas_init(&canvas, ox, oy, cw, ch)) {
            return bo_empty_meta(out_meta, 0.0f);
        }

        CGContextRef ctx = canvas.ctx;
        if (a < 0.999f) {
            CGContextSetAlpha(ctx, a);
            CGContextBeginTransparencyLayer(ctx, NULL);
        }

        NSString *fontSpec = bo_string_from_bytes(font_ptr, font_len);
        CTFontRef font = bo_create_font(fontSpec, 400, fontPx);

        // Panel fill + shadow
        bo_set_shadow(ctx, canvas.cs, shadowBlur, shadowOffY, 0.0, 0.0, 0.0, 0.22);
        bo_add_round_rect_uniform(ctx, panel_x, panel_y, panel_w, panel_h, radius);
        CGColorRef panelCol = bo_rgba(canvas.cs, 250.0 / 255.0, 250.0 / 255.0, 251.0 / 255.0, 0.98);
        CGContextSetFillColorWithColor(ctx, panelCol);
        CGContextFillPath(ctx);
        CGColorRelease(panelCol);
        bo_clear_shadow(ctx);

        // Panel border
        CGColorRef borderCol = bo_rgba(canvas.cs, 0.0, 0.0, 0.0, 0.13);
        CGContextSetStrokeColorWithColor(ctx, borderCol);
        CGContextSetLineWidth(ctx, fmax(1.0, 0.75 * s));
        bo_add_round_rect_uniform(ctx, panel_x, panel_y, panel_w, panel_h, radius);
        CGContextStrokePath(ctx);
        CGColorRelease(borderCol);

        CGColorRef textCol = bo_rgba(canvas.cs, 29.0 / 255.0, 29.0 / 255.0, 31.0 / 255.0, 1.0);
        CGColorRef dimCol = bo_rgba(canvas.cs, 29.0 / 255.0, 29.0 / 255.0, 31.0 / 255.0, 0.38);
        CGColorRef shortcutCol = bo_rgba(canvas.cs, 29.0 / 255.0, 29.0 / 255.0, 31.0 / 255.0, 0.5);
        CGColorRef litCol = bo_rgba(canvas.cs, 47.0 / 255.0, 111.0 / 255.0, 235.0 / 255.0, 1.0);
        CGColorRef whiteCol = bo_rgba(canvas.cs, 1.0, 1.0, 1.0, 1.0);
        CGColorRef litShortcutCol = bo_rgba(canvas.cs, 1.0, 1.0, 1.0, 0.85);
        CGColorRef sepCol = bo_rgba(canvas.cs, 0.0, 0.0, 0.0, 0.1);

        CGFloat left = (CGFloat)panel_x + padding;
        CGFloat right = (CGFloat)panel_x + (CGFloat)panel_w - padding;

        for (size_t i = 0; i < row_count && rows != NULL; i++) {
            const BoMenuRow *row = &rows[i];
            CGFloat ry = (CGFloat)row->y;
            CGFloat rh = (CGFloat)row->h;
            CGFloat mid = ry + rh * 0.5;

            if (row->kind == 1) { // separator
                CGContextSetFillColorWithColor(ctx, sepCol);
                CGContextFillRect(ctx, CGRectMake(left + 6.0 * s, round(mid), right - left - 12.0 * s, fmax(1.0, 0.75 * s)));
                continue;
            }

            BOOL enabled = row->enabled != 0;
            BOOL lit = (row->lit != 0) && enabled;
            if (lit) {
                bo_add_round_rect_uniform(ctx, left, ry + 1.0 * s, right - left, rh - 2.0 * s, 4.0 * s);
                CGContextSetFillColorWithColor(ctx, litCol);
                CGContextFillPath(ctx);
            }

            CGColorRef ink = lit ? whiteCol : (enabled ? textCol : dimCol);
            if (row->checked != 0) {
                bo_draw_text(ctx, @"\u2713", font, ink, left + 6.0 * s, mid, 0);
            }

            CGFloat end = right - 8.0 * s;
            if (row->kind == 2) { // submenu
                bo_draw_text(ctx, @"\u203a", font, ink, end, mid, 2);
                end -= arrowWidth;
            }

            if (row->shortcut_len > 0 && row->shortcut_off <= text_len && row->shortcut_len <= text_len - row->shortcut_off) {
                NSString *sc = bo_string_from_bytes(text_buf + row->shortcut_off, row->shortcut_len);
                bo_draw_text(ctx, sc, font, lit ? litShortcutCol : shortcutCol, end, mid, 2);
                end -= bo_measure_text(sc, font) + 16.0 * s;
            }

            NSString *label = (row->label_len > 0 && row->label_off <= text_len && row->label_len <= text_len - row->label_off)
                ? bo_string_from_bytes(text_buf + row->label_off, row->label_len)
                : @"";
            CGFloat lx = left + gutter;
            CGFloat room = fmax(0.0, end - lx);
            NSString *shown = bo_truncate_text(label, font, room, 1);
            bo_draw_text(ctx, shown, font, ink, lx, mid, 0);
        }

        CGColorRelease(sepCol);
        CGColorRelease(litShortcutCol);
        CGColorRelease(whiteCol);
        CGColorRelease(litCol);
        CGColorRelease(shortcutCol);
        CGColorRelease(dimCol);
        CGColorRelease(textCol);
        CFRelease(font);

        if (a < 0.999f) {
            CGContextEndTransparencyLayer(ctx);
        }
        return bo_canvas_finish_cropped(&canvas, 0.0f, out_meta);
    }
}

// ---------------------------------------------------------------------------
// 5. Browser title bar (src/compositor/draw.ts: drawBar)
// ---------------------------------------------------------------------------

// style: 0=macos, 1=minimal
void *bo_render_browser_bar(
    float width, float height,
    int32_t style,
    int32_t dark,
    const uint8_t *url_ptr, size_t url_len,
    float border_radius,
    const uint8_t *font_ptr, size_t font_len,
    BoMeta *out_meta
) {
    @autoreleasepool {
        int32_t cw = (int32_t)ceil(width);
        int32_t ch = (int32_t)ceil(height);
        if (cw <= 0 || ch <= 0) {
            return bo_empty_meta(out_meta, 0.0f);
        }

        BoCanvas canvas;
        if (!bo_canvas_init(&canvas, 0, 0, cw, ch)) {
            return bo_empty_meta(out_meta, 0.0f);
        }

        CGContextRef ctx = canvas.ctx;
        CGFloat bw = (CGFloat)width;
        CGFloat bh = (CGFloat)height;
        CGFloat r = (CGFloat)border_radius;

        // Top-rounded bar background
        bo_add_round_rect(ctx, 0.0, 0.0, bw, bh, r, r, 0.0, 0.0);
        CGColorRef bgCol = dark != 0
            ? bo_rgba(canvas.cs, 0x2a / 255.0, 0x2a / 255.0, 0x2e / 255.0, 1.0)
            : bo_rgba(canvas.cs, 0xec / 255.0, 0xec / 255.0, 0xee / 255.0, 1.0);
        CGContextSetFillColorWithColor(ctx, bgCol);
        CGContextFillPath(ctx);
        CGColorRelease(bgCol);

        // 1px bottom divider
        CGColorRef divCol = dark != 0
            ? bo_rgba(canvas.cs, 1.0, 1.0, 1.0, 0.08)
            : bo_rgba(canvas.cs, 0.0, 0.0, 0.0, 0.10);
        CGContextSetFillColorWithColor(ctx, divCol);
        CGContextFillRect(ctx, CGRectMake(0.0, bh - 1.0, bw, 1.0));
        CGColorRelease(divCol);

        // macOS traffic lights
        if (style == 0) {
            CGFloat lr = bh * 0.14;
            CGFloat gap = bh * 0.42;
            const CGFloat dots[3][3] = {
                { 0xff / 255.0, 0x5f / 255.0, 0x57 / 255.0 },
                { 0xfe / 255.0, 0xbc / 255.0, 0x2e / 255.0 },
                { 0x28 / 255.0, 0xc8 / 255.0, 0x40 / 255.0 },
            };
            for (int i = 0; i < 3; i++) {
                CGFloat cx = bh * 0.55 + (CGFloat)i * gap;
                CGFloat cy = bh * 0.5;
                CGColorRef dc = bo_rgba(canvas.cs, dots[i][0], dots[i][1], dots[i][2], 1.0);
                CGContextSetFillColorWithColor(ctx, dc);
                CGContextFillEllipseInRect(ctx, CGRectMake(cx - lr, cy - lr, lr * 2.0, lr * 2.0));
                CGColorRelease(dc);
            }
        }

        // URL pill
        NSString *url = bo_string_from_bytes(url_ptr, url_len);
        if (url.length > 0) {
            CGFloat pw = fmin(bw * 0.46, bw - bh * 5.0);
            CGFloat ph = bh * 0.62;
            if (pw > ph) {
                CGFloat px = (bw - pw) * 0.5;
                CGFloat py = (bh - ph) * 0.5;
                bo_add_round_rect_uniform(ctx, px, py, pw, ph, ph * 0.3);
                CGColorRef pillCol = dark != 0
                    ? bo_rgba(canvas.cs, 1.0, 1.0, 1.0, 0.08)
                    : bo_rgba(canvas.cs, 0.0, 0.0, 0.0, 0.06);
                CGContextSetFillColorWithColor(ctx, pillCol);
                CGContextFillPath(ctx);
                CGColorRelease(pillCol);

                NSString *fontSpec = bo_string_from_bytes(font_ptr, font_len);
                CGFloat urlFontSize = round(bh * 0.32);
                CTFontRef font = bo_create_font(fontSpec, 500, urlFontSize);
                CGColorRef txtCol = dark != 0
                    ? bo_rgba(canvas.cs, 1.0, 1.0, 1.0, 0.72)
                    : bo_rgba(canvas.cs, 0.0, 0.0, 0.0, 0.62);
                NSString *shown = bo_truncate_text(url, font, pw - ph, 4);
                bo_draw_text(ctx, shown, font, txtCol, px + pw * 0.5, py + ph * 0.5 + 1.0, 1);
                CGColorRelease(txtCol);
                CFRelease(font);
            }
        }

        return bo_canvas_finish_cropped(&canvas, 0.0f, out_meta);
    }
}

// ---------------------------------------------------------------------------
// 6. Title card text overlay (src/compositor/draw.ts: drawCard)
//    Renders centered 700-weight title + 500-weight subtitle over transparent
//    background for direct GPU compositing over blood_backdrop.
// ---------------------------------------------------------------------------

void *bo_render_title_card(
    float frame_w, float frame_h,
    const uint8_t *title_ptr, size_t title_len,
    const uint8_t *sub_ptr, size_t sub_len,
    const uint8_t *font_ptr, size_t font_len,
    float alpha,
    BoMeta *out_meta
) {
    @autoreleasepool {
        float a = (float)bo_clamp(alpha, 0.0, 1.0);
        NSString *title = bo_string_from_bytes(title_ptr, title_len);
        NSString *subtitle = bo_string_from_bytes(sub_ptr, sub_len);
        if (a <= 0.001f || (title.length == 0 && subtitle.length == 0)) {
            return bo_empty_meta(out_meta, 0.0f);
        }

        NSString *fontSpec = bo_string_from_bytes(font_ptr, font_len);
        CGFloat ts = round((CGFloat)frame_h * 0.07);
        CGFloat ss = round((CGFloat)frame_h * 0.032);
        if (ts < 1.0) ts = 1.0;
        if (ss < 1.0) ss = 1.0;

        CTFontRef titleFont = bo_create_font(fontSpec, 700, ts);
        CTFontRef subFont = bo_create_font(fontSpec, 500, ss);

        NSArray<NSString *> *titleLines = title.length > 0
            ? bo_wrap_text(title, titleFont, (CGFloat)frame_w * 0.8)
            : @[];
        NSArray<NSString *> *subLines = subtitle.length > 0
            ? bo_wrap_text(subtitle, subFont, (CGFloat)frame_w * 0.7)
            : @[];

        CGFloat total = (CGFloat)titleLines.count * ts * 1.15
            + (subLines.count > 0 ? ss * 0.9 + (CGFloat)subLines.count * ss * 1.35 : 0.0);

        CGFloat maxLineW = 0.0;
        for (NSString *l in titleLines) {
            CGFloat lw = bo_measure_text(l, titleFont);
            if (lw > maxLineW) maxLineW = lw;
        }
        for (NSString *l in subLines) {
            CGFloat lw = bo_measure_text(l, subFont);
            if (lw > maxLineW) maxLineW = lw;
        }

        CGFloat padX = ceil(fmax(ts, ss) * 0.5 + 8.0);
        CGFloat padY = ceil(fmax(ts, ss) * 0.5 + 8.0);
        CGFloat cx = (CGFloat)frame_w * 0.5;
        CGFloat startY = (CGFloat)frame_h * 0.5 - total * 0.5;

        int32_t ox = (int32_t)floor(cx - maxLineW * 0.5 - padX);
        int32_t oy = (int32_t)floor(startY - padY);
        int32_t cw = (int32_t)ceil(maxLineW + padX * 2.0);
        int32_t ch = (int32_t)ceil(total + padY * 2.0);

        BoCanvas canvas;
        if (!bo_canvas_init(&canvas, ox, oy, cw, ch)) {
            CFRelease(subFont);
            CFRelease(titleFont);
            return bo_empty_meta(out_meta, 0.0f);
        }

        CGContextRef ctx = canvas.ctx;
        if (a < 0.999f) {
            CGContextSetAlpha(ctx, a);
            CGContextBeginTransparencyLayer(ctx, NULL);
        }

        CGFloat y = startY;
        CGColorRef whiteCol = bo_rgba(canvas.cs, 1.0, 1.0, 1.0, 1.0);
        for (NSString *l in titleLines) {
            bo_draw_text(ctx, l, titleFont, whiteCol, cx, y + ts * 0.575, 1);
            y += ts * 1.15;
        }
        CGColorRelease(whiteCol);

        if (subLines.count > 0) {
            y += ss * 0.9;
            CGColorRef subCol = bo_rgba(canvas.cs, 1.0, 1.0, 1.0, 0.78);
            for (NSString *l in subLines) {
                bo_draw_text(ctx, l, subFont, subCol, cx, y + ss * 0.675, 1);
                y += ss * 1.35;
            }
            CGColorRelease(subCol);
        }

        if (a < 0.999f) {
            CGContextEndTransparencyLayer(ctx);
        }

        CFRelease(subFont);
        CFRelease(titleFont);
        return bo_canvas_finish_cropped(&canvas, 0.0f, out_meta);
    }
}

// ---------------------------------------------------------------------------
// 7. Segmented chapter progress bar (src/compositor/draw.ts: drawProgressBar)
//    Compact strip sprite with rounded track pills and optional active label pill.
// ---------------------------------------------------------------------------

void *bo_render_progress_bar(
    float frame_w,
    float frame_h,
    float ui_base,
    int32_t position_top,
    float bar_height,
    float progress,
    const BoColor *fill_color,
    const BoColor *track_color,
    const BoProgressSegment *segments,
    size_t segment_count,
    int32_t show_labels,
    int32_t active_seg,
    const uint8_t *active_label_ptr, size_t active_label_len,
    const uint8_t *font_ptr, size_t font_len,
    const BoColor *label_surface,
    const BoColor *label_text,
    float label_radius,
    BoMeta *out_meta
) {
    @autoreleasepool {
        if (segment_count == 0 || segments == NULL || bar_height <= 0.0f || ui_base <= 0.0f) {
            return bo_empty_meta(out_meta, 0.0f);
        }
        CGFloat W = (CGFloat)frame_w;
        CGFloat H = (CGFloat)frame_h;
        CGFloat padX = 8.0 * (CGFloat)ui_base;
        CGFloat padY = 6.0 * (CGFloat)ui_base;
        CGFloat gap = 4.0 * (CGFloat)ui_base;
        CGFloat barH = (CGFloat)bar_height;
        CGFloat trackX = padX;
        CGFloat trackW = fmax(0.0, W - 2.0 * padX);
        if (trackW <= 0.0) {
            return bo_empty_meta(out_meta, 0.0f);
        }
        CGFloat y = position_top != 0 ? padY : H - padY - barH;
        CGFloat r = barH * 0.5;
        CGFloat p = bo_clamp((CGFloat)progress, 0.0, 1.0);

        NSString *activeLabel = (show_labels != 0 && active_seg >= 0 && (size_t)active_seg < segment_count)
            ? bo_string_from_bytes(active_label_ptr, active_label_len)
            : @"";
        BOOL hasLabel = activeLabel.length > 0;

        CTFontRef font = NULL;
        CGFloat fs = 0.0, lw = 0.0, lh = 0.0, lx = 0.0, ly = 0.0;
        if (hasLabel) {
            NSString *fontSpec = bo_string_from_bytes(font_ptr, font_len);
            fs = fmax(10.0, round(16.0 * (H / 1080.0)));
            CGFloat lpX = fs * 0.65;
            CGFloat lpY = fs * 0.32;
            font = bo_create_font(fontSpec, 600, fs);
            lw = bo_measure_text(activeLabel, font) + 2.0 * lpX;
            lh = fs * 1.2 + 2.0 * lpY;
            CGFloat activeSx0 = trackX + (CGFloat)segments[active_seg].start * trackW + (active_seg > 0 ? gap * 0.5 : 0.0);
            lx = bo_clamp(activeSx0, trackX, fmax(trackX, trackX + trackW - lw));
            CGFloat labelGap = fmax(4.0, 6.0 * (CGFloat)ui_base);
            ly = position_top != 0 ? y + barH + labelGap : y - lh - labelGap;
        }

        CGFloat minY = hasLabel ? fmin(y, ly) : y;
        CGFloat maxY = hasLabel ? fmax(y + barH, ly + lh) : (y + barH);
        int32_t ox = 0;
        int32_t oy = (int32_t)floor(minY - 2.0);
        int32_t cw = (int32_t)ceil(W);
        int32_t ch = (int32_t)ceil(maxY + 2.0) - oy;

        BoCanvas canvas;
        if (!bo_canvas_init(&canvas, ox, oy, cw, ch)) {
            if (font != NULL) CFRelease(font);
            return bo_empty_meta(out_meta, 0.0f);
        }

        CGContextRef ctx = canvas.ctx;
        CGColorRef trackCol = bo_cg_color(canvas.cs, *track_color);
        CGColorRef fillCol = bo_cg_color(canvas.cs, *fill_color);

        for (size_t i = 0; i < segment_count; i++) {
            CGFloat sStart = (CGFloat)segments[i].start;
            CGFloat sEnd = (CGFloat)segments[i].end;
            CGFloat sx0 = trackX + sStart * trackW + (i > 0 ? gap * 0.5 : 0.0);
            CGFloat sx1 = trackX + sEnd * trackW - (i < segment_count - 1 ? gap * 0.5 : 0.0);
            CGFloat sw = sx1 - sx0;
            if (sw <= 0.0) continue;
            CGFloat sr = fmin(r, fmin(sw * 0.5, barH * 0.5));

            CGContextSaveGState(ctx);
            bo_add_round_rect_uniform(ctx, sx0, y, sw, barH, sr);
            CGContextSetFillColorWithColor(ctx, trackCol);
            CGContextFillPath(ctx);

            CGFloat span = sEnd - sStart;
            CGFloat segP = span <= 0.0
                ? (p >= sEnd ? 1.0 : 0.0)
                : bo_clamp((p - sStart) / span, 0.0, 1.0);
            if (segP > 0.001) {
                CGFloat fw = sw * segP;
                bo_add_round_rect_uniform(ctx, sx0, y, sw, barH, sr);
                CGContextClip(ctx);
                bo_add_round_rect_uniform(ctx, sx0, y, fw, barH, fmin(sr, fw * 0.5));
                CGContextSetFillColorWithColor(ctx, fillCol);
                CGContextFillPath(ctx);
            }
            CGContextRestoreGState(ctx);
        }

        CGColorRelease(fillCol);
        CGColorRelease(trackCol);

        if (hasLabel && font != NULL) {
            CGFloat pillR = label_radius >= 0.0f ? (CGFloat)label_radius : lh * 0.5;
            pillR = fmin(lh * 0.5, pillR);
            bo_add_round_rect_uniform(ctx, lx, ly, lw, lh, pillR);
            CGColorRef surfCol = bo_cg_color(canvas.cs, *label_surface);
            CGContextSetFillColorWithColor(ctx, surfCol);
            CGContextFillPath(ctx);
            CGColorRelease(surfCol);

            CGColorRef txtCol = bo_cg_color(canvas.cs, *label_text);
            bo_draw_text(ctx, activeLabel, font, txtCol, lx + lw * 0.5, ly + lh * 0.5 + fs * 0.05, 1);
            CGColorRelease(txtCol);
            CFRelease(font);
        }

        return bo_canvas_finish_cropped(&canvas, 0.0f, out_meta);
    }
}

// ---------------------------------------------------------------------------
// 8. Progress bar active chapter label pill only (bar itself renders on GPU)
// ---------------------------------------------------------------------------

void *bo_render_progress_label(
    float frame_w,
    float frame_h,
    float ui_base,
    int32_t position_top,
    float bar_height,
    float seg_start,
    int32_t active_seg,
    const uint8_t *active_label_ptr, size_t active_label_len,
    const uint8_t *font_ptr, size_t font_len,
    const BoColor *label_surface,
    const BoColor *label_text,
    float label_radius,
    BoMeta *out_meta
) {
    @autoreleasepool {
        NSString *activeLabel = bo_string_from_bytes(active_label_ptr, active_label_len);
        if (activeLabel.length == 0 || bar_height <= 0.0f || ui_base <= 0.0f) {
            return bo_empty_meta(out_meta, 0.0f);
        }
        CGFloat W = (CGFloat)frame_w;
        CGFloat H = (CGFloat)frame_h;
        CGFloat padX = 8.0 * (CGFloat)ui_base;
        CGFloat padY = 6.0 * (CGFloat)ui_base;
        CGFloat gap = 4.0 * (CGFloat)ui_base;
        CGFloat barH = (CGFloat)bar_height;
        CGFloat trackX = padX;
        CGFloat trackW = fmax(0.0, W - 2.0 * padX);
        if (trackW <= 0.0) {
            return bo_empty_meta(out_meta, 0.0f);
        }
        CGFloat y = position_top != 0 ? padY : H - padY - barH;
        NSString *fontSpec = bo_string_from_bytes(font_ptr, font_len);
        CGFloat fs = fmax(10.0, round(16.0 * (H / 1080.0)));
        CGFloat lpX = fs * 0.65;
        CGFloat lpY = fs * 0.32;
        CTFontRef font = bo_create_font(fontSpec, 600, fs);
        CGFloat lw = bo_measure_text(activeLabel, font) + 2.0 * lpX;
        CGFloat lh = fs * 1.2 + 2.0 * lpY;
        CGFloat activeSx0 = trackX + (CGFloat)seg_start * trackW + (active_seg > 0 ? gap * 0.5 : 0.0);
        CGFloat lx = bo_clamp(activeSx0, trackX, fmax(trackX, trackX + trackW - lw));
        CGFloat labelGap = fmax(4.0, 6.0 * (CGFloat)ui_base);
        CGFloat ly = position_top != 0 ? y + barH + labelGap : y - lh - labelGap;

        int32_t ox = (int32_t)floor(lx - 2.0);
        int32_t oy = (int32_t)floor(ly - 2.0);
        int32_t cw = (int32_t)ceil(lw + 4.0);
        int32_t ch = (int32_t)ceil(lh + 4.0);

        BoCanvas canvas;
        if (!bo_canvas_init(&canvas, ox, oy, cw, ch)) {
            CFRelease(font);
            return bo_empty_meta(out_meta, 0.0f);
        }
        CGContextRef ctx = canvas.ctx;
        CGFloat pillR = label_radius >= 0.0f ? (CGFloat)label_radius : lh * 0.5;
        pillR = fmin(lh * 0.5, pillR);
        bo_add_round_rect_uniform(ctx, lx, ly, lw, lh, pillR);
        CGColorRef surfCol = bo_cg_color(canvas.cs, *label_surface);
        CGContextSetFillColorWithColor(ctx, surfCol);
        CGContextFillPath(ctx);
        CGColorRelease(surfCol);

        CGColorRef txtCol = bo_cg_color(canvas.cs, *label_text);
        bo_draw_text(ctx, activeLabel, font, txtCol, lx + lw * 0.5, ly + lh * 0.5 + fs * 0.05, 1);
        CGColorRelease(txtCol);
        CFRelease(font);

        return bo_canvas_finish_cropped(&canvas, 0.0f, out_meta);
    }
}
