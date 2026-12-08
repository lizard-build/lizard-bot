import AppKit
import SwiftUI
import StudioCore

struct SettingsView: View {
    var body: some View {
        TabView {
            AccountSettings().tabItem { Label("Account", systemImage: "person.crop.circle") }
            MacSettings().tabItem { Label("Mac", systemImage: "desktopcomputer") }
            BrowserSettings().tabItem { Label("Browser", systemImage: "globe") }
            CloudSettings().tabItem { Label("Cloud", systemImage: "cloud") }
        }
        .frame(width: 560, height: 440)
        .font(.body14)
        .tint(Theme.emerald)
        .preferredColorScheme(.dark)
        .background(Theme.bgPrimary)
    }
}

struct AccountSettings: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var settings: AppSettings

    var body: some View {
        Form {
            Section("Lizard") {
                switch model.account {
                case .signedIn(let user):
                    LabeledContent("Signed in as", value: user.isEmpty ? "—" : user)
                    Button("Sign out") { model.signOut() }
                default:
                    Text("Not signed in")
                }
            }
            Section("Claude in the cloud") {
                if let url = model.client.claudeLoginURL {
                    Button("Open sign-in page") { if let u = URL(string: url) { NSWorkspace.shared.open(u) } }
                } else {
                    Button("Sign in to Claude again") { model.client.claudeLogin() }
                        .disabled(model.client.phase != .connected)
                }
                if let msg = model.client.claudeLoginMessage { Text(msg).font(.body12).foregroundStyle(Theme.textSecondary) }
                Text("The sign-in lives in your cloud, so the Chrome extension uses it too.").font(.body12).foregroundStyle(Theme.textSecondary)
            }
            Section("Quick ask") {
                Toggle("⌥Space opens quick ask (after a restart)", isOn: $settings.quickPanelHotKey)
                Toggle("Notify me when Claude finishes", isOn: $settings.notifyWhenDone)
            }
        }
        .formStyle(.grouped).scrollContentBackground(.hidden).background(Theme.bgPrimary)
    }
}

struct MacSettings: View {
    @EnvironmentObject var settings: AppSettings

    var body: some View {
        Form {
            Section {
                Picker("Claude acting on this Mac", selection: $settings.macControl) {
                    ForEach(MacControl.allCases) { Text($0.label).tag($0) }
                }
                Text("Shell commands, AppleScript, clicks, typing and file copies. \"Looking\" means screenshots, the list of windows and reading the clipboard.")
                    .font(.body12).foregroundStyle(Theme.textSecondary)
            }
            Section("macOS permissions") {
                PermissionRow(title: "Accessibility", detail: "Mouse and keyboard", pane: "Privacy_Accessibility")
                PermissionRow(title: "Screen Recording", detail: "Screenshots and window titles", pane: "Privacy_ScreenCapture")
                PermissionRow(title: "Automation", detail: "AppleScript for Chrome and other apps", pane: "Privacy_Automation")
                PermissionRow(title: "Files and Folders", detail: "Desktop, Documents, Downloads", pane: "Privacy_FilesAndFolders")
            }
        }
        .formStyle(.grouped).scrollContentBackground(.hidden).background(Theme.bgPrimary)
    }
}

struct PermissionRow: View {
    let title: String
    let detail: String
    let pane: String

    var body: some View {
        HStack {
            VStack(alignment: .leading) {
                Text(title)
                Text(detail).font(.body12).foregroundStyle(Theme.textSecondary)
            }
            Spacer()
            Button("Open") {
                NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)")!)
            }
        }
    }
}

struct BrowserSettings: View {
    @EnvironmentObject var settings: AppSettings
    private let apps = ["Google Chrome", "Google Chrome Canary", "Brave Browser", "Microsoft Edge", "Arc", "Chromium"]

    var body: some View {
        Form {
            Section {
                Toggle("Claude may use the browser", isOn: $settings.browserControl)
                Picker("Browser", selection: $settings.browserApp) {
                    ForEach(apps, id: \.self) { Text($0).tag($0) }
                }
            }
            Section("One-time setup in Chrome") {
                Text("View → Developer → Allow JavaScript from Apple Events. Lizard Bot reads and drives pages through it.")
                Text("macOS then asks once whether Lizard Bot may control Chrome.").font(.body12).foregroundStyle(Theme.textSecondary)
                Text("Console and network logs need the Lizard Studio Chrome extension; Lizard Bot cannot read them.")
                    .font(.body12).foregroundStyle(Theme.textSecondary)
            }
        }
        .formStyle(.grouped).scrollContentBackground(.hidden).background(Theme.bgPrimary)
    }
}

struct CloudSettings: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var settings: AppSettings

    var body: some View {
        let _ = model.revision
        let state = model.cloud.state
        Form {
            Section("Sandbox") {
                LabeledContent("Status", value: statusText)
                LabeledContent("Sandbox", value: state.sandboxId ?? "—")
                LabeledContent("Lizard Studio host", value: model.client.hostVersion.map { "v\($0)" } ?? (state.hostVersion ?? "—"))
                LabeledContent("Bridge", value: model.client.bridgeVersion.map { "v\($0)" } ?? "—")
                HStack {
                    Button("Reconnect") { model.connect() }
                    Button("Pause now") { model.client.pauseCloud() }.disabled(model.client.phase != .connected)
                }
            }
            Section("Sleep") {
                Picker("Pause the sandbox after", selection: $settings.idleMinutes) {
                    Text("15 minutes").tag(15); Text("30 minutes").tag(30); Text("1 hour").tag(60)
                    Text("2 hours").tag(120); Text("Never").tag(0)
                }
                .onChange(of: settings.idleMinutes) { _, v in model.client.setIdleMinutes(v) }
                Text("Counted from when nothing runs and no app is connected. This app lets go of the cloud after 10 idle minutes in the background.")
                    .font(.body12).foregroundStyle(Theme.textSecondary)
            }
            Section("Advanced") {
                TextField("Lizard Studio host branch (empty: the published one)", text: $settings.hostBranch)
                Text("Installs that branch of lizard-build/lizard-studio as the host on the next connect. For trying host changes before they ship.")
                    .font(.body12).foregroundStyle(Theme.textSecondary)
            }
        }
        .formStyle(.grouped).scrollContentBackground(.hidden).background(Theme.bgPrimary)
    }

    private var statusText: String {
        switch model.client.phase {
        case .connected: return "Connected"
        case .connecting(let s): return s
        case .idle: return "Asleep"
        case .takenOver: return "Open in Chrome"
        case .failed(let s): return s
        }
    }
}
