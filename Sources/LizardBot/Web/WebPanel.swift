import AppKit
import Combine
import Network
import StudioCore
import WebKit

/// Lizard Studio's chat panel in a web view, with what Chrome gives it as an extension coming
/// from here (Web/bot/shim.js calls window.__botNative): storage, links, the Lizard sign-in's
/// redirect, and the browser and Mac tools.
@MainActor
final class WebPanel: NSObject, ObservableObject {
    static let shared = WebPanel()

    let webView: WKWebView
    private(set) var storage: PanelStorage
    let settings: AppSettings
    private var cloudSwitch: AnyCancellable?
    /// Each load of the panel's number: a call from a page already replaced (a late storageSet
    /// after a switch of cloud) must not land in the new page's storage.
    private var generation = 0
    lazy var device = DeviceGate(settings: settings)
    /// What the menu bar shows.
    @Published private(set) var running = 0
    @Published private(set) var cloudPhase = ""
    private var oauthPort: UInt16 = OAuthLoopback.ports[0]
    private let test = PanelTest.fromEnvironment()

    private override init() {
        let settings = AppSettings()
        self.settings = settings
        storage = PanelStorage(studio: settings.useStudioCloud)
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(PanelScheme(), forURLScheme: PanelScheme.scheme)
        // The panel keeps a few view settings of its own in localStorage (the chat list's width).
        config.websiteDataStore = .default()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1080, height: 760), configuration: config)
        super.init()
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "bot")
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        if #available(macOS 13.3, *) { webView.isInspectable = true }
        installScripts()
        webView.load(URLRequest(url: PanelScheme.home))
        // Settings → "Use my Lizard Studio cloud": the panel starts again on the other cloud,
        // with that cloud's chats and state.
        // @Published sends before the value changes: on the next run loop turn it has.
        cloudSwitch = settings.$useStudioCloud.dropFirst().removeDuplicates().receive(on: RunLoop.main).sink { [weak self] studio in
            MainActor.assumeIsolated { self?.switchCloud(studio: studio) }
        }
    }

    private func switchCloud(studio: Bool) {
        storage.save()
        storage = PanelStorage(studio: studio)
        running = 0
        cloudPhase = ""
        reload()
    }

    /// The first scripts of every load of the panel: the bridge with storage as it is now.
    private func installScripts() {
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        oauthPort = OAuthLoopback.freePort() ?? OAuthLoopback.ports[0]
        generation += 1
        let (local, session) = storage.snapshot()
        let boot = """
        window.__botVersion = \(Self.js(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"));
        window.__botOAuthPort = \(oauthPort);
        window.__botStudioCloud = \(settings.useStudioCloud);
        window.__botNative = {
          storage: { local: \(local), session: \(session) },
          call(op, payload) { return window.webkit.messageHandlers.bot.postMessage({ op, payload: payload === undefined ? null : payload, gen: \(generation) }); },
        };
        """
        controller.addUserScript(WKUserScript(source: boot, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        if let extra = test?.script {
            controller.addUserScript(WKUserScript(source: extra, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
    }

    func newChat() {
        webView.evaluateJavaScript("document.getElementById('new-chat-btn')?.click()", completionHandler: nil)
    }

    func reload() {
        installScripts()
        webView.load(URLRequest(url: PanelScheme.home))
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
        case "macApproved":
            device.preApprove(tool: payload["tool"] as? String ?? "", input: Self.value(payload["input"]),
                              always: payload["always"] as? Bool ?? false, session: payload["session"] as? String ?? "")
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
                Notifier.post(title: payload["title"] as? String ?? "Lizard Bot", body: "Claude finished.", id: "done-\(payload["id"] as? String ?? "")")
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

    /// Links open in the default browser. The Lizard sign-in (cloud.js opens a "tab" on
    /// lizard.build/oauth/authorize) comes back to a one-shot listener on 127.0.0.1, which
    /// hands the redirect to the page as that tab's new address.
    private func openURL(_ payload: [String: Any], reply: @escaping (Any?, String?) -> Void) {
        guard let text = payload["url"] as? String, let url = URL(string: text), ["http", "https", "mailto"].contains(url.scheme ?? "") else {
            reply(nil, "Not a link")
            return
        }
        let tabId = payload["tabId"] as? Int ?? 0
        let redirect = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "redirect_uri" }?.value
        guard url.host == "lizard.build", url.path == "/oauth/authorize", let back = redirect.flatMap(URL.init(string:)),
              back.host == "127.0.0.1", let port = back.port else {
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
        let body = message.body as? [String: Any] ?? [:]
        if let gen = body["gen"] as? Int, gen != generation { replyHandler(nil, "This page was replaced."); return }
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
        if url.scheme == PanelScheme.scheme || url.scheme == "blob" || url.scheme == "data" || url.scheme == "about" {
            // A reload (the panel's Retry) gets the bridge with storage as it is now.
            if action.targetFrame?.isMainFrame == true, action.navigationType == .reload || action.navigationType == .other,
               webView.url != nil { installScripts() }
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
