#import <AVFoundation/AVFoundation.h>
#import <VideoToolbox/VideoToolbox.h>
#include <unistd.h>

// MP4 sample durations are 32-bit. At nanosecond scale a hold over 4.29 s overflows.
static const CMTimeScale trackScale = 60000;

static NSDictionary *pixelAttributes(uint32_t width, uint32_t height) {
    return @{
        (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
        (id)kCVPixelBufferWidthKey: @(width),
        (id)kCVPixelBufferHeightKey: @(height),
        (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
        (id)kCVPixelBufferMetalCompatibilityKey: @YES,
    };
}

int32_t be_pool_open(uint32_t width, uint32_t height, uint64_t *handle) {
    @autoreleasepool {
        if (!width || !height || ((width | height) & 1)) return kCVReturnInvalidArgument;
        CVPixelBufferPoolRef pool = NULL;
        CVReturn status = CVPixelBufferPoolCreate(NULL, NULL,
            (__bridge CFDictionaryRef)pixelAttributes(width, height), &pool);
        if (!status) *handle = (uint64_t)pool;
        return status;
    }
}

int32_t be_acquire(uint64_t pool, uint64_t *handle) {
    CVPixelBufferRef buffer = NULL;
    CVReturn status = CVPixelBufferPoolCreatePixelBuffer(NULL, (CVPixelBufferPoolRef)pool, &buffer);
    if (status) return status;
    if (!CVPixelBufferGetIOSurface(buffer)) {
        CVPixelBufferRelease(buffer);
        return kCVReturnUnsupported;
    }
    CVBufferSetAttachment(buffer, kCVImageBufferColorPrimariesKey,
        kCVImageBufferColorPrimaries_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    CVBufferSetAttachment(buffer, kCVImageBufferTransferFunctionKey,
        kCVImageBufferTransferFunction_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    CVBufferSetAttachment(buffer, kCVImageBufferYCbCrMatrixKey,
        kCVImageBufferYCbCrMatrix_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
    *handle = (uint64_t)buffer;
    return 0;
}

int32_t be_upload(uint64_t handle, const uint8_t *y, size_t ny, const uint8_t *uv, size_t nuv) {
    CVPixelBufferRef buffer = (CVPixelBufferRef)handle;
    if (!buffer || CVPixelBufferGetPixelFormatType(buffer) != kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
        return kCVReturnInvalidPixelFormat;
    size_t width = CVPixelBufferGetWidth(buffer), height = CVPixelBufferGetHeight(buffer);
    if (ny != width * height || nuv != ny / 2) return kCVReturnInvalidArgument;
    CVReturn status = CVPixelBufferLockBaseAddress(buffer, 0);
    if (status) return status;
    for (size_t p = 0; p < 2; ++p) {
        uint8_t *dst = CVPixelBufferGetBaseAddressOfPlane(buffer, p);
        size_t stride = CVPixelBufferGetBytesPerRowOfPlane(buffer, p);
        const uint8_t *src = p ? uv : y;
        for (size_t row = 0; row < (height >> p); ++row)
            memcpy(dst + row * stride, src + row * width, width);
    }
    return CVPixelBufferUnlockBaseAddress(buffer, 0);
}

void be_release(uint64_t handle) { CVPixelBufferRelease((CVPixelBufferRef)handle); }
void be_pool_close(uint64_t pool) { CVPixelBufferPoolRelease((CVPixelBufferPoolRef)pool); }

@interface BEEncoder : NSObject {
@public
    VTCompressionSessionRef session;
    dispatch_queue_t queue;
    dispatch_semaphore_t slots;
    AVAssetWriter *writer;
    AVAssetWriterInput *input;
    AVAssetReader *audioReader;
    AVAssetReaderTrackOutput *audioOutput;
    AVAssetWriterInput *audioInput;
    double lastAudioSec;
    BOOL audioDone;
    BOOL audioStarted;
    uint32_t width, height;
    int64_t endNs;
    uint64_t submitted, written, started;
}
@property(atomic, copy) NSString *failure;
@end

@implementation BEEncoder
- (void)dealloc {
    if (session) {
        VTCompressionSessionInvalidate(session);
        CFRelease(session);
    }
    if (audioReader && audioReader.status == AVAssetReaderStatusReading) [audioReader cancelReading];
    if (writer.status == AVAssetWriterStatusWriting) [writer cancelWriting];
}
@end

static uint64_t nowMs(void) { return clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / 1000000; }

static int32_t errorMessage(uint8_t *message, size_t size, NSString *description) {
    snprintf((char *)message, size, "%s", description.UTF8String);
    return -1;
}

static void pumpAudio(BEEncoder *e, double targetSec, BOOL drain) {
    if (!e->audioInput || e->audioDone || !e->audioStarted) return;
    if (e.failure) return;
    uint64_t deadline = nowMs() + 30000;
    while (!e->audioDone && (drain || e->lastAudioSec < targetSec + 0.5)) {
        if (e.failure) return;
        if (!e->audioInput.readyForMoreMediaData) {
            if (!drain) return;
            if (e->writer.status != AVAssetWriterStatusWriting || nowMs() >= deadline) {
                e.failure = e->writer.error.description ?: @"Timed out waiting for audio AVAssetWriterInput";
                return;
            }
            usleep(100);
            continue;
        }
        CMSampleBufferRef audioSample = [e->audioOutput copyNextSampleBuffer];
        if (!audioSample) {
            if (e->audioReader.status == AVAssetReaderStatusFailed) {
                e.failure = e->audioReader.error.description ?: @"Audio reader failed";
                return;
            }
            [e->audioInput markAsFinished];
            e->audioDone = YES;
            return;
        }
        double ptsSec = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(audioSample));
        if (drain && targetSec > 0.0 && ptsSec >= targetSec) {
            CFRelease(audioSample);
            [e->audioInput markAsFinished];
            e->audioDone = YES;
            return;
        }
        if (![e->audioInput appendSampleBuffer:audioSample]) {
            CFRelease(audioSample);
            e.failure = e->writer.error.description ?: @"Cannot append audio sample";
            return;
        }
        CFRelease(audioSample);
        e->lastAudioSec = ptsSec;
    }
}

// VT delivers samples in decode order. With reordering off this is also PTS order.
// Apply backpressure here so the producer cannot grow an unbounded sample queue.
static void compressed(void *context, void *ref, OSStatus status,
                       VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
    @autoreleasepool {
        BEEncoder *e = (__bridge BEEncoder *)context;
        if (e.failure) return;
        if (status || (flags & kVTEncodeInfo_FrameDropped) || !sample || !CMSampleBufferDataIsReady(sample)) {
            e.failure = [NSString stringWithFormat:@"VideoToolbox lost frame (status %d, flags %u)", status, flags];
            return;
        }
        if (!e->input) {
            e->input = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeVideo
                outputSettings:nil sourceFormatHint:CMSampleBufferGetFormatDescription(sample)];
            e->input.expectsMediaDataInRealTime = NO;
            e->input.mediaTimeScale = trackScale;
            if (![e->writer canAddInput:e->input]) {
                e.failure = @"Cannot mux the compressed video track";
                return;
            }
            [e->writer addInput:e->input];
            if (![e->writer startWriting]) {
                e.failure = e->writer.error.description ?: @"Cannot start writing";
                return;
            }
            [e->writer startSessionAtSourceTime:kCMTimeZero];
            if (e->audioReader && !e->audioStarted) {
                if (![e->audioReader startReading]) {
                    e.failure = e->audioReader.error.description ?: @"Cannot start reading audio file";
                    return;
                }
                e->audioStarted = YES;
            }
        }
        uint64_t deadline = nowMs() + 30000;
        while (!e->input.readyForMoreMediaData) {
            if (e.failure) return;
            if (e->writer.status != AVAssetWriterStatusWriting || nowMs() >= deadline) {
                e.failure = e->writer.error.description ?: @"Timed out waiting for AVAssetWriter";
                return;
            }
            // Feed audio while waiting so AVAssetWriter interleaving cannot stall on video-ahead.
            if (e->audioReader && !e->audioDone) {
                double vSec = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample));
                pumpAudio(e, vSec, NO);
                if (e.failure) return;
            }
            usleep(100);
        }
        if (![e->input appendSampleBuffer:sample]) {
            e.failure = e->writer.error.description ?: @"Cannot append video sample";
            return;
        }
        e->written++;
        if (e->audioReader && !e->audioDone) {
            double vSec = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample));
            pumpAudio(e, vSec, NO);
        }
    }
}

static NSString *prepareSession(BEEncoder *e, uint32_t fps, uint32_t hevc, uint32_t crf,
                                uint64_t cap, uint32_t realtime) {
    uint32_t width = e->width, height = e->height;
    NSDictionary *spec = @{(id)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: @YES};
    OSStatus status = VTCompressionSessionCreate(NULL, width, height,
        hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264,
        (__bridge CFDictionaryRef)spec, (__bridge CFDictionaryRef)pixelAttributes(width, height),
        NULL, compressed, (__bridge void *)e, &e->session);
    if (status) return [NSString stringWithFormat:@"Cannot create hardware compression session (%d)", status];

    NSMutableDictionary *props = [@{
        (id)kVTCompressionPropertyKey_ProfileLevel: hevc ? (id)kVTProfileLevel_HEVC_Main_AutoLevel
                                                       : (id)kVTProfileLevel_H264_High_AutoLevel,
        (id)kVTCompressionPropertyKey_RealTime: realtime ? @YES : @NO,
        (id)kVTCompressionPropertyKey_ExpectedFrameRate: @(fps),
        (id)kVTCompressionPropertyKey_AllowFrameReordering: @NO,
        (id)kVTCompressionPropertyKey_ColorPrimaries: (id)kCMFormatDescriptionColorPrimaries_ITU_R_709_2,
        (id)kVTCompressionPropertyKey_TransferFunction: (id)kCMFormatDescriptionTransferFunction_ITU_R_709_2,
        (id)kVTCompressionPropertyKey_YCbCrMatrix: (id)kCMFormatDescriptionYCbCrMatrix_ITU_R_709_2,
        (id)kVTCompressionPropertyKey_Quality: @(1.0 - crf / (hevc ? 56.0 : 51.0)),
    } mutableCopy];
    if (cap) props[(id)kVTCompressionPropertyKey_DataRateLimits] = @[@(cap / 8), @1];
    for (NSString *key in props) {
        status = VTSessionSetProperty(e->session, (__bridge CFStringRef)key, (__bridge CFTypeRef)props[key]);
        if (status) return [NSString stringWithFormat:@"VideoToolbox rejected %@ (%d)", key, status];
    }
    status = VTCompressionSessionPrepareToEncodeFrames(e->session);
    if (status) return [NSString stringWithFormat:@"Cannot prepare hardware encoder (%d)", status];
    return nil;
}

int32_t be_open(const uint8_t *path, size_t length, uint32_t width, uint32_t height,
                uint32_t fps, uint32_t hevc, uint32_t crf, uint64_t cap, uint32_t fast,
                uint32_t realtime, uint32_t queued, uint64_t *handle, uint8_t *error, size_t size) {
    @autoreleasepool {
        NSString *name = [[NSString alloc] initWithBytes:path length:length encoding:NSUTF8StringEncoding];
        if (!name.length || memchr(path, 0, length) || !width || !height || ((width | height) & 1) ||
            width > INT32_MAX || height > INT32_MAX || !fps || crf > 51 || (cap && cap < 8))
            return errorMessage(error, size, @"Invalid output path or encoder configuration");
        NSString *ext = name.pathExtension.lowercaseString;
        if (![ext isEqual:@"mov"] && ![ext isEqual:@"mp4"])
            return errorMessage(error, size, @"Expected a .mov or .mp4 output path");
        BEEncoder *e = [BEEncoder new];
        e->started = nowMs();
        e->width = width;
        e->height = height;
        NSError *cause = nil;
        e->writer = [[AVAssetWriter alloc] initWithURL:[NSURL fileURLWithPath:name]
            fileType:[ext isEqual:@"mov"] ? AVFileTypeQuickTimeMovie : AVFileTypeMPEG4 error:&cause];
        if (!e->writer) return errorMessage(error, size, cause.description);
        e->writer.shouldOptimizeForNetworkUse = fast;
        e->writer.movieTimeScale = trackScale;
        if (queued) {
            // Hardware startup overlaps Metal initialization, decoding and the backdrop bake.
            e->queue = dispatch_queue_create("screenplay.videotoolbox", DISPATCH_QUEUE_SERIAL);
            e->slots = dispatch_semaphore_create(queued);
            dispatch_async(e->queue, ^{
                @autoreleasepool {
                    NSString *failure = prepareSession(e, fps, hevc, crf, cap, realtime);
                    if (failure) e.failure = failure;
                }
            });
        } else {
            NSString *failure = prepareSession(e, fps, hevc, crf, cap, realtime);
            if (failure) return errorMessage(error, size, failure);
        }
        *handle = (uint64_t)CFBridgingRetain(e);
        return 0;
    }
}

static void submit(BEEncoder *e, CVPixelBufferRef frame, int64_t pts, int64_t duration) {
    VTEncodeInfoFlags flags = 0;
    OSStatus status = VTCompressionSessionEncodeFrame(e->session, frame, CMTimeMake(pts, 1000000000),
        CMTimeMake(duration, 1000000000), NULL, NULL, &flags);
    if (status || (flags & kVTEncodeInfo_FrameDropped))
        e.failure = [NSString stringWithFormat:@"Encode failed (status %d, flags %u)", status, flags];
}

int32_t be_push(uint64_t handle, uint64_t buffer, int64_t pts, int64_t duration,
                uint8_t *error, size_t size) {
    @autoreleasepool {
        BEEncoder *e = (__bridge BEEncoder *)(void *)handle;
        if (e.failure) return errorMessage(error, size, e.failure);
        CVPixelBufferRef frame = (CVPixelBufferRef)buffer;
        if (!frame || CVPixelBufferGetWidth(frame) != e->width || CVPixelBufferGetHeight(frame) != e->height ||
            CVPixelBufferGetPixelFormatType(frame) != kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
            return errorMessage(error, size, @"Expected a matching 420v pixel buffer");
        if (pts != e->endNs || duration <= 0 || INT64_MAX - pts < duration)
            return errorMessage(error, size, @"Expected contiguous positive frame durations starting at zero");
        if (e->queue) {
            // Keep the IOSurface alive after the producer returns it to the pool.
            // A full queue blocks the producer before it can allocate another frame.
            dispatch_semaphore_wait(e->slots, DISPATCH_TIME_FOREVER);
            CVPixelBufferRetain(frame);
            dispatch_async(e->queue, ^{
                @autoreleasepool {
                    if (!e.failure) submit(e, frame, pts, duration);
                    CVPixelBufferRelease(frame);
                    dispatch_semaphore_signal(e->slots);
                }
            });
        } else {
            submit(e, frame, pts, duration);
        }
        if (e.failure) return errorMessage(error, size, e.failure);
        e->submitted++;
        e->endNs = pts + duration;
        return 0;
    }
}

int32_t be_set_audio(uint64_t handle, const uint8_t *path, size_t length,
                     uint8_t *error, size_t size) {
    @autoreleasepool {
        BEEncoder *e = (__bridge BEEncoder *)(void *)handle;
        if (e.failure) return errorMessage(error, size, e.failure);
        if (e->input || e->writer.status != AVAssetWriterStatusUnknown)
            return errorMessage(error, size, @"Audio track must be attached before encoding starts");
        NSString *name = [[NSString alloc] initWithBytes:path length:length encoding:NSUTF8StringEncoding];
        if (!name.length || memchr(path, 0, length))
            return errorMessage(error, size, @"Invalid audio file path");
        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:[NSURL fileURLWithPath:name] options:nil];
        __block AVAssetTrack *track = nil;
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        [asset loadTracksWithMediaType:AVMediaTypeAudio completionHandler:^(NSArray<AVAssetTrack *> *tracks, NSError *__unused err) {
            track = [tracks firstObject];
            dispatch_semaphore_signal(sem);
        }];
        dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
        if (!track)
            return errorMessage(error, size, [NSString stringWithFormat:@"No audio track in %@", name]);
        NSError *cause = nil;
        AVAssetReader *reader = [[AVAssetReader alloc] initWithAsset:asset error:&cause];
        if (!reader) return errorMessage(error, size, cause.description ?: @"Cannot open audio reader");
        NSDictionary *readSettings = @{
            AVFormatIDKey: @(kAudioFormatLinearPCM),
            AVSampleRateKey: @(48000),
            AVNumberOfChannelsKey: @(2),
            AVLinearPCMBitDepthKey: @(16),
            AVLinearPCMIsFloatKey: @NO,
            AVLinearPCMIsBigEndianKey: @NO,
            AVLinearPCMIsNonInterleaved: @NO,
        };
        AVAssetReaderTrackOutput *output = [[AVAssetReaderTrackOutput alloc] initWithTrack:track outputSettings:readSettings];
        output.alwaysCopiesSampleData = NO;
        if (![reader canAddOutput:output])
            return errorMessage(error, size, @"Cannot decode audio track to 48 kHz stereo PCM");
        [reader addOutput:output];
        NSDictionary *writeSettings = @{
            AVFormatIDKey: @(kAudioFormatMPEG4AAC),
            AVSampleRateKey: @(48000),
            AVNumberOfChannelsKey: @(2),
            AVEncoderBitRateKey: @(192000),
        };
        AVAssetWriterInput *audioInput = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeAudio
            outputSettings:writeSettings];
        audioInput.expectsMediaDataInRealTime = NO;
        if (![e->writer canAddInput:audioInput])
            return errorMessage(error, size, @"Cannot add AAC audio track to AVAssetWriter");
        [e->writer addInput:audioInput];
        e->audioReader = reader;
        e->audioOutput = output;
        e->audioInput = audioInput;
        e->lastAudioSec = -1.0;
        e->audioDone = NO;
        e->audioStarted = NO;
        return 0;
    }
}

void be_abort(uint64_t handle) {
    @autoreleasepool {
        BEEncoder *e = CFBridgingRelease((CFTypeRef)handle);
        e.failure = @"Encoding cancelled";
        if (e->queue) dispatch_sync(e->queue, ^{});
        if (e->session) VTCompressionSessionInvalidate(e->session);
        if (e->audioReader && e->audioReader.status == AVAssetReaderStatusReading) [e->audioReader cancelReading];
    }
}

int32_t be_finish(uint64_t handle, uint64_t *frames, uint64_t *bytes, uint64_t *wall,
                  uint8_t *error, size_t size) {
    @autoreleasepool {
        BEEncoder *e = CFBridgingRelease((CFTypeRef)handle);
        if (e->queue) dispatch_sync(e->queue, ^{});
        if (e.failure) {
            if (e->session) VTCompressionSessionInvalidate(e->session);
            return errorMessage(error, size, e.failure);
        }
        OSStatus status = VTCompressionSessionCompleteFrames(e->session, kCMTimeInvalid);
        VTCompressionSessionInvalidate(e->session);
        if (e.failure) return errorMessage(error, size, e.failure);
        if (status || !e->written || e->written != e->submitted)
            return errorMessage(error, size, [NSString stringWithFormat:
                @"Encoder drain failed (%d), %llu of %llu frames written", status, e->written, e->submitted]);
        [e->input markAsFinished];
        if (e->audioInput && !e->audioDone) {
            pumpAudio(e, (double)e->endNs / 1000000000.0, YES);
            if (e.failure) return errorMessage(error, size, e.failure);
            if (!e->audioDone) {
                [e->audioInput markAsFinished];
                e->audioDone = YES;
            }
        }
        [e->writer endSessionAtSourceTime:CMTimeMake(e->endNs, 1000000000)];
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        [e->writer finishWritingWithCompletionHandler:^{ dispatch_semaphore_signal(done); }];
        if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC)))
            return errorMessage(error, size, @"Timed out finishing AVAssetWriter");
        if (e->audioReader && e->audioReader.status == AVAssetReaderStatusReading) [e->audioReader cancelReading];
        if (e->writer.status != AVAssetWriterStatusCompleted)
            return errorMessage(error, size, e->writer.error.description ?: @"Cannot finish writing");
        NSNumber *length = nil;
        NSError *cause = nil;
        if (![e->writer.outputURL getResourceValue:&length forKey:NSURLFileSizeKey error:&cause])
            return errorMessage(error, size, cause.description);
        *frames = e->written;
        *bytes = length.unsignedLongLongValue;
        *wall = nowMs() - e->started;
        return 0;
    }
}
