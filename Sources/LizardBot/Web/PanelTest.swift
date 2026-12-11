import AppKit
import WebKit

/// The panel test inside the real app (CI on macOS): LIZARD_BOT_PANEL_TEST names a script that
/// runs in the page after the bridge (Lizard's API answered in the page, the sandbox pointed at
/// a local lizard-bot-host, then the steps); it saves pictures of the web view with testShot and
/// ends the app with testDone. LIZARD_BOT_PANEL_OUT is where pictures and results.json go.
@MainActor
final class PanelTest {
    let script: String
    let out: URL
    let hostVersion: String?
    private var count = 0

    init(script: String, out: URL, hostVersion: String?) {
        self.script = script
        self.out = out
        self.hostVersion = hostVersion
    }

    static func fromEnvironment() -> PanelTest? {
        let env = ProcessInfo.processInfo.environment
        guard let path = env["LIZARD_BOT_PANEL_TEST"], let script = try? String(contentsOfFile: path, encoding: .utf8) else { return nil }
        let out = URL(fileURLWithPath: env["LIZARD_BOT_PANEL_OUT"] ?? NSTemporaryDirectory() + "lizard-bot-panel-test", isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        // A run that hangs still ends.
        DispatchQueue.main.asyncAfter(deadline: .now() + 300) {
            try? Data(#"{"error":"timed out"}"#.utf8).write(to: out.appendingPathComponent("results.json"))
            exit(2)
        }
        return PanelTest(script: script, out: out, hostVersion: env["LIZARD_BOT_HOST_VERSION"])
    }

    /// The site the test serves (Web/test/in-app.mjs writes its address to <script>.site).
    nonisolated static func siteFromEnvironment() -> String? {
        guard let path = ProcessInfo.processInfo.environment["LIZARD_BOT_PANEL_TEST"],
              let text = try? String(contentsOfFile: path + ".site", encoding: .utf8) else { return nil }
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func shot(_ webView: WKWebView, name: String, done: @escaping () -> Void) {
        count += 1
        let file = out.appendingPathComponent(String(format: "%02d-%@.png", count, name))
        webView.takeSnapshot(with: nil) { image, _ in
            if let image, let tiff = image.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) {
                try? png.write(to: file)
            }
            done()
        }
    }

    func finish(_ results: [String: Any]) {
        var results = results
        // The windows the user would see: a run can pass in a web view no window shows.
        results["windows"] = NSApp.windows.filter(\.isVisible).map { w -> [String: Any] in
            ["title": w.title, "width": Int(w.frame.width), "height": Int(w.frame.height), "key": w.isKeyWindow]
        }
        if let data = try? JSONSerialization.data(withJSONObject: results, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: out.appendingPathComponent("results.json"))
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { exit((results["failed"] as? Int ?? 0) == 0 ? 0 : 1) }
    }
}
