import UIKit
#if SWIFT_PACKAGE
import NativeUIGlassCapture
#endif
import CoreImage
import ImageIO

/// Immutable, locally served images of controls that will be covered by a Web overlay.
/// Pixel acquisition stays on main; immutable pixels survive an explicitly pinned interaction.
public final class NativeUICoveredSnapshots {
    private struct Part {
        let ids: [String]
        let frame: CGRect
        let anchorFrame: CGRect
        let image: UIImage
        let file: URL
    }
    private struct Capture {
        weak var window: UIWindow?
        let size: CGSize
        let webFrame: CGRect
        let parts: [Part]
        var owner: String?
        var rawPixels: [Data]?
        var preservesLayout = false
        var acquisitionStartedAt: CFTimeInterval?
        var contactStartedAt: CFTimeInterval?
    }
    private final class CachedView {
        weak var view: UIView?
        let bounds: CGRect
        let transform: CGAffineTransform
        let alpha: CGFloat
        let traits: UITraitCollection
        init(_ view: UIView) {
            self.view = view
            bounds = view.bounds
            transform = view.transform
            alpha = view.alpha
            traits = view.traitCollection
        }
        func matches(_ current: UIView) -> Bool {
            let value = current.transform
            return view === current && bounds == current.bounds &&
                transform.a == value.a && transform.b == value.b && transform.c == value.c && transform.d == value.d &&
                alpha == current.alpha && traits.isEqual(current.traitCollection) && !current.isHidden
        }
    }
    private struct ViewCache {
        let revision: Int
        weak var window: UIWindow?
        let scale: CGFloat
        let views: [CachedView]
        let geometry: [CGRect]
        let parts: [Part]
    }
    private var viewCache: ViewCache?
    private final class PixelVisibility {
        let originalMask: CALayer?
        let interaction: Bool
        let accessibility: Bool
        let concealedMask = CALayer()
        var owners = 0
        init(_ view: UIView) {
            originalMask = view.layer.mask
            interaction = view.isUserInteractionEnabled
            accessibility = view.accessibilityElementsHidden
        }
    }
    private static let pixelVisibility = NSMapTable<UIView, PixelVisibility>(keyOptions: .weakMemory, valueOptions: .strongMemory)
    private static let filteringOptionLock = NSLock()
    private static var filteringOption = true
    /// Experimental private-API workaround for cold-launch Liquid Glass capture (iOS 26+).
    /// Default is true. Set before registering native controls to opt out.
    /// This uses a private Apple API and carries App Store review and OS compatibility risks.
    public static var experimentalInPlaceFilteringEnabled: Bool {
        get {
            filteringOptionLock.lock(); defer { filteringOptionLock.unlock() }
            return filteringOption
        }
        set {
            filteringOptionLock.lock(); defer { filteringOptionLock.unlock() }
            filteringOption = newValue
        }
    }
    public init() {}
    var captureCostModel: NativeUICaptureCostModel = .default
    var viewCaptureCostModel: NativeUICaptureCostModel = .viewDefault
    private let imageContext = CIContext()
    private let pngEncoder = NativeUIPngEncoder()
    private var captures: [String: Capture] = [:]
    private var comparisonLeases: [URL: Int] = [:]
    private var restoration: (token: String, views: [UIImageView], entry: Bool)?
    private var hiddenControls: (token: String, restore: [() -> Void])?
    private final class Acquisition {
        let id: String
        let epoch: Int
        let owner: String
        let started = CACurrentMediaTime()
        var acquisitionStarted: CFTimeInterval?
        var pixelsAt: CFTimeInterval?
        var pixels = false
        var pinned = false
        var contactStartedAt: CFTimeInterval?
        var beforeInteraction: (([UIView]) -> Void)?
        var run: (() -> Void)?
        var cancel: (() -> Void)?
        var token: String?
        init(_ id: String, owner: String, epoch: Int) { self.id = id; self.owner = owner; self.epoch = epoch }
    }
    private var acquisitions: [String: Acquisition] = [:]
    private var epoch = 0
    private var interaction: (([String: Any]) -> Void)?
    /// Set before registering windows to disable pre-interaction acquisition.
    public static var automaticallyInterceptsEvents = true
    private static let observers = NSHashTable<NativeUICoveredSnapshots>.weakObjects()
    private static let enabledWindows = NSHashTable<UIWindow>.weakObjects()

    static func willSendEvent(_ event: UIEvent, in window: UIWindow) {
        precondition(Thread.isMainThread)
        guard enabledWindows.contains(window), event.type == .touches,
              event.allTouches?.contains(where: { $0.window === window && $0.phase == .began }) == true else { return }
        let touched = event.allTouches?.filter { $0.window === window && $0.phase == .began }.compactMap(\.view) ?? []
        let owners = observers.allObjects.filter { $0.window === window && !$0.touching }
        // All owners sharing a window must settle motion before any owner reads pixels.
        owners.forEach { $0.beforeInteraction(touched) }
        owners.forEach { $0.pinBeforeInteraction() }
    }

    // Separate from UIEvent plumbing so lifecycle/race cases can be tested deterministically.
    private func beforeInteraction(_ touched: [UIView]) {
        for job in Array(acquisitions.values) { job.beforeInteraction?(touched) }
    }

    func pinBeforeInteraction(touchedViews: [UIView]? = nil) {
        guard !touching else { return }
        if let touchedViews { beforeInteraction(touchedViews) }
        for job in Array(acquisitions.values) {
            job.pinned = true
            job.contactStartedAt = CACurrentMediaTime()
            if let token = job.token { captures[token]?.contactStartedAt = job.contactStartedAt }
            let state = job.pixels ? "processing" : "waiting"
            let start = CACurrentMediaTime()
            job.run?()
            if job.pixels {
                interaction?(["active": true, "captureID": job.id, "captureOwner": job.owner, "captureState": state,
                              "mainThreadMs": (CACurrentMediaTime() - start) * 1000])
            }
        }
    }

    func handleChange(_ request: [String: Any]) {
        invalidateAcquisition(owner: request["captureOwner"] as? String,
                              retainPending: request["retainPending"] as? Bool == true)
    }

    func invalidateAcquisition(owner: String? = nil, retainPending: Bool = false) {
        let retired = owner.map { acquisitions[$0].map { [$0] } ?? [] } ?? Array(acquisitions.values)
        for job in retired {
            // The next prepare replaces this lease atomically. Until then a
            // contact can still measure current frames and acquire fresh pixels.
            if retainPending, !job.pixels, job.run != nil { continue }
            acquisitions.removeValue(forKey: job.owner)
            if !job.pinned { job.cancel?() }
        }
    }

    private var generation = 0
    private var touching = false
    private weak var window: UIWindow?
    private var observer: SnapshotTouchObserver?
    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent("native-ui-snapshots-\(UUID().uuidString)")
    public private(set) var coveringToken: String?
    /// Dispatch the renderer's existing ordered image-handoff transport on the main thread.
    /// The renderer supplies eligible native bounds and the complete views that may be hidden.
    /// A nil view selection rejects the handoff; an empty selection means the valid image has no live views to retire.
    public func handle(_ request: [String: Any], in webView: UIView,
                       frames: @escaping (Set<String>, Int) -> [String: CGRect],
                       anchorFrames: (() -> [String: CGRect])? = nil,
                       views: (Set<String>) -> [UIView]?, complete: @escaping ([String: Any]) -> Void) {
        let token = request["token"] as? String ?? ""
        switch request["action"] as? String {
        case "prepare":
            guard let ids = request["ids"] as? [String], !ids.isEmpty, !ids.contains(""), Set(ids).count == ids.count,
                  let revision = request["revision"] as? Int,
                  let width = request["viewportWidth"] as? Double, width.isFinite, width > 0 else { complete([:]); return }
            let expected = Set(ids)
            let firstFrames = frames(expected, revision)
            guard Set(firstFrames.keys) == expected else { complete([:]); return }
            let viewCapture = request["captureMode"] as? String == "view"
            let selected = viewCapture ? views(expected) : nil
            guard !viewCapture || selected?.isEmpty == false else { complete([:]); return }
            let stopBeforeCapture = request["stopScrollBeforeCapture"] as? Bool == true
            let contactViews = stopBeforeCapture ? (selected ?? views(expected) ?? []) : []
            var initial: [String: CGRect]? = stopBeforeCapture ? nil : firstFrames
            prepareCapture(frames: {
                let measured = initial ?? frames(expected, revision)
                initial = nil
                return Set(measured.keys) == expected ? measured : [:]
            }, in: webView, viewportWidth: width, views: selected, anchorFrames: anchorFrames, contentRevision: viewCapture ? revision : nil,
                           captureID: request["captureID"] as? String, captureOwner: request["captureOwner"] as? String ?? "",
                           delay: request["captureDelayMs"] as? Double ?? 0,
                           onInteraction: stopBeforeCapture ? { [weak webView] touched in
                guard let webView,
                      touched.contains(where: { touch in contactViews.contains { touch.isDescendant(of: $0) } }) else { return }
                Self.stopMomentum(in: webView)
                webView.window?.layoutIfNeeded()
            } : nil, complete: { result in
                if let token = result["token"] as? String { self.captures[token]?.preservesLayout = request["imageSurface"] as? String == "web" }
                complete(result)
            })
        case "decoded":
            complete(decoded(token))
        case "cover":
            let ids = identifiers(for: token)
            let destination = request["parts"] == nil ? nil : projectionFrames(request, in: webView)
            guard !ids.isEmpty, let selected = views(ids),
                  request["parts"] == nil || destination != nil else { complete(["shown": false]); return }
            var seen = Set<ObjectIdentifier>()
            complete(["shown": cover(token, in: webView, views: selected.filter { seen.insert(ObjectIdentifier($0)).inserted },
                                     transient: request["transient"] as? Bool == true, frames: destination)])
        case "restore":
            guard let destination = projectionFrames(request, in: webView) else { complete(["shown": false]); return }
            complete(["shown": restore(in: webView, token: token, frames: destination)])
        case "painted", "restored":
            retireCopy(token, entry: request["action"] as? String == "painted")
            complete(request["action"] as? String == "painted" ? ["shown": captures[token] != nil] : [:])
        case "change":
            handleChange(request)
            complete([:])
        case "release": release(token); complete([:])
        case "reset": reset(); complete([:])
        default: complete([:])
        }
    }

    /// Convert Web viewport CSS pixels to native points, rejecting partial or malformed destinations.
    func projectionFrames(_ request: [String: Any], in webView: UIView) -> [String: CGRect]? {
        guard let token = request["token"] as? String,
              let width = request["viewportWidth"] as? Double, width.isFinite, width > 0,
              webView.bounds.width > 0, let parts = request["parts"] as? [[String: Any]], !parts.isEmpty else { return nil }
        let scale = webView.bounds.width / width
        var result: [String: CGRect] = [:]
        for part in parts {
            guard let ids = part["ids"] as? [String], !ids.isEmpty,
                  let x = part["x"] as? Double, let y = part["y"] as? Double,
                  let w = part["width"] as? Double, let h = part["height"] as? Double,
                  [x, y, w, h, x * scale, y * scale, w * scale, h * scale].allSatisfy({ $0.isFinite }), w > 0, h > 0 else { return nil }
            for id in ids {
                guard !id.isEmpty, result[id] == nil else { return nil }
                result[id] = CGRect(x: x * scale, y: y * scale, width: w * scale, height: h * scale)
            }
        }
        return !result.isEmpty && Set(result.keys) == identifiers(for: token) ? result : nil
    }

    public var covering: Bool { coveringToken != nil }

    public func observeInteractions(_ window: UIWindow, changed: @escaping ([String: Any]) -> Void) {
        observe(window) { active in changed(["active": active]) }
        interaction = changed
        if Self.enabledWindows.contains(window) { changed(["active": touching, "capturePolicy": "preinteraction"]) }
    }

    public func observe(_ window: UIWindow, changed: @escaping (Bool) -> Void) {
        guard self.window !== window else { return }
        if self.window != nil { reset() }
        if let observer { self.window?.removeGestureRecognizer(observer) }
        self.window = window
        if Self.automaticallyInterceptsEvents && NativeUISnapshotEventInterception.install(in: window) {
            Self.enabledWindows.add(window)
        }
        Self.observers.add(self)
        let observer = SnapshotTouchObserver { [weak self] active in
            guard let self else { return }
            self.touching = active
            if active { self.generation += 1 }
            changed(active)
        }
        window.addGestureRecognizer(observer)
        self.observer = observer
    }

    // Gesture release can keep changing SwiftUI button bounds after touchesEnded.
    // Wait off the presentation path for unchanged rendered geometry, not a guessed delay.
    public func prepare(frames: @escaping () -> [String: CGRect], in webView: UIView, viewportWidth: CGFloat,
                        views: [UIView]? = nil, anchorFrames: (() -> [String: CGRect])? = nil, complete: @escaping ([String: Any]) -> Void) {
        prepareCapture(frames: frames, in: webView, viewportWidth: viewportWidth, views: views,
                       anchorFrames: anchorFrames, contentRevision: nil, complete: complete)
    }

    func prepare(frames: @escaping () -> [String: CGRect], in webView: UIView, viewportWidth: CGFloat,
                 views: [UIView]? = nil, anchorFrames: (() -> [String: CGRect])? = nil, captureID: String?, captureOwner: String = "", delay: Double = 0, complete: @escaping ([String: Any]) -> Void) {
        prepareCapture(frames: frames, in: webView, viewportWidth: viewportWidth, views: views,
                       anchorFrames: anchorFrames, contentRevision: nil, captureID: captureID, captureOwner: captureOwner, delay: delay, complete: complete)
    }

    private func prepareCapture(frames: @escaping () -> [String: CGRect], in webView: UIView, viewportWidth: CGFloat,
                                views: [UIView]?, anchorFrames: (() -> [String: CGRect])?, contentRevision: Int?,
                                captureID: String? = nil, captureOwner: String = "", delay: Double = 0,
                                onInteraction: (([UIView]) -> Void)? = nil, complete: @escaping ([String: Any]) -> Void) {
        let stamp = generation
        let start = CACurrentMediaTime()
        let job = captureID.flatMap { id in
            webView.window.map { Self.enabledWindows.contains($0) && !id.isEmpty ? Acquisition(id, owner: captureOwner, epoch: epoch) : nil } ?? nil
        }
        if let job {
            invalidateAcquisition(owner: job.owner)
            acquisitions[job.owner] = job
        }
        var finished = false
        let finish: ([String: Any]) -> Void = { result in
            guard !finished else { return }
            finished = true
            job?.cancel = nil
            job?.beforeInteraction = nil
            job?.run = nil
            var response = result
            if let token = result["token"] as? String {
                job?.token = token
                if let job, let acquisitionStart = job.acquisitionStarted, let pixelsAt = job.pixelsAt {
                    response["timing"] = ["waitMs": (acquisitionStart - job.started) * 1000,
                                          "acquisitionMs": (pixelsAt - acquisitionStart) * 1000,
                                          "processingMs": (CACurrentMediaTime() - pixelsAt) * 1000]
                }
            }
            complete(response)
        }
        job?.cancel = { finish([:]) }
        let acquire: () -> Void = { [weak self, weak webView] in
            guard let self, let webView, !finished, job?.pixels != true else { return }
            job?.run = nil
            let current = frames()
            self.capture(frames: current, anchorFrames: anchorFrames?() ?? [:], in: webView,
                         viewportWidth: viewportWidth, views: views, contentRevision: contentRevision,
                         acquisition: job, complete: finish)
        }
        job?.run = acquire
        if let onInteraction {
            // Never cancel scrolling from idle preparation or an unregistered window.
            guard let job else { finish([:]); return }
            job.beforeInteraction = onInteraction
        }
        let wait = job != nil && delay.isFinite ? min(max(delay, 0), 2_147_483_647) / 1000 : 0
        func sample(_ previous: [String: CGRect], _ stable: Int) {
            guard !finished, job?.pixels != true else { return }
            guard generation == stamp, !touching, CACurrentMediaTime() - start < max(1, wait + 1) else { finish([:]); return }
            let current = frames()
            let moving = onInteraction != nil && Self.isScrolling(in: webView)
            let count = !moving && !current.isEmpty && current == previous ? stable + 1 : 0
            if count >= 3 && CACurrentMediaTime() - start >= wait { acquire() } else { DispatchQueue.main.asyncAfter(deadline: .now() + 1.0 / 60.0) { sample(current, count) } }
        }
        sample([:], 0)
    }

    private static func isScrolling(in view: UIView) -> Bool {
        if let scroll = view as? UIScrollView,
           scroll.isTracking || scroll.isDragging || scroll.isDecelerating { return true }
        return (view.subviews + NativeUIScrollHosting.hostedScrollViews(in: view)).contains { isScrolling(in: $0) }
    }

    private static func stopMomentum(in view: UIView) {
        if let scroll = view as? UIScrollView {
            scroll.setContentOffset(scroll.contentOffset, animated: false)
        }
        (view.subviews + NativeUIScrollHosting.hostedScrollViews(in: view)).forEach { stopMomentum(in: $0) }
    }

    private func capture(frames: [String: CGRect], anchorFrames: [String: CGRect], in webView: UIView, viewportWidth: CGFloat,
                         views: [UIView]?, contentRevision: Int?, acquisition job: Acquisition? = nil, complete: @escaping ([String: Any]) -> Void) {
        guard !touching, let window = webView.window, !frames.isEmpty,
              viewportWidth > 0, webView.bounds.width > 0 else { complete([:]); return }
        let stamp = generation
        job?.acquisitionStarted = CACurrentMediaTime()
        let scale = window.screen.scale
        let ratio = viewportWidth / webView.bounds.width
        let size = window.bounds.size
        let webFrame = webView.convert(webView.bounds, to: window)
        // Each crop belongs to one source component. Overlapping crops share
        // the same captured pixels and never combine unrelated components.
        var regions: [(ids: [String], rect: CGRect, anchorFrame: CGRect)] = []
        for (id, frame) in frames.sorted(by: { $0.key < $1.key }) {
            var rect = webView.convert(frame, to: window).insetBy(dx: -12, dy: -12).intersection(window.bounds)
            guard !rect.isNull, rect.width > 0, rect.height > 0 else { complete([:]); return }
            rect = CGRect(x: floor(rect.minX * scale) / scale, y: floor(rect.minY * scale) / scale,
                          width: (ceil(rect.maxX * scale) - floor(rect.minX * scale)) / scale,
                          height: (ceil(rect.maxY * scale) - floor(rect.minY * scale)) / scale)
            let anchor = anchorFrames[id] ?? frame
            guard [anchor.minX, anchor.minY, anchor.width, anchor.height].allSatisfy(\.isFinite), anchor.width > 0, anchor.height > 0 else {
                complete([:]); return
            }
            regions.append(([id], rect, anchor))
        }
        // All roots are drawn into one context: a crop can contain another root.
        // Reuse requires one common translation of every source and crop rectangle.
        let geometry = (views ?? []).map { $0.convert($0.bounds, to: window) } + regions.map(\.rect)
        func sameArrangement(_ previous: [CGRect]) -> Bool {
            guard previous.count == geometry.count, let first = previous.first, let current = geometry.first else { return false }
            let offsetX = current.minX - first.minX
            let offsetY = current.minY - first.minY
            return zip(previous, geometry).allSatisfy { old, current in old.offsetBy(dx: offsetX, dy: offsetY) == current }
        }
        // Reuse only explicit view content, never composited window/backdrop pixels.
        // Layout-only moves rebase the existing immutable PNG and decoded UIImage.
        if let views, let revision = contentRevision, let cached = viewCache,
           cached.revision == revision, cached.window === window, cached.scale == scale,
           sameArrangement(cached.geometry),
           views.allSatisfy({ $0.window === window && !$0.isHidden && $0.alpha > 0 }),
           cached.views.count == views.count, zip(cached.views, views).allSatisfy({ $0.0.matches($0.1) }),
           cached.parts.count == regions.count,
           zip(cached.parts, regions).allSatisfy({ part, region in
            let frame = window.convert(region.rect, to: webView)
            return part.ids == region.ids && part.frame.size == frame.size &&
                part.anchorFrame.size == region.anchorFrame.size &&
                part.anchorFrame.minX - part.frame.minX == region.anchorFrame.minX - frame.minX &&
                part.anchorFrame.minY - part.frame.minY == region.anchorFrame.minY - frame.minY &&
                FileManager.default.fileExists(atPath: part.file.path)
           }) {
            let parts = zip(cached.parts, regions).map { part, region in
                Part(ids: part.ids, frame: window.convert(region.rect, to: webView), anchorFrame: region.anchorFrame,
                     image: part.image, file: part.file)
            }
            job?.pixels = true
            job?.pixelsAt = CACurrentMediaTime()
            deliver(parts, window: window, size: size, webFrame: webFrame, ratio: ratio, reused: true, acquisition: job, complete: complete)
            return
        }
        let capturedViews = views?.map(CachedView.init)
        guard let space = CGColorSpace(name: CGColorSpace.extendedDisplayP3),
              let outputSpace = CGColorSpace(name: CGColorSpace.displayP3) else { complete([:]); return }
        // View capture preserves transparent pixels outside the renderer's own material.
        // The default window capture retains composited backdrop effects.
        var roots: [UIView]?
        if let views {
            guard !views.isEmpty, views.allSatisfy({ $0.window === window && !$0.isHidden && $0.alpha > 0 }) else { complete([:]); return }
            var seen = Set<ObjectIdentifier>()
            roots = views.filter { view in
                seen.insert(ObjectIdentifier(view)).inserted && !views.contains { $0 !== view && view.isDescendant(of: $0) }
            }
        }
        let groups = NativeUICapturePlanner.plan(regions.map(\.rect), scale: scale,
                                                 drawsPerPass: roots?.count ?? 1, model: roots == nil ? captureCostModel : viewCaptureCostModel,
                                                 windowWidth: window.bounds.width, nativeScale: window.screen.scale)
        var images: [(CGRect, CGImage)] = []
        for area in groups {
            guard let context = CGContext(data: nil, width: Int((area.width * scale).rounded()), height: Int((area.height * scale).rounded()),
                                          bitsPerComponent: 16, bytesPerRow: 0, space: space,
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue |
                                            CGBitmapInfo.floatComponents.rawValue | CGBitmapInfo.byteOrder16Little.rawValue)
            else { complete([:]); return }
            context.translateBy(x: 0, y: area.height * scale)
            context.scaleBy(x: scale, y: -scale)
            context.translateBy(x: -area.minX, y: -area.minY)
            UIGraphicsPushContext(context)
            let draw: () -> Bool = {
                var drawn = true
                if let roots {
                    for root in roots {
                        drawn = root.drawHierarchy(in: root.convert(root.bounds, to: window), afterScreenUpdates: true) && drawn
                    }
                } else {
                    drawn = window.drawHierarchy(in: window.bounds, afterScreenUpdates: job == nil)
                }
                return drawn
            }
            let drawn: Bool
            if #available(iOS 26.0, *), Self.experimentalInPlaceFilteringEnabled {
                // The temporary backdrop flag must be committed for this capture.
                // afterScreenUpdates:false ignores it on cold-launch pre-interaction draws.
                drawn = NUICaptureHierarchyWithInPlaceFiltering(window, roots, true)
            } else {
                drawn = draw()
            }
            UIGraphicsPopContext()
            guard drawn, let pixels = context.makeImage() else { complete([:]); return }
            images.append((area, pixels))
        }
        let token = UUID().uuidString
        let directory = self.directory
        let crops = regions.compactMap { region -> (ids: [String], frame: CGRect, anchorFrame: CGRect, image: UIImage)? in
            guard let (area, pixels) = images.first(where: { $0.0.contains(region.rect) }) else { return nil }
            let crop = CGRect(x: (region.rect.minX - area.minX) * scale, y: (region.rect.minY - area.minY) * scale,
                              width: region.rect.width * scale, height: region.rect.height * scale)
            guard let part = pixels.cropping(to: crop) else { return nil }
            return (region.ids, window.convert(region.rect, to: webView), region.anchorFrame, UIImage(cgImage: part, scale: scale, orientation: .up))
        }
        guard crops.count == regions.count else { complete([:]); return }
        job?.pixels = true
        job?.pixelsAt = CACurrentMediaTime()
        job?.cancel = nil
        // Retain only the latest bounded raw baseline per owner. Compare actual crop pixels,
        // not the unused gaps in the planner's drawing rectangles or row padding.
        let comparePixels = job != nil && crops.reduce(0, { $0 + Int($1.image.size.width * scale) * Int($1.image.size.height * scale) * 8 }) <= 32_000_000
        let baseline = comparePixels ? captures.values.first { previous in
            previous.owner == job?.owner && previous.rawPixels != nil && previous.window === window && previous.size == size && previous.webFrame == webFrame &&
            previous.parts.count == crops.count && zip(previous.parts, crops).allSatisfy { part, crop in
                part.ids == crop.ids && part.frame == crop.frame && part.anchorFrame == crop.anchorFrame &&
                part.image.cgImage?.width == crop.image.cgImage?.width && part.image.cgImage?.height == crop.image.cgImage?.height &&
                FileManager.default.fileExists(atPath: part.file.path)
            }
        } : nil
        baseline?.parts.forEach { comparisonLeases[$0.file, default: 0] += 1 }
        let imageContext = self.imageContext
        let pngEncoder = self.pngEncoder
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let rawPixels = comparePixels ? Self.comparisonPixels(crops.map(\.image)) : nil
            // Only identical pixels from a geometry-checked, leased baseline can skip encoding.
            var results = [Part?](repeating: nil, count: crops.count)
            if let baseline, let previous = baseline.rawPixels, let rawPixels {
                for index in crops.indices where previous[index] == rawPixels[index] {
                    results[index] = baseline.parts[index]
                }
            }
            let reusedFiles = Set(results.compactMap { $0?.file })
            let changed = crops.indices.filter { results[$0] == nil }
            if !changed.isEmpty, (try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)) != nil {
                let smallCrops = changed.allSatisfy { (crops[$0].image.cgImage?.width ?? 0) * (crops[$0].image.cgImage?.height ?? 0) <= 500_000 }
                let workerCount = smallCrops ? min(2, changed.count) : 1
                let lock = NSLock()
                DispatchQueue.concurrentPerform(iterations: workerCount) { worker in
                    for offset in stride(from: worker, to: changed.count, by: workerCount) {
                        let index = changed[offset]
                        autoreleasepool {
                            let crop = crops[index]
                            do {
                                guard let pixels = crop.image.cgImage,
                                      let png = pngEncoder.encode(CIImage(cgImage: pixels), colorSpace: outputSpace) ??
                                        imageContext.pngRepresentation(of: CIImage(cgImage: pixels), format: .RGBA16,
                                                                       colorSpace: outputSpace, options: [:]) else { throw CocoaError(.fileWriteUnknown) }
                                // Native entry/return copies must use the same encoded pixels as Web,
                                // including gamut clipping performed by integer PNG conversion.
                                guard let source = CGImageSourceCreateWithData(png as CFData, nil),
                                      let decoded = CGImageSourceCreateImageAtIndex(source, 0,
                                                                                    [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
                                else { throw CocoaError(.fileWriteUnknown) }
                                let image = UIImage(cgImage: decoded, scale: scale, orientation: .up)
                                let file = directory.appendingPathComponent("\(token)-\(index).png")
                                try png.write(to: file, options: .atomic)
                                let part = Part(ids: crop.ids, frame: crop.frame, anchorFrame: crop.anchorFrame, image: image, file: file)
                                lock.lock()
                                results[index] = part
                                lock.unlock()
                            } catch { /* A missing result rejects the entire capture below. */ }
                        }
                    }
                }
            }
            let parts = results.compactMap { $0 }
            DispatchQueue.main.async {
                defer {
                    if let self, let baseline {
                        baseline.parts.forEach { part in
                            let count = (self.comparisonLeases[part.file] ?? 1) - 1
                            self.comparisonLeases[part.file] = count > 0 ? count : nil
                            self.removeIfUnused(part)
                        }
                    }
                }
                guard let self,
                      (job.map { $0.epoch == self.epoch && ($0 === self.acquisitions[$0.owner] || $0.pinned) } ?? (self.generation == stamp && !self.touching)),
                      webView.window === window, window.bounds.size == size, webView.convert(webView.bounds, to: window) == webFrame, parts.count == crops.count else {
                    for part in parts where !reusedFiles.contains(part.file) { try? FileManager.default.removeItem(at: part.file) }
                    complete([:]); return
                }
                if job == nil || job === self.acquisitions[job?.owner ?? ""], views != nil, let revision = contentRevision,
                   parts.reduce(0, { $0 + ($1.image.cgImage?.width ?? 0) * ($1.image.cgImage?.height ?? 0) }) <= 8_000_000 {
                    let previous = self.viewCache
                    self.viewCache = ViewCache(revision: revision, window: window, scale: scale,
                                               views: capturedViews ?? [], geometry: geometry, parts: parts)
                    previous?.parts.forEach(self.removeIfUnused)
                }
                self.deliver(parts, window: window, size: size, webFrame: webFrame, ratio: ratio, reused: changed.isEmpty, reusedFiles: reusedFiles, acquisition: job,
                             rawPixels: job === self.acquisitions[job?.owner ?? ""] ? rawPixels : nil, complete: complete)
            }
        }
    }

    private static func comparisonPixels(_ images: [UIImage]) -> [Data]? {
        var result: [Data] = []
        for image in images {
            guard let pixels = image.cgImage, pixels.bitsPerPixel == 64, pixels.bitsPerComponent == 16,
                  let source = pixels.dataProvider?.data, let bytes = CFDataGetBytePtr(source),
                  CFDataGetLength(source) >= pixels.bytesPerRow * (pixels.height - 1) + pixels.width * 8 else { return nil }
            let rowBytes = pixels.width * 8
            var packed = Data(count: rowBytes * pixels.height)
            packed.withUnsafeMutableBytes { destination in
                guard let base = destination.baseAddress else { return }
                for row in 0..<pixels.height {
                    memcpy(base.advanced(by: row * rowBytes), bytes.advanced(by: row * pixels.bytesPerRow), rowBytes)
                }
            }
            result.append(packed)
        }
        return result
    }

    func decoded(_ token: String) -> [String: Any] {
        guard let capture = captures[token] else { return [:] }
        let now = CACurrentMediaTime()
        var result: [String: Any] = [:]
        if let start = capture.acquisitionStartedAt { result["acquisitionToReadyMs"] = (now - start) * 1000 }
        if let start = capture.contactStartedAt { result["contactToReadyMs"] = (now - start) * 1000 }
        return result
    }

    private func deliver(_ parts: [Part], window: UIWindow, size: CGSize, webFrame: CGRect, ratio: CGFloat, reused: Bool = false,
                         reusedFiles: Set<URL> = [], acquisition job: Acquisition? = nil, rawPixels: [Data]? = nil, complete: ([String: Any]) -> Void) {
        if rawPixels != nil, let owner = job?.owner {
            for key in Array(captures.keys) where captures[key]?.owner == owner { captures[key]?.rawPixels = nil }
        }
        let token = UUID().uuidString
        captures[token] = Capture(window: window, size: size, webFrame: webFrame, parts: parts, owner: job?.owner, rawPixels: rawPixels,
                                  acquisitionStartedAt: job?.acquisitionStarted, contactStartedAt: job?.contactStartedAt)
        complete(["token": token, "reused": reused, "parts": parts.map { part in
            ["ids": part.ids, "url": part.file.absoluteString, "reused": reused || reusedFiles.contains(part.file),
             "x": part.frame.minX * ratio, "y": part.frame.minY * ratio,
             "width": part.frame.width * ratio, "height": part.frame.height * ratio,
             "anchorBounds": ["x": (part.anchorFrame.minX - part.frame.minX) * ratio,
                              "y": (part.anchorFrame.minY - part.frame.minY) * ratio,
                              "width": part.anchorFrame.width * ratio, "height": part.anchorFrame.height * ratio]] as [String: Any]
        }])
    }

    private func removeIfUnused(_ part: Part) {
        guard comparisonLeases[part.file] == nil, viewCache?.parts.contains(where: { $0.file == part.file }) != true,
              !captures.values.contains(where: { $0.parts.contains(where: { $0.file == part.file }) }) else { return }
        try? FileManager.default.removeItem(at: part.file)
    }

    /// Install prepared pixels before hiding live views, within the same main-thread turn.
    /// A transient (moving) surface does not replace background covering ownership.
    @discardableResult public func cover(_ token: String, in webView: UIView, views: [UIView], transient: Bool = false, frames: [String: CGRect]? = nil) -> Bool {
        if views.count == 1, let view = views.first, NativeUIScrollHosting.hosts(view),
           let capture = captures[token], let part = capture.parts.first, capture.parts.count == 1,
           let window = webView.window, capture.window === window, capture.size == window.bounds.size,
           capture.webFrame == webView.convert(webView.bounds, to: window), let parent = view.superview,
           abs(view.bounds.width - part.anchorFrame.width) < 0.1,
           abs(view.bounds.height - part.anchorFrame.height) < 0.1 {
            clearRestoration()
            let copy = UIImageView(image: part.image)
            let local = CGRect(x: view.bounds.minX + part.frame.minX - part.anchorFrame.minX,
                               y: view.bounds.minY + part.frame.minY - part.anchorFrame.minY,
                               width: part.frame.width, height: part.frame.height)
            copy.frame = view.convert(local, to: parent)
            copy.isUserInteractionEnabled = false
            copy.isAccessibilityElement = false
            parent.insertSubview(copy, aboveSubview: view)
            trackRestoration(token, views: [copy], entry: true)
        } else if !restore(in: webView, token: token, frames: frames, entry: true) { return false }
        if !transient { coveringToken = token }
        hide(views, for: token)
        return true
    }

    public var hidesNativeControls: Bool { hiddenControls != nil }
    var nativeContact: ((String) -> Bool)?

    /// Conceal only presentation pixels; keep layout and hosted renderer lifetimes intact.
    /// The owner restores this lease before applying its next presentation policy.
    public static func concealPixels(in view: UIView) -> () -> Void {
        let state = pixelVisibility.object(forKey: view) ?? PixelVisibility(view)
        pixelVisibility.setObject(state, forKey: view)
        state.owners += 1
        view.layer.mask = state.concealedMask
        view.isUserInteractionEnabled = false
        view.accessibilityElementsHidden = true
        var restored = false
        return { [weak view] in
            guard !restored else { return }
            restored = true
            state.owners -= 1
            guard state.owners == 0, let view else { return }
            view.layer.mask = state.originalMask
            view.isUserInteractionEnabled = state.interaction
            view.accessibilityElementsHidden = state.accessibility
            pixelVisibility.removeObject(forKey: view)
        }
    }

    private func hide(_ views: [UIView], for token: String) {
        generation += 1
        restoreControls()
        hiddenControls = (token, views.map { view in
            let restore: () -> Void
            if captures[token]?.preservesLayout == true { restore = Self.concealPixels(in: view) } else {
                let hidden = view.isHidden
                view.isHidden = true
                restore = { [weak view] in view?.isHidden = hidden }
            }
            let forget = NativeUIScrollHosting.revealOnContact(view) { [weak self] in
                guard let self, self.nativeContact?(token) == true else { return }
                self.restoreControls()
                self.retireCopy(token)
                self.retireCopy(token, entry: false)
            }
            return { forget(); restore() }
        })
    }

    // Undo only the entry handoff's mutation; normal update owns subsequent visibility.
    public func restoreControls() {
        hiddenControls?.restore.forEach { $0() }
        hiddenControls = nil
    }

    public func identifiers(for token: String) -> Set<String> { Set(captures[token]?.parts.flatMap { $0.ids } ?? []) }

    // Bridge the entry or return with the already prepared pixels until Web retires the copy.
    // No capture, encoding, or decoding runs here.
    public func restore(in webView: UIView, token explicitToken: String? = nil, frames: [String: CGRect]? = nil, entry: Bool = false) -> Bool {
        guard let token = explicitToken ?? coveringToken, let capture = captures[token], let window = webView.window,
              capture.window === window, window.bounds.size == capture.size, webView.convert(webView.bounds, to: window) == capture.webFrame else { return false }
        if let frames, capture.parts.contains(where: { part in !part.ids.allSatisfy { frames[$0] != nil } }) { return false }
        clearRestoration()
        let views = capture.parts.map { part in
            let view = UIImageView(image: part.image)
            view.frame = webView.convert(frames?[part.ids[0]] ?? part.frame, to: window)
            view.isUserInteractionEnabled = false
            view.isAccessibilityElement = false
            window.addSubview(view)
            return view
        }
        trackRestoration(token, views: views, entry: entry)
        return true
    }

    private func trackRestoration(_ token: String, views: [UIImageView], entry: Bool) {
        restoration = (token, views, entry)
        // A lost cleanup message must never leave an obsolete cover on live UI.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard self?.restoration?.views.first === views.first else { return }
            if entry { self?.release(token) } else { self?.clearRestoration() }
        }
    }

    public func retireCopy(_ token: String, entry: Bool = true) {
        // A late entry acknowledgement cannot remove the copy used on return.
        guard restoration?.entry == entry, restoration?.token == token else { return }
        clearRestoration()
    }

    private func clearRestoration() {
        restoration?.views.forEach { $0.removeFromSuperview() }
        restoration = nil
    }

    public func finishCovering() { coveringToken = nil }

    public func release(_ token: String) {
        if hiddenControls?.token == token { restoreControls() }
        if coveringToken == token { coveringToken = nil }
        if restoration?.token == token { clearRestoration() }
        for job in Array(acquisitions.values) where job.token == token { invalidateAcquisition(owner: job.owner) }
        captures.removeValue(forKey: token)?.parts.forEach(removeIfUnused)
    }

    public func reset() {
        epoch += 1
        invalidateAcquisition()
        interaction = nil
        Self.observers.remove(self)
        restoreControls()
        if let observer { window?.removeGestureRecognizer(observer) }
        observer = nil
        window = nil
        touching = false
        generation += 1
        coveringToken = nil
        let previous = viewCache
        viewCache = nil
        Array(captures.keys).forEach(release)
        previous?.parts.forEach(removeIfUnused)
    }

    deinit {
        if let observer { window?.removeGestureRecognizer(observer) }
        try? FileManager.default.removeItem(at: directory)
    }
}

// Observes the start of interaction without recognizing or delaying the app's gestures.
private final class SnapshotTouchObserver: UIGestureRecognizer {
    private let changed: (Bool) -> Void
    private var touches = Set<UITouch>()
    init(changed: @escaping (Bool) -> Void) {
        self.changed = changed
        super.init(target: nil, action: nil)
        cancelsTouchesInView = false
        delaysTouchesBegan = false
        delaysTouchesEnded = false
    }
    override func canPrevent(_ other: UIGestureRecognizer) -> Bool { false }
    override func canBePrevented(by other: UIGestureRecognizer) -> Bool { false }
    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        let first = self.touches.isEmpty
        self.touches.formUnion(touches)
        if first { changed(true) }
    }
    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { finish(touches) }
    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { finish(touches) }
    private func finish(_ touches: Set<UITouch>) {
        self.touches.subtract(touches)
        if self.touches.isEmpty { changed(false); state = .failed }
    }
}
