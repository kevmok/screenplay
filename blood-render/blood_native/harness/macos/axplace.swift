// Move a test app's window to a frame through AX, without raising or activating it:
//   axplace PID WINDOWNUMBER X Y [W H]
// Size is set only where the window allows it. Prints the frame it ended at.
import AppKit
import ApplicationServices

@_silgen_name("_AXUIElementGetWindow") func axWindowNumber(_ e: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError
let a = CommandLine.arguments
guard a.count >= 5, let pid = Int32(a[1]), let wid = UInt32(a[2]), let x = Double(a[3]), let y = Double(a[4]) else { print("usage"); exit(2) }
let app = AXUIElementCreateApplication(pid)
var v: CFTypeRef?
AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &v)
let wins = v as? [AXUIElement] ?? []
guard let w = wins.first(where: { var id: CGWindowID = 0; return axWindowNumber($0, &id) == .success && id == wid }) else { print("{\"error\":\"window_not_found\"}"); exit(1) }
if a.count >= 7, let wd = Double(a[5]), let ht = Double(a[6]) {
  var size = CGSize(width: wd, height: ht)
  var settable: DarwinBoolean = false
  AXUIElementIsAttributeSettable(w, kAXSizeAttribute as CFString, &settable)
  if settable.boolValue { AXUIElementSetAttributeValue(w, kAXSizeAttribute as CFString, AXValueCreate(.cgSize, &size)!) }
}
var p = CGPoint(x: x, y: y)
let err = AXUIElementSetAttributeValue(w, kAXPositionAttribute as CFString, AXValueCreate(.cgPoint, &p)!)
var pos: CFTypeRef?, size: CFTypeRef?
AXUIElementCopyAttributeValue(w, kAXPositionAttribute as CFString, &pos)
AXUIElementCopyAttributeValue(w, kAXSizeAttribute as CFString, &size)
var pp = CGPoint.zero, ss = CGSize.zero
AXValueGetValue(pos as! AXValue, .cgPoint, &pp)
AXValueGetValue(size as! AXValue, .cgSize, &ss)
print("{\"error\":\(err.rawValue),\"x\":\(pp.x),\"y\":\(pp.y),\"width\":\(ss.width),\"height\":\(ss.height)}")
