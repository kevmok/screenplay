//! Recording one window with ScreenCaptureKit. Frames arrive as sRGB BGRA buffers stamped on the
//! host clock; each is converted to epoch ms, encoded to JPEG by ImageIO on a worker thread, and
//! written into the take's frames folder under screenplay's own names
//! (`f000012-t480.jpg`: order, then ms from the capture's origin), so `framesOnDisk` can read the
//! folder back. Only the target window is captured: never a display, never another app's window.

use super::ffi::*;
use super::screen;
use crate::protocol::{now_ms, CaptureParams, ProtoError, Reply};
use crate::Out;
use core_foundation::base::{CFType, TCFType};
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::string::CFString;
use core_foundation::url::CFURL;
use core_graphics::color_space::{kCGColorSpaceSRGB, CGColorSpace};
use core_graphics::data_provider::CGDataProvider;
use core_graphics::image::CGImage;
use screencapturekit::cm::{CMSampleBufferSCExt, SCFrameStatus};
use screencapturekit::prelude::*;
use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

struct Frame {
    t: f64,
    file: String,
    arrived: f64,
    encode_ms: f64,
}

#[derive(Default)]
struct Shared {
    frames: Mutex<Vec<Frame>>,
    dropped: AtomicU64,
    idle: AtomicU64,
    next: AtomicU64,
    size: Mutex<Option<(usize, usize)>>,
}

struct Job {
    index: u64,
    t: f64,
    arrived: f64,
    width: usize,
    height: usize,
    bytes_per_row: usize,
    data: Vec<u8>,
}

pub struct Running {
    stream: SCStream,
    shared: Arc<Shared>,
    tx: Option<SyncSender<Job>>,
    workers: Vec<JoinHandle<()>>,
    origin: f64,
    started: f64,
    expected: (u32, u32),
}

fn failed(what: impl std::fmt::Display) -> ProtoError {
    ProtoError::new("capture_failed", format!("{what}: check Screen Recording is on for the app that started screenplay."))
}

/// Epoch ms minus host-clock ms, read with the smallest gap between the two clocks.
fn clock_offset_ms() -> f64 {
    (0..5)
        .map(|_| {
            let a = host_seconds();
            let e = now_ms();
            let b = host_seconds();
            (b - a, e - (a + b) / 2.0 * 1000.0)
        })
        .min_by(|x, y| x.0.total_cmp(&y.0))
        .map(|(_, o)| o)
        .unwrap_or(0.0)
}

fn encode_jpeg(job: Job, path: &std::path::Path, quality: f64) -> Result<(), String> {
    let (width, height, bytes_per_row) = (job.width, job.height, job.bytes_per_row);
    let cs = unsafe { CGColorSpace::create_with_name(kCGColorSpaceSRGB) }.ok_or("no sRGB color space")?;
    let data = Arc::new(job.data);
    let provider = CGDataProvider::from_buffer(data);
    // BGRA little-endian with the alpha byte skipped: a window's transparent corners come out black.
    const BYTE_ORDER_32_LITTLE: u32 = 2 << 12;
    const ALPHA_NONE_SKIP_FIRST: u32 = 6;
    let image = CGImage::new(
        width,
        height,
        8,
        32,
        bytes_per_row,
        &cs,
        BYTE_ORDER_32_LITTLE | ALPHA_NONE_SKIP_FIRST,
        &provider,
        false,
        0,
    );
    let url = CFURL::from_path(path, false).ok_or("bad frame path")?;
    let ty = CFString::from_static_string("public.jpeg");
    unsafe {
        let dest = CGImageDestinationCreateWithURL(url.as_concrete_TypeRef(), ty.as_concrete_TypeRef(), 1, std::ptr::null());
        if dest.is_null() {
            return Err("ImageIO could not open the frame file".into());
        }
        let dest = CFType::wrap_under_create_rule(dest);
        let key = CFString::wrap_under_get_rule(kCGImageDestinationLossyCompressionQuality);
        let props = CFDictionary::from_CFType_pairs(&[(key, CFNumber::from(quality / 100.0))]);
        CGImageDestinationAddImage(dest.as_CFTypeRef(), &*image as *const core_graphics::image::CGImageRef as *const std::ffi::c_void, props.as_concrete_TypeRef());
        if !CGImageDestinationFinalize(dest.as_CFTypeRef()) {
            return Err("ImageIO could not write the frame".into());
        }
    }
    Ok(())
}

fn worker(rx: Arc<Mutex<Receiver<Job>>>, shared: Arc<Shared>, dir: PathBuf, origin: f64, quality: f64) {
    loop {
        let job = { rx.lock().unwrap().recv() };
        let Ok(job) = job else { return };
        let rel = (job.t - origin).round() as i64;
        let file = format!("f{:06}-t{}.jpg", job.index, rel);
        let tmp = dir.join(format!(".{file}.part"));
        let (index, t, arrived) = (job.index, job.t, job.arrived);
        let t0 = std::time::Instant::now();
        // Written under a temporary name and renamed, so a half-written frame never has a frame's name.
        match encode_jpeg(job, &tmp, quality).and_then(|_| std::fs::rename(&tmp, dir.join(&file)).map_err(|e| e.to_string())) {
            Ok(()) => shared.frames.lock().unwrap().push(Frame {
                t,
                file,
                arrived,
                encode_ms: t0.elapsed().as_secs_f64() * 1000.0,
            }),
            Err(e) => {
                eprintln!("frame {index} not written: {e}");
                shared.dropped.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
}

pub fn start(p: &CaptureParams, _out: Out) -> Result<(Running, serde_json::Value), ProtoError> {
    if !unsafe { CGPreflightScreenCaptureAccess() } {
        return Err(ProtoError::new(
            "permission_denied",
            "Screen Recording is off for the app that started screenplay: turn it on in System Settings > Privacy & Security > Screen & System Audio Recording.",
        ));
    }
    let dir = PathBuf::from(&p.dir);
    std::fs::create_dir_all(&dir).map_err(|e| failed(format!("Could not make {}: {e}", p.dir)))?;
    let content = SCShareableContent::create()
        .with_exclude_desktop_windows(true)
        .with_on_screen_windows_only(false)
        .get()
        .map_err(|e| failed(format!("ScreenCaptureKit listed no content ({e})")))?;
    let windows = content.windows();
    let win = windows
        .iter()
        .find(|w| w.window_id() as u64 == p.window_id)
        .ok_or_else(|| ProtoError::new("window_not_found", format!("ScreenCaptureKit has no window {}: call windows again.", p.window_id)))?;
    let f = win.frame();
    let (cx, cy) = (f.origin.x + f.size.width / 2.0, f.origin.y + f.size.height / 2.0);
    let scale = screen::scale_at(cx, cy);
    let (w_px, h_px) = ((f.size.width * scale).round() as u32, (f.size.height * scale).round() as u32);

    let mut cfg = SCStreamConfiguration::new()
        .with_width(w_px)
        .with_height(h_px)
        .with_pixel_format(PixelFormat::BGRA)
        .with_shows_cursor(p.cursor)
        .with_fps(p.fps)
        .with_queue_depth(6);
    cfg.set_color_space_name("kCGColorSpaceSRGB").map_err(|e| failed(format!("Bad color space ({e})")))?;

    let filter = match p.filter.as_str() {
        "window" => SCContentFilter::create().with_window(win).build(),
        "app" | "windows" | "windows-nochild" => {
            let (display_id, db) = screen::display_at(cx, cy);
            let display = content
                .displays()
                .into_iter()
                .find(|d| d.display_id() == display_id)
                .ok_or_else(|| failed("The window's display is not shareable"))?;
            // A display-bound filter: only the stage rectangle, and only the target's windows in it.
            cfg.set_source_rect(screencapturekit::cg::CGRect::new(f.origin.x - db.x, f.origin.y - db.y, f.size.width, f.size.height));
            if p.filter != "app" {
                cfg.set_includes_child_windows(p.filter == "windows").map_err(|e| failed(format!("includeChildWindows ({e})")))?;
            }
            let b = SCContentFilter::create().with_display(&display);
            if p.filter == "app" {
                let app = win.owning_application().ok_or_else(|| failed("The window has no owning app"))?;
                b.with_including_applications(&[&app], &[]).build()
            } else {
                b.with_including_windows(&[win]).build()
            }
        }
        other => {
            return Err(ProtoError::new("bad_params", format!("No capture filter \"{other}\": use window, app, windows or windows-nochild.")))
        }
    }
    .map_err(|e| failed(format!("Could not make the content filter ({e})")))?;

    let shared = Arc::new(Shared::default());
    let (tx, rx) = sync_channel::<Job>(12);
    let rx = Arc::new(Mutex::new(rx));
    let offset = clock_offset_ms();
    let origin = now_ms();
    let workers = (0..4)
        .map(|_| {
            let (rx, shared, dir) = (rx.clone(), shared.clone(), dir.clone());
            let q = p.quality;
            std::thread::spawn(move || worker(rx, shared, dir, origin, q))
        })
        .collect();

    let handler_tx = tx.clone();
    let hs = shared.clone();
    let mut stream = SCStream::new(&filter, &cfg).map_err(|e| failed(format!("Could not make the stream ({e})")))?;
    stream
        .add_output_handler(
            move |sample: CMSampleBuffer, of: SCStreamOutputType| {
                if of != SCStreamOutputType::Screen {
                    return;
                }
                if sample.frame_status() != Some(SCFrameStatus::Complete) {
                    hs.idle.fetch_add(1, Ordering::Relaxed);
                    return;
                }
                let arrived = now_ms();
                let Some(pts) = sample.presentation_timestamp().as_seconds() else { return };
                let t = pts * 1000.0 + offset;
                let Some(pb) = sample.pixel_buffer() else { return };
                let Ok(g) = pb.lock_read_only() else { return };
                let (width, height, bytes_per_row) = (g.width(), g.height(), g.bytes_per_row());
                let Some(bytes) = (unsafe { g.as_slice() }) else { return };
                *hs.size.lock().unwrap() = Some((width, height));
                let index = hs.next.fetch_add(1, Ordering::Relaxed);
                let job = Job { index, t, arrived, width, height, bytes_per_row, data: bytes[..bytes_per_row * height].to_vec() };
                if let Err(TrySendError::Full(_) | TrySendError::Disconnected(_)) = handler_tx.try_send(job) {
                    hs.dropped.fetch_add(1, Ordering::Relaxed);
                }
            },
            SCStreamOutputType::Screen,
        )
        .map_err(|e| failed(format!("Could not take frames ({e})")))?;
    stream.start_capture().map_err(|e| failed(format!("The capture did not start ({e})")))?;
    let started = now_ms();
    let result = json!({
        "origin": origin,
        "width": w_px,
        "height": h_px,
        "scale": scale,
        "stage": { "width": f.size.width, "height": f.size.height },
        "filter": p.filter,
        "startMs": started - origin,
    });
    Ok((Running { stream, shared, tx: Some(tx), workers, origin, started, expected: (w_px, h_px) }, result))
}

fn percentile(v: &mut [f64], q: f64) -> f64 {
    if v.is_empty() {
        return f64::NAN;
    }
    v.sort_by(f64::total_cmp);
    v[((v.len() - 1) as f64 * q).round() as usize]
}

impl Running {
    pub fn stop(mut self) -> Reply {
        let stopped = now_ms();
        let err = self.stream.stop_capture().err();
        drop(self.tx.take());
        // The handler holds a sender too; dropping the stream releases it so the workers drain.
        drop(self.stream);
        for w in self.workers.drain(..) {
            let _ = w.join();
        }
        let mut frames = std::mem::take(&mut *self.shared.frames.lock().unwrap());
        frames.sort_by(|a, b| a.t.total_cmp(&b.t));
        let size = self.shared.size.lock().unwrap().unwrap_or((self.expected.0 as usize, self.expected.1 as usize));
        let mut latency: Vec<f64> = frames.iter().map(|f| f.arrived - f.t).collect();
        let mut encode: Vec<f64> = frames.iter().map(|f| f.encode_ms).collect();
        let span = match (frames.first(), frames.last()) {
            (Some(a), Some(b)) if frames.len() > 1 => b.t - a.t,
            _ => 0.0,
        };
        let mut gaps: Vec<f64> = frames.windows(2).map(|w| w[1].t - w[0].t).collect();
        let result = json!({
            "frames": frames.iter().map(|f| json!({ "t": f.t, "file": f.file, "arrived": f.arrived })).collect::<Vec<_>>(),
            "frameSize": { "width": size.0, "height": size.1 },
            "dropped": self.shared.dropped.load(Ordering::Relaxed),
            "stats": {
                "origin": self.origin,
                "seconds": (stopped - self.started) / 1000.0,
                "complete": frames.len(),
                "idle": self.shared.idle.load(Ordering::Relaxed),
                "fps": if span > 0.0 { (frames.len() - 1) as f64 / span * 1000.0 } else { 0.0 },
                "gapMs": { "p50": percentile(&mut gaps, 0.5), "p95": percentile(&mut gaps, 0.95), "max": percentile(&mut gaps, 1.0) },
                "ptsToArrivalMs": { "p50": percentile(&mut latency, 0.5), "p95": percentile(&mut latency, 0.95), "max": percentile(&mut latency, 1.0) },
                "encodeMs": { "p50": percentile(&mut encode, 0.5), "p95": percentile(&mut encode, 0.95), "max": percentile(&mut encode, 1.0) },
            },
        });
        match err {
            Some(e) => Err(failed(format!("The capture stopped with an error ({e})"))),
            None => Ok(result),
        }
    }
}
