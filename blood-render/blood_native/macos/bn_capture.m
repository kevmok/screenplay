#import "bn_internal.h"
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <unistd.h>

static BnErr *bn_cap_failed(NSString *what) {
    return bn_err(@"capture_failed",
                  [NSString stringWithFormat:@"%@: check Screen Recording is on for the app that started screenplay.", what]);
}

static double bn_clock_offset_ms(void) {
    double bestGap = DBL_MAX;
    double bestOffset = 0.0;
    for (int i = 0; i < 5; i++) {
        double a = bn_host_seconds();
        double e = bn_now_ms();
        double b = bn_host_seconds();
        double gap = b - a;
        if (gap < bestGap) {
            bestGap = gap;
            bestOffset = e - ((a + b) / 2.0) * 1000.0;
        }
    }
    return bestOffset;
}

@interface BnPixels : NSObject
@property (nonatomic, assign) size_t width;
@property (nonatomic, assign) size_t height;
@property (nonatomic, assign) size_t bytesPerRow;
@property (nonatomic, strong) NSData *data;
@end
@implementation BnPixels
@end

@interface BnCaptureJob : NSObject
@property (nonatomic, assign) uint64_t index;
@property (nonatomic, assign) double t;
@property (nonatomic, assign) double arrived;
@property (nonatomic, strong) BnPixels *pixels;
@end
@implementation BnCaptureJob
@end

static BnPixels *bn_pixels_from_sample(CMSampleBufferRef sample) {
    if (!sample) return nil;
    CVImageBufferRef pb = CMSampleBufferGetImageBuffer(sample);
    if (!pb) return nil;
    if (CVPixelBufferLockBaseAddress(pb, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess) {
        return nil;
    }
    size_t width = CVPixelBufferGetWidth(pb);
    size_t height = CVPixelBufferGetHeight(pb);
    size_t bpr = CVPixelBufferGetBytesPerRow(pb);
    void *base = CVPixelBufferGetBaseAddress(pb);
    BnPixels *px = nil;
    if (base && height > 0 && bpr > 0 && bpr <= SIZE_MAX / height) {
        NSData *copy = [NSData dataWithBytes:base length:bpr * height];
        px = [[BnPixels alloc] init];
        px.width = width;
        px.height = height;
        px.bytesPerRow = bpr;
        px.data = copy;
    }
    CVPixelBufferUnlockBaseAddress(pb, kCVPixelBufferLock_ReadOnly);
    return px;
}

static BOOL bn_encode_jpeg(BnPixels *pixels, NSString *path, double quality, NSString **outErr) {
    CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    if (!cs) {
        if (outErr) *outErr = @"no sRGB color space";
        return NO;
    }
    CGDataProviderRef provider = CGDataProviderCreateWithCFData((__bridge CFDataRef)pixels.data);
    if (!provider) {
        CGColorSpaceRelease(cs);
        if (outErr) *outErr = @"no data provider";
        return NO;
    }
    CGBitmapInfo info = (CGBitmapInfo)kCGBitmapByteOrder32Little | (CGBitmapInfo)kCGImageAlphaNoneSkipFirst;
    CGImageRef image = CGImageCreate(pixels.width,
                                     pixels.height,
                                     8,
                                     32,
                                     pixels.bytesPerRow,
                                     cs,
                                     info,
                                     provider,
                                     NULL,
                                     false,
                                     kCGRenderingIntentDefault);
    CGDataProviderRelease(provider);
    CGColorSpaceRelease(cs);
    if (!image) {
        if (outErr) *outErr = @"could not create CGImage";
        return NO;
    }
    NSURL *url = [NSURL fileURLWithPath:path isDirectory:NO];
    CGImageDestinationRef dest = CGImageDestinationCreateWithURL((__bridge CFURLRef)url,
                                                                 (__bridge CFStringRef)@"public.jpeg",
                                                                 1,
                                                                 NULL);
    if (!dest) {
        CGImageRelease(image);
        if (outErr) *outErr = @"ImageIO could not open the frame file";
        return NO;
    }
    NSDictionary *props = @{
        (__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @(quality / 100.0),
    };
    CGImageDestinationAddImage(dest, image, (__bridge CFDictionaryRef)props);
    BOOL ok = CGImageDestinationFinalize(dest);
    CFRelease(dest);
    CGImageRelease(image);
    if (!ok && outErr) {
        *outErr = @"ImageIO could not write the frame";
    }
    return ok;
}

static BOOL bn_write_screenshot_atomic(NSString *path, BnPixels *pixels, double quality, BnErr **outErr) {
    NSString *tmp = [NSString stringWithFormat:@"%@.%d.part", path, (int)getpid()];
    int fd = open(tmp.fileSystemRepresentation, O_WRONLY | O_CREAT | O_EXCL, 0644);
    if (fd < 0) {
        if (outErr) {
            *outErr = bn_err(@"capture_failed",
                             [NSString stringWithFormat:@"Could not save the screenshot (%s): choose a new writable path.", strerror(errno)]);
        }
        return NO;
    }
    close(fd);
    NSString *encErr = nil;
    BOOL ok = bn_encode_jpeg(pixels, tmp, quality, &encErr);
    if (ok) {
        if (link(tmp.fileSystemRepresentation, path.fileSystemRepresentation) != 0) {
            ok = NO;
            encErr = [NSString stringWithUTF8String:strerror(errno)];
        }
    }
    unlink(tmp.fileSystemRepresentation);
    if (!ok && outErr) {
        *outErr = bn_err(@"capture_failed",
                         [NSString stringWithFormat:@"Could not save the screenshot (%@): choose a new writable path.", encErr ?: @"write failed"]);
    }
    return ok;
}

@interface BnCaptureSource : NSObject
@property (nonatomic, strong) SCContentFilter *filter;
@property (nonatomic, strong) SCStreamConfiguration *cfg;
@property (nonatomic, assign) CGRect bounds;
@property (nonatomic, assign) double scale;
@end
@implementation BnCaptureSource
@end

static BnCaptureSource *bn_build_source(NSDictionary *req, BnErr **outErr) {
    if (!CGPreflightScreenCaptureAccess()) {
        if (outErr) {
            *outErr = bn_err(@"permission_denied",
                             @"Screen Recording is off for the app that started screenplay: turn it on in System Settings > Privacy & Security > Screen & System Audio Recording.");
        }
        return nil;
    }
    NSString *windowIdStr = bn_json_str(req, @"windowId") ?: @"";
    NSString *filterKind = bn_json_str(req, @"filter") ?: @"window";
    BOOL cursor = bn_json_bool(req, @"cursor", NO);

    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block SCShareableContent *content = nil;
    __block NSError *contentErr = nil;
    [SCShareableContent getShareableContentExcludingDesktopWindows:YES
                                               onScreenWindowsOnly:NO
                                                 completionHandler:^(SCShareableContent *c, NSError *e) {
        content = c;
        contentErr = e;
        dispatch_semaphore_signal(sem);
    }];
    dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
    if (!content) {
        if (outErr) {
            *outErr = bn_cap_failed([NSString stringWithFormat:@"ScreenCaptureKit listed no content (%@)", contentErr.localizedDescription ?: @"unknown"]);
        }
        return nil;
    }

    char *endp = NULL;
    unsigned long widVal = strtoul(windowIdStr.UTF8String ?: "", &endp, 10);
    BOOL validWid = (windowIdStr.length > 0 && endp && *endp == '\0' && widVal <= UINT32_MAX);
    SCWindow *win = nil;
    if (validWid) {
        for (SCWindow *w in content.windows) {
            if (w.windowID == (CGWindowID)widVal) {
                win = w;
                break;
            }
        }
    }
    if (!win) {
        if (outErr) {
            *outErr = bn_err(@"window_not_found",
                             [NSString stringWithFormat:@"ScreenCaptureKit has no window %@: call windows again.", windowIdStr]);
        }
        return nil;
    }

    CGRect f = win.frame;
    double cx = f.origin.x + f.size.width / 2.0;
    double cy = f.origin.y + f.size.height / 2.0;
    double scale = bn_screen_scale_at(cx, cy);
    size_t wPx = (size_t)llround(f.size.width * scale);
    size_t hPx = (size_t)llround(f.size.height * scale);

    SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
    cfg.width = wPx > 0 ? wPx : 1;
    cfg.height = hPx > 0 ? hPx : 1;
    cfg.pixelFormat = kCVPixelFormatType_32BGRA;
    cfg.showsCursor = cursor;
    cfg.colorSpaceName = kCGColorSpaceSRGB;

    SCContentFilter *filter = nil;
    if ([filterKind isEqualToString:@"window"]) {
        filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:win];
    } else if ([filterKind isEqualToString:@"app"] ||
               [filterKind isEqualToString:@"windows"] ||
               [filterKind isEqualToString:@"windows-nochild"]) {
        uint32_t displayId = 0;
        CGRect db = CGRectZero;
        bn_screen_display_at(cx, cy, &displayId, &db);
        SCDisplay *display = nil;
        for (SCDisplay *d in content.displays) {
            if (d.displayID == displayId) {
                display = d;
                break;
            }
        }
        if (!display) {
            if (outErr) *outErr = bn_cap_failed(@"The window's display is not shareable");
            return nil;
        }
        cfg.sourceRect = CGRectMake(f.origin.x - db.origin.x, f.origin.y - db.origin.y, f.size.width, f.size.height);
        if (![filterKind isEqualToString:@"app"]) {
            if (@available(macOS 14.2, *)) {
                cfg.includeChildWindows = [filterKind isEqualToString:@"windows"];
            }
        }
        if ([filterKind isEqualToString:@"app"]) {
            SCRunningApplication *app = win.owningApplication;
            if (!app) {
                if (outErr) *outErr = bn_cap_failed(@"The window has no owning app");
                return nil;
            }
            filter = [[SCContentFilter alloc] initWithDisplay:display includingApplications:@[app] exceptingWindows:@[]];
        } else {
            filter = [[SCContentFilter alloc] initWithDisplay:display includingWindows:@[win]];
        }
    } else {
        if (outErr) {
            *outErr = bn_err(@"bad_params",
                             [NSString stringWithFormat:@"No capture filter \"%@\": use window, app, windows or windows-nochild.", filterKind]);
        }
        return nil;
    }

    BnCaptureSource *src = [[BnCaptureSource alloc] init];
    src.filter = filter;
    src.cfg = cfg;
    src.bounds = f;
    src.scale = scale;
    return src;
}

NSDictionary *bn_capture_screenshot(NSDictionary *req, BnErr **outErr) {
    BnCaptureSource *src = bn_build_source(req, outErr);
    if (!src) return nil;
    NSString *path = bn_json_str(req, @"path") ?: @"";
    double quality = bn_json_num(req, @"quality") ? bn_json_num(req, @"quality").doubleValue : 92.0;

    if (@available(macOS 14.0, *)) {
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block CMSampleBufferRef captured = NULL;
        __block NSError *capErr = nil;
        [SCScreenshotManager captureSampleBufferWithFilter:src.filter
                                             configuration:src.cfg
                                         completionHandler:^(CMSampleBufferRef sample, NSError *err) {
            if (sample) {
                CFRetain(sample);
                captured = sample;
            }
            capErr = err;
            dispatch_semaphore_signal(sem);
        }];
        dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
        if (!captured) {
            if (outErr) {
                *outErr = bn_cap_failed([NSString stringWithFormat:@"Could not take a screenshot (%@)", capErr.localizedDescription ?: @"unknown"]);
            }
            return nil;
        }
        BnPixels *pixels = bn_pixels_from_sample(captured);
        CFRelease(captured);
        if (!pixels) {
            if (outErr) *outErr = bn_cap_failed(@"Could not read screenshot pixels");
            return nil;
        }
        if (!bn_write_screenshot_atomic(path, pixels, quality, outErr)) {
            return nil;
        }
        return @{@"width": @(pixels.width), @"height": @(pixels.height)};
    }
    if (outErr) {
        *outErr = bn_err(@"capture_unavailable", @"SCScreenshotManager requires macOS 14.0 or newer.");
    }
    return nil;
}

@interface BnCaptureRunning () <SCStreamOutput>
@property (nonatomic, strong) SCStream *stream;
@property (nonatomic, strong) dispatch_queue_t sampleQueue;
@property (nonatomic, strong) NSCondition *queueCond;
@property (nonatomic, strong) NSMutableArray<BnCaptureJob *> *jobs;
@property (nonatomic, assign) BOOL closed;
@property (nonatomic, strong) NSMutableArray<NSThread *> *workers;
@property (nonatomic, strong) dispatch_group_t workerGroup;
@property (nonatomic, strong) NSString *dir;
@property (nonatomic, assign) double origin;
@property (nonatomic, assign) double started;
@property (nonatomic, assign) double offsetMs;
@property (nonatomic, assign) double quality;
@property (nonatomic, assign) size_t expectedW;
@property (nonatomic, assign) size_t expectedH;
@end

@implementation BnCaptureRunning {
    NSLock *_framesLock;
    BnFrameRec *_frames;
    size_t _frameCount;
    size_t _frameCap;
    uint64_t _dropped;
    uint64_t _idle;
    uint64_t _nextIndex;
    BOOL _hasSize;
    size_t _sizeW;
    size_t _sizeH;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _queueCond = [[NSCondition alloc] init];
        _jobs = [NSMutableArray array];
        _workers = [NSMutableArray array];
        _workerGroup = dispatch_group_create();
        _framesLock = [[NSLock alloc] init];
    }
    return self;
}

- (void)dealloc {
    free(_frames);
    _frames = NULL;
}

- (void)appendFrame:(BnFrameRec)rec {
    [_framesLock lock];
    if (_frameCount == _frameCap) {
        size_t next = _frameCap ? _frameCap * 2 : 64;
        BnFrameRec *p = (BnFrameRec *)realloc(_frames, next * sizeof(BnFrameRec));
        if (p) {
            _frames = p;
            _frameCap = next;
        }
    }
    if (_frameCount < _frameCap) {
        _frames[_frameCount++] = rec;
    }
    [_framesLock unlock];
}

- (void)incDropped {
    [_framesLock lock];
    _dropped += 1;
    [_framesLock unlock];
}

- (void)incIdle {
    [_framesLock lock];
    _idle += 1;
    [_framesLock unlock];
}

- (void)runWorker {
    while (YES) {
        BnCaptureJob *job = nil;
        [_queueCond lock];
        while (_jobs.count == 0 && !_closed) {
            [_queueCond wait];
        }
        if (_jobs.count == 0 && _closed) {
            [_queueCond unlock];
            dispatch_group_leave(_workerGroup);
            return;
        }
        job = _jobs.firstObject;
        [_jobs removeObjectAtIndex:0];
        [_queueCond unlock];

        @autoreleasepool {
            double t0 = bn_now_ms();
            char fname[64];
            bn_format_frame_file(fname, job.index, job.t, _origin);
            NSString *fileStr = [NSString stringWithUTF8String:fname];
            NSString *tmpPath = [_dir stringByAppendingPathComponent:[NSString stringWithFormat:@".%@.part", fileStr]];
            NSString *finalPath = [_dir stringByAppendingPathComponent:fileStr];
            NSString *encErr = nil;
            BOOL ok = bn_encode_jpeg(job.pixels, tmpPath, _quality, &encErr);
            if (ok) {
                if (rename(tmpPath.fileSystemRepresentation, finalPath.fileSystemRepresentation) != 0) {
                    ok = NO;
                    encErr = [NSString stringWithUTF8String:strerror(errno)];
                }
            }
            if (ok) {
                BnFrameRec rec;
                memset(&rec, 0, sizeof(rec));
                rec.t = job.t;
                strncpy(rec.file, fname, sizeof(rec.file) - 1);
                rec.arrived = job.arrived;
                rec.encode_ms = bn_now_ms() - t0;
                [self appendFrame:rec];
            } else {
                unlink(tmpPath.fileSystemRepresentation);
                fprintf(stderr, "frame %llu not written: %s\n",
                        (unsigned long long)job.index,
                        encErr ? encErr.UTF8String : "unknown");
                [self incDropped];
            }
        }
    }
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer ofType:(SCStreamOutputType)type {
    (void)stream;
    if (type != SCStreamOutputTypeScreen || !sampleBuffer) return;
    CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, false);
    SCFrameStatus status = SCFrameStatusComplete;
    BOOL hasStatus = NO;
    if (attachments && CFArrayGetCount(attachments) > 0) {
        CFDictionaryRef dict = (CFDictionaryRef)CFArrayGetValueAtIndex(attachments, 0);
        if (dict) {
            CFTypeRef statusRef = CFDictionaryGetValue(dict, (__bridge CFStringRef)SCStreamFrameInfoStatus);
            if (statusRef && CFGetTypeID(statusRef) == CFNumberGetTypeID()) {
                int s = 0;
                if (CFNumberGetValue((CFNumberRef)statusRef, kCFNumberIntType, &s)) {
                    status = (SCFrameStatus)s;
                    hasStatus = YES;
                }
            }
        }
    }
    if (!hasStatus || status != SCFrameStatusComplete) {
        [self incIdle];
        return;
    }
    double arrived = bn_now_ms();
    CMTime pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
    if (!CMTIME_IS_NUMERIC(pts)) return;
    double ptsSec = CMTimeGetSeconds(pts);
    double t = ptsSec * 1000.0 + _offsetMs;
    BnPixels *pixels = bn_pixels_from_sample(sampleBuffer);
    if (!pixels) return;

    uint64_t idx = 0;
    [_framesLock lock];
    _hasSize = YES;
    _sizeW = pixels.width;
    _sizeH = pixels.height;
    idx = _nextIndex++;
    [_framesLock unlock];

    BnCaptureJob *job = [[BnCaptureJob alloc] init];
    job.index = idx;
    job.t = t;
    job.arrived = arrived;
    job.pixels = pixels;

    [_queueCond lock];
    if (_closed || _jobs.count >= 12) {
        [_queueCond unlock];
        [self incDropped];
        return;
    }
    [_jobs addObject:job];
    [_queueCond signal];
    [_queueCond unlock];
}

- (NSData *)stopWithError:(BnErr **)outErr {
    double stopped = bn_now_ms();
    NSError *stopErr = nil;
    if (_stream) {
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block NSError *err = nil;
        [_stream stopCaptureWithCompletionHandler:^(NSError *e) {
            err = e;
            dispatch_semaphore_signal(sem);
        }];
        dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
        stopErr = err;
        _stream = nil;
    }
    [_queueCond lock];
    _closed = YES;
    [_queueCond broadcast];
    [_queueCond unlock];
    dispatch_group_wait(_workerGroup, DISPATCH_TIME_FOREVER);

    if (stopErr) {
        if (outErr) {
            *outErr = bn_cap_failed([NSString stringWithFormat:@"The capture stopped with an error (%@)", stopErr.localizedDescription ?: @"unknown"]);
        }
        return nil;
    }
    [_framesLock lock];
    size_t w = _hasSize ? _sizeW : _expectedW;
    size_t h = _hasSize ? _sizeH : _expectedH;
    BnStrBuf sb;
    bn_sb_init(&sb);
    BOOL built = bn_build_capture_stop_json(&sb,
                                            _frames,
                                            _frameCount,
                                            _origin,
                                            _started,
                                            stopped,
                                            _idle,
                                            _dropped,
                                            w,
                                            h);
    [_framesLock unlock];
    if (!built) {
        bn_sb_free(&sb);
        if (outErr) *outErr = [BnErr internal:@"os_error" message:@"Failed to build captureStop JSON."];
        return nil;
    }
    NSData *res = [NSData dataWithBytes:sb.data length:sb.len];
    bn_sb_free(&sb);
    return res;
}

@end

BnCaptureRunning *bn_capture_start(NSDictionary *req, NSDictionary **outResult, BnErr **outErr) {
    BnCaptureSource *src = bn_build_source(req, outErr);
    if (!src) return nil;
    NSString *dir = bn_json_str(req, @"dir") ?: @"";
    NSString *filterKind = bn_json_str(req, @"filter") ?: @"window";
    double quality = bn_json_num(req, @"quality") ? bn_json_num(req, @"quality").doubleValue : 92.0;
    uint32_t fps = bn_json_num(req, @"fps") ? bn_json_num(req, @"fps").unsignedIntValue : 60;
    if (fps < 1) fps = 1;
    if (fps > 240) fps = 240;

    NSError *fmErr = nil;
    if (![[NSFileManager defaultManager] createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:&fmErr]) {
        if (outErr) {
            *outErr = bn_cap_failed([NSString stringWithFormat:@"Could not make %@: %@", dir, fmErr.localizedDescription ?: @"unknown"]);
        }
        return nil;
    }

    src.cfg.minimumFrameInterval = CMTimeMake(1, (int32_t)fps);
    src.cfg.queueDepth = 6;
    size_t wPx = src.cfg.width;
    size_t hPx = src.cfg.height;

    BnCaptureRunning *running = [[BnCaptureRunning alloc] init];
    running.dir = dir;
    running.offsetMs = bn_clock_offset_ms();
    running.origin = bn_now_ms();
    running.quality = quality;
    running.expectedW = wPx;
    running.expectedH = hPx;
    running.sampleQueue = dispatch_queue_create("screenplay.blood_native.capture", DISPATCH_QUEUE_SERIAL);

    for (int i = 0; i < 4; i++) {
        dispatch_group_enter(running.workerGroup);
        NSThread *t = [[NSThread alloc] initWithTarget:running selector:@selector(runWorker) object:nil];
        [running.workers addObject:t];
        [t start];
    }

    SCStream *stream = [[SCStream alloc] initWithFilter:src.filter configuration:src.cfg delegate:nil];
    NSError *addErr = nil;
    if (![stream addStreamOutput:running type:SCStreamOutputTypeScreen sampleHandlerQueue:running.sampleQueue error:&addErr]) {
        [running stopWithError:nil];
        if (outErr) {
            *outErr = bn_cap_failed([NSString stringWithFormat:@"Could not take frames (%@)", addErr.localizedDescription ?: @"unknown"]);
        }
        return nil;
    }
    running.stream = stream;

    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block NSError *startErr = nil;
    [stream startCaptureWithCompletionHandler:^(NSError *e) {
        startErr = e;
        dispatch_semaphore_signal(sem);
    }];
    dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
    if (startErr) {
        running.stream = nil;
        [running stopWithError:nil];
        if (outErr) {
            *outErr = bn_cap_failed([NSString stringWithFormat:@"The capture did not start (%@)", startErr.localizedDescription ?: @"unknown"]);
        }
        return nil;
    }
    running.started = bn_now_ms();

    CGRect f = src.bounds;
    if (outResult) {
        *outResult = @{
            @"origin": @(running.origin),
            @"width": @(wPx),
            @"height": @(hPx),
            @"scale": @(src.scale),
            @"stage": @{@"width": @(f.size.width), @"height": @(f.size.height)},
            @"bounds": bn_rect_dict(f),
            @"filter": filterKind,
            @"startMs": @(running.started - running.origin),
        };
    }
    return running;
}
