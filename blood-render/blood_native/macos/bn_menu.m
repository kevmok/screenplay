#import "bn_internal.h"

static NSString *const kDefaultMenuRoute = @"AXPress";

static BOOL bn_label_eq(NSString *a, NSString *b) {
    NSCharacterSet *ws = [NSCharacterSet whitespaceAndNewlineCharacterSet];
    NSString *na = [[a ?: @"" stringByTrimmingCharactersInSet:ws] stringByReplacingOccurrencesOfString:@"..." withString:@"…"];
    NSString *nb = [[b ?: @"" stringByTrimmingCharactersInSet:ws] stringByReplacingOccurrencesOfString:@"..." withString:@"…"];
    return [na isEqualToString:nb];
}

static NSString *bn_menu_mark(id el) {
    return bn_ax_val_text(bn_ax_attr_or_nil(el, @"AXMenuItemMarkChar"));
}

static NSArray *bn_menu_resolve(id appEl, NSArray<NSString *> *path, BnErr **outErr) {
    id bar = bn_ax_attr_or_nil(appEl, @"AXMenuBar");
    if (!bn_cf_is_ax_element(bar)) {
        if (outErr) {
            *outErr = bn_err(@"menu_not_found", @"The app shows no menu bar to accessibility: it may be a background-only app.");
        }
        return nil;
    }
    NSMutableArray *items = [NSMutableArray arrayWithCapacity:path.count];
    id rawLevel = bn_ax_attr_or_nil(bar, @"AXChildren");
    NSArray *level = [rawLevel isKindOfClass:[NSArray class]] ? (NSArray *)rawLevel : @[];
    for (NSUInteger i = 0; i < path.count; i++) {
        NSString *label = path[i];
        id found = nil;
        for (id e in level) {
            if (!bn_cf_is_ax_element(e)) continue;
            if (bn_label_eq(bn_ax_val_text(bn_ax_attr_or_nil(e, @"AXTitle")), label)) {
                found = e;
                break;
            }
        }
        if (!found) {
            NSMutableArray<NSString *> *have = [NSMutableArray array];
            for (id e in level) {
                if (!bn_cf_is_ax_element(e)) continue;
                NSString *t = bn_ax_val_text(bn_ax_attr_or_nil(e, @"AXTitle"));
                if (t.length > 0) [have addObject:t];
            }
            NSString *where = (i == 0) ? @"the menu bar" : [NSString stringWithFormat:@"\"%@\"", path[i - 1]];
            if (outErr) {
                *outErr = bn_err(@"menu_not_found",
                                 [NSString stringWithFormat:@"No \"%@\" in %@: it has %@.",
                                                            label, where, [have componentsJoinedByString:@", "]]);
            }
            return nil;
        }
        id childrenObj = bn_ax_attr_or_nil(found, @"AXChildren");
        NSArray *nextLevel = @[];
        if ([childrenObj isKindOfClass:[NSArray class]]) {
            for (id c in (NSArray *)childrenObj) {
                if (!bn_cf_is_ax_element(c)) continue;
                id role = bn_ax_attr_or_nil(c, @"AXRole");
                if ([role isKindOfClass:[NSString class]] && [(NSString *)role isEqualToString:@"AXMenu"]) {
                    id mc = bn_ax_attr_or_nil(c, @"AXChildren");
                    if ([mc isKindOfClass:[NSArray class]]) {
                        nextLevel = (NSArray *)mc;
                    }
                    break;
                }
            }
        }
        level = nextLevel;
        [items addObject:found];
    }
    return items;
}

static uint16_t bn_key_code(NSString *ch) {
    static const char *kKeys = "asdfhgzxcv\0bqweryt123465=97-80]ou[ip\0lj'k;\\,/nm.";
    if (ch.length == 0) return 0;
    unichar c = [ch characterAtIndex:0];
    if (c > 0x7f) return 0;
    for (uint16_t i = 0; i < 47; i++) {
        if ((unsigned char)kKeys[i] == (unsigned char)c) {
            return i;
        }
    }
    return 0;
}

static void bn_post_key_equivalent(int32_t pid, NSString *ch, BOOL hasVk, uint16_t vk, uint32_t mods) {
    CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (!src) return;
    CGEventFlags flags = 0;
    if ((mods & 8) == 0) flags |= kCGEventFlagMaskCommand;
    if ((mods & 1) != 0) flags |= kCGEventFlagMaskShift;
    if ((mods & 2) != 0) flags |= kCGEventFlagMaskAlternate;
    if ((mods & 4) != 0) flags |= kCGEventFlagMaskControl;
    NSString *lower = [ch lowercaseString] ?: @"";
    uint16_t key = hasVk ? vk : bn_key_code(lower);
    unichar buf[8];
    NSUInteger n = MIN(lower.length, (NSUInteger)8);
    if (n > 0) {
        [lower getCharacters:buf range:NSMakeRange(0, n)];
    }
    for (int down = 1; down >= 0; down--) {
        CGEventRef ev = CGEventCreateKeyboardEvent(src, key, down ? true : false);
        if (ev) {
            CGEventSetFlags(ev, flags);
            if (n > 0) {
                CGEventKeyboardSetUnicodeString(ev, (UniCharCount)n, buf);
            }
            CGEventPostToPid((pid_t)pid, ev);
            CFRelease(ev);
        }
    }
    CFRelease(src);
}

BOOL bn_menu_run(BnHost *host,
                 BnWin *win,
                 NSArray<NSString *> *path,
                 NSString *routeOpt,
                 BOOL allowCua,
                 double verifyMs,
                 NSString **outRoute,
                 NSString **outEffect,
                 BnErr **outErr) {
    BOOL explicit = (routeOpt != nil);
    NSString *route = routeOpt ?: kDefaultMenuRoute;
    if ([route isEqualToString:@"cua.invoke_menu"] && !allowCua) {
        if (outErr) {
            *outErr = bn_err(@"cua_disabled",
                             @"Cua Driver routes are opt-in because they can activate the app or drop keystrokes: pass args.allowCua: true (or set app.cua: true) to allow them.");
        }
        return NO;
    }
    NSArray *items = bn_menu_resolve(win.appEl, path, outErr);
    if (!items || items.count == 0) {
        return NO;
    }
    id leaf = items.lastObject;
    id top = items.firstObject;
    id enObj = bn_ax_attr_or_nil(leaf, @"AXEnabled");
    BOOL disabled = (bn_cf_is_bool(enObj) && !CFBooleanGetValue((__bridge CFBooleanRef)enObj));
    if (disabled) {
        if (!explicit && allowCua) {
            route = @"cua.invoke_menu";
        } else if (![route isEqualToString:@"cua.invoke_menu"]) {
            if (outErr) {
                *outErr = bn_err(@"menu_item_disabled",
                                 [NSString stringWithFormat:@"\"%@\" is disabled while the app is in the background: an app enables some commands only for its active window. Set app.cua: true to allow the opt-in Cua route, or record in isolated mode.",
                                                            [path componentsJoinedByString:@" > "]]);
            }
            return NO;
        }
    }
    NSArray<NSString *> *before = bn_digest(win);
    NSString *markBefore = bn_menu_mark(leaf);

    if ([route isEqualToString:@"AXPress"]) {
        AXError err = bn_ax_perform(leaf, @"AXPress");
        if (err != kAXErrorSuccess) {
            if (outErr) *outErr = bn_ax_failed(@"AXPress", err);
            return NO;
        }
    } else if ([route isEqualToString:@"AXPick"]) {
        AXError err = bn_ax_perform(leaf, @"AXPick");
        if (err != kAXErrorSuccess) {
            if (outErr) *outErr = bn_ax_failed(@"AXPick", err);
            return NO;
        }
    } else if ([route isEqualToString:@"AXPress.open"] || [route isEqualToString:@"AXShowMenu.open"]) {
        NSString *openAct = [route isEqualToString:@"AXPress.open"] ? @"AXPress" : @"AXShowMenu";
        AXError err = bn_ax_perform(top, openAct);
        if (err != kAXErrorSuccess) {
            if (outErr) *outErr = bn_ax_failed(openAct, err);
            return NO;
        }
        for (NSUInteger i = 1; i + 1 < items.count; i++) {
            (void)bn_ax_perform(items[i], @"AXPress");
        }
        err = bn_ax_perform(leaf, @"AXPress");
        if (err != kAXErrorSuccess) {
            (void)bn_ax_perform(top, @"AXCancel");
            if (outErr) *outErr = bn_ax_failed(@"AXPress", err);
            return NO;
        }
    } else if ([route isEqualToString:@"AXMenuItemCmdChar"]) {
        NSArray *v = bn_ax_attrs(leaf, @[@"AXMenuItemCmdChar", @"AXMenuItemCmdVirtualKey", @"AXMenuItemCmdModifiers"]);
        NSString *ch = v.count > 0 ? bn_ax_val_text(v[0]) : @"";
        BOOL hasVk = (v.count > 1 && bn_cf_is_number(v[1]));
        uint16_t vk = hasVk ? (uint16_t)[(NSNumber *)v[1] unsignedIntValue] : 0;
        uint32_t mods = (v.count > 2 && bn_cf_is_number(v[2])) ? [(NSNumber *)v[2] unsignedIntValue] : 0;
        if (ch.length == 0 && !hasVk) {
            if (outErr) *outErr = bn_no_effect(@"AXMenuItemCmdChar", @"the item has no key equivalent");
            return NO;
        }
        bn_post_key_equivalent(win.pid, ch, hasVk, vk, mods);
    } else if ([route isEqualToString:@"cua.invoke_menu"]) {
        BnCuaClient *c = [host ensureCua:outErr];
        if (!c) return NO;
        NSDictionary *args = @{
            @"pid": @(win.pid),
            @"window_id": @(win.windowId),
            @"path": path,
            @"delivery_mode": @"background",
        };
        if (![c callTool:@"invoke_menu" args:args error:outErr]) return NO;
    } else {
        if (outErr) {
            *outErr = bn_err(@"bad_params",
                             [NSString stringWithFormat:@"menu has no route \"%@\": use AXPress, AXPick, AXPress.open, AXShowMenu.open, AXMenuItemCmdChar or cua.invoke_menu.", route]);
        }
        return NO;
    }

    NSString *pathStr = [path componentsJoinedByString:@" > "];
    NSString *effect = bn_wait_for(verifyMs, ^id {
        NSString *m = bn_menu_mark(leaf);
        if (![m isEqualToString:markBefore]) {
            return [NSString stringWithFormat:@"\"%@\" mark \"%@\" -> \"%@\"", pathStr, markBefore, m];
        }
        return bn_describe(before, bn_digest(win));
    });
    if ([route hasSuffix:@".open"]) {
        (void)bn_ax_perform(top, @"AXCancel");
    }
    if (effect) {
        *outRoute = route;
        *outEffect = effect;
        return YES;
    }
    if (!explicit && allowCua && [route isEqualToString:kDefaultMenuRoute]) {
        BnCuaClient *c = [host ensureCua:outErr];
        if (!c) return NO;
        NSDictionary *args = @{
            @"pid": @(win.pid),
            @"window_id": @(win.windowId),
            @"path": path,
            @"delivery_mode": @"background",
        };
        if (![c callTool:@"invoke_menu" args:args error:outErr]) return NO;
        NSString *retry = bn_wait_for(verifyMs, ^id {
            NSString *m = bn_menu_mark(leaf);
            if (![m isEqualToString:markBefore]) {
                return [NSString stringWithFormat:@"\"%@\" mark \"%@\" -> \"%@\"", pathStr, markBefore, m];
            }
            return bn_describe(before, bn_digest(win));
        });
        if (retry) {
            *outRoute = @"cua.invoke_menu";
            *outEffect = retry;
            return YES;
        }
        if (outErr) *outErr = bn_no_effect(@"cua.invoke_menu", @"neither the window nor the item's mark changed");
        return NO;
    }
    if (outErr) *outErr = bn_no_effect(route, @"neither the window nor the item's mark changed");
    return NO;
}
