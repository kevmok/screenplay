//! The take's frames folder, the same on both OSes: each frame is written under screenplay's own
//! name (`frameFile` in src/runner/capture.ts: `f000012-t480.jpg`, its place in the order, then
//! its ms from the capture's origin), first under a temporary name and then renamed, so a
//! half-written frame never has a frame's name and screenplay's `framesOnDisk` can read the folder
//! back after a crash. `captureStop` returns the index built here, with each frame's `t` in
//! absolute epoch ms.

use crate::protocol::ProtoError;
use serde_json::{json, Value};
use std::path::Path;

/// One frame on disk.
pub struct Frame {
    /// When the frame was presented, epoch ms.
    pub t: f64,
    pub file: String,
    /// When the helper received it, epoch ms.
    pub arrived: f64,
    /// How long it took to encode and write.
    pub encode_ms: f64,
}

/// A frame's file name: its place in the order, then its ms from the capture's origin, rounded.
pub fn frame_file(index: u64, t: f64, origin: f64) -> String {
    format!("f{:06}-t{}.jpg", index, (t - origin).round() as i64)
}

/// Write frame `index` into `dir` with `write`, which gets the path to fill: a temporary name,
/// renamed to the frame's own once `write` returns. Gives back the frame's file name.
pub fn write_frame(
    dir: &Path,
    index: u64,
    t: f64,
    origin: f64,
    write: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<String, String> {
    let file = frame_file(index, t, origin);
    let tmp = dir.join(format!(".{file}.part"));
    let done = write(&tmp).and_then(|_| std::fs::rename(&tmp, dir.join(&file)).map_err(|e| e.to_string()));
    if done.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    done.map(|_| file)
}

/// Publish a complete still without overwriting a file the caller already owns.
pub fn write_screenshot(path: &str, write: impl FnOnce(&Path) -> Result<(), String>) -> Result<(), ProtoError> {
    let failed = |e: String| ProtoError::new(
        "capture_failed",
        format!("Could not save the screenshot ({e}): choose a new writable path."),
    );
    let tmp = format!("{path}.{}.part", std::process::id());
    std::fs::File::create_new(&tmp).map_err(|e| failed(e.to_string()))?;
    let result = write(Path::new(&tmp)).and_then(|_| std::fs::hard_link(&tmp, path).map_err(|e| e.to_string()));
    let _ = std::fs::remove_file(tmp);
    result.map_err(failed)
}

/// What a capture knows about itself when it stops, besides its frames.
pub struct Summary {
    pub origin: f64,
    pub started: f64,
    pub stopped: f64,
    /// Frames the OS delivered with nothing new in them.
    pub idle: u64,
    /// Frames the helper received but did not write.
    pub dropped: u64,
    pub frame_size: (usize, usize),
}

fn percentile(v: &mut [f64], q: f64) -> f64 {
    if v.is_empty() {
        return f64::NAN;
    }
    v.sort_by(f64::total_cmp);
    v[((v.len() - 1) as f64 * q).round() as usize]
}

fn spread(mut v: Vec<f64>) -> Value {
    json!({ "p50": percentile(&mut v, 0.5), "p95": percentile(&mut v, 0.95), "max": percentile(&mut v, 1.0) })
}

/// `captureStop`'s result: the frames in time order, their size, the drop count and the stats.
pub fn index(mut frames: Vec<Frame>, s: Summary) -> Value {
    frames.sort_by(|a, b| a.t.total_cmp(&b.t));
    let span = match (frames.first(), frames.last()) {
        (Some(a), Some(b)) if frames.len() > 1 => b.t - a.t,
        _ => 0.0,
    };
    json!({
        "frames": frames.iter().map(|f| json!({ "t": f.t, "file": f.file, "arrived": f.arrived })).collect::<Vec<_>>(),
        "frameSize": { "width": s.frame_size.0, "height": s.frame_size.1 },
        "dropped": s.dropped,
        "stats": {
            "origin": s.origin,
            "seconds": (s.stopped - s.started) / 1000.0,
            "complete": frames.len(),
            "idle": s.idle,
            "fps": if span > 0.0 { (frames.len() - 1) as f64 / span * 1000.0 } else { 0.0 },
            "gapMs": spread(frames.windows(2).map(|w| w[1].t - w[0].t).collect()),
            "ptsToArrivalMs": spread(frames.iter().map(|f| f.arrived - f.t).collect()),
            "encodeMs": spread(frames.iter().map(|f| f.encode_ms).collect()),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_frames_as_screenplay_does() {
        assert_eq!(frame_file(0, 1000.0, 1000.0), "f000000-t0.jpg");
        assert_eq!(frame_file(12, 1480.4, 1000.0), "f000012-t480.jpg");
        assert_eq!(frame_file(3, 997.0, 1000.0), "f000003-t-3.jpg");
        assert_eq!(frame_file(1_234_567, 2000.0, 1000.0), "f1234567-t1000.jpg");
    }

    #[test]
    fn writes_under_a_temporary_name_then_renames() {
        let dir = std::env::temp_dir().join(format!("screenplay-native-frames-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = write_frame(&dir, 7, 1250.0, 1000.0, |tmp| {
            assert!(tmp.file_name().unwrap().to_str().unwrap().starts_with(".f000007-t250.jpg"));
            std::fs::write(tmp, b"jpeg").map_err(|e| e.to_string())
        })
        .unwrap();
        assert_eq!(file, "f000007-t250.jpg");
        assert_eq!(std::fs::read(dir.join(&file)).unwrap(), b"jpeg");
        let failed = write_frame(&dir, 8, 1300.0, 1000.0, |tmp| {
            std::fs::write(tmp, b"half").unwrap();
            Err("encoder failed".into())
        });
        assert_eq!(failed, Err("encoder failed".to_string()));
        let mut names: Vec<String> =
            std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(names, vec!["f000007-t250.jpg".to_string()]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn screenshot_does_not_publish_partial_files_or_replace_existing_files() {
        let path = std::env::temp_dir().join(format!("screenplay-native-still-{}.jpg", std::process::id()));
        let path = path.to_str().unwrap();
        assert!(write_screenshot(path, |_| Err("encode".into())).is_err());
        assert!(!Path::new(path).exists());
        write_screenshot(path, |tmp| std::fs::write(tmp, b"jpeg").map_err(|e| e.to_string())).unwrap();
        assert!(write_screenshot(path, |_| Ok(())).is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"jpeg");
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn index_sorts_by_time_and_keeps_epoch_times() {
        let f = |t: f64, i: u64| Frame { t, file: frame_file(i, t, 1000.0), arrived: t + 10.0, encode_ms: 2.0 };
        let v = index(
            vec![f(1050.0, 1), f(1016.0, 0), f(1083.0, 2)],
            Summary { origin: 1000.0, started: 1001.0, stopped: 3001.0, idle: 4, dropped: 1, frame_size: (640, 480) },
        );
        assert_eq!(v["frames"][0], json!({ "t": 1016.0, "file": "f000000-t16.jpg", "arrived": 1026.0 }));
        assert_eq!(v["frames"][2]["t"], json!(1083.0));
        assert_eq!(v["frameSize"], json!({ "width": 640, "height": 480 }));
        assert_eq!(v["dropped"], json!(1));
        assert_eq!(v["stats"]["seconds"], json!(2.0));
        assert_eq!(v["stats"]["complete"], json!(3));
        assert_eq!(v["stats"]["idle"], json!(4));
        assert_eq!(v["stats"]["ptsToArrivalMs"]["p50"], json!(10.0));
        let fps = v["stats"]["fps"].as_f64().unwrap();
        assert!((fps - 2.0 / 67.0 * 1000.0).abs() < 1e-9);
    }
}
