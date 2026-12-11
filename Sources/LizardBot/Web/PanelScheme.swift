import Foundation
import WebKit

/// Serves the panel at lizard-bot://app/: the site Web/pwa/build.sh --mac put together
/// (Web/bot/panel.html as src/panel/panel.html, the address Studio's scripts expect; /bot/,
/// /pwa/ and Lizard Studio's files). Read from the app's Resources/Web, or LIZARD_BOT_WEB (a
/// site that build.sh --mac made from a checkout).
final class PanelScheme: NSObject, WKURLSchemeHandler {
    static let scheme = "lizard-bot"
    /// As Lizard Studio opens in a Chrome tab (window-mode.js): the chat list stays open on the left.
    static let home = URL(string: "lizard-bot://app/src/panel/panel.html?mode=tab&sourceWindowId=1")!

    let root: URL = {
        if let dev = ProcessInfo.processInfo.environment["LIZARD_BOT_WEB"] { return URL(fileURLWithPath: dev, isDirectory: true) }
        return (Bundle.main.resourceURL ?? URL(fileURLWithPath: ".")).appendingPathComponent("Web", isDirectory: true)
    }()

    private static let types: [String: String] = [
        "html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8", "css": "text/css; charset=utf-8",
        "png": "image/png", "svg": "image/svg+xml", "woff2": "font/woff2", "json": "application/json", "ico": "image/x-icon",
        "webp": "image/webp", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "mp4": "video/mp4", "mp3": "audio/mpeg",
    ]

    func file(for path: String) -> URL? {
        let url = root.appendingPathComponent(String(path.drop(while: { $0 == "/" }))).standardizedFileURL
        // Nothing outside Web/.
        guard url.path.hasPrefix(root.standardizedFileURL.path + "/") else { return nil }
        return url
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        guard let file = file(for: url.path), let data = try? Data(contentsOf: file) else {
            let missing = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: [:])!
            task.didReceive(missing)
            task.didFinish()
            return
        }
        let type = Self.types[file.pathExtension.lowercased()] ?? "application/octet-stream"
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": type, "Content-Length": String(data.count), "Cache-Control": "no-store"])!
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}
