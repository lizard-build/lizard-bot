import UIKit
import UserNotifications

@main
final class AppDelegate: UIResponder, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        Pushes.shared.registered(.success(token))
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Pushes.shared.registered(.failure(error))
    }

    /// The chats are on screen: the page itself shows what changed.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions { [] }

    @MainActor
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard let chat = response.notification.request.content.userInfo["chat"] as? String else { return }
        Panel.shared.open(chat: chat)
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var background = UIBackgroundTaskIdentifier.invalid

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.backgroundColor = .black
        window.rootViewController = Panel.shared
        window.makeKeyAndVisible()
        self.window = window
        if let item = options.shortcutItem { run(item) }
    }

    func windowScene(_ scene: UIWindowScene, performActionFor item: UIApplicationShortcutItem, completionHandler: @escaping (Bool) -> Void) {
        completionHandler(run(item))
    }

    @discardableResult
    private func run(_ item: UIApplicationShortcutItem) -> Bool {
        guard item.type == "new-chat" else { return false }
        Panel.shared.newChat()
        return true
    }

    /// The seconds iOS gives after the app leaves the screen: the page tells the host it is hidden
    /// (so a reply comes as a push), sends what is on its way and loads a new build that is ready.
    func sceneDidEnterBackground(_ scene: UIScene) {
        endBackground()
        background = UIApplication.shared.beginBackgroundTask { [weak self] in self?.endBackground() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in self?.endBackground() }
        Panel.shared.storage.saveNow()
    }

    func sceneWillEnterForeground(_ scene: UIScene) { endBackground() }

    private func endBackground() {
        guard background != .invalid else { return }
        UIApplication.shared.endBackgroundTask(background)
        background = .invalid
    }
}
