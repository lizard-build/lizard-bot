import AppKit
import SwiftUI
import UniformTypeIdentifiers
import StudioCore

struct ChatView: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat

    var body: some View {
        let _ = model.revision
        VStack(spacing: 0) {
            ChatHeader(chat: chat)
            if chat.transcript.messages.isEmpty, chat.historyState != .loading {
                Greeting { model.send($0, in: chat) }
            } else {
                Messages(chat: chat)
            }
            Composer(chat: chat)
        }
        .background(Theme.bgPrimary.ignoresSafeArea())
        .onAppear {
            if chat.historyState == .none, model.client.restored { model.client.loadHistory(chat) }
        }
        .onChange(of: model.client.restored) { _, restored in
            if restored, chat.historyState == .none { model.client.loadHistory(chat) }
        }
    }
}

/// A 32 px secondary chip that opens a menu.
struct ChipLabel: View {
    let icon: String
    let text: String
    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: icon).font(.system(size: 11))
            Text(text).lineLimit(1)
            Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textTertiary)
        }
        .font(.geist(12, .semibold))
        .foregroundStyle(Theme.textPrimary)
        .padding(.horizontal, 10).frame(height: 28)
        .background(RoundedRectangle(cornerRadius: 8).fill(Theme.controlSecondary))
    }
}

struct ChatHeader: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat
    @State private var picking = false

    static let modes: [(id: String, label: String)] = [
        ("default", "Ask before acting"), ("acceptEdits", "Accept edits"), ("auto", "Auto"),
        ("plan", "Plan only"), ("bypassPermissions", "Don't ask"),
    ]
    static let efforts: [(id: String?, label: String)] = [
        (nil, "Default"), ("low", "Low"), ("medium", "Medium"), ("high", "High"), ("xhigh", "Extra high"), ("max", "Max"),
    ]

    private var models: [ModelOption] {
        model.client.models.isEmpty
            ? [ModelOption(id: "default", label: "Default"), ModelOption(id: "opus", label: "Opus"),
               ModelOption(id: "sonnet", label: "Sonnet"), ModelOption(id: "haiku", label: "Haiku")]
            : model.client.models
    }

    var body: some View {
        HStack(spacing: 8) {
            Text(chat.info.title).font(.title14).foregroundStyle(Theme.textPrimary).lineLimit(1)
            Spacer()
            Button { picking = true } label: { ChipLabel(icon: "folder", text: folderName(chat.info.cwd)) }
                .buttonStyle(.plain)
                .disabled(chat.started)
                .opacity(chat.started ? 0.6 : 1)
                .help(chat.started ? chat.info.cwd : "Folder in the cloud: \(chat.info.cwd)")
                .popover(isPresented: $picking) { FolderPicker(chat: chat, done: { picking = false }) }

            Menu {
                ForEach(models) { m in
                    Button { model.client.configure(chat, model: .some(m.id == "default" ? nil : m.id)); model.settings.defaultModel = m.id } label: {
                        if (chat.info.model ?? "default") == m.id { Label(m.label, systemImage: "checkmark") } else { Text(m.label) }
                    }
                }
                Divider()
                Menu("Effort") {
                    ForEach(Self.efforts, id: \.label) { e in
                        Button { model.client.configure(chat, effort: .some(e.id)) } label: {
                            if chat.info.effort == e.id { Label(e.label, systemImage: "checkmark") } else { Text(e.label) }
                        }
                    }
                }
            } label: {
                ChipLabel(icon: "cpu", text: modelLabel)
            }
            .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()

            Menu {
                ForEach(Self.modes, id: \.id) { mode in
                    Button { model.client.configure(chat, mode: mode.id); model.settings.defaultMode = mode.id } label: {
                        if chat.info.mode == mode.id { Label(mode.label, systemImage: "checkmark") } else { Text(mode.label) }
                    }
                }
            } label: {
                ChipLabel(icon: "hand.raised", text: Self.modes.first { $0.id == chat.info.mode }?.label ?? chat.info.mode)
            }
            .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
            .help("What Claude may do in the cloud without asking. Actions on this Mac follow Settings → Mac.")
        }
        .padding(.horizontal, 16).frame(height: 48)
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.borderPrimary).frame(height: 1) }
    }

    private var modelLabel: String {
        let id = chat.info.model ?? "default"
        return model.client.models.first { $0.id == id }?.label ?? id.capitalized
    }
}

struct FolderPicker: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat
    let done: () -> Void
    @State private var folders: [String] = []
    @State private var newName = ""
    @State private var repo = ""
    @State private var error: String?
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Folder in the cloud").font(.title14)
            ScrollView {
                VStack(spacing: 2) {
                    ForEach(["/workspace"] + folders.filter { $0 != "/workspace" }, id: \.self) { f in
                        Button { pick(f) } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "folder").foregroundStyle(Theme.textSecondary)
                                Text(f == "/workspace" ? "/workspace" : (f as NSString).lastPathComponent)
                                Spacer()
                                if chat.info.cwd == f { Image(systemName: "checkmark").foregroundStyle(Theme.emerald) }
                            }
                            .font(.body14)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .lizardButton(.ghost, .regular, fullWidth: true)
                    }
                }
            }
            .frame(height: 200)
            VStack(alignment: .leading, spacing: 6) {
                FieldLabel("New folder")
                HStack(spacing: 8) {
                    LizardField(placeholder: "my-project", text: $newName, height: 32)
                    Button("Create") {
                        busy = true
                        model.client.makeFolder(newName) { path, err in busy = false; if let path { pick(path) } else { error = err } }
                    }
                    .lizardButton(.secondary, .small)
                    .disabled(newName.isEmpty || busy)
                }
            }
            VStack(alignment: .leading, spacing: 6) {
                FieldLabel("Clone a Git repository")
                HStack(spacing: 8) {
                    LizardField(placeholder: "https://github.com/…", text: $repo, height: 32)
                    Button("Clone") {
                        busy = true
                        model.client.cloneRepo(repo) { path, err in busy = false; if let path { pick(path) } else { error = err } }
                    }
                    .lizardButton(.secondary, .small)
                    .disabled(repo.isEmpty || busy)
                }
            }
            if busy { ProgressView().controlSize(.small) }
            if let error { Text(error).font(.body12).foregroundStyle(Theme.redText) }
        }
        .padding(16)
        .frame(width: 360)
        .background(Theme.bgSecondary)
        .onAppear { model.client.listFolders { folders = $0 } }
    }

    private func pick(_ path: String) {
        model.client.setFolder(chat, path)
        model.settings.defaultFolder = path
        done()
    }
}

struct Greeting: View {
    let pick: (String) -> Void
    private let items = [
        ("display", "What's on my screen right now?"),
        ("globe", "Summarize the Chrome tab I'm looking at"),
        ("folder", "Tidy up my Downloads folder by file type"),
        ("externaldrive", "Find the biggest files in my home folder"),
        ("calendar", "What's on my calendar today?"),
        ("terminal", "Clone a repo in the cloud and run its tests"),
    ]

    var body: some View {
        ZStack {
            WaveGlow(opacity: 0.18)
            VStack(spacing: 12) {
                Spacer()
                LizardMark(size: 36).padding(.bottom, 8)
                Text("What should I do?").font(.title32).foregroundStyle(Theme.textPrimary)
                Text("Claude runs in your Lizard Studio cloud and acts on this Mac and its Chrome when you let it.")
                    .font(.body14).foregroundStyle(Theme.textSecondary).multilineTextAlignment(.center)
                    .padding(.bottom, 20)
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 230), spacing: 8)], spacing: 8) {
                    ForEach(items, id: \.1) { item in SuggestionCard(icon: item.0, text: item.1) { pick(item.1) } }
                }
                .frame(maxWidth: 720)
                Spacer()
            }
            .padding(24)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

struct SuggestionCard: View {
    let icon: String
    let text: String
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: icon).font(.system(size: 13)).foregroundStyle(hovering ? Theme.emerald : Theme.textSecondary).frame(width: 18)
                Text(text).font(.body14).foregroundStyle(Theme.textPrimary).multilineTextAlignment(.leading)
                Spacer(minLength: 0)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 12).fill(Theme.bgSecondary))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(hovering ? Theme.emerald.opacity(0.4) : Theme.borderPrimary))
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .animation(.easeOut(duration: 0.15), value: hovering)
    }
}

struct Messages: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 20) {
                    if chat.historyState == .loading {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("Loading the chat…").font(.body12).foregroundStyle(Theme.textSecondary)
                        }
                    }
                    ForEach(chat.transcript.messages) { m in
                        MessageView(message: m).id(m.id)
                    }
                    AsksView(chat: chat)
                    if chat.running { StatusLine(chat: chat) }
                    Color.clear.frame(height: 1).id("end")
                }
                .frame(maxWidth: 820)
                .padding(.horizontal, 24).padding(.vertical, 20)
                .frame(maxWidth: .infinity)
            }
            .scrollContentBackground(.hidden)
            .onAppear { proxy.scrollTo("end", anchor: .bottom) }
            .onChange(of: model.revision) { _, _ in
                withAnimation(.easeOut(duration: 0.15)) { proxy.scrollTo("end", anchor: .bottom) }
            }
        }
    }
}

/// "Working · 12 s", or how the last turn ended.
struct StatusLine: View {
    let chat: Chat
    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            HStack(spacing: 6) {
                if chat.running {
                    ProgressView().controlSize(.mini)
                    Text("Working · \(Int(ctx.date.timeIntervalSince(chat.turnStartedAt ?? ctx.date))) s")
                } else if let r = chat.lastResult {
                    Image(systemName: r.isError ? "xmark.circle" : "checkmark.circle")
                        .foregroundStyle(r.isError ? Theme.redText : Theme.emerald)
                    Text(summary(r))
                }
            }
            .font(.body12).foregroundStyle(Theme.textTertiary)
        }
    }

    private func summary(_ r: TurnResult) -> String {
        var parts: [String] = []
        if let ms = r.durationMs { parts.append(String(format: "%.0f s", ms / 1000)) }
        if let cost = r.costUSD, cost > 0 { parts.append(String(format: "$%.3f", cost)) }
        return parts.isEmpty ? "Done" : parts.joined(separator: " · ")
    }
}

// MARK: asks

struct AsksView: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat

    var body: some View {
        ForEach(model.deviceAsks.filter { $0.chatId == chat.id }) { ask in DeviceAskCard(ask: ask) }
        ForEach(chat.permissions) { ask in
            if ask.toolName == "AskUserQuestion" { QuestionCard(chat: chat, ask: ask) }
            else { PermissionCard(chat: chat, ask: ask) }
        }
        if needsClaudeLogin { ClaudeLoginCard() }
    }

    private var needsClaudeLogin: Bool {
        if model.client.claudeLoginRunning { return true }
        guard let last = chat.transcript.messages.last, last.role == .error else { return false }
        let t = last.plainText.lowercased()
        return t.contains("/login") || t.contains("invalid api key") || t.contains("not logged in") || t.contains("oauth token")
    }
}

struct CardTitle: View {
    let icon: String
    let text: String
    var tint: Color = Theme.emeraldText
    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: icon).font(.system(size: 13)).foregroundStyle(tint)
            Text(text).font(.title14).foregroundStyle(Theme.textPrimary)
        }
    }
}

struct DeviceAskCard: View {
    @EnvironmentObject var model: AppModel
    let ask: DeviceAsk

    var body: some View {
        Card(tone: .yellow) {
            CardTitle(icon: "desktopcomputer", text: "Claude wants to act on this Mac", tint: Theme.yellowText)
            CodeText(text: ask.summary)
            HStack(spacing: 8) {
                Button("Allow") { model.answerDevice(ask, allow: true) }.lizardButton(.primary, .small).keyboardShortcut(.defaultAction)
                Button("Allow for this chat") { model.answerDevice(ask, allow: true, forChat: true) }.lizardButton(.secondary, .small)
                Spacer()
                Button("Deny") { model.answerDevice(ask, allow: false) }.lizardButton(.danger, .small)
            }
        }
    }
}

struct PermissionCard: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat
    let ask: PermissionAsk

    var body: some View {
        Card(tone: .emerald) {
            CardTitle(icon: ToolStyle.icon(ask.toolName), text: "Claude wants to use \(ToolStyle.title(ask.toolName))")
            let summary = ToolStyle.summary(ask.toolName, ask.input)
            if !summary.isEmpty { CodeText(text: summary) }
            HStack(spacing: 8) {
                Button("Allow") { model.answer(chat, ask, allow: true) }.lizardButton(.primary, .small).keyboardShortcut(.defaultAction)
                if case .array(let s) = ask.suggestions ?? .null, !s.isEmpty {
                    Button("Always allow") { model.answer(chat, ask, allow: true, always: true) }.lizardButton(.secondary, .small)
                }
                Spacer()
                Button("Deny") { model.answer(chat, ask, allow: false) }.lizardButton(.danger, .small)
            }
        }
    }
}

/// AskUserQuestion: one choice per question, sent back as `answers`.
struct QuestionCard: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat
    let ask: PermissionAsk
    @State private var picked: [String: String] = [:]
    @State private var other: [String: String] = [:]

    var body: some View {
        let questions = ask.input["questions"]?.array ?? []
        Card(tone: .emerald) {
            ForEach(Array(questions.enumerated()), id: \.offset) { _, q in
                let text = q["question"]?.string ?? ""
                VStack(alignment: .leading, spacing: 8) {
                    Text(text).font(.title14).foregroundStyle(Theme.textPrimary)
                    FlowLayout(spacing: 6) {
                        ForEach(Array((q["options"]?.array ?? []).enumerated()), id: \.offset) { _, o in
                            let label = o["label"]?.string ?? ""
                            Button(label) { picked[text] = label }
                                .lizardButton(picked[text] == label ? .primary : .secondary, .small)
                                .help(o["description"]?.string ?? "")
                        }
                    }
                    LizardField(placeholder: "Or type an answer",
                                text: Binding(get: { other[text] ?? "" }, set: { other[text] = $0; picked[text] = $0 }), height: 32)
                }
            }
            HStack(spacing: 8) {
                Button("Send answers") {
                    var answers: [String: JSONValue] = [:]
                    for (q, a) in picked where !a.isEmpty { answers[q] = .string(a) }
                    model.answer(chat, ask, allow: true, answers: .object(answers))
                }
                .lizardButton(.primary, .small)
                .keyboardShortcut(.defaultAction)
                .disabled(picked.values.allSatisfy(\.isEmpty))
                Spacer()
                Button("Skip") { model.answer(chat, ask, allow: false) }.lizardButton(.secondary, .small)
            }
        }
    }
}

struct ClaudeLoginCard: View {
    @EnvironmentObject var model: AppModel
    @State private var code = ""

    var body: some View {
        Card(tone: .emerald) {
            CardTitle(icon: "person.badge.key", text: "Claude isn't signed in in your cloud")
            if let url = model.client.claudeLoginURL {
                Text("Sign in in the browser, then paste the code here.").font(.body14).foregroundStyle(Theme.textSecondary)
                HStack(spacing: 8) {
                    Button("Open sign-in page") { if let u = URL(string: url) { NSWorkspace.shared.open(u) } }.lizardButton(.secondary, .small)
                    LizardField(placeholder: "Code", text: $code, height: 32) { submit() }
                    Button("Submit") { submit() }.lizardButton(.primary, .small).disabled(code.isEmpty)
                }
            } else if model.client.claudeLoginRunning {
                HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Starting sign-in…").font(.body14).foregroundStyle(Theme.textSecondary) }
            } else {
                if let msg = model.client.claudeLoginMessage { Text(msg).font(.body14).foregroundStyle(Theme.textSecondary) }
                Button("Sign in to Claude") { model.client.claudeLogin() }.lizardButton(.primary, .small)
            }
        }
        .onChange(of: model.client.claudeLoginURL) { _, url in
            if let url, let u = URL(string: url) { NSWorkspace.shared.open(u) }
        }
    }

    private func submit() {
        model.client.claudeLoginCode(code)
        code = ""
    }
}

/// A card in a semantic tone: emerald uses the brand's gradient card.
struct Card<Content: View>: View {
    var tone: Tone
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) { content }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                if tone == .emerald { GradientCardBackground() }
                else {
                    RoundedRectangle(cornerRadius: 12).fill(tone.fill)
                        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(tone.border))
                }
            }
    }
}

/// Monospaced text on the dark surface, for commands and arguments.
struct CodeText: View {
    let text: String
    var body: some View {
        Text(text)
            .font(.geistMono(12))
            .foregroundStyle(Theme.textPrimary)
            .textSelection(.enabled)
            .lineLimit(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 8).fill(Theme.bgPrimary.opacity(0.6)))
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.borderSecondary))
    }
}
