// ocr.swift: macOS Vision text recognition for image files. The privacy check runs it.
//
// Usage: ocr <image or folder>...
//   A folder stands for the .jpg and .png files in it, in name order.
//   Prints one line per recognized line of text, tab-separated:
//     <image path>\t<x>\t<y>\t<width>\t<height>\t<text>
//   Boxes are in pixels from the image's top-left corner. Images with no text print nothing.
//   Exits 1 if any image can't be read.
//
// privacy-check.py compiles this into .cache/ocr on first run. To run it by hand:
//   swiftc -O -o _shared/tools/.cache/ocr _shared/tools/ocr.swift
//   swift _shared/tools/ocr.swift <image>...   (compiles on every run, so slower)
// Vision works through one image at a time in a process, so privacy-check.py runs
// several of these at once for speed.
import AppKit
import Foundation
import Vision

func fail(_ message: String) {
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
}

var paths: [String] = []
for arg in CommandLine.arguments.dropFirst() {
  var isDir: ObjCBool = false
  if FileManager.default.fileExists(atPath: arg, isDirectory: &isDir), isDir.boolValue {
    let names = (try? FileManager.default.contentsOfDirectory(atPath: arg)) ?? []
    for name in names.sorted() where [".jpg", ".png"].contains(where: name.lowercased().hasSuffix) {
      paths.append((arg as NSString).appendingPathComponent(name))
    }
  } else {
    paths.append(arg)
  }
}
if paths.isEmpty {
  fail("usage: ocr <image or folder>...")
  exit(2)
}

var unreadable = 0
for path in paths {
  autoreleasepool {
    guard let image = NSImage(contentsOfFile: path),
      let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil)
    else {
      fail("ocr: can't read \(path)")
      unreadable += 1
      return
    }
    let w = CGFloat(cg.width), h = CGFloat(cg.height)
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    // Language correction turns URLs and emails into words, so keep the raw reading.
    request.usesLanguageCorrection = false
    do {
      try VNImageRequestHandler(cgImage: cg).perform([request])
    } catch {
      fail("ocr: text recognition failed on \(path): \(error)")
      unreadable += 1
      return
    }
    for obs in request.results ?? [] {
      guard let text = obs.topCandidates(1).first?.string else { continue }
      let b = obs.boundingBox
      let clean = text.replacingOccurrences(of: "\t", with: " ").replacingOccurrences(of: "\n", with: " ")
      print("\(path)\t\(Int(b.minX * w))\t\(Int((1 - b.maxY) * h))\t\(Int(b.width * w))\t\(Int(b.height * h))\t\(clean)")
    }
  }
}
exit(unreadable > 0 ? 1 : 0)
