import AppKit
import Foundation
import StudioCore

/// What Claude may do on this Mac and in its Chrome, and the asks for it.
///
/// Claude's own permission card in the panel asks first (Mac tools are its MCP tools); a Mac
/// action the user allowed there runs without a second ask (preApprove, from worker.js). In the
/// modes where Claude does not ask (Auto, bypass), this asks before actions, as Settings → Mac says.
/// Risky actions (MacController.isRisky) always get an ask; the menu bar's pause stops all of
/// it; every action goes to the activity log (ActionLog).
@MainActor
final class DeviceGate {
    let settings: AppSettings
    let access = MacAccess()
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
        let what = op.hasPrefix("mac_") ? MacController.describe(op: op, args: args) : Self.describeBrowser(op, args)
        if access.paused {
            ActionLog.write(op, what, decision: "blocked: paused", session: session)
            finish(.failure("The user paused Lizard Bot's access to this Mac and its browser (menu bar → Lizard Bot). Do not retry; say what you need it for and ask them to resume it."))
            return
        }
        if op.hasPrefix("mac_") { macOp(op, args, session, what, finish); return }
        guard settings.browserControl else {
            ActionLog.write(op, what, decision: "blocked: browser off", session: session)
            finish(.failure("The user turned off browser control in Lizard Bot (Settings → Browser). Ask them to turn it on, or work without the browser."))
            return
        }
        let chrome = self.chrome
        Task.detached {
            let r = await chrome.handle(op: op, args: args, session: session)
            ActionLog.write(op, what, decision: "browser", ok: r.ok, session: session)
            finish(r)
        }
    }

    /// One line for the log: the op and its target. Typed text is counted, never written.
    static func describeBrowser(_ op: String, _ args: JSONValue) -> String {
        let target = ["url", "selector", "ref", "key", "tabId"].lazy.compactMap { k in args[k].flatMap { $0.string ?? $0.int.map(String.init) } }.first ?? ""
        let short = target.count > 120 ? String(target.prefix(120)) + "…" : target
        if op == "type" || op == "fill" {
            let n = (args["text"]?.string ?? args["value"]?.string ?? "").count
            return "\(op) \(n) characters into \(short)"
        }
        return "\(op) \(short)"
    }

    private func macOp(_ op: String, _ args: JSONValue, _ session: String, _ what: String, _ finish: @escaping (OpReply) -> Void) {
        let mac = self.mac
        let run = { (decision: String) in
            Task.detached {
                let r = await mac.handle(op: op, args: args)
                ActionLog.write(op, what, decision: decision, ok: r.ok, session: session)
                finish(r)
            }
        }
        let policy = settings.macControl
        if policy == .off {
            ActionLog.write(op, what, decision: "blocked: Mac off", session: session)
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
            _ = run("allowed in the chat")
            return
        }
        let risky = MacController.isRisky(op: op, args: args)
        if !risky {
            if policy == .allow { _ = run("allowed: Allow everything"); return }
            if trustedChats.contains(session) { _ = run("allowed: chat trusted"); return }
            if approvedFiles[key] != nil { _ = run("allowed: same file"); return }
            if policy == .askActions && MacController.isReadOnly(op: op, args: args) { _ = run("allowed: looking only"); return }
        }
        ask(what, risky: risky) { [weak self] answer in
            switch answer {
            case .allow:
                if op == "mac_file_read" || op == "mac_file_write" { self?.approvedFiles[key] = Date().addingTimeInterval(600) }
                _ = run("asked: allowed")
            case .allowChat:
                self?.trustedChats.insert(session)
                _ = run("asked: allowed for the chat")
            case .deny:
                ActionLog.write(op, what, decision: "asked: refused", session: session)
                finish(.failure("The user refused this action on their Mac. Do not retry it; ask what to do instead."))
            case .timeout:
                ActionLog.write(op, what, decision: "asked: no answer", session: session)
                finish(.failure("The user did not answer in time. Ask them before trying again."))
            }
        }
    }

    enum Answer { case allow, allowChat, deny, timeout }

    private func ask(_ summary: String, risky: Bool, _ done: @escaping (Answer) -> Void) {
        let alert = NSAlert()
        alert.messageText = risky ? "Lizard Bot wants to do something that can't be undone easily" : "Lizard Bot wants to act on your Mac"
        alert.informativeText = summary
        alert.alertStyle = risky ? .critical : .warning
        alert.addButton(withTitle: "Allow")
        // A risky action is allowed once: "for this chat" would let the next one through.
        if !risky { alert.addButton(withTitle: "Allow for this chat") }
        alert.addButton(withTitle: "Don't allow")
        var answered = false
        let answer: (Answer) -> Void = { a in if !answered { answered = true; done(a) } }
        let pick: (NSApplication.ModalResponse) -> Answer = { r in
            switch r {
            case .alertFirstButtonReturn: return .allow
            case .alertSecondButtonReturn: return risky ? .deny : .allowChat
            default: return .deny
            }
        }
        NSApp.requestUserAttention(.criticalRequest)
        Notifier.post(title: alert.messageText, body: summary, id: "ask-\(UUID().uuidString)")
        // With the window closed (the app in the menu bar) the ask opens it: a sheet waits without
        // stopping the app, where a modal alert would hold the connection for as long as it is up.
        if window() == nil { MainWindow.show() }
        guard let window = window() ?? MainWindow.window else {
            answer(pick(alert.runModal()))
            return
        }
        alert.beginSheetModal(for: window) { response in answer(pick(response)) }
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
