use super::Api;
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
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

pub struct Capture {
    pub origin: f64,
    pub width: i32,
    pub height: i32,
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<ApiResult<Value>>>,
}
impl Capture {
    pub fn start(hwnd: isize, dir: &str, quality: u8) -> ApiResult<Self> {
        let dir = PathBuf::from(dir);
        std::fs::create_dir_all(&dir).map_err(io_error)?;
        // Refuse overwriting any existing files, including prior captures.
        if std::fs::read_dir(&dir).map_err(io_error)?.next().is_some() {
            return Err(ApiError::new(
                "directory_not_empty",
                "Choose an empty capture directory to preserve existing files.",
            ));
        }
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let (tx, rx) = mpsc::sync_channel(1);
        let worker = thread::spawn(move || {
            let setup = unsafe { setup(hwnd) };
            let (pool, session, width, height, offset) = match setup {
                Ok(v) => v,
                Err(e) => {
                    let _ = tx.send(Err(e));
                    return Ok(json!({}));
                }
            };
            let origin = epoch_ms();
            if let Err(e) = session.StartCapture().api() {
                let _ = tx.send(Err(e));
                return Ok(json!({}));
            }
            let _ = tx.send(Ok((origin, width, height)));
            let result = record(&pool, &dir, quality, width, height, offset, &flag);
            let close = session.Close().api().and_then(|_| pool.Close().api());
            unsafe {
                RoUninitialize();
            }
            result.and_then(|v| close.map(|_| v))
        });
        match rx.recv().map_err(|_| {
            ApiError::new(
                "capture_failed",
                "Restart the helper because capture initialization stopped unexpectedly.",
            )
        })? {
            Ok((origin, width, height)) => Ok(Self {
                origin,
                width,
                height,
                stop,
                worker: Some(worker),
            }),
            Err(e) => {
                let _ = worker.join();
                Err(e)
            }
        }
    }
    pub fn stop(mut self) -> ApiResult<Value> {
        self.stop.store(true, Ordering::Release);
        self.worker.take().unwrap().join().map_err(|_| {
            ApiError::new(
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
fn io_error(e: std::io::Error) -> ApiError {
    eprintln!("capture I/O: {e}");
    ApiError::new(
        "capture_io",
        "Choose an empty writable capture directory with enough free space.",
    )
}
unsafe fn setup(
    hwnd: isize,
) -> ApiResult<(
    Direct3D11CaptureFramePool,
    GraphicsCaptureSession,
    i32,
    i32,
    f64,
)> {
    unsafe {
        RoInitialize(RO_INIT_MULTITHREADED).api()?;
        if !GraphicsCaptureSession::IsSupported().api()? {
            return Err(ApiError::new(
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
            return Err(ApiError::new(
                "capture_unsafe",
                "Use isolated mode because cursor or border suppression was not accepted.",
            ));
        }
        let mut frequency = 0;
        let mut counter = 0;
        QueryPerformanceFrequency(&mut frequency).api()?;
        // Pair wall time with the middle of two QPC reads to limit calibration error.
        QueryPerformanceCounter(&mut counter).api()?;
        let wall = epoch_ms();
        let mut after = 0;
        QueryPerformanceCounter(&mut after).api()?;
        let offset = wall - (counter as f64 + after as f64) * 500.0 / frequency as f64;
        Ok((pool, session, size.Width, size.Height, offset))
    }
}
fn record(
    pool: &Direct3D11CaptureFramePool,
    dir: &Path,
    quality: u8,
    width: i32,
    height: i32,
    offset: f64,
    stop: &AtomicBool,
) -> ApiResult<Value> {
    let mut frames = vec![];
    let mut diagnostics = vec![];
    let mut dropped = 0u64;
    while !stop.load(Ordering::Acquire) {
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
        let t = offset + frame.SystemRelativeTime().api()?.Duration as f64 / 10000.0;
        let bitmap = SoftwareBitmap::CreateCopyFromSurfaceAsync(&frame.Surface().api()?)
            .api()?
            .join()
            .api()?;
        let bw = bitmap.PixelWidth().api()? as usize;
        let bh = bitmap.PixelHeight().api()? as usize;
        let buffer = Buffer::Create((bw * bh * 4) as u32).api()?;
        bitmap.CopyToBuffer(&buffer).api()?;
        let mut pixels = vec![0u8; buffer.Length().api()? as usize];
        DataReader::FromBuffer(&buffer)
            .api()?
            .ReadBytes(&mut pixels)
            .api()?;
        bitmap.Close().api()?;
        frame.Close().api()?;
        // Frame-pool surfaces may be padded; encode only ContentSize.
        let mut bgra = Vec::with_capacity(width as usize * height as usize * 4);
        let mut sum = [0u64; 3];
        let mut hash = 14695981039346656037u64;
        for y in 0..height as usize {
            for x in 0..width as usize {
                let i = (y * bw + x) * 4;
                bgra.extend_from_slice(&pixels[i..i + 4]);
                for (c, v) in [pixels[i + 2], pixels[i + 1], pixels[i]]
                    .into_iter()
                    .enumerate()
                {
                    sum[c] += v as u64;
                    hash = (hash ^ v as u64).wrapping_mul(1099511628211);
                }
            }
        }
        let file = format!("{:06}.jpg", frames.len() + 1);
        let path = dir.join(&file);
        let stream = InMemoryRandomAccessStream::new().api()?;
        let properties = BitmapPropertySet::new().api()?;
        properties
            .Insert(
                &HSTRING::from("ImageQuality"),
                &BitmapTypedValue::Create(
                    &PropertyValue::CreateSingle(quality as f32 / 100.0).api()?,
                    PropertyType::Single,
                )
                .api()?,
            )
            .api()?;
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
                &bgra,
            )
            .api()?;
        encoder.FlushAsync().api()?.join().api()?;
        let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0).api()?).api()?;
        let len = stream.Size().api()? as u32;
        reader.LoadAsync(len).api()?.join().api()?;
        let mut jpeg = vec![0u8; len as usize];
        reader.ReadBytes(&mut jpeg).api()?;
        let mut output = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(io_error)?;
        std::io::Write::write_all(&mut output, &jpeg).map_err(io_error)?;
        reader.Close().api()?;
        stream.Close().api()?;
        frames.push(Frame { t, file });
        diagnostics.push(json!({"t":t,"fnv1a64":format!("{hash:016x}"),"meanRgb":sum.map(|v|v as f64/(width as f64*height as f64))}));
    }
    std::fs::write(dir.join("capture-stats.json"),serde_json::to_vec(&json!({"width":width,"height":height,"frames":diagnostics,"dropped":dropped,"cursor":false,"border":false})).unwrap()).map_err(io_error)?;
    Ok(json!({"frames":frames,"frameSize":{"width":width,"height":height},"dropped":dropped}))
}
