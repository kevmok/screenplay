# screenplay-native

The native helper for recording desktop apps (step 2 of `docs/plans/native-apps.md`, a spike). screenplay will start it as a child process and talk to it over JSON lines on stdin and stdout, as [PROTOCOL.md](PROTOCOL.md) describes. It sees and acts on one app window through the OS accessibility API, and records that window into a take folder in screenplay's own frame format, so the unchanged compositor renders it.

It never moves the real pointer, posts HID events, activates an app or raises a window. A verb with no route that passes that rule fails with `no_safe_route` instead of falling back to real input.

macOS is built. Windows is stubs that return `not_implemented`, for the Windows half to fill in against the same protocol.

## Build

The crate is not part of the npm build or `validate`, so CI needs no Rust.

```sh
# Once: Rust for this user only, no shell profile edits
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --no-modify-path

cd native
~/.cargo/bin/cargo build --release   # target/release/screenplay-native
~/.cargo/bin/cargo test --release    # protocol parsing and serialization, text splicing
```

The `screencapturekit` crate builds a small Swift bridge with SwiftPM, so the Command Line Tools are enough; `build.rs` adds their Swift library folder to the link path, which the crate otherwise looks for in a full Xcode.

macOS needs two grants, Accessibility and Screen Recording, for whichever app started the helper (a terminal, T3 Code, VS Code). `hello` reports both with the preflight calls, which never show a prompt.

```sh
printf '{"id":1,"cmd":"hello"}\n' | target/release/screenplay-native
```

## Layout

- `screenplay-native/src/protocol.rs`: requests parsed into typed commands, replies and errors serialized. Shared by both OSes, with the unit tests.
- `screenplay-native/src/macos/`: `ax.rs` (one multi-attribute read per element, the tree walk, ARIA-style roles), `act.rs` (the verbs and their read-back), `menu.rs` (every menu route, by name), `capture.rs` (ScreenCaptureKit and ImageIO), `screen.rs` (apps, windows, displays, lock state), `cua.rs` (Cua Driver over MCP, for a route only Cua has).
- `screenplay-native/src/windows/`: the stubs.
- `harness/`: the spike's measurements and demo, in TypeScript that Node runs directly (type stripping), with the repo's own dependencies.
  - `harness/macos/`: Swift test tools, built by `harness/macos/build.sh` into `harness/build/`: the no-interruption `monitor`, the `standin` window, the `ScreenplayFixture` app, and `axplace` to move a test window.
  - `lib.ts`: drives the helper, the tools and Cua Driver; every process it starts is killed by pid at the end.
  - `measure.ts`: the verb matrix against Cua. `capture-check.ts`: frame rate and latency. `popups.ts`: sheets, popovers and menus in each capture filter. `demo.ts`: a scripted take, rendered.

## Run the spike

```sh
native/harness/macos/build.sh
cd native && ~/.cargo/bin/cargo build --release && cd ..
bun run build                                   # the compositor, for demo.ts's render
node native/harness/measure.ts                  # needs the screen unlocked
node native/harness/capture-check.ts --size 1280x800
node native/harness/popups.ts
node native/harness/demo.ts                     # writes and renders native/harness/out/native-take
```

Results land in `native/harness/out/` (ignored by git). The test windows go to the bottom-right corner of the main display, behind a stand-in window of the harness's own.

## What the spike measured

See the report in the branch's final commit message and the sections below.
