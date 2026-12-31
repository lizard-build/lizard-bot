import AppKit
import Network
import StudioCore
import WebKit

/// The window shows the web app's site (Web/pwa, the same page as on a phone or in a browser)
/// and gives it what only the app can (window.__botMac, read by Web/pwa/app.js): storage, the
/// Lizard sign-in's redirect, the browser and Mac tools, notifications and the Dock badge.
/// The bridge exists for the site's own address only, in the main frame: a page from anywhere
/// else (a link, a frame) gets neither the script nor answers.
@MainActor
final class WebPanel: NSObject, ObservableObject {
    static let shared = WebPanel()

    /// The site: LIZARD_BOT_SITE, a test's local copy, or the web app's address.
    static let site: URL = {
        let env = ProcessInfo.processInfo.environment
        if let text = env["LIZARD_BOT_SITE"] ?? PanelTest.siteFromEnvironment(), let url = URL(string: text) { return url }
        return URL(string: "https://lizard-bot-os711.onlizard.com")!
    }()
    static var home: URL { site.appendingPathComponent("src/panel/panel.html") }
    private static func port(_ scheme: String?, _ port: Int?) -> Int { port ?? (scheme == "https" ? 443 : 80) }
    /// Whether a frame's origin is the site's.
    static func isSite(_ origin: WKSecurityOrigin) -> Bool {
        origin.protocol == site.scheme && origin.host == site.host
            && port(origin.protocol, origin.port == 0 ? nil : origin.port) == port(site.scheme, site.port)
    }
    static func isSite(_ url: URL) -> Bool {
        url.scheme == site.scheme && url.host == site.host && port(url.scheme, url.port) == port(site.scheme, site.port)
    }

    let webView: WKWebView
    let storage = PanelStorage()
    let settings = AppSettings()
    lazy var device = DeviceGate(settings: settings)
    /// What the menu bar shows.
    @Published private(set) var running = 0
    @Published private(set) var cloudPhase = ""
    private var oauthPort: UInt16 = OAuthLoopback.ports[0]
    private let test = PanelTest.fromEnvironment()
    private var retry: DispatchWorkItem?
    private var pageLoadedOnce = false

    private override init() {
        LaunchLog.step("panel: storage read")
        let config = WKWebViewConfiguration()
        // The panel keeps a few view settings of its own in localStorage (the chat list's width).
        config.websiteDataStore = .default()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        // The page holds the connection to the cloud and answers Claude's Mac tools: it keeps
        // running at full speed with the window closed (Background).
        config.preferences.inactiveSchedulingPolicy = .none
        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1080, height: 760), configuration: config)
        LaunchLog.step("panel: web view made")
        super.init()
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "bot")
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        if #available(macOS 13.3, *) { webView.isInspectable = true }
        installScripts()
        load()
        LaunchLog.step("panel: page loading")
        // macOS asked for the Mac's password before the sign-in came out of the Keychain: the
        // page started signed out, and starts again with it.
        storage.onLateSecrets = { [weak self] in self?.reload() }
    }

    private func load() {
        retry?.cancel()
        webView.load(URLRequest(url: Self.home))
    }

    /// The first scripts of every load of the panel: the bridge with storage as it is now.
    private func installScripts() {
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        oauthPort = OAuthLoopback.freePort() ?? OAuthLoopback.ports[0]
        let (local, session) = storage.snapshot()
        // Only on the site: the navigation policy keeps the main frame there, this checks again,
        // and the message handler answers the site's main frame only.
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"
        let boot = """
        if (location.origin === new URL(\(Self.js(Self.site.absoluteString))).origin) {
          Object.defineProperty(window, "__botMac", { value: Object.freeze({
            version: \(Self.js(version)),
            oauthPort: \(oauthPort),
            settings: true, // the ops macControl and openSettings (Web/pwa/settings.inc.js)
            mic: true, // the app may record (Web/pwa/dictation.inc.js)
            providers: true, // openURL knows Google's and GitHub's sign-in (Web/pwa/first-run/real.js)
            storage: { local: \(local), session: \(session) },
            call(op, payload) { return window.webkit.messageHandlers.bot.postMessage({ op, payload: payload === undefined ? null : payload }); },
          }) });
        }
        """
        controller.addUserScript(WKUserScript(source: boot, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        if let extra = test?.script {
            controller.addUserScript(WKUserScript(source: "if (window.__botMac) {\n" + extra + "\n}", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
    }

    /// Tells the host whether the user sees this window (the page's clientState, Web/pwa/app.js):
    /// a reply that lands while it is closed or behind other apps goes to the phone as a push.
    func visibilityChanged() {
        let on = NSApp.isActive && (MainWindow.window?.isVisible ?? false)
        webView.evaluateJavaScript("window.__botMacVisible?.(\(on))", completionHandler: nil)
    }

    func newChat() {
        webView.evaluateJavaScript("document.getElementById('new-chat-btn')?.click()", completionHandler: nil)
    }

    func reload() {
        installScripts()
        load()
    }

    /// No site (offline, the server away): a plain page, and the site again every few seconds.
    fileprivate func failed(_ error: Error) {
        let code = (error as NSError).code
        if code == NSURLErrorCancelled || code == 102 /* frame load interrupted: a download */ { return }
        let html = """
        <!DOCTYPE html><meta charset="utf-8"><meta name="color-scheme" content="dark light">
        <body style="font:14px -apple-system,system-ui;display:flex;flex-direction:column;align-items:center;justify-content:center;height:90vh;color:#999;gap:8px">
        <b style="font-size:17px;color:CanvasText">Lizard Crew can't reach its site</b>
        <span>Check the internet connection. Trying again…</span></body>
        """
        webView.loadHTMLString(html, baseURL: nil)
        let work = DispatchWorkItem { [weak self] in self?.reload() }
        retry = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 5, execute: work)
    }

    static func js(_ s: String) -> String { PanelStorage.json(s) }

    // MARK: the page's calls

    fileprivate func handle(_ op: String, _ payload: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        switch op {
        case "storageSet":
            storage.apply(area: payload["area"] as? String ?? "local", values: payload["values"] as? [String: Any] ?? [:],
                          removed: payload["removed"] as? [String] ?? [])
            reply(true, nil)
        case "openURL":
            openURL(payload, reply: reply)
        case "chromeTabs":
            reply([Any](), nil)
        case "browserOp":
            let op = payload["op"] as? String ?? ""
            device.run(op: op, args: Self.value(payload["args"]), session: payload["session"] as? String ?? "") { r in
                reply(["ok": r.ok, "data": r.data.map(Self.object) ?? NSNull(), "error": r.error ?? NSNull()] as [String: Any], nil)
            }
        case "macControl": // read only: the page can't change what agents may do here
            reply(settings.macControl.label, nil)
        case "openSettings":
            MainWindow.showSettings()
            reply(true, nil)
        case "setupScript":
            let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"
            reply(CloudSetup.setupScript(sandbox: payload["sandbox"] as? String ?? "", version: test?.hostVersion ?? version,
                                         api: payload["api"] as? String ?? "https://lizard.build"), nil)
        case "activity":
            running = payload["running"] as? Int ?? 0
            let unread = payload["unread"] as? Int ?? 0
            NSApp.dockTile.badgeLabel = running > 0 ? String(running) : unread > 0 ? "•" : nil
            reply(true, nil)
        case "cloudState":
            cloudPhase = ((payload["status"] as? [String: Any])?["phase"] as? String) ?? cloudPhase
            reply(true, nil)
        case "turnDone":
            if !NSApp.isActive, settings.notifyWhenDone {
                Notifier.post(title: payload["title"] as? String ?? "Lizard Crew", body: "Claude finished.", id: "done-\(payload["id"] as? String ?? "")")
            }
            reply(true, nil)
        case "testShot":
            guard let test else { reply(nil, "Not a test run"); return }
            test.shot(webView, name: payload["name"] as? String ?? "shot") { reply(true, nil) }
        case "testDone":
            guard let test else { reply(nil, "Not a test run"); return }
            reply(true, nil)
            test.finish(payload)
        default:
            reply(nil, "Unknown op \(op)")
        }
    }

    /// The port a Lizard sign-in comes back to: lizard.build/oauth/authorize, or Google's or
    /// GitHub's sign-in there, which goes on to it (`redirect`).
    private static func signInPort(_ url: URL) -> Int? {
        func query(_ url: URL, _ name: String) -> String? {
            URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == name }?.value
        }
        guard url.scheme == "https", url.host == "lizard.build" else { return nil }
        if ["/api/auth/google", "/api/auth/github"].contains(url.path) {
            guard let next = query(url, "redirect"), next.hasPrefix("/oauth/authorize?"), let page = URL(string: "https://lizard.build" + next) else { return nil }
            return signInPort(page)
        }
        guard url.path == "/oauth/authorize", let back = query(url, "redirect_uri").flatMap(URL.init(string:)), back.host == "127.0.0.1" else { return nil }
        return back.port
    }

    /// Links open in the default browser. The Lizard sign-in (cloud.js opens a "tab" on it) comes
    /// back to a one-shot listener on 127.0.0.1, which hands the redirect to the page as that
    /// tab's new address.
    private func openURL(_ payload: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        guard let text = payload["url"] as? String, let url = URL(string: text), ["http", "https", "mailto"].contains(url.scheme ?? "") else {
            reply(nil, "Not a link")
            return
        }
        let tabId = payload["tabId"] as? Int ?? 0
        guard let port = Self.signInPort(url) else {
            NSWorkspace.shared.open(url)
            reply(true, nil)
            return
        }
        Task { @MainActor in
            let listener: NWListener
            do { listener = try await OAuthLoopback.listen(port: UInt16(port)) }
            catch { reply(nil, (error as? LizardError)?.message ?? error.localizedDescription); return }
            NSWorkspace.shared.open(url)
            reply(true, nil)
            do {
                let target = try await OAuthLoopback.waitForCallback(listener)
                listener.cancel()
                NSApp.activate(ignoringOtherApps: true)
                webView.evaluateJavaScript("window.__bot.tabUpdated(\(tabId), \(Self.js("http://127.0.0.1:\(port)" + target)))", completionHandler: nil)
            } catch {
                listener.cancel()
                webView.evaluateJavaScript("window.__bot.tabRemoved(\(tabId))", completionHandler: nil)
            }
        }
    }

    // MARK: JSON between the page and StudioCore

    static func value(_ any: Any?) -> JSONValue {
        guard let any, !(any is NSNull), JSONSerialization.isValidJSONObject([any]),
              let data = try? JSONSerialization.data(withJSONObject: [any]), let v = try? JSONValue.parse(data) else { return .null }
        return v.array?.first ?? .null
    }

    static func object(_ value: JSONValue) -> Any {
        guard let data = try? JSONSerialization.jsonObject(with: Data(value.jsonText().utf8), options: [.fragmentsAllowed]) else { return NSNull() }
        return data
    }
}

extension WebPanel: WKScriptMessageHandlerWithReply {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, Self.isSite(message.frameInfo.securityOrigin) else {
            replyHandler(nil, "Not Lizard Crew's page")
            return
        }
        let body = message.body as? [String: Any] ?? [:]
        var answered = false
        handle(body["op"] as? String ?? "", body["payload"] as? [String: Any] ?? [:]) { value, error in
            guard !answered else { return }
            answered = true
            replyHandler(value, error)
        }
    }
}

extension WebPanel: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if action.shouldPerformDownload { decisionHandler(.download); return }
        let main = action.targetFrame?.isMainFrame ?? true
        if Self.isSite(url) {
            // A reload (the panel's Retry, a sandbox change) gets the bridge with storage as it is now.
            if main, webView.url != nil { installScripts() }
            decisionHandler(.allow)
            return
        }
        // about: this app's offline page (about:blank) and empty frames.
        if url.scheme == "about" { decisionHandler(.allow); return }
        // The site's own blob: and data: pages (its file viewer, frames). A frame inside the site
        // may show another page: no bridge there. (sourceFrame is nil for the app's own loads.)
        let source: WKFrameInfo? = action.sourceFrame as WKFrameInfo?
        let fromSite = source.map { Self.isSite($0.securityOrigin) } ?? false
        if fromSite, ["blob", "data"].contains(url.scheme ?? "") || (!main && ["https", "http"].contains(url.scheme ?? "")) {
            decisionHandler(.allow)
            return
        }
        NSWorkspace.shared.open(url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if !pageLoadedOnce { pageLoadedOnce = true; LaunchLog.step("panel: page loaded") }
        visibilityChanged()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        reload()
    }
}

extension WebPanel: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first!
        let base = (suggestedFilename as NSString).deletingPathExtension, ext = (suggestedFilename as NSString).pathExtension
        var url = folder.appendingPathComponent(suggestedFilename)
        var n = 1
        while FileManager.default.fileExists(atPath: url.path) {
            n += 1
            url = folder.appendingPathComponent(ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)")
        }
        completionHandler(url)
    }

    func downloadDidFinish(_ download: WKDownload) {}
}

extension WebPanel: WKUIDelegate {
    /// Dictation. macOS asks the user itself, once.
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(type == .microphone && frame.isMainFrame && Self.isSite(origin) ? .grant : .deny)
    }

    /// window.open and target=_blank: the default browser.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { NSWorkspace.shared.open(url) }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.runModal()
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        completionHandler(alert.runModal() == .alertFirstButtonReturn ? field.stringValue : nil)
    }

    /// The composer's file input: attachments.
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        completionHandler(panel.runModal() == .OK ? panel.urls : nil)
    }
}
