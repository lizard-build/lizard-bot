import XCTest

final class Probe: XCTestCase {
    func shot(_ name: String) { let p = XCUIScreen.main.screenshot().pngRepresentation; try? p.write(to: URL(filePath: "/tmp/probe-\(name).png")) }
    func say(_ t: String) { _ = try? String(contentsOf: URL(string: "http://127.0.0.1:18930/say?" + t.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)!, encoding: .utf8) }
    func testPick() {
        let app = XCUIApplication()
        app.launchEnvironment["LIZARD_BOT_SITE"] = "http://127.0.0.1:18930"
        app.launch(); XCTAssertTrue(app.webViews.textViews.firstMatch.waitForExistence(timeout: 90)); sleep(3)
        for round in 1...3 {
            if round > 1 { say("TEST field tapped"); at(app, 200, 120); sleep(3); shot("\(round)1-typing") }
            say("TEST round \(round): file"); at(app, 200, 350); sleep(3)
            let library = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Photo Library'")).firstMatch
            if !library.waitForExistence(timeout: 15) { at(app, 200, 350); _ = library.waitForExistence(timeout: 15) }
            library.tap(); sleep(8); shot("\(round)3-library")
            at(app, 66, 378); sleep(1); say("TEST pick"); at(app, 365, 105); sleep(6); shot("\(round)6-after")
        }
    }
    func kill() { _ = try? String(contentsOf: URL(string: "http://127.0.0.1:18930/kill")!, encoding: .utf8) }
    func at(_ app: XCUIApplication, _ x: CGFloat, _ y: CGFloat) { app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y)).tap() }
}
