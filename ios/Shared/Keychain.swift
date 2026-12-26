import Foundation
import Security

/// Keychain items of this app, one per name. `shared` ones are the notification extension's too.
/// They open after the phone's first unlock, so a push that lands on a locked phone can be read,
/// and never leave this phone (no backup, no iCloud).
enum Keychain {
    /// The Keychain group with the team's prefix, as signing filled it in. A build without a team
    /// (the simulator's) has no prefix and keeps to its own group.
    private static let group: String? = {
        let name = Bundle.main.object(forInfoDictionaryKey: "KeychainGroup") as? String ?? ""
        return name.isEmpty || name.hasPrefix("build.") ? nil : name
    }()

    private static func query(_ name: String, shared: Bool) -> [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                kSecAttrService as String: shared ? "build.lizard.bot.push" : "build.lizard.bot.panel",
                                kSecAttrAccount as String: name]
        if shared, let group { q[kSecAttrAccessGroup as String] = group }
        return q
    }

    static func read(_ name: String, shared: Bool = false) -> Data? {
        var q = query(name, shared: shared)
        q[kSecReturnData as String] = true
        var item: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess else { return nil }
        return item as? Data
    }

    /// nil removes the item. Whether the Keychain took it.
    @discardableResult
    static func write(_ name: String, _ data: Data?, shared: Bool = false) -> Bool {
        let q = query(name, shared: shared)
        guard let data else {
            let status = SecItemDelete(q as CFDictionary)
            return status == errSecSuccess || status == errSecItemNotFound
        }
        let values: [String: Any] = [kSecValueData as String: data,
                                     kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        let status = SecItemUpdate(q as CFDictionary, values as CFDictionary)
        if status != errSecItemNotFound { return status == errSecSuccess }
        return SecItemAdd(q.merging(values) { $1 } as CFDictionary, nil) == errSecSuccess
    }
}
