import AppKit
import Foundation
import StudioCore

/// What Claude may do on this Mac and in its Chrome, and the asks for it.
///
/// Claude's own permission card in the panel asks first (Mac tools are its MCP tools); a Mac
/// action the user allowed there runs without a second ask (preApprove, from worker.js). In the
/// modes where Claude does not ask (Auto, bypass), this asks before actions, as Settings → Mac says.
@MainActor
final class DeviceGate {
    let settings: AppSettings
    let mac = MacController()
    let chrome: ChromeController
    /// Mac actions the user already approved in Claude's own ask: op + args, for a minute.
    private var preApproved: [(key: String, until: Date)] = []
    /// Chats where the user allowed every Mac action.
    private var trustedChats: Set<String> = []
    /// File copies already approved: later chunks of the same path go through.
    private var approvedFiles: [String: Date] = [:]
    /// The window asks are shown on.
    var window: () -> NSWindow? = { NSApp.keyWindow ?? NSApp.windows.first { $0.isVisible } }

    init(settings: AppSettings) {
        self.settings = settings
        // UserDefaults reads are safe from any thread; Chrome ops run off the main one.
        chrome = ChromeController(appName: { UserDefaults.standard.string(forKey: "browserApp") ?? "Google Chrome" })
    }

    /// The user said yes to a Mac tool in Claude's own ask (mcp__mac__<name>): its call runs
    /// without a second ask; "don't ask again" trusts the chat.
    func preApprove(tool: String, input: JSONValue, always: Bool, session: String) {
        guard tool.hasPrefix("mcp__mac__") else { return }
        let name = String(tool.dropFirst("mcp__mac__".count))
        let ops = name == "file_get" ? ["mac_file_read"] : name == "file_put" ? ["mac_file_write"] : ["mac_" + name]
        for op in ops { preApproved.append((Self.key(op, input), Date().addingTimeInterval(60))) }
        if always { trustedChats.insert(session) }
    }

    /// A `browser` frame from the host: mac_* on this Mac, anything else in Chrome.
    func run(op: String, args: JSONValue, session: String, finish: @escaping (OpReply) -> Void) {
        if op.hasPrefix("mac_") { macOp(op, args, session, finish); return }
        guard settings.browserControl else {
            finish(.failure("The user turned off browser control in Lizard Bot (Settings → Browser). Ask them to turn it on, or work without the browser."))
            return
        }
        let chrome = self.chrome
        Task.detached { finish(await chrome.handle(op: op, args: args, session: session)) }
    }

    private func macOp(_ op: String, _ args: JSONValue, _ session: String, _ finish: @escaping (OpReply) -> Void) {
        let mac = self.mac
        let run = { Task.detached { finish(await mac.handle(op: op, args: args)) } }
        let policy = settings.macControl
        if policy == .off {
            finish(.failure("The user turned off Mac control in Lizard Bot (Settings → Mac). Continue without it and say what you could not do."))
            return
        }
        let now = Date()
        preApproved.removeAll { $0.until < now }
        approvedFiles = approvedFiles.filter { $0.value > now }
        let key = Self.key(op, args)
        if let i = preApproved.firstIndex(where: { $0.key == key }) {
            preApproved.remove(at: i)
            if op == "mac_file_read" || op == "mac_file_write" { approvedFiles[key] = now.addingTimeInterval(600) }
            _ = run()
            return
        }
        if policy == .allow || trustedChats.contains(session) || approvedFiles[key] != nil
            || (policy == .askActions && MacController.isReadOnly(op: op, args: args)) {
            _ = run()
            return
        }
        ask(MacController.describe(op: op, args: args)) { [weak self] answer in
            switch answer {
            case .allow:
                if op == "mac_file_read" || op == "mac_file_write" { self?.approvedFiles[key] = Date().addingTimeInterval(600) }
                _ = run()
            case .allowChat:
                self?.trustedChats.insert(session)
                _ = run()
            case .deny:
                finish(.failure("The user refused this action on their Mac. Do not retry it; ask what to do instead."))
            case .timeout:
                finish(.failure("The user did not answer in time. Ask them before trying again."))
            }
        }
    }

    enum Answer { case allow, allowChat, deny, timeout }

    private func ask(_ summary: String, _ done: @escaping (Answer) -> Void) {
        let alert = NSAlert()
        alert.messageText = "Lizard Bot wants to act on your Mac"
        alert.informativeText = summary
        alert.addButton(withTitle: "Allow")
        alert.addButton(withTitle: "Allow for this chat")
        alert.addButton(withTitle: "Don't allow")
        var answered = false
        let answer: (Answer) -> Void = { a in if !answered { answered = true; done(a) } }
        NSApp.requestUserAttention(.criticalRequest)
        Notifier.post(title: "Lizard Bot wants to act on your Mac", body: summary, id: "ask-\(UUID().uuidString)")
        guard let window = window() else {
            switch alert.runModal() {
            case .alertFirstButtonReturn: answer(.allow)
            case .alertSecondButtonReturn: answer(.allowChat)
            default: answer(.deny)
            }
            return
        }
        alert.beginSheetModal(for: window) { response in
            switch response {
            case .alertFirstButtonReturn: answer(.allow)
            case .alertSecondButtonReturn: answer(.allowChat)
            default: answer(.deny)
            }
        }
        // The host gives up after a few minutes; answer before it does.
        DispatchQueue.main.asyncAfter(deadline: .now() + 170) {
            guard !answered else { return }
            window.endSheet(alert.window, returnCode: .abort)
            answer(.timeout)
        }
    }

    /// What identifies one Mac action: the op and its arguments (file copies: the path).
    static func key(_ op: String, _ args: JSONValue) -> String {
        if op == "mac_file_read" || op == "mac_file_write" { return op + "|" + (args["path"]?.string ?? "") }
        return op + "|" + args.jsonText()
    }
}
