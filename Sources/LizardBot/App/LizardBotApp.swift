import AppKit
import SwiftUI
import StudioCore

@main
struct LizardBotApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var model = AppModel.shared

    init() {
        // Geist must be registered before the first view draws.
        Theme.registerFonts()
    }

    var body: some Scene {
        Window("Lizard Bot", id: "main") {
            RootView()
                .environmentObject(model)
                .environmentObject(model.settings)
                .frame(minWidth: 720, minHeight: 480)
        }
        .windowToolbarStyle(.unified(showsTitle: false))
        .defaultSize(width: 1080, height: 760)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("New chat") { model.newChat() }.keyboardShortcut("n")
                // ⌥Space is a global hot key (HotKey.swift); a menu shortcut would toggle twice.
                Button("Quick ask  ⌥Space") { QuickPanel.shared.toggle() }
            }
        }

        Settings {
            SettingsView()
                .environmentObject(model)
                .environmentObject(model.settings)
        }

        MenuBarExtra {
            MenuBarContent().environmentObject(model)
        } label: {
            Image(systemName: model.client.chats.contains { $0.running } ? "bolt.horizontal.circle.fill" : "bolt.horizontal.circle")
        }
    }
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
        HotKey.shared.register { QuickPanel.shared.toggle() }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationDidBecomeActive(_ notification: Notification) {
        Task { @MainActor in AppModel.shared.noteActivity() }
    }
}

struct MenuBarContent: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Text(statusText)
        Divider()
        Button("Quick ask  ⌥Space") { QuickPanel.shared.toggle() }
        Button("New chat") {
            model.newChat()
            openWindow(id: "main")
            NSApp.activate(ignoringOtherApps: true)
        }
        Button("Open Lizard Bot") {
            openWindow(id: "main")
            NSApp.activate(ignoringOtherApps: true)
        }
        Divider()
        if model.client.phase == .connected {
            Button("Pause the cloud") { model.client.pauseCloud() }
        } else {
            Button("Connect") { model.connect() }
        }
        SettingsLink { Text("Settings…") }
        Divider()
        Button("Quit Lizard Bot") { NSApp.terminate(nil) }.keyboardShortcut("q")
    }

    private var statusText: String {
        let running = model.client.chats.filter(\.running).count
        switch model.client.phase {
        case .connected: return running > 0 ? "Cloud: \(running) working" : "Cloud: connected"
        case .connecting(let s): return s
        case .takenOver: return "Cloud: open in Chrome"
        case .failed: return "Cloud: can't connect"
        case .idle: return "Cloud: asleep"
        }
    }
}
