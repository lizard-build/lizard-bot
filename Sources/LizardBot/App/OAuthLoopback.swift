import AppKit
import Foundation
import Network
import StudioCore

/// Sign in with Lizard: OAuth with PKCE, the browser comes back to a one-shot listener on
/// 127.0.0.1. Lizard matches redirect URIs exactly, so the ports are fixed and listed in
/// Studio's client document (lizard-client public/studio/oauth/client.json).
enum OAuthLoopback {
    static let ports: [UInt16] = [47789, 47790, 47791]

    /// The first of the registered ports nothing listens on now.
    static func freePort() -> UInt16? {
        for port in ports {
            let fd = socket(AF_INET, SOCK_STREAM, 0)
            guard fd >= 0 else { continue }
            defer { close(fd) }
            var addr = sockaddr_in()
            addr.sin_family = sa_family_t(AF_INET)
            addr.sin_port = port.bigEndian
            addr.sin_addr.s_addr = inet_addr("127.0.0.1")
            let ok = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
            if ok == 0 { return port }
        }
        return nil
    }

    /// A listener on 127.0.0.1:port, ready.
    static func listen(port: UInt16) async throws -> NWListener {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!)
        params.allowLocalEndpointReuse = true
        guard let listener = try? NWListener(using: params) else {
            throw LizardError("Port \(port) is busy; close what uses it and try again.", code: "SIGNED_OUT")
        }
        let ready: Bool = await withCheckedContinuation { cont in
            let once = Once()
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready: if once.claim() { cont.resume(returning: true) }
                case .failed, .cancelled: if once.claim() { cont.resume(returning: false) }
                default: break
                }
            }
            listener.newConnectionHandler = { $0.cancel() }
            listener.start(queue: .global())
        }
        guard ready else {
            listener.cancel()
            throw LizardError("Port \(port) is busy; close what uses it and try again.", code: "SIGNED_OUT")
        }
        return listener
    }

    /// The first GET /callback: its path and query, after a page that says the tab can close.
    static func waitForCallback(_ listener: NWListener) async throws -> String {
        let once = Once()
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<String, Error>) in
            DispatchQueue.global().asyncAfter(deadline: .now() + 300) {
                if once.claim() { cont.resume(throwing: LizardError("Sign-in took too long. Try again.", code: "SIGNED_OUT")) }
            }
            listener.newConnectionHandler = { conn in
                conn.start(queue: .global())
                conn.receive(minimumIncompleteLength: 1, maximumLength: 16384) { data, _, _, _ in
                    let request = data.map { String(decoding: $0, as: UTF8.self) } ?? ""
                    let line = request.split(separator: "\r\n").first ?? ""
                    let parts = line.split(separator: " ")
                    let target = parts.count > 1 ? String(parts[1]) : "/"
                    guard target.hasPrefix("/callback") else {
                        conn.send(content: Data("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8),
                                  completion: .contentProcessed { _ in conn.cancel() })
                        return
                    }
                    // lizard.build's own sign-in look (Web/pwa/first-run); without the network only the picture is missing.
                    let site = "https://lizard-bot-os711.onlizard.com"
                    let body = """
                    <!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>Lizard Crew</title>
                    <style>
                    body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 14px/20px -apple-system, sans-serif; color: #858b94; background: linear-gradient(transparent 80%, #070707), url(\(site)/pwa/landing/assets/hero-waves-wide.webp) 50% 50%/cover no-repeat #070707; }
                    main { box-sizing: border-box; width: min(420px, 100vw - 40px); min-height: 240px; display: grid; place-content: center; padding: 28px; border-radius: 12px; text-align: center; background: radial-gradient(70% 150px at 12% 0, rgba(16,185,129,.34), rgba(16,185,129,0)), radial-gradient(70% 150px at 90% 0, rgba(212,165,116,.24), rgba(212,165,116,0)), #101312; box-shadow: 0 0 0 1px rgba(255,255,255,.1), 0 30px 70px rgba(0,0,0,.55); }
                    h1 { margin: 0 0 8px; font-size: 24px; line-height: 32px; font-weight: 600; letter-spacing: -.03em; color: #e9edf4; }
                    p { margin: 0; }
                    </style>
                    <main><h1>Signed in</h1><p>You can close this tab and go back to Lizard Crew.</p></main>
                    """
                    let response = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n" + body
                    conn.send(content: Data(response.utf8), completion: .contentProcessed { _ in conn.cancel() })
                    if once.claim() { cont.resume(returning: target) }
                }
            }
        }
    }
}

/// Lets exactly one of several callbacks resume a continuation.
private final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    func claim() -> Bool { lock.lock(); defer { lock.unlock() }; if done { return false }; done = true; return true }
}
