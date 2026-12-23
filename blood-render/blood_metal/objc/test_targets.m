// Headless stand-ins for a video encoder's pixel buffer and a drawable's texture.
#import <Metal/Metal.h>
#import <CoreVideo/CoreVideo.h>

void *bm_test_nv12(uint w, uint h) {
    @autoreleasepool {
        CVPixelBufferRef pb = NULL;
        NSDictionary *attrs = @{(__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{},
                                (__bridge NSString *)kCVPixelBufferMetalCompatibilityKey: @YES};
        CVPixelBufferCreate(NULL,w,h,kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                            (__bridge CFDictionaryRef)attrs,&pb);
        return pb;
    }
}

int bm_test_compare(void *pb, const uint8_t *i420, size_t len) {
    if (!pb) return 0;
    size_t w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb);
    if (len != w*h*3/2 || CVPixelBufferLockBaseAddress(pb,kCVPixelBufferLock_ReadOnly)) return 0;
    int equal = 1;
    for (int plane=0; plane<2; ++plane) {
        const uint8_t *data = CVPixelBufferGetBaseAddressOfPlane(pb,plane);
        size_t stride = CVPixelBufferGetBytesPerRowOfPlane(pb,plane);
        for (size_t y=0; y<(h>>plane); ++y) {
            for (size_t x=0; x<w; ++x) {
                size_t index = plane ? w*h + (x%2)*w*h/4 + y*w/2 + x/2 : y*w+x;
                if (data[y*stride+x] != i420[index]) equal = 0;
            }
        }
    }
    CVPixelBufferUnlockBaseAddress(pb,kCVPixelBufferLock_ReadOnly);
    return equal;
}

void *bm_test_bgra(uint w, uint h) {
    @autoreleasepool {
        MTLTextureDescriptor *d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
            width:w height:h mipmapped:NO];
        d.usage = MTLTextureUsageRenderTarget;
        d.storageMode = MTLStorageModeShared;
        return (__bridge_retained void *)[MTLCreateSystemDefaultDevice() newTextureWithDescriptor:d];
    }
}

uint bm_test_pixel(void *ptr) {
    @autoreleasepool {
        uint pixel = 0;
        [(__bridge id<MTLTexture>)ptr getBytes:&pixel bytesPerRow:4
            fromRegion:MTLRegionMake2D(0,0,1,1) mipmapLevel:0];
        return pixel;
    }
}

void bm_test_release(void *ref) {
    @autoreleasepool { if (ref) CFRelease(ref); }
}
