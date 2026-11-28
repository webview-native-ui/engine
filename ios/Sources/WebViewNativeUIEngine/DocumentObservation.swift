import WebKit

/// Retain the observation for the lifetime of the renderer. Only new main documents trigger cleanup.
@MainActor
public final class NativeUIDocumentObservation {
    fileprivate weak var webView: WKWebView?
    fileprivate let documentStarted: () -> Void

    public init(webView: WKWebView, onReplacement: @escaping () -> Void) {
        self.webView = webView
        documentStarted = onReplacement
        DocumentHandler.shared(webView.configuration.userContentController).observations.add(self)
    }
}

@MainActor
private final class DocumentHandler: NSObject, WKScriptMessageHandler {
    static let handlers = NSMapTable<WKUserContentController, DocumentHandler>.weakToWeakObjects()
    let observations = NSHashTable<NativeUIDocumentObservation>.weakObjects()

    static func shared(_ controller: WKUserContentController) -> DocumentHandler {
        if let existing = handlers.object(forKey: controller) { return existing }
        let handler = DocumentHandler()
        let world = WKContentWorld.world(name: "WebViewNativeUIEngine.Document")
        controller.add(handler, contentWorld: world, name: "documentStarted")
        controller.addUserScript(WKUserScript(source: "window.webkit.messageHandlers.documentStarted.postMessage(null)",
                                             injectionTime: .atDocumentStart, forMainFrameOnly: true, in: world))
        handlers.setObject(handler, forKey: controller)
        return handler
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let source = message.webView else { return }
        for observation in observations.allObjects where observation.webView === source {
            observation.documentStarted()
        }
    }
}
