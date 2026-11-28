import WebKit
import XCTest
import WebViewNativeUIEngine

@MainActor
final class DocumentObservationTests: XCTestCase {
    func testObservationFollowsItsWebViewAndTokenLifetime() async {
        let configuration = WKWebViewConfiguration()
        let first = WKWebView(frame: .zero, configuration: configuration)
        let second = WKWebView(frame: .zero, configuration: configuration)
        var firstCount = 0
        var secondCount = 0
        var pending = expectation(description: "First document")
        let retained = NativeUIDocumentObservation(webView: first) {
            firstCount += 1
            pending.fulfill()
        }
        var extra: NativeUIDocumentObservation? = NativeUIDocumentObservation(webView: first) {
            secondCount += 1
        }
        let otherDocument = expectation(description: "Other WebView")
        let other = NativeUIDocumentObservation(webView: second) { otherDocument.fulfill() }
        first.loadHTMLString("<body>First</body>", baseURL: nil)
        await fulfillment(of: [pending], timeout: 10)
        XCTAssertEqual(secondCount, 1)
        XCTAssertNotNil(extra)
        extra = nil
        second.loadHTMLString("<body>Other</body>", baseURL: nil)
        await fulfillment(of: [otherDocument], timeout: 10)
        pending = expectation(description: "Replacement document")
        first.loadHTMLString("<body>Replacement</body>", baseURL: nil)
        await fulfillment(of: [pending], timeout: 10)
        XCTAssertEqual(firstCount, 2)
        XCTAssertEqual(secondCount, 1)
        withExtendedLifetime((retained, other)) {}
    }
}
