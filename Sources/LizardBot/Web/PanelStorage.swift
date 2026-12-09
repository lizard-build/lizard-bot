import Foundation
import Security

/// The panel's chrome.storage. "local" lives in panel-storage.json in Application Support, except
/// the Lizard sign-in (cloud.js's studioCloudAuth), which goes to the Keychain; "session" lasts
/// as long as the app runs, as Chrome's does for a browser session. On the user's Lizard Studio
/// cloud the panel keeps its chats and cloud state in a file of their own
/// (panel-storage-studio.json), so switching back finds Lizard Bot's cloud as it was.
@MainActor
final class PanelStorage {
    private(set) var local: [String: Any]
    private(set) var session: [String: Any] = [:]
    private let file: URL
    private let useKeychain: Bool
    private var saving = false
    static let secretKeys: Set<String> = ["studioCloudAuth"]

    init(folder: URL = Storage.folder, studio: Bool = false, keychain: Bool = !Storage.isTest) {
        file = folder.appendingPathComponent(studio ? "panel-storage-studio.json" : "panel-storage.json")
        useKeychain = keychain
        local = (try? JSONSerialization.jsonObject(with: Data(contentsOf: file))) as? [String: Any] ?? [:]
        if useKeychain {
            for key in Self.secretKeys {
                if let data = Keychain.read(key), let value = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) {
                    local[key] = value
                }
            }
        }
    }

    /// A storageSet from the page: values set (null for removed keys) and keys removed.
    func apply(area: String, values: [String: Any], removed: [String]) {
        if area == "session" {
            for key in removed { session.removeValue(forKey: key) }
            for (key, value) in values where !removed.contains(key) && !(value is NSNull) { session[key] = value }
            return
        }
        var secretsChanged = Set<String>()
        for key in removed {
            local.removeValue(forKey: key)
            if Self.secretKeys.contains(key) { secretsChanged.insert(key) }
        }
        for (key, value) in values where !removed.contains(key) && !(value is NSNull) {
            local[key] = value
            if Self.secretKeys.contains(key) { secretsChanged.insert(key) }
        }
        if useKeychain {
            for key in secretsChanged {
                if let value = local[key], let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]) {
                    Keychain.write(key, data)
                } else {
                    Keychain.write(key, nil)
                }
            }
        }
        scheduleSave()
    }

    /// Both areas as JSON for the page's first script.
    func snapshot() -> (local: String, session: String) {
        (Self.json(useKeychain ? local : local), Self.json(session))
    }

    static func json(_ value: Any) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]) else { return "{}" }
        return String(decoding: data, as: UTF8.self)
    }

    /// Writes at most every half second; a burst of patches becomes one write.
    private func scheduleSave() {
        guard !saving else { return }
        saving = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self, self.saving else { return }
            self.save()
        }
    }

    /// Writes now (before the panel moves to the other file).
    func save() {
        saving = false
        var copy = local
        if useKeychain { for key in Self.secretKeys { copy.removeValue(forKey: key) } }
        guard let data = try? JSONSerialization.data(withJSONObject: copy, options: [.sortedKeys]) else { return }
        try? data.write(to: file, options: [.atomic])
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
    }
}

/// Generic Keychain items of this app, one per name.
enum Keychain {
    private static let service = "build.lizard.bot.panel"

    static func read(_ name: String) -> Data? {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                    kSecAttrAccount as String: name, kSecReturnData as String: true]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess else { return nil }
        return item as? Data
    }

    static func write(_ name: String, _ data: Data?) {
        let base: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                   kSecAttrAccount as String: name]
        SecItemDelete(base as CFDictionary)
        guard let data else { return }
        var add = base
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(add as CFDictionary, nil)
    }
}
