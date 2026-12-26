import UserNotifications

/// Opens a push before iOS shows it: the relay sends the host's encrypted message as `wp`, with a
/// plain "A chat needs you" that stays when it cannot be read.
final class NotificationService: UNNotificationServiceExtension {
    private var deliver: ((UNNotificationContent) -> Void)?
    private var content: UNMutableNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler handler: @escaping (UNNotificationContent) -> Void) {
        let content = request.content.mutableCopy() as! UNMutableNotificationContent
        deliver = handler
        self.content = content
        if let text = content.userInfo["wp"] as? String, let message = Data(base64Encoded: text),
           let plain = try? WebPushKeys.load()?.decrypt(message),
           let note = try? JSONSerialization.jsonObject(with: plain) as? [String: Any] {
            if let title = note["title"] as? String, !title.isEmpty {
                // The host says "Lizard Bot – Claude" to every device; here the app has another name.
                content.title = title.replacingOccurrences(of: "Lizard Bot", with: "Lizard Crew")
            }
            if let body = note["body"] as? String { content.body = body }
            if let chat = note["chat"] as? String, !chat.isEmpty {
                content.threadIdentifier = chat
                content.userInfo["chat"] = chat
            }
        }
        content.userInfo["wp"] = nil
        handler(content)
        deliver = nil
    }

    override func serviceExtensionTimeWillExpire() {
        if let content { deliver?(content) }
    }
}
