//! `hush`: post-quantum, end-to-end encrypted chat and file transfer from the terminal, in the same
//! conversations as the web app (https://hush.maxgfr.fr/).

use anyhow::{Result, bail};
use clap::{Args, Parser, Subcommand};
use hush_app::rtc::IceServer;
use hush_app::{App, ChatId, Cmd, Config, EndReason, Event, Notice, PathKind, signal, util};
use serde_json::Value;
use std::io::Write;
use std::path::PathBuf;
use tokio::io::AsyncBufReadExt;
use tokio::sync::mpsc;

mod sealed;

const DEFAULT_BASE: &str = "https://hush.maxgfr.fr/";
const DEFAULT_STUN: [&str; 2] = ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"];

#[derive(Parser)]
#[command(
    name = "hush",
    version,
    about = "Post-quantum, end-to-end encrypted chat and file transfer. Send a link, talk, end it: nothing is left."
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Print a new link (offline: nothing is sent anywhere).
    New {
        /// A group link (anyone holding it can join) instead of a one-to-one link.
        #[arg(long)]
        group: bool,
        /// Minutes before the link expires.
        #[arg(long, default_value_t = 60)]
        expires: u64,
        /// The link will require a passphrase, given through another channel.
        #[arg(long)]
        with_passphrase: bool,
        #[arg(long, default_value = DEFAULT_BASE)]
        base: String,
    },
    /// Chat: lines you type are sent, messages are printed. Without a link, creates one.
    Chat {
        link: Option<String>,
        /// Create a group link instead of a one-to-one link.
        #[arg(long)]
        group: bool,
        /// Minutes before a created link expires.
        #[arg(long, default_value_t = 60)]
        expires: u64,
        /// Directory where received files are saved.
        #[arg(short, long, default_value = ".")]
        out: PathBuf,
        #[command(flatten)]
        net: NetArgs,
    },
    /// Send files and folders: prints a link. Whoever opens it gets them peer to peer while you
    /// are both online, and from a sealed copy on blob servers otherwise.
    Send {
        /// Files and folders.
        #[arg(required = true)]
        files: Vec<PathBuf>,
        /// Send them in this conversation link instead (peer to peer).
        #[arg(long, conflicts_with_all = ["to", "to_self", "p2p_only", "once"])]
        link: Option<String>,
        /// Minutes before the link expires (10 to 10080).
        #[arg(long, default_value_t = 1440)]
        expires: u64,
        /// Never store a sealed copy: the link works only while this runs.
        #[arg(long, conflicts_with_all = ["to", "to_self"])]
        p2p_only: bool,
        /// Delete the sealed copy after the first download (otherwise it stays until it expires).
        #[arg(long)]
        once: bool,
        /// Kept for older scripts: several downloads are the default now.
        #[arg(long, hide = true, conflicts_with = "once")]
        many: bool,
        /// Seal to a contact (name or hush1… identifier) instead of a link: only they can open it.
        /// Repeatable. Needs --identity.
        #[arg(long)]
        to: Vec<String>,
        /// Seal to yourself, to open on another device. Needs --identity.
        #[arg(long = "self")]
        to_self: bool,
        /// Your identity and contacts: a backup made by the app.
        #[arg(long, env = "HUSH_IDENTITY")]
        identity: Option<PathBuf>,
        /// Keep serving peer to peer after the sealed copy is uploaded.
        #[arg(long)]
        wait: bool,
        #[command(flatten)]
        net: NetArgs,
    },
    /// Receive files: from a drop link, a drop sealed to you, or a conversation link.
    Receive {
        link: String,
        #[arg(short, long, default_value = ".")]
        out: PathBuf,
        /// Your identity (a backup made by the app), for a drop sealed to you.
        #[arg(long, env = "HUSH_IDENTITY")]
        identity: Option<PathBuf>,
        #[command(flatten)]
        net: NetArgs,
    },
    /// Sealed copies on blob servers.
    Drop {
        #[command(subcommand)]
        action: DropCmd,
    },
    /// Encrypted backups made by the web app (or this CLI).
    Backup {
        #[command(subcommand)]
        action: BackupCmd,
    },
}

#[derive(Subcommand)]
enum DropCmd {
    /// Delete a drop from its servers (anyone who can open it can delete it).
    Rm {
        link: String,
        #[arg(long, env = "HUSH_IDENTITY")]
        identity: Option<PathBuf>,
        #[arg(long, env = "HUSH_PASSPHRASE")]
        passphrase: Option<String>,
    },
}

#[derive(Subcommand)]
enum BackupCmd {
    /// Decrypt a backup and list what it holds (identifier, contacts, kept history).
    Inspect {
        file: PathBuf,
        #[arg(long, env = "HUSH_BACKUP_PASSPHRASE")]
        passphrase: Option<String>,
    },
    /// Re-encrypt a backup under a new passphrase.
    Rekey {
        file: PathBuf,
        /// Where to write the re-encrypted backup.
        #[arg(long)]
        out: PathBuf,
        #[arg(long, env = "HUSH_BACKUP_PASSPHRASE")]
        passphrase: Option<String>,
        #[arg(long, env = "HUSH_NEW_BACKUP_PASSPHRASE")]
        new_passphrase: Option<String>,
    },
}

#[derive(Args, Clone)]
struct NetArgs {
    /// Your display name.
    #[arg(long, default_value = "")]
    name: String,
    /// Link passphrase: required to open a protected link, makes a created link protected.
    #[arg(long, env = "HUSH_PASSPHRASE")]
    passphrase: Option<String>,
    /// Disappearing-message timer for what you send, in seconds.
    #[arg(long, default_value_t = 0)]
    ttl: u64,
    /// Nostr relay (repeatable). Defaults to the web app's relays.
    #[arg(long = "relay")]
    relays: Vec<String>,
    /// WebTorrent tracker (repeatable). Defaults to the web app's trackers.
    #[arg(long = "tracker")]
    trackers: Vec<String>,
    #[arg(long)]
    no_nostr: bool,
    #[arg(long)]
    no_torrent: bool,
    /// STUN server (repeatable). Defaults to Cloudflare and Google.
    #[arg(long = "stun")]
    stun: Vec<String>,
    /// No STUN server (local network only).
    #[arg(long)]
    no_stun: bool,
    /// TURN server URL, e.g. turns:turn.example.com:443.
    #[arg(long)]
    turn: Option<String>,
    #[arg(long, default_value = "")]
    turn_user: String,
    #[arg(long, default_value = "", env = "HUSH_TURN_CREDENTIAL")]
    turn_credential: String,
    /// Only use TURN: the other side never learns your IP address.
    #[arg(long)]
    relay_only: bool,
    /// No relay or tracker at all: the handshake is carried by hand as codes (/code to paste).
    #[arg(long)]
    offline: bool,
    /// Blossom server keeping sealed copies (repeatable). Defaults to the web app's servers.
    #[arg(long = "server", env = "HUSH_BLOSSOM", value_delimiter = ',')]
    servers: Vec<String>,
    /// No blob server at all: files only travel peer to peer.
    #[arg(long)]
    no_servers: bool,
    /// Base URL of the web app, for printed links.
    #[arg(long, default_value = DEFAULT_BASE)]
    base: String,
}

/// What to open: a link to join, or a new one.
struct Target {
    join: Option<String>,
    group: bool,
    ttl_min: u64,
    passphrase: Option<String>,
}

impl NetArgs {
    fn config(&self, out: PathBuf) -> Config {
        let relays = if self.no_nostr || self.offline {
            vec![]
        } else if self.relays.is_empty() {
            signal::DEFAULT_RELAYS.iter().map(|s| s.to_string()).collect()
        } else {
            self.relays.clone()
        };
        let trackers = if self.no_torrent || self.offline {
            vec![]
        } else if self.trackers.is_empty() {
            signal::DEFAULT_TRACKERS.iter().map(|s| s.to_string()).collect()
        } else {
            self.trackers.clone()
        };
        let mut ice = Vec::new();
        if !self.no_stun {
            let stun = if self.stun.is_empty() {
                DEFAULT_STUN.iter().map(|s| s.to_string()).collect()
            } else {
                self.stun.clone()
            };
            ice.push(IceServer {
                urls: stun,
                ..Default::default()
            });
        }
        if let Some(turn) = &self.turn {
            ice.push(IceServer {
                urls: vec![turn.clone()],
                username: self.turn_user.clone(),
                credential: self.turn_credential.clone(),
            });
        }
        Config {
            name: hush_app::text::clean_name(&self.name),
            base: self.base.clone(),
            signal: signal::SignalConfig { relays, trackers },
            ice_servers: ice,
            relay_only: self.relay_only,
            out_dir: out,
            data_dir: None,
            local: false,
            ttl: self.ttl.min(30 * 86_400),
            // Saved where the user asked: theirs to keep.
            discard_files: false,
            blossom: if self.no_servers || self.offline {
                vec![]
            } else if self.servers.is_empty() {
                hush_app::blossom::DEFAULT_SERVERS
                    .iter()
                    .map(|s| s.to_string())
                    .collect()
            } else {
                self.servers.iter().map(|s| s.trim().to_ascii_lowercase()).collect()
            },
        }
    }

    fn target(&self, join: Option<String>, group: bool, ttl_min: u64) -> Target {
        Target {
            join,
            group,
            ttl_min,
            passphrase: self.passphrase.clone().filter(|p| !p.is_empty()),
        }
    }
}

pub(crate) fn print_qr(text: &str) {
    let parts = qr_parts(text);
    let n = parts.len();
    for (i, part) in parts.iter().enumerate() {
        let Ok(code) = qrcode::QrCode::new(part.as_bytes()) else {
            continue;
        };
        if n > 1 {
            eprintln!("part {} of {n}:", i + 1);
        }
        let s = code
            .render::<qrcode::render::unicode::Dense1x2>()
            .dark_color(qrcode::render::unicode::Dense1x2::Light)
            .light_color(qrcode::render::unicode::Dense1x2::Dark)
            .quiet_zone(true)
            .build();
        eprintln!("{s}");
    }
}

/// Longest text shown as one QR code; the web app's `splitManual` uses the same.
const QR_PART_MAX: usize = 1400;

/// A post-quantum handshake code is too long for one QR code: beyond
/// [`QR_PART_MAX`] it becomes `hushpart:<tag>:<i>/<n>:<chunk>` parts, which the
/// web app's scanner joins back (the tag, the code's last characters, keeps
/// parts of different codes apart). Codes are ASCII, so byte slicing is safe.
fn qr_parts(text: &str) -> Vec<String> {
    if text.len() <= QR_PART_MAX || !text.is_ascii() {
        return vec![text.to_string()];
    }
    let size = text.len().div_ceil(text.len().div_ceil(QR_PART_MAX));
    let n = text.len().div_ceil(size);
    let tag = &text[text.len().saturating_sub(6)..];
    text.as_bytes()
        .chunks(size)
        .enumerate()
        .map(|(i, c)| format!("hushpart:{tag}:{}/{n}:{}", i + 1, String::from_utf8_lossy(c)))
        .collect()
}

pub(crate) fn human(n: u64) -> String {
    match n {
        n if n < 1024 => format!("{n} B"),
        n if n < 1 << 20 => format!("{:.1} KB", n as f64 / 1024.0),
        n if n < 1 << 30 => format!("{:.1} MB", n as f64 / 1048576.0),
        n => format!("{:.2} GB", n as f64 / 1073741824.0),
    }
}

fn who(name: &str, peer: &str) -> String {
    if name.is_empty() {
        format!("peer {peer}")
    } else {
        name.to_string()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Chat,
    Send,
    Receive,
}

fn notice(n: &Notice) -> String {
    match n {
        Notice::Joined { name } => format!("{} joined", who(name, "?")),
        Notice::Left { name } => format!("{} left", who(name, "?")),
        Notice::Renamed { old, name } => format!("{old} is now called {name}"),
        Notice::Locked { by, locked } => {
            format!(
                "{} {} the room",
                who(by, "?"),
                if *locked { "locked" } else { "unlocked" }
            )
        }
        Notice::ContactSaved { name } => format!("{name} is in your contacts"),
        Notice::ContactWaiting { name } => format!("waiting for {name}'s card"),
        Notice::VerifyFirst => "compare the emojis first".into(),
        Notice::VaultNeeded => "contacts need a vault (in the apps)".into(),
        Notice::FilesNeedDirect => "files need a direct connection".into(),
        Notice::CannotSend { reason } => format!("cannot send: {reason}"),
        Notice::NotACode => "not a hush code (or not for this link)".into(),
    }
}

/// Prints the conversation's events; returns when it ends.
async fn drive(
    app: App,
    chat: ChatId,
    mode: Mode,
    offline: bool,
    files: Vec<hush_app::drops::Source>,
    mut events: mpsc::UnboundedReceiver<Event>,
) -> Result<EndReason> {
    let mut pending_files = files.len();
    let mut offered = false;
    let mut waiting_said = false;
    let mut names: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut stdin = tokio::io::BufReader::new(tokio::io::stdin()).lines();
    let interactive = mode == Mode::Chat || offline;
    let short = |peer: &str| peer.chars().take(8).collect::<String>();
    loop {
        tokio::select! {
            ev = events.recv() => {
                let Some(ev) = ev else { return Ok(EndReason::Ended) };
                match ev {
                    Event::ChatOpened { url: Some(url), .. } => {
                        eprintln!("\nSend this link (it expires, and a one-to-one link works only once):\n");
                        println!("{url}");
                        print_qr(&url);
                    }
                    Event::ChatStatus { status: hush_app::ChatStatus::Waiting, .. } if !waiting_said => {
                        waiting_said = true;
                        eprintln!("waiting for the other side… (Ctrl-C to cancel)");
                    }
                    Event::Code { code, .. } => {
                        eprintln!("\nShow this code to the other side (or paste theirs with /code <code>):\n");
                        println!("{code}");
                        print_qr(&code);
                    }
                    Event::PeerJoined { peer, name, sas, .. } => {
                        names.insert(peer.clone(), name.clone());
                        eprintln!("\n✓ encrypted session with {} (ML-KEM-1024 + P-384)", who(&name, &short(&peer)));
                        if !sas.is_empty() {
                            let (render, spoken) = (hush_core::sas::render(&sas), hush_core::sas::names(&sas));
                            eprintln!("  compare these emojis with them: {render}  ({spoken})");
                            if mode == Mode::Chat { eprintln!("  type /ok if they match, /no if not"); }
                        }
                        if mode == Mode::Send && !offered {
                            offered = true;
                            for f in &files { app.send(Cmd::SendFileAs { chat, path: f.path.clone(), rel: f.rel.clone() }); }
                        }
                    }
                    Event::PeerRenamed { peer, name, .. } => { names.insert(peer, name); }
                    Event::PeerPath { peer, path, .. } => match path {
                        PathKind::Direct => eprintln!("  direct path to {}", short(&peer)),
                        PathKind::Relayed => eprintln!("  no direct path to {}, relayed (still end-to-end encrypted)", short(&peer)),
                        PathKind::Local(_) | PathKind::Connecting => {}
                    },
                    Event::PeerVerified { peer, by_me: true, by_peer: true, .. } => {
                        eprintln!("  ✓ verified by both sides ({})", short(&peer));
                    }
                    // Continuation lines are indented so a message cannot pass for another line.
                    Event::Message { peer: Some(peer), author, text, .. } => {
                        println!("{}: {}", who(&author, &short(&peer)), text.replace('\n', "\n    "));
                    }
                    Event::FileOffered { peer: Some(peer), id, name, size, .. } => {
                        let from = names.get(&peer).cloned().unwrap_or_default();
                        eprintln!("{} offers {name} ({}) — /get {id}", who(&from, &short(&peer)), human(size));
                        if mode == Mode::Receive { app.send(Cmd::GetFile { chat, id }); }
                    }
                    Event::FileOffered { peer: None, id, name, size, .. } => {
                        eprintln!("  offered {name} ({size} bytes) as {id}");
                    }
                    Event::FileProgress { done, total, .. } => {
                        eprint!("\r  receiving… {:>3}% ({} / {})", done * 100 / total.max(1), human(done), human(total));
                        let _ = std::io::stderr().flush();
                    }
                    Event::FileSaved { path, .. } => eprintln!("\n  ✓ saved {} (SHA-256 verified)", path.display()),
                    Event::FileFailed { id, reason, .. } => eprintln!("\n  ✗ {id}: {reason}"),
                    Event::FileDelivered { id, peer, .. } => {
                        eprintln!("  ✓ {id} delivered to {}", short(&peer));
                        pending_files = pending_files.saturating_sub(1);
                        if mode == Mode::Send && pending_files == 0 {
                            // Let the last chunks drain before saying goodbye.
                            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                            app.send(Cmd::End { chat });
                        }
                    }
                    Event::PeerLeft { peer, name, .. } => eprintln!("{} left", who(&name, &short(&peer))),
                    Event::Notice { notice: n, .. } => {
                        if !matches!(n, Notice::Joined { .. } | Notice::Left { .. }) { eprintln!("  {}", notice(&n)); }
                    }
                    Event::ChatEnded { chat: c, reason } if c == chat => return Ok(reason),
                    _ => {}
                }
            }
            line = stdin.next_line(), if interactive => {
                let Ok(Some(line)) = line else {
                    if mode == Mode::Chat { app.send(Cmd::End { chat }); }
                    continue;
                };
                let l = line.trim();
                let cmd = if let Some(rest) = l.strip_prefix("/file ") {
                    Cmd::SendFile { chat, path: PathBuf::from(rest.trim()) }
                } else if let Some(rest) = l.strip_prefix("/get ") {
                    Cmd::GetFile { chat, id: rest.trim().to_string() }
                } else if let Some(rest) = l.strip_prefix("/code ") {
                    Cmd::Manual { code: rest.trim().to_string() }
                } else if l.starts_with("hushcode:") {
                    Cmd::Manual { code: l.to_string() }
                } else if l == "/ok" {
                    Cmd::Verify { chat, peer: None, ok: true }
                } else if l == "/no" {
                    eprintln!("  the emojis did not match: connection closed");
                    Cmd::Verify { chat, peer: None, ok: false }
                } else if l == "/quit" || l == "/end" {
                    Cmd::End { chat }
                } else if l == "/help" {
                    eprintln!("/file PATH  send a file · /get ID  download an offered file · /ok /no  emojis match or not · /code CODE  paste a code · /quit  end and erase");
                    continue;
                } else {
                    Cmd::Send { chat, text: line }
                };
                app.send(cmd);
            }
            _ = tokio::signal::ctrl_c() => app.send(Cmd::End { chat }),
        }
    }
}

pub(crate) fn read_secret(prompt: &str) -> Result<String> {
    eprint!("{prompt}: ");
    std::io::stderr().flush()?;
    let mut s = String::new();
    std::io::stdin().read_line(&mut s)?;
    Ok(s.trim_end_matches(['\r', '\n']).to_string())
}

fn backup(action: BackupCmd) -> Result<()> {
    match action {
        BackupCmd::Inspect { file, passphrase } => {
            let data = std::fs::read(&file).map_err(|e| anyhow::anyhow!("reading {}: {e}", file.display()))?;
            if !hush_core::backup::is_backup(&data) {
                bail!("{} is not a hush backup", file.display());
            }
            let pass = match passphrase {
                Some(p) => p,
                None => read_secret("backup passphrase")?,
            };
            let plain = hush_core::backup::import(&pass, &data)
                .map_err(|_| anyhow::anyhow!("wrong passphrase or modified file"))?;
            let snap: Value = serde_json::from_slice(&plain).map_err(|_| anyhow::anyhow!("backup content"))?;
            if let Some(seed) = snap["identity"]["seed"].as_str().and_then(util::from_b64u) {
                let seed: [u8; 32] = seed.try_into().map_err(|_| anyhow::anyhow!("bad identity seed"))?;
                let id = hush_core::identity::Identity::from_seed(seed);
                println!("identifier: {}", id.public().id());
                if let Some(n) = snap["identity"]["name"].as_str().filter(|n| !n.is_empty()) {
                    println!("name:       {n}");
                }
            } else {
                println!("identifier: (none)");
            }
            let contacts = snap["contacts"].as_array().cloned().unwrap_or_default();
            println!("contacts:   {}", contacts.len());
            for c in contacts {
                let key = c["key"].as_str().unwrap_or("");
                let kept = snap["history"][key].as_array().map_or(0, Vec::len);
                let verified = c["bundle"]
                    .as_str()
                    .and_then(util::from_b64u)
                    .and_then(|b| hush_core::bundle::Bundle::parse_stored(&b).ok())
                    .is_some_and(|b| b.identity.id() == c["id"].as_str().unwrap_or(""));
                println!(
                    "  {} {}  {}{}",
                    if verified { "✓" } else { "✗" },
                    hush_core::bundle::display_name(c["name"].as_str().unwrap_or("?")),
                    c["id"].as_str().unwrap_or("?"),
                    if kept > 0 {
                        format!("  ({kept} messages kept)")
                    } else {
                        String::new()
                    }
                );
            }
            Ok(())
        }
        BackupCmd::Rekey {
            file,
            out,
            passphrase,
            new_passphrase,
        } => {
            let data = std::fs::read(&file)?;
            let pass = match passphrase {
                Some(p) => p,
                None => read_secret("current backup passphrase")?,
            };
            let plain = hush_core::backup::import(&pass, &data)
                .map_err(|_| anyhow::anyhow!("wrong passphrase or modified file"))?;
            let new = match new_passphrase {
                Some(p) => p,
                None => read_secret("new backup passphrase")?,
            };
            if new.chars().count() < 10 {
                bail!("the new passphrase must be at least 10 characters");
            }
            let sealed =
                hush_core::backup::export(&new, hush_core::vault::KdfParams::DEFAULT, &plain, &mut util::rng())
                    .map_err(|e| anyhow::anyhow!("{e}"))?;
            std::fs::write(&out, sealed)?;
            eprintln!("wrote {}", out.display());
            Ok(())
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let (mode, cfg, target, offline, files) = match cli.command {
        Command::New {
            group,
            expires,
            with_passphrase,
            base,
        } => {
            let mode = if group {
                hush_core::link::Mode::Group
            } else {
                hush_core::link::Mode::Direct
            };
            let link = hush_core::link::Link::generate(
                mode,
                util::now_ms(),
                expires.max(1),
                with_passphrase,
                &mut util::rng(),
            );
            println!("{}", link.url(&base));
            return Ok(());
        }
        Command::Backup { action } => return backup(action),
        Command::Chat {
            link,
            group,
            expires,
            out,
            net,
        } => (
            Mode::Chat,
            net.config(out),
            net.target(link, group, expires),
            net.offline,
            vec![],
        ),
        Command::Drop {
            action:
                DropCmd::Rm {
                    link,
                    identity,
                    passphrase,
                },
        } => return sealed::remove(&link, identity, passphrase).await,
        Command::Send {
            files,
            link: None,
            expires,
            p2p_only,
            once,
            many: _,
            to,
            to_self,
            identity,
            wait,
            net,
        } if !net.offline => {
            let cfg = net.config(PathBuf::from("."));
            let opts = sealed::SendOpts {
                files,
                expires_min: expires,
                p2p_only: p2p_only || cfg.blossom.is_empty() && to.is_empty() && !to_self,
                many: !once,
                to,
                to_self,
                identity,
                wait,
                passphrase: net.passphrase.clone(),
            };
            sealed::send(cfg, opts).await?;
            std::process::exit(0);
        }
        Command::Send {
            files,
            link,
            expires,
            net,
            ..
        } => (
            Mode::Send,
            net.config(PathBuf::from(".")),
            net.target(link, false, expires.min(7 * 24 * 60)),
            net.offline,
            hush_app::drops::collect(&files)?,
        ),
        Command::Receive {
            link,
            out,
            identity,
            net,
        } => {
            std::fs::create_dir_all(&out)?;
            if let Ok(locator) = hush_core::link::Locator::parse_sealed(&link) {
                sealed::receive_sealed(locator, identity, out).await?;
                std::process::exit(0);
            }
            if let Ok(parsed) = hush_core::link::Link::parse(&link)
                && parsed.mode == hush_core::link::Mode::Drop
                && !net.offline
            {
                let pass = match (parsed.passphrase, net.passphrase.clone().filter(|p| !p.is_empty())) {
                    (true, None) => Some(read_secret("this link needs a passphrase")?),
                    (true, p) => p,
                    (false, _) => None,
                };
                sealed::receive_link(net.config(out), link, parsed, pass).await?;
                std::process::exit(0);
            }
            (
                Mode::Receive,
                net.config(out),
                net.target(Some(link), false, 60),
                net.offline,
                vec![],
            )
        }
    };
    let mut target = target;
    if let Some(link) = &target.join {
        let parsed = hush_core::link::Link::parse(link).map_err(util::link_error)?;
        if parsed.passphrase && target.passphrase.is_none() {
            target.passphrase = Some(read_secret("this link needs a passphrase")?);
        }
    }
    let (ev_tx, ev_rx) = mpsc::unbounded_channel();
    let app = App::start(cfg, ev_tx, None);
    app.send(Cmd::SetManual(offline));
    let chat = match target.join {
        Some(input) => {
            let passphrase = target.passphrase;
            app.ask(|reply| Cmd::JoinLink {
                input,
                passphrase,
                reply,
            })
            .await?
        }
        None => {
            let (group, ttl_min, passphrase) = (target.group, target.ttl_min, target.passphrase);
            app.ask(|reply| Cmd::CreateLink {
                group,
                ttl_min,
                passphrase,
                reply,
            })
            .await?
            .0
        }
    };
    let reason = drive(app.clone(), chat, mode, offline, files, ev_rx).await?;
    // Give farewells a moment to leave.
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    match reason {
        EndReason::Ended | EndReason::Mismatch => eprintln!("ended: keys erased, nothing was saved"),
        EndReason::PeerLeft => eprintln!("the other side ended the conversation: keys erased"),
        EndReason::Failed => eprintln!("the connection failed"),
        EndReason::Taken => {
            eprintln!("this link was already used by someone else.");
            eprintln!("if it was not the person you expected, the link was intercepted: tell them another way.");
            std::process::exit(3);
        }
        EndReason::Expired => {
            eprintln!("this link has expired");
            std::process::exit(4);
        }
    }
    // Exit now: a pending read on stdin would otherwise keep the runtime alive.
    std::process::exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_codes_split_into_parts_that_join_back() {
        assert_eq!(qr_parts("hushcode:short"), vec!["hushcode:short"]);
        let code = format!("hushcode:{}tagEND", "aB-_".repeat(900));
        let parts = qr_parts(&code);
        assert_eq!(parts.len(), 3);
        let mut joined = String::new();
        for (i, p) in parts.iter().enumerate() {
            assert!(p.len() < QR_PART_MAX + 32);
            let rest = p
                .strip_prefix(&format!("hushpart:tagEND:{}/3:", i + 1))
                .unwrap_or_else(|| {
                    panic!("bad part header: {}", &p[..30]);
                });
            joined.push_str(rest);
            assert!(qrcode::QrCode::new(p.as_bytes()).is_ok());
        }
        assert_eq!(joined, code);
    }

    /// A drop sealed to someone is always stored: it cannot also be peer to peer only.
    #[test]
    fn a_sealed_drop_is_never_peer_to_peer_only() {
        let parse = |args: &[&str]| Cli::try_parse_from([&["hush", "send", "a.txt"], args].concat());
        assert!(parse(&["--p2p-only"]).is_ok());
        assert!(parse(&["--to", "Bob"]).is_ok());
        assert!(parse(&["--to", "Bob", "--p2p-only"]).is_err());
        assert!(parse(&["--self", "--p2p-only"]).is_err());
    }
}
