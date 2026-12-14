// viewr-render: turns PDFs and images into PNGs Herdr can draw.
//
//   viewr-render info  <pdf>                                → {"pages":[[w,h],…]}  (points, rotation applied)
//   viewr-render pdf   <pdf> <outdir> <width> <first> <last> → [{"page","file","width","height"},…]
//   viewr-render image <image> <outdir>                      → {"file","width","height"}
//
// Built on first use by the viewr mod (swiftc), into ~/.config/herdr-app/data/viewr/bin.
import AppKit
import Foundation
import ImageIO
import PDFKit
import UniformTypeIdentifiers

func fail(_ message: String) -> Never {
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
  exit(1)
}

func emit(_ value: Any) {
  guard let data = try? JSONSerialization.data(withJSONObject: value) else { fail("Could not encode the result") }
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

func writePNG(_ image: CGImage, to path: String) {
  let temporary = path + ".part-\(getpid())"
  guard let destination = CGImageDestinationCreateWithURL(
    URL(fileURLWithPath: temporary) as CFURL, UTType.png.identifier as CFString, 1, nil)
  else { fail("Could not write \(path)") }
  CGImageDestinationAddImage(destination, image, nil)
  guard CGImageDestinationFinalize(destination) else { fail("Could not write \(path)") }
  guard rename(temporary, path) == 0 else { fail("Could not write \(path)") }
}

// MARK: PDF

func openPDF(_ path: String) -> PDFDocument {
  guard let document = PDFDocument(url: URL(fileURLWithPath: path)) else { fail("This file is not a readable PDF") }
  if document.isLocked && !document.unlock(withPassword: "") { fail("This PDF is password-protected") }
  return document
}

func pageSize(_ page: PDFPage) -> CGSize {
  let box = page.bounds(for: .cropBox)
  return abs(page.rotation) % 180 == 0 ? box.size : CGSize(width: box.height, height: box.width)
}

func renderPage(_ page: PDFPage, width target: CGFloat, to path: String) -> (Int, Int) {
  let size = pageSize(page)
  let scale = min(target / max(size.width, 1), 8)
  let width = max(1, Int((size.width * scale).rounded()))
  let height = max(1, Int((size.height * scale).rounded()))
  guard let context = CGContext(
    data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
  else { fail("Could not allocate a \(width)×\(height) page") }
  context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
  context.fill(CGRect(x: 0, y: 0, width: width, height: height))
  context.interpolationQuality = .high
  context.scaleBy(x: CGFloat(width) / size.width, y: CGFloat(height) / size.height)
  // PDFKit applies the page's rotation and crop-box origin here.
  page.draw(with: .cropBox, to: context)
  guard let image = context.makeImage() else { fail("Could not draw the page") }
  writePNG(image, to: path)
  return (width, height)
}

// MARK: Images

func svgSize(_ path: String) -> CGSize {
  if let image = NSImage(contentsOfFile: path), image.size.width > 0, image.size.height > 0 { return image.size }
  guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { return CGSize(width: 800, height: 600) }
  func number(_ pattern: String) -> [Double] {
    guard let regex = try? NSRegularExpression(pattern: pattern),
      let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
      let range = Range(match.range(at: 1), in: text)
    else { return [] }
    return text[range].split(whereSeparator: { $0 == " " || $0 == "," }).compactMap { Double($0) }
  }
  let box = number(#"viewBox\s*=\s*["']([^"']+)["']"#)
  if box.count == 4, box[2] > 0, box[3] > 0 { return CGSize(width: box[2], height: box[3]) }
  let width = number(#"<svg[^>]*\swidth\s*=\s*["']([\d.]+)"#).first ?? 800
  let height = number(#"<svg[^>]*\sheight\s*=\s*["']([\d.]+)"#).first ?? 600
  return CGSize(width: width, height: height)
}

func prepareImage(_ path: String, into folder: String) {
  let ext = (path as NSString).pathExtension.lowercased()
  if ext == "svg" {
    let output = folder + "/image.svg"
    try? FileManager.default.removeItem(atPath: output)
    do { try FileManager.default.copyItem(atPath: path, toPath: output) } catch { fail("Could not copy the SVG") }
    let size = svgSize(path)
    emit(["file": "image.svg", "width": size.width, "height": size.height])
    return
  }
  guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
    CGImageSourceGetCount(source) > 0,
    let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
  else { fail("This file is not an image macOS can read") }
  let width = properties[kCGImagePropertyPixelWidth] as? Int ?? 0
  let height = properties[kCGImagePropertyPixelHeight] as? Int ?? 0
  let orientation = properties[kCGImagePropertyOrientation] as? Int ?? 1
  let type = CGImageSourceGetType(source) as String? ?? ""
  // Herdr draws PNG, JPEG and GIF itself (GIFs stay animated); everything else, rotated
  // photos and huge pictures become a PNG.
  let native = [UTType.png.identifier, UTType.jpeg.identifier, UTType.gif.identifier].contains(type)
  if native && orientation == 1 && max(width, height) <= 8192 && width > 0 {
    let name = "image." + (type == UTType.png.identifier ? "png" : type == UTType.gif.identifier ? "gif" : "jpg")
    let output = folder + "/" + name
    try? FileManager.default.removeItem(atPath: output)
    do { try FileManager.default.copyItem(atPath: path, toPath: output) } catch { fail("Could not copy the image") }
    emit(["file": name, "width": width, "height": height])
    return
  }
  let options: [CFString: Any] = [
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: min(4096, max(width, height, 1)),
  ]
  guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
    fail("Could not decode this image")
  }
  writePNG(image, to: folder + "/image.png")
  emit(["file": "image.png", "width": image.width, "height": image.height])
}

// MARK: Main

let args = CommandLine.arguments
guard args.count >= 3 else { fail("usage: viewr-render info|pdf|image …") }
switch args[1] {
case "info":
  let document = openPDF(args[2])
  var pages: [[Double]] = []
  for index in 0..<document.pageCount {
    guard let page = document.page(at: index) else { continue }
    let size = pageSize(page)
    pages.append([Double(size.width), Double(size.height)])
  }
  emit(["pages": pages])
case "pdf":
  guard args.count == 7, let width = Double(args[4]), let first = Int(args[5]), let last = Int(args[6]) else {
    fail("usage: viewr-render pdf <pdf> <outdir> <width> <first> <last>")
  }
  let document = openPDF(args[2])
  var results: [[String: Any]] = []
  for number in max(1, first)...max(1, min(last, document.pageCount)) {
    guard let page = document.page(at: number - 1) else { continue }
    let name = "p\(number)-\(Int(width)).png"
    let output = args[3] + "/" + name
    var pixels: (Int, Int)
    if let existing = CGImageSourceCreateWithURL(URL(fileURLWithPath: output) as CFURL, nil),
      let props = CGImageSourceCopyPropertiesAtIndex(existing, 0, nil) as? [CFString: Any],
      let w = props[kCGImagePropertyPixelWidth] as? Int, let h = props[kCGImagePropertyPixelHeight] as? Int
    {
      pixels = (w, h)
    } else {
      pixels = autoreleasepool { renderPage(page, width: CGFloat(width), to: output) }
    }
    results.append(["page": number, "file": name, "width": pixels.0, "height": pixels.1])
  }
  emit(results)
case "image":
  guard args.count == 4 else { fail("usage: viewr-render image <image> <outdir>") }
  prepareImage(args[2], into: args[3])
default:
  fail("unknown command \(args[1])")
}
