import UIKit
import UserNotifications

struct Failure: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

/// Apple's notifications for the page (Web/pwa/app.js builds the subscription from this).
@MainActor
final class Pushes {
    static let shared = Pushes()
    private var waiting: [CheckedContinuation<Data, Error>] = []
    private let off = "pushesOff" // turned off in the app's settings, while iOS still allows them

    #if DEBUG
    private let environment = "development"
    #else
    private let environment = "production"
    #endif

    /// This phone's address and keys when notifications are on, else nil.
    func state() async -> [String: Any]? {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        guard settings.authorizationStatus == .authorized, !UserDefaults.standard.bool(forKey: off) else { return nil }
        return try? await subscription()
    }

    func enable() async throws -> [String: Any] {
        guard try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) else {
            throw Failure("Notifications are off for Lizard Crew. Turn them on in Settings → Notifications.")
        }
        UserDefaults.standard.set(false, forKey: off)
        return try await subscription()
    }

    func disable() {
        UserDefaults.standard.set(true, forKey: off)
        UIApplication.shared.unregisterForRemoteNotifications()
    }

    private func subscription() async throws -> [String: Any] {
        guard let keys = WebPushKeys.loadOrMake() else { throw Failure("The Keychain did not keep this phone's key. Try again.") }
        // Apple may give a new address after a restore or an update: ask each time, as it advises.
        let token = try await withCheckedThrowingContinuation { cont in
            waiting.append(cont)
            if waiting.count == 1 { UIApplication.shared.registerForRemoteNotifications() }
        }
        return ["token": token.map { String(format: "%02x", $0) }.joined(), "env": environment,
                "p256dh": keys.p256dh.base64URL, "auth": keys.auth.base64URL]
    }

    func registered(_ result: Result<Data, Error>) {
        let all = waiting
        waiting = []
        all.forEach { $0.resume(with: result) }
    }
}
