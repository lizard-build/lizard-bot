import Foundation

/// What this app remembers about its sandbox.
public struct CloudState: Codable, Equatable, Sendable {
    /// "lizard-bot" for state this app wrote; anything else (an older build that used the
    /// Lizard Studio sandbox) is dropped.
    public var owner: String?
    public var workspaceId: String?
    public var projectId: String?
    public var sandboxId: String?
    public var bridgeKey: String?
    public var hostname: String?
    public var portToken: String?
    public var hostVersion: String?
    public var size: String?

    public init() {}
}

/// Finds (or creates) the user's Lizard Crew sandbox, wakes it, installs and starts the host
/// (lizard-bot-host, built from host/ in this repository) and returns its WebSocket URL.
///
/// The sandbox has its own workspace and project, "Lizard Crew", so no teammate can run
/// commands in the box that reaches the user's Mac; a persistent volume, "bot-data", keeps
/// projects, Claude's sign-in and chats when the sandbox is replaced.
public final class CloudSetup: @unchecked Sendable {
    public static let owner = "lizard-bot"
    public static let name = "Lizard Crew"
    /// Accounts from before 2026-12-27 have the workspace and the project under the app's old name.
    static func isOurs(_ v: JSONValue) -> Bool { [name, "Lizard Bot"].contains(v["name"]?.string ?? "") }
    public static let volume = "bot-data"
    public static let region = "us-east-1"
    public static let port = 8790
    public static let releases = "https://github.com/lizard-build/lizard-crew/releases"
    /// The sandbox template (and snapshot name) with everything Lizard Crew needs baked in.
    public static let template = "lizard-bot"

    public let api: LizardAPI
    private let lock = NSLock()
    private var _state: CloudState
    private let save: @Sendable (CloudState) -> Void
    /// The host build to run: the app's own version ("dev" takes the latest release).
    public var hostVersion = "dev"
    /// Install the host again on the next ensure, even if the sandbox did not change.
    public var forceSetup = false

    public init(api: LizardAPI, state: CloudState, save: @escaping @Sendable (CloudState) -> Void) {
        self.api = api
        var s = state
        if s.owner != Self.owner {
            s = CloudState()
            s.owner = Self.owner
        }
        self._state = s
        self.save = save
    }

    public var state: CloudState { lock.withLock { _state } }

    private func update(_ change: (inout CloudState) -> Void) {
        let s = lock.withLock { () -> CloudState in change(&_state); return _state }
        save(s)
    }

    public func forget() {
        update { $0 = CloudState(); $0.owner = Self.owner }
    }

    // MARK: ensure

    public func ensure(progress: @escaping @Sendable (String) -> Void) async throws -> URL {
        var setup = false
        var sb = try await sandboxInfo(state.sandboxId)
        if sb == nil {
            progress("Finding your Lizard Crew sandbox…")
            sb = try await findSandbox()
            setup = true
        }
        if sb == nil {
            progress("Creating your Lizard Crew sandbox…")
            sb = try await createSandbox()
            setup = true
        }
        guard var box = sb, let id = box["id"]?.string else { throw LizardError("No sandbox.", code: "SANDBOX_GONE") }
        let status = box["status"]?.string ?? ""
        if ["paused", "pausing", "crashed"].contains(status) {
            progress("Waking the sandbox…")
            do { try await api.call("POST", "/api/sandboxes/\(id)/resume", body: .object([:]), timeout: 180) }
            catch let e as LizardError where e.status == 409 {}
            setup = true
        }
        box = try await waitRunning(id)
        if setup || forceSetup || state.bridgeKey == nil || state.hostVersion != hostVersion || hostVersion == "dev" {
            forceSetup = false
            progress("Starting the Lizard Crew host…")
            try await runSetup(id)
        }
        let exposed = (box["exposedPorts"]?.array ?? []).contains { ($0["port"]?.int ?? $0.int) == Self.port }
        if !exposed || state.hostname == nil {
            try await expose(id)
        } else if let token = box["accessToken"]?.string, token != state.portToken {
            update { $0.portToken = token }
        }
        // "Pause, never delete", two hours ahead: the host renews it when it has its own key.
        _ = try? await api.call("POST", "/api/sandboxes/\(id)/timeout", body: ["timeoutMs": 7_200_000, "onTimeout": "pause"], timeout: 30)
        return try bridgeURL()
    }

    public func bridgeURL() throws -> URL {
        let s = state
        guard let host = s.hostname, let key = s.bridgeKey else { throw LizardError("The sandbox is not set up.", code: "SETUP_FAILED") }
        var c = URLComponents()
        c.scheme = "wss"
        c.host = host
        c.path = "/bot"
        c.queryItems = [URLQueryItem(name: "k", value: key), URLQueryItem(name: "lizard_token", value: s.portToken ?? "")]
        guard let url = c.url else { throw LizardError("Bad sandbox address.", code: "SETUP_FAILED") }
        return url
    }

    // MARK: sandbox

    func sandboxInfo(_ id: String?) async throws -> JSONValue? {
        guard let id, !id.isEmpty else { return nil }
        do {
            let sb = try await api.call("GET", "/api/sandboxes/\(id)")
            let status = sb["status"]?.string ?? ""
            if !(sb["deletedAt"]?.isNull ?? true) || ["deleted", "stopped", "terminated", "failed"].contains(status) { return nil }
            return sb
        } catch let e as LizardError where e.status == 404 || e.status == 410 || e.status == 403 {
            return nil
        }
    }

    /// A sandbox this app made earlier: in project "Lizard Crew", newest first.
    func findSandbox() async throws -> JSONValue? {
        guard let project = try await findProject(create: false), let pid = project["id"]?.string else { return nil }
        let list = try await api.call("GET", "/api/projects/\(pid)/sandboxes").array ?? []
        let alive = list.filter { ["running", "pausing", "paused", "resuming", "crashed"].contains($0["status"]?.string ?? "") }
        let pick = alive.first { $0["template"]?.string == "claude" } ?? alive.first
        guard let id = pick?["id"]?.string else { return nil }
        update { $0.sandboxId = id; $0.bridgeKey = nil; $0.hostname = nil; $0.portToken = nil }
        return try await sandboxInfo(id)
    }

    func findProject(create: Bool) async throws -> JSONValue? {
        let workspaces = list(try await api.call("GET", "/api/workspaces"), key: "workspaces")
        var ws = workspaces.first { $0["id"]?.string == state.workspaceId && state.workspaceId != nil }
            ?? workspaces.first(where: Self.isOurs)
        if ws == nil {
            guard create else { return nil }
            ws = try await api.call("POST", "/api/workspaces", body: ["name": .string(Self.name)])
        }
        guard let wid = ws?["id"]?.string else { return nil }
        update { $0.workspaceId = wid }
        let projects = list(try await api.call("GET", "/api/projects"), key: "projects")
        var project = projects.first { $0["id"]?.string == state.projectId && state.projectId != nil }
            ?? projects.first { Self.isOurs($0) && ($0["workspaceId"]?.string ?? $0["workspace_id"]?.string) == wid }
        if project == nil {
            guard create else { return nil }
            project = try await api.call("POST", "/api/projects", body: ["name": .string(Self.name), "workspaceId": .string(wid)])
        }
        if let pid = project?["id"]?.string { update { $0.projectId = pid } }
        return project
    }

    private func list(_ v: JSONValue, key: String) -> [JSONValue] { v.array ?? v[key]?.array ?? [] }

    func createSandbox() async throws -> JSONValue? {
        guard let project = try await findProject(create: true), let pid = project["id"]?.string else {
            throw LizardError("Could not make the Lizard Crew project.", code: "SETUP_FAILED")
        }
        _ = try await api.call("POST", "/api/projects/\(pid)/volumes", body: [
            "name": .string(Self.volume), "sizeGb": 50, "getOrCreate": true, "region": .string(Self.region),
        ])
        let size = state.size ?? "medium"
        let image = try await bestImage()
        var body: [String: JSONValue] = [
            "projectId": .string(pid), "size": .string(size), "region": .string(Self.region),
            "timeoutMs": 7_200_000, "onTimeout": "pause", "volumeName": .string(Self.volume),
            "metadata": ["lizardBot": "host"],
            // The sandbox's own key lets the host pause it when idle and renew its lifetime.
            // Lizard gives one only to a sign-in that is not an OAuth app's.
            "withSessionKey": true,
        ]
        for (k, v) in image { body[k] = v }
        let deadline = Date().addingTimeInterval(7 * 60)
        while true {
            do {
                let sb = try await api.call("POST", "/api/sandboxes", body: .object(body), timeout: 180)
                update { $0.sandboxId = sb["id"]?.string; $0.bridgeKey = nil; $0.hostname = nil; $0.portToken = nil; $0.size = size }
                return sb
            } catch let e as LizardError {
                if e.code == "volume_attached", Date() < deadline { try await Task.sleep(nanoseconds: 15_000_000_000); continue }
                if e.code == "SESSION_REQUIRED", body["withSessionKey"] != nil {
                    // Signed in with Lizard: no session key. The app keeps the lifetime instead.
                    body["withSessionKey"] = nil
                    continue
                }
                if e.status == 402 { throw LizardError("Start Lizard Pro on lizard.build to create the Lizard Crew sandbox.", code: "NEEDS_PLAN", status: 402) }
                throw e
            }
        }
    }

    /// What the sandbox starts from: the platform's `lizard-bot` template (Chrome, Node, Python,
    /// Rust, the coding agents and this app's host), else a snapshot named `lizard-bot` that the
    /// account made of the same, else the `claude` template (the host is installed at setup).
    func bestImage() async throws -> [String: JSONValue] {
        let templates = (try? await api.call("GET", "/api/sandbox-templates?region=\(Self.region)"))?.array ?? []
        if templates.contains(where: { $0.string == Self.template }) { return ["template": .string(Self.template)] }
        let snapshots = (try? await api.call("GET", "/api/sandbox-snapshots"))?.array ?? []
        let mine = snapshots.filter {
            $0["name"]?.string == Self.template && $0["region"]?.string == Self.region
                && ["ready", "warming"].contains($0["status"]?.string ?? "")
        }
        if let snap = (mine.first { $0["accountWide"]?.bool == true } ?? mine.first)?["id"]?.string {
            return ["snapshotId": .string(snap)]
        }
        return ["template": "claude"]
    }

    func waitRunning(_ id: String) async throws -> JSONValue {
        let deadline = Date().addingTimeInterval(4 * 60)
        while true {
            guard let sb = try await sandboxInfo(id) else {
                update { $0.sandboxId = nil }
                throw LizardError("The sandbox is gone.", code: "SANDBOX_GONE")
            }
            let status = sb["status"]?.string ?? ""
            if status == "running" { return sb }
            if status == "crashed" || status == "failed" { throw LizardError("The sandbox did not start.", code: "SANDBOX_DEAD") }
            if Date() > deadline { throw LizardError("The sandbox is taking too long to start.", code: "SANDBOX_SLOW") }
            try await Task.sleep(nanoseconds: 2_000_000_000)
        }
    }

    /// Lizard's exec API: runs a bash script in the sandbox and returns its stdout.
    public func exec(_ id: String, _ script: String, timeout: Int = 300) async throws -> String {
        var r = try await api.call("POST", "/api/sandboxes/\(id)/exec",
                                   body: ["cmd": ["bash", "-c", .string(script)], "timeoutMs": .number(Double(timeout * 1000))],
                                   timeout: TimeInterval(timeout + 20))
        if let op = r["operationId"]?.string, r["exitCode"]?.int == nil {
            let deadline = Date().addingTimeInterval(TimeInterval(timeout + 30))
            while Date() < deadline {
                try await Task.sleep(nanoseconds: 2_000_000_000)
                let polled = try await api.call("GET", "/api/sandboxes/\(id)/exec-operations/\(op)")
                let result = polled["result"] ?? polled
                if result["exitCode"]?.int != nil || ["done", "failed"].contains(polled["status"]?.string ?? "") { r = result; break }
            }
        }
        let code = r["exitCode"]?.int ?? 0
        if code != 0 {
            let err = (r["stderr"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                .split(separator: "\n").suffix(3).joined(separator: " ")
            throw LizardError(err.isEmpty ? "Setup exited with code \(code)" : err, code: "SETUP_FAILED")
        }
        return r["stdout"]?.string ?? ""
    }

    /// Keeps the agent's state on the volume, installs this app's build of the host and starts
    /// it under a loop that restarts it. Safe to run again at any time.
    func runSetup(_ id: String) async throws {
        let out = try await exec(id, Self.setupScript(sandbox: id, version: hostVersion, api: LizardAuth.base.absoluteString), timeout: 300)
        guard let key = Self.match(out, "@@KEY@@([A-Za-z0-9_-]+)") else {
            throw LizardError("The sandbox didn't report its key.", code: "SETUP_FAILED")
        }
        let version = Self.match(out, "@@HOST@@(\\S+)")
        update { $0.bridgeKey = key; $0.hostVersion = version }
    }

    public static func setupScript(sandbox: String, version: String, api: String) -> String {
        let safeVersion = version.range(of: "^[0-9A-Za-z._-]+$", options: .regularExpression) != nil ? version : "dev"
        let url = safeVersion == "dev" ? "\(releases)/latest/download/lizard-bot-host-x86_64-linux"
            : "\(releases)/download/v\(safeVersion)/lizard-bot-host-x86_64-linux"
        return """
        set -e
        case '\(sandbox)' in ''|*[!A-Za-z0-9_.-]*) echo "bad sandbox id" >&2; exit 2 ;; esac
        [ -d /workspace ] || { echo "No /workspace: the volume is not attached" >&2; exit 3; }
        B=/workspace/.lizard-bot
        mkdir -p "$B/bin" "$B/state" "$B/home"
        chmod 700 "$B" "$B/state" "$B/home"
        # What a new sandbox would lose lives on the volume: Claude's sign-in, chats and settings.
        keep() {
          local home="$HOME/$1" vol="$B/home/$1"
          [ -L "$home" ] && [ "$(readlink "$home")" = "$vol" ] && return 0
          mkdir -p "$(dirname "$vol")" "$(dirname "$home")"
          if [ -e "$home" ] && [ ! -L "$home" ]; then if [ ! -e "$vol" ]; then mv "$home" "$vol"; else rm -rf "$home"; fi; fi
          if [ ! -e "$vol" ]; then if [ "$2" = dir ]; then mkdir -p "$vol"; else : > "$vol"; fi; fi
          rm -f "$home"; ln -s "$vol" "$home"
        }
        for d in .claude .config .ssh .local; do keep "$d" dir; done
        for f in .claude.json .gitconfig; do keep "$f" file; done
        # Kept only once the volume has them (moved in from Lizard Studio, say): toolchains, npm, shell history.
        for x in .cargo .rustup .npm .npmrc .bash_history .codex; do if [ -e "$B/home/$x" ]; then keep "$x" dir; fi; done
        node -e 'const fs=require("fs"),f=process.argv[1];let j={};try{j=JSON.parse(fs.readFileSync(f,"utf8")||"{}")}catch{}
          j.hasCompletedOnboarding=true;j.bypassPermissionsModeAccepted=true;j.projects=j.projects||{};
          j.projects["/workspace"]={...(j.projects["/workspace"]||{}),hasTrustDialogAccepted:true};
          fs.writeFileSync(f,JSON.stringify(j,null,2))' "$HOME/.claude.json" 2>/dev/null || true
        want='\(safeVersion)'
        have=$(cat "$B/bin/.version" 2>/dev/null || true)
        # The Mac app and the phone's web app (Web/pwa) share this host: never go back to an older one.
        older() { [ -z "$1" ] || [ "$1" = dev ] || { [ "$1" != "$2" ] && [ "$(printf '%s\\n%s\\n' "$1" "$2" | sort -V | head -1)" = "$1" ]; }; }
        # A host with turns running stays as it is: replacing it would stop them. A later connect updates it.
        busy() { curl -fsS -m 2 http://127.0.0.1:\(port)/health 2>/dev/null | grep -q '"busy":[1-9]'; }
        if [ ! -x "$B/bin/lizard-bot-host" ] || { { [ "$want" = dev ] || older "$have" "$want"; } && ! busy; }; then
          # The lizard-bot template carries a host; use it when it is this version.
          if [ "$want" != dev ] && [ "$(cat /usr/local/share/lizard-bot-host.version 2>/dev/null)" = "$want" ]; then
            cp /usr/local/bin/lizard-bot-host "$B/bin/lizard-bot-host.new"
          else
            curl -fsSL --retry 3 -m 180 '\(url)' -o "$B/bin/lizard-bot-host.new" \\
              || curl -fsSL --retry 3 -m 180 '\(releases)/latest/download/lizard-bot-host-x86_64-linux' -o "$B/bin/lizard-bot-host.new"
          fi
          chmod 755 "$B/bin/lizard-bot-host.new"
          mv "$B/bin/lizard-bot-host.new" "$B/bin/lizard-bot-host"
          echo "$want" > "$B/bin/.version"
          pkill -f "[l]izard-bot-host serve" || true
        fi
        [ -s "$B/state/key" ] || (umask 077; head -c 24 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\\n' > "$B/state/key")
        node -e 'const fs=require("fs"),f=process.argv[1];let j={};try{j=JSON.parse(fs.readFileSync(f,"utf8"))}catch{}
          j.sandboxId=process.argv[2];j.api=process.argv[3];if(!Number.isFinite(j.idleMinutes))j.idleMinutes=30;
          fs.writeFileSync(f,JSON.stringify(j),{mode:0o600})' "$B/state/config.json" '\(sandbox)' '\(api)'
        if ! pgrep -f "^lizard-bot-loop" >/dev/null 2>&1; then
          (cd /workspace; IS_SANDBOX=1 setsid nohup bash -c 'exec -a lizard-bot-loop bash -c "while true; do \\"\\$0\\" serve --port \(port) --state \\"\\$1\\"; sleep 2; done" "$0" "$1"' "$B/bin/lizard-bot-host" "$B/state" >>"$B/state/loop.out" 2>&1 </dev/null &)
        fi
        for i in $(seq 1 100); do curl -fsS -m 1 http://127.0.0.1:\(port)/health >/dev/null 2>&1 && break; sleep 0.1; done
        curl -fsS -m 2 http://127.0.0.1:\(port)/health >/dev/null || { echo "The Lizard Crew host did not start" >&2; tail -5 "$B/state/loop.out" >&2 || true; exit 4; }
        printf '@@HOST@@%s\\n' "$(cat "$B/bin/.version" 2>/dev/null || echo "$want")"
        printf '@@KEY@@%s\\n' "$(cat "$B/state/key")"
        """
    }

    func expose(_ id: String) async throws {
        let r = try await api.call("POST", "/api/sandboxes/\(id)/expose/\(Self.port)", body: .object([:]))
        let url = r["url"]?.string.flatMap(URL.init(string:))
        let hostname = r["hostname"]?.string ?? url?.host ?? "\(id)-\(Self.port).sandbox.\(Self.region).onlizard.com"
        var token = r["accessToken"]?.string
        if token == nil, let url, let c = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            token = c.queryItems?.first { $0.name == "lizard_token" }?.value
        }
        update { $0.hostname = hostname; $0.portToken = token }
    }

    static func match(_ text: String, _ pattern: String) -> String? {
        guard let re = try? NSRegularExpression(pattern: pattern),
              let m = re.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              m.numberOfRanges > 1, let r = Range(m.range(at: 1), in: text) else { return nil }
        return String(text[r])
    }
}
