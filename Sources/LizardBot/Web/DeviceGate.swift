import AppKit
import Foundation
import StudioCore

/// What Claude may do on this Mac and in its Chrome, and the asks for it.
///
/// Agents work without asks in the chat (host/src/warm.rs answers them), so this is the one place
/// that asks before an action on this Mac, as Settings → Mac says.
/// What can't be undone (MacRisk) gets an ask even in a chat the user trusts, unless they chose
/// "Never ask"; the menu bar's pause stops all of it; every action goes to the activity log (ActionLog).
@MainActor
final class DeviceGate {
    let settings: AppSettings
    let access = MacAccess()
    let mac = MacController()
    let chrome: ChromeController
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

    /// A `browser` frame from the host: mac_* on this Mac, anything else in Chrome.
    func run(op: String, args: JSONValue, session: String, finish: @escaping (OpReply) -> Void) {
        let what = op.hasPrefix("mac_") ? MacController.describe(op: op, args: args) : Self.describeBrowser(op, args)
        if access.paused {
            ActionLog.write(op, what, decision: "blocked: paused", session: session)
            finish(.failure("The user paused Lizard Crew's access to this Mac and its browser (menu bar → Lizard Crew). Do not retry; say what you need it for and ask them to resume it."))
            return
        }
        if op.hasPrefix("mac_") { macOp(op, args, session, what, finish); return }
        guard settings.browserControl else {
            ActionLog.write(op, what, decision: "blocked: browser off", session: session)
            finish(.failure("The user turned off browser control in Lizard Crew (Settings → Browser). Ask them to turn it on, or work without the browser."))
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
            finish(.failure("The user turned off Mac control in Lizard Crew (Settings → Mac). Continue without it and say what you could not do."))
            return
        }
        let now = Date()
        approvedFiles = approvedFiles.filter { $0.value > now }
        let key = Self.key(op, args)
        if policy == .never { _ = run("allowed: Never ask"); return }
        let risk = MacController.risk(op: op, args: args)
        if risk == nil {
            if policy == .allow { _ = run("allowed: can be undone"); return }
            if trustedChats.contains(session) { _ = run("allowed: chat trusted"); return }
            if approvedFiles[key] != nil { _ = run("allowed: same file"); return }
            if policy == .askActions && MacController.isReadOnly(op: op, args: args) { _ = run("allowed: looking only"); return }
        }
        let why = risk.map { " (\($0))" } ?? ""
        ask(what, risk: risk) { [weak self] answer in
            switch answer {
            case .allow:
                if op == "mac_file_read" || op == "mac_file_write" { self?.approvedFiles[key] = Date().addingTimeInterval(600) }
                _ = run("asked: allowed" + why)
            case .allowChat:
                self?.trustedChats.insert(session)
                _ = run("asked: allowed for the chat")
            case .deny:
                ActionLog.write(op, what, decision: "asked: refused" + why, session: session)
                finish(.failure("The user refused this action on their Mac. Do not retry it; ask what to do instead."))
            case .timeout:
                ActionLog.write(op, what, decision: "asked: no answer" + why, session: session)
                finish(.failure("The user did not answer in time. Ask them before trying again."))
            }
        }
    }

    enum Answer { case allow, allowChat, deny, timeout }

    private func ask(_ summary: String, risk: String?, _ done: @escaping (Answer) -> Void) {
        let alert = NSAlert()
        let risky = risk != nil
        alert.messageText = risk.map { "This \($0). Allow it?" } ?? "Lizard Crew wants to act on your Mac"
        alert.informativeText = summary + "\n\nHow often it asks: Lizard Crew → Settings… → Mac."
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
