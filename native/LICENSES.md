# Dependency licenses

The locked native dependency graph, for both macOS and Windows, uses crates offered under MIT or Apache-2.0 (some also under Zlib). `memchr` offers MIT as an alternative to Unlicense; choose MIT. `zmij` is MIT. The Windows JPEG encoder is an OS API, not copied code. No GPL/AGPL source was used.

`unicode-ident` is locked to **1.0.0**, whose published package includes MIT and Apache-2.0 licenses and declares `MIT OR Apache-2.0`. Later versions additionally declare Unicode-3.0; do not update this dependency without revisiting the spike's strict license constraint. The build wrapper uses `--locked`. Rust macro identifiers in this helper are ASCII; the old identifier tables do not affect document text or JSON's Unicode support.

macOS dependencies: core-foundation, core-foundation-sys, core-graphics, core-graphics-types, foreign-types (and its macros and shared crates), screencapturekit, apple-cf, apple-metal, doom-fish-utils, libc, bitflags, dispatch2, block2, objc2, objc2-encode, objc2-foundation, objc2-app-kit and the objc2 framework crates it pulls in. `block2`, `objc2`, `objc2-encode` and `objc2-foundation` are MIT; the others offer MIT. ScreenCaptureKit, ImageIO and the accessibility API are OS frameworks, not copied code.

Windows and shared dependencies: serde, serde_core, serde_derive, serde_json, itoa, memchr, zmij, proc-macro2, quote, syn (2 and 3), unicode-ident, windows, windows-core, windows-collections, windows-future, windows-interface, windows-implement, windows-link, windows-numerics, windows-result, windows-strings and windows-threading. See Cargo.lock for versions and integrity hashes; each downloaded package carries its license files.

The portable LLVM/MinGW compiler and Rust's bundled GNU runtime archives are build tools; they are not Cargo dependencies. Keep their distribution notices if redistributing the toolchain. This repository does not vendor those binaries.
