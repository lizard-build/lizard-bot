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

    func kill() { _ = try? String(contentsOf: URL(string: "http://127.0.0.1:18930/kill")!, encoding: .utf8) }
    func at(_ app: XCUIApplication, _ x: CGFloat, _ y: CGFloat) { app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y)).tap() }
    /// The page's process ends: with nothing over it, under the library, and right after a pick.
    func testKilled() {
        let app = XCUIApplication()
        app.launchEnvironment["LIZARD_BOT_SITE"] = "http://127.0.0.1:18930"
        app.launch(); sleep(5)
        say("TEST killed bare"); kill(); sleep(5); shot("k1-bare")
        at(app, 200, 350); sleep(3)
        app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Photo Library'")).firstMatch.tap(); sleep(6)
        say("TEST killed under library"); kill(); sleep(2); shot("k2-library-2s"); sleep(4); shot("k3-library-6s")
        at(app, 200, 350); sleep(3)
        app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Photo Library'")).firstMatch.tap(); sleep(6)
        at(app, 66, 378); sleep(1); at(app, 365, 105)
        say("TEST killed after pick"); kill(); sleep(2); shot("k4-pick-2s"); sleep(5); shot("k5-pick-7s")
    }
    /// The live site, signed out.
    func testLive() {
        let app = XCUIApplication()
        app.launch(); sleep(12); shot("s1-live")
        kill(); sleep(1); shot("s2-killed-1s"); sleep(3); shot("s3-killed-4s"); sleep(8); shot("s4-killed-12s")
    }
}
