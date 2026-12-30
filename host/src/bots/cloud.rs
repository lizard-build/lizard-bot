//! What reaches a computer that sleeps: an alarm for its routines, an address for its webhooks.
//!
//! Lizard can't wake a paused sandbox at a time it is told later, but a sandbox made with a
//! schedule keeps it, and the schedule can be changed at any age. So the host makes a small one of
//! its own, once: asleep, but for the seconds in which it resumes this computer and starts the
//! host. Before each pause the host sets it to the next routine's time.
//!
//! A webhook's address is a small app on Lizard that sleeps between calls: it checks the
//! signature in the address, wakes this computer the same way and hands the call to the host.

use crate::log;
use crate::util::{home, now_ms, read_json, str_of};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Cloud {
    alarm: Option<Alarm>,
    relay: Option<Relay>,
    /// Why there is no alarm, or no address.
    pub alarm_error: Option<String>,
    pub relay_error: Option<String>,
    #[serde(skip)]
    making: bool,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Alarm { sandbox: String, schedule: String, rings: String, at: Option<u64> }

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Relay { app: String, url: String, secret: String, wakes: String }

fn text(v: &Value, k: &str) -> String { str_of(v, k).unwrap_or("").to_owned() }

impl Cloud {
    pub fn alarm_state(&self) -> &'static str {
        if self.alarm_error.is_some() { "off" } else if self.alarm.is_some() { "ok" } else { "none" }
    }

    /// A routine's webhook address, and how it stands: ok, making, off.
    pub fn hook(&self, bot: &str, routine: &str) -> (Option<String>, &'static str) {
        match &self.relay {
            Some(r) if !r.url.is_empty() => (Some(format!("{}/h/{bot}/{routine}/{}", r.url, sign(&r.secret, bot, routine))), "ok"),
            _ if self.making => (None, "making"),
            _ => (None, "off"),
        }
    }

    pub fn why(&self) -> String { self.relay_error.clone().unwrap_or_else(|| "it is not made yet.".into()) }
    pub fn has_relay(&self, sandbox: &str) -> bool { self.relay.as_ref().is_some_and(|r| !r.url.is_empty() && r.wakes == sandbox) }
    /// The addresses exist, but they wake a computer that has been replaced.
    pub fn stale(&self, sandbox: &str) -> bool { !sandbox.is_empty() && self.relay.as_ref().is_some_and(|r| r.wakes != sandbox) }
    /// The alarm and the address are asked for apart, and may come back in any order.
    pub fn take_alarm(&mut self, from: Cloud) { (self.alarm, self.alarm_error) = (from.alarm, from.alarm_error); }
    pub fn take_relay(&mut self, from: Cloud) { (self.relay, self.relay_error, self.making) = (from.relay, from.relay_error, false); }
    pub fn making(&mut self) { (self.making, self.relay_error) = (true, None); }
}

fn sign(secret: &str, bot: &str, routine: &str) -> String {
    use sha2::{Digest, Sha256};
    // HMAC-SHA256 by hand: the one place that needs it. The secret is 64 characters, one block.
    let pad = |x: u8| { let mut b = [x; 64]; for (i, s) in secret.bytes().take(64).enumerate() { b[i] ^= s; } b };
    let inner = Sha256::new().chain_update(pad(0x36)).chain_update(format!("{bot}/{routine}")).finalize();
    let out = Sha256::new().chain_update(pad(0x5c)).chain_update(inner).finalize();
    out.iter().take(20).map(|b| format!("{b:02x}")).collect()
}

/// One call to Lizard's API as this sandbox. What is secret goes in on stdin, never on argv.
struct Api { base: String, key: String }

impl Api {
    fn new(cfg: &Value) -> Result<Api> {
        let key = read_json(&home().join(".lizard/config.json")).pointer("/credentials/accessToken").and_then(Value::as_str).filter(|k| !k.is_empty())
            .context("this computer has no Lizard key of its own")?.to_owned();
        Ok(Api { base: str_of(cfg, "api").filter(|a| a.starts_with("https://")).unwrap_or("https://lizard.build").trim_end_matches('/').to_owned(), key })
    }

    async fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value> {
        self.send(method, path, body.map(|b| format!("header = \"Content-Type: application/json\"\ndata-binary = {}\n", quoted(&b.to_string())))).await
    }

    async fn send(&self, method: &str, path: &str, body: Option<String>) -> Result<Value> {
        let mut child = Command::new("curl").args(["-sS", "-m", "180", "-X", method, "-w", "\n%{http_code}", "-K", "-", &format!("{}{path}", self.base)])
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn()?;
        let mut stdin = child.stdin.take().context("no stdin")?;
        stdin.write_all(format!("header = \"Authorization: Bearer {}\"\n{}", self.key, body.unwrap_or_default()).as_bytes()).await?;
        drop(stdin);
        let out = child.wait_with_output().await?;
        let all = String::from_utf8_lossy(&out.stdout).into_owned();
        let (answer, code) = all.rsplit_once('\n').unwrap_or(("", "0"));
        let v: Value = serde_json::from_str(answer).unwrap_or(Value::Null);
        match code.trim().parse::<u16>().unwrap_or(0) {
            200..=299 => Ok(v),
            0 => bail!("Lizard did not answer: {}", String::from_utf8_lossy(&out.stderr).trim()),
            n => Err(anyhow::Error::new(Refused { status: n, code: text(&v, "code"), error: str_of(&v, "error").unwrap_or("no reason given").to_owned() })),
        }
    }
}

#[derive(Debug)]
struct Refused { status: u16, code: String, error: String }
impl std::fmt::Display for Refused { fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { write!(f, "Lizard said: {}", self.error) } }
impl std::error::Error for Refused {}
fn refused(e: &anyhow::Error) -> Option<&Refused> { e.downcast_ref() }

/// A value in curl's config file.
fn quoted(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n").replace('\r', "\\r").replace('\t', "\\t"))
}

// ---- the script that starts the host --------------------------------------------------------------

/// bin/wake.sh beside the host: what the alarm and the relay run here once the computer is up.
/// Only where the setup script's own loop is.
pub fn write_wake(state: &Path, port: u16) {
    let Some(base) = state.parent().filter(|b| b.join("bin/host-loop.sh").exists()) else { return };
    let script = WAKE.replace("{base}", &base.to_string_lossy()).replace("{port}", &port.to_string());
    let path = base.join("bin/wake.sh");
    if std::fs::read_to_string(&path).is_ok_and(|t| t == script) { return; }
    if let Err(e) = std::fs::write(&path, script) { log!("wake.sh: {e}"); }
}

const WAKE: &str = r#"# Starts Lizard Crew's host on a computer that woke by itself (host/src/bots/cloud.rs writes this).
B='{base}'; P={port}
up() { curl -fsS -m 2 "http://127.0.0.1:$P/health" >/dev/null 2>&1; }
up && exit 0
export HOME="${HOME:-/root}"
export PATH="$HOME/.local/bin:$PATH"
if ! pgrep -f "^lizard-bot-loop" >/dev/null 2>&1; then
  : > "$B/state/woken-by-alarm"
  (cd /workspace; IS_SANDBOX=1 setsid nohup bash -c 'exec -a lizard-bot-loop bash "$0" "$1" "$2"' "$B/bin/host-loop.sh" "$B" "$P" >>"$B/state/loop.out" 2>&1 </dev/null &)
fi
for i in $(seq 1 100); do up && exit 0; sleep 0.2; done
echo "Lizard Crew's host did not start" >&2
exit 1
"#;

// ---- the alarm ------------------------------------------------------------------------------------

/// Sets the alarm to `at`, or off. Makes it first when there is none.
pub async fn set_alarm(mut cloud: Cloud, cfg: &Value, state: &Path, at: Option<u64>) -> Cloud {
    let done = async {
        let own = text(cfg, "sandboxId");
        if own.is_empty() { bail!("this computer does not know its own name"); }
        let api = Api::new(cfg)?;
        // One that a stopped host left half made would run for good.
        let part = state.join("alarm-part");
        if let Some(id) = std::fs::read_to_string(&part).ok().filter(|t| !t.is_empty()) {
            match api.call("DELETE", &format!("/api/sandboxes/{id}"), None).await {
                Err(e) if refused(&e).is_none_or(|r| r.status != 404) => log!("the half-made alarm {id} is still there: {e:#}"),
                _ => { let _ = std::fs::remove_file(&part); }
            }
        }
        if let Some(a) = cloud.alarm.clone().filter(|a| a.rings == own) {
            if a.at == at { return Ok(a); }
            match ring_at(&api, &a.schedule, at).await {
                Ok(()) => return Ok(Alarm { at, ..a }),
                // Someone deleted it: a new one.
                Err(e) if refused(&e).is_some_and(|r| r.status == 404) => {}
                Err(e) => return Err(e),
            }
        }
        if at.is_none() { return Ok(Alarm::default()); }
        make_alarm(&api, cfg, state, &own, at).await
    }.await;
    match done {
        Ok(a) => { cloud.alarm = Some(a).filter(|a| !a.sandbox.is_empty()); cloud.alarm_error = None; }
        Err(e) => { log!("the alarm is not set: {e:#}"); cloud.alarm_error = Some(format!("{e:#}")); }
    }
    cloud
}

/// The minute of `at`, as a cron line in UTC. The schedule begins the minute; the host waits out the rest.
fn cron_at(at: u64) -> String {
    let t = crate::util::iso_ms(at as i64);
    let n = |r: std::ops::Range<usize>| t[r].parse::<u32>().unwrap_or(0);
    format!("{} {} {} {} *", n(14..16), n(11..13), n(8..10), n(5..7))
}

async fn ring_at(api: &Api, schedule: &str, at: Option<u64>) -> Result<()> {
    let body = match at {
        // A minute that has begun would ring in a year.
        Some(at) => json!({ "cron": cron_at(at.max(now_ms() + 90_000)), "timezone": "UTC", "enabled": true }),
        None => json!({ "enabled": false }),
    };
    api.call("PATCH", &format!("/api/sandbox-schedules/{schedule}"), Some(&body)).await.map(|_| ())
}

async fn make_alarm(api: &Api, cfg: &Value, state: &Path, own: &str, at: Option<u64>) -> Result<Alarm> {
    let project = str_of(cfg, "projectId").filter(|p| !p.is_empty()).context("this computer does not know its project")?;
    let mut made = Value::Null;
    for size in ["nano", "mini", "small"] {
        let body = json!({ "projectId": project, "template": "base", "size": size, "timeoutMs": 0, "withSessionKey": true, "metadata": { "name": "crew-alarm", "lizardCrew": "alarm" } });
        match api.call("POST", "/api/sandboxes", Some(&body)).await {
            Ok(v) => { made = v; break; }
            Err(e) if size != "small" && refused(&e).is_some_and(|r| r.code.contains("SIZE")) => {}
            Err(e) => return Err(e.context("the alarm's sandbox")),
        }
    }
    let sandbox = str_of(&made, "id").context("Lizard gave no sandbox")?.to_owned();
    let part = state.join("alarm-part");
    let _ = std::fs::write(&part, &sandbox);
    let rest = async {
        let ring = RING.replace("{api}", &api.base).replace("{own}", own).replace("{key}", &api.key).replace("{me}", &sandbox).replace("{wake}", &wake_path(state));
        let cmd = format!("umask 077; mkdir -p /root/.crew && printf %s {} | base64 -d > /root/.crew/ring.sh", b64(ring.as_bytes()));
        run(api, &sandbox, &cmd).await?;
        let s = api.call("POST", &format!("/api/sandboxes/{sandbox}/schedules"), Some(&json!({ "name": "crew-alarm", "cron": cron_at(at.unwrap_or(0).max(now_ms() + 90_000)),
            "timezone": "UTC", "command": "bash /root/.crew/ring.sh", "timeoutSeconds": 300, "enabled": at.is_some() }))).await?;
        let schedule = str_of(&s, "id").or_else(|| s.pointer("/schedule/id").and_then(Value::as_str)).context("Lizard gave no schedule")?.to_owned();
        api.call("POST", &format!("/api/sandboxes/{sandbox}/pause"), Some(&json!({}))).await?;
        Ok::<_, anyhow::Error>(schedule)
    }.await;
    match rest {
        Ok(schedule) => { log!("made the alarm {sandbox}"); let _ = std::fs::remove_file(&part); Ok(Alarm { sandbox, schedule, rings: own.to_owned(), at }) }
        Err(e) => {
            // Half an alarm would only cost.
            if api.call("DELETE", &format!("/api/sandboxes/{sandbox}"), None).await.is_ok() { let _ = std::fs::remove_file(&part); }
            Err(e)
        }
    }
}

fn wake_path(state: &Path) -> String { state.parent().unwrap_or(state).join("bin/wake.sh").to_string_lossy().into_owned() }
fn b64(b: &[u8]) -> String { use base64::Engine; base64::engine::general_purpose::STANDARD.encode(b) }

async fn run(api: &Api, sandbox: &str, cmd: &str) -> Result<()> {
    let out = api.call("POST", &format!("/api/sandboxes/{sandbox}/exec"), Some(&json!({ "cmd": ["bash", "-c", cmd], "timeoutMs": 60_000 }))).await?;
    if out.get("exitCode").and_then(Value::as_i64).unwrap_or(0) != 0 { bail!("a command failed: {}", text(&out, "stderr")); }
    Ok(())
}

/// Runs in the alarm's sandbox: resumes the user's computer and starts the host on it. When that
/// computer is gone for good, so is the alarm.
const RING: &str = r#"A='{api}'; S='{own}'
H="$(mktemp)"; trap 'rm -f "$H"' EXIT
printf 'header = "Authorization: Bearer %s"\nheader = "Content-Type: application/json"\n' '{key}' > "$H"
code=0
for i in 1 2 3 4 5; do
  code=$(curl -s -m 120 -o /tmp/crew-answer -w '%{http_code}' -K "$H" -X POST -d '{}' "$A/api/sandboxes/$S/resume")
  case $code in 2*|409) break ;; 401|404) break ;; esac
  sleep $((i * 5))
done
if [ "$code" = 401 ] || [ "$code" = 404 ]; then
  K=$(sed -n 's/.*"accessToken" *: *"\([^"]*\)".*/\1/p' ~/.lizard/config.json | head -1)
  [ -n "$K" ] && printf 'header = "Authorization: Bearer %s"\n' "$K" | curl -s -m 60 -K - -X DELETE "$A/api/sandboxes/{me}" >/dev/null
  exit 1
fi
for i in 1 2 3 4 5 6; do
  curl -fsS -m 90 -K "$H" -X POST -d '{"cmd":["bash","{wake}"],"timeoutMs":60000}' "$A/api/sandboxes/$S/exec" | grep -q '"exitCode":0' && exit 0
  sleep 5
done
exit 1
"#;

// ---- the webhooks' address ------------------------------------------------------------------------

/// Makes the relay, or points the one there is at this computer.
pub async fn link(mut cloud: Cloud, cfg: &Value, state: &Path) -> Cloud {
    let done = async {
        let own = text(cfg, "sandboxId");
        let project = str_of(cfg, "projectId").filter(|p| !p.is_empty()).context("this computer does not know its project")?;
        let api = Api::new(cfg)?;
        let secrets = |secret: &str| json!({ "CREW_API": api.base, "CREW_SANDBOX": own, "CREW_KEY": api.key, "CREW_SECRET": secret, "CREW_WAKE": wake_path(state),
            "CREW_HOST": state.parent().unwrap_or(state).join("bin/lizard-bot-host").to_string_lossy(), "CREW_STATE": state.to_string_lossy() });
        if let Some(r) = cloud.relay.clone().filter(|r| !r.url.is_empty()) {
            match api.call("PUT", &format!("/api/apps/{}/secrets", r.app), Some(&secrets(&r.secret))).await {
                Ok(_) => return Ok(Relay { wakes: own, ..r }),
                Err(e) if refused(&e).is_some_and(|x| x.status == 404) => {}
                Err(e) => return Err(e),
            }
        }
        // The same secret again: addresses given out go on working once the app is back.
        let secret = cloud.relay.as_ref().map(|r| r.secret.clone()).filter(|s| s.len() == 64).unwrap_or_else(|| crate::daemon::random_hex(32));
        let dir = state.join("relay-app");
        std::fs::create_dir_all(&dir)?;
        std::fs::write(dir.join("server.js"), include_str!("relay/server.js"))?;
        std::fs::write(dir.join("package.json"), include_str!("relay/package.json"))?;
        let tar = state.join("relay-app.tgz");
        let packed = Command::new("tar").args(["czf", &tar.to_string_lossy(), "-C", &dir.to_string_lossy(), "."]).status().await?;
        if !packed.success() { bail!("the app could not be packed"); }
        let up = api.send("POST", &format!("/api/projects/{project}/apps/upload?name=crew-webhooks&port=3000"),
            Some(format!("header = \"Content-Type: application/octet-stream\"\ndata-binary = {}\n", quoted(&format!("@{}", tar.to_string_lossy()))))).await.context("the app was not taken")?;
        let app = str_of(&up, "id").or_else(|| str_of(&up, "appId")).or_else(|| up.pointer("/app/id").and_then(Value::as_str)).context("Lizard gave no app")?.to_owned();
        api.call("PUT", &format!("/api/apps/{app}/secrets"), Some(&secrets(&secret))).await?;
        let mut url = String::new();
        for _ in 0..90 {
            tokio::time::sleep(Duration::from_secs(5)).await;
            let a = api.call("GET", &format!("/api/apps/{app}"), None).await.unwrap_or_default();
            let a = a.get("app").cloned().unwrap_or(a);
            if ["failed", "error", "crashed"].contains(&text(&a, "status").as_str()) { bail!("the app did not start; see crew-webhooks in the project"); }
            let domain = str_of(&a, "domain").filter(|d| !d.is_empty()).map(|d| if d.starts_with("http") { d.to_owned() } else { format!("https://{d}") });
            if let Some(d) = domain {
                let up = Command::new("curl").args(["-fsS", "-m", "15", "-o", "/dev/null", &format!("{d}/")]).stderr(Stdio::null()).status().await?;
                if up.success() { url = d; break; }
            }
        }
        if url.is_empty() { bail!("the app got no address in time"); }
        let _ = api.call("PUT", &format!("/api/apps/{app}/sleep"), Some(&json!({ "enabled": true, "idleMinutes": 10 }))).await.map_err(|e| log!("the relay stays up: {e:#}"));
        Ok::<_, anyhow::Error>(Relay { app, url, secret, wakes: own })
    }.await;
    cloud.making = false;
    match done {
        Ok(r) => { log!("webhooks come through {}", r.url); cloud.relay = Some(r); cloud.relay_error = None; }
        Err(e) => { log!("no address for webhooks: {e:#}"); cloud.relay_error = Some(format!("{e:#}")); }
    }
    cloud
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_alarm_rings_at_the_minute_in_utc() {
        assert_eq!(cron_at(crate::util::ms_of_iso("2027-01-31T06:05:40.000Z").unwrap()), "5 6 31 1 *");
    }

    #[test]
    fn a_hook_is_signed_as_the_relay_checks_it() {
        // node -e "crypto.createHmac('sha256','k'.repeat(64)).update('a1/r2').digest('hex').slice(0,40)"
        assert_eq!(sign(&"k".repeat(64), "a1", "r2"), "54485b9cc534165c9eb27176db20c5e8a4fa5982");
        let c = Cloud { relay: Some(Relay { url: "https://x.y".into(), secret: "k".repeat(64), wakes: "box".into(), app: "1".into() }), ..Default::default() };
        assert!(c.hook("a1", "r2").0.unwrap().starts_with("https://x.y/h/a1/r2/"));
        assert!(c.has_relay("box") && !c.has_relay("new") && c.stale("new") && !c.stale(""));
        assert_eq!(Cloud::default().hook("a", "b"), (None, "off"));
    }

    #[test]
    fn curl_reads_what_was_quoted() {
        assert_eq!(quoted("{\"a\":\"x\\n\"}\n"), "\"{\\\"a\\\":\\\"x\\\\n\\\"}\\n\"");
    }
}
