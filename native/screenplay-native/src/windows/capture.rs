//! Recording one window with Windows.Graphics.Capture (CreateForWindow: no picker, no consent
//! prompt, cursor and border off). Frames carry QPC presentation times, converted to epoch ms,
//! are encoded to JPEG by Windows.Graphics.Imaging, and are written under screenplay's own names
//! through `crate::frames`, so `framesOnDisk` can read the folder back.

use super::Api;
use crate::frames::{self, Frame, Summary};
use crate::protocol::*;
use ::windows::{
    Foundation::{PropertyType, PropertyValue},
    Graphics::{
        Capture::*,
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
        Imaging::*,
    },
    Storage::Streams::{Buffer, DataReader, InMemoryRandomAccessStream},
    Win32::{
        Foundation::{HMODULE, HWND},
        Graphics::{Direct3D::D3D_DRIVER_TYPE_HARDWARE, Direct3D11::*, Dxgi::IDXGIDevice},
        System::{
            Performance::*,
            WinRT::{
                Direct3D11::CreateDirect3D11DeviceFromDXGIDevice,
                Graphics::Capture::IGraphicsCaptureItemInterop, *,
            },
        },
    },
    core::{HSTRING, Interface, factory},
};
use serde_json::json;
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

pub struct Capture {
    pub origin: f64,
    /// When the session had started, epoch ms.
    pub started: f64,
    pub width: i32,
    pub height: i32,
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<Reply>>,
}
impl Capture {
    pub fn start(hwnd: isize, dir: &str, quality: f64) -> Result<Self, ProtoError> {
        let dir = PathBuf::from(dir);
        std::fs::create_dir_all(&dir).map_err(io_error)?;
        // Refuse overwriting any existing files, including prior captures.
        if std::fs::read_dir(&dir).map_err(io_error)?.next().is_some() {
            return Err(ProtoError::new(
                "directory_not_empty",
                "Choose an empty capture directory to preserve existing files.",
            ));
        }
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let (tx, rx) = mpsc::sync_channel(1);
        let worker = thread::spawn(move || {
            run(hwnd, quality, Output::Recording { dir: &dir, stop: &flag, ready: tx })
        });
        match rx.recv() {
            Ok((origin, started, width, height)) => Ok(Self {
                origin,
                started,
                width,
                height,
                stop,
                worker: Some(worker),
            }),
            Err(_) => Err(worker.join().ok().and_then(Result::err).unwrap_or_else(|| {
                ProtoError::new("capture_failed", "Restart the helper because capture initialization stopped unexpectedly.")
            })),
        }
    }
    pub fn stop(mut self) -> Reply {
        self.stop.store(true, Ordering::Release);
        self.worker.take().unwrap().join().map_err(|_| {
            ProtoError::new(
                "capture_failed",
                "Restart capture because its worker stopped unexpectedly.",
            )
        })?
    }
}
impl Drop for Capture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(w) = self.worker.take() {
            let _ = w.join();
        }
    }
}
fn io_error(e: impl std::fmt::Display) -> ProtoError {
    eprintln!("capture I/O: {e}");
    ProtoError::new(
        "capture_failed",
        "The frames could not be written: choose an empty writable capture directory with enough free space.",
    )
}

enum Output<'a> {
    Recording {
        dir: &'a Path,
        stop: &'a AtomicBool,
        ready: mpsc::SyncSender<(f64, f64, i32, i32)>,
    },
    Screenshot { path: &'a str },
}

pub fn screenshot(hwnd: isize, path: &str, quality: f64) -> Reply {
    run(hwnd, quality, Output::Screenshot { path })
}

fn run(hwnd: isize, quality: f64, output: Output<'_>) -> Reply {
    unsafe { RoInitialize(RO_INIT_MULTITHREADED).api()? };
    let result = (|| {
        let (pool, session, width, height, offset) = unsafe { setup(hwnd)? };
        let origin = now_ms();
        let result = session.StartCapture().api().and_then(|_| {
            let started = now_ms();
            if let Output::Recording { ready, .. } = &output {
                let _ = ready.send((origin, started, width, height));
            }
            record(&pool, output, quality, width, height, offset, origin, started)
        });
        let close = session.Close().api().and(pool.Close().api());
        result.and_then(|v| close.map(|_| v))
    })();
    unsafe { RoUninitialize() };
    result
}

unsafe fn setup(
    hwnd: isize,
) -> Result<(
    Direct3D11CaptureFramePool,
    GraphicsCaptureSession,
    i32,
    i32,
    f64,
), ProtoError> {
    unsafe {
        if !GraphicsCaptureSession::IsSupported().api()? {
            return Err(ProtoError::new(
                "capture_unavailable",
                "Use a Windows build and graphics device supporting Windows.Graphics.Capture.",
            ));
        }
        let mut device = None;
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            None,
        )
        .api()?;
        let dxgi: IDXGIDevice = device.unwrap().cast().api()?;
        let device: IDirect3DDevice = CreateDirect3D11DeviceFromDXGIDevice(&dxgi)
            .api()?
            .cast()
            .api()?;
        let interop: IGraphicsCaptureItemInterop =
            factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>().api()?;
        let item: GraphicsCaptureItem = interop.CreateForWindow(HWND(hwnd as *mut _)).api()?;
        let size = item.Size().api()?;
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            3,
            size,
        )
        .api()?;
        let session = pool.CreateCaptureSession(&item).api()?;
        session.SetIsCursorCaptureEnabled(false).api()?;
        session.SetIsBorderRequired(false).api()?;
        if session.IsCursorCaptureEnabled().api()? || session.IsBorderRequired().api()? {
            return Err(ProtoError::new(
                "capture_unsafe",
                "Use isolated mode because cursor or border suppression was not accepted.",
            ));
        }
        let mut frequency = 0;
        let mut counter = 0;
        QueryPerformanceFrequency(&mut frequency).api()?;
        // Pair wall time with the middle of two QPC reads to limit calibration error.
        QueryPerformanceCounter(&mut counter).api()?;
        let wall = now_ms();
        let mut after = 0;
        QueryPerformanceCounter(&mut after).api()?;
        let offset = wall - (counter as f64 + after as f64) * 500.0 / frequency as f64;
        Ok((pool, session, size.Width, size.Height, offset))
    }
}
#[allow(clippy::too_many_arguments)]
fn record(
    pool: &Direct3D11CaptureFramePool,
    output: Output<'_>,
    quality: f64,
    width: i32,
    height: i32,
    offset: f64,
    origin: f64,
    started: f64,
) -> Reply {
    let mut frames: Vec<Frame> = vec![];
    let mut diagnostics = vec![];
    let mut dropped = 0u64;
    let write_stats = matches!(output, Output::Recording { .. })
        && std::env::var("SCREENPLAY_NATIVE_CAPTURE_STATS").as_deref() == Ok("1");
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut pixels = Vec::new();
    let mut jpeg = Vec::new();
    let properties = BitmapPropertySet::new().api()?;
    properties
        .Insert(
            &HSTRING::from("ImageQuality"),
            &BitmapTypedValue::Create(
                &PropertyValue::CreateSingle((quality / 100.0) as f32).api()?,
                PropertyType::Single,
            )
            .api()?,
        )
        .api()?;
    let dir = loop {
        match &output {
            Output::Recording { stop, dir, .. } if stop.load(Ordering::Acquire) => break dir,
            Output::Screenshot { .. } if Instant::now() >= deadline => {
                return Err(ProtoError::new(
                    "capture_failed",
                    "No frame arrived within five seconds: check the window is visible and retry.",
                ));
            }
            _ => {}
        }
        let frame = match pool.TryGetNextFrame() {
            Ok(frame) => frame,
            Err(e) => {
                // WinRT returns S_OK with a null interface when the pool is empty.
                // windows-rs represents that null result as Error(S_OK).
                if e.code().is_ok() || e.code().0 == 0x80004003u32 as i32 {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                }
                return Err(super::os_error(e));
            }
        };
        let size = frame.ContentSize().api()?;
        if size.Width != width || size.Height != height {
            dropped += 1;
            frame.Close().api()?;
            continue;
        }
        let arrived = now_ms();
        let t = offset + frame.SystemRelativeTime().api()?.Duration as f64 / 10000.0;
        let encode_start = std::time::Instant::now();
        let bitmap = SoftwareBitmap::CreateCopyFromSurfaceAsync(&frame.Surface().api()?)
            .api()?
            .join()
            .api()?;
        let bw = bitmap.PixelWidth().api()? as usize;
        let bh = bitmap.PixelHeight().api()? as usize;
        let buffer = Buffer::Create((bw * bh * 4) as u32).api()?;
        bitmap.CopyToBuffer(&buffer).api()?;
        pixels.resize(buffer.Length().api()? as usize, 0);
        DataReader::FromBuffer(&buffer)
            .api()?
            .ReadBytes(&mut pixels)
            .api()?;
        bitmap.Close().api()?;
        frame.Close().api()?;
        // Frame-pool surfaces may be padded; encode only ContentSize.
        let row_bytes = width as usize * 4;
        if bw < width as usize || bh < height as usize || pixels.len() < bw * bh * 4 {
            return Err(ProtoError::new("capture_failed", "The frame surface is too small: retry capture."));
        }
        if bw != width as usize {
            for y in 1..height as usize {
                let start = y * bw * 4;
                pixels.copy_within(start..start + row_bytes, y * row_bytes);
            }
        }
        let bgra = &pixels[..row_bytes * height as usize];
        let mut sum = [0u64; 3];
        let mut hash = 14695981039346656037u64;
        if write_stats {
            for pixel in bgra.chunks_exact(4) {
                for (c, v) in [pixel[2], pixel[1], pixel[0]].into_iter().enumerate() {
                    sum[c] += v as u64;
                    hash = (hash ^ v as u64).wrapping_mul(1099511628211);
                }
            }
        }
        let stream = InMemoryRandomAccessStream::new().api()?;
        let encoder = BitmapEncoder::CreateWithEncodingOptionsAsync(
            BitmapEncoder::JpegEncoderId().api()?,
            &stream,
            &properties,
        )
        .api()?
        .join()
        .api()?;
        encoder
            .SetPixelData(
                BitmapPixelFormat::Bgra8,
                BitmapAlphaMode::Ignore,
                width as u32,
                height as u32,
                96.0,
                96.0,
                bgra,
            )
            .api()?;
        encoder.FlushAsync().api()?.join().api()?;
        let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0).api()?).api()?;
        let len = stream.Size().api()? as u32;
        reader.LoadAsync(len).api()?.join().api()?;
        jpeg.resize(len as usize, 0);
        reader.ReadBytes(&mut jpeg).api()?;
        reader.Close().api()?;
        stream.Close().api()?;
        let dir = match &output {
            Output::Screenshot { path } => {
                frames::write_screenshot(path, |tmp| std::fs::write(tmp, &jpeg).map_err(|e| e.to_string()))?;
                return Ok(json!({ "width": width, "height": height }));
            }
            Output::Recording { dir, .. } => dir,
        };
        let file = frames::write_frame(dir, frames.len() as u64, t, origin, |tmp| {
            std::fs::write(tmp, &jpeg).map_err(|e| e.to_string())
        })
        .map_err(io_error)?;
        let encode_ms = encode_start.elapsed().as_secs_f64() * 1000.0;
        frames.push(Frame { t, file, arrived, encode_ms });
        if write_stats {
            diagnostics.push(json!({"t":t,"fnv1a64":format!("{hash:016x}"),"meanRgb":sum.map(|v|v as f64/(width as f64*height as f64))}));
        }
    };
    let stopped = now_ms();
    // Opt-in per-frame content hashes and means (`SCREENPLAY_NATIVE_CAPTURE_STATS=1`).
    if write_stats {
        std::fs::write(
            dir.join("capture-stats.json"),
            serde_json::to_vec(&json!({"width":width,"height":height,"frames":diagnostics,"dropped":dropped,"cursor":false,"border":false})).unwrap(),
        )
        .map_err(io_error)?;
    }
    Ok(frames::index(
        frames,
        Summary {
            origin,
            started,
            stopped,
            idle: 0,
            dropped,
            frame_size: (width as usize, height as usize),
        },
    ))
}
