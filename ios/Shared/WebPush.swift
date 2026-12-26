import CryptoKit
import Foundation

/// The phone's side of the host's Web Push (host/src/push.rs): the keys a push is encrypted for,
/// and its decryption (RFC 8291, aes128gcm of RFC 8188). The host, in the user's sandbox, is the
/// only one that writes these messages and this phone the only one that reads them: the relay
/// and Apple carry bytes they cannot open.
struct WebPushKeys {
    let secret: P256.KeyAgreement.PrivateKey
    let auth: Data

    var p256dh: Data { secret.publicKey.x963Representation }

    init(secret: P256.KeyAgreement.PrivateKey, auth: Data) {
        self.secret = secret
        self.auth = auth
    }

    init() {
        self.init(secret: P256.KeyAgreement.PrivateKey(), auth: SymmetricKey(size: .bits128).withUnsafeBytes { Data($0) })
    }

    private static let name = "webpush"

    static func load() -> WebPushKeys? {
        guard let data = Keychain.read(name, shared: true), data.count == 48,
              let secret = try? P256.KeyAgreement.PrivateKey(rawRepresentation: data.prefix(32)) else { return nil }
        return WebPushKeys(secret: secret, auth: Data(data.suffix(16)))
    }

    static func loadOrMake() -> WebPushKeys? {
        if let keys = load() { return keys }
        let keys = WebPushKeys()
        return Keychain.write(name, keys.secret.rawRepresentation + keys.auth, shared: true) ? keys : nil
    }

    static func forget() { Keychain.write(name, nil, shared: true) }

    enum Bad: Error { case message }

    func decrypt(_ message: Data) throws -> Data {
        let body = Data(message) // indices from 0
        guard body.count > 21 else { throw Bad.message }
        let idLength = Int(body[20])
        // The salt, the record size, the sender's key, then one record: its tag and a delimiter at least.
        guard idLength == 65, body.count > 21 + idLength + 16 else { throw Bad.message }
        let salt = body[0..<16], sender = body[21..<21 + idLength], sealed = body[(21 + idLength)...]
        let senderKey = try P256.KeyAgreement.PublicKey(x963Representation: sender)
        let shared = try secret.sharedSecretFromKeyAgreement(with: senderKey)
        let ikm = shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: auth,
                                                 sharedInfo: Data("WebPush: info\0".utf8) + p256dh + sender, outputByteCount: 32)
        let key = HKDF<SHA256>.deriveKey(inputKeyMaterial: ikm, salt: salt, info: Data("Content-Encoding: aes128gcm\0".utf8), outputByteCount: 16)
        let nonce = HKDF<SHA256>.deriveKey(inputKeyMaterial: ikm, salt: salt, info: Data("Content-Encoding: nonce\0".utf8), outputByteCount: 12)
            .withUnsafeBytes { Data($0) }
        let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: nonce), ciphertext: sealed.dropLast(16), tag: sealed.suffix(16))
        var plain = try AES.GCM.open(box, using: key)
        while plain.last == 0 { plain.removeLast() } // padding
        guard plain.popLast() == 2 else { throw Bad.message } // 2: the last record
        return plain
    }
}

extension Data {
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}
