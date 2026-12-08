import AppKit
import CoreText
import SwiftUI

/// Lizard's design system (lizard-client DESIGN.md): colors, Geist type, buttons, fields, the glow.
enum Theme {
    // Background, border and text are locked tokens.
    static let bgPrimary = Color(hex: 0x070707)
    static let bgSecondary = Color(hex: 0x141414)
    static let borderPrimary = Color(hex: 0x2E2E2E)
    static let borderSecondary = Color.white.opacity(0.08)
    static let textPrimary = Color(hex: 0xE9EDF4)
    static let textSecondary = Color(hex: 0x858B94)
    static let textTertiary = Color(hex: 0x5F646D)

    static let emerald = Color(hex: 0x10B981)
    static let emeraldHover = Color(hex: 0x059669)
    static let emeraldText = Color(hex: 0x34D399)
    static let gold = Color(hex: 0xD4A574)
    static let controlSecondary = Color(hex: 0x2E2E2E)
    static let controlSecondaryHover = Color(hex: 0x3B3B3B)
    static let hover = Color.white.opacity(0.06)
    static let fieldFill = Color.white.opacity(0.03)

    static let red = Color(hex: 0xEF4444)
    static let redText = Color(hex: 0xF87171)
    static let yellow = Color(hex: 0xF59E0B)
    static let yellowText = Color(hex: 0xFBBF24)
    static let blue = Color(hex: 0x3B82F6)

    /// Emerald to champagne gold, the one brand gradient. Use sparingly.
    static let gradient = LinearGradient(colors: [emerald, gold], startPoint: .topLeading, endPoint: .bottomTrailing)

    /// Geist ships in the app (Resources/Fonts); register it before the first view draws.
    static func registerFonts() {
        let folder = Bundle.main.resourceURL?.appendingPathComponent("Fonts")
        guard let folder, let files = try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) else { return }
        for url in files where url.pathExtension == "ttf" {
            CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
        }
    }

    static let logo: NSImage? = NSImage(named: "LizardLogo")
}

extension Color {
    init(hex: UInt32, opacity: Double = 1) {
        self.init(.sRGB, red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255,
                  blue: Double(hex & 0xFF) / 255, opacity: opacity)
    }
}

extension Font {
    /// Geist by weight (static faces, so the weight is exact).
    static func geist(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        let name: String
        switch weight {
        case .medium: name = "Geist-Medium"
        case .semibold: name = "Geist-SemiBold"
        case .bold, .heavy, .black: name = "Geist-Bold"
        default: name = "Geist-Regular"
        }
        return .custom(name, fixedSize: size)
    }

    static func geistMono(_ size: CGFloat = 13, _ weight: Font.Weight = .regular) -> Font {
        .custom(weight == .medium || weight == .semibold ? "GeistMono-Medium" : "GeistMono-Regular", fixedSize: size)
    }

    // Type tokens: size/leading and weight from DESIGN.md.
    static let body10 = geist(10, .medium)
    static let body12 = geist(12, .medium)
    static let title12 = geist(12, .semibold)
    static let body14 = geist(14)
    static let title14 = geist(14, .semibold)
    static let title24 = geist(24, .semibold)
    static let title32 = geist(32, .semibold)
}

// MARK: buttons

/// Primary (emerald), secondary (#2E2E2E), danger (red) and ghost buttons in the four sizes.
struct LizardButtonStyle: ButtonStyle {
    enum Kind { case primary, secondary, danger, ghost }
    enum Size { case mini, small, regular, large, field, provider }

    var kind: Kind = .secondary
    var size: Size = .regular
    var fullWidth = false

    func makeBody(configuration: Configuration) -> some View {
        LizardButtonBody(configuration: configuration, kind: kind, size: size, fullWidth: fullWidth)
    }
}

private struct LizardButtonBody: View {
    let configuration: ButtonStyleConfiguration
    let kind: LizardButtonStyle.Kind
    let size: LizardButtonStyle.Size
    let fullWidth: Bool
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false

    var body: some View {
        configuration.label
            .font(size == .mini || size == .small ? .geist(12, .semibold) : .geist(14, .semibold))
            .foregroundStyle(kind == .ghost ? (hovering ? Theme.textPrimary : Theme.textSecondary) : Theme.textPrimary)
            .lineLimit(1)
            .padding(.horizontal, padding)
            .frame(maxWidth: fullWidth ? .infinity : nil)
            .frame(height: height)
            .background(RoundedRectangle(cornerRadius: radius).fill(fill))
            .overlay(RoundedRectangle(cornerRadius: radius).strokeBorder(stroke, lineWidth: 1))
            .contentShape(RoundedRectangle(cornerRadius: radius))
            .opacity(enabled ? 1 : 0.5)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.15), value: hovering)
            .animation(.easeOut(duration: 0.1), value: configuration.isPressed)
            .onHover { hovering = enabled && $0 }
    }

    private var height: CGFloat {
        switch size { case .mini: return 24; case .small: return 32; case .regular: return 36; case .large: return 40; case .field: return 44; case .provider: return 52 }
    }
    private var padding: CGFloat {
        switch size { case .mini: return 8; case .small: return 12; case .regular: return 16; case .large, .field, .provider: return 24 }
    }
    private var radius: CGFloat { size == .mini ? 4 : 8 }

    private var active: Bool { hovering || configuration.isPressed }
    private var fill: Color {
        switch kind {
        case .primary: return active ? Theme.emerald : Theme.emerald.opacity(0.5)
        case .secondary: return active ? Theme.controlSecondaryHover : Theme.controlSecondary
        case .danger: return active ? Theme.red : Theme.red.opacity(0.5)
        case .ghost: return active ? Theme.hover : .clear
        }
    }
    private var stroke: Color {
        switch kind {
        case .primary: return Theme.emerald
        case .danger: return active ? .clear : Theme.red
        case .secondary, .ghost: return .clear
        }
    }
}

extension View {
    func lizardButton(_ kind: LizardButtonStyle.Kind = .secondary, _ size: LizardButtonStyle.Size = .regular, fullWidth: Bool = false) -> some View {
        buttonStyle(LizardButtonStyle(kind: kind, size: size, fullWidth: fullWidth))
    }
}

/// A text link: 13 px secondary, primary and underlined on hover.
struct LinkButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { LinkBody(configuration: configuration) }
}

private struct LinkBody: View {
    let configuration: ButtonStyleConfiguration
    @State private var hovering = false
    var body: some View {
        configuration.label
            .font(.geist(13))
            .foregroundStyle(hovering ? Theme.textPrimary : Theme.textSecondary)
            .underline(hovering)
            .onHover { hovering = $0 }
    }
}

// MARK: fields

/// The sign-in page's input: 44 px, faint fill, a border that turns emerald while focused.
struct LizardField: View {
    let placeholder: String
    @Binding var text: String
    var secure = false
    var height: CGFloat = 44
    var onSubmit: () -> Void = {}
    @FocusState private var focused: Bool

    var body: some View {
        Group {
            if secure { SecureField("", text: $text, prompt: prompt) } else { TextField("", text: $text, prompt: prompt) }
        }
        .textFieldStyle(.plain)
        .font(.body14)
        .foregroundStyle(Theme.textPrimary)
        .focused($focused)
        .onSubmit(onSubmit)
        .padding(.horizontal, 12)
        .frame(height: height)
        .background(RoundedRectangle(cornerRadius: 8).fill(Theme.fieldFill))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(focused ? Theme.emerald.opacity(0.6) : Theme.borderSecondary))
    }

    private var prompt: Text { Text(placeholder).foregroundColor(Theme.textTertiary) }
}

/// A form label: Body 12, secondary.
struct FieldLabel: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View { Text(text).font(.body12).foregroundStyle(Theme.textSecondary) }
}

// MARK: badges and cards

enum Tone {
    case emerald, red, yellow, blue, neutral

    var fill: Color {
        switch self {
        case .emerald: return Theme.emerald.opacity(0.12)
        case .red: return Theme.red.opacity(0.12)
        case .yellow: return Theme.yellow.opacity(0.12)
        case .blue: return Theme.blue.opacity(0.12)
        case .neutral: return Theme.bgSecondary
        }
    }
    var text: Color {
        switch self {
        case .emerald: return Theme.emeraldText
        case .red: return Theme.redText
        case .yellow: return Theme.yellowText
        case .blue: return Color(hex: 0x60A5FA)
        case .neutral: return Theme.textSecondary
        }
    }
    var border: Color {
        switch self {
        case .emerald: return Theme.emerald.opacity(0.2)
        case .red: return Theme.red.opacity(0.3)
        case .yellow: return Theme.yellow.opacity(0.3)
        case .blue: return Theme.blue.opacity(0.3)
        case .neutral: return Theme.borderPrimary
        }
    }
}

struct Badge: View {
    let text: String
    var tone: Tone = .emerald
    var body: some View {
        Text(text).font(.geist(11, .medium)).foregroundStyle(tone.text)
            .padding(.horizontal, 8).frame(height: 20)
            .background(Capsule().fill(tone.fill))
    }
}

/// The gradient card: emerald to gold at 12 % and 8 %, a faint emerald border.
struct GradientCardBackground: View {
    var radius: CGFloat = 12
    var body: some View {
        RoundedRectangle(cornerRadius: radius)
            .fill(LinearGradient(colors: [Theme.emerald.opacity(0.12), Theme.gold.opacity(0.08)], startPoint: .topLeading, endPoint: .bottomTrailing))
            .overlay(RoundedRectangle(cornerRadius: radius).strokeBorder(Theme.emerald.opacity(0.2)))
    }
}

// MARK: the glow and the logo

/// The soft emerald-to-gold glow along the bottom edge of the sign-in page.
struct WaveGlow: View {
    var height: CGFloat = 400
    var opacity: Double = 0.29

    var body: some View {
        // Tuned against lizard.build/login at the same window size: SwiftUI's blur spreads less
        // than CSS blur(120px), and the gold half below the edge bleeds up more.
        GeometryReader { g in
            Capsule()
                .fill(LinearGradient(stops: [.init(color: Theme.emerald, location: 0), .init(color: Theme.emerald, location: 0.2),
                                             .init(color: Theme.gold, location: 1)], startPoint: .top, endPoint: .bottom))
                .frame(width: g.size.width, height: height)
                .blur(radius: 160)
                .opacity(opacity)
                .position(x: g.size.width / 2, y: g.size.height)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// The lizard mark and the "lizard" wordmark, as on lizard.build.
struct LizardWordmark: View {
    var size: CGFloat = 32
    var body: some View {
        HStack(spacing: 3) {
            LizardMark(size: size)
            Text("lizard").font(.geist(size * 0.75, .bold)).tracking(-0.2)
                .foregroundStyle(Theme.textPrimary.opacity(0.9))
        }
        .accessibilityLabel("Lizard")
    }
}

struct LizardMark: View {
    var size: CGFloat = 16
    var body: some View {
        if let logo = Theme.logo {
            Image(nsImage: logo).resizable().interpolation(.high).aspectRatio(contentMode: .fit).frame(width: size, height: size)
        } else {
            Image(systemName: "lizard.fill").font(.system(size: size * 0.8)).foregroundStyle(Theme.emerald).frame(width: size, height: size)
        }
    }
}
