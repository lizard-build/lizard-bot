import AppKit
import ServiceManagement

/// Lizard Bot keeps running without its window: Claude's Mac and Chrome tools reach this Mac as
/// long as the app runs, and the app is what holds the connection (the panel's page).
///
///   - At login, and after a crash, launchd starts it with --background: the menu bar icon, no
///     window, no Dock icon. The agent is Contents/Library/LaunchAgents/build.lizard.bot.agent.plist
///     (scripts/bundle.sh), registered with SMAppService; macOS lists it under System Settings →
///     General → Login Items & Extensions, where the user can turn it off.
///   - Closing the window, or ⌘Q, leaves the app in the menu bar. "Quit Lizard Bot completely"
///     in the menu bar ends it (until the next login).
///   - The page runs while the window is closed: WebKit does not suspend it (WebPanel) and App Nap
///     leaves the app alone.
@MainActor
enum Background {
    static let plistName = "build.lizard.bot.agent.plist"
    /// Another copy asks the running one to show its window.
    static let showNotification = Notification.Name("build.lizard.bot.show")
    /// The running copy's answer: it got `showNotification` and showed its window.
    static let shownNotification = Notification.Name("build.lizard.bot.shown")

    static var launchedInBackground: Bool { CommandLine.arguments.contains("--background") }
    static var agent: SMAppService { SMAppService.agent(plistName: plistName) }

    /// Set by "Quit Lizard Bot completely", a logout or a shutdown: the app may end.
    static var quitting = false

    /// Starts at login and comes back after a crash, or not. Returns an error to show.
    @discardableResult
    static func setEnabled(_ on: Bool) -> String? {
        do {
            switch (on, agent.status) {
            case (true, .notRegistered), (true, .notFound): try agent.register()
            case (false, .enabled), (false, .requiresApproval): try agent.unregister()
            default: break
            }
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    /// The first start of a version with the service: on, unless the user turned it off. A user
    /// who switched it off in System Settings leaves it "requires approval", which stays as it is.
    /// Not in the app's tests (LIZARD_BOT_PANEL_TEST): the runner's launchd would start a copy.
    static func enableIfWanted(_ settings: AppSettings) {
        guard settings.keepRunning, agent.status == .notRegistered,
              ProcessInfo.processInfo.environment["LIZARD_BOT_PANEL_TEST"] == nil else { return }
        if let error = setEnabled(true) { NSLog("[Lizard Bot] Background service: %@", error) }
    }

    static var statusText: String {
        switch agent.status {
        case .enabled: return "On: starts at login and after a crash"
        case .requiresApproval: return "Off in System Settings → General → Login Items & Extensions"
        case .notRegistered: return "Off"
        case .notFound: return "Not in this copy of the app"
        @unknown default: return "Unknown"
        }
    }

    /// Lizard Bot already runs (launchd started it while the user opened the app, or the other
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
        let answered = Flag()
        let center = DistributedNotificationCenter.default()
        let token = center.addObserver(forName: shownNotification, object: nil, queue: nil) { _ in answered.set() }
        center.postNotificationName(showNotification, object: nil, userInfo: nil, deliverImmediately: true)
        let deadline = Date().addingTimeInterval(3)
        while !answered.isSet, Date() < deadline {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.1))
        }
        center.removeObserver(token)
        if answered.isSet { exit(0) }
        NSLog("[Lizard Bot] The running copy did not answer: it ends, and this one takes its place")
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
                                                         reason: "Lizard Bot keeps the connection for Claude's Mac tools")
    }

    /// Dock icon and app menu while the window is open; only the menu bar icon without it.
    static func windowOpen(_ open: Bool) {
        NSApp.setActivationPolicy(open ? .regular : .accessory)
    }

    /// ⌘Q and the app menu's Quit: a quit the system asks for (logout, restart, shutdown) ends
    /// the app; one from the user closes the window and keeps Mac access.
    static func systemIsQuitting() -> Bool {
        guard let event = NSAppleEventManager.shared().currentAppleEvent,
              event.eventClass == AEEventClass(kCoreEventClass), event.eventID == AEEventID(kAEQuitApplication),
              let reason = event.attributeDescriptor(forKeyword: AEKeyword(kAEQuitReason))?.enumCodeValue else { return false }
        let system: [Int] = [Int(kAELogOut), Int(kAEReallyLogOut), Int(kAEShowRestartDialog), Int(kAERestart),
                             Int(kAEShowShutdownDialog), Int(kAEShutDown)]
        return system.contains(Int(reason))
    }
}

/// Whether the running copy answered (Background.leaveIfAlreadyRunning).
private final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var on = false
    func set() { lock.lock(); on = true; lock.unlock() }
    var isSet: Bool { lock.lock(); defer { lock.unlock() }; return on }
}
