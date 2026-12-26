import Foundation
import Security

/// The panel's chrome.storage. "local" lives in panel-storage.json in Application Support, except
/// the Lizard sign-in (cloud.js's studioCloudAuth), which goes to the Keychain; "session" lasts
/// as long as the app runs, as Chrome's does for a browser session.
@MainActor
final class PanelStorage {
    private(set) var local: [String: Any]
    private(set) var session: [String: Any] = [:]
    private let file: URL
    private let useKeychain: Bool
    private var saving = false
    /// The Lizard sign-in, and the sandbox proxy with its password (Web/bot/cloud-browser.js).
    static let secretKeys: Set<String> = ["studioCloudAuth", "lizardBotProxy"]

    /// Called on the main thread when the Lizard sign-in came out of the Keychain only after the
    /// page had started without it (macOS asked for the Mac's password): the page starts again.
    var onLateSecrets: (@MainActor () -> Void)?
    /// Keychain reads and writes, in order, off the main thread: macOS may ask for the Mac's
    /// password (a new build reading an item an older one made), and the app must not freeze
    /// while it asks; at launch it would leave a bouncing Dock icon and no window.
    nonisolated static let keychainQueue = DispatchQueue(label: "build.lizard.bot.keychain", qos: .userInitiated)
    nonisolated static let saveQueue = DispatchQueue(label: "build.lizard.bot.storage", qos: .utility)

    init(folder: URL = Storage.folder, keychain: Bool = !Storage.isTest) {
        file = folder.appendingPathComponent("panel-storage.json")
        useKeychain = keychain
        local = (try? JSONSerialization.jsonObject(with: Data(contentsOf: file))) as? [String: Any] ?? [:]
        if useKeychain { readSecrets() }
    }

    /// The secrets for the page's first script: waits a moment for the Keychain, no longer. When
    /// macOS asks first, the page starts signed out and again once the user answered.
    private func readSecrets() {
        let found = Found()
        let done = DispatchSemaphore(value: 0)
        let keys = Self.secretKeys.sorted()
        Self.keychainQueue.async {
            for key in keys { if let data = Keychain.read(key) { found.set(key, data) } }
            done.signal()
        }
        if done.wait(timeout: .now() + 1.5) == .success {
            merge(found.values, overwrite: true)
            LaunchLog.step("storage: Keychain read")
            return
        }
        LaunchLog.step("storage: the Keychain did not answer in 1.5 s")
        NSLog("[Lizard Crew] The Keychain asks for the Mac's password: starting without the Lizard sign-in for now")
        Self.keychainQueue.async { [weak self] in
            let values = found.values
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    LaunchLog.step("storage: Keychain answered late")
                    guard let self, self.merge(values, overwrite: false) else { return }
                    self.onLateSecrets?()
                }
            }
        }
    }

    /// Adds secrets read from the Keychain; a value the page has set since stays. Whether any came in.
    @discardableResult
    private func merge(_ values: [String: Data], overwrite: Bool) -> Bool {
        var any = false
        for (key, data) in values where overwrite || local[key] == nil {
            if let value = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) {
                local[key] = value
                any = true
            }
        }
        return any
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
                let data = local[key].flatMap { Self.jsonData($0) }
                Self.keychainQueue.async { Keychain.write(key, data) }
            }
        }
        scheduleSave()
    }

    /// Both areas as JSON for the page's first script.
    func snapshot() -> (local: String, session: String) {
        (Self.json(useKeychain ? local : local), Self.json(session))
    }

    static func json(_ value: Any) -> String {
        guard let data = jsonData(value) else { return "{}" }
        return String(decoding: data, as: UTF8.self)
    }

    /// JSONSerialization raises an exception (a crash, which `try?` does not catch) for what JSON
    /// cannot hold, such as NaN: such a value is left out instead.
    nonisolated static func jsonData(_ value: Any, sorted: Bool = false) -> Data? {
        let options: JSONSerialization.WritingOptions = sorted ? [.fragmentsAllowed, .sortedKeys] : [.fragmentsAllowed]
        guard JSONSerialization.isValidJSONObject([value]) else { return nil }
        return try? JSONSerialization.data(withJSONObject: value, options: options)
    }

    /// Writes at most every half second; a burst of patches becomes one write. The JSON is made
    /// and written off the main thread: a big store must not hold up the window.
    private func scheduleSave() {
        guard !saving else { return }
        saving = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self else { return }
            self.saving = false
            var copy = self.local
            if self.useKeychain { for key in Self.secretKeys { copy.removeValue(forKey: key) } }
            let file = self.file, store = copy
            Self.saveQueue.async {
                guard let data = Self.jsonData(store, sorted: true) else {
                    NSLog("[Lizard Crew] Storage not saved: it holds a value JSON cannot")
                    return
                }
                try? data.write(to: file, options: [.atomic])
                try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
            }
        }
    }
}

/// What the Keychain thread found (PanelStorage.readSecrets), read on the main thread.
private final class Found: @unchecked Sendable {
    private let lock = NSLock()
    private var map: [String: Data] = [:]
    func set(_ key: String, _ data: Data) { lock.lock(); map[key] = data; lock.unlock() }
    var values: [String: Data] { lock.lock(); defer { lock.unlock() }; return map }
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
