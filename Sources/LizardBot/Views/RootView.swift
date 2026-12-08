import AppKit
import SwiftUI
import StudioCore

struct RootView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        Group {
            switch model.account {
            case .unknown:
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .signedOut:
                SignInView()
            case .signedIn:
                NavigationSplitView {
                    Sidebar()
                        .navigationSplitViewColumnWidth(min: 220, ideal: 264, max: 360)
                        .toolbar(removing: .sidebarToggle)
                        .toolbarBackground(Theme.bgPrimary, for: .windowToolbar)
                        .toolbarBackground(.visible, for: .windowToolbar)
                } detail: {
                    VStack(spacing: 0) {
                        CloudBanner()
                        if let chat = model.selectedChat {
                            ChatView(chat: chat).id(chat.id)
                        } else {
                            EmptyChatView()
                        }
                    }
                    .background(Theme.bgPrimary.ignoresSafeArea())
                    .toolbarBackground(Theme.bgPrimary, for: .windowToolbar)
                    .toolbarBackground(.visible, for: .windowToolbar)
                }
            }
        }
        .background(Theme.bgPrimary.ignoresSafeArea())
        .foregroundStyle(Theme.textPrimary)
        .font(.body14)
        .tint(Theme.emerald)
        .preferredColorScheme(.dark)
        .toolbarBackground(Theme.bgPrimary, for: .windowToolbar)
        .toolbarBackground(.visible, for: .windowToolbar)
        .navigationTitle("")
    }
}

// MARK: sidebar

struct Sidebar: View {
    @EnvironmentObject var model: AppModel
    @State private var search = ""
    @State private var renaming: String?
    @State private var newTitle = ""

    private var chats: [Chat] {
        let q = search.trimmingCharacters(in: .whitespaces).lowercased()
        let all = model.client.chats
        return q.isEmpty ? all : all.filter { $0.info.title.lowercased().contains(q) || $0.info.cwd.lowercased().contains(q) }
    }

    var body: some View {
        let _ = model.revision
        VStack(spacing: 0) {
            VStack(spacing: 8) {
                Button { model.newChat() } label: {
                    HStack(spacing: 8) { Image(systemName: "plus"); Text("New chat") }
                }
                .lizardButton(.primary, .regular, fullWidth: true)
                .help("New chat (⌘N)")
                LizardField(placeholder: "Search chats", text: $search, height: 36)
            }
            .padding(.horizontal, 8).padding(.top, 8).padding(.bottom, 8)

            ScrollView {
                LazyVStack(spacing: 2) {
                    ForEach(chats) { chat in
                        ChatRow(chat: chat, selected: chat.id == model.selectedChatId)
                            .onTapGesture { model.open(chat) }
                            .contextMenu {
                                Button("Rename…") { renaming = chat.id; newTitle = chat.info.title }
                                Button("Copy folder path") {
                                    NSPasteboard.general.clearContents()
                                    NSPasteboard.general.setString(chat.info.cwd, forType: .string)
                                }
                                Divider()
                                Button("Delete chat", role: .destructive) {
                                    if model.selectedChatId == chat.id { model.selectedChatId = nil }
                                    model.client.deleteChat(chat)
                                }
                            }
                    }
                    if chats.isEmpty {
                        Text(search.isEmpty ? "No chats yet" : "Nothing found")
                            .font(.body12).foregroundStyle(Theme.textTertiary).padding(.top, 12)
                    }
                }
                .padding(.horizontal, 8)
            }

            CloudChip()
                .padding(8)
                .overlay(alignment: .top) { Rectangle().fill(Theme.borderPrimary).frame(height: 1) }
        }
        .background(Theme.bgPrimary.ignoresSafeArea())
        .overlay(alignment: .trailing) { Rectangle().fill(Theme.borderPrimary).frame(width: 1) }
        .alert("Rename chat", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Title", text: $newTitle)
            Button("Save") { if let c = model.client.chat(renaming) { model.client.rename(c, to: newTitle) }; renaming = nil }
            Button("Cancel", role: .cancel) { renaming = nil }
        }
    }
}

struct ChatRow: View {
    let chat: Chat
    let selected: Bool
    @State private var hovering = false

    var body: some View {
        HStack(spacing: 10) {
            Group {
                if chat.running { ProgressView().controlSize(.mini) }
                else if !chat.permissions.isEmpty { Circle().fill(Theme.yellow).frame(width: 6, height: 6) }
                else if chat.unread { Circle().fill(Theme.emerald).frame(width: 6, height: 6) }
                else { Color.clear.frame(width: 6, height: 6) }
            }
            .frame(width: 12)
            VStack(alignment: .leading, spacing: 2) {
                Text(chat.info.title).font(.body14).lineLimit(1)
                    .foregroundStyle(selected || hovering ? Theme.textPrimary : Theme.textSecondary)
                HStack(spacing: 4) {
                    if chat.info.fromBrowser { Image(systemName: "globe").font(.system(size: 9)) }
                    Text(folderName(chat.info.cwd)).lineLimit(1)
                    Text("·")
                    Text(chat.info.updatedAt, style: .relative).lineLimit(1)
                }
                .font(.body10).foregroundStyle(Theme.textTertiary)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 8).padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: 8).fill(selected || hovering ? Theme.hover : .clear))
        .contentShape(RoundedRectangle(cornerRadius: 8))
        .onHover { hovering = $0 }
    }
}

func folderName(_ path: String) -> String {
    path == "/workspace" ? "workspace" : (path as NSString).lastPathComponent
}

struct CloudChip: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        let _ = model.revision
        HStack(spacing: 8) {
            Circle().fill(color).frame(width: 7, height: 7)
            Text(text).font(.body12).foregroundStyle(Theme.textSecondary).lineLimit(1)
            Spacer()
            SettingsLink { Image(systemName: "gearshape").font(.system(size: 13)) }
                .buttonStyle(.plain).foregroundStyle(Theme.textSecondary).help("Settings")
        }
        .padding(.horizontal, 8).frame(height: 32)
    }

    private var color: Color {
        switch model.client.phase {
        case .connected: return Theme.emerald
        case .connecting: return Theme.yellow
        case .idle: return Theme.textTertiary
        case .takenOver: return Theme.blue
        case .failed: return Theme.red
        }
    }

    private var text: String {
        switch model.client.phase {
        case .connected:
            let n = model.client.chats.filter(\.running).count
            return n > 0 ? "Cloud · \(n) working" : "Cloud · connected"
        case .connecting(let s): return s
        case .idle: return "Cloud · asleep"
        case .takenOver: return "Cloud · open in Chrome"
        case .failed: return "Cloud · not connected"
        }
    }
}

/// What the connection needs from the user, above the chat.
struct CloudBanner: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        let _ = model.revision
        switch model.client.phase {
        case .takenOver:
            banner("Your cloud chats are open in Lizard Studio in Chrome. Only one app holds them at a time.",
                   tone: .blue, button: "Use here") { model.useHere() }
        case .failed(let text):
            banner(text, tone: .red, button: "Retry") { model.connect() }
        case .idle:
            banner("The cloud is asleep. It wakes when you send a message.", tone: .neutral, button: "Wake now") { model.connect() }
        case .connected:
            if let v = model.client.hostVersion, v < 47 {
                banner("Your cloud runs Lizard Studio host v\(v), without the Mac tools. Chats work; Claude can't act on this Mac until the host updates.",
                       tone: .yellow, button: "Update") { model.updateHost() }
            }
        case .connecting:
            EmptyView()
        }
    }

    private func banner(_ text: String, tone: Tone, button: String?, action: @escaping () -> Void) -> some View {
        HStack(spacing: 12) {
            Circle().fill(tone.text).frame(width: 6, height: 6)
            // No fixedSize here: while the split view measures its minimum, a narrow proposal
            // would make the text one word per line and the window content taller than the window.
            Text(text).font(.geist(13)).foregroundStyle(Theme.textPrimary).lineLimit(2).layoutPriority(1)
            Spacer()
            if let button { Button(button, action: action).lizardButton(.secondary, .small) }
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
        .background(tone.fill)
        .overlay(alignment: .bottom) { Rectangle().fill(tone.border).frame(height: 1) }
    }
}

struct EmptyChatView: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        ZStack {
            WaveGlow(opacity: 0.18)
            VStack(spacing: 16) {
                LizardMark(size: 40)
                Text("Pick a chat or start a new one").font(.body14).foregroundStyle(Theme.textSecondary)
                Button { model.newChat() } label: { HStack(spacing: 8) { Image(systemName: "plus"); Text("New chat") } }
                    .lizardButton(.primary, .regular)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Lays out its children in rows that wrap.
struct FlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 600
        var x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, widest: CGFloat = 0
        for s in subviews {
            let size = s.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width { x = 0; y += row + spacing; row = 0 }
            x += size.width + spacing
            widest = max(widest, x - spacing)
            row = max(row, size.height)
        }
        return CGSize(width: min(width, widest), height: y + row)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, row: CGFloat = 0
        for s in subviews {
            let size = s.sizeThatFits(.unspecified)
            if x > bounds.minX, x + size.width > bounds.maxX { x = bounds.minX; y += row + spacing; row = 0 }
            s.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            row = max(row, size.height)
        }
    }
}
