import Foundation

/// The page's chrome.storage, as the Mac app keeps it (Sources/LizardBot/Web/PanelStorage.swift):
/// "local" in a file, the Lizard sign-in and the proxy's password in the Keychain; "session" lasts
/// as long as the app runs.
@MainActor
final class Storage {
    private(set) var local: [String: Any]
    private(set) var session: [String: Any] = [:]
    private let file: URL
    private var saving = false
    private static let secrets: Set<String> = ["studioCloudAuth", "lizardBotProxy"]
    private nonisolated static let queue = DispatchQueue(label: "build.lizard.bot.storage", qos: .utility)

    init(folder: URL = .applicationSupportDirectory) {
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        file = folder.appendingPathComponent("panel-storage.json")
        let saved = (try? Data(contentsOf: file)).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        local = saved ?? [:]
        // iOS keeps an app's Keychain when the app is deleted: a new install starts signed out.
        for key in Self.secrets {
            if saved == nil { Keychain.write(key, nil) }
            else if let data = Keychain.read(key) { local[key] = try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed) }
        }
        if saved == nil { WebPushKeys.forget(); saveNow() }
    }

    /// A storageSet from the page: values set (null for removed keys) and keys removed.
    func apply(area: String, values: [String: Any], removed: [String]) {
        let set = values.filter { !removed.contains($0.key) && !($0.value is NSNull) }
        if area == "session" {
            removed.forEach { session[$0] = nil }
            session.merge(set) { $1 }
            return
        }
        removed.forEach { local[$0] = nil }
        local.merge(set) { $1 }
        for key in Self.secrets where removed.contains(key) || set[key] != nil {
            Keychain.write(key, local[key].flatMap(Self.data))
        }
        guard !saving else { return }
        saving = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in self?.saveNow() }
    }

    func saveNow() {
        saving = false
        let file = file, store = local.filter { !Self.secrets.contains($0.key) }
        Self.queue.async {
            guard let data = Self.data(store) else { return }
            // Readable after the first unlock: a push can start the app on a locked phone.
            try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
    }

    /// JSONSerialization raises an exception for what JSON cannot hold: such a value gives nil.
    nonisolated static func data(_ value: Any) -> Data? {
        JSONSerialization.isValidJSONObject([value]) ? try? JSONSerialization.data(withJSONObject: value, options: .fragmentsAllowed) : nil
    }

    nonisolated static func json(_ value: Any) -> String { data(value).map { String(decoding: $0, as: UTF8.self) } ?? "{}" }
}
