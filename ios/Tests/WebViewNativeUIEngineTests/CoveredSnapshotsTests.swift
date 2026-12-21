// Test fixtures fail immediately when required setup values are missing.
// swiftlint:disable force_unwrapping force_cast
import XCTest
import UIKit
import WebKit
@testable import WebViewNativeUIEngine

final class NativeUICoveredSnapshotsTests: XCTestCase {
    @MainActor func testScrollChangeRetainsLivePendingGeometryButNotCompletedPixels() async throws {
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController(); window.makeKeyAndVisible()
        let web = try XCTUnwrap(window.rootViewController?.view)
        let control = UIView(frame: CGRect(x: 40, y: 100, width: 60, height: 44))
        web.addSubview(control)
        let snapshots = NativeUICoveredSnapshots()
        var events: [[String: Any]] = []
        snapshots.observeInteractions(window) { events.append($0) }
        defer { snapshots.reset(); window.isHidden = true }
        let ready = expectation(description: "contact acquires pending scroll pixels")
        var result: [String: Any]?
        var measuredY: CGFloat = 0
        snapshots.handle(["action": "prepare", "ids": ["control"], "revision": 1,
                          "captureID": "moving", "captureOwner": "page", "captureDelayMs": 500,
                          "viewportWidth": Double(web.bounds.width), "stopScrollBeforeCapture": true], in: web,
                         frames: { _, _ in measuredY = control.frame.minY; return ["control": control.frame] },
                         views: { _ in [control] }, complete: { value in result = value; ready.fulfill() })
        func changed() {
            snapshots.handle(["action": "change", "captureOwner": "page", "retainPending": true], in: web,
                             frames: { _, _ in [:] }, views: { _ in [] }, complete: { _ in })
        }
        changed()
        XCTAssertNil(result, "A scroll must not cancel the only pending contact acquisition")
        control.frame.origin.y = 160
        snapshots.pinBeforeInteraction(touchedViews: [control])
        XCTAssertEqual(measuredY, 160, "Contact measures current geometry, never a pre-scroll frame")
        XCTAssertEqual(window.draws, 1)
        await fulfillment(of: [ready], timeout: 3)
        XCTAssertNotNil(result?["token"])
        let previousEvents = events.count
        changed()
        snapshots.pinBeforeInteraction(touchedViews: [control])
        XCTAssertEqual(events.count, previousEvents, "Completed pre-scroll pixels cannot be selected by the next contact")
        XCTAssertEqual(window.draws, 1)
    }

    @MainActor func testCompletedCaptureCannotCoverAnotherWindowWithIdenticalGeometry() async throws {
        let first = SnapshotTestWindow(frame: UIScreen.main.bounds)
        first.rootViewController = UIViewController(); first.makeKeyAndVisible()
        let web = try XCTUnwrap(first.rootViewController?.view)
        let snapshots = NativeUICoveredSnapshots()
        let second = SnapshotTestWindow(frame: first.bounds)
        second.rootViewController = UIViewController(); second.makeKeyAndVisible()
        defer { snapshots.reset(); first.isHidden = true; second.isHidden = true }
        let result: [String: Any] = await withCheckedContinuation { continuation in
            snapshots.prepare(frames: { ["button": CGRect(x: 40, y: 100, width: 60, height: 44)] },
                              in: web, viewportWidth: web.bounds.width) { continuation.resume(returning: $0) }
        }
        let token = try XCTUnwrap(result["token"] as? String)
        XCTAssertTrue(snapshots.restore(in: web, token: token))
        snapshots.retireCopy(token, entry: false)
        let originalFrame = web.convert(web.bounds, to: first)
        second.rootViewController!.view.addSubview(web)
        web.frame = originalFrame
        XCTAssertEqual(web.convert(web.bounds, to: second), originalFrame)
        XCTAssertEqual(second.bounds.size, first.bounds.size)
        XCTAssertFalse(snapshots.cover(token, in: web, views: []))
        XCTAssertFalse(snapshots.restore(in: web, token: token))
        XCTAssertFalse(snapshots.covering)
    }

    @MainActor func testExactWindowPixelsReuseFilesAndChangedPixelsReplaceThem() async throws {
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController(); window.makeKeyAndVisible()
        let web = try XCTUnwrap(window.rootViewController?.view)
        let snapshots = NativeUICoveredSnapshots()
        snapshots.observeInteractions(window) { _ in }
        defer { snapshots.reset(); window.isHidden = true }
        func capture(_ id: String, owner: String = "a", release: String? = nil, afterPin: () -> Void = {}) async -> [String: Any] {
            await withCheckedContinuation { continuation in
                snapshots.prepare(frames: { ["button": CGRect(x: 40, y: 100, width: 60, height: 44),
                                             "bottom": CGRect(x: 40, y: 550, width: 60, height: 44)] },
                                  in: web, viewportWidth: web.bounds.width, captureID: id, captureOwner: owner, delay: 500) {
                    continuation.resume(returning: $0)
                }
                snapshots.pinBeforeInteraction()
                afterPin()
                if let release { snapshots.release(release) }
            }
        }
        func url(_ result: [String: Any], _ id: String = "button") -> URL {
            let parts = result["parts"] as! [[String: Any]]
            let part = parts.first { $0["ids"] as? [String] == [id] }!
            return URL(string: part["url"] as! String)!
        }
        let first = await capture("first")
        let firstURL = url(first)
        snapshots.invalidateAcquisition(owner: "a")
        let same = await capture("same", release: first["token"] as? String)
        XCTAssertEqual(same["reused"] as? Bool, true)
        XCTAssertEqual(url(same), firstURL)
        XCTAssertTrue(FileManager.default.fileExists(atPath: firstURL.path), "In-flight reuse retains files across old-token release")
        XCTAssertGreaterThanOrEqual(window.draws, 2, "Equality is checked after a fresh acquisition")
        let otherOwner = await capture("other", owner: "b")
        XCTAssertEqual(otherOwner["reused"] as? Bool, false)
        XCTAssertNotEqual(url(otherOwner), firstURL)
        window.pattern = true
        // Reject a mixed capture after drawing. Only its new file may be removed.
        let directory = firstURL.deletingLastPathComponent()
        let files = try FileManager.default.contentsOfDirectory(atPath: directory.path)
        let stale = await capture("stale") { web.transform = CGAffineTransform(translationX: 1, y: 0) }
        web.transform = .identity
        XCTAssertNil(stale["token"])
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path).sorted(), files.sorted())
        let changed = await capture("changed")
        XCTAssertEqual(changed["reused"] as? Bool, false)
        XCTAssertNotEqual(url(changed), firstURL)
        XCTAssertEqual(url(changed, "bottom"), url(first, "bottom"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: firstURL.path), "Keep the old image until its owner releases it")
        snapshots.release(same["token"] as! String)
        XCTAssertFalse(FileManager.default.fileExists(atPath: firstURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: url(changed, "bottom").path))
        let changedAgain = await capture("changed-again")
        XCTAssertEqual(changedAgain["reused"] as? Bool, true)
        XCTAssertEqual(url(changedAgain), url(changed))
        window.bottomPatch = true
        snapshots.release(changed["token"] as! String)
        let bottomChanged = await capture("bottom-changed", release: changedAgain["token"] as? String)
        XCTAssertEqual(url(bottomChanged), url(changedAgain))
        XCTAssertNotEqual(url(bottomChanged, "bottom"), url(changedAgain, "bottom"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: url(bottomChanged).path))
        snapshots.release(bottomChanged["token"] as! String)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url(bottomChanged).path))
        XCTAssertEqual(bottomChanged["reused"] as? Bool, false, "A change in either crop prevents whole-capture reuse")
    }

    @MainActor func testResetDuringComparisonRejectsReuseAndReleasesItsFiles() async throws {
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController(); window.makeKeyAndVisible()
        let web = try XCTUnwrap(window.rootViewController?.view)
        let snapshots = NativeUICoveredSnapshots()
        snapshots.observeInteractions(window) { _ in }
        defer { snapshots.reset(); window.isHidden = true }
        let first: [String: Any] = await withCheckedContinuation { continuation in
            snapshots.prepare(frames: { ["button": CGRect(x: 40, y: 100, width: 60, height: 44)] },
                              in: web, viewportWidth: web.bounds.width, captureID: "first", delay: 500) {
                continuation.resume(returning: $0)
            }
            snapshots.pinBeforeInteraction()
        }
        let file = URL(string: (first["parts"] as! [[String: Any]])[0]["url"] as! String)!
        let done = expectation(description: "reset rejects comparison")
        snapshots.prepare(frames: { ["button": CGRect(x: 40, y: 100, width: 60, height: 44)] },
                          in: web, viewportWidth: web.bounds.width, captureID: "second", delay: 500) {
            XCTAssertNil($0["token"]); done.fulfill()
        }
        snapshots.pinBeforeInteraction()
        snapshots.reset()
        await fulfillment(of: [done], timeout: 3)
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    }

    @MainActor func testContactPromotesWaitingCaptureAndKeepsPixelsAcrossInvalidation() async throws {
        let original = NativeUICoveredSnapshots.experimentalInPlaceFilteringEnabled
        defer { NativeUICoveredSnapshots.experimentalInPlaceFilteringEnabled = original }
        for enabled in [false, true] {
            NativeUICoveredSnapshots.experimentalInPlaceFilteringEnabled = enabled
            let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
            window.rootViewController = UIViewController()
            window.makeKeyAndVisible()
            let web = try XCTUnwrap(window.rootViewController?.view)
            let snapshots = NativeUICoveredSnapshots()
            var events: [[String: Any]] = []
            snapshots.observeInteractions(window) { events.append($0) }
            defer { snapshots.reset(); window.isHidden = true }
            var results: [[String: Any]] = []
            let done = expectation(description: "pinned pixels finish conversion")
            snapshots.prepare(frames: { ["button": CGRect(x: 40, y: 100, width: 60, height: 44)] },
                              in: web, viewportWidth: web.bounds.width, captureID: "first", delay: 500) { result in
                results.append(result); done.fulfill()
            }
            XCTAssertEqual(window.draws, 0)
            snapshots.pinBeforeInteraction()
            XCTAssertEqual(window.draws, 1)
            let waitsForUpdates: Bool
            if #available(iOS 26.0, *) { waitsForUpdates = enabled } else { waitsForUpdates = false }
            XCTAssertEqual(window.updateFlags, [waitsForUpdates])
            XCTAssertEqual(events.last?["captureID"] as? String, "first")
            XCTAssertEqual(events.last?["captureState"] as? String, "waiting")
            snapshots.invalidateAcquisition()
            await fulfillment(of: [done], timeout: 3)
            XCTAssertEqual(results.count, 1)
            XCTAssertNotNil(results.first?["token"])
            XCTAssertNotNil(results.first?["timing"])
            XCTAssertEqual(window.draws, 1, "Pinning never recaptures immutable pixels")
        }
    }

    @MainActor func testResetRejectsPinnedProcessingPixels() async throws {
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        let web = try XCTUnwrap(window.rootViewController?.view)
        let snapshots = NativeUICoveredSnapshots()
        snapshots.observeInteractions(window) { _ in }
        defer { snapshots.reset(); window.isHidden = true }
        let done = expectation(description: "reset retires late pixels")
        snapshots.prepare(frames: { ["button": CGRect(x: 40, y: 100, width: 60, height: 44)] },
                          in: web, viewportWidth: web.bounds.width, captureID: "first", delay: 500) { result in
            XCTAssertNil(result["token"]); done.fulfill()
        }
        snapshots.pinBeforeInteraction()
        snapshots.reset()
        await fulfillment(of: [done], timeout: 3)
    }

    @MainActor func testOwnersAreIndependentAndReadyContactDoesNotDrawAgain() async throws {
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        let web = try XCTUnwrap(window.rootViewController?.view)
        let snapshots = NativeUICoveredSnapshots()
        var events: [[String: Any]] = []
        snapshots.observeInteractions(window) { events.append($0) }
        defer { snapshots.reset(); window.isHidden = true }
        let cancelled = expectation(description: "only owner A is cancelled")
        let ready = expectation(description: "owner B finishes")
        snapshots.prepare(frames: { ["a": CGRect(x: 40, y: 100, width: 60, height: 44)] },
                          in: web, viewportWidth: web.bounds.width, captureID: "A", captureOwner: "a", delay: 500) { result in
            XCTAssertNil(result["token"]); cancelled.fulfill()
        }
        var token = ""
        snapshots.prepare(frames: { ["b": CGRect(x: 40, y: 200, width: 60, height: 44)] },
                          in: web, viewportWidth: web.bounds.width, captureID: "B", captureOwner: "b") { result in
            token = result["token"] as? String ?? ""; ready.fulfill()
        }
        snapshots.invalidateAcquisition(owner: "a")
        await fulfillment(of: [cancelled, ready], timeout: 3)
        XCTAssertFalse(token.isEmpty)
        XCTAssertEqual(window.draws, 1)
        snapshots.pinBeforeInteraction()
        XCTAssertEqual(window.draws, 1)
        XCTAssertEqual(events.last?["captureOwner"] as? String, "b")
        XCTAssertNotNil(snapshots.decoded(token)["contactToReadyMs"])
    }

    @MainActor func testExplicitViewCapturesUsePlannerAndKeepSharedRootOrder() async throws {
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController(); window.makeKeyAndVisible()
        let web = try XCTUnwrap(window.rootViewController?.view)
        let red = CountingSnapshotView(frame: CGRect(x: 40, y: 100, width: 100, height: 44))
        let blue = CountingSnapshotView(frame: CGRect(x: 70, y: 110, width: 100, height: 44)); blue.color = .blue
        let green = CountingSnapshotView(frame: CGRect(x: 40, y: 550, width: 100, height: 44)); green.color = .green
        for root in [red, blue, green] { web.addSubview(root) }
        let split = NativeUICoveredSnapshots(), union = NativeUICoveredSnapshots()
        split.viewCaptureCostModel = .init(drawMilliseconds: 0.01, megapixelMilliseconds: 100)
        union.viewCaptureCostModel = .init(drawMilliseconds: 1000, megapixelMilliseconds: 0.01)
        defer { split.reset(); union.reset(); window.isHidden = true }
        func capture(_ snapshots: NativeUICoveredSnapshots) async throws -> [Data] {
            let result: [String: Any] = await withCheckedContinuation { continuation in
                snapshots.prepare(frames: { ["red": red.frame, "blue": blue.frame, "green": green.frame] },
                                  in: web, viewportWidth: web.bounds.width, views: [red, blue, green]) {
                    continuation.resume(returning: $0)
                }
            }
            return try XCTUnwrap(result["parts"] as? [[String: Any]]).map {
                let url = try XCTUnwrap(URL(string: try XCTUnwrap($0["url"] as? String)))
                return try Data(contentsOf: url)
            }
        }
        let splitPixels = try await capture(split)
        XCTAssertEqual(red.draws, 2)
        let unionPixels = try await capture(union)
        XCTAssertEqual(red.draws, 3)
        XCTAssertEqual(splitPixels, unionPixels, "Grouping must preserve alpha and overlapping root draw order")
    }

    @MainActor func testOverlappingRootsInvalidateRelativeMovementButReuseCommonTranslation() async throws {
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        let web = try XCTUnwrap(window.rootViewController?.view)
        web.frame = window.bounds
        let red = CountingSnapshotView(frame: CGRect(x: 40, y: 100, width: 60, height: 44))
        let blue = CountingSnapshotView(frame: CGRect(x: 70, y: 110, width: 60, height: 44))
        blue.color = .blue
        web.addSubview(red); web.addSubview(blue)
        window.layoutIfNeeded()
        let snapshots = NativeUICoveredSnapshots()
        let reference = NativeUICoveredSnapshots()
        defer { snapshots.reset(); reference.reset(); window.isHidden = true }
        func prepare(_ owner: NativeUICoveredSnapshots) async throws -> (String, [URL], Bool) {
            let result: [String: Any] = await withCheckedContinuation { continuation in
                owner.handle(["action": "prepare", "ids": ["red", "blue"], "revision": 1,
                              "viewportWidth": Double(web.bounds.width), "captureMode": "view"], in: web,
                             frames: { _, _ in ["red": red.frame, "blue": blue.frame] }, views: { _ in [red, blue] }) {
                    continuation.resume(returning: $0)
                }
            }
            let parts = try XCTUnwrap(result["parts"] as? [[String: Any]])
            let urls = try parts.map { try XCTUnwrap(URL(string: try XCTUnwrap($0["url"] as? String))) }
            return (try XCTUnwrap(result["token"] as? String), urls, result["reused"] as? Bool == true)
        }
        func pixels(_ image: UIImage) throws -> Data {
            let cgImage = try XCTUnwrap(image.cgImage)
            return try XCTUnwrap(cgImage.dataProvider?.data) as Data
        }
        let first = try await prepare(snapshots)
        let firstPixels = try first.1.map { try pixels(XCTUnwrap(UIImage(contentsOfFile: $0.path))) }
        blue.transform = CGAffineTransform(translationX: 10, y: 0)
        let moved = try await prepare(snapshots)
        XCTAssertFalse(moved.2, "Relative movement changes the shared-context overlap pixels")
        XCTAssertEqual(red.draws, 2)
        XCTAssertEqual(blue.draws, 2)
        XCTAssertNotEqual(moved.1, first.1)
        let movedPixels = try moved.1.map { try pixels(XCTUnwrap(UIImage(contentsOfFile: $0.path))) }
        XCTAssertNotEqual(firstPixels, movedPixels, "The overlap fixture must actually change pixels")
        let fresh = try await prepare(reference)
        XCTAssertEqual(movedPixels, try fresh.1.map { try pixels(XCTUnwrap(UIImage(contentsOfFile: $0.path))) })
        red.transform = CGAffineTransform(translationX: 8, y: 6)
        blue.transform = CGAffineTransform(translationX: 18, y: 6)
        let common = try await prepare(snapshots)
        XCTAssertTrue(common.2)
        XCTAssertEqual(common.1, moved.1)
        XCTAssertEqual(red.draws, 3, "Only the independent reference capture should add a draw")
        XCTAssertTrue(snapshots.restore(in: web, token: common.0))
        let restored = window.subviews.compactMap { ($0 as? UIImageView)?.image }
        XCTAssertEqual(restored.count, movedPixels.count)
        XCTAssertEqual(try restored.map(pixels), movedPixels, "Native return must use the same PNG pixels")
        snapshots.retireCopy(common.0, entry: false)
    }

    @MainActor func testViewCacheSkipsCaptureEncodeAndSaveUntilContentOrPixelsChange() async throws {
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        let web = try XCTUnwrap(window.rootViewController?.view)
        web.frame = window.bounds
        let control = CountingSnapshotView(frame: CGRect(x: 40, y: 100, width: 60, height: 44))
        web.addSubview(control)
        window.layoutIfNeeded()
        let snapshots = NativeUICoveredSnapshots()
        defer { snapshots.reset(); window.isHidden = true }
        func prepare(_ revision: Int) async throws -> (String, URL) {
            let result: [String: Any] = await withCheckedContinuation { continuation in
                snapshots.handle(["action": "prepare", "ids": ["control"], "revision": revision,
                                  "viewportWidth": Double(web.bounds.width), "captureMode": "view"], in: web,
                                 frames: { _, _ in ["control": control.frame] }, views: { _ in [control] }) {
                    continuation.resume(returning: $0)
                }
            }
            let parts = try XCTUnwrap(result["parts"] as? [[String: Any]])
            let path = try XCTUnwrap(parts.first?["url"] as? String)
            return (try XCTUnwrap(result["token"] as? String), try XCTUnwrap(URL(string: path)))
        }
        let first = try await prepare(1)
        XCTAssertEqual(control.draws, 1)
        XCTAssertTrue(snapshots.restore(in: web, token: first.0))
        let originalImage = try XCTUnwrap(window.subviews.compactMap { ($0 as? UIImageView)?.image }.first)
        snapshots.retireCopy(first.0, entry: false)
        control.transform = CGAffineTransform(translationX: 10, y: 0)
        let moved = try await prepare(1)
        XCTAssertEqual(control.draws, 1, "Movement alone must not capture or encode again")
        XCTAssertEqual(moved.1, first.1, "A cache hit must reuse the saved PNG")
        XCTAssertTrue(snapshots.restore(in: web, token: moved.0))
        let reusedImage = try XCTUnwrap(window.subviews.compactMap { ($0 as? UIImageView)?.image }.first)
        XCTAssertTrue(reusedImage === originalImage, "Native restoration must not decode the PNG again")
        snapshots.retireCopy(moved.0, entry: false)
        XCTAssertNotEqual(moved.0, first.0, "Each handoff keeps independent release ownership")
        snapshots.release(first.0)
        snapshots.release(moved.0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: first.1.path), "The bounded view cache owns the idle PNG")
        let updated = try await prepare(2)
        XCTAssertEqual(control.draws, 2)
        XCTAssertNotEqual(updated.1, first.1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: first.1.path), "Replaced unleased files must be deleted")
        try FileManager.default.removeItem(at: updated.1)
        let recovered = try await prepare(2)
        XCTAssertEqual(control.draws, 3, "An evicted cache file must be recovered")
        XCTAssertNotEqual(recovered.1, updated.1)
        control.frame.size.width += 10
        let resized = try await prepare(2)
        XCTAssertEqual(control.draws, 4, "Resizing changes the captured pixels")
        snapshots.reset()
        XCTAssertFalse(FileManager.default.fileExists(atPath: recovered.1.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: resized.1.path))
    }

    @MainActor func testPixelVisibilityLeasesPreserveLayoutAndReleaseInEitherOrder() {
        for reverse in [false, true] {
            let view = UIView(frame: CGRect(x: 20, y: 80, width: 48, height: 48))
            let mask = CALayer()
            view.layer.mask = mask
            let first = NativeUICoveredSnapshots.concealPixels(in: view)
            let second = NativeUICoveredSnapshots.concealPixels(in: view)
            XCTAssertFalse(view.isHidden)
            XCTAssertEqual(view.frame, CGRect(x: 20, y: 80, width: 48, height: 48))
            (reverse ? second : first)()
            XCTAssertFalse(view.layer.mask === mask)
            XCTAssertFalse(view.isUserInteractionEnabled)
            (reverse ? first : second)()
            XCTAssertTrue(view.layer.mask === mask)
            XCTAssertTrue(view.isUserInteractionEnabled)
            XCTAssertFalse(view.accessibilityElementsHidden)
            first(); second()
            XCTAssertTrue(view.layer.mask === mask)
        }
    }

    @MainActor func testProjectedSDKInsideClipDoesNotBlockWebOverlayInput() async throws {
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController(); window.makeKeyAndVisible()
        let web = WKWebView(frame: window.rootViewController!.view.bounds)
        window.rootViewController!.view.addSubview(web)
        let scroll = UIScrollView(frame: CGRect(x: 0, y: 80, width: 320, height: 400))
        scroll.contentSize = CGSize(width: 320, height: 2000); web.addSubview(scroll)
        let host = try XCTUnwrap(NativeUIScrollHosting(webView: web, scrollView: scroll))
        let clip = UIView()
        clip.clipsToBounds = true
        let sdk = UIButton(frame: CGRect(x: 0, y: 0, width: 120, height: 180))
        clip.addSubview(sdk)
        XCTAssertTrue(host.place(clip, frame: CGRect(x: 20, y: 100, width: 120, height: 180)))
        let surface = try XCTUnwrap(clip.superview as? UIScrollView)
        let snapshots = NativeUICoveredSnapshots()
        defer { snapshots.reset(); window.isHidden = true; withExtendedLifetime(host) {} }
        let result: [String: Any] = await withCheckedContinuation { continuation in
            snapshots.prepare(frames: { ["sdk": sdk.convert(sdk.bounds, to: web)] },
                              in: web, viewportWidth: web.bounds.width) { continuation.resume(returning: $0) }
        }
        let token = try XCTUnwrap(result["token"] as? String)
        snapshots.nativeContact = { _ in false } // The Web overlay still owns presentation.
        XCTAssertTrue(snapshots.cover(token, in: web, views: [sdk]))
        XCTAssertTrue(sdk.isHidden)
        XCTAssertFalse(clip.isHidden)
        let point = sdk.convert(CGPoint(x: 60, y: 90), to: surface)
        XCTAssertNil(surface.hitTest(point, with: HostedTouchEvent()), "An empty SDK clipping root must pass through to Web")
        snapshots.restoreControls()
        XCTAssertTrue(surface.hitTest(point, with: HostedTouchEvent()) === sdk)
    }

    @MainActor func testHostedPhotoMovesWithScrollAndRetiresOnContactOrExpiry() async throws {
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController(); window.makeKeyAndVisible()
        let parent = window.rootViewController!.view!
        let web = WKWebView(frame: parent.bounds)
        parent.addSubview(web)
        let scroll = UIScrollView(frame: CGRect(x: 0, y: 80, width: 320, height: 400))
        scroll.contentSize = CGSize(width: 320, height: 2000)
        web.addSubview(scroll)
        let host = try XCTUnwrap(NativeUIScrollHosting(webView: web, scrollView: scroll))
        let control = UIButton(frame: .zero)
        control.backgroundColor = .red
        XCTAssertTrue(host.place(control, frame: CGRect(x: 20, y: 100, width: 120, height: 180)))
        let surface = try XCTUnwrap(control.superview as? UIScrollView)
        let snapshots = NativeUICoveredSnapshots()
        defer { snapshots.reset(); window.isHidden = true; withExtendedLifetime(host) {} }
        let result: [String: Any] = await withCheckedContinuation { continuation in
            snapshots.prepare(frames: { ["button": control.convert(control.bounds, to: web)] },
                              in: web, viewportWidth: web.bounds.width) { continuation.resume(returning: $0) }
        }
        let token = try XCTUnwrap(result["token"] as? String)
        var permitted = false
        var contacts = 0
        snapshots.nativeContact = { received in
            XCTAssertEqual(received, token)
            contacts += 1
            return permitted
        }
        XCTAssertTrue(snapshots.cover(token, in: web, views: [control]))
        let copy = try XCTUnwrap(surface.subviews.compactMap { $0 as? UIImageView }.first)
        let before = copy.convert(copy.bounds, to: web).minY
        scroll.contentOffset.y = 40
        XCTAssertEqual(copy.convert(copy.bounds, to: web).minY, before - 40, accuracy: 0.1)
        XCTAssertTrue(control.isHidden)
        let point = control.convert(CGPoint(x: 60, y: 90), to: surface)
        XCTAssertNil(surface.hitTest(point, with: HostedTouchEvent()), "A declined contact must retain the photo")
        XCTAssertTrue(control.isHidden)
        permitted = true
        XCTAssertTrue(surface.hitTest(point, with: HostedTouchEvent()) === control,
                      "Restore before UIKit chooses the target for the original touch")
        XCTAssertFalse(control.isHidden)
        XCTAssertNil(copy.superview)
        _ = surface.hitTest(point, with: HostedTouchEvent())
        XCTAssertEqual(contacts, 2, "The restoration lease must be retired exactly once")

        // Without a painted acknowledgement or contact, the hosted copy must also expire.
        XCTAssertTrue(snapshots.cover(token, in: web, views: [control], transient: true))
        let pending = try XCTUnwrap(surface.subviews.compactMap { $0 as? UIImageView }.first)
        XCTAssertTrue(control.isHidden)
        try await Task.sleep(nanoseconds: 700_000_000)
        XCTAssertFalse(control.isHidden)
        XCTAssertNil(pending.superview)
        XCTAssertTrue(snapshots.identifiers(for: token).isEmpty)
    }

    @MainActor func testMovingSurfaceSharesEntryAndReturnCovers() async throws {
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        let web = window.rootViewController!.view!
        web.frame = window.bounds
        window.layoutIfNeeded()
        let snapshots = NativeUICoveredSnapshots()
        defer { snapshots.reset(); window.isHidden = true }
        let control = UIView()
        let result: [String: Any] = await withCheckedContinuation { continuation in
            snapshots.handle(["action": "prepare", "ids": ["button"], "revision": 1,
                              "viewportWidth": Double(web.bounds.width), "imageSurface": "web"], in: web,
                             frames: { _, _ in ["button": CGRect(x: 20, y: 80, width: 60, height: 108)] },
                             anchorFrames: { ["button": CGRect(x: 20, y: 80, width: 60, height: 40)] },
                             views: { _ in [control] }, complete: { continuation.resume(returning: $0) })
        }
        let packet = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONSerialization.data(withJSONObject: result)) as? [String: Any])
        let anchor = (packet["parts"] as? [[String: Any]])?.first?["anchorBounds"] as? [String: Double]
        XCTAssertEqual(anchor, ["x": 12, "y": 12, "width": 60, "height": 40])
        let token = try XCTUnwrap(result["token"] as? String)
        XCTAssertTrue(snapshots.cover(token, in: web, views: [control], transient: true))
        XCTAssertFalse(control.isHidden)
        XCTAssertNotNil(control.layer.mask)
        XCTAssertFalse(control.isUserInteractionEnabled)
        XCTAssertTrue(control.accessibilityElementsHidden)
        XCTAssertEqual(window.subviews.compactMap { $0 as? UIImageView }.count, 1)
        snapshots.retireCopy(token, entry: true)
        XCTAssertTrue(window.subviews.compactMap { $0 as? UIImageView }.isEmpty)
        XCTAssertTrue(snapshots.restore(in: web, token: token))
        XCTAssertEqual(window.subviews.compactMap { $0 as? UIImageView }.count, 1)
        snapshots.restoreControls()
        XCTAssertFalse(control.isHidden)
        XCTAssertNil(control.layer.mask)
        XCTAssertTrue(control.isUserInteractionEnabled)
        XCTAssertFalse(control.accessibilityElementsHidden)
        snapshots.retireCopy(token, entry: false)
        XCTAssertTrue(window.subviews.compactMap { $0 as? UIImageView }.isEmpty)
    }

    @MainActor func testRequestHandoffValidatesDestinationsAndRetainsRendererVisibility() async throws {
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        let web = window.rootViewController!.view!
        web.frame = window.bounds
        window.layoutIfNeeded()
        let control = UIView()
        let snapshots = NativeUICoveredSnapshots()
        defer { snapshots.reset(); window.isHidden = true }
        var rendererRetired = false
        var selectionRejected = false
        func send(_ request: [String: Any]) async -> [String: Any] {
            await withCheckedContinuation { continuation in
                snapshots.handle(request, in: web, frames: { ids, revision in
                    revision == 7 && ids == ["button"] ? ["button": CGRect(x: 20, y: 80, width: 60, height: 44)] : [:]
                }, views: { ids in
                    guard ids == ["button"], !selectionRejected else { return nil }
                    return rendererRetired ? [] : [control, control]
                }, complete: { continuation.resume(returning: $0) })
            }
        }
        let capture = await send(["action": "prepare", "ids": ["button"], "revision": 7, "viewportWidth": Double(web.bounds.width / 2)])
        let token = try XCTUnwrap(capture["token"] as? String)
        let wire = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONSerialization.data(withJSONObject: capture)) as? [String: Any])
        var part = try XCTUnwrap((wire["parts"] as? [[String: Any]])?.first)
        XCTAssertEqual(part["anchorBounds"] as? [String: Double], ["x": 6, "y": 6, "width": 30, "height": 22])
        part["y"] = (part["y"] as! Double) + 30
        let request: [String: Any] = ["action": "cover", "token": token, "viewportWidth": Double(web.bounds.width / 2), "parts": [part]]
        var invalid = request
        invalid["parts"] = [part, part]
        let rejected = await send(invalid)
        XCTAssertEqual(rejected["shown"] as? Bool, false)
        XCTAssertFalse(control.isHidden)
        let covered = await send(request)
        XCTAssertEqual(covered["shown"] as? Bool, true)
        XCTAssertTrue(control.isHidden)
        let copy = try XCTUnwrap(window.subviews.compactMap { $0 as? UIImageView }.first)
        XCTAssertEqual(copy.frame.minY, web.convert(CGPoint(x: 0, y: 128), to: window).y, accuracy: 0.01)
        _ = await send(["action": "painted", "token": token])
        var restore = request; restore["action"] = "restore"
        let restored = await send(restore)
        XCTAssertEqual(restored["shown"] as? Bool, true)
        _ = await send(["action": "painted", "token": token])
        XCTAssertFalse(window.subviews.compactMap { $0 as? UIImageView }.isEmpty)
        snapshots.restoreControls() // The renderer performs its normal native update.
        XCTAssertFalse(control.isHidden)
        _ = await send(["action": "restored", "token": token])
        XCTAssertTrue(window.subviews.compactMap { $0 as? UIImageView }.isEmpty)
        // Image presentation can retire renderer views without releasing its source.
        rendererRetired = true
        let reopened = await send(request)
        XCTAssertEqual(reopened["shown"] as? Bool, true)
        XCTAssertFalse(control.isHidden)
        _ = await send(["action": "painted", "token": token])
        selectionRejected = true
        let refused = await send(request)
        XCTAssertEqual(refused["shown"] as? Bool, false)
        _ = await send(["action": "release", "token": token])
        let stale = await send(request)
        XCTAssertEqual(stale["shown"] as? Bool, false)
        XCTAssertFalse(control.isHidden)
    }

    @MainActor func testExpiredEntryRestoresOnlyOwnedViewsAndRejectsLatePaint() async throws {
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        let web = window.rootViewController!.view!
        web.frame = window.bounds
        window.layoutIfNeeded()
        let visible = UIView(), hidden = UIView()
        hidden.isHidden = true
        let snapshots = NativeUICoveredSnapshots()
        defer { snapshots.reset(); window.isHidden = true }
        func send(_ request: [String: Any]) async -> [String: Any] {
            await withCheckedContinuation { continuation in
                snapshots.handle(request, in: web,
                                 frames: { _, _ in ["button": CGRect(x: 20, y: 80, width: 60, height: 44)] },
                                 views: { _ in [visible, hidden] }, complete: { continuation.resume(returning: $0) })
            }
        }
        let capture = await send(["action": "prepare", "ids": ["button"], "revision": 1, "viewportWidth": Double(web.bounds.width)])
        let token = try XCTUnwrap(capture["token"] as? String)
        let covered = await send(["action": "cover", "token": token])
        XCTAssertEqual(covered["shown"] as? Bool, true)
        XCTAssertTrue(visible.isHidden)
        try await Task.sleep(nanoseconds: 700_000_000)
        XCTAssertFalse(visible.isHidden)
        XCTAssertTrue(hidden.isHidden)
        XCTAssertFalse(snapshots.hidesNativeControls)
        XCTAssertNil(snapshots.coveringToken)
        XCTAssertTrue(window.subviews.compactMap { $0 as? UIImageView }.isEmpty)
        let late = await send(["action": "painted", "token": token])
        XCTAssertEqual(late["shown"] as? Bool, false)
        let retry = await send(["action": "cover", "token": token])
        XCTAssertEqual(retry["shown"] as? Bool, false)
    }

    @MainActor func testViewCapturePreservesAlphaWithoutWindowBackgroundOrDuplicateViews() async throws {
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        let web = window.rootViewController!.view!
        web.frame = window.bounds
        let control = TransparentSnapshotTestView(frame: CGRect(x: 20, y: 80, width: 60, height: 44))
        web.addSubview(control)
        window.layoutIfNeeded()
        let snapshots = NativeUICoveredSnapshots()
        defer { snapshots.reset(); window.isHidden = true }
        let result: [String: Any] = await withCheckedContinuation { continuation in
            snapshots.handle(["action": "prepare", "ids": ["button"], "revision": 1,
                              "viewportWidth": Double(web.bounds.width), "captureMode": "view"], in: web,
                             frames: { _, _ in ["button": control.frame] },
                             views: { _ in [control, control] }, complete: { continuation.resume(returning: $0) })
        }
        let parts = try XCTUnwrap(result["parts"] as? [[String: Any]])
        let url = try XCTUnwrap(URL(string: try XCTUnwrap(parts.first?["url"] as? String)))
        let image = try XCTUnwrap(UIImage(contentsOfFile: url.path)?.cgImage)
        XCTAssertEqual(image.bitsPerComponent, 16)
        for (fraction, expectedAlpha) in [(0.01, 0), (0.5, 128)] {
            let sample = try XCTUnwrap(image.cropping(to: CGRect(x: Int(Double(image.width) * fraction), y: image.height / 2, width: 1, height: 1)))
            var pixel = [UInt8](repeating: 0, count: 4)
            pixel.withUnsafeMutableBytes { bytes in
                let context = CGContext(data: bytes.baseAddress, width: 1, height: 1, bitsPerComponent: 8,
                                        bytesPerRow: 4, space: CGColorSpaceCreateDeviceRGB(),
                                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
                context.draw(sample, in: CGRect(x: 0, y: 0, width: 1, height: 1))
            }
            XCTAssertEqual(Double(pixel[3]), Double(expectedAlpha), accuracy: 1, "Capture must preserve renderer alpha instead of including the white window or drawing the renderer twice")
        }
        control.removeFromSuperview()
        let rejected: [String: Any] = await withCheckedContinuation { continuation in
            snapshots.handle(["action": "prepare", "ids": ["button"], "revision": 1,
                              "viewportWidth": Double(web.bounds.width), "captureMode": "view"], in: web,
                             frames: { _, _ in ["button": control.frame] },
                             views: { _ in [control] }, complete: { continuation.resume(returning: $0) })
        }
        XCTAssertTrue(rejected.isEmpty, "A detached renderer must not produce a valid empty image")
    }

    @MainActor func testCapturePreservesCropPositionAndOrientation() async throws {
        let owner = UIViewController()
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.pattern = true
        window.rootViewController = owner
        window.makeKeyAndVisible()
        let view = owner.view!
        view.frame = window.bounds
        window.layoutIfNeeded()
        let snapshots = NativeUICoveredSnapshots()
        defer { snapshots.reset(); window.isHidden = true }
        let result: [String: Any] = await withCheckedContinuation { continuation in
            snapshots.prepare(frames: { ["control": CGRect(x: 20, y: 80, width: 48, height: 48)] },
                              in: view, viewportWidth: view.bounds.width) { continuation.resume(returning: $0) }
        }
        let token = try XCTUnwrap(result["token"] as? String)
        let parts = try XCTUnwrap(result["parts"] as? [[String: Any]])
        let url = try XCTUnwrap(URL(string: try XCTUnwrap(parts.first?["url"] as? String)))
        let image = try XCTUnwrap(UIImage(contentsOfFile: url.path)?.cgImage)
        XCTAssertEqual(image.bitsPerComponent, 16, "PNG must retain 16-bit channel precision")
        XCTAssertEqual(image.colorSpace?.name, CGColorSpace.displayP3, "PNG must carry its Display P3 profile")
        XCTAssertEqual(image.width, Int(72 * window.screen.scale))
        XCTAssertEqual(image.height, Int(72 * window.screen.scale))
        for (fraction, channel) in [(0.25, 0), (0.75, 2)] {
            let sample = try XCTUnwrap(image.cropping(to: CGRect(x: image.width / 2, y: Int(Double(image.height) * fraction), width: 1, height: 1)))
            var rgba = [UInt8](repeating: 0, count: 4)
            rgba.withUnsafeMutableBytes { bytes in
                let context = CGContext(data: bytes.baseAddress, width: 1, height: 1, bitsPerComponent: 8,
                                        bytesPerRow: 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
                context.draw(sample, in: CGRect(x: 0, y: 0, width: 1, height: 1))
            }
            XCTAssertGreaterThan(rgba[channel], 240)
            XCTAssertLessThan(rgba[2 - channel], 10, "Capture must keep top red and bottom blue at the requested crop")
        }
        XCTAssertTrue(snapshots.cover(token, in: view, views: []))
        let copy = try XCTUnwrap(window.subviews.compactMap { $0 as? UIImageView }.first?.image?.cgImage)
        XCTAssertFalse(copy.bitmapInfo.contains(.floatComponents), "Native handoff must use encoded PNG pixels, not the pre-conversion Float16 crop")
        XCTAssertEqual(copy.bitsPerComponent, image.bitsPerComponent)
        XCTAssertEqual(copy.colorSpace?.name, image.colorSpace?.name)
        // Opaque PNGs omit alpha. Compare every rendered sample in a common 16-bit P3 layout.
        func renderedPixels(_ source: CGImage) throws -> Data {
            let context = try XCTUnwrap(CGContext(data: nil, width: source.width, height: source.height,
                                                  bitsPerComponent: 16, bytesPerRow: source.width * 8,
                                                  space: try XCTUnwrap(CGColorSpace(name: CGColorSpace.displayP3)),
                                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            context.setBlendMode(.copy)
            context.draw(source, in: CGRect(x: 0, y: 0, width: source.width, height: source.height))
            return Data(bytes: try XCTUnwrap(context.data), count: context.bytesPerRow * source.height)
        }
        XCTAssertEqual(copy.width, image.width)
        XCTAssertEqual(copy.height, image.height)
        XCTAssertEqual(try renderedPixels(copy), try renderedPixels(image))
        snapshots.release(token)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    }

    @MainActor func testCaptureRetainsSubEightBitColorDifferences() async throws {
        let owner = UIViewController()
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.precisionPattern = true
        window.rootViewController = owner
        window.makeKeyAndVisible()
        let view = owner.view!
        view.frame = window.bounds
        window.layoutIfNeeded()
        let snapshots = NativeUICoveredSnapshots()
        defer { snapshots.reset(); window.isHidden = true }
        let result: [String: Any] = await withCheckedContinuation { continuation in
            snapshots.prepare(frames: { ["control": CGRect(x: 20, y: 80, width: 48, height: 48)] },
                              in: view, viewportWidth: view.bounds.width) { continuation.resume(returning: $0) }
        }
        let parts = try XCTUnwrap(result["parts"] as? [[String: Any]])
        let path = try XCTUnwrap(parts.first?["url"] as? String)
        let image = try XCTUnwrap(UIImage(contentsOfFile: try XCTUnwrap(URL(string: path)).path)?.cgImage)
        var samples: [Float] = []
        for fraction in [0.25, 0.75] {
            let sample = try XCTUnwrap(image.cropping(to: CGRect(x: Int(Double(image.width) * fraction), y: image.height / 2, width: 1, height: 1)))
            var rgba = [Float](repeating: 0, count: 4)
            try rgba.withUnsafeMutableBytes { bytes in
                let context = try XCTUnwrap(CGContext(data: bytes.baseAddress, width: 1, height: 1,
                                                      bitsPerComponent: 32, bytesPerRow: 16,
                                                      space: CGColorSpace(name: CGColorSpace.extendedDisplayP3)!,
                                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue |
                                                        CGBitmapInfo.floatComponents.rawValue | CGBitmapInfo.byteOrder32Little.rawValue))
                context.draw(sample, in: CGRect(x: 0, y: 0, width: 1, height: 1))
            }
            samples.append(rgba[0])
        }
        // Both input values round to 128/255 at 8-bit precision.
        XCTAssertEqual(samples[0], 0.5003, accuracy: 0.0003)
        XCTAssertEqual(samples[1], 0.5008, accuracy: 0.0003)
        XCTAssertGreaterThan(samples[1] - samples[0], 0.0002)
    }

    @MainActor func testMovingModalCaptureAndReturnDoNotReplaceBackgroundOwnership() async throws {
        let owner = UIViewController()
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = owner
        window.makeKeyAndVisible()
        let view = owner.view!
        view.frame = window.bounds
        window.layoutIfNeeded()
        let snapshots = NativeUICoveredSnapshots()
        defer { snapshots.reset(); window.isHidden = true }
        func capture(_ id: String) async -> [String: Any] {
            await withCheckedContinuation { continuation in
                snapshots.prepare(frames: { [id: CGRect(x: 20, y: 80, width: 48, height: 48)] },
                                  in: view, viewportWidth: view.bounds.width) { continuation.resume(returning: $0) }
            }
        }
        let backCapture = await capture("back")
        let background = try XCTUnwrap(backCapture["token"] as? String)
        XCTAssertTrue(snapshots.cover(background, in: view, views: []))
        snapshots.retireCopy(background)
        let modalCapture = await capture("modal")
        let foreground = try XCTUnwrap(modalCapture["token"] as? String)
        XCTAssertTrue(snapshots.cover(foreground, in: view, views: [], transient: true))
        XCTAssertEqual(snapshots.coveringToken, background)
        snapshots.retireCopy(foreground)
        let destination = CGRect(x: 8, y: 320, width: 72, height: 72)
        XCTAssertTrue(snapshots.restore(in: view, token: foreground, frames: ["modal": destination]))
        snapshots.retireCopy(foreground)
        let returned = try XCTUnwrap(window.subviews.compactMap { $0 as? UIImageView }.first)
        XCTAssertEqual(returned.frame, view.convert(destination, to: window))
        snapshots.retireCopy(foreground, entry: false)
        XCTAssertNil(returned.superview)
        XCTAssertEqual(snapshots.identifiers(for: foreground), ["modal"], "Retiring a return copy must preserve its reusable capture")
        XCTAssertTrue(snapshots.cover(foreground, in: view, views: [], transient: true, frames: ["modal": destination]))
        XCTAssertEqual(window.subviews.compactMap { $0 as? UIImageView }.first?.frame, view.convert(destination, to: window),
                       "A repeated cover must use the restored position without a new capture")
        snapshots.retireCopy(foreground, entry: false)
        XCTAssertFalse(window.subviews.compactMap { $0 as? UIImageView }.isEmpty, "An old return acknowledgement cannot remove a new entry copy")
        snapshots.release(foreground)
        XCTAssertTrue(window.subviews.compactMap { $0 as? UIImageView }.isEmpty)
        XCTAssertEqual(snapshots.coveringToken, background)
        XCTAssertEqual(snapshots.identifiers(for: background), ["back"])
    }

    @MainActor func testCoverHidesOnlyItsViewsAndOldReturnTimerCannotOrphanNewCopy() async throws {
        let owner = UIViewController()
        let window = SnapshotTestWindow(frame: UIScreen.main.bounds)
        window.rootViewController = owner
        window.makeKeyAndVisible()
        let view = owner.view!
        view.backgroundColor = .white
        view.frame = window.bounds
        window.layoutIfNeeded()
        let snapshots = NativeUICoveredSnapshots()
        defer { snapshots.reset(); window.isHidden = true }
        let capture: [String: Any] = await withCheckedContinuation { continuation in
            snapshots.prepare(frames: { ["button": CGRect(x: 20, y: 80, width: 60, height: 44)] },
                              in: view, viewportWidth: view.bounds.width) { continuation.resume(returning: $0) }
        }
        let token = try XCTUnwrap(capture["token"] as? String)
        let visible = UIView(), hidden = UIView()
        hidden.isHidden = true
        XCTAssertFalse(snapshots.cover("missing", in: view, views: [visible]))
        XCTAssertFalse(visible.isHidden, "Failed cover must not mutate visibility")
        XCTAssertTrue(snapshots.cover(token, in: view, views: [visible, hidden]))
        XCTAssertTrue(visible.isHidden)
        XCTAssertTrue(hidden.isHidden)
        snapshots.release("stale-token")
        XCTAssertTrue(visible.isHidden)
        XCTAssertFalse(window.subviews.compactMap { $0 as? UIImageView }.isEmpty)
        snapshots.retireCopy("stale-token")
        XCTAssertFalse(window.subviews.compactMap { $0 as? UIImageView }.isEmpty)
        snapshots.retireCopy(token)
        XCTAssertTrue(window.subviews.compactMap { $0 as? UIImageView }.isEmpty)
        XCTAssertTrue(snapshots.restore(in: view))
        snapshots.finishCovering()
        snapshots.retireCopy(token)
        XCTAssertFalse(window.subviews.compactMap { $0 as? UIImageView }.isEmpty,
                       "A delayed entry acknowledgement must not remove the return copy")
        snapshots.cover(token, in: view, views: [visible, hidden])
        // A second return copy must not be retired by the first copy's timer.
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertTrue(snapshots.restore(in: view))
        let returned = try XCTUnwrap(window.subviews.compactMap { $0 as? UIImageView }.first)
        XCTAssertTrue(returned.superview === window)
        try await Task.sleep(nanoseconds: 250_000_000)
        XCTAssertTrue(returned.superview === window)
        snapshots.restoreControls()
        XCTAssertFalse(visible.isHidden)
        XCTAssertTrue(hidden.isHidden)
        visible.isHidden = true // A normal native update now owns visibility.
        snapshots.release(token)
        XCTAssertTrue(visible.isHidden)
        XCTAssertNil(returned.superview, "An old timer must not orphan the newer copy")
        XCTAssertTrue(window.subviews.compactMap { $0 as? UIImageView }.isEmpty)
    }
}

// Swift package tests have no hosted application scene. Supply deterministic
// pixels here; actual UIKit capture is also verified in hosted device integration tests.
final class SnapshotTestWindow: UIWindow {
    var beforeDraw: (() -> Void)?
    var draws = 0
    var updateFlags: [Bool] = []
    var pattern = false
    var precisionPattern = false
    var bottomPatch = false
    override func drawHierarchy(in rect: CGRect, afterScreenUpdates: Bool) -> Bool {
        beforeDraw?()
        draws += 1
        updateFlags.append(afterScreenUpdates)
        UIColor.white.setFill()
        UIRectFill(rect)
        if pattern {
            UIColor.red.setFill()
            UIRectFill(CGRect(x: 8, y: 68, width: 72, height: 36))
            UIColor.blue.setFill()
            UIRectFill(CGRect(x: 8, y: 104, width: 72, height: 36))
        }
        if bottomPatch {
            UIColor.green.setFill()
            UIRectFill(CGRect(x: 40, y: 550, width: 20, height: 20))
        }
        if precisionPattern {
            let context = UIGraphicsGetCurrentContext()!
            let space = CGColorSpace(name: CGColorSpace.extendedDisplayP3)!
            for (x, red) in [(8.0, 0.5003), (44.0, 0.5008)] {
                context.setFillColor(CGColor(colorSpace: space, components: [red, 0.25, 0.25, 1])!)
                context.fill(CGRect(x: x, y: 68, width: 36, height: 72))
            }
        }
        return true
    }
}

// swiftlint:enable force_unwrapping force_cast

private final class TransparentSnapshotTestView: UIView {
    override func drawHierarchy(in rect: CGRect, afterScreenUpdates: Bool) -> Bool {
        UIColor.red.withAlphaComponent(0.5).setFill()
        UIRectFillUsingBlendMode(rect, .normal)
        return true
    }
}

private final class CountingSnapshotView: UIView {
    var draws = 0
    var color = UIColor.red
    override func drawHierarchy(in rect: CGRect, afterScreenUpdates: Bool) -> Bool {
        draws += 1
        color.setFill()
        UIRectFill(rect)
        return true
    }
}

private final class HostedTouchEvent: UIEvent {
    override var type: UIEvent.EventType { .touches }
}
