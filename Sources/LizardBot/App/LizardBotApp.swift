import AppKit
import SwiftUI
import WebKit

@main
struct LizardBotApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var panel = WebPanel.shared

    var body: some Scene {
        Window("Lizard Bot", id: "main") {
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
        }

        Settings {
            SettingsView(settings: panel.settings)
        }

        MenuBarExtra {
            MenuBarContent(panel: panel)
        } label: {
            Image(systemName: panel.running > 0 ? "bolt.horizontal.circle.fill" : "bolt.horizontal.circle")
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
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        if let test = SelfTest.requested() {
            Task { @MainActor in await SelfTest.run(out: test.out, form: test.form) }
            return
        }
        Task { @MainActor in
            _ = WebPanel.shared
            HotKey.shared.register { MainWindow.toggle() }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if !hasVisibleWindows { MainWindow.show() }
        return true
    }
}

/// ⌥Space: bring the window up, or put it away when it is in front.
@MainActor
enum MainWindow {
    static var window: NSWindow? { NSApp.windows.first { $0.identifier?.rawValue == "main" || $0.title == "Lizard Bot" } }

    static func show() {
        NSApp.activate(ignoringOtherApps: true)
        if let window { window.makeKeyAndOrderFront(nil) }
        else { NSApp.sendAction(Selector(("newWindowForTab:")), to: nil, from: nil) }
        WebPanel.shared.webView.evaluateJavaScript("document.querySelector('textarea')?.focus()", completionHandler: nil)
    }

    static func toggle() {
        if NSApp.isActive, window?.isKeyWindow == true { NSApp.hide(nil) } else { show() }
    }
}

struct MenuBarContent: View {
    @ObservedObject var panel: WebPanel

    var body: some View {
        Text(statusText)
        Divider()
        Button("New chat") {
            MainWindow.show()
            panel.newChat()
        }
        Button("Open Lizard Bot  ⌥Space") { MainWindow.show() }
        Divider()
        SettingsLink { Text("Settings…") }
        Divider()
        Button("Quit Lizard Bot") { NSApp.terminate(nil) }.keyboardShortcut("q")
    }

    private var statusText: String {
        switch panel.cloudPhase {
        case "connected": return panel.running > 0 ? "Cloud: \(panel.running) working" : "Cloud: connected"
        case "paused", "idle": return "Cloud: asleep"
        case "setup", "waking", "connecting", "reconnecting": return "Cloud: starting"
        case "signedOut": return "Not signed in"
        case "error": return "Cloud: can't connect"
        default: return "Lizard Bot"
        }
    }
}

/// What Claude may do on this Mac and in Chrome. Chats, Lizard and the cloud are set in the
/// panel itself (its Settings).
struct SettingsView: View {
    @ObservedObject var settings: AppSettings

    var body: some View {
        Form {
            Section("Mac") {
                Picker("Claude on this Mac", selection: $settings.macControl) {
                    ForEach(MacControl.allCases) { Text($0.label).tag($0) }
                }
                Text("Claude asks in the chat before it uses a Mac tool. In Auto and in modes that don't ask, Lizard Bot asks here instead.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Section("Browser") {
                Toggle("Let Claude use the browser", isOn: $settings.browserControl)
                TextField("Browser app", text: $settings.browserApp)
                Text("Chrome: View → Developer → Allow JavaScript from Apple Events, once.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Section("Cloud") {
                Toggle("Use my Lizard Studio cloud", isOn: $settings.useStudioCloud)
                Text("Chats run in the sandbox Lizard Studio uses, with its files, Claude sign-in and chat list. One app holds it at a time: opening it here moves it from the browser, and back.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Section("App") {
                Toggle("⌥Space opens Lizard Bot", isOn: $settings.quickPanelHotKey)
                Toggle("Notify me when Claude finishes", isOn: $settings.notifyWhenDone)
            }
        }
        .formStyle(.grouped)
        .frame(width: 480)
        .padding(.vertical, 8)
    }
}
