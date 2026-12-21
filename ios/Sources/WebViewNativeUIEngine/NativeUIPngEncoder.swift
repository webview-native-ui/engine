import CoreImage
import ImageIO
import NativeUIPng

/// Encodes the existing integer-16 Display P3 output without reducing color precision.
final class NativeUIPngEncoder {
    private let context = CIContext(options: [.outputPremultiplied: false])
    private let fallbackContext = CIContext()

    func snapshot(_ image: CIImage, colorSpace: CGColorSpace) -> (png: Data, image: CGImage)? {
        if let result = encode(image, colorSpace: colorSpace) { return result }
        guard let png = fallbackContext.pngRepresentation(of: image, format: .RGBA16, colorSpace: colorSpace, options: [:]),
              let source = CGImageSourceCreateWithData(png as CFData, nil),
              let decoded = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
        else { return nil }
        return (png, decoded)
    }

    func encode(_ image: CIImage, colorSpace: CGColorSpace) -> (png: Data, image: CGImage)? {
        let bounds = image.extent
        guard bounds.width.isFinite, bounds.height.isFinite,
              bounds.width > 0, bounds.height > 0, bounds.width <= 8_000_000,
              bounds.height <= 8_000_000 else { return nil }
        let width = Int(bounds.width), height = Int(bounds.height)
        guard width > 0, height > 0, width <= 8_000_000 / height,
              let profile = colorSpace.copyICCData() as Data?, !profile.isEmpty else { return nil }
        let stride = width * 8
        var pixels = Data(count: stride * height)
        pixels.withUnsafeMutableBytes { bytes in
            guard let base = bytes.baseAddress else { return }
            context.render(image, toBitmap: base, rowBytes: stride, bounds: bounds,
                           format: .RGBA16, colorSpace: colorSpace)
        }
        var output = NativeUIPngBuffer(data: nil, len: 0)
        let status = pixels.withUnsafeBytes { bytes in
            profile.withUnsafeBytes { icc in
                native_ui_png_encode(bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count,
                                     UInt32(width), UInt32(height), stride, 16, 1,
                                     icc.bindMemory(to: UInt8.self).baseAddress, icc.count, &output)
            }
        }
        guard status == 0, let data = output.data, output.len > 0 else { return nil }
        // Transfer ownership directly to Foundation. The Rust allocation is released once.
        let png = Data(bytesNoCopy: data, count: output.len, deallocator: .custom { pointer, count in
            native_ui_png_free(NativeUIPngBuffer(data: pointer.assumingMemoryBound(to: UInt8.self), len: count))
        })
        // Native handoffs must match Web after gamut clipping. Share the straight RGBA16
        // input to the lossless PNG encoder instead of decoding that PNG again.
        guard let provider = CGDataProvider(data: pixels as CFData),
              let native = CGImage(width: width, height: height, bitsPerComponent: 16, bitsPerPixel: 64,
                                   bytesPerRow: stride, space: colorSpace,
                                   bitmapInfo: [.byteOrder16Little, CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue)],
                                   provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
        else { return nil }
        return (png, native)
    }
}
