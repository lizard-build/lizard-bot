import Foundation
import WebKit

/// Serves the panel at lizard-bot://app/: Web/bot/panel.html as src/panel/panel.html (the
/// address Studio's scripts expect), Web/bot/* at /bot/, and Lizard Studio's files from
/// Web/studio/. Read from the app's Resources, or LIZARD_BOT_WEB (a checkout's Web folder).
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
    ]

    func file(for path: String) -> URL? {
        let relative: String
        if path == "/src/panel/panel.html" { relative = "bot/panel.html" }
        else if path.hasPrefix("/bot/") { relative = String(path.dropFirst()) }
        else { relative = "studio" + path }
        let url = root.appendingPathComponent(relative).standardizedFileURL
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
