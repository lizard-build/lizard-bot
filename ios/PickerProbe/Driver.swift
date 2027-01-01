import XCTest

/// Takes gestures from the test server (sim.mjs) and makes them with real touches.
final class Driver: XCTestCase {
    let base = "http://127.0.0.1:18930"
    func http(_ path: String, _ body: [String: Any]? = nil) -> [String: Any]? {
        var r = URLRequest(url: URL(string: base + path)!)
        r.timeoutInterval = 40
        if let body { r.httpMethod = "POST"; r.httpBody = try? JSONSerialization.data(withJSONObject: body) }
        let done = DispatchSemaphore(value: 0)
        var out: [String: Any]?
        URLSession.shared.dataTask(with: r) { d, _, _ in
            out = d.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            done.signal()
        }.resume()
        done.wait()
        return out
    }
    func testDrive() {
        continueAfterFailure = true
        let app = XCUIApplication()
        app.launchEnvironment["LIZARD_BOT_SITE"] = base
        app.launch()
        var misses = 0
        while misses < 120 {
            guard let a = http("/__act/next") else { misses += 1; sleep(1); continue }
            misses = 0
            guard let op = a["op"] as? String else { continue }
            if op == "quit" { return }
            func n(_ k: String) -> CGFloat { CGFloat((a[k] as? NSNumber)?.doubleValue ?? 0) }
            func at(_ x: String, _ y: String) -> XCUICoordinate {
                app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: n(x), dy: n(y)))
            }
            switch op {
            case "tap": at("x", "y").tap()
            case "type": app.typeText(a["text"] as? String ?? "")
            case "drag": at("x", "y").press(forDuration: 0.02, thenDragTo: at("x2", "y2"), withVelocity: XCUIGestureVelocity(n("v")), thenHoldForDuration: TimeInterval(n("hold")))
            case "label": let e = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", a["text"] as? String ?? "")).firstMatch; _ = e.waitForExistence(timeout: 15); if e.exists { e.tap() }
            case "home": XCUIDevice.shared.press(.home)
            case "front": app.activate()
            default: break
            }
            _ = http("/__act/done", ["id": a["id"] ?? 0, "keyboard": app.keyboards.count, "kbHeight": Double(app.keyboards.firstMatch.exists ? app.keyboards.firstMatch.frame.height : 0)])
        }
    }
}
