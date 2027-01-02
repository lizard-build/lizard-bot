import SafariServices
import UIKit
import UserNotifications
import WebKit

/// The app's one screen: Lizard Crew's site (Web/pwa) in a web view, with what only an app can do
/// behind it (window.__botIOS, read by Web/pwa/app.js): storage, the sign-in sheet, Apple's
/// notifications, the badge. The site brings its own updates, so the app needs a new version only
/// when this bridge changes. It answers the site's own address in the main frame and nobody else.
final class Panel: UIViewController {
    static let shared = Panel()

    static let site: URL = {
        #if DEBUG
        if let text = ProcessInfo.processInfo.environment["LIZARD_BOT_SITE"], let url = URL(string: text) { return url }
        #endif
        return URL(string: "https://lizard-bot-os711.onlizard.com")!
    }()
    private static let page = site.appending(path: "src/panel/panel.html")

    let storage = Storage()
    private let signIn = SignIn()
    private let webView: WKWebView
    private let offline = UIStackView()
    private var retry: Task<Void, Never>?
    private var loaded = false
    private var chatToOpen: String?
    private var newChatToOpen = false
    private var downloads: [ObjectIdentifier: URL] = [:]

    private init() {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = [] // the sound when a chat is done
        webView = WKWebView(frame: .zero, configuration: config)
        super.init(nibName: nil, bundle: nil)
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "bot")
        webView.navigationDelegate = self
        webView.uiDelegate = self
    }

    required init?(coder: NSCoder) { fatalError("made in code") }

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        webView.isOpaque = false
        webView.backgroundColor = .black
        // The page lays itself out around the status bar, the home bar and the keyboard (phone.css).
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        webView.allowsLinkPreview = false
        #if DEBUG
        webView.isInspectable = true
        #endif
        webView.hideKeyboardBar()
        fill(with: webView)
        NotificationCenter.default.addObserver(self, selector: #selector(keyboardMoves), name: UIResponder.keyboardWillChangeFrameNotification, object: nil)

        let title = UILabel(), text = UILabel()
        title.text = "No connection"
        title.font = .preferredFont(forTextStyle: .headline)
        text.text = "Lizard Crew opens once you are online."
        text.font = .preferredFont(forTextStyle: .subheadline)
        text.textColor = .secondaryLabel
        let button = UIButton(configuration: .gray(), primaryAction: UIAction(title: "Try again") { [weak self] _ in self?.load() })
        [title, text, button].forEach(offline.addArrangedSubview)
        offline.axis = .vertical
        offline.alignment = .center
        offline.spacing = 8
        offline.setCustomSpacing(20, after: text)
        offline.isHidden = true
        offline.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(offline)
        NSLayoutConstraint.activate([offline.centerXAnchor.constraint(equalTo: view.centerXAnchor),
                                     offline.centerYAnchor.constraint(equalTo: view.centerYAnchor)])
        load()
    }

    private func fill(with child: UIView) {
        child.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(child)
        NSLayoutConstraint.activate([
            child.topAnchor.constraint(equalTo: view.topAnchor), child.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            child.leadingAnchor.constraint(equalTo: view.leadingAnchor), child.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
    }

    /// The keyboard starts to move: the page's composer goes with it (phone.js). A page hears of the
    /// keyboard from WebKit too late for that.
    @objc private func keyboardMoves(_ note: Notification) {
        guard loaded, let end = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect, let window = view.window else { return }
        let frame = view.convert(window.convert(end, from: window.screen.coordinateSpace), from: window)
        let height = Self.keyboardHeight(frame, in: view.bounds)
        js("window.__botKeyboard?.(\(Double(height)), \(Date().timeIntervalSince1970 * 1000))")
    }

    /// How much of the view the keyboard covers from below. iOS can give an empty frame at the top of
    /// the screen for a keyboard that is not there (the photo library closes): that is 0, not all of it.
    static func keyboardHeight(_ frame: CGRect, in bounds: CGRect) -> CGFloat {
        frame.isEmpty || frame.minY <= bounds.minY ? 0 : max(0, bounds.maxY - frame.minY)
    }

    private func load() {
        retry?.cancel()
        loaded = false
        installBridge()
        webView.load(URLRequest(url: Self.page))
    }

    /// The first script of every load: the bridge, with storage as it is now.
    private func installBridge() {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        controller.addUserScript(WKUserScript(source: """
        if (location.origin === new URL(\(Storage.json(Self.site.absoluteString))).origin) {
          Object.defineProperty(window, "__botIOS", { value: Object.freeze({
            version: \(Storage.json(version)),
            oauthPort: \(SignIn.port),
            providers: true,
            keyboard: true,
            storage: { local: \(Storage.json(storage.local)), session: \(Storage.json(storage.session)) },
            call(op, payload) { return window.webkit.messageHandlers.bot.postMessage({ op, payload: payload === undefined ? null : payload }); },
          }) });
        }
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    private func js(_ code: String) { webView.evaluateJavaScript(code, completionHandler: nil) }

    /// A notification's chat. The page waits for its list to have it.
    func open(chat: String) {
        guard loaded else { chatToOpen = chat; return }
        js("window.__botPhone?.openChat(\(Storage.json(chat)))")
    }

    func newChat() {
        guard loaded else { newChatToOpen = true; return }
        // The button is there once the panel has started.
        js("(function go(n) { const b = document.getElementById('new-chat-btn'); if (b) b.click(); else if (n) setTimeout(go, 200, n - 1); })(50)")
    }

    // MARK: the page's calls

    private func answer(_ op: String, _ payload: [String: Any]) async throws -> Any? {
        switch op {
        case "storageSet":
            storage.apply(area: payload["area"] as? String ?? "local", values: payload["values"] as? [String: Any] ?? [:],
                          removed: payload["removed"] as? [String] ?? [])
            return true
        case "openURL":
            guard let url = (payload["url"] as? String).flatMap(URL.init(string:)), ["https", "http", "mailto"].contains(url.scheme ?? "") else {
                throw Failure("Not a link")
            }
            guard SignIn.isSignIn(url) else { show(url); return true }
            let tab = payload["tabId"] as? Int ?? 0
            Task {
                if let back = await signIn.run(url) { js("window.__bot.tabUpdated(\(tab), \(Storage.json(back)))") }
                else { js("window.__bot.tabRemoved(\(tab))") }
            }
            return true
        case "activity":
            try? await UNUserNotificationCenter.current().setBadgeCount(payload["unread"] as? Int ?? 0)
            return true
        case "turnDone":
            if UIApplication.shared.applicationState == .active { UINotificationFeedbackGenerator().notificationOccurred(.success) }
            return true
        case "pushState": return await Pushes.shared.state()
        case "pushEnable": return try await Pushes.shared.enable()
        case "pushDisable": Pushes.shared.disable(); return true
        default: throw Failure("Unknown op \(op)")
        }
    }

    /// A link: its own app when it has one, else Safari over this app.
    private func show(_ url: URL) {
        guard ["https", "http"].contains(url.scheme ?? "") else { UIApplication.shared.open(url); return }
        UIApplication.shared.open(url, options: [.universalLinksOnly: true]) { [weak self] opened in
            guard !opened, let self else { return }
            let safari = SFSafariViewController(url: url)
            safari.preferredControlTintColor = .label
            top.present(safari, animated: true)
        }
    }

    private var top: UIViewController {
        var top: UIViewController = self
        while let next = top.presentedViewController, !next.isBeingDismissed { top = next }
        return top
    }
}

extension Panel: WKScriptMessageHandlerWithReply {
    private static func port(_ port: Int?, _ scheme: String?) -> Int { port.flatMap { $0 == 0 ? nil : $0 } ?? (scheme == "https" ? 443 : 80) }
    static func isSite(_ url: URL?) -> Bool {
        url?.scheme == site.scheme && url?.host() == site.host() && port(url?.port, url?.scheme) == port(site.port, site.scheme)
    }
    static func isSite(_ origin: WKSecurityOrigin) -> Bool {
        origin.protocol == site.scheme && origin.host == site.host() && port(origin.port, origin.protocol) == port(site.port, site.scheme)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard message.frameInfo.isMainFrame, Self.isSite(message.frameInfo.securityOrigin) else { return (nil, "Not this app's page") }
        let body = message.body as? [String: Any] ?? [:]
        do { return (try await answer(body["op"] as? String ?? "", body["payload"] as? [String: Any] ?? [:]) ?? NSNull(), nil) }
        catch { return (nil, error.localizedDescription) }
    }
}

extension Panel: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if action.shouldPerformDownload { return .download }
        let main = action.targetFrame?.isMainFrame ?? true
        if Self.isSite(url) {
            // The page loads itself again: the bridge gets storage as it is now.
            if main { loaded = false; installBridge() }
            return .allow
        }
        if url.scheme == "about" { return .allow }
        // The site's own file previews, and pages it shows in a frame. They get no bridge.
        if Self.isSite(action.sourceFrame.securityOrigin), ["blob", "data"].contains(url.scheme ?? "") || (!main && ["https", "http"].contains(url.scheme ?? "")) {
            return .allow
        }
        if main, ["https", "http", "mailto", "tel"].contains(url.scheme ?? "") { show(url) }
        return .cancel
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loaded = true
        offline.isHidden = true
        webView.isHidden = false
        if let chat = chatToOpen { chatToOpen = nil; open(chat: chat) }
        if newChatToOpen { newChatToOpen = false; newChat() }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let code = (error as NSError).code
        if code == NSURLErrorCancelled || code == 102 { return } // 102: it became a download
        webView.isHidden = true
        offline.isHidden = false
        retry?.cancel()
        retry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            if !Task.isCancelled { self?.load() }
        }
    }

    /// iOS took the page's memory (often while the app was away).
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { load() }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }
}

/// A file from a chat: the share sheet (Save to Files, AirDrop, another app).
extension Panel: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename name: String) async -> URL? {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appending(path: name)
        downloads[ObjectIdentifier(download)] = file
        return file
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        sheet.completionWithItemsHandler = { _, _, _, _ in try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        top.present(sheet, animated: true)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let file = downloads.removeValue(forKey: ObjectIdentifier(download)) { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        ask("The file did not download", error.localizedDescription, [("OK", .default, {})])
    }
}

extension Panel: WKUIDelegate {
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, ["https", "http", "mailto"].contains(url.scheme ?? "") { show(url) }
        return nil
    }

    private func ask(_ title: String?, _ message: String?, _ buttons: [(String, UIAlertAction.Style, () -> Void)]) {
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        for (name, style, run) in buttons { alert.addAction(UIAlertAction(title: name, style: style) { _ in run() }) }
        top.present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping () -> Void) {
        ask(nil, message, [("OK", .default, completionHandler)])
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        ask(nil, message, [("Cancel", .cancel, { completionHandler(false) }), ("OK", .default, { completionHandler(true) })])
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(frame.isMainFrame && Self.isSite(origin) ? .grant : .deny) // iOS asks the user itself, once
    }
}

private extension WKWebView {
    /// The bar with arrows and Done that iOS puts over the keyboard in web pages: a chat has no use
    /// for it. The view that takes the text gets a subclass that has none.
    func hideKeyboardBar() {
        guard let content = scrollView.subviews.first(where: { String(describing: type(of: $0)).hasPrefix("WKContent") }),
              let parent = object_getClass(content) else { return }
        let name = "LizardBotContentView"
        if let known = NSClassFromString(name) { object_setClass(content, known); return }
        guard let made = objc_allocateClassPair(parent, name, 0) else { return }
        let none: @convention(block) (AnyObject) -> UIView? = { _ in nil }
        class_addMethod(made, #selector(getter: UIResponder.inputAccessoryView), imp_implementationWithBlock(none), "@@:")
        objc_registerClassPair(made)
        object_setClass(content, made)
    }
}
