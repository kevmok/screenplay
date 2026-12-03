// The screencapturekit crate's Swift bridge links Swift's back-deployment libraries, and looks
// for them where a full Xcode keeps them. With only the Command Line Tools they sit beside the
// active `swift`: add that folder to the link search path.
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let Ok(out) = std::process::Command::new("xcrun").args(["--find", "swift"]).output() else { return };
    let swift = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let Some(bin) = std::path::Path::new(&swift).parent() else { return };
    let lib = bin.join("../lib/swift/macosx");
    if lib.exists() {
        println!("cargo:rustc-link-search=native={}", lib.display());
    }
    println!("cargo:rerun-if-changed=build.rs");
}
