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
    /// way round): this copy asks that one to show its window, unless it was started in the
    /// background, and ends.
    static func leaveIfAlreadyRunning() {
        let mine = ProcessInfo.processInfo.processIdentifier
        guard let id = Bundle.main.bundleIdentifier,
              NSRunningApplication.runningApplications(withBundleIdentifier: id).contains(where: { $0.processIdentifier != mine }) else { return }
        if !launchedInBackground {
            DistributedNotificationCenter.default().postNotificationName(showNotification, object: nil, userInfo: nil, deliverImmediately: true)
        }
        // Exit 0: launchd's KeepAlive (SuccessfulExit false) does not start it again.
        exit(0)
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
