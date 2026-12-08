import AppKit
import SwiftUI
import UniformTypeIdentifiers
import StudioCore

struct Composer: View {
    @EnvironmentObject var model: AppModel
    let chat: Chat
    @State private var images: [ImageAttachment] = []
    @State private var previews: [NSImage] = []
    @FocusState private var focused: Bool

    private var text: Binding<String> {
        Binding(get: { model.drafts[chat.id] ?? "" }, set: { model.drafts[chat.id] = $0 })
    }

    var body: some View {
        VStack(spacing: 8) {
            if !previews.isEmpty {
                ScrollView(.horizontal) {
                    HStack {
                        ForEach(Array(previews.enumerated()), id: \.offset) { i, img in
                            Image(nsImage: img).resizable().scaledToFill().frame(width: 56, height: 56)
                                .clipShape(RoundedRectangle(cornerRadius: 8))
                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.borderPrimary))
                                .overlay(alignment: .topTrailing) {
                                    Button { images.remove(at: i); previews.remove(at: i) } label: {
                                        Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.textPrimary, Theme.controlSecondary)
                                    }
                                    .buttonStyle(.plain).offset(x: 5, y: -5)
                                }
                        }
                    }
                    .padding(.top, 6)
                }
            }
            HStack(alignment: .bottom, spacing: 8) {
                Menu {
                    Button("Attach image…", action: pickImage)
                    Button("Capture part of the screen", action: captureScreen)
                } label: {
                    Image(systemName: "plus").font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Theme.textSecondary)
                        .frame(width: 28, height: 28)
                        .background(RoundedRectangle(cornerRadius: 8).fill(Theme.controlSecondary))
                }
                .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
                .help("Attach an image")

                TextField("", text: text, prompt: Text(chat.running ? "Add to the queue…" : "Message Claude").foregroundColor(Theme.textTertiary), axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(.body14)
                    .foregroundStyle(Theme.textPrimary)
                    .lineLimit(1...12)
                    .focused($focused)
                    .onSubmit(send)
                    .onPasteCommand(of: [.png, .tiff, .jpeg, .fileURL]) { providers in load(providers) }
                    .padding(.vertical, 5)

                if chat.running {
                    Button { model.client.stop(chat) } label: {
                        Image(systemName: "stop.fill").font(.system(size: 10)).foregroundStyle(Theme.textPrimary)
                            .frame(width: 28, height: 28)
                            .background(RoundedRectangle(cornerRadius: 8).fill(Theme.controlSecondary))
                    }
                    .buttonStyle(.plain)
                    .help("Stop (⌘.)").keyboardShortcut(".", modifiers: .command)
                }
                Button(action: send) {
                    Image(systemName: "arrow.up").font(.system(size: 13, weight: .bold)).frame(width: 28, height: 28)
                }
                .buttonStyle(SendButtonStyle())
                .disabled(text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && images.isEmpty)
                .help("Send (Return)")
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 12).fill(Theme.bgSecondary))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(focused ? Theme.emerald.opacity(0.6) : Theme.borderPrimary))
            if !chat.queued.isEmpty {
                Text("\(chat.queued.count) queued — sent when Claude finishes").font(.body12).foregroundStyle(Theme.textTertiary)
            }
        }
        .frame(maxWidth: 820)
        .padding(.horizontal, 24).padding(.bottom, 16).padding(.top, 6)
        .frame(maxWidth: .infinity)
        .onDrop(of: [.image, .fileURL], isTargeted: nil) { providers in load(providers); return true }
        .onAppear { focused = true }
    }

    private func send() {
        let t = text.wrappedValue
        guard !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty else { return }
        model.send(t, images: images, in: chat)
        images = []
        previews = []
    }

    private func add(_ image: NSImage) {
        guard let a = ImageCodec.attachment(image) else { return }
        images.append(a)
        previews.append(image)
    }

    private func load(_ providers: [NSItemProvider]) {
        for p in providers {
            if p.canLoadObject(ofClass: NSImage.self) {
                _ = p.loadObject(ofClass: NSImage.self) { obj, _ in
                    if let img = obj as? NSImage { DispatchQueue.main.async { add(img) } }
                }
            } else if p.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                _ = p.loadObject(ofClass: URL.self) { url, _ in
                    if let url, let img = NSImage(contentsOf: url) { DispatchQueue.main.async { add(img) } }
                }
            }
        }
    }

    private func pickImage() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.image]
        panel.allowsMultipleSelection = true
        if panel.runModal() == .OK {
            for url in panel.urls { if let img = NSImage(contentsOf: url) { add(img) } }
        }
    }

    private func captureScreen() {
        let path = NSTemporaryDirectory() + "lizard-capture-\(UUID().uuidString).png"
        Task {
            _ = await ProcessRunner.run("/usr/sbin/screencapture", ["-i", "-x", path], timeout: 120)
            if let img = NSImage(contentsOfFile: path) { add(img) }
            try? FileManager.default.removeItem(atPath: path)
        }
    }
}

enum ImageCodec {
    /// JPEG, longer edge at most 1568 px (what Claude reads without scaling it again).
    static func attachment(_ image: NSImage) -> ImageAttachment? {
        guard let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return nil }
        let scale = min(1, 1568 / CGFloat(max(cg.width, cg.height)))
        let w = Int(CGFloat(cg.width) * scale), h = Int(CGFloat(cg.height) * scale)
        guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        ctx.interpolationQuality = .high
        ctx.setFillColor(NSColor.white.cgColor)
        ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
        guard let scaled = ctx.makeImage(),
              let data = NSBitmapImageRep(cgImage: scaled).representation(using: .jpeg, properties: [.compressionFactor: 0.85]) else { return nil }
        return ImageAttachment(mediaType: "image/jpeg", base64: data.base64EncodedString())
    }
}

/// The send arrow: the primary button's emerald, in a 28 px square.
struct SendButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { SendBody(configuration: configuration) }
}

private struct SendBody: View {
    let configuration: ButtonStyleConfiguration
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false
    var body: some View {
        configuration.label
            .foregroundStyle(.white)
            .background(RoundedRectangle(cornerRadius: 8).fill(hovering || configuration.isPressed ? Theme.emerald : Theme.emerald.opacity(0.5)))
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.emerald))
            .opacity(enabled ? 1 : 0.4)
            .scaleEffect(configuration.isPressed ? 0.95 : 1)
            .onHover { hovering = enabled && $0 }
    }
}
