import CryptoKit
import XCTest
@testable import LizardBot

final class WebPushTests: XCTestCase {
    private func d(_ text: String) -> Data {
        let s = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        return Data(base64Encoded: s + String(repeating: "=", count: (4 - s.count % 4) % 4))!
    }

    /// RFC 8291, section 5: the message host/src/push.rs is tested against.
    func testRFC8291() throws {
        let keys = WebPushKeys(secret: try .init(rawRepresentation: d("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94")), auth: d("BTBZMqHH6r4Tts7J_aSIgg"))
        XCTAssertEqual(keys.p256dh.base64URL, "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4")
        let message = d("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8")
            + d("8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ")
        XCTAssertEqual(String(decoding: try keys.decrypt(message), as: UTF8.self), "When I grow up, I want to be a watermelon")
        XCTAssertThrowsError(try keys.decrypt(message.dropLast()))
        XCTAssertThrowsError(try keys.decrypt(Data(count: 30)))
        XCTAssertThrowsError(try WebPushKeys().decrypt(message))
    }
}

final class SignInTests: XCTestCase {
    func testRedirect() {
        XCTAssertTrue(SignIn.answer("GET /callback?code=a%2Bb&state=s HTTP/1.1\r\nHost: x\r\n\r\n").contains("\r\nLocation: lizardbot://callback?code=a%2Bb&state=s\r\n"))
        XCTAssertTrue(SignIn.answer("GET /favicon.ico HTTP/1.1\r\n\r\n").hasPrefix("HTTP/1.1 404"))
        XCTAssertTrue(SignIn.answer("").hasPrefix("HTTP/1.1 404"))
    }

    @MainActor func testKnowsASignIn() {
        let page = "/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A47789%2Fcallback"
        XCTAssertTrue(SignIn.isSignIn(URL(string: "https://lizard.build" + page)!))
        var google = URLComponents(string: "https://lizard.build/api/auth/google")!
        google.queryItems = [URLQueryItem(name: "redirect", value: page)]
        XCTAssertTrue(SignIn.isSignIn(google.url!))
        XCTAssertFalse(SignIn.isSignIn(URL(string: "https://lizard.build/docs")!))
        XCTAssertFalse(SignIn.isSignIn(URL(string: "https://evil.example" + page)!))
        XCTAssertFalse(SignIn.isSignIn(URL(string: "https://lizard.build/oauth/authorize?redirect_uri=https%3A%2F%2Fevil.example")!))
    }
}

final class StorageTests: XCTestCase {
    @MainActor func testKeepsValues() {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        let one = Storage(folder: folder)
        one.apply(area: "local", values: ["a": ["x": 1], "b": NSNull(), "c": 2], removed: ["c"])
        one.apply(area: "session", values: ["s": "t"], removed: [])
        XCTAssertEqual(one.session["s"] as? String, "t")
        one.saveNow()
        Storage.queue.sync {} // the write is done
        let two = Storage(folder: folder)
        XCTAssertEqual((two.local["a"] as? [String: Int])?["x"], 1)
        XCTAssertNil(two.local["b"])
        XCTAssertNil(two.local["c"])
        XCTAssertTrue(two.session.isEmpty)
    }

    @MainActor func testOnlyTheSite() {
        XCTAssertTrue(Panel.isSite(URL(string: "https://lizard-bot-os711.onlizard.com/src/panel/panel.html")!))
        XCTAssertFalse(Panel.isSite(URL(string: "https://lizard-bot-os711.onlizard.com.evil.example/")!))
        XCTAssertFalse(Panel.isSite(URL(string: "http://lizard-bot-os711.onlizard.com/")!))
    }
}

final class KeyboardTests: XCTestCase {
    @MainActor func testHeight() {
        let screen = CGRect(x: 0, y: 0, width: 402, height: 874)
        XCTAssertEqual(Panel.keyboardHeight(CGRect(x: 0, y: 538, width: 402, height: 336), in: screen), 336)
        XCTAssertEqual(Panel.keyboardHeight(CGRect(x: 0, y: 874, width: 402, height: 336), in: screen), 0)
        XCTAssertEqual(Panel.keyboardHeight(.zero, in: screen), 0)
        XCTAssertEqual(Panel.keyboardHeight(CGRect(x: 0, y: 0, width: 402, height: 0), in: screen), 0)
    }
}
