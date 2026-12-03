// The no-interruption monitor. While a verb runs it samples, each on its own thread so one slow
// call can't stall the others:
//   pointer      the real pointer's position (500 Hz)
//   front        the frontmost app (main thread, 250 Hz) and activation notifications
//   windows      window order, as content-free metadata: number, owner pid, layer, bounds (200 Hz)
//   focus        the system-wide AX focused app, and the target's AXFrontmost (200 Hz)
//   axEvents     the target app's own AX notifications: activation, focus, new windows, menus
// It never reads another app's window titles or pixels. Rows are JSON lines; the last is a summary.
//
//   monitor --out file.jsonl (--target PID | --bundle ID) [--standin PID] [--duration S]
// Stops on SIGTERM, SIGINT or after the duration.
import AppKit
import ApplicationServices

let _ = NSApplication.shared
var args = [String: String]()
var it = CommandLine.arguments.dropFirst().makeIterator()
while let k = it.next() { if k.hasPrefix("--") { args[String(k.dropFirst(2))] = it.next() ?? "" } }
var target = Int32(args["target"] ?? "-1") ?? -1
// --bundle: the target is launched during the run; find its pid as soon as it exists.
let bundle = args["bundle"]
func resolveTarget() {
  if target <= 0, let b = bundle, let a = NSRunningApplication.runningApplications(withBundleIdentifier: b).first {
    target = a.processIdentifier
    emit(["t": now(), "ch": "target", "pid": target])
  }
}
let standin = Int32(args["standin"] ?? "-1") ?? -1
let duration = Double(args["duration"] ?? "30") ?? 30
FileManager.default.createFile(atPath: args["out"]!, contents: nil)
let file = FileHandle(forWritingAtPath: args["out"]!)!
let lock = NSLock()
func now() -> Double { Date().timeIntervalSince1970 * 1000 }
func emit(_ o: [String: Any]) {
  guard let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) else { return }
  lock.lock(); file.write(d); file.write(Data([10])); lock.unlock()
}

final class Channel {
  let name: String
  var samples = 0, maxGap = 0.0, last = 0.0
  init(_ n: String) { name = n }
  func tick(_ t: Double) { if last > 0 { maxGap = max(maxGap, t - last) }; last = t; samples += 1 }
  var json: [String: Any] { ["samples": samples, "maxGapMs": (maxGap * 10).rounded() / 10] }
}
let pointerCh = Channel("pointer"), frontCh = Channel("front"), winCh = Channel("windows"), focusCh = Channel("focus")
var stopping = false
let start = now()

// Pointer: any movement at all is recorded. The helper never moves it, so a move is the user's.
var pointerStart: CGPoint? = nil
var pointerMoves = 0
Thread.detachNewThread {
  var lastP: CGPoint? = nil
  while !stopping {
    let t = now()
    let p = CGEvent(source: nil)?.location ?? .zero
    lock.lock(); pointerCh.tick(t); lock.unlock()
    if pointerStart == nil { pointerStart = p }
    if let l = lastP, l != p { pointerMoves += 1; emit(["t": t, "ch": "pointer", "x": p.x, "y": p.y]) }
    lastP = p
    usleep(2000)
  }
}

// Window order: where the target's windows sit relative to the stand-in and to everyone else.
struct Order: Equatable {
  var targetIndex = -1, standinIndex = -1, aboveTarget = 0, popups = 0, targetWindows = 0
  var popupRects: [String] = []
  var targetRects: [String] = []
}
var raisedSamples = 0, popupSamples = 0, orderChanges = 0
var firstOrder: Order? = nil
Thread.detachNewThread {
  var last = Order()
  while !stopping {
    let t = now()
    resolveTarget()
    let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    var o = Order()
    for (i, r) in rows.enumerated() {
      let pid = r[kCGWindowOwnerPID as String] as? Int32 ?? -1
      let layer = r[kCGWindowLayer as String] as? Int ?? 0
      let b = r[kCGWindowBounds as String] as? [String: Double] ?? [:]
      let rect = "\(Int(b["X"] ?? 0)),\(Int(b["Y"] ?? 0)),\(Int(b["Width"] ?? 0)),\(Int(b["Height"] ?? 0))"
      if pid == target {
        if layer == 0 {
          o.targetWindows += 1
          o.targetRects.append(rect)
          if o.targetIndex < 0 { o.targetIndex = i }
        } else { o.popups += 1; o.popupRects.append("L\(layer):\(rect)") }
      } else if pid == standin && layer == 0 && o.standinIndex < 0 {
        o.standinIndex = i
      } else if layer == 0 && o.targetIndex < 0 && pid != standin {
        o.aboveTarget += 1
      }
    }
    lock.lock(); winCh.tick(t); lock.unlock()
    if firstOrder == nil { firstOrder = o }
    let raised = o.targetIndex >= 0 && o.standinIndex >= 0 && o.targetIndex < o.standinIndex
    if raised { raisedSamples += 1 }
    if o.popups > 0 { popupSamples += 1 }
    if o != last {
      orderChanges += 1
      emit(["t": t, "ch": "windows", "targetIndex": o.targetIndex, "standinIndex": o.standinIndex, "aboveTarget": o.aboveTarget,
            "popups": o.popupRects, "targetWindows": o.targetRects, "raised": raised])
      last = o
    }
    usleep(4000)
  }
}

// AX focus: the system-wide focused app (it can report no value: the error code is kept), and
// whether the target says it is frontmost.
var focusErrors = [Int32: Int]()
var focusTargetSamples = 0, targetFrontmostSamples = 0
let systemWide = AXUIElementCreateSystemWide()
let targetApp = AXUIElementCreateApplication(target)
AXUIElementSetMessagingTimeout(systemWide, 0.25)
AXUIElementSetMessagingTimeout(targetApp, 0.25)
Thread.detachNewThread {
  var lastPid: Int32 = -2, lastFront: Bool? = nil
  while !stopping {
    let t = now()
    var v: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(systemWide, kAXFocusedApplicationAttribute as CFString, &v)
    var pid: Int32 = -1
    if err == .success, let v = v { AXUIElementGetPid(v as! AXUIElement, &pid) } else { focusErrors[err.rawValue, default: 0] += 1 }
    var fv: CFTypeRef?
    var front: Bool? = nil
    if AXUIElementCopyAttributeValue(targetApp, "AXFrontmost" as CFString, &fv) == .success { front = (fv as? Bool) }
    lock.lock(); focusCh.tick(t); lock.unlock()
    if pid == target { focusTargetSamples += 1 }
    if front == true { targetFrontmostSamples += 1 }
    if pid != lastPid || front != lastFront {
      emit(["t": t, "ch": "focus", "pid": pid, "error": err.rawValue, "targetFrontmost": front as Any])
      lastPid = pid; lastFront = front
    }
    usleep(4000)
  }
}

// Frontmost app, on the main thread where NSWorkspace keeps it current.
var frontStart: Int32 = -1
var frontChanges: [[String: Any]] = []
var targetFrontSamples = 0
var lastFront: Int32 = -2
let frontTimer = Timer(timeInterval: 0.004, repeats: true) { _ in
  let t = now()
  let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
  lock.lock(); frontCh.tick(t); lock.unlock()
  if frontStart == -1 { frontStart = pid }
  if pid == target { targetFrontSamples += 1 }
  if pid != lastFront {
    if lastFront != -2 { frontChanges.append(["t": t, "pid": pid]); emit(["t": t, "ch": "front", "pid": pid]) }
    lastFront = pid
  }
}
RunLoop.main.add(frontTimer, forMode: .common)
var activations: [[String: Any]] = []
NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { n in
  let a = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
  let row: [String: Any] = ["t": now(), "ch": "activate", "pid": a?.processIdentifier ?? -1]
  activations.append(row); emit(row)
}

// The target's own AX notifications.
var axEvents: [[String: Any]] = []
var observer: AXObserver?
let watched = [kAXApplicationActivatedNotification, kAXApplicationDeactivatedNotification, kAXFocusedWindowChangedNotification,
               kAXMainWindowChangedNotification, kAXFocusedUIElementChangedNotification, kAXWindowCreatedNotification,
               kAXMenuOpenedNotification, kAXMenuClosedNotification, kAXSheetCreatedNotification, kAXDrawerCreatedNotification,
               kAXApplicationShownNotification, kAXApplicationHiddenNotification]
if target > 0, AXObserverCreate(target, { _, el, note, _ in
  var role: CFTypeRef?
  AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &role)
  let row: [String: Any] = ["t": now(), "ch": "ax", "note": note as String, "role": (role as? String) ?? ""]
  axEvents.append(row); emit(row)
}, &observer) == .success, let observer = observer {
  for n in watched { AXObserverAddNotification(observer, targetApp, n as CFString, nil) }
  CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)
}

func finish() {
  stopping = true
  usleep(15000)
  lock.lock()
  let summary: [String: Any] = [
    "summary": true, "t": now(), "startedAt": start,
    "pointer": pointerCh.json.merging(["moves": pointerMoves]) { a, _ in a },
    "front": frontCh.json.merging(["start": frontStart, "changes": frontChanges, "targetSamples": targetFrontSamples, "activations": activations]) { a, _ in a },
    "windows": winCh.json.merging(["raisedSamples": raisedSamples, "popupSamples": popupSamples, "changes": orderChanges]) { a, _ in a },
    "focus": focusCh.json.merging(["targetSamples": focusTargetSamples, "targetFrontmostSamples": targetFrontmostSamples,
                                   "errors": Dictionary(uniqueKeysWithValues: focusErrors.map { ("\($0.key)", $0.value) })]) { a, _ in a },
    "axEvents": axEvents,
  ]
  lock.unlock()
  emit(summary)
  exit(0)
}
for s in [SIGTERM, SIGINT] {
  signal(s, SIG_IGN)
  let src = DispatchSource.makeSignalSource(signal: s, queue: .main)
  src.setEventHandler { finish() }
  src.resume()
  _ = Unmanaged.passRetained(src)
}
DispatchQueue.main.asyncAfter(deadline: .now() + duration) { finish() }
emit(["t": start, "ch": "start", "target": target, "standin": standin, "axTrusted": AXIsProcessTrusted()])
print("ready"); fflush(stdout)
RunLoop.main.run()
