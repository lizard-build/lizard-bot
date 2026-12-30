//! The agents' own CLIs (Claude Code, Codex, Grok, Gemini, Pi) and Lizard CLI, which they build
//! with, kept at the newest version that passed our tests. `.github/workflows/agents.yml` tries
//! every new release with the real host and puts it on a list, `agents.json` in the release
//! `agents`. A host reads the list at start and every few hours. The new version goes in beside the
//! old one: what runs ends on the old one, what starts next takes the new.
//!
//!   {"claude":{"version":"2.1.358","not":["2.1.359"]},"codex":{…},…}
//!
//! `not` names versions to leave, also for an older one: that is how a bad release is taken back.

use crate::log;
use crate::util::{home, read_json, str_of, write_private};
use anyhow::{bail, ensure, Context, Result};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;
use tokio::sync::Mutex;

const LIST: &str = "https://github.com/lizard-build/lizard-crew/releases/download/agents/agents.json";
const EVERY: Duration = Duration::from_secs(3 * 3600);
/// A version is up to 350 MB, and the disk is the user's.
const ROOM: u64 = 1 << 30;
const DAY: Duration = Duration::from_secs(86_400);

/// The npm package of an agent, and the version for a sandbox that never saw the list.
fn package(agent: &str) -> Option<(&'static str, &'static str)> {
    Some(match agent {
        "codex" => ("@openai/codex", "0.180.0"),
        "grok" => ("@xai-official/grok", "1.0.112"),
        "gemini" => ("@google/gemini-cli", "0.74.1"),
        _ => return None,
    })
}

const LIZARD: &str = "@lizard-build/cli";

type Version = (u64, u64, u64);
fn parse(v: &str) -> Option<Version> {
    let mut parts = v.split('.').map(|p| p.parse::<u64>().ok().filter(|_| p.bytes().all(|b| b.is_ascii_digit())));
    let v = (parts.next()??, parts.next()??, parts.next()??);
    parts.next().is_none().then_some(v)
}

pub fn newer(a: &str, b: &str) -> bool { parse(a).is_some_and(|a| parse(b).is_some_and(|b| a > b)) }

/// "codex-cli 0.180.0", "2.1.358 (Claude Code)" → the version.
fn version_in(text: &str) -> Option<String> {
    text.split_whitespace().find(|w| parse(w).is_some()).map(str::to_owned)
}

/// The version to install in place of `have`, or None when it may stay. A newer one than the
/// list's stays too (the user's own update), unless the list names it.
fn next<'a>(entry: &'a Value, have: Option<&str>) -> Option<&'a str> {
    let want = str_of(entry, "version")?;
    let to = parse(want)?;
    let Some(have) = have else { return Some(want) };
    let bad = have != want && entry["not"].as_array().is_some_and(|a| a.iter().any(|v| v == have));
    (bad || parse(have)? < to).then_some(want)
}

/// `~/.local/bin` first: that is where the versions from here are, and an image has its own.
pub fn set_path() {
    let bin = home().join(".local/bin");
    let path = std::env::var_os("PATH").unwrap_or_default();
    let rest = std::env::split_paths(&path).filter(|p| *p != bin).collect::<Vec<_>>();
    if let Ok(all) = std::env::join_paths(std::iter::once(bin).chain(rest)) { std::env::set_var("PATH", all); }
}

/// The agent's program as it is now.
pub fn find(agent: &str) -> Option<PathBuf> {
    let own = home().join(".local/bin").join(agent);
    if own.is_file() { return Some(own); }
    std::env::split_paths(&std::env::var_os("PATH")?).filter(|d| d.is_absolute()).map(|d| d.join(agent)).find(|p| p.is_file())
}

async fn output(cmd: &mut Command, secs: u64) -> Result<String> {
    let run = cmd.current_dir(home()).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).output();
    let out = tokio::time::timeout(Duration::from_secs(secs), run).await.context("it took too long")??;
    if out.status.success() { return Ok(String::from_utf8_lossy(&out.stdout).into_owned()); }
    let text = String::from_utf8_lossy(&out.stderr).into_owned();
    let why = text.lines().find(|l| l.contains("rror")).or(text.lines().last()).unwrap_or("no reason given");
    bail!("{}", crate::util::clip(why.trim(), 300))
}

async fn version_of(program: &Path) -> Option<String> {
    version_in(&output(Command::new(program).arg("--version"), 30).await.ok()?)
}

// ---- the installs -----------------------------------------------------------------------------

/// One install at a time, for a chat that needs one now and for the list.
static TURN: Mutex<()> = Mutex::const_new(());

fn versions(agent: &str) -> PathBuf { home().join(".local/share/lizard-bot-agents").join(agent) }

/// An agent a chat asks for that the sandbox lacks.
pub async fn first(state: &Path, agent: &str) -> Result<PathBuf> {
    let _turn = TURN.lock().await;
    if let Some(p) = find(agent) { return Ok(p); }
    let (_, known) = package(agent).context("Unsupported agent")?;
    let list = read_json(&state.join("agents.json"));
    npm(agent, next(&list[agent], None).unwrap_or(known)).await
}

/// The version from npm into a folder of its own, then `~/.local/bin/<agent>` to it.
async fn npm(agent: &str, version: &str) -> Result<PathBuf> {
    let (package, _) = package(agent).context("Unsupported agent")?;
    let root = versions(agent);
    let dir = root.join(version);
    let program = |dir: &Path| dir.join("node_modules/.bin").join(agent);
    if !program(&dir).is_file() {
        let part = root.join(format!("{version}.part"));
        let _ = std::fs::remove_dir_all(&part);
        std::fs::create_dir_all(&part)?;
        let done = output(Command::new("nice").args(["npm", "install", "--no-audit", "--no-fund", "--prefix"]).arg(&part)
            .arg(format!("{package}@{version}")), 300).await;
        // One that does not run here must not take the place of one that does.
        let runs = if done.is_ok() { version_of(&program(&part)).await } else { None };
        if done.is_err() || runs.as_deref() != Some(version) {
            let _ = std::fs::remove_dir_all(&part);
            done.with_context(|| format!("Could not install {package}. Check npm access and try again."))?;
            bail!("{package}@{version} does not run here");
        }
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::rename(&part, &dir)?;
    }
    let bin = home().join(".local/bin");
    std::fs::create_dir_all(&bin)?;
    let (link, new) = (bin.join(agent), bin.join(format!(".{agent}.new")));
    let _ = std::fs::remove_file(&new);
    std::os::unix::fs::symlink(program(&dir), &new)?;
    std::fs::rename(&new, &link)?;
    Ok(link)
}

/// Claude Code's own installer: it keeps each version in a file and moves the link.
async fn claude(version: &str) -> Result<()> {
    let mut cmd = Command::new("nice");
    cmd.arg(find("claude").context("no claude")?).args(["install", version]);
    output(&mut cmd, 600).await?;
    let now = match find("claude") { Some(p) => version_of(&p).await, None => None };
    ensure!(now.as_deref() == Some(version), "claude is still {}", now.as_deref().unwrap_or("missing"));
    Ok(())
}

/// Lizard CLI, in the place npm gave it: the image's `/usr/local`, or `~/.local`. `lizard upgrade`
/// writes there too (the lizard skill has agents run it), and npm refuses to when the link in `bin`
/// is not its own.
async fn lizard(version: &str) -> Result<()> {
    let bin = find("lizard").unwrap_or_else(|| home().join(".local/bin/lizard"));
    let prefix = bin.parent().and_then(Path::parent).context("no place for it")?;
    // Beside the old one first: commands of a chat go on meanwhile, and one that does not run here
    // never takes its place.
    let part = prefix.join("lib/.lizard-cli.part");
    let _ = std::fs::remove_dir_all(&part);
    std::fs::create_dir_all(&part)?;
    let done = async {
        output(Command::new("nice").args(["npm", "install", "-g", "--no-audit", "--no-fund", "--prefix"]).arg(&part)
            .arg(format!("{LIZARD}@{version}")), 300).await?;
        ensure!(version_of(&part.join("bin/lizard")).await.as_deref() == Some(version), "it does not run here");
        let package = Path::new("lib/node_modules").join(LIZARD);
        let (new, dir) = (part.join(&package), prefix.join(&package));
        std::fs::create_dir_all(dir.parent().context("no folder for it")?)?;
        std::fs::create_dir_all(prefix.join("bin"))?;
        // Removed, not moved aside: a sandbox's disk (overlayfs) can't move a folder of the image.
        if dir.exists() { std::fs::remove_dir_all(&dir)?; }
        std::fs::rename(new, &dir)?;
        std::fs::rename(part.join("bin/lizard"), &bin)?; // npm's link: relative, so it fits here as well
        Ok(())
    }.await;
    let _ = std::fs::remove_dir_all(&part);
    done
}

/// Versions nobody runs any more, a day after they came. The npm folder is where hosts before
/// this one put Codex, Grok and Gemini.
fn clean() {
    let h = home();
    let mut old: Vec<PathBuf> = Vec::new();
    let mut add = |dir: PathBuf| old.extend(std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()));
    for agent in ["codex", "grok", "gemini"] { add(versions(agent)); }
    add(h.join(".local/share/claude/versions"));
    for agent in ["codex", "grok", "gemini"] {
        if let Some((package, _)) = package(agent).filter(|_| versions(agent).is_dir()) { old.push(h.join(".local/lib/node_modules").join(package)); }
    }
    let real = |p: &Path| std::fs::canonicalize(p).ok();
    let linked: Vec<PathBuf> = ["claude", "codex", "grok", "gemini"].iter().filter_map(|a| real(&find(a)?)).collect();
    for path in old {
        let aged = std::fs::metadata(&path).and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|e| e > DAY));
        let Some(full) = real(&path).filter(|_| aged) else { continue };
        if linked.iter().any(|l| l.starts_with(&full)) || running(&full) { continue; }
        log!("agents: removing {}", path.display());
        let _ = if full.is_dir() { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) };
    }
}

/// A process runs a program from this place.
pub fn running(place: &Path) -> bool {
    let name = place.to_string_lossy().into_owned();
    std::fs::read_dir("/proc").into_iter().flatten().flatten().any(|p| {
        std::fs::read_link(p.path().join("exe")).is_ok_and(|e| e.starts_with(place))
            || std::fs::read(p.path().join("cmdline")).is_ok_and(|c| String::from_utf8_lossy(&c).contains(&name))
    })
}

// ---- the list ---------------------------------------------------------------------------------

/// A file beside the list, by its name.
async fn fetch(list: &str, name: &str) -> Result<Value> {
    let at = match list.rsplit_once('/') { Some((dir, _)) => format!("{dir}/{name}"), None => name.to_owned() };
    let text = if at.starts_with("https://") {
        output(Command::new("curl").args(["-fsSL", "--retry", "2", "-m", "60", &at]), 200).await?
    } else {
        tokio::fs::read_to_string(&at).await?
    };
    Ok(serde_json::from_str(&text)?)
}

async fn update(state: &Path, list: &str, came: &(dyn Fn(&str) + Send + Sync)) -> Result<()> {
    let news = fetch(list, list.rsplit('/').next().unwrap_or(list)).await.context("the list")?;
    ensure!(news.is_object(), "the list is not one");
    write_private(&state.join("agents.json"), news.to_string().as_bytes())?;
    for agent in ["claude", "codex", "grok", "gemini", "pi", "lizard"] {
        // Its first chat brings Grok, Gemini or Pi; Claude Code comes with the setup.
        let have = match agent {
            "pi" => crate::pi::current(state),
            _ => match find(agent) { Some(p) => version_of(&p).await, None => None },
        };
        if have.is_none() && !matches!(agent, "codex" | "lizard") { continue; }
        let Some(version) = next(&news[agent], have.as_deref()) else { continue };
        if crate::cloud_files::fs_space(&home()).is_some_and(|s| s.avail < ROOM) {
            log!("agents: {agent} {version} waits, the disk is almost full");
            continue;
        }
        let _turn = TURN.lock().await;
        let done = match agent {
            "claude" => claude(version).await,
            "lizard" => lizard(version).await,
            // The host carries the files of its own version.
            "pi" if version == crate::pi::VERSION => crate::pi::update(state, version, None).await,
            "pi" => match fetch(list, &format!("pi-{version}.json")).await {
                Ok(files) => crate::pi::update(state, version, Some(&files)).await,
                Err(e) => Err(e),
            },
            _ => npm(agent, version).await.map(|_| ()),
        };
        match done {
            Ok(()) => { log!("agents: {agent} {} -> {version}", have.as_deref().unwrap_or("none")); came(agent); }
            Err(e) => log!("agents: {agent} {version} did not go in: {e:#}"),
        }
    }
    Ok(())
}

/// Keeps the agents current for as long as the host runs. `came` hears each new one.
pub async fn keep(state: PathBuf, came: impl Fn(&str) + Send + Sync + 'static) {
    // A host with a state folder of its own is a test's, and its agents are stand-ins.
    let list = match std::env::var("LIZARD_BOT_AGENTS") {
        Ok(l) => l,
        Err(_) if state == Path::new("/workspace/.lizard-bot/state") => LIST.to_owned(),
        Err(_) => return,
    };
    // The apps that wait for this start go first.
    tokio::time::sleep(Duration::from_secs(5)).await;
    loop {
        if let Err(e) = update(&state, &list, &came).await { log!("agents: {e:#}"); }
        let _ = tokio::task::spawn_blocking(clean).await;
        tokio::time::sleep(EVERY).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn versions_read_from_what_the_agents_print() {
        for (text, v) in [("2.1.358 (Claude Code)", "2.1.358"), ("codex-cli 0.180.0\n", "0.180.0"), ("grok 1.0.112 (87734434fd21)", "1.0.112"), ("0.74.1", "0.74.1"), ("4.0.163\n", "4.0.163")] {
            assert_eq!(version_in(text).as_deref(), Some(v));
        }
        for text in ["", "codex 1.2", "1.2.3-beta.1", "1.2.3.4", "+1.2.3"] { assert_eq!(version_in(text), None, "{text}"); }
    }

    #[test]
    fn the_list_moves_a_version_on_and_takes_a_bad_one_back() {
        let e = json!({ "version": "2.1.358", "not": ["2.1.359"] });
        assert_eq!(next(&e, None), Some("2.1.358"));
        assert_eq!(next(&e, Some("2.1.99")), Some("2.1.358"));
        assert_eq!(next(&e, Some("2.1.358")), None);
        assert_eq!(next(&e, Some("2.1.359")), Some("2.1.358"));
        assert_eq!(next(&e, Some("2.2.0")), None);
        for bad in [json!(null), json!({}), json!({ "version": "latest" }), json!({ "version": "1.2.3; rm -rf /" })] { assert_eq!(next(&bad, None), None); }
    }
}
