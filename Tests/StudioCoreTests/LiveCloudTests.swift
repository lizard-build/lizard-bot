import XCTest
@testable import StudioCore

/// Runs only with LIZARD_TEST_KEY (a Lizard API key) and LIZARD_TEST_OUT (a file for the result):
/// the app's own cloud setup against the real Lizard. It creates or wakes the "Lizard Crew" sandbox.
final class LiveCloudTests: XCTestCase {
    func testEnsureMakesAWorkingSandbox() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let out = env["LIZARD_TEST_OUT"] else { throw XCTSkip("no output file") }
        let creds: LizardCredentials
        if let file = env["LIZARD_TEST_OAUTH"] {
            // An OAuth grant, marked expired so the first call refreshes it as the app would.
            let t = try JSONValue.parse(Data(contentsOf: URL(fileURLWithPath: file)))
            creds = LizardCredentials(kind: .oauth, accessToken: t["access_token"]?.string ?? "",
                                      refreshToken: t["refresh_token"]?.string, expiresAt: Date(timeIntervalSinceNow: -10))
        } else if let key = env["LIZARD_TEST_KEY"] {
            creds = LizardCredentials(kind: .apiKey, accessToken: key)
        } else { throw XCTSkip("no key") }
        let auth = LizardAuth(credentials: creds) { c in
            if let file = env["LIZARD_TEST_OAUTH"], let c {
                let saved: JSONValue = ["access_token": .string(c.accessToken), "refresh_token": .string(c.refreshToken ?? "")]
                try? saved.encoded().write(to: URL(fileURLWithPath: file))
            }
        }
        let stateFile = URL(fileURLWithPath: out + ".state.json")
        let saved = (try? JSONDecoder().decode(CloudState.self, from: Data(contentsOf: stateFile))) ?? CloudState()
        let cloud = CloudSetup(api: LizardAPI(auth: auth), state: saved) { s in
            try? JSONEncoder().encode(s).write(to: stateFile)
        }
        cloud.hostVersion = env["LIZARD_TEST_HOST_VERSION"] ?? "dev"
        let started = Date()
        let url = try await cloud.ensure { print("PROGRESS", $0) }
        print("ENSURE took", Int(Date().timeIntervalSince(started)), "s; sandbox", cloud.state.sandboxId ?? "?", "host", cloud.state.hostVersion ?? "?")
        try url.absoluteString.write(toFile: out, atomically: true, encoding: .utf8)
        XCTAssertEqual(url.path, "/bot")
        XCTAssertNotNil(cloud.state.bridgeKey)
        let me = try await cloud.api.call("GET", "/api/auth/me")
        print("SIGNED IN AS", me["username"]?.string ?? "?", "kind", await auth.current?.kind.rawValue ?? "?")
    }
    /// With LIZARD_TEST_KEY and LIZARD_TEST_IMAGE: which image a new sandbox would start from for
    /// this account, and (with LIZARD_TEST_SCRIPT_OUT) the setup script for that sandbox, to run by hand.
    func testBestImage() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let key = env["LIZARD_TEST_KEY"], env["LIZARD_TEST_IMAGE"] != nil else { throw XCTSkip("no key") }
        let auth = LizardAuth(credentials: LizardCredentials(kind: .apiKey, accessToken: key)) { _ in }
        let cloud = CloudSetup(api: LizardAPI(auth: auth), state: CloudState()) { _ in }
        let image = try await cloud.bestImage()
        print("BEST IMAGE", JSONValue.object(image).jsonText())
        XCTAssertFalse(image.isEmpty)
        if let file = env["LIZARD_TEST_SCRIPT_OUT"] {
            let script = CloudSetup.setupScript(sandbox: env["LIZARD_TEST_SANDBOX"] ?? "test", version: env["LIZARD_TEST_HOST_VERSION"] ?? "dev",
                                                api: LizardAuth.base.absoluteString)
            try script.write(toFile: file, atomically: true, encoding: .utf8)
        }
    }
}
