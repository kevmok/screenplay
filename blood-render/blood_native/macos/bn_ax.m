#import "bn_internal.h"

BOOL bn_cf_is_bool(id val) {
    return val && CFGetTypeID((__bridge CFTypeRef)val) == CFBooleanGetTypeID();
}

BOOL bn_cf_is_number(id val) {
    return val && CFGetTypeID((__bridge CFTypeRef)val) == CFNumberGetTypeID();
}

BOOL bn_cf_is_ax_element(id val) {
    return val && CFGetTypeID((__bridge CFTypeRef)val) == AXUIElementGetTypeID();
}

BOOL bn_cf_is_ax_error(id val, AXError *outErr) {
    if (!val || CFGetTypeID((__bridge CFTypeRef)val) != AXValueGetTypeID()) {
        return NO;
    }
    AXValueRef ref = (__bridge AXValueRef)val;
    if (AXValueGetType(ref) != kAXValueAXErrorType) {
        return NO;
    }
    AXError err = kAXErrorSuccess;
    AXValueGetValue(ref, kAXValueAXErrorType, &err);
    if (outErr) {
        *outErr = err;
    }
    return YES;
}

BOOL bn_cf_as_point(id val, CGPoint *outPt) {
    if (!val || CFGetTypeID((__bridge CFTypeRef)val) != AXValueGetTypeID()) {
        return NO;
    }
    AXValueRef ref = (__bridge AXValueRef)val;
    if (AXValueGetType(ref) != kAXValueCGPointType) {
        return NO;
    }
    return AXValueGetValue(ref, kAXValueCGPointType, outPt);
}

BOOL bn_cf_as_size(id val, CGSize *outSize) {
    if (!val || CFGetTypeID((__bridge CFTypeRef)val) != AXValueGetTypeID()) {
        return NO;
    }
    AXValueRef ref = (__bridge AXValueRef)val;
    if (AXValueGetType(ref) != kAXValueCGSizeType) {
        return NO;
    }
    return AXValueGetValue(ref, kAXValueCGSizeType, outSize);
}

BOOL bn_cf_as_range(id val, CFRange *outRange) {
    if (!val || CFGetTypeID((__bridge CFTypeRef)val) != AXValueGetTypeID()) {
        return NO;
    }
    AXValueRef ref = (__bridge AXValueRef)val;
    if (AXValueGetType(ref) != kAXValueCFRangeType) {
        return NO;
    }
    return AXValueGetValue(ref, kAXValueCFRangeType, outRange);
}

static BOOL bn_val_to_bool(id val, BOOL *out) {
    if (bn_cf_is_bool(val)) {
        *out = CFBooleanGetValue((__bridge CFBooleanRef)val);
        return YES;
    }
    if (bn_cf_is_number(val)) {
        *out = ([(NSNumber *)val doubleValue] != 0.0);
        return YES;
    }
    return NO;
}

NSString *bn_ax_val_text(id val) {
    if (!val) {
        return @"";
    }
    CFTypeID tid = CFGetTypeID((__bridge CFTypeRef)val);
    if (tid == CFStringGetTypeID()) {
        return (NSString *)val;
    }
    if (tid == CFBooleanGetTypeID()) {
        return CFBooleanGetValue((__bridge CFBooleanRef)val) ? @"true" : @"false";
    }
    if (tid == CFNumberGetTypeID()) {
        double d = [(NSNumber *)val doubleValue];
        if (trunc(d) == d) {
            return [NSString stringWithFormat:@"%.0f", d];
        }
        return [NSString stringWithFormat:@"%.4f", d];
    }
    if (tid == AXValueGetTypeID()) {
        AXValueRef ref = (__bridge AXValueRef)val;
        AXValueType vt = AXValueGetType(ref);
        if (vt == kAXValueCFRangeType) {
            CFRange r = {0, 0};
            AXValueGetValue(ref, kAXValueCFRangeType, &r);
            return [NSString stringWithFormat:@"{%ld,%ld}", (long)r.location, (long)r.length];
        }
        if (vt == kAXValueCGPointType) {
            CGPoint p = CGPointZero;
            AXValueGetValue(ref, kAXValueCGPointType, &p);
            return [NSString stringWithFormat:@"(%.0f,%.0f)", p.x, p.y];
        }
        if (vt == kAXValueCGSizeType) {
            CGSize s = CGSizeZero;
            AXValueGetValue(ref, kAXValueCGSizeType, &s);
            return [NSString stringWithFormat:@"%.0fx%.0f", s.width, s.height];
        }
    }
    return @"";
}

id bn_ax_value_range(CFRange range) {
    AXValueRef v = AXValueCreate(kAXValueCFRangeType, &range);
    return v ? CFBridgingRelease(v) : nil;
}

id bn_ax_value_point(CGPoint pt) {
    AXValueRef v = AXValueCreate(kAXValueCGPointType, &pt);
    return v ? CFBridgingRelease(v) : nil;
}

id bn_ax_app_element(int32_t pid) {
    AXUIElementRef el = AXUIElementCreateApplication(pid);
    if (!el) {
        return nil;
    }
    AXUIElementSetMessagingTimeout(el, 1.5f);
    return CFBridgingRelease(el);
}

id bn_ax_attr(id el, NSString *name, AXError *outErr) {
    if (!el) {
        if (outErr) *outErr = kAXErrorInvalidUIElement;
        return nil;
    }
    CFTypeRef v = NULL;
    AXError err = AXUIElementCopyAttributeValue((__bridge AXUIElementRef)el, (__bridge CFStringRef)name, &v);
    if (err != kAXErrorSuccess) {
        if (outErr) *outErr = err;
        return nil;
    }
    if (!v) {
        if (outErr) *outErr = kAXErrorNoValue;
        return nil;
    }
    if (outErr) *outErr = kAXErrorSuccess;
    return CFBridgingRelease(v);
}

id bn_ax_attr_or_nil(id el, NSString *name) {
    return bn_ax_attr(el, name, NULL);
}

NSArray *bn_ax_attrs(id el, NSArray<NSString *> *names) {
    if (!el || names.count == 0) {
        return @[];
    }
    CFArrayRef out = NULL;
    AXError err = AXUIElementCopyMultipleAttributeValues((__bridge AXUIElementRef)el,
                                                          (__bridge CFArrayRef)names,
                                                          0,
                                                          &out);
    if (err != kAXErrorSuccess || !out) {
        NSMutableArray *errs = [NSMutableArray arrayWithCapacity:names.count];
        AXValueRef ev = AXValueCreate(kAXValueAXErrorType, &err);
        id eObj = ev ? CFBridgingRelease(ev) : [NSNull null];
        for (NSUInteger i = 0; i < names.count; i++) {
            [errs addObject:eObj];
        }
        return errs;
    }
    return CFBridgingRelease(out);
}

AXError bn_ax_set(id el, NSString *name, id value) {
    if (!el || !value) {
        return kAXErrorIllegalArgument;
    }
    return AXUIElementSetAttributeValue((__bridge AXUIElementRef)el,
                                        (__bridge CFStringRef)name,
                                        (__bridge CFTypeRef)value);
}

BOOL bn_ax_settable(id el, NSString *name) {
    if (!el) {
        return NO;
    }
    Boolean s = false;
    AXError err = AXUIElementIsAttributeSettable((__bridge AXUIElementRef)el, (__bridge CFStringRef)name, &s);
    return err == kAXErrorSuccess && s != false;
}

AXError bn_ax_perform(id el, NSString *action) {
    if (!el) {
        return kAXErrorInvalidUIElement;
    }
    return AXUIElementPerformAction((__bridge AXUIElementRef)el, (__bridge CFStringRef)action);
}

NSArray<NSString *> *bn_ax_actions(id el) {
    if (!el) {
        return @[];
    }
    CFArrayRef out = NULL;
    AXError err = AXUIElementCopyActionNames((__bridge AXUIElementRef)el, &out);
    if (err != kAXErrorSuccess || !out) {
        return @[];
    }
    NSArray *arr = CFBridgingRelease(out);
    NSMutableArray<NSString *> *res = [NSMutableArray arrayWithCapacity:arr.count];
    for (id item in arr) {
        if ([item isKindOfClass:[NSString class]]) {
            [res addObject:(NSString *)item];
        }
    }
    return res;
}

uint32_t bn_ax_window_number(id el) {
    if (!el) {
        return 0;
    }
    uint32_t wid = 0;
    AXError err = _AXUIElementGetWindow((__bridge AXUIElementRef)el, &wid);
    return (err == kAXErrorSuccess && wid != 0) ? wid : 0;
}

@implementation BnAxInfo
- (NSString *)displayName {
    NSCharacterSet *ws = [NSCharacterSet whitespaceAndNewlineCharacterSet];
    NSString *t = [self.title stringByTrimmingCharactersInSet:ws];
    if (t.length > 0) return t;
    NSString *d = [self.desc stringByTrimmingCharactersInSet:ws];
    if (d.length > 0) return d;
    if (self.titleUI) {
        NSString *tv = [bn_ax_val_text(bn_ax_attr_or_nil(self.titleUI, @"AXValue")) stringByTrimmingCharactersInSet:ws];
        if (tv.length > 0) return tv;
        NSString *tt = [bn_ax_val_text(bn_ax_attr_or_nil(self.titleUI, @"AXTitle")) stringByTrimmingCharactersInSet:ws];
        if (tt.length > 0) return tt;
    }
    NSString *p = [self.placeholder stringByTrimmingCharactersInSet:ws];
    if (p.length > 0) return p;
    if ([self.role isEqualToString:@"AXStaticText"]) {
        return [bn_ax_val_text(self.value) stringByTrimmingCharactersInSet:ws];
    }
    return @"";
}
- (NSString *)ariaRole {
    return bn_ax_norm_role(self.role, self.subrole);
}
@end

@implementation BnWalked
@end

static NSString *bn_str_or_empty(id val) {
    return [val isKindOfClass:[NSString class]] ? (NSString *)val : @"";
}

BnAxInfo *bn_ax_info(id el) {
    static NSArray<NSString *> *kAttrs = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        kAttrs = @[
            @"AXRole", @"AXSubrole", @"AXTitle", @"AXDescription", @"AXValue",
            @"AXIdentifier", @"AXPosition", @"AXSize", @"AXEnabled", @"AXFocused",
            @"AXChildren", @"AXPlaceholderValue", @"AXTitleUIElement", @"AXSelected"
        ];
    });
    NSArray *v = bn_ax_attrs(el, kAttrs);
    BnAxInfo *info = [[BnAxInfo alloc] init];
    info.role = v.count > 0 ? bn_str_or_empty(v[0]) : @"";
    info.subrole = v.count > 1 ? bn_str_or_empty(v[1]) : @"";
    info.title = v.count > 2 ? bn_str_or_empty(v[2]) : @"";
    info.desc = v.count > 3 ? bn_str_or_empty(v[3]) : @"";
    info.value = v.count > 4 ? v[4] : nil;
    info.identifier = v.count > 5 ? bn_str_or_empty(v[5]) : @"";
    CGPoint pt = CGPointZero;
    CGSize sz = CGSizeZero;
    if (v.count > 7 && bn_cf_as_point(v[6], &pt) && bn_cf_as_size(v[7], &sz)) {
        info.hasRect = YES;
        info.rect = CGRectMake(pt.x, pt.y, sz.width, sz.height);
    }
    BOOL enabled = YES;
    if (v.count > 8) bn_val_to_bool(v[8], &enabled);
    info.enabled = enabled;
    BOOL focused = NO;
    if (v.count > 9) bn_val_to_bool(v[9], &focused);
    info.focused = focused;
    NSMutableArray *kids = [NSMutableArray array];
    if (v.count > 10 && [v[10] isKindOfClass:[NSArray class]]) {
        for (id c in (NSArray *)v[10]) {
            if (bn_cf_is_ax_element(c)) {
                [kids addObject:c];
            }
        }
    }
    info.children = kids;
    info.placeholder = v.count > 11 ? bn_str_or_empty(v[11]) : @"";
    info.titleUI = (v.count > 12 && bn_cf_is_ax_element(v[12])) ? v[12] : nil;
    BOOL selected = NO;
    if (v.count > 13 && bn_val_to_bool(v[13], &selected)) {
        info.hasSelected = YES;
        info.selected = selected;
    }
    return info;
}

NSString *bn_ax_norm_role(NSString *role, NSString *subrole) {
    if ([role isEqualToString:@"AXButton"]) {
        return @"button";
    }
    if ([role isEqualToString:@"AXMenuButton"] || [role isEqualToString:@"AXDisclosureTriangle"]) {
        return @"button";
    }
    if ([role isEqualToString:@"AXCheckBox"]) {
        return [subrole isEqualToString:@"AXSwitch"] ? @"switch" : @"checkbox";
    }
    if ([role isEqualToString:@"AXRadioButton"]) return @"radio";
    if ([role isEqualToString:@"AXTextField"]) {
        return [subrole isEqualToString:@"AXSearchField"] ? @"searchbox" : @"textbox";
    }
    if ([role isEqualToString:@"AXTextArea"] || [role isEqualToString:@"AXSecureTextField"]) return @"textbox";
    if ([role isEqualToString:@"AXComboBox"] || [role isEqualToString:@"AXPopUpButton"]) return @"combobox";
    if ([role isEqualToString:@"AXStaticText"]) return @"text";
    if ([role isEqualToString:@"AXSlider"]) return @"slider";
    if ([role isEqualToString:@"AXIncrementor"]) return @"spinbutton";
    if ([role isEqualToString:@"AXScrollArea"]) return @"scrollarea";
    if ([role isEqualToString:@"AXScrollBar"]) return @"scrollbar";
    if ([role isEqualToString:@"AXImage"]) return @"img";
    if ([role isEqualToString:@"AXLink"]) return @"link";
    if ([role isEqualToString:@"AXList"]) return @"list";
    if ([role isEqualToString:@"AXTable"]) return @"grid";
    if ([role isEqualToString:@"AXOutline"]) return @"tree";
    if ([role isEqualToString:@"AXRow"]) {
        return [subrole isEqualToString:@"AXOutlineRow"] ? @"treeitem" : @"row";
    }
    if ([role isEqualToString:@"AXCell"]) return @"cell";
    if ([role isEqualToString:@"AXColumn"]) return @"column";
    if ([role isEqualToString:@"AXTabGroup"]) return @"tablist";
    if ([role isEqualToString:@"AXToolbar"]) return @"toolbar";
    if ([role isEqualToString:@"AXMenuBar"]) return @"menubar";
    if ([role isEqualToString:@"AXMenuBarItem"] || [role isEqualToString:@"AXMenuItem"]) return @"menuitem";
    if ([role isEqualToString:@"AXMenu"]) return @"menu";
    if ([role isEqualToString:@"AXSheet"]) return @"dialog";
    if ([role isEqualToString:@"AXWindow"]) {
        if ([subrole isEqualToString:@"AXDialog"] || [subrole isEqualToString:@"AXSystemDialog"]) return @"dialog";
        return @"window";
    }
    if ([role isEqualToString:@"AXProgressIndicator"] || [role isEqualToString:@"AXBusyIndicator"]) return @"progressbar";
    if ([role isEqualToString:@"AXSplitter"]) return @"separator";
    if ([role isEqualToString:@"AXHeading"]) return @"heading";
    if ([role isEqualToString:@"AXWebArea"]) return @"document";
    if ([role isEqualToString:@"AXGroup"] || [role isEqualToString:@"AXSplitGroup"] ||
        [role isEqualToString:@"AXLayoutArea"] || [role isEqualToString:@"AXUnknown"]) return @"group";
    return @"generic";
}

NSArray<BnWalked *> *bn_ax_walk(id root, NSUInteger maxCount, BOOL *outComplete) {
    NSMutableArray<BnWalked *> *out = [NSMutableArray array];
    if (!root) {
        if (outComplete) *outComplete = YES;
        return out;
    }
    NSMutableArray *queue = [NSMutableArray arrayWithObject:@{@"el": root, @"depth": @(0)}];
    NSUInteger head = 0;
    while (head < queue.count) {
        NSDictionary *entry = queue[head++];
        if (out.count >= maxCount) {
            if (outComplete) *outComplete = NO;
            return out;
        }
        id el = entry[@"el"];
        NSUInteger depth = [entry[@"depth"] unsignedIntegerValue];
        BnAxInfo *info = bn_ax_info(el);
        if (depth < 40) {
            for (id c in info.children) {
                [queue addObject:@{@"el": c, @"depth": @(depth + 1)}];
            }
        }
        BnWalked *w = [[BnWalked alloc] init];
        w.el = el;
        w.info = info;
        [out addObject:w];
    }
    if (outComplete) *outComplete = YES;
    return out;
}

NSArray<NSDictionary *> *bn_ax_app_windows(id appEl) {
    id val = bn_ax_attr_or_nil(appEl, @"AXWindows");
    if (![val isKindOfClass:[NSArray class]]) {
        return @[];
    }
    NSMutableArray<NSDictionary *> *out = [NSMutableArray array];
    for (id w in (NSArray *)val) {
        if (!bn_cf_is_ax_element(w)) {
            continue;
        }
        uint32_t wid = bn_ax_window_number(w);
        [out addObject:@{@"el": w, @"wid": wid > 0 ? @(wid) : [NSNull null]}];
    }
    return out;
}

BOOL bn_ax_rect_of(id el, CGRect *outRect) {
    NSArray *v = bn_ax_attrs(el, @[@"AXPosition", @"AXSize"]);
    CGPoint pt = CGPointZero;
    CGSize sz = CGSizeZero;
    if (v.count == 2 && bn_cf_as_point(v[0], &pt) && bn_cf_as_size(v[1], &sz)) {
        if (outRect) {
            *outRect = CGRectMake(pt.x, pt.y, sz.width, sz.height);
        }
        return YES;
    }
    return NO;
}

id bn_ax_parent(id el) {
    id p = bn_ax_attr_or_nil(el, @"AXParent");
    return bn_cf_is_ax_element(p) ? p : nil;
}

NSString *bn_ax_err_name(AXError err) {
    switch (err) {
        case kAXErrorSuccess: return @"success";
        case kAXErrorFailure: return @"failure";
        case kAXErrorIllegalArgument: return @"illegal argument";
        case kAXErrorInvalidUIElement: return @"invalid element";
        case kAXErrorCannotComplete: return @"cannot complete (the app did not answer)";
        case kAXErrorAttributeUnsupported: return @"attribute unsupported";
        case kAXErrorActionUnsupported: return @"action unsupported";
        case kAXErrorAPIDisabled: return @"accessibility not allowed";
        case kAXErrorNoValue: return @"no value";
        default: return @"error";
    }
}

NSArray<NSString *> *bn_ax_verbs_for(BnAxInfo *info, id el) {
    NSArray<NSString *> *acts = bn_ax_actions(el);
    NSMutableArray<NSString *> *v = [NSMutableArray array];
    if ([acts containsObject:@"AXPress"]) {
        [v addObject:@"press"];
    }
    NSString *role = info.role;
    if ([role isEqualToString:@"AXTextField"] || [role isEqualToString:@"AXTextArea"] ||
        [role isEqualToString:@"AXComboBox"] || [role isEqualToString:@"AXSearchField"]) {
        if (bn_ax_settable(el, @"AXSelectedText") || bn_ax_settable(el, @"AXValue")) {
            [v addObject:@"type"];
        }
        if (bn_ax_settable(el, @"AXSelectedTextRange")) {
            [v addObject:@"selectAll"];
        }
        if (bn_ax_settable(el, @"AXValue")) {
            [v addObject:@"setValue"];
        }
    }
    if ([role isEqualToString:@"AXSlider"] || [role isEqualToString:@"AXIncrementor"]) {
        if ([acts containsObject:@"AXIncrement"]) [v addObject:@"increment"];
        if ([acts containsObject:@"AXDecrement"]) [v addObject:@"decrement"];
        if (bn_ax_settable(el, @"AXValue")) [v addObject:@"setRange"];
    } else if (([role isEqualToString:@"AXCheckBox"] || [role isEqualToString:@"AXRadioButton"] ||
                [role isEqualToString:@"AXPopUpButton"]) && bn_ax_settable(el, @"AXValue")) {
        [v addObject:@"setValue"];
    }
    if ([role isEqualToString:@"AXScrollArea"] || [acts containsObject:@"AXScrollToVisible"]) {
        [v addObject:@"scroll"];
    }
    return v;
}

NSDictionary *bn_ax_node_dict(BnWin *win, NSString *ref, BnAxInfo *info, id el, BOOL withVerbs) {
    NSString *nativeRole = info.subrole.length == 0
        ? info.role
        : [NSString stringWithFormat:@"%@/%@", info.role, info.subrole];
    id rectVal = info.hasRect ? bn_rect_dict([win stageRect:info.rect]) : [NSNull null];
    NSMutableDictionary *n = [NSMutableDictionary dictionaryWithDictionary:@{
        @"ref": ref,
        @"role": [info ariaRole],
        @"nativeRole": nativeRole,
        @"name": [info displayName],
        @"rect": rectVal,
        @"enabled": info.enabled ? @YES : @NO,
        @"focused": info.focused ? @YES : @NO,
        @"actions": withVerbs ? bn_ax_verbs_for(info, el) : @[],
    }];
    if (info.identifier.length > 0) {
        n[@"id"] = info.identifier;
    }
    if ([info.role isEqualToString:@"AXTextField"] || [info.role isEqualToString:@"AXTextArea"] ||
        [info.role isEqualToString:@"AXComboBox"]) {
        CFRange r = {0, 0};
        if (bn_cf_as_range(bn_ax_attr_or_nil(el, @"AXSelectedTextRange"), &r)) {
            n[@"selection"] = @{@"start": @(r.location), @"length": @(r.length)};
        }
    }
    if (info.value) {
        CFTypeID tid = CFGetTypeID((__bridge CFTypeRef)info.value);
        if (tid == CFStringGetTypeID()) {
            n[@"value"] = (NSString *)info.value;
        } else if (tid == CFNumberGetTypeID()) {
            n[@"value"] = (NSNumber *)info.value;
        } else if (tid == CFBooleanGetTypeID()) {
            n[@"value"] = CFBooleanGetValue((__bridge CFBooleanRef)info.value) ? @YES : @NO;
        }
    }
    return n;
}
