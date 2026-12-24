# blood_encode

Blood 0.0.19 requires `blood_encode` and its sibling `blood_yuv` in the same workspace for the local path dependency. A consumer declares `allow_ffi: true` on its `blood_encode` dependency. The hardware path requires macOS and a hardware encoder for the selected codec.

## Pixel buffers and video

Provide `blood_encode.VideoToolbox` at the application root. The pool and encoder are linear handles. Use each encoder from one producer.

1. Open `PixelBufferPool.open(width, height)` with positive, even dimensions. Open `VideoEncoder.open(out_path, cfg)` with matching dimensions and a new MP4 or MOV path.
2. Call `pool.acquire()` for each frame. The returned `u64` is a retained, IOSurface-backed `CVPixelBufferRef` in video-range NV12 with BT.709 attachments.
3. Render into both Metal planes and wait for GPU completion. For CPU input, call `pool.upload_nv12(handle, y, uv)` with tightly packed planes. The upload accounts for Core Video row padding.
4. Call `encoder.push_pixel_buffer(handle, pts_ns, duration_ns)`. Start at zero. For each frame, subtract its timestamp from the next timestamp to get the duration. Extend the duration of a repeated frame to cover the entire run.
5. Call `pool.release(handle)` once, including on failure. Only pass live handles to the pool and encoder.
6. Call `encoder.finish()` to drain VideoToolbox and close the file. It returns `encoded_frames`, `output_bytes`, and `wall_ms` from open through finalization. If submission fails, call `encoder.abort()`. Close the pool with `pool.close()`.

The writer uses 60,000 ticks per second. This represents 60 fps exactly and accommodates long holds in the 32-bit sample duration field. The encoder disables frame reordering. It checks both submission and callback errors and compares the final sample count with the number of submissions.

### Queued encoding

`queued_frames` defaults to zero for synchronous startup and submission. A positive value starts the hardware session on a serial dispatch queue and limits how many completed pixel buffers the producer can submit ahead of VideoToolbox. The queue retains each buffer through submission, so the producer can still release it after `push_pixel_buffer`. Check both push and finish for errors, including hardware startup failures. Finish and abort both wait for the queue before invalidating the session.

`screenplay_gpu` overlaps this startup with Metal setup and backdrop drawing. Metal accepts three submissions at once. The encoder accepts one additional buffer during exports and five during drafts. Both use H.264 High with frame reordering disabled. Drafts use real-time encoding and skip fast start. Exports keep the movie metadata before the media data.

## Quality and rate limits

`VideoEncoderConfig` requires `width`, `height`, `fps`, and `codec` (`.H264` High or `.Hevc` Main). Defaults are `crf_equiv = 18`, `fast_start = true`, `realtime = false`, and `max_bitrate_bps = 0` for uncapped output. A positive cap of at least 8 bits per second sets a one-second VideoToolbox data rate limit in whole bytes. Container overhead is separate.

The range for `crf_equiv` is 0 through 51. The bridge sets VideoToolbox Quality to `1 - crf_equiv / 51` for H.264 and `1 - crf_equiv / 56` for HEVC. These curves approximate x264 quality. Neither codec guarantees lossless output at zero.

The calibration used FFmpeg's `testsrc2` at 640×360, 60 fps, for 120 frames. Both hardware codecs and libx264's default preset encoded the same NV12 bytes without a rate cap. FFmpeg measured decoded SSIM against the source with matching BT.709 color tags. The results below describe one clip on Apple silicon. Screen content and encoder hardware can change the relationship.

| CRF | libx264 | H.264 hardware | HEVC hardware |
| --- | ------: | -------------: | ------------: |
| 18  | 0.99735 |        0.99653 |       0.99725 |
| 23  | 0.99258 |        0.99355 |       0.99254 |
| 28  | 0.98286 |        0.98487 |       0.98368 |

## Pipe writers

Provide `std.sys.Process`. Both constructors take an executable path and a vector of output arguments. The child inherits stdout and stderr. Each call to `write_frame` writes one complete, tightly packed frame.

- `PipeSink.ffmpeg(program, format, width, height, fps, output_args)` takes `.I420` or `.Rgba`. The arguments follow the rawvideo input and select the codec, muxer, and output file.
- `PipeSink.gifski(program, width, height, fps, output_args)` takes RGBA and converts it to BT.709 I420 for gifski's YUV4MPEG2 stdin. Composite alpha first. Include `--output` and a path in the arguments. The installed gifski must support `--y4m-color-override`.

Call `finish()` to close stdin and check the exit status. If a write fails, call `abort()` to reap the child.
