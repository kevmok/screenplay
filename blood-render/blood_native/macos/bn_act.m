#import "bn_internal.h"
#include <unistd.h>

BnErr *bn_ax_failed(NSString *what, AXError err) {
    return bn_err(@"ax_error",
                  [NSString stringWithFormat:@"%@ failed (%@, %d): the element may be gone, call inventory again.",
                                             what, bn_ax_err_name(err), (int)err]);
}

BnErr *bn_no_effect(NSString *route, NSString *what) {
    return bn_err(@"no_effect",
                  [NSString stringWithFormat:@"%@ reported success but %@: this app ignores that route here, so the step can't run in the background.",
                                             route, what]);
}

id bn_wait_for(double verifyMs, id (^check)(void)) {
    double end = bn_now_ms() + verifyMs;
    while (YES) {
        @autoreleasepool {
            id hit = check();
            if (hit) {
                return hit;
            }
        }
        if (bn_now_ms() >= end) {
            return nil;
        }
        usleep(8000);
    }
}

NSArray<NSString *> *bn_digest(BnWin *win) {
    NSArray<BnWalked *> *walked = bn_ax_walk(win.winEl, 800, NULL);
    NSMutableArray<NSString *> *d = [NSMutableArray arrayWithCapacity:walked.count + 4];
    for (BnWalked *w in walked) {
        NSString *en = w.info.enabled ? @"" : @"disabled";
        NSString *sel = (w.info.hasSelected && w.info.selected) ? @"selected" : @"";
        [d addObject:[NSString stringWithFormat:@"%@|%@|%@|%@|%@",
                                                w.info.role ?: @"",
                                                [w.info displayName] ?: @"",
                                                bn_ax_val_text(w.info.value) ?: @"",
                                                en,
                                                sel]];
    }
    for (NSDictionary *entry in bn_ax_app_windows(win.appEl)) {
        id wEl = entry[@"el"];
        id wid = entry[@"wid"];
        NSArray *v = bn_ax_attrs(wEl, @[@"AXRole", @"AXSubrole", @"AXTitle"]);
        NSString *widStr = ([wid isKindOfClass:[NSNumber class]])
            ? [NSString stringWithFormat:@"Some(%u)", [(NSNumber *)wid unsignedIntValue]]
            : @"None";
        [d addObject:[NSString stringWithFormat:@"window|%@|%@|%@|%@",
                                                v.count > 0 ? bn_ax_val_text(v[0]) : @"",
                                                v.count > 1 ? bn_ax_val_text(v[1]) : @"",
                                                v.count > 2 ? bn_ax_val_text(v[2]) : @"",
                                                widStr]];
    }
    return d;
}

static NSString *bn_short_entry(NSString *s) {
    NSArray<NSString *> *p = [s componentsSeparatedByString:@"|"];
    NSString *role = p.count > 0 ? p[0] : @"";
    if ([role hasPrefix:@"AX"]) {
        role = [role substringFromIndex:2];
    }
    NSString *name = p.count > 1 ? p[1] : @"";
    NSString *val = p.count > 2 ? p[2] : @"";
    if (val.length > 60) {
        NSRange range = [val rangeOfComposedCharacterSequencesForRange:NSMakeRange(0, 60)];
        val = [val substringWithRange:range];
    }
    if (name.length == 0) {
        return [NSString stringWithFormat:@"%@ \"%@\"", role, val];
    }
    return [NSString stringWithFormat:@"%@ \"%@\" = \"%@\"", role, name, val];
}

NSString *bn_describe(NSArray<NSString *> *before, NSArray<NSString *> *after) {
    if ([before isEqualToArray:after]) {
        return nil;
    }
    NSUInteger n = MIN(before.count, after.count);
    for (NSUInteger i = 0; i < n; i++) {
        if (![before[i] isEqualToString:after[i]]) {
            return [NSString stringWithFormat:@"%@ -> %@", bn_short_entry(before[i]), bn_short_entry(after[i])];
        }
    }
    if (after.count > before.count) {
        return [NSString stringWithFormat:@"%lu new elements, first %@",
                                          (unsigned long)(after.count - before.count),
                                          bn_short_entry(after[before.count])];
    }
    return [NSString stringWithFormat:@"%lu elements gone, first %@",
                                      (unsigned long)(before.count - after.count),
                                      bn_short_entry(before[after.count])];
}

NSDictionary *bn_receipt(NSString *route, double ms, BOOL verified, NSString *effect) {
    double rounded = round(ms * 10.0) / 10.0;
    return @{
        @"route": route ?: @"",
        @"ms": @(rounded),
        @"verified": verified ? @YES : @NO,
        @"effect": effect ?: @"",
    };
}

static NSString *bn_splice_utf16(NSString *s, CFRange range, NSString *text) {
    NSUInteger len = s.length;
    NSUInteger a = (range.location < 0) ? 0 : (NSUInteger)range.location;
    if (a > len) a = len;
    NSUInteger span = (range.length < 0) ? 0 : (NSUInteger)range.length;
    NSUInteger b = (span > len - a) ? len : (a + span);
    NSMutableString *out = [NSMutableString stringWithCapacity:len - (b - a) + text.length];
    [out appendString:[s substringToIndex:a]];
    [out appendString:text ?: @""];
    [out appendString:[s substringFromIndex:b]];
    return out;
}

static void bn_post_text(int32_t pid, NSString *text) {
    CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (!src) return;
    NSUInteger i = 0;
    while (i < text.length) {
        unichar buf[2];
        UniCharCount n = 1;
        buf[0] = [text characterAtIndex:i];
        if (CFStringIsSurrogateHighCharacter(buf[0]) && i + 1 < text.length) {
            unichar low = [text characterAtIndex:i + 1];
            if (CFStringIsSurrogateLowCharacter(low)) {
                buf[1] = low;
                n = 2;
            }
        }
        for (int down = 1; down >= 0; down--) {
            CGEventRef ev = CGEventCreateKeyboardEvent(src, 0, down ? true : false);
            if (ev) {
                CGEventKeyboardSetUnicodeString(ev, n, buf);
                CGEventPostToPid((pid_t)pid, ev);
                CFRelease(ev);
            }
        }
        i += (NSUInteger)n;
    }
    CFRelease(src);
}

static BOOL bn_press(BnWin *win, id el, double verifyMs, NSString **outRoute, NSString **outEffect, BnErr **outErr) {
    if (![bn_ax_actions(el) containsObject:@"AXPress"]) {
        if (outErr) *outErr = bn_no_safe_route(@"This element has no AXPress action, so pressing it needs a real click");
        return NO;
    }
    NSArray<NSString *> *before = bn_digest(win);
    AXError err = bn_ax_perform(el, @"AXPress");
    if (err != kAXErrorSuccess) {
        if (outErr) *outErr = bn_ax_failed(@"AXPress", err);
        return NO;
    }
    NSString *effect = bn_wait_for(verifyMs, ^id {
        return bn_describe(before, bn_digest(win));
    });
    if (!effect) {
        if (outErr) *outErr = bn_no_effect(@"AXPress", @"nothing in the window changed");
        return NO;
    }
    *outRoute = @"AXPress";
    *outEffect = effect;
    return YES;
}

static BOOL bn_type_text(BnWin *win, id el, NSString *text, NSString *routeOpt, double verifyMs, NSString **outRoute, NSString **outEffect, BnErr **outErr) {
    id beforeVal = bn_ax_attr_or_nil(el, @"AXValue");
    if (![beforeVal isKindOfClass:[NSString class]]) {
        if (outErr) *outErr = bn_no_safe_route(@"This element has no text value to type into");
        return NO;
    }
    NSString *before = (NSString *)beforeVal;
    CFRange range = {(CFIndex)before.length, 0};
    CFRange curRange = {0, 0};
    if (bn_cf_as_range(bn_ax_attr_or_nil(el, @"AXSelectedTextRange"), &curRange)) {
        range = curRange;
    }
    NSString *expected = bn_splice_utf16(before, range, text);
    NSString *route = routeOpt;
    if (!route) {
        if (bn_ax_settable(el, @"AXSelectedText")) {
            route = @"AXSelectedText";
        } else if (bn_ax_settable(el, @"AXValue")) {
            route = @"AXValue";
        } else {
            if (outErr) *outErr = bn_no_safe_route(@"This field takes neither AXSelectedText nor AXValue, so typing into it needs real keys");
            return NO;
        }
    }
    if ([route isEqualToString:@"AXSelectedText"]) {
        AXError err = bn_ax_set(el, @"AXSelectedText", text);
        if (err != kAXErrorSuccess) {
            if (outErr) *outErr = bn_ax_failed(@"Setting AXSelectedText", err);
            return NO;
        }
    } else if ([route isEqualToString:@"AXValue"]) {
        AXError err = bn_ax_set(el, @"AXValue", expected);
        if (err != kAXErrorSuccess) {
            if (outErr) *outErr = bn_ax_failed(@"Setting AXValue", err);
            return NO;
        }
        CFRange caret = {range.location + (CFIndex)text.length, 0};
        id caretVal = bn_ax_value_range(caret);
        if (caretVal) {
            (void)bn_ax_set(el, @"AXSelectedTextRange", caretVal);
        }
    } else if ([route isEqualToString:@"CGEventPostToPid"]) {
        bn_post_text(win.pid, text);
    } else {
        if (outErr) {
            *outErr = bn_err(@"bad_params",
                             [NSString stringWithFormat:@"type has no route \"%@\": use AXSelectedText, AXValue or CGEventPostToPid.", route]);
        }
        return NO;
    }
    NSString *got = bn_wait_for(verifyMs, ^id {
        NSString *now = bn_ax_val_text(bn_ax_attr_or_nil(el, @"AXValue"));
        return [now isEqualToString:expected] ? now : nil;
    });
    if (got) {
        *outRoute = route;
        *outEffect = [NSString stringWithFormat:@"text is now %lu characters, with \"%@\" inserted at %ld",
                                                (unsigned long)expected.length, text, (long)range.location];
        return YES;
    }
    NSString *now = bn_ax_val_text(bn_ax_attr_or_nil(el, @"AXValue"));
    if (![now isEqualToString:before] && (text.length == 0 || [now containsString:text])) {
        *outRoute = route;
        *outEffect = [NSString stringWithFormat:@"\"%@\" inserted, text now %lu characters",
                                                text, (unsigned long)now.length];
        return YES;
    }
    if (outErr) *outErr = bn_no_effect(route, @"the field's text did not change");
    return NO;
}

static BOOL bn_select_all(id el, double verifyMs, NSString **outRoute, NSString **outEffect, BnErr **outErr) {
    if (!bn_ax_settable(el, @"AXSelectedTextRange")) {
        if (outErr) *outErr = bn_no_safe_route(@"This element's selection can't be set through accessibility, so select-all needs a real shortcut");
        return NO;
    }
    id countVal = bn_ax_attr_or_nil(el, @"AXNumberOfCharacters");
    CFIndex len = 0;
    if (bn_cf_is_number(countVal)) {
        len = (CFIndex)[(NSNumber *)countVal doubleValue];
    } else {
        len = (CFIndex)bn_ax_val_text(bn_ax_attr_or_nil(el, @"AXValue")).length;
    }
    CFRange want = {0, len};
    id wantVal = bn_ax_value_range(want);
    AXError err = bn_ax_set(el, @"AXSelectedTextRange", wantVal);
    if (err != kAXErrorSuccess) {
        if (outErr) *outErr = bn_ax_failed(@"Setting AXSelectedTextRange", err);
        return NO;
    }
    id ok = bn_wait_for(verifyMs, ^id {
        CFRange r = {0, 0};
        if (bn_cf_as_range(bn_ax_attr_or_nil(el, @"AXSelectedTextRange"), &r) &&
            r.location == want.location && r.length == want.length) {
            return @YES;
        }
        return nil;
    });
    if (!ok) {
        if (outErr) *outErr = bn_no_effect(@"AXSelectedTextRange", @"the selection did not change");
        return NO;
    }
    *outRoute = @"AXSelectedTextRange";
    *outEffect = [NSString stringWithFormat:@"selected range is {0,%ld}", (long)len];
    return YES;
}

static BOOL bn_same_value(id axVal, id want) {
    if (bn_cf_is_bool(want)) {
        BOOL w = CFBooleanGetValue((__bridge CFBooleanRef)want);
        if (bn_cf_is_bool(axVal)) {
            return CFBooleanGetValue((__bridge CFBooleanRef)axVal) == w;
        }
        if (bn_cf_is_number(axVal)) {
            return ([(NSNumber *)axVal doubleValue] != 0.0) == w;
        }
        return NO;
    }
    if ([want isKindOfClass:[NSString class]]) {
        return [axVal isKindOfClass:[NSString class]] && [(NSString *)axVal isEqualToString:(NSString *)want];
    }
    if (bn_cf_is_number(want)) {
        if (!bn_cf_is_number(axVal)) return NO;
        double a = [(NSNumber *)axVal doubleValue];
        double b = [(NSNumber *)want doubleValue];
        return fabs(a - b) < 1e-6;
    }
    return NO;
}

static NSString *bn_json_value_desc(id v) {
    if ([v isKindOfClass:[NSString class]]) {
        return [NSString stringWithFormat:@"\"%@\"", v];
    }
    if (bn_cf_is_bool(v)) {
        return CFBooleanGetValue((__bridge CFBooleanRef)v) ? @"true" : @"false";
    }
    return [v description] ?: @"null";
}

static BOOL bn_set_value(id el, id rawVal, double verifyMs, NSString **outRoute, NSString **outEffect, BnErr **outErr) {
    if (!bn_ax_settable(el, @"AXValue")) {
        if (outErr) *outErr = bn_no_safe_route(@"This element's value can't be set through accessibility");
        return NO;
    }
    id before = bn_ax_attr_or_nil(el, @"AXValue");
    id want = rawVal;
    if (bn_cf_is_number(before) && bn_cf_is_bool(want)) {
        BOOL b = CFBooleanGetValue((__bridge CFBooleanRef)want);
        want = b ? @(1) : @(0);
    }
    if (!want || (![want isKindOfClass:[NSString class]] && !bn_cf_is_bool(want) && !bn_cf_is_number(want))) {
        if (outErr) *outErr = bn_err(@"bad_params", @"setValue takes a string, number or boolean");
        return NO;
    }
    AXError err = bn_ax_set(el, @"AXValue", want);
    if (err != kAXErrorSuccess) {
        if (outErr) *outErr = bn_ax_failed(@"Setting AXValue", err);
        return NO;
    }
    id ok = bn_wait_for(verifyMs, ^id {
        return bn_same_value(bn_ax_attr_or_nil(el, @"AXValue"), want) ? @YES : nil;
    });
    if (!ok) {
        if (outErr) *outErr = bn_no_effect(@"AXValue", @"the value read back is not the one set");
        return NO;
    }
    *outRoute = @"AXValue";
    *outEffect = [NSString stringWithFormat:@"value \"%@\" -> %@", bn_ax_val_text(before), bn_json_value_desc(want)];
    return YES;
}

static BOOL bn_step(id el, NSString *action, double dir, double verifyMs, NSString **outRoute, NSString **outEffect, BnErr **outErr) {
    if (![bn_ax_actions(el) containsObject:action]) {
        if (outErr) *outErr = bn_no_safe_route([NSString stringWithFormat:@"This element has no %@ action", action]);
        return NO;
    }
    id beforeVal = bn_ax_attr_or_nil(el, @"AXValue");
    BOOL hasBefore = bn_cf_is_number(beforeVal);
    double before = hasBefore ? [(NSNumber *)beforeVal doubleValue] : 0.0;
    AXError err = bn_ax_perform(el, action);
    if (err != kAXErrorSuccess) {
        if (outErr) *outErr = bn_ax_failed(action, err);
        return NO;
    }
    NSString *effect = bn_wait_for(verifyMs, ^id {
        if (!hasBefore) return nil;
        id nowVal = bn_ax_attr_or_nil(el, @"AXValue");
        if (!bn_cf_is_number(nowVal)) return nil;
        double now = [(NSNumber *)nowVal doubleValue];
        if ((now - before) * dir > 0.0) {
            return [NSString stringWithFormat:@"value %@ -> %@", bn_ax_val_text(@(before)), bn_ax_val_text(@(now))];
        }
        return nil;
    });
    if (!effect) {
        if (outErr) *outErr = bn_no_effect(action, @"the value did not move");
        return NO;
    }
    *outRoute = action;
    *outEffect = effect;
    return YES;
}

static BOOL bn_set_range(id el, double value, double verifyMs, NSString **outRoute, NSString **outEffect, BnErr **outErr) {
    if (!bn_ax_settable(el, @"AXValue")) {
        if (outErr) *outErr = bn_no_safe_route(@"This slider's value can't be set through accessibility, so it needs a real drag");
        return NO;
    }
    NSArray *v = bn_ax_attrs(el, @[@"AXValue", @"AXMinValue", @"AXMaxValue"]);
    double before = (v.count > 0 && bn_cf_is_number(v[0])) ? [(NSNumber *)v[0] doubleValue] : NAN;
    double lo = (v.count > 1 && bn_cf_is_number(v[1])) ? [(NSNumber *)v[1] doubleValue] : -DBL_MAX;
    double hi = (v.count > 2 && bn_cf_is_number(v[2])) ? [(NSNumber *)v[2] doubleValue] : DBL_MAX;
    double want = value;
    if (want < lo) want = lo;
    if (want > hi) want = hi;
    AXError err = bn_ax_set(el, @"AXValue", @(want));
    if (err != kAXErrorSuccess) {
        if (outErr) *outErr = bn_ax_failed(@"Setting AXValue", err);
        return NO;
    }
    double tol = (hi > lo && hi < DBL_MAX) ? (hi - lo) * 0.01 : 0.5;
    NSNumber *got = bn_wait_for(verifyMs, ^id {
        id nowVal = bn_ax_attr_or_nil(el, @"AXValue");
        if (!bn_cf_is_number(nowVal)) return nil;
        double now = [(NSNumber *)nowVal doubleValue];
        return (fabs(now - want) <= tol) ? @(now) : nil;
    });
    if (!got) {
        if (outErr) *outErr = bn_no_effect(@"AXValue", @"the slider did not move to the value");
        return NO;
    }
    *outRoute = @"AXValue";
    *outEffect = [NSString stringWithFormat:@"value %@ -> %@", bn_ax_val_text(@(before)), bn_ax_val_text(got)];
    return YES;
}

static id bn_scroll_area_of(id el) {
    id cur = el;
    for (int i = 0; i < 16 && cur; i++) {
        id role = bn_ax_attr_or_nil(cur, @"AXRole");
        if ([role isKindOfClass:[NSString class]] && [(NSString *)role isEqualToString:@"AXScrollArea"]) {
            return cur;
        }
        cur = bn_ax_parent(cur);
    }
    return nil;
}

static BOOL bn_scroll(BnWin *win, id el, double dx, double dy, BOOL toVisible, double verifyMs, NSString **outRoute, NSString **outEffect, BnErr **outErr) {
    id area = bn_scroll_area_of(el);
    if (!area) {
        for (BnWalked *w in bn_ax_walk(el, 200, NULL)) {
            if ([w.info.role isEqualToString:@"AXScrollArea"]) {
                area = w.el;
                break;
            }
        }
    }
    if (!area) {
        if (outErr) *outErr = bn_no_safe_route(@"No scroll area holds this element, so scrolling it needs a real wheel");
        return NO;
    }
    CGRect areaRect = CGRectZero;
    if (!bn_ax_rect_of(area, &areaRect)) {
        if (outErr) *outErr = bn_ax_failed(@"Reading the scroll area's frame", kAXErrorNoValue);
        return NO;
    }
    if (toVisible) {
        if (![bn_ax_actions(el) containsObject:@"AXScrollToVisible"]) {
            if (outErr) *outErr = bn_no_safe_route(@"This element has no AXScrollToVisible action");
            return NO;
        }
        CGRect before = CGRectZero;
        BOOL hadBefore = bn_ax_rect_of(el, &before);
        AXError err = bn_ax_perform(el, @"AXScrollToVisible");
        if (err != kAXErrorSuccess) {
            if (outErr) *outErr = bn_ax_failed(@"AXScrollToVisible", err);
            return NO;
        }
        NSValue *hit = bn_wait_for(verifyMs, ^id {
            CGRect r = CGRectZero;
            if (!bn_ax_rect_of(el, &r)) return nil;
            BOOL inside = r.origin.y >= areaRect.origin.y - 1.0 &&
                          r.origin.y + r.size.height <= areaRect.origin.y + areaRect.size.height + 1.0;
            BOOL changed = !hadBefore || !CGRectEqualToRect(r, before);
            return (inside && changed) ? [NSValue valueWithRect:NSRectFromCGRect(r)] : nil;
        });
        if (!hit) {
            CGRect r = CGRectZero;
            if (hadBefore && bn_ax_rect_of(el, &r) && CGRectEqualToRect(before, r) && CGRectIntersectsRect(r, areaRect)) {
                hit = [NSValue valueWithRect:NSRectFromCGRect(r)];
            }
        }
        if (!hit) {
            if (outErr) *outErr = bn_no_effect(@"AXScrollToVisible", @"the element did not come into view");
            return NO;
        }
        CGRect finalRect = NSRectToCGRect([hit rectValue]);
        *outRoute = @"AXScrollToVisible";
        *outEffect = [NSString stringWithFormat:@"element now at y %.0f in the window", [win stageRect:finalRect].origin.y];
        return YES;
    }

    BOOL hasContent = NO;
    CGRect contentRect = CGRectZero;
    id contents = bn_ax_attr_or_nil(area, @"AXContents");
    if ([contents isKindOfClass:[NSArray class]]) {
        for (id c in (NSArray *)contents) {
            if (!bn_cf_is_ax_element(c)) continue;
            CGRect r = CGRectZero;
            if (bn_ax_rect_of(c, &r)) {
                contentRect = hasContent ? CGRectUnion(contentRect, r) : r;
                hasContent = YES;
            }
        }
    }

    NSMutableArray<NSString *> *moved = [NSMutableArray array];
    double deltas[2] = {dy, dx};
    NSString *barAttrs[2] = {@"AXVerticalScrollBar", @"AXHorizontalScrollBar"};
    BOOL alongFlags[2] = {YES, NO};
    for (int i = 0; i < 2; i++) {
        double delta = deltas[i];
        if (delta == 0.0) continue;
        NSString *barAttr = barAttrs[i];
        BOOL along = alongFlags[i];
        id bar = bn_ax_attr_or_nil(area, barAttr);
        if (!bn_cf_is_ax_element(bar)) {
            if (outErr) *outErr = bn_no_effect(@"AXScrollBar.AXValue", [NSString stringWithFormat:@"the scroll area has no %@", barAttr]);
            return NO;
        }
        if (!bn_ax_settable(bar, @"AXValue")) {
            if (outErr) *outErr = bn_no_safe_route(@"This scroll bar's position can't be set through accessibility");
            return NO;
        }
        if (!hasContent) {
            if (outErr) *outErr = bn_no_effect(@"AXScrollBar.AXValue", @"the scroll area's contents have no size");
            return NO;
        }
        double span = along ? (contentRect.size.height - areaRect.size.height)
                            : (contentRect.size.width - areaRect.size.width);
        if (span <= 0.5) {
            if (outErr) *outErr = bn_no_effect(@"AXScrollBar.AXValue", @"there is nothing to scroll: the contents fit");
            return NO;
        }
        id beforeVal = bn_ax_attr_or_nil(bar, @"AXValue");
        double before = bn_cf_is_number(beforeVal) ? [(NSNumber *)beforeVal doubleValue] : 0.0;
        double want = before + delta / span;
        if (want < 0.0) want = 0.0;
        if (want > 1.0) want = 1.0;
        if (fabs(want - before) < 1e-6) {
            if (outErr) *outErr = bn_no_effect(@"AXScrollBar.AXValue", @"it is already scrolled to the end");
            return NO;
        }
        AXError err = bn_ax_set(bar, @"AXValue", @(want));
        if (err != kAXErrorSuccess) {
            if (outErr) *outErr = bn_ax_failed(@"Setting the scroll bar's AXValue", err);
            return NO;
        }
        NSNumber *nowNum = bn_wait_for(verifyMs, ^id {
            id nv = bn_ax_attr_or_nil(bar, @"AXValue");
            if (!bn_cf_is_number(nv)) return nil;
            double now = [(NSNumber *)nv doubleValue];
            return (fabs(now - want) < 0.01) ? @(now) : nil;
        });
        if (!nowNum) {
            if (outErr) *outErr = bn_no_effect(@"AXScrollBar.AXValue", @"the scroll position did not change");
            return NO;
        }
        double now = nowNum.doubleValue;
        [moved addObject:[NSString stringWithFormat:@"%@ %.0f pt (%.3f -> %.3f)",
                                                    along ? @"down" : @"right",
                                                    (now - before) * span,
                                                    before,
                                                    now]];
    }
    *outRoute = @"AXScrollBar.AXValue";
    *outEffect = [NSString stringWithFormat:@"scrolled %@", [moved componentsJoinedByString:@", "]];
    return YES;
}

NSDictionary *bn_act_dispatch(BnHost *host, NSDictionary *req, BnErr **outErr) {
    double t0 = bn_now_ms();
    NSString *windowId = bn_json_str(req, @"windowId");
    BnWin *win = [host findWindow:windowId error:outErr];
    if (!win) return nil;

    NSNumber *verifyNum = bn_json_num(req, @"verifyMs");
    double verifyMs = verifyNum ? verifyNum.doubleValue : 1000.0;
    NSString *routeOpt = bn_json_str(req, @"route");
    BOOL allowCua = bn_json_bool(req, @"allowCua", NO);
    NSString *verb = bn_json_str(req, @"verb");
    NSDictionary *args = bn_json_dict(req, @"args") ?: @{};

    NSString *usedRoute = nil;
    NSString *effect = nil;
    BOOL ok = NO;

    if ([verb isEqualToString:@"menu"]) {
        NSArray<NSString *> *path = bn_json_arr(args, @"path");
        ok = bn_menu_run(host, win, path, routeOpt, allowCua, verifyMs, &usedRoute, &effect, outErr);
    } else {
        NSDictionary *target = bn_json_dict(req, @"target");
        id el = [host resolveTarget:target inWindow:win error:outErr];
        if (!el) return nil;
        if ([verb isEqualToString:@"press"]) {
            ok = bn_press(win, el, verifyMs, &usedRoute, &effect, outErr);
        } else if ([verb isEqualToString:@"type"]) {
            NSString *text = bn_json_str(args, @"text") ?: @"";
            ok = bn_type_text(win, el, text, routeOpt, verifyMs, &usedRoute, &effect, outErr);
        } else if ([verb isEqualToString:@"selectAll"]) {
            ok = bn_select_all(el, verifyMs, &usedRoute, &effect, outErr);
        } else if ([verb isEqualToString:@"setValue"]) {
            id val = args[@"value"];
            ok = bn_set_value(el, val, verifyMs, &usedRoute, &effect, outErr);
        } else if ([verb isEqualToString:@"increment"]) {
            ok = bn_step(el, @"AXIncrement", 1.0, verifyMs, &usedRoute, &effect, outErr);
        } else if ([verb isEqualToString:@"decrement"]) {
            ok = bn_step(el, @"AXDecrement", -1.0, verifyMs, &usedRoute, &effect, outErr);
        } else if ([verb isEqualToString:@"setRange"]) {
            NSNumber *n = bn_json_num(args, @"value");
            if (!n) {
                if (outErr) *outErr = bn_err(@"bad_params", @"setRange needs args.value, a number");
                return nil;
            }
            ok = bn_set_range(el, n.doubleValue, verifyMs, &usedRoute, &effect, outErr);
        } else if ([verb isEqualToString:@"scroll"]) {
            double dx = bn_json_num(args, @"dx").doubleValue;
            double dy = bn_json_num(args, @"dy").doubleValue;
            BOOL toVisible = bn_json_bool(args, @"toVisible", NO);
            ok = bn_scroll(win, el, dx, dy, toVisible, verifyMs, &usedRoute, &effect, outErr);
        } else {
            if (outErr) {
                *outErr = bn_err(@"unknown_verb", [NSString stringWithFormat:@"No verb \"%@\".", verb ?: @""]);
            }
            return nil;
        }
    }
    if (!ok) return nil;
    return bn_receipt(usedRoute, bn_now_ms() - t0, YES, effect);
}
