import AppKit
import SwiftUI
import StudioCore

struct MessageView: View {
    let message: ChatMessage
    var compact = false

    var body: some View {
        switch message.role {
        case .user:
            HStack {
                Spacer(minLength: compact ? 20 : 80)
                VStack(alignment: .trailing, spacing: 4) {
                    ForEach(message.blocks) { b in
                        if b.kind == .images { Label(b.text, systemImage: "photo").font(.body12).foregroundStyle(Theme.textSecondary) }
                        else { Text(b.text).font(.body14).lineSpacing(6).foregroundStyle(Theme.textPrimary).textSelection(.enabled) }
                    }
                }
                .padding(.horizontal, 14).padding(.vertical, 10)
                .background(RoundedRectangle(cornerRadius: 12).fill(Theme.bgSecondary))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.borderPrimary))
            }
        case .assistant:
            VStack(alignment: .leading, spacing: 10) {
                ForEach(message.blocks) { b in
                    switch b.kind {
                    case .text: MarkdownText(text: b.text)
                    case .thinking: ThinkingView(text: b.text, live: message.streaming)
                    case .tool: if let t = b.tool { ToolCard(call: t, compact: compact) }
                    case .images: EmptyView()
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        case .notice:
            Label(message.plainText, systemImage: "info.circle").font(.body12).foregroundStyle(Theme.textTertiary)
        case .error:
            Label(message.plainText, systemImage: "exclamationmark.triangle.fill")
                .font(.body14).foregroundStyle(Theme.redText).textSelection(.enabled)
                .padding(.horizontal, 12).padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 8).fill(Theme.red.opacity(0.1)))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.red.opacity(0.3)))
        }
    }
}

struct ThinkingView: View {
    let text: String
    let live: Bool
    @State private var open = false

    var body: some View {
        DisclosureGroup(isExpanded: $open) {
            Text(text).font(.geist(13)).lineSpacing(5).foregroundStyle(Theme.textSecondary).textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 6)
        } label: {
            Label(live ? "Thinking…" : "Thought", systemImage: "brain").font(.body12).foregroundStyle(Theme.textTertiary)
        }
    }
}

// MARK: tools

enum ToolStyle {
    static func title(_ name: String) -> String {
        if name.hasPrefix("mcp__mac__") { return "Mac · " + name.dropFirst("mcp__mac__".count).replacingOccurrences(of: "_", with: " ") }
        if name.hasPrefix("mcp__browser__browser_") { return "Chrome · " + name.dropFirst("mcp__browser__browser_".count).replacingOccurrences(of: "_", with: " ") }
        if name.hasPrefix("mcp__") {
            let parts = name.split(separator: "_", omittingEmptySubsequences: true)
            return parts.dropFirst().joined(separator: " ")
        }
        return name
    }

    static func icon(_ name: String) -> String {
        if name.hasPrefix("mcp__mac__") {
            switch name.dropFirst("mcp__mac__".count) {
            case "shell": return "terminal"
            case "applescript": return "applescript"
            case "screenshot": return "camera.viewfinder"
            case "click", "drag", "scroll": return "cursorarrow.click"
            case "type", "key": return "keyboard"
            case "open": return "arrow.up.forward.app"
            case "clipboard": return "doc.on.clipboard"
            case "file_get", "file_put": return "arrow.up.arrow.down.circle"
            default: return "desktopcomputer"
            }
        }
        if name.hasPrefix("mcp__browser__") { return "globe" }
        switch name {
        case "Bash": return "terminal"
        case "Read": return "doc.text"
        case "Edit", "MultiEdit", "Write", "NotebookEdit": return "pencil"
        case "Grep", "Glob": return "magnifyingglass"
        case "WebFetch", "WebSearch": return "network"
        case "Task", "Agent": return "person.2"
        case "TodoWrite": return "checklist"
        default: return "wrench.and.screwdriver"
        }
    }

    /// The one argument that says what the call does.
    static func summary(_ name: String, _ input: JSONValue?) -> String {
        guard let input else { return "" }
        for key in ["command", "script", "file_path", "path", "url", "target", "pattern", "query", "text", "key",
                    "expression", "selector", "description", "prompt", "from"] {
            if let v = input[key]?.string, !v.isEmpty { return v.count > 400 ? String(v.prefix(400)) + "…" : v }
        }
        if let x = input["x"]?.double, let y = input["y"]?.double { return "\(Int(x)), \(Int(y))" }
        if case .object(let o) = input, o.isEmpty { return "" }
        let text = input.jsonText()
        return text.count > 300 ? String(text.prefix(300)) + "…" : text
    }
}

struct ToolCard: View {
    let call: ToolCall
    var compact = false
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { open.toggle() } label: {
                HStack(spacing: 8) {
                    Image(systemName: ToolStyle.icon(call.name)).font(.system(size: 12)).frame(width: 16).foregroundStyle(Theme.textSecondary)
                    Text(ToolStyle.title(call.name)).font(.title12).foregroundStyle(Theme.textPrimary)
                    Text(ToolStyle.summary(call.name, call.input ?? (try? JSONValue.parse(call.inputJSON))))
                        .font(.geistMono(12)).foregroundStyle(Theme.textSecondary).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 4)
                    status
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                        .rotationEffect(.degrees(open ? 90 : 0)).foregroundStyle(Theme.textTertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 10).padding(.vertical, 7)

            if open {
                Rectangle().fill(Theme.borderSecondary).frame(height: 1)
                VStack(alignment: .leading, spacing: 8) {
                    if let input = call.input, input != .object([:]) {
                        CodeBox(text: input.jsonText(pretty: true), maxHeight: 200)
                    }
                    if let result = call.result {
                        CodeBox(text: result.isEmpty ? (call.resultImages > 0 ? "[image]" : "(no output)") : result, maxHeight: 280,
                                tint: call.resultIsError ? Theme.redText : nil)
                    }
                }
                .padding(10)
            }
        }
        .background(RoundedRectangle(cornerRadius: 8).fill(Theme.bgSecondary))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.borderSecondary))
    }

    @ViewBuilder private var status: some View {
        if !call.finished { ProgressView().controlSize(.mini) }
        else if call.resultIsError { Image(systemName: "xmark.circle.fill").font(.system(size: 12)).foregroundStyle(Theme.redText) }
        else if call.resultImages > 0 { Image(systemName: "photo").font(.system(size: 12)).foregroundStyle(Theme.textSecondary) }
        else { Image(systemName: "checkmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.emerald) }
    }
}

struct CodeBox: View {
    let text: String
    var maxHeight: CGFloat = 320
    var tint: Color? = nil
    var language: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                if let language, !language.isEmpty { Text(language).font(.body10).foregroundStyle(Theme.textTertiary) }
                Spacer()
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(text, forType: .string)
                } label: { Image(systemName: "doc.on.doc").font(.system(size: 11)) }
                .buttonStyle(.plain).foregroundStyle(Theme.textTertiary).help("Copy")
            }
            .padding(.horizontal, 8).padding(.top, 6)
            ScrollView([.vertical, .horizontal]) {
                Text(text)
                    .font(.geistMono(13))
                    .lineSpacing(4)
                    .foregroundStyle(tint ?? Theme.textPrimary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: true, vertical: true)
                    .padding(.horizontal, 10).padding(.bottom, 8).padding(.top, 2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: maxHeight)
        }
        .background(RoundedRectangle(cornerRadius: 8).fill(Theme.bgPrimary))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.borderSecondary))
    }
}

// MARK: markdown

/// Markdown good enough for chat answers: headings, lists, quotes, code blocks and inline styles.
struct MarkdownText: View {
    let text: String

    enum Piece: Hashable {
        case heading(Int, String)
        case paragraph(String)
        case bullet(String, Int, String)
        case quote(String)
        case code(String, String)
        case rule
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(Self.parse(text).enumerated()), id: \.offset) { _, piece in
                switch piece {
                case .heading(let level, let s):
                    inline(s).font(level == 1 ? .title24 : level == 2 ? .geist(18, .semibold) : .title14)
                        .foregroundStyle(Theme.textPrimary)
                        .padding(.top, 6)
                case .paragraph(let s):
                    inline(s).font(.body14).lineSpacing(6).foregroundStyle(Theme.textPrimary)
                case .bullet(let mark, let indent, let s):
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(mark).font(.body14).foregroundStyle(Theme.textTertiary)
                        inline(s).font(.body14).lineSpacing(6).foregroundStyle(Theme.textPrimary)
                    }
                    .padding(.leading, CGFloat(indent) * 16)
                case .quote(let s):
                    inline(s).font(.body14).foregroundStyle(Theme.textSecondary).padding(.leading, 12)
                        .overlay(alignment: .leading) { Rectangle().fill(Theme.emerald.opacity(0.5)).frame(width: 2) }
                case .code(let lang, let s):
                    CodeBox(text: s, maxHeight: 420, language: lang)
                case .rule:
                    Rectangle().fill(Theme.borderPrimary).frame(height: 1)
                }
            }
        }
        .textSelection(.enabled)
    }

    private func inline(_ s: String) -> Text {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        if let a = try? AttributedString(markdown: s, options: options) { return Text(a) }
        return Text(s)
    }

    static func parse(_ text: String) -> [Piece] {
        var out: [Piece] = []
        var para: [String] = []
        var code: [String]? = nil
        var lang = ""
        func flush() {
            if !para.isEmpty { out.append(.paragraph(para.joined(separator: "\n"))); para = [] }
        }
        for raw in text.components(separatedBy: "\n") {
            let line = raw
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if code != nil {
                if trimmed.hasPrefix("```") { out.append(.code(lang, code!.joined(separator: "\n"))); code = nil }
                else { code!.append(line) }
                continue
            }
            if trimmed.hasPrefix("```") { flush(); code = []; lang = String(trimmed.dropFirst(3)); continue }
            if trimmed.isEmpty { flush(); continue }
            if trimmed == "---" || trimmed == "***" { flush(); out.append(.rule); continue }
            if let m = trimmed.firstIndex(where: { $0 != "#" }), trimmed.hasPrefix("#"),
               trimmed[m] == " ", trimmed.distance(from: trimmed.startIndex, to: m) <= 6 {
                flush()
                out.append(.heading(trimmed.distance(from: trimmed.startIndex, to: m), String(trimmed[m...]).trimmingCharacters(in: .whitespaces)))
                continue
            }
            let indent = (line.prefix { $0 == " " }.count) / 2
            if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("+ ") {
                flush(); out.append(.bullet("•", indent, String(trimmed.dropFirst(2)))); continue
            }
            if let dot = trimmed.firstIndex(of: "."), trimmed[..<dot].allSatisfy(\.isNumber), !trimmed[..<dot].isEmpty,
               trimmed[trimmed.index(after: dot)...].hasPrefix(" ") {
                flush(); out.append(.bullet(String(trimmed[...dot]), indent, String(trimmed[trimmed.index(dot, offsetBy: 2)...]))); continue
            }
            if trimmed.hasPrefix(">") { flush(); out.append(.quote(String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces))); continue }
            if trimmed.hasPrefix("|") {
                // Tables keep their columns in a fixed-width font.
                if case .code("table", let prev)? = out.last, para.isEmpty {
                    out[out.count - 1] = .code("table", prev + "\n" + trimmed)
                } else { flush(); out.append(.code("table", trimmed)) }
                continue
            }
            para.append(line)
        }
        if let code { out.append(.code(lang, code.joined(separator: "\n"))) }
        flush()
        return out
    }
}
