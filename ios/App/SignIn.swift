import AuthenticationServices
import Network
import UIKit

/// Sign in with Lizard, Google or GitHub, in the system's sign-in sheet: Google refuses to sign in
/// inside an app's own web view, and the sheet knows who is signed in in Safari.
///
/// Lizard sends the sign-in back to http://127.0.0.1:<port>/callback, the address Lizard Crew has
/// registered (as on the Mac). A listener here answers that one request with a redirect to
/// lizardbot://, which closes the sheet and carries the code.
@MainActor
final class SignIn: NSObject, ASWebAuthenticationPresentationContextProviding {
    static let port: UInt16 = 47789
    private nonisolated static let scheme = "lizardbot"
    private var session: ASWebAuthenticationSession?
    private var listener: NWListener?
    private var foreground: NSObjectProtocol?

    /// The redirect address with its code, or nil when the user closed the sheet.
    func run(_ url: URL) async -> String? {
        session?.cancel()
        listen()
        // iOS takes the port back when the app sleeps (a code from another app): open it again.
        foreground = NotificationCenter.default.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.listen() }
        }
        defer {
            listener?.cancel()
            listener = nil
            if let foreground { NotificationCenter.default.removeObserver(foreground) }
            session = nil
        }
        return await withCheckedContinuation { cont in
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: Self.scheme) { back, _ in
                cont.resume(returning: back?.query(percentEncoded: true).map { "http://127.0.0.1:\(Self.port)/callback?\($0)" })
            }
            session.presentationContextProvider = self
            self.session = session
            // When it cannot start, the session calls the handler with the error.
            session.start()
        }
    }

    private func listen() {
        listener?.cancel()
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: Self.port)!)
        params.allowLocalEndpointReuse = true
        listener = try? NWListener(using: params)
        listener?.newConnectionHandler = { conn in
            conn.start(queue: .global())
            conn.receive(minimumIncompleteLength: 1, maximumLength: 16384) { data, _, _, _ in
                let answer = Self.answer(String(decoding: data ?? Data(), as: UTF8.self))
                conn.send(content: Data(answer.utf8), completion: .contentProcessed { _ in conn.cancel() })
            }
        }
        listener?.start(queue: .global())
    }

    nonisolated static func answer(_ request: String) -> String {
        let parts = request.prefix { $0 != "\r\n" && $0 != "\n" }.split(separator: " ")
        guard parts.count > 1, parts[0] == "GET", parts[1].hasPrefix("/callback?") else {
            return "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        }
        return "HTTP/1.1 302 Found\r\nLocation: \(scheme)://callback?\(parts[1].dropFirst("/callback?".count))\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        Panel.shared.view.window ?? ASPresentationAnchor()
    }

    /// Whether a link is a sign-in on Lizard that comes back here: its authorize page, or Google's
    /// or GitHub's sign-in there, which goes on to it.
    static func isSignIn(_ url: URL) -> Bool {
        guard url.scheme == "https", url.host() == "lizard.build",
              let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return false }
        func value(_ name: String) -> String? { query.first { $0.name == name }?.value }
        if ["/api/auth/google", "/api/auth/github"].contains(url.path()) {
            guard let next = value("redirect"), next.hasPrefix("/oauth/authorize?"), let page = URL(string: "https://lizard.build" + next) else { return false }
            return isSignIn(page)
        }
        return url.path() == "/oauth/authorize" && value("redirect_uri") == "http://127.0.0.1:\(port)/callback"
    }
}
