import XCTest

final class Probe: XCTestCase {
    func shot(_ name: String) { let p = XCUIScreen.main.screenshot().pngRepresentation; try? p.write(to: URL(filePath: "/tmp/probe-\(name).png")) }
    func say(_ t: String) { _ = try? String(contentsOf: URL(string: "http://127.0.0.1:18930/say?" + t.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)!, encoding: .utf8) }
    func testPick() {
        let app = XCUIApplication()
        app.launchEnvironment["LIZARD_BOT_SITE"] = "http://127.0.0.1:18930"
        app.launch(); sleep(6); shot("1-page")
        for round in 1...2 {
            say("TEST tap \(round)")
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 200, dy: 350)).tap(); sleep(3); shot("\(round)2-menu")
            let library = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Photo Library'")).firstMatch
            say("TEST menu has library \(library.waitForExistence(timeout: 5))")
            library.tap(); sleep(8); shot("\(round)3-library")
            let photo = app.images.matching(NSPredicate(format: "label BEGINSWITH 'Photo'")).firstMatch
            say("TEST photo \(photo.waitForExistence(timeout: 15))")
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 66, dy: 378)).tap()
            sleep(2); shot("\(round)4-picked")
            let add = app.buttons["Add"].firstMatch; say("TEST add \(add.exists) \(add.frame)"); app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: add.exists ? add.frame.midX : 365, dy: add.exists ? add.frame.midY : 105)).tap()
            sleep(1); shot("\(round)5-after1"); sleep(6); shot("\(round)6-after7")
        }
    }
}
