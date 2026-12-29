// The stand-in for the user's own window: an accessory app's window, ordered in front without
// ever activating. A target placed behind it is "covered". Commands on stdin, one per line:
//   cover X Y W H    move it to that frame (top-left screen points) and order it front
//   hide             order it out
//   quit
// It prints {"pid", "window"} once, then "ok" after each command. Its own key/active state goes to
// stderr whenever it changes, to show it was never key or active.
import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
w.title = "screenplay stand-in (test window)"
w.backgroundColor = NSColor(calibratedWhite: 0.22, alpha: 1)
w.isReleasedWhenClosed = false
let label = NSTextField(labelWithString: "screenplay native test: stand-in for your window")
label.textColor = .white
label.frame = NSRect(x: 20, y: 20, width: 600, height: 24)
w.contentView!.addSubview(label)

func cover(_ x: Double, _ y: Double, _ width: Double, _ height: Double) {
  let top = NSScreen.screens.first!.frame.maxY
  w.setFrame(NSRect(x: x, y: top - y - height, width: width, height: height), display: true)
  w.orderFrontRegardless()
}

var lastState = ""
Timer.scheduledTimer(withTimeInterval: 0.01, repeats: true) { _ in
  let s = "key=\(w.isKeyWindow) active=\(app.isActive)"
  if s != lastState { lastState = s; FileHandle.standardError.write("\(Date().timeIntervalSince1970 * 1000) \(s)\n".data(using: .utf8)!) }
}

Thread.detachNewThread {
  while let line = readLine() {
    let p = line.split(separator: " ").map(String.init)
    DispatchQueue.main.sync {
      switch p.first {
      case "cover" where p.count == 5: cover(Double(p[1])!, Double(p[2])!, Double(p[3])!, Double(p[4])!)
      case "hide": w.orderOut(nil)
      case "quit": exit(0)
      default: break
      }
    }
    print("ok"); fflush(stdout)
  }
  exit(0)
}
DispatchQueue.main.async {
  cover(-10000, -10000, 400, 300)
  w.orderOut(nil)
  print("{\"pid\":\(ProcessInfo.processInfo.processIdentifier),\"window\":\(w.windowNumber)}"); fflush(stdout)
}
app.run()
