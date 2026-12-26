import AppKit
import SwiftUI
import WebKit

@main
struct LizardBotApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var panel = WebPanel.shared

    var body: some Scene {
        Window("Lizard Crew", id: "main") {
            PanelView()
                .frame(minWidth: 420, minHeight: 480)
        }
        .defaultSize(width: 1080, height: 760)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("New chat") { panel.newChat() }.keyboardShortcut("n")
            }
            CommandGroup(after: .toolbar) {
                Button("Reload") { panel.reload() }.keyboardShortcut("r")
            }
            // ⌘Q closes the window and keeps Mac access (Background); the menu bar's
            // "Quit Lizard Crew completely" ends it.
            CommandGroup(replacing: .appTermination) {
                Button(panel.settings.keepRunning ? "Close Lizard Crew (keeps running)" : "Quit Lizard Crew") { NSApp.terminate(nil) }
                    .keyboardShortcut("q")
                if panel.settings.keepRunning {
                    Button("Quit Lizard Crew completely") { MainWindow.quitCompletely() }
                }
            }
        }

        Settings {
            SettingsView(settings: panel.settings)
        }

        MenuBarExtra {
            MenuBarContent(panel: panel, access: panel.device.access)
        } label: {
            MenuBarIcon(panel: panel, access: panel.device.access)
        }
    }
}

/// Lizard Studio's panel (WebPanel) fills the window.
struct PanelView: NSViewRepresentable {
    func makeNSView(context: Context) -> WKWebView { WebPanel.shared.webView }
    func updateNSView(_ view: WKWebView, context: Context) {}
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationWillFinishLaunching(_ notification: Notification) {
        // Lizard's palette is dark only.
        NSApp.appearance = NSAppearance(named: .darkAqua)
        LaunchLog.step("launch \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?") from \(Bundle.main.bundlePath)\(Background.launchedInBackground ? " (background)" : "")")
        if SelfTest.requested() == nil, Background.serviceCheckRequested() == nil {
            MainActor.assumeIsolated { Background.leaveIfAlreadyRunning() }
        }
        LaunchLog.step("will finish launching")
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let test = SelfTest.requested() {
            NSApp.setActivationPolicy(.regular)
            Task { @MainActor in await SelfTest.run(out: test.out, form: test.form) }
            return
        }
        if let out = Background.serviceCheckRequested() {
            Task { @MainActor in await Background.runServiceCheck(out) }
            return
        }
        MainActor.assumeIsolated {
            LaunchLog.step("did finish launching")
            let panel = WebPanel.shared
            HotKey.shared.register { MainWindow.toggle() }
            LaunchLog.step("hot key")
            Background.stayResponsive()
            Background.enableIfWanted(panel.settings)
            Background.showInDock()
            if Background.launchedInBackground {
                // Started at login or after a crash: no window. SwiftUI opens its window on
                // launch; it closes once it is there.
                DispatchQueue.main.async { MainActor.assumeIsolated { MainWindow.window?.close() } }
            }
            let center = NotificationCenter.default
            center.addObserver(forName: NSWindow.willCloseNotification, object: nil, queue: .main) { note in
                let closing = note.object as? NSWindow
                MainActor.assumeIsolated {
                    guard let closing, closing == MainWindow.window else { return }
                    DispatchQueue.main.async { MainActor.assumeIsolated { WebPanel.shared.visibilityChanged() } }
                }
            }
            for name in [NSApplication.didBecomeActiveNotification, NSApplication.didResignActiveNotification, NSWindow.didBecomeKeyNotification] {
                center.addObserver(forName: name, object: nil, queue: .main) { _ in
                    MainActor.assumeIsolated { WebPanel.shared.visibilityChanged() }
                }
            }
            // Another copy that was opened while this one ran (Background.leaveIfAlreadyRunning).
            LaunchLog.step("launched, window \(MainWindow.window?.isVisible == true ? "shown" : "not shown")")
            DistributedNotificationCenter.default().addObserver(forName: Background.showNotification, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { MainWindow.show() }
                // The answer only once the window is up: without one, the new copy ends this one
                // and opens in its place (Background.leaveIfAlreadyRunning).
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
                    MainActor.assumeIsolated { if MainWindow.window?.isVisible == true { Background.answerShow() } }
                }
            }
            // Logout, restart, shutdown: the app ends with the session.
            NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.willPowerOffNotification, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { Background.quitting = true }
            }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    /// ⌘Q from the user closes the window and keeps Mac access, while "keep running" is on.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        MainActor.assumeIsolated {
            if Background.quitting || !WebPanel.shared.settings.keepRunning || Background.systemIsQuitting()
                || SelfTest.requested() != nil || Background.serviceCheckRequested() != nil {
                return .terminateNow
            }
            MainWindow.window?.close()
            return .terminateCancel
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if !hasVisibleWindows { MainActor.assumeIsolated { MainWindow.show() } }
        return true
    }
}

/// ⌥Space: bring the window up, or put it away when it is in front.
@MainActor
enum MainWindow {
    static var window: NSWindow? { NSApp.windows.first { $0.identifier?.rawValue == "main" || $0.title == "Lizard Crew" } }

    /// SwiftUI's openWindow for the main window (MenuBarIcon).
    static var opener: (@MainActor () -> Void)?
    /// The same for the app's own Settings window.
    static var settingsOpener: (@MainActor () -> Void)?

    static func showSettings() {
        NSApp.activate(ignoringOtherApps: true)
        settingsOpener?()
    }

    static func show() {
        Background.showInDock()
        NSApp.activate(ignoringOtherApps: true)
        if let window { window.makeKeyAndOrderFront(nil) }
        else if let opener { opener() }
        else { NSApp.sendAction(Selector(("newWindowForTab:")), to: nil, from: nil) }
        WebPanel.shared.webView.evaluateJavaScript("document.querySelector('textarea')?.focus()", completionHandler: nil)
    }

    static func toggle() {
        if NSApp.isActive, window?.isKeyWindow == true { NSApp.hide(nil) } else { show() }
    }

    /// The menu bar's "Quit Lizard Crew completely": Mac access stops until the next login.
    static func quitCompletely() {
        Background.quitting = true
        NSApp.terminate(nil)
    }
}

/// The menu bar icon: working, waiting, or paused.
struct MenuBarIcon: View {
    @ObservedObject var panel: WebPanel
    @ObservedObject var access: MacAccess
    @Environment(\.openWindow) private var openWindow
    @Environment(\.openSettings) private var openSettings

    var body: some View {
        Image(nsImage: MenuBarImage.make(paused: access.paused, working: panel.running > 0))
            // The menu bar icon is there from launch, window or not: it lends MainWindow the way
            // to open the window again once SwiftUI has closed it.
            .onAppear {
                MainWindow.opener = { openWindow(id: "main") }
                MainWindow.settingsOpener = { openSettings() }
            }
    }
}

/// The menu bar icon's picture: the Lizard mark (Resources/MenuBarIcon.pdf, drawn from
/// Web/studio/icons/lizard.svg), with a dot while Claude works; the pause symbol while Mac access
/// is paused. A template image: macOS colours it for the menu bar.
@MainActor
enum MenuBarImage {
    private static let mark: NSImage? = Bundle.main.url(forResource: "MenuBarIcon", withExtension: "pdf").flatMap(NSImage.init(contentsOf:))
    private static var made: [String: NSImage] = [:]

    static func make(paused: Bool, working: Bool) -> NSImage {
        let key = paused ? "paused" : working ? "working" : "idle"
        if let image = made[key] { return image }
        let image: NSImage
        if let mark, !paused {
            image = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { rect in
                mark.draw(in: rect)
                if working {
                    NSColor.black.setFill()
                    NSBezierPath(ovalIn: NSRect(x: rect.maxX - 6, y: rect.minY, width: 6, height: 6)).fill()
                }
                return true
            }
        } else {
            let name = paused ? "pause.circle" : working ? "bolt.horizontal.circle.fill" : "bolt.horizontal.circle"
            image = NSImage(systemSymbolName: name, accessibilityDescription: nil) ?? NSImage()
        }
        image.isTemplate = true
        image.accessibilityDescription = "Lizard Crew"
        made[key] = image
        return image
    }
}

struct MenuBarContent: View {
    @ObservedObject var panel: WebPanel
    @ObservedObject var access: MacAccess

    var body: some View {
        Text(statusText)
        Text(access.statusText)
        Divider()
        if access.paused {
            Button("Resume Mac access") { access.resume(for: nil) }
            Button("Resume for 2 hours, then pause") { access.resume(for: 2 * 3600) }
        } else {
            Button("Pause Mac access for 1 hour") { access.pause(for: 3600) }
            Button("Pause Mac access until I resume") { access.pause(for: nil) }
        }
        Divider()
        Button("New chat") {
            MainWindow.show()
            panel.newChat()
        }
        Button("Open Lizard Crew  ⌥Space") { MainWindow.show() }
        Button("Activity log") { ActionLog.show() }
        Divider()
        SettingsLink { Text("Settings…") }
        Divider()
        Button(panel.settings.keepRunning ? "Quit Lizard Crew completely" : "Quit Lizard Crew") { MainWindow.quitCompletely() }
    }

    private var statusText: String {
        switch panel.cloudPhase {
        case "connected": return panel.running > 0 ? "Cloud: \(panel.running) working" : "Cloud: connected"
        case "paused", "idle": return "Cloud: asleep"
        case "setup", "waking", "connecting", "reconnecting": return "Cloud: starting"
        case "signedOut": return "Not signed in"
        case "error": return "Cloud: can't connect"
        default: return "Lizard Crew"
        }
    }
}

/// What Claude may do on this Mac and in Chrome. Chats, Lizard and the cloud are set in the
/// panel itself (its Settings).
struct SettingsView: View {
    @ObservedObject var settings: AppSettings
    @State private var serviceStatus = ""
    @State private var serviceError: String?

    var body: some View {
        Form {
            Section("Mac") {
                Picker("Agents on this Mac", selection: $settings.macControl) {
                    ForEach(MacControl.allCases) { Text($0.label).tag($0) }
                }
                Text(settings.macControl == .never
                     ? "Agents can delete files, use sudo and send messages on this Mac without a yes from you. The menu bar keeps the activity log and the pause."
                     : "What can't be undone: deleting files outside temporary folders, sudo, erasing a disk, sending from an app, reading your keychain, throwing away work in git. The menu bar keeps the activity log and the pause.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Section("Browser") {
                Toggle("Let Claude use the browser", isOn: $settings.browserControl)
                TextField("Browser app", text: $settings.browserApp)
                Text("Chrome: View → Developer → Allow JavaScript from Apple Events, once.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Section("Background") {
                Toggle("Keep running when the window closes, and start at login", isOn: $settings.keepRunning)
                    .onChange(of: settings.keepRunning) { _, on in
                        Background.setEnabled(on) { problem, text in serviceError = problem; serviceStatus = text }
                    }
                Text(serviceError ?? serviceStatus)
                    .font(.caption).foregroundStyle(serviceError == nil ? Color.secondary : Color.red)
                Text("Claude reaches this Mac only while Lizard Crew runs. With this on, closing the window or ⌘Q keeps it running in the Dock and the menu bar. Quit in the Dock's menu ends it.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Section("App") {
                Toggle("⌥Space opens Lizard Crew", isOn: $settings.quickPanelHotKey)
                Toggle("Notify me when Claude finishes", isOn: $settings.notifyWhenDone)
            }
        }
        .formStyle(.grouped)
        .onAppear { Background.statusText { serviceStatus = $0 } }
        .frame(width: 480)
        .padding(.vertical, 8)
    }
}
