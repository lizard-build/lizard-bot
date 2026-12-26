//! lizard-bot-host: runs in the user's Lizard Crew sandbox.
//!
//!   lizard-bot-host serve [--port 8790] [--state /workspace/.lizard-bot/state]
//!   lizard-bot-host mcp --toolset mac|browser --session <chat id> --socket <path>
//!   lizard-bot-host pi <claude's arguments>
//!   lizard-bot-host version

mod accounts;
mod acp;
mod agents;
mod briefing;
mod claude_config;
mod cloud_browser;
mod cloud_files;
mod cloud_move;
mod codex;
mod commands;
mod chat_book;
mod daemon;
mod git;
mod incognito;
mod jobs;
mod bash;
mod shells;
mod mcp;
mod own_models;
mod pi;
mod push;
mod search;
mod transcript;
mod util;
mod warm;
mod wire;
mod workflows;

use std::path::PathBuf;

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("serve") => {
            agents::set_path();
            daemon::serve(daemon::Options {
                port: flag(&args, "--port").and_then(|p| p.parse().ok()).unwrap_or(8790),
                state: flag(&args, "--state").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/workspace/.lizard-bot/state")),
            })
            .await
        }
        Some("mcp") => {
            mcp::run(mcp::Options {
                toolset: flag(&args, "--toolset").unwrap_or_else(|| "mac".into()),
                session: flag(&args, "--session").unwrap_or_else(|| "default".into()),
                socket: flag(&args, "--socket").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/workspace/.lizard-bot/state/relay.sock")),
                token: std::env::var("LIZARD_BOT_RELAY_TOKEN").unwrap_or_default(),
            })
            .await
        }
        Some("pi") => pi::run(args[1..].to_vec()).await,
        Some("version") | Some("--version") => {
            println!("{} (protocol {})", daemon::BUILD, daemon::PROTOCOL);
            Ok(())
        }
        _ => {
            eprintln!("usage: lizard-bot-host serve [--port N] [--state DIR] | mcp --toolset mac|browser --session ID --socket PATH | version");
            std::process::exit(2);
        }
    }
}
