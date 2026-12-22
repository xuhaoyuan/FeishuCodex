import Foundation
import CoreGraphics
import ImageIO
import Darwin

// Runs in a separate sandbox with pipes only. Never open an attachment by
// name, resolve links, evaluate actions or launch another PDF application.
private let inputLimit = 8 * 1024 * 1024
private let outputLimit = 12 * 1024 * 1024

private func render(_ page: CGPDFPage) -> Data? {
    let crop = page.getBoxRect(.cropBox)
    guard crop.width.isFinite, crop.height.isFinite, crop.width >= 1, crop.height >= 1 else { return nil }
    let scale = 1600 / max(crop.width, crop.height)
    let rotated = page.rotationAngle % 180 != 0
    let w = Int(((rotated ? crop.height : crop.width) * scale).rounded())
    let h = Int(((rotated ? crop.width : crop.height) * scale).rounded())
    guard w > 0, h > 0, w <= 1600, h <= 1600,
          let context = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8,
                                  bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
    let box = CGRect(x: 0, y: 0, width: w, height: h)
    context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
    context.fill(box)
    context.concatenate(page.getDrawingTransform(.cropBox, rect: box, rotate: 0, preserveAspectRatio: true))
    context.drawPDFPage(page)
    let data = NSMutableData()
    guard let image = context.makeImage(),
          let dest = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: 0.86] as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return data as Data
}

private func run() throws {
    var cpu = rlimit(rlim_cur: 12, rlim_max: 12)
    var core = rlimit(rlim_cur: 0, rlim_max: 0)
    guard setrlimit(RLIMIT_CPU, &cpu) == 0, setrlimit(RLIMIT_CORE, &core) == 0 else { exit(1) }
    var data = Data()
    while let block = try FileHandle.standardInput.read(upToCount: 65536), !block.isEmpty {
        guard data.count + block.count <= inputLimit else { exit(1) }
        data.append(block)
    }
    guard data.starts(with: "%PDF-".utf8), let source = CGDataProvider(data: data as CFData),
          let document = CGPDFDocument(source), !document.isEncrypted,
          (1...12).contains(document.numberOfPages) else { exit(1) }
    var pages = [Data]()
    var remaining = outputLimit
    for i in 1...document.numberOfPages {
        guard let page = document.page(at: i), let jpeg = autoreleasepool(invoking: { render(page) }),
              !jpeg.isEmpty, jpeg.count <= remaining else { exit(1) }
        remaining -= jpeg.count
        pages.append(jpeg)
    }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    try FileHandle.standardOutput.write(contentsOf: encoder.encode(pages))
}

do { try run() } catch { exit(1) }
