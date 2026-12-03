// A small AppKit app to drive in the background: one of each control the verbs act on, a menu
// with commands that do and don't need the active window, a sheet, a popover, a scroll view and an
// animated clock strip for measuring capture latency. Every state it shows is readable through AX.
//
//   ScreenplayFixture --frame X,Y,W,H [--animate] [--log FILE]
//
// It starts as an accessory app, orders its window behind every other window, and only then
// becomes a regular app, so its launch never puts a window over the user's. It never activates itself. Its own view of activation and key state goes to --log.
import AppKit

var opts = [String: String]()
var flags = Set<String>()
var it = CommandLine.arguments.dropFirst().makeIterator()
while let k = it.next() {
  guard k.hasPrefix("--") else { continue }
  let key = String(k.dropFirst(2))
  if ["animate"].contains(key) { flags.insert(key) } else { opts[key] = it.next() ?? "" }
}
let logFile: FileHandle? = opts["log"].flatMap { FileManager.default.createFile(atPath: $0, contents: nil); return FileHandle(forWritingAtPath: $0) }
func log(_ s: String) { logFile?.write("{\"t\":\(Date().timeIntervalSince1970 * 1000),\"event\":\"\(s)\"}\n".data(using: .utf8)!) }

final class ClockView: NSView {
  // 32 blocks: bit i of the epoch ms at draw time, most significant first, black is 1.
  var drawn = 0.0
  override func draw(_ dirty: NSRect) {
    let ms = UInt64(Date().timeIntervalSince1970 * 1000)
    drawn = Double(ms)
    NSColor.white.setFill(); bounds.fill()
    let n = 32
    let bw = bounds.width / CGFloat(n + 2)
    for i in 0..<n {
      let bit = (ms >> UInt64(n - 1 - i)) & 1
      (bit == 1 ? NSColor.black : NSColor.white).setFill()
      NSRect(x: bw * CGFloat(i + 1), y: 4, width: bw - 2, height: bounds.height - 8).fill()
    }
    // A red marker at each end, so a reader can find the strip.
    NSColor.red.setFill()
    NSRect(x: 0, y: 0, width: bw * 0.8, height: bounds.height).fill()
    NSRect(x: bounds.width - bw * 0.8, y: 0, width: bw * 0.8, height: bounds.height).fill()
  }
}

final class FixtureWindow: NSWindow {
  var onIncrement: (() -> Void)?
  // Reached only through the responder chain: a menu item with no target ends up here only when
  // AppKit routes the action to this window.
  @objc func incrementFromMenu(_ sender: Any?) { log("menu.incrementFromMenu"); onIncrement?() }
}

final class Delegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
  var window: FixtureWindow!
  var count = 0
  let countLabel = NSTextField(labelWithString: "Count: 0")
  let lastLabel = NSTextField(labelWithString: "Last: none")
  let volumeLabel = NSTextField(labelWithString: "Volume: 50")
  let slider = NSSlider(value: 50, minValue: 0, maxValue: 100, target: nil, action: nil)
  let field = NSTextField(string: "")
  let clock = ClockView()
  var popover: NSPopover?
  var markItem: NSMenuItem!

  func ident(_ v: NSView, _ id: String) { v.setAccessibilityIdentifier(id) }

  func applicationDidFinishLaunching(_ n: Notification) {
    let parts = (opts["frame"] ?? "100,100,640,520").split(separator: ",").compactMap { Double($0) }
    let (x, y, w, h) = (parts[0], parts[1], parts[2], parts[3])
    let top = NSScreen.screens.first!.frame.maxY
    window = FixtureWindow(contentRect: NSRect(x: x, y: top - y - h, width: w, height: h), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.title = "Screenplay Fixture"
    window.delegate = self
    window.isReleasedWhenClosed = false
    window.onIncrement = { [weak self] in self?.bump("menu") }
    window.setFrame(NSRect(x: x, y: top - y - h, width: w, height: h), display: false)
    buildContent(w: w, h: h)
    buildMenu()
    // Behind every other window: a launch that can't cover anything of the user's. (Ordering
    // relative to another process's window, the stand-in, leaves the window off screen.)
    window.orderBack(nil)
    log("window.ordered \(window.windowNumber) visible=\(window.isVisible)")
    // Only now a regular app, with a menu bar and a Dock icon. Setting the policy doesn't activate it.
    NSApp.setActivationPolicy(.regular)
    log("policy.regular active=\(NSApp.isActive)")
    print("{\"pid\":\(ProcessInfo.processInfo.processIdentifier),\"window\":\(window.windowNumber)}"); fflush(stdout)
    for (name, note) in [("app.active", NSApplication.didBecomeActiveNotification), ("app.inactive", NSApplication.didResignActiveNotification),
                         ("window.key", NSWindow.didBecomeKeyNotification), ("window.unkey", NSWindow.didResignKeyNotification),
                         ("window.main", NSWindow.didBecomeMainNotification), ("window.unmain", NSWindow.didResignMainNotification),
                         ("window.occlusion", NSWindow.didChangeOcclusionStateNotification)] {
      NotificationCenter.default.addObserver(forName: note, object: nil, queue: .main) { [weak self] _ in
        let vis = self?.window.occlusionState.contains(.visible) ?? false
        log("\(name) visible=\(vis)")
      }
    }
    if flags.contains("animate") {
      Timer.scheduledTimer(withTimeInterval: 1.0 / 120.0, repeats: true) { [weak self] _ in self?.clock.needsDisplay = true }
    }
  }

  func bump(_ how: String) { count += 1; countLabel.stringValue = "Count: \(count)"; lastLabel.stringValue = "Last: \(how)"; log("count \(count) via \(how)") }

  func button(_ title: String, _ id: String, _ sel: Selector) -> NSButton {
    let b = NSButton(title: title, target: self, action: sel); ident(b, id); return b
  }

  func buildContent(w: Double, h: Double) {
    let v = window.contentView!
    let stack = NSStackView()
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 10
    stack.edgeInsets = NSEdgeInsets(top: 16, left: 16, bottom: 16, right: 16)
    stack.translatesAutoresizingMaskIntoConstraints = false
    v.addSubview(stack)
    NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo: v.leadingAnchor), stack.trailingAnchor.constraint(equalTo: v.trailingAnchor),
                                 stack.topAnchor.constraint(equalTo: v.topAnchor), stack.bottomAnchor.constraint(lessThanOrEqualTo: v.bottomAnchor)])
    countLabel.font = .systemFont(ofSize: 20, weight: .semibold)
    ident(countLabel, "count"); ident(lastLabel, "last"); ident(volumeLabel, "volumeLabel")
    let row1 = NSStackView(views: [button("Increment", "increment", #selector(increment)), countLabel, lastLabel])
    field.placeholderString = "Name"
    ident(field, "name")
    field.widthAnchor.constraint(equalToConstant: 260).isActive = true
    slider.target = self; slider.action = #selector(slid)
    ident(slider, "volume")
    slider.widthAnchor.constraint(equalToConstant: 200).isActive = true
    let notify = NSButton(checkboxWithTitle: "Notify", target: nil, action: nil); ident(notify, "notify")
    let size = NSPopUpButton(frame: .zero, pullsDown: false); size.addItems(withTitles: ["Small", "Medium", "Large"]); ident(size, "size")
    let row2 = NSStackView(views: [field, notify, size])
    let row3 = NSStackView(views: [slider, volumeLabel])
    let row4 = NSStackView(views: [button("Open Sheet", "openSheet", #selector(openSheet)), button("Open Popover", "openPopover", #selector(openPopover))])
    // A list taller than its scroll view.
    let doc = NSStackView()
    doc.orientation = .vertical; doc.alignment = .leading; doc.spacing = 6
    doc.edgeInsets = NSEdgeInsets(top: 6, left: 8, bottom: 6, right: 8)
    for i in 1...60 { let l = NSTextField(labelWithString: "Row \(i): a line of the long list"); ident(l, "row\(i)"); doc.addArrangedSubview(l) }
    doc.translatesAutoresizingMaskIntoConstraints = false
    let flipped = FlippedView()
    flipped.translatesAutoresizingMaskIntoConstraints = false
    flipped.addSubview(doc)
    NSLayoutConstraint.activate([doc.leadingAnchor.constraint(equalTo: flipped.leadingAnchor), doc.topAnchor.constraint(equalTo: flipped.topAnchor),
                                 doc.trailingAnchor.constraint(equalTo: flipped.trailingAnchor), doc.bottomAnchor.constraint(equalTo: flipped.bottomAnchor)])
    let scroll = NSScrollView()
    scroll.hasVerticalScroller = true
    scroll.documentView = flipped
    scroll.borderType = .bezelBorder
    ident(scroll, "list")
    scroll.translatesAutoresizingMaskIntoConstraints = false
    scroll.heightAnchor.constraint(equalToConstant: max(120, h - 330)).isActive = true
    scroll.widthAnchor.constraint(equalToConstant: min(560, w - 32)).isActive = true
    flipped.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor).isActive = true
    ident(clock, "clock")
    clock.translatesAutoresizingMaskIntoConstraints = false
    clock.heightAnchor.constraint(equalToConstant: 28).isActive = true
    clock.widthAnchor.constraint(equalToConstant: min(560, w - 32)).isActive = true
    for r in [row1, row2, row3, row4] as [NSView] { stack.addArrangedSubview(r) }
    stack.addArrangedSubview(scroll)
    if flags.contains("animate") { stack.addArrangedSubview(clock) }
  }

  func buildMenu() {
    let main = NSMenu()
    let appItem = NSMenuItem(); main.addItem(appItem)
    let appMenu = NSMenu(); appItem.submenu = appMenu
    appMenu.addItem(withTitle: "Quit Screenplay Fixture", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    let editItem = NSMenuItem(); main.addItem(editItem)
    let edit = NSMenu(title: "Edit"); editItem.submenu = edit
    edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    let actItem = NSMenuItem(); main.addItem(actItem)
    let act = NSMenu(title: "Actions"); actItem.submenu = act
    // No target: AppKit sends it down the responder chain, which only FixtureWindow answers.
    act.addItem(NSMenuItem(title: "Increment Count", action: #selector(FixtureWindow.incrementFromMenu(_:)), keyEquivalent: "i"))
    // Explicit targets: the app delegate, reachable without any window being key or main.
    let reset = NSMenuItem(title: "Reset Count", action: #selector(resetCount), keyEquivalent: "r"); reset.target = self; act.addItem(reset)
    markItem = NSMenuItem(title: "Toggle Mark", action: #selector(toggleMark), keyEquivalent: "m"); markItem.target = self; act.addItem(markItem)
    NSApp.mainMenu = main
  }

  @objc func increment() { bump("button") }
  @objc func resetCount() { count = 0; countLabel.stringValue = "Count: 0"; lastLabel.stringValue = "Last: reset"; log("menu.reset") }
  @objc func toggleMark() { markItem.state = markItem.state == .on ? .off : .on; lastLabel.stringValue = "Last: mark \(markItem.state == .on ? "on" : "off")"; log("menu.mark") }
  @objc func slid() { volumeLabel.stringValue = "Volume: \(Int(slider.doubleValue.rounded()))" }

  @objc func openSheet() {
    let sheet = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 320, height: 140), styleMask: [.titled], backing: .buffered, defer: false)
    let l = NSTextField(labelWithString: "This is a sheet"); l.frame = NSRect(x: 20, y: 90, width: 280, height: 24)
    let b = NSButton(title: "Close Sheet", target: self, action: #selector(closeSheet)); b.frame = NSRect(x: 20, y: 20, width: 140, height: 32); ident(b, "closeSheet")
    sheet.contentView!.addSubview(l); sheet.contentView!.addSubview(b)
    window.beginSheet(sheet) { _ in }
    log("sheet.open")
  }
  @objc func closeSheet() { if let s = window.attachedSheet { window.endSheet(s) }; log("sheet.close") }

  @objc func openPopover(_ sender: NSButton) {
    let p = NSPopover()
    let vc = NSViewController()
    let v = NSView(frame: NSRect(x: 0, y: 0, width: 240, height: 90))
    let l = NSTextField(labelWithString: "This is a popover"); l.frame = NSRect(x: 16, y: 52, width: 200, height: 24)
    let b = NSButton(title: "Close Popover", target: self, action: #selector(closePopover)); b.frame = NSRect(x: 16, y: 12, width: 140, height: 30); ident(b, "closePopover")
    v.addSubview(l); v.addSubview(b); vc.view = v
    p.contentViewController = vc
    p.behavior = .applicationDefined
    p.show(relativeTo: sender.bounds, of: sender, preferredEdge: .maxY)
    popover = p
    log("popover.open")
  }
  @objc func closePopover() { popover?.close(); log("popover.close") }
}

final class FlippedView: NSView { override var isFlipped: Bool { true } }

let app = NSApplication.shared
// An accessory app until the window is in place: no Dock icon, no menu bar, and nothing that
// activates it. (A prohibited app can't put a window on screen at all.)
app.setActivationPolicy(.accessory)
let delegate = Delegate()
app.delegate = delegate
app.run()
