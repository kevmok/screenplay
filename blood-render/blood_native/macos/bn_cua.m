#import "bn_internal.h"
#include <fcntl.h>
#include <unistd.h>

static BnErr *bn_cua_unavail(NSString *why) {
    return bn_err(@"cua_unavailable", why);
}

@implementation BnCuaClient {
    NSTask *_task;
    NSFileHandle *_stdinHandle;
    NSFileHandle *_stdoutHandle;
    NSMutableData *_readBuf;
    uint64_t _nextId;
}

- (instancetype)initWithVersion:(NSString *)version error:(BnErr **)outErr {
    self = [super init];
    if (!self) return nil;
    NSDictionary *env = [NSProcessInfo processInfo].environment;
    NSString *socket = env[@"SCREENPLAY_CUA_SOCKET"];
    if (!socket || socket.length == 0) {
        if (outErr) {
            *outErr = bn_cua_unavail(@"Set SCREENPLAY_CUA_SOCKET to a Cua Driver daemon's socket to use a Cua route.");
        }
        return nil;
    }
    NSString *bin = env[@"SCREENPLAY_CUA_DRIVER"];
    if (!bin || bin.length == 0) {
        NSString *home = env[@"HOME"] ?: @"";
        bin = [home stringByAppendingPathComponent:@".local/bin/cua-driver"];
    }
    _task = [[NSTask alloc] init];
    _task.executableURL = [NSURL fileURLWithPath:bin];
    _task.arguments = @[@"mcp", @"--socket", socket];
    NSMutableDictionary *childEnv = [env mutableCopy];
    [childEnv removeObjectForKey:@"ELECTRON_RUN_AS_NODE"];
    _task.environment = childEnv;
    NSPipe *inPipe = [NSPipe pipe];
    NSPipe *outPipe = [NSPipe pipe];
    _task.standardInput = inPipe;
    _task.standardOutput = outPipe;
    _task.standardError = [NSFileHandle fileHandleWithNullDevice];
    NSError *launchErr = nil;
    if (![_task launchAndReturnError:&launchErr]) {
        if (outErr) {
            *outErr = bn_cua_unavail([NSString stringWithFormat:@"Could not start %@: %@.", bin, launchErr.localizedDescription ?: @"unknown"]);
        }
        return nil;
    }
    _stdinHandle = inPipe.fileHandleForWriting;
    _stdoutHandle = outPipe.fileHandleForReading;
    _readBuf = [NSMutableData data];
    _nextId = 0;

    NSDictionary *initParams = @{
        @"protocolVersion": @"2024-11-05",
        @"capabilities": @{},
        @"clientInfo": @{@"name": @"screenplay-native", @"version": version ?: @"0.8.1"},
    };
    if (![self rpc:@"initialize" params:initParams error:outErr]) {
        [self close];
        return nil;
    }
    if (![self send:@{@"jsonrpc": @"2.0", @"method": @"notifications/initialized"} error:outErr]) {
        [self close];
        return nil;
    }
    return self;
}

- (BOOL)send:(NSDictionary *)obj error:(BnErr **)outErr {
    NSData *json = bn_json_data(obj, outErr);
    if (!json) return NO;
    NSMutableData *line = [NSMutableData dataWithData:json];
    [line appendBytes:"\n" length:1];
    @try {
        [_stdinHandle writeData:line];
    } @catch (NSException *ex) {
        if (outErr) {
            *outErr = bn_cua_unavail([NSString stringWithFormat:@"Cua Driver closed its input: %@.", ex.reason ?: @"pipe closed"]);
        }
        return NO;
    }
    return YES;
}

- (NSString *)readLine:(BnErr **)outErr {
    while (YES) {
        const uint8_t *bytes = (const uint8_t *)_readBuf.bytes;
        for (NSUInteger i = 0; i < _readBuf.length; i++) {
            if (bytes[i] == '\n') {
                NSData *lineData = [_readBuf subdataWithRange:NSMakeRange(0, i)];
                [_readBuf replaceBytesInRange:NSMakeRange(0, i + 1) withBytes:NULL length:0];
                return [[NSString alloc] initWithData:lineData encoding:NSUTF8StringEncoding] ?: @"";
            }
        }
        NSData *chunk = nil;
        @try {
            chunk = [_stdoutHandle availableData];
        } @catch (NSException *ex) {
            if (outErr) {
                *outErr = bn_cua_unavail(ex.reason ?: @"Cua Driver read failed.");
            }
            return nil;
        }
        if (!chunk || chunk.length == 0) {
            if (outErr) {
                *outErr = bn_cua_unavail(@"Cua Driver exited.");
            }
            return nil;
        }
        [_readBuf appendData:chunk];
    }
}

- (NSDictionary *)rpc:(NSString *)method params:(NSDictionary *)params error:(BnErr **)outErr {
    _nextId += 1;
    uint64_t reqId = _nextId;
    NSDictionary *req = @{
        @"jsonrpc": @"2.0",
        @"id": @(reqId),
        @"method": method,
        @"params": params ?: @{},
    };
    if (![self send:req error:outErr]) return nil;
    while (YES) {
        NSString *line = [self readLine:outErr];
        if (!line) return nil;
        NSData *d = [line dataUsingEncoding:NSUTF8StringEncoding];
        if (!d) continue;
        id parsed = [NSJSONSerialization JSONObjectWithData:d options:0 error:nil];
        if (![parsed isKindOfClass:[NSDictionary class]]) continue;
        NSDictionary *dict = (NSDictionary *)parsed;
        id idObj = dict[@"id"];
        if ([idObj isKindOfClass:[NSNumber class]] && [(NSNumber *)idObj unsignedLongLongValue] == reqId) {
            return dict;
        }
    }
}

- (id)callTool:(NSString *)tool args:(NSDictionary *)args error:(BnErr **)outErr {
    NSDictionary *r = [self rpc:@"tools/call" params:@{@"name": tool, @"arguments": args ?: @{}} error:outErr];
    if (!r) return nil;
    NSDictionary *result = [r[@"result"] isKindOfClass:[NSDictionary class]] ? r[@"result"] : nil;
    id structured = result[@"structuredContent"];
    if (!structured && [result[@"content"] isKindOfClass:[NSArray class]]) {
        for (id c in (NSArray *)result[@"content"]) {
            if ([c isKindOfClass:[NSDictionary class]] && [c[@"text"] isKindOfClass:[NSString class]]) {
                NSString *t = c[@"text"];
                NSData *td = [t dataUsingEncoding:NSUTF8StringEncoding];
                id parsed = td ? [NSJSONSerialization JSONObjectWithData:td options:0 error:nil] : nil;
                structured = parsed ?: @{@"text": t};
                break;
            }
        }
    }
    BOOL isErr = [result[@"isError"] isKindOfClass:[NSNumber class]] && [result[@"isError"] boolValue];
    if (isErr || r[@"error"]) {
        id detail = structured ?: r[@"error"] ?: [NSNull null];
        NSData *dd = [NSJSONSerialization isValidJSONObject:detail]
            ? [NSJSONSerialization dataWithJSONObject:detail options:0 error:nil]
            : nil;
        NSString *ds = dd ? [[NSString alloc] initWithData:dd encoding:NSUTF8StringEncoding] : [detail description];
        if (outErr) {
            *outErr = bn_err(@"cua_refused", [NSString stringWithFormat:@"Cua Driver's %@ refused: %@.", tool, ds ?: @"null"]);
        }
        return nil;
    }
    return structured ?: result ?: @{};
}

- (void)close {
    if (_task && _task.running) {
        [_task terminate];
        [_task waitUntilExit];
    }
    _task = nil;
    _stdinHandle = nil;
    _stdoutHandle = nil;
}

- (void)dealloc {
    [self close];
}

@end
