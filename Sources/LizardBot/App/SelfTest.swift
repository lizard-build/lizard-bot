import AppKit
import Foundation
import StudioCore

/// `--selftest <folder> [--selftest-form <url>]`: runs every Mac and Chrome op this app answers,
/// as the cloud would ask for them, and writes results.json plus the images into the folder.
/// CI runs it on a macOS runner; nothing here touches the network but Chrome's pages.
enum SelfTest {
    static func requested() -> (out: URL, form: String?)? {
        let args = CommandLine.arguments
        guard let i = args.firstIndex(of: "--selftest"), i + 1 < args.count else { return nil }
        let form = args.firstIndex(of: "--selftest-form").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil }
        return (URL(fileURLWithPath: args[i + 1]), form)
    }

    @MainActor
    static func run(out: URL, form: String?) async {
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let mac = MacController()
        let chrome = ChromeController(appName: { "Google Chrome" })
        var results: [JSONValue] = []
        var n = 0

        @discardableResult
        func step(_ name: String, _ op: String, _ args: JSONValue, chrome useChrome: Bool = false,
                  check: (OpReply) -> String? = { $0.ok ? nil : ($0.error ?? "failed") }) async -> OpReply {
            n += 1
            let started = Date()
            let r = useChrome ? await chrome.handle(op: op, args: args, session: "selftest") : await mac.handle(op: op, args: args)
            var data = r.data
            if let url = data?["dataUrl"]?.string, let comma = url.firstIndex(of: ",") {
                let ext = url.hasPrefix("data:image/png") ? "png" : "jpg"
                let file = String(format: "%02d-%@.%@", n, name, ext)
                if let bytes = Data(base64Encoded: String(url[url.index(after: comma)...])) {
                    try? bytes.write(to: out.appendingPathComponent(file))
                }
                data = data?.setting("dataUrl", .string("saved as \(file)"))
            }
            let problem = check(r)
            let text = data?.jsonText() ?? "null"
            results.append([
                "step": .number(Double(n)), "name": .string(name), "op": .string(op), "ok": .bool(r.ok),
                "pass": .bool(problem == nil), "problem": problem.map { .string($0) } ?? .null,
                "ms": .number((Date().timeIntervalSince(started) * 1000).rounded()),
                "data": .string(String(text.prefix(1500))), "error": r.error.map { .string($0) } ?? .null,
            ])
            NSLog("selftest %@ %@ %@", problem == nil ? "PASS" : "FAIL", name, problem ?? "")
            return r
        }
        func str(_ r: OpReply, _ path: String...) -> String {
            var v: JSONValue? = r.data
            for p in path { v = v?[p] }
            return v?.string ?? v?.jsonText() ?? ""
        }

        // ---- the Mac
        await step("shell", "mac_shell", ["command": "echo hello-from-lizard && uname -sm"]) {
            $0.ok && str($0, "stdout").contains("hello-from-lizard") ? nil : "no hello in stdout: \(str($0, "stdout"))"
        }
        await step("shell-timeout", "mac_shell", ["command": "sleep 20; echo late", "timeoutSec": 2]) {
            $0.data?["timedOut"]?.bool == true ? nil : "no timeout: \($0.data?.jsonText() ?? "-")"
        }
        await step("shell-cwd", "mac_shell", ["command": "pwd", "cwd": "~/Downloads"]) {
            str($0, "stdout").contains("Downloads") ? nil : "cwd not applied"
        }
        await step("applescript", "mac_applescript", ["script": "return 6 * 7"]) {
            str($0, "result").contains("42") ? nil : "AppleScript result \(str($0, "result"))"
        }
        await step("jxa", "mac_applescript", ["script": "JSON.stringify({sum: 2 + 3})", "language": "javascript"]) {
            str($0, "result").contains("5") ? nil : "JXA result \(str($0, "result"))"
        }
        await step("apps", "mac_apps", .object([:])) {
            ($0.data?["displays"]?.array?.count ?? 0) > 0 && ($0.data?["apps"]?.array?.count ?? 0) > 0 ? nil : "no displays or apps"
        }
        await step("clipboard-write", "mac_clipboard", ["text": "lizard-selftest-clip"])
        await step("clipboard-read", "mac_clipboard", .object([:])) {
            str($0, "text") == "lizard-selftest-clip" ? nil : "clipboard read \(str($0, "text"))"
        }
        await step("screenshot", "mac_screenshot", .object([:])) {
            $0.ok && str($0, "dataUrl").hasPrefix("data:image/") ? nil : ($0.error ?? "no image")
        }
        let content = Data("hello from the cloud\n".utf8).base64EncodedString()
        await step("file-write", "mac_file_write", ["path": "~/Downloads/", "name": "lizard-selftest.txt", "offset": 0,
                                                    "size": 21, "data": .string(content), "done": true]) {
            str($0, "saved").hasSuffix("lizard-selftest.txt") ? nil : "saved \(str($0, "saved"))"
        }
        await step("file-read", "mac_file_read", ["path": "~/Downloads/lizard-selftest.txt", "offset": 0, "length": 1024]) {
            str($0, "data") == content ? nil : "read back \(str($0, "data"))"
        }
        await step("open-textedit", "mac_open", ["target": "TextEdit"])
        try? await Task.sleep(nanoseconds: 2_000_000_000)
        // Typing goes to the app in front; this app's own window may have taken it at launch.
        await step("activate-textedit", "mac_applescript", ["script": "tell application \"TextEdit\" to activate"])
        try? await Task.sleep(nanoseconds: 1_000_000_000)
        await step("key-new-doc", "mac_key", ["key": "cmd+n"])
        try? await Task.sleep(nanoseconds: 1_000_000_000)
        await step("type", "mac_type", ["text": "Typed by Lizard Bot"])
        // cmd+n opened a second document; the text is in one of them.
        await step("typed-check", "mac_applescript", ["script": "tell application \"TextEdit\" to get text of every document"]) {
            str($0, "result").contains("Typed by Lizard Bot") ? nil : "TextEdit has \(str($0, "result"))"
        }
        await step("screenshot-app", "mac_screenshot", ["app": "TextEdit"]) {
            str($0, "dataUrl").hasPrefix("data:image/") ? nil : ($0.error ?? "no image")
        }
        await step("click", "mac_click", ["x": 200, "y": 200, "display": 1])
        await step("scroll", "mac_scroll", ["dy": 3])
        await step("quit-textedit", "mac_shell", ["command": "osascript -e 'tell application \"TextEdit\" to quit saving no'"])

        // ---- Chrome
        await step("open-chrome", "mac_open", ["target": "https://example.com", "app": "Google Chrome"])
        try? await Task.sleep(nanoseconds: 5_000_000_000)
        let tabs = await step("tabs", "tabs", .object([:]), chrome: true) {
            ($0.data?["tabs"]?.array ?? []).contains { ($0["url"]?.string ?? "").contains("example.com") } ? nil : "no example.com tab"
        }
        let exampleTab = tabs.data?["tabs"]?.array?.first { ($0["url"]?.string ?? "").contains("example.com") }?["tabId"]
        let pin: JSONValue = exampleTab.map { ["tabId": $0] } ?? .object([:])
        await step("info", "info", pin, chrome: true) { str($0, "title").contains("Example") ? nil : "title \(str($0, "title"))" }
        await step("dom", "dom", .object([:]), chrome: true) { str($0, "content").lowercased().contains("domain") ? nil : "no text" }
        await step("eval", "eval", ["expression": "document.title"], chrome: true) {
            str($0, "result").contains("Example") ? nil : "eval \($0.data?.jsonText() ?? "-")"
        }
        await step("eval-promise", "eval", ["expression": "new Promise(r => setTimeout(() => r({n: 7}), 300))"], chrome: true) {
            $0.data?["result"]?["n"]?.int == 7 ? nil : "promise \($0.data?.jsonText() ?? "-")"
        }
        await step("snapshot", "snapshot", .object([:]), chrome: true) {
            str($0, "elements").contains("link") ? nil : "no link in snapshot"
        }
        await step("tab-screenshot", "screenshot", .object([:]), chrome: true) {
            str($0, "dataUrl").hasPrefix("data:image/png") ? nil : ($0.error ?? "no image")
        }
        let opened = await step("tab-open", "tab_open", ["url": "https://example.org/", "active": false], chrome: true) {
            $0.data?["tabId"]?.int != nil ? nil : "no tabId"
        }
        if let form {
            await step("navigate-form", "navigate", ["url": .string(form)], chrome: true) {
                str($0, "url").contains("form") ? nil : "url \(str($0, "url"))"
            }
            let snap = await step("form-snapshot", "snapshot", .object([:]), chrome: true)
            let lines = str(snap, "elements").split(separator: "\n")
            let ref = lines.first { $0.contains("textbox") }.flatMap { $0.split(separator: " ").first }.map(String.init) ?? "@e1"
            await step("type-ref", "type", ["text": "Lizard", "ref": .string(ref)], chrome: true)
            await step("fill-check", "fill", ["selector": "#agree", "value": "true"], chrome: true)
            await step("fill-select", "fill", ["selector": "#size", "value": "big"], chrome: true)
            await step("click-save", "click", ["selector": "#save"], chrome: true)
            await step("form-result", "eval", ["expression": "document.querySelector('#result').textContent"], chrome: true) {
                str($0, "result") == "saved:Lizard:true:big" ? nil : "form result \(str($0, "result"))"
            }
            await step("key-enter", "key", ["key": "Enter", "ref": .string(ref)], chrome: true)
            await step("reload", "reload", .object([:]), chrome: true)
            await step("form-screenshot", "screenshot", .object([:]), chrome: true)
        }
        if let id = opened.data?["tabId"] {
            await step("tab-close", "tab_close", ["tabId": id], chrome: true)
        }
        await step("unknown-op", "console", .object([:]), chrome: true) { $0.ok ? "console should fail without the extension" : nil }

        let passed = results.filter { $0["pass"]?.bool == true }.count
        let summary: JSONValue = ["passed": .number(Double(passed)), "total": .number(Double(results.count)), "steps": .array(results)]
        try? summary.jsonText(pretty: true).write(to: out.appendingPathComponent("results.json"), atomically: true, encoding: .utf8)
        NSLog("selftest done: %d of %d passed", passed, results.count)
        exit(0)
    }
}
