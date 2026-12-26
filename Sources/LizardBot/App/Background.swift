import AppKit
import ServiceManagement

/// Lizard Crew keeps running without its window: Claude's Mac and Chrome tools reach this Mac as
/// long as the app runs, and the app is what holds the connection (the panel's page).
///
///   - At login, and after a crash, launchd starts it with --background: the Dock and menu bar
///     icons, no window. The agent is Contents/Library/LaunchAgents/build.lizard.bot.agent.plist
///     (scripts/bundle.sh), registered with SMAppService; macOS lists it under System Settings →
///     General → Login Items & Extensions, where the user can turn it off.
///   - Closing the window, or ⌘Q, leaves the app running, in the Dock and the menu bar: a click
///     on either opens the window again. Quit in the Dock's menu, or "Quit Lizard Crew completely"
///     in the menu bar, ends it (until the next login).
///   - The page runs while the window is closed: WebKit does not suspend it (WebPanel) and App Nap
///     leaves the app alone.
@MainActor
enum Background {
    nonisolated static let plistName = "build.lizard.bot.agent.plist"
    /// Another copy asks the running one to show its window.
    static let showNotification = Notification.Name("build.lizard.bot.show")
    /// The running copy's answer: it got `showNotification` and showed its window.
    static let shownNotification = Notification.Name("build.lizard.bot.shown")

    static var launchedInBackground: Bool { CommandLine.arguments.contains("--background") }
    static var agent: SMAppService { SMAppService.agent(plistName: plistName) }

    /// Set by "Quit Lizard Crew completely", a logout or a shutdown: the app may end.
    static var quitting = false

    /// SMAppService waits on the system's background-items service, which may take its time or
    /// never answer: on a macOS 26 Mac, with a copy still in quarantine on the Desktop, register()
    /// did not return and the launch hung there (a bouncing Dock icon, no window, 0% CPU). Every
    /// call goes through this queue, never the main thread.
    nonisolated static let serviceQueue = DispatchQueue(label: "build.lizard.bot.service", qos: .utility)
    nonisolated static func makeAgent() -> SMAppService { SMAppService.agent(plistName: plistName) }

    /// Starts at login and comes back after a crash, or not. Calls back on the main thread with
    /// an error to show (nil when it went through) and the status as it is now.
    static func setEnabled(_ on: Bool, done: @escaping @MainActor (String?, String) -> Void) {
        serviceQueue.async {
            let agent = makeAgent()
            var problem: String?
            do {
                switch (on, agent.status) {
                case (true, .notRegistered), (true, .notFound): try agent.register()
                case (false, .enabled), (false, .requiresApproval): try agent.unregister()
                default: break
                }
            } catch {
                problem = error.localizedDescription
            }
            let text = describe(agent.status)
            DispatchQueue.main.async { MainActor.assumeIsolated { done(problem, text) } }
        }
    }

    /// The first start of a version with the service: on, unless the user turned it off. A user
    /// who switched it off in System Settings leaves it "requires approval", which stays as it is.
    /// Not in the app's tests (LIZARD_BOT_PANEL_TEST): the runner's launchd would start a copy.
    /// It runs on its own queue: the launch goes on whatever the system does with it.
    static func enableIfWanted(_ settings: AppSettings) {
        guard settings.keepRunning, ProcessInfo.processInfo.environment["LIZARD_BOT_PANEL_TEST"] == nil else { return }
        serviceQueue.async {
            let agent = makeAgent()
            let status = agent.status
            LaunchLog.step("service: \(describe(status))")
            guard status == .notRegistered else { return }
            do {
                try agent.register()
                LaunchLog.step("service: registered")
            } catch {
                LaunchLog.step("service: \(error.localizedDescription)")
                NSLog("[Lizard Crew] Background service: %@", error.localizedDescription)
            }
        }
    }

    /// The service's status for Settings, on the main thread.
    static func statusText(_ done: @escaping @MainActor (String) -> Void) {
        serviceQueue.async {
            let text = describe(makeAgent().status)
            DispatchQueue.main.async { MainActor.assumeIsolated { done(text) } }
        }
    }

    nonisolated static func describe(_ status: SMAppService.Status) -> String {
        switch status {
        case .enabled: return "On: starts at login and after a crash"
        case .requiresApproval: return "Off in System Settings → General → Login Items & Extensions"
        case .notRegistered: return "Off"
        case .notFound: return "Not in this copy of the app"
        @unknown default: return "Unknown"
        }
    }

    /// Lizard Crew already runs (launchd started it while the user opened the app, or the other
    /// way round): this copy asks that one to show its window and ends. A copy that launchd
    /// started in the background just ends.
    ///
    /// The running copy answers (`shownNotification`). One that does not answer within a few
    /// seconds is stuck, and the user would see a bouncing Dock icon and no window, however often
    /// they opened the app: it is ended, and this copy carries on in its place. (A copy from
    /// before the answer existed is ended too, once.)
    static func leaveIfAlreadyRunning() {
        let mine = ProcessInfo.processInfo.processIdentifier
        guard let id = Bundle.main.bundleIdentifier else { return }
        let others = NSRunningApplication.runningApplications(withBundleIdentifier: id).filter { $0.processIdentifier != mine }
        guard !others.isEmpty else { return }
        // Exit 0: launchd's KeepAlive (SuccessfulExit false) does not start it again.
        if launchedInBackground { exit(0) }
        // "Lizard Bot.app", this app under its name until 2026-12-27: asked to show its window, it
        // would open the old app each time. It ends, and this copy goes on.
        if others.allSatisfy({ $0.bundleURL?.lastPathComponent == "Lizard Bot.app" }) {
            LaunchLog.step("Lizard Bot.app ran: it ends, this one goes on")
            for app in others { app.forceTerminate() }
            return
        }
        let answered = Flag()
        let center = DistributedNotificationCenter.default()
        let token = center.addObserver(forName: shownNotification, object: nil, queue: nil) { _ in answered.set() }
        center.postNotificationName(showNotification, object: nil, userInfo: nil, deliverImmediately: true)
        let deadline = Date().addingTimeInterval(3)
        while !answered.isSet, Date() < deadline {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.1))
        }
        center.removeObserver(token)
        if answered.isSet {
            LaunchLog.step("another copy showed its window: this one ends")
            exit(0)
        }
        LaunchLog.step("the running copy did not answer: it ends, this one goes on")
        NSLog("[Lizard Crew] The running copy did not answer: it ends, and this one takes its place")
        for app in others { app.forceTerminate() }
        // launchd starts its background copy again in a while; that one sees this copy and ends.
    }

    /// The running copy's answer to `showNotification`: its window is up.
    static func answerShow() {
        DistributedNotificationCenter.default().postNotificationName(shownNotification, object: nil, userInfo: nil, deliverImmediately: true)
    }

    /// `--service-check <file>` (CI): registers the agent, notes what macOS says, unregisters it,
    /// writes the result as JSON and quits.
    static func serviceCheckRequested() -> URL? {
        let args = CommandLine.arguments
        guard let i = args.firstIndex(of: "--service-check"), i + 1 < args.count else { return nil }
        return URL(fileURLWithPath: args[i + 1])
    }

    static func runServiceCheck(_ out: URL) async {
        func name(_ s: SMAppService.Status) -> String {
            switch s {
            case .enabled: return "enabled"
            case .requiresApproval: return "requiresApproval"
            case .notRegistered: return "notRegistered"
            case .notFound: return "notFound"
            @unknown default: return "unknown"
            }
        }
        var r: [String: Any] = ["before": name(agent.status)]
        do { try agent.register(); r["register"] = "ok" } catch { r["register"] = error.localizedDescription }
        r["after"] = name(agent.status)
        try? await Task.sleep(nanoseconds: 4_000_000_000)
        // launchd started a copy with --background; it saw this one and left with exit 0.
        r["copies"] = NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "").count
        do { try await agent.unregister(); r["unregister"] = "ok" } catch { r["unregister"] = error.localizedDescription }
        r["end"] = name(agent.status)
        if let data = try? JSONSerialization.data(withJSONObject: r, options: [.prettyPrinted, .sortedKeys]) { try? data.write(to: out) }
        exit(0)
    }

    private static var activity: NSObjectProtocol?
    /// No App Nap: the connection's pings and Claude's Mac tools must not wait. The Mac still sleeps.
    static func stayResponsive() {
        guard activity == nil else { return }
        activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiatedAllowingIdleSystemSleep],
                                                         reason: "Lizard Crew keeps the connection for Claude's Mac tools")
    }

    /// The Dock icon and the app menu, with the window open or not: a closed window must not
    /// look like a quit app.
    static func showInDock() {
        if NSApp.activationPolicy() != .regular { NSApp.setActivationPolicy(.regular) }
    }

    /// ⌘Q and the app menu's Quit close the window and keep Mac access. A quit sent as an Apple
    /// event ends the app: the Dock's Quit, Activity Monitor, a logout, restart or shutdown.
    static func systemIsQuitting() -> Bool {
        guard let event = NSAppleEventManager.shared().currentAppleEvent else { return false }
        return event.eventClass == AEEventClass(kCoreEventClass) && event.eventID == AEEventID(kAEQuitApplication)
    }
}

/// Whether the running copy answered (Background.leaveIfAlreadyRunning).
private final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var on = false
    func set() { lock.lock(); on = true; lock.unlock() }
    var isSet: Bool { lock.lock(); defer { lock.unlock() }; return on }
}

/// The launch's steps with times, in ~/Library/Logs/Lizard Bot/launch.log: where a launch that
/// never showed its window stopped.
enum LaunchLog {
    private static let lock = NSLock()
    private static let url: URL = {
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Lizard Bot", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent("launch.log")
        if let size = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? Int, size > 256_000 {
            try? FileManager.default.removeItem(at: url)
        }
        return url
    }()

    static func step(_ what: String) {
        lock.lock()
        defer { lock.unlock() }
        let line = Data("\(ISO8601DateFormatter().string(from: Date())) [\(ProcessInfo.processInfo.processIdentifier)] \(what)\n".utf8)
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile()
            handle.write(line)
            try? handle.close()
        } else {
            try? line.write(to: url)
        }
    }
}
