//! lizard-bot-host: runs in the user's Lizard Crew sandbox.
//!
//!   lizard-bot-host serve [--port 8790] [--state /workspace/.lizard-bot/state]
//!   lizard-bot-host mcp --toolset mac|browser --session <chat id> --socket <path>
//!   lizard-bot-host pi <claude's arguments>
//!   lizard-bot-host bot --id <bot> [--port N] [--state DIR] -- <words>   (`./bot` in a bot's folder)
//!   lizard-bot-host hook --id <bot> [--port N] [--state DIR] -- <routine>
//!   lizard-bot-host version

mod accounts;
mod acp;
mod agents;
mod bots;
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
mod tidy;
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
        Some(kind @ ("bot" | "hook")) => {
            // What follows `--` is the bot's own, flags and all.
            let cut = args.iter().position(|a| a == "--").unwrap_or(args.len());
            let (own, words) = (&args[..cut], args.get(cut + 1..).unwrap_or_default().to_vec());
            let options = bots::cli::Options {
                id: flag(own, "--id").unwrap_or_default(),
                port: flag(own, "--port").and_then(|p| p.parse().ok()).unwrap_or(8790),
                state: flag(own, "--state").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/workspace/.lizard-bot/state")),
                args: words,
            };
            std::process::exit(if kind == "bot" { bots::cli::run(options) } else { bots::cli::hook(options) })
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
