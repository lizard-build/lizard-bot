import AppKit
import Foundation
import StudioCore

/// The menu bar's switch for Claude's Mac and Chrome tools: paused (for an hour, or until the
/// user resumes), or on (for good, or for two hours and then paused). Kept across launches.
@MainActor
final class MacAccess: ObservableObject {
    private let d = UserDefaults.standard
    /// Paused until then; distantFuture = until the user resumes.
    @Published private(set) var pausedUntil: Date?
    /// On until then, paused after.
    @Published private(set) var onUntil: Date?
    private var tick: Timer?

    init() {
        pausedUntil = (d.object(forKey: "macPausedUntil") as? Double).map(Date.init(timeIntervalSince1970:))
        onUntil = (d.object(forKey: "macOnUntil") as? Double).map(Date.init(timeIntervalSince1970:))
        // The menu says "paused until 18:30": once a minute it reads the clock again.
        tick = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.objectWillChange.send() }
        }
    }

    var paused: Bool {
        let now = Date()
        if let p = pausedUntil, p > now { return true }
        if let o = onUntil, o <= now { return true }
        return false
    }

    func pause(for seconds: TimeInterval?) {
        set(paused: seconds.map { Date().addingTimeInterval($0) } ?? .distantFuture, on: nil)
        ActionLog.write("access", seconds.map { "Paused for \(Int($0 / 60)) min" } ?? "Paused until resumed", decision: "user")
    }

    func resume(for seconds: TimeInterval?) {
        set(paused: nil, on: seconds.map { Date().addingTimeInterval($0) })
        ActionLog.write("access", seconds.map { "Resumed for \(Int($0 / 60)) min" } ?? "Resumed", decision: "user")
    }

    private func set(paused: Date?, on: Date?) {
        pausedUntil = paused
        onUntil = on
        if let paused { d.set(paused.timeIntervalSince1970, forKey: "macPausedUntil") } else { d.removeObject(forKey: "macPausedUntil") }
        if let on { d.set(on.timeIntervalSince1970, forKey: "macOnUntil") } else { d.removeObject(forKey: "macOnUntil") }
    }

    var statusText: String {
        let time = { (date: Date) in DateFormatter.localizedString(from: date, dateStyle: .none, timeStyle: .short) }
        let now = Date()
        if let p = pausedUntil, p > now { return p == .distantFuture ? "Mac access: paused" : "Mac access: paused until \(time(p))" }
        if let o = onUntil { return o > now ? "Mac access: on until \(time(o))" : "Mac access: paused since \(time(o))" }
        return "Mac access: on"
    }
}

/// What Claude did on this Mac and in Chrome, one line each, in
/// ~/Library/Logs/Lizard Bot/actions.log (Console opens it from the menu bar). Never the
/// contents of files, the clipboard or typed text beyond what the ask shows.
enum ActionLog {
    static let url: URL = {
        let logs = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask).first!
            .appendingPathComponent("Logs/Lizard Bot", isDirectory: true)
        return logs.appendingPathComponent("actions.log")
    }()
    private static let queue = DispatchQueue(label: "build.lizard.bot.actionlog")
    private static let stamp: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        f.timeZone = .current
        return f
    }()

    /// op: mac_shell, navigate…; what: the ask's text; decision: how it was let through (or not);
    /// ok: the result, nil when it did not run.
    static func write(_ op: String, _ what: String, decision: String, ok: Bool? = nil, session: String = "") {
        let line = [stamp.string(from: Date()), op, decision, ok.map { $0 ? "ok" : "failed" } ?? "-",
                    session.isEmpty ? "-" : "chat " + String(session.prefix(8)),
                    what.replacingOccurrences(of: "\n", with: " ⏎ ")].joined(separator: "  ") + "\n"
        queue.async {
            let fm = FileManager.default
            try? fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            // 5 MB, then one older file.
            if let size = (try? fm.attributesOfItem(atPath: url.path))?[.size] as? Int, size > 5_000_000 {
                let old = url.deletingLastPathComponent().appendingPathComponent("actions.1.log")
                try? fm.removeItem(at: old)
                try? fm.moveItem(at: url, to: old)
            }
            if let h = try? FileHandle(forWritingTo: url) {
                h.seekToEndOfFile()
                h.write(Data(line.utf8))
                try? h.close()
            } else {
                try? Data(line.utf8).write(to: url)
            }
        }
    }

    @MainActor
    static func show() {
        if !FileManager.default.fileExists(atPath: url.path) { write("log", "Activity log started", decision: "-") }
        // Console shows a log file as it grows; the file is plain text for anything else.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            let console = URL(fileURLWithPath: "/System/Applications/Utilities/Console.app")
            NSWorkspace.shared.open([url], withApplicationAt: console, configuration: NSWorkspace.OpenConfiguration())
        }
    }
}
