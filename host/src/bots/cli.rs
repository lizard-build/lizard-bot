//! `lizard-bot-host bot`: what `./bot` in a bot's folder runs, whatever agent called it. It hands
//! the words to the daemon over the relay's socket and prints the answer.
//!
//! `lizard-bot-host hook` brings a webhook's call the same way (cloud.rs).

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;

pub struct Options { pub id: String, pub port: u16, pub state: PathBuf, pub args: Vec<String> }

fn ask(o: &Options, mut req: Value) -> Result<String> {
    let key = std::fs::read_to_string(o.state.join("key")).context("Lizard Crew's key can't be read")?;
    let mut socket = std::os::unix::net::UnixStream::connect(std::env::temp_dir().join(format!("lizard-bot-{}.sock", o.port)))
        .or_else(|_| std::os::unix::net::UnixStream::connect(format!("/tmp/lizard-bot-{}.sock", o.port))).context("Lizard Crew's host is not running")?;
    socket.set_read_timeout(Some(std::time::Duration::from_secs(60)))?;
    (req["token"], req["reqId"], req["bot"]) = (json!(key.trim()), json!(1), json!(o.id));
    writeln!(socket, "{req}")?;
    let mut line = String::new();
    BufReader::new(socket).read_line(&mut line)?;
    let answer: Value = serde_json::from_str(&line).context("no answer")?;
    if answer["ok"] == true { return Ok(answer["text"].as_str().unwrap_or("").to_owned()); }
    bail!("{}", answer["error"].as_str().unwrap_or("It did not work."))
}

pub fn run(o: Options) -> i32 {
    match ask(&o, json!({ "op": "bot", "args": o.args })) {
        Ok(text) => { println!("{text}"); 0 }
        Err(e) => { eprintln!("{e:#}"); 1 }
    }
}

/// The call's body comes on stdin, in base64 (it went through a shell).
pub fn hook(o: Options) -> i32 {
    use base64::Engine;
    let mut raw = String::new();
    let _ = std::io::stdin().take(400_000).read_to_string(&mut raw);
    let body = base64::engine::general_purpose::STANDARD.decode(raw.trim()).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or(raw);
    let routine = o.args.first().cloned().unwrap_or_default();
    // A host that has just been started needs a moment.
    for wait in [0, 1, 2, 3, 5, 8] {
        std::thread::sleep(std::time::Duration::from_secs(wait));
        match ask(&o, json!({ "op": "hook", "routine": routine, "body": body })) {
            Ok(_) => { println!("ok"); return 0; }
            Err(e) if format!("{e:#}").contains("not running") => continue,
            Err(e) => { eprintln!("{e:#}"); return 1; }
        }
    }
    eprintln!("Lizard Crew's host is not running");
    1
}
