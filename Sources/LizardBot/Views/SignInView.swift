import SwiftUI
import StudioCore

/// Laid out like lizard.build's sign-in page: mark and wordmark, a heading, the buttons, the glow.
struct SignInView: View {
    @EnvironmentObject var model: AppModel
    @State private var useKey = false
    @State private var key = ""

    var body: some View {
        ZStack {
            Theme.bgPrimary.ignoresSafeArea()
            WaveGlow().ignoresSafeArea()
            VStack(spacing: 0) {
                LizardWordmark(size: 32).padding(.bottom, 32)
                Text(useKey ? "Sign in with an API key" : "Sign in to Lizard Bot")
                    .font(.geist(30, .medium)).tracking(-0.4)
                    .foregroundStyle(Theme.textPrimary)
                    .multilineTextAlignment(.center)
                    .padding(.bottom, 12)
                Text("Claude Code in your Lizard Studio cloud, with hands on this Mac and its Chrome.")
                    .font(.body14).foregroundStyle(Theme.textSecondary)
                    .multilineTextAlignment(.center)
                    .padding(.bottom, 40)

                if let error = model.signInError {
                    Text(error)
                        .font(.body14).foregroundStyle(Theme.textPrimary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 16).padding(.vertical, 12)
                        .background(RoundedRectangle(cornerRadius: 8).fill(Theme.red.opacity(0.1)))
                        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.red.opacity(0.3)))
                        .padding(.bottom, 24)
                }

                if model.signingIn {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("Finish signing in in your browser…").font(.body14).foregroundStyle(Theme.textSecondary)
                    }
                    .frame(height: 44)
                } else if useKey {
                    VStack(alignment: .leading, spacing: 12) {
                        VStack(alignment: .leading, spacing: 6) {
                            FieldLabel("API key")
                            LizardField(placeholder: "liz_…", text: $key, secure: true) { model.signIn(apiKey: key) }
                        }
                        Button("Sign in") { model.signIn(apiKey: key) }
                            .lizardButton(.primary, .field, fullWidth: true)
                            .keyboardShortcut(.defaultAction)
                            .disabled(key.trimmingCharacters(in: .whitespaces).isEmpty)
                        HStack {
                            Button("Back") { useKey = false; model.signInError = nil }.buttonStyle(LinkButtonStyle())
                            Spacer()
                            Link("Make a key on lizard.build", destination: URL(string: "https://lizard.build/settings/account-api-keys")!)
                                .font(.geist(13)).foregroundStyle(Theme.textSecondary)
                        }
                    }
                } else {
                    VStack(spacing: 12) {
                        Button { model.signInWithLizard() } label: {
                            HStack(spacing: 10) {
                                LizardMark(size: 18)
                                Text("Sign in with Lizard")
                            }
                        }
                        .lizardButton(.secondary, .provider, fullWidth: true)
                        .keyboardShortcut(.defaultAction)
                        Button("Use an API key instead") { useKey = true; model.signInError = nil }
                            .buttonStyle(LinkButtonStyle())
                            .padding(.top, 4)
                    }
                }
            }
            .frame(maxWidth: 460)
            .padding(.horizontal, 24)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
