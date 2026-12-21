//! The cloud browser: Camoufox on the sandbox's desktop, for every chat as the MCP server
//! `camoufox` (cloud_browser.py, Streamable HTTP on 127.0.0.1). Only where the sandbox has
//! Camoufox (the desktop-camoufox template): elsewhere chats have no such server.
//!
//! The host runs the server and starts it again if it stops; the server ends with the host.

use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;
use tokio::process::Command;

const SCRIPT: &str = include_str!("cloud_browser.py");
const PORT: u16 = 8793;
/// Where the template keeps Camoufox's browser.
const CAMOUFOX: &str = "/usr/local/share/camoufox";

/// Starts the server when this sandbox has Camoufox; answers its entry for claude's
/// --mcp-config (the token rides in that owner-only file, never on argv).
pub fn start(state: &Path) -> Option<Value> {
    if !Path::new(CAMOUFOX).is_dir() {
        return None;
    }
    let script = state.join("cloud_browser.py");
    if let Err(e) = std::fs::write(&script, SCRIPT) {
        crate::log!("cloud browser: can't write {}: {e}", script.display());
        return None;
    }
    let token = crate::daemon::random_hex(24);
    let log_path = state.join("cloud-browser.log");
    {
        let token = token.clone();
        tokio::spawn(async move {
            loop {
                let log = std::fs::OpenOptions::new().create(true).append(true).open(&log_path);
                let mut cmd = Command::new("python3");
                // -I: the script's folder is not on sys.path, so nothing there shadows a package.
                cmd.arg("-I").arg(&script).args(["--port", &PORT.to_string()])
                    .env("LIZARD_CAMOUFOX_TOKEN", &token)
                    .env("DISPLAY", ":1")
                    .stdin(std::process::Stdio::null())
                    .kill_on_drop(true);
                if let Ok(f) = log {
                    if let Ok(f2) = f.try_clone() { cmd.stdout(f2); }
                    cmd.stderr(f);
                }
                match cmd.spawn() {
                    Ok(mut child) => {
                        let status = child.wait().await;
                        crate::log!("cloud browser server stopped: {status:?}");
                    }
                    Err(e) => crate::log!("cloud browser server did not start: {e}"),
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        });
    }
    crate::log!("cloud browser on 127.0.0.1:{PORT}");
    Some(json!({
        "type": "http",
        "url": format!("http://127.0.0.1:{PORT}/mcp"),
        "headers": { "Authorization": format!("Bearer {token}") },
    }))
}

/// Waits until the server answers, or `most`: a claude that starts sooner has no cloud browser
/// until it ends.
pub async fn ready(most: Duration) {
    let _ = tokio::time::timeout(most, async {
        while tokio::net::TcpStream::connect(("127.0.0.1", PORT)).await.is_err() {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }).await;
}

/// The cloud browser's tools that only read, allowed without an ask where reads are.
pub const READS: [&str; 2] = ["snapshot", "screenshot"];
