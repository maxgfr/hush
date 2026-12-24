//! `hush`: post-quantum, end-to-end encrypted chat and file transfer from the terminal, in the same
//! conversations as the web app (https://hush.maxgfr.fr/).

use anyhow::{Result, bail};
use clap::{Args, Parser, Subcommand};
use hush_app::rtc::IceServer;
use hush_app::{
    App, ChatId, ChatKind, Cmd, Config, EndReason, Event, Notice, PathKind, RoomError, RoomOpening, signal, util,
};
use hush_core::room::{MIN_PASSPHRASE, Room, check_passphrase};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{IsTerminal, Write};
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::AsyncBufReadExt;
use tokio::sync::mpsc;

mod sealed;
mod secret;
mod taking;

pub(crate) use secret::read as read_secret;
use taking::{Consent, NothingTaken, Taking, consent};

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
        /// A link, or the id of a room.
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
        pass: LinkPass,
        #[command(flatten)]
        net: NetArgs,
    },
    /// Open a room under an id you choose, easy to say aloud, and chat in it. It is open as long
    /// as someone is in it; others enter with `hush chat ID`.
    Room {
        /// 4 to 32 letters, digits and single hyphens.
        id: String,
        /// Whoever knows a passphrase enters. It is asked for, or read from HUSH_PASSPHRASE.
        #[arg(long, conflicts_with = "approve")]
        passphrase: bool,
        /// Someone in the room lets each person in (the default).
        #[arg(long)]
        approve: bool,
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
        /// Open a room under an id you choose and offer them to everyone who enters, as long as this
        /// runs. You let each person in, or they need the passphrase (--passphrase). Nothing is
        /// stored on a server.
        #[arg(long, value_name = "ID", conflicts_with_all = ["link", "to", "to_self", "once", "many", "wait", "expires"])]
        room: Option<String>,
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
        pass: LinkPass,
        #[command(flatten)]
        net: NetArgs,
    },
    /// Receive files: from a drop link, a drop sealed to you, a conversation link, or a room (its
    /// link or its id).
    ///
    /// In a room entered by approval, anyone who guessed its id can pass for a member: you are asked
    /// before anything is saved, once per person who offers files. With a passphrase, everything
    /// offered is saved.
    ///
    /// Exit codes: 0 everything you wanted is saved, 1 an error or files that did not arrive, 3 the
    /// link was already used, 4 it has expired, 5 you were not let into the room, 6 nobody is in it,
    /// 7 you accepted no one's files.
    #[command(verbatim_doc_comment)]
    Receive {
        #[arg(value_name = "LINK_OR_ID")]
        link: String,
        #[arg(short, long, default_value = ".")]
        out: PathBuf,
        /// Save what anyone in the room offers without asking, for scripts. No effect where nothing
        /// is asked: links, and rooms with a passphrase.
        #[arg(short, long)]
        yes: bool,
        /// Your identity (a backup made by the app), for a drop sealed to you.
        #[arg(long, env = "HUSH_IDENTITY")]
        identity: Option<PathBuf>,
        #[command(flatten)]
        pass: LinkPass,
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
struct LinkPass {
    /// Link passphrase: required to open a protected link, makes a created link protected.
    #[arg(long, env = "HUSH_PASSPHRASE")]
    passphrase: Option<String>,
}

impl LinkPass {
    fn given(self) -> Option<String> {
        self.passphrase.filter(|p| !p.is_empty())
    }
}

#[derive(Args, Clone)]
struct NetArgs {
    /// Your display name.
    #[arg(long, default_value = "")]
    name: String,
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

/// What to open, and its passphrase.
struct Target {
    what: What,
    passphrase: Option<String>,
}

enum What {
    Join(String),
    New { group: bool, ttl_min: u64 },
    Room { id: String, ttl: u64 },
}

impl Target {
    /// The link to join, or a new one.
    fn link(join: Option<String>, group: bool, ttl_min: u64, pass: LinkPass) -> Self {
        Self {
            what: join.map_or(What::New { group, ttl_min }, What::Join),
            passphrase: pass.given(),
        }
    }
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
    /// In a room, offers files to whoever enters.
    Share,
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
        Notice::LetIn { name, by } => format!("{} let {} in", decider(by.as_deref()), someone(name)),
        Notice::TurnedAway { name, by } => {
            format!("{} did not let {} in", decider(by.as_deref()), someone(name))
        }
        Notice::KnocksDropped => {
            "more people ask to enter than can wait: the others are not shown. Whoever knows the id can ask; a passphrase keeps them out (hush room ID --passphrase)".into()
        }
    }
}

fn someone(name: &str) -> &str {
    if name.is_empty() { "someone" } else { name }
}

/// Who decided about a request to enter a room.
fn decider(by: Option<&str>) -> &str {
    by.map_or("you", someone)
}

/// The requests to enter a room that wait for an answer. A number is never used twice: typed as
/// its request goes, it must not let in whoever came next.
#[derive(Default)]
struct Requests {
    last: usize,
    /// Number to digest.
    waiting: BTreeMap<usize, String>,
}

impl Requests {
    fn add(&mut self, digest: String) -> usize {
        self.last += 1;
        self.waiting.insert(self.last, digest);
        self.last
    }

    fn number(&self, digest: &str) -> Option<usize> {
        self.waiting.iter().find(|(_, d)| *d == digest).map(|(n, _)| *n)
    }

    fn gone(&mut self, digest: &str) -> Option<usize> {
        let n = self.number(digest)?;
        self.waiting.remove(&n);
        Some(n)
    }

    /// `/accept N` or `/refuse N`: whether to accept, and whom. `None` for any other line.
    fn answer(&mut self, line: &str) -> Option<(bool, Option<String>)> {
        let mut words = line.split_whitespace();
        let accept = match words.next()? {
            "/accept" => true,
            "/refuse" => false,
            _ => return None,
        };
        let n = words.next().and_then(|n| n.parse().ok());
        let one = words.next().is_none();
        Some((accept, n.filter(|_| one).and_then(|n| self.waiting.remove(&n))))
    }
}

/// Who is there, numbered as the requests are: `/ok` is about the person whose emojis were compared,
/// not about whoever came since.
#[derive(Default)]
struct Members {
    last: usize,
    /// Number to peer and name.
    here: BTreeMap<usize, (String, String)>,
}

impl Members {
    fn add(&mut self, peer: &str, name: String) -> usize {
        self.last += 1;
        self.here.insert(self.last, (peer.into(), name));
        self.last
    }

    fn renamed(&mut self, peer: &str, name: &str) {
        for (p, n) in self.here.values_mut() {
            if p == peer {
                *n = name.into();
            }
        }
    }

    fn left(&mut self, peer: &str) {
        self.here.retain(|_, (p, _)| p != peer);
    }

    fn name(&self, peer: &str) -> &str {
        self.here.values().find(|(p, _)| p == peer).map_or("", |(_, n)| n)
    }

    /// `/ok N` or `/no N`: whether the emojis match, and for whom. The number can be left out when
    /// only one person is there. `None` for any other line.
    fn answer(&self, line: &str) -> Option<(bool, Result<String, String>)> {
        let mut words = line.split_whitespace();
        let ok = match words.next()? {
            "/ok" => true,
            "/no" => false,
            _ => return None,
        };
        let peer = match (words.next(), words.next()) {
            (None, _) if self.here.len() == 1 => self.here.values().next(),
            (Some(n), None) => n.parse().ok().and_then(|n: usize| self.here.get(&n)),
            _ => None,
        };
        let peer = peer.map(|(peer, _)| peer.clone()).ok_or_else(|| {
            let all: Vec<String> = self
                .here
                .iter()
                .map(|(n, (peer, name))| format!("{n} {}", who(name, &peer[..8.min(peer.len())])))
                .collect();
            if all.is_empty() {
                "nobody is there to check".into()
            } else {
                format!(
                    "say whose emojis, as in {} 1: {}",
                    if ok { "/ok" } else { "/no" },
                    all.join(", ")
                )
            }
        });
        Some((ok, peer))
    }
}

/// Prints the conversation's events; returns when it ends.
async fn drive(
    app: App,
    chat: ChatId,
    mode: Mode,
    offline: bool,
    yes: bool,
    files: Vec<hush_app::drops::Source>,
    mut events: mpsc::UnboundedReceiver<Event>,
) -> Result<EndReason> {
    let mut pending_files = files.len();
    let mut offered = false;
    let mut waiting_said = false;
    // In a room: how it is entered, whether we opened it, whether anyone was there with us.
    let mut room: Option<(bool, bool)> = None;
    let mut met = false;
    let mut requests = Requests::default();
    let mut members = Members::default();
    let (mut group, mut room_id) = (false, String::new());
    let mut taking = Taking::default();
    // The files we share and their size, how many could not be, and which of them each person has.
    let (mut shared, mut size, mut unshared) = (0, 0, 0);
    let mut delivered: HashMap<String, HashSet<String>> = HashMap::new();
    let mut stdin = tokio::io::BufReader::new(tokio::io::stdin()).lines();
    let mut interactive = matches!(mode, Mode::Chat | Mode::Share) || offline;
    let short = |peer: &str| peer.chars().take(8).collect::<String>();
    loop {
        tokio::select! {
            ev = events.recv() => {
                let Some(ev) = ev else { return Ok(EndReason::Ended) };
                match ev {
                    Event::ChatOpened { kind: ChatKind::Room { id, passphrase, creator }, url, .. } => {
                        room = Some((passphrase, creator));
                        group = true;
                        room_id.clone_from(&id);
                        if mode == Mode::Receive {
                            match consent(!passphrase, yes, std::io::stdin().is_terminal()) {
                                Ok(c) => taking.consent = c,
                                Err(e) => {
                                    app.send(Cmd::End { chat });
                                    return Err(e);
                                }
                            }
                            interactive = taking.consent == Consent::Ask;
                        }
                        if creator && let Some(url) = url {
                            eprintln!("\nThe room “{id}” is open while someone is in it. Say its id, or send this link:\n");
                            println!("{url}");
                            print_qr(&url);
                            eprintln!("{}", if passphrase {
                                "Whoever knows the passphrase enters: give it another way than the link."
                            } else {
                                "Someone in the room lets each person in: /accept N or /refuse N when they ask."
                            });
                            if mode == Mode::Share {
                                eprintln!("reading {}…", count(files.len()));
                            }
                        }
                    }
                    Event::ChatOpened { url, kind, .. } => {
                        group = matches!(kind, ChatKind::Link { group: true, .. });
                        let Some(url) = url else { continue };
                        eprintln!("\nSend this link (it expires, and a one-to-one link works only once):\n");
                        println!("{url}");
                        print_qr(&url);
                    }
                    Event::ChatStatus { status: hush_app::ChatStatus::Waiting, .. } if !waiting_said => {
                        waiting_said = true;
                        eprintln!("{} (Ctrl-C to cancel)", match room {
                            Some((_, true)) => "waiting for people…",
                            Some((false, false)) => "waiting for someone in the room to let you in…",
                            Some((true, false)) => "waiting for someone in the room… if this lasts, check the passphrase",
                            None => "waiting for the other side…",
                        });
                    }
                    Event::ChatStatus { status: hush_app::ChatStatus::Waiting, .. }
                        if room.is_some() && met && mode == Mode::Receive && taking.nothing_offered() =>
                    {
                        bail!("everyone left the room before offering a file");
                    }
                    Event::ChatStatus { status: hush_app::ChatStatus::Waiting, .. } if room.is_some() && met => {
                        eprintln!("  you are alone in the room: it stays open while you are here");
                    }
                    Event::Knock { digest, name, same_name, .. } => {
                        let n = requests.add(digest);
                        let says = if name.is_empty() {
                            "without giving a name".into()
                        } else {
                            format!("and says their name is “{name}”")
                        };
                        let taken = if same_name { " (as someone here, or who also asks, is called)" } else { "" };
                        eprintln!("\n? request {n}: someone asks to enter, {says}{taken} — /accept {n} or /refuse {n}");
                    }
                    Event::KnockSameName { digest, same_name: true, .. } => {
                        if let Some(n) = requests.number(&digest) {
                            eprintln!("  request {n}: someone else goes by the same name now, be sure who you let in");
                        }
                    }
                    Event::KnockGone { digest, .. } => {
                        if let Some(n) = requests.gone(&digest) { eprintln!("  request {n} no longer waits"); }
                    }
                    Event::Code { code, .. } => {
                        eprintln!("\nShow this code to the other side (or paste theirs with /code <code>):\n");
                        println!("{code}");
                        print_qr(&code);
                    }
                    Event::PeerJoined { peer, name, sas, .. } => {
                        met = true;
                        // They may have been here before, under the same tag: they start again.
                        delivered.remove(&peer);
                        let n = members.add(&peer, name.clone());
                        eprintln!("\n✓ encrypted session with {} (ML-KEM-1024 + P-384)", who(&name, &short(&peer)));
                        let emojis = format!("{}  ({})", hush_core::sas::render(&sas), hush_core::sas::names(&sas));
                        if mode == Mode::Receive { taking.met(&peer, name, emojis.clone()); }
                        if !sas.is_empty() {
                            eprintln!("  compare these emojis with them: {emojis}");
                            if matches!(mode, Mode::Chat | Mode::Share) {
                                if group {
                                    eprintln!("  type /ok {n} if they match, /no {n} if not");
                                } else {
                                    eprintln!("  type /ok if they match, /no if not");
                                }
                            }
                        }
                        if mode == Mode::Send && !offered {
                            offered = true;
                            for f in &files { app.send(Cmd::SendFileAs { chat, path: f.path.clone(), rel: f.rel.clone() }); }
                        }
                    }
                    Event::PeerRenamed { peer, name, .. } => {
                        members.renamed(&peer, &name);
                        taking.renamed(&peer, name);
                    }
                    Event::PeerPath { peer, path, .. } => {
                        if path != PathKind::Connecting { taking.reachable(&peer, tokio::time::Instant::now()); }
                        match path {
                            PathKind::Direct => eprintln!("  direct path to {}", short(&peer)),
                            PathKind::Relayed => eprintln!("  no direct path to {}, relayed (still end-to-end encrypted)", short(&peer)),
                            PathKind::Local(_) | PathKind::Connecting => {}
                        }
                    }
                    Event::PeerAway { peer, away, .. } => {
                        taking.away(&peer, away);
                        let name = who(members.name(&peer), &short(&peer));
                        eprintln!("  {}", if away {
                            format!("nothing has come from {name} for a while: they may be gone")
                        } else {
                            format!("{name} is there again")
                        });
                    }
                    Event::Sharing { peer, more, missing, .. } if mode == Mode::Receive => {
                        taking.sharing(&peer, more, missing, tokio::time::Instant::now());
                        let from = who(members.name(&peer), &short(&peer));
                        if more { eprintln!("{from} has files to offer…"); }
                        if missing > 0 { eprintln!("  ✗ {from} could not read {} of those they share", count(missing)); }
                    }
                    Event::PeerVerified { peer, by_me: true, by_peer: true, .. } => {
                        eprintln!("  ✓ verified by both sides ({})", short(&peer));
                    }
                    // Continuation lines are indented so a message cannot pass for another line.
                    Event::Message { peer: Some(peer), author, text, .. } => {
                        println!("{}: {}", who(&author, &short(&peer)), text.replace('\n', "\n    "));
                    }
                    Event::FileOffered { peer: Some(peer), id, name, size, .. } => {
                        let from = who(members.name(&peer), &short(&peer));
                        if mode != Mode::Receive {
                            eprintln!("{from} offers {name} ({}) — /get {id}", human(size));
                        } else if taking.offered(&peer, &id, &name, size, tokio::time::Instant::now()) {
                            eprintln!("{from} offers {name} ({})", human(size));
                            app.send(Cmd::GetFile { chat, id });
                        }
                    }
                    Event::FileOffered { peer: None, size: s, .. } if mode == Mode::Share => {
                        shared += 1;
                        size += s;
                    }
                    Event::Shared { failed, .. } if mode == Mode::Share => {
                        unshared = failed;
                        if shared == 0 {
                            eprintln!("  none of the files could be read: there is nothing to share");
                            app.send(Cmd::End { chat });
                            continue;
                        }
                        eprintln!(
                            "Sharing {} ({}) with everyone who enters, as long as this runs. They can use `hush receive {room_id}`.",
                            count(shared),
                            human(size)
                        );
                        if failed > 0 { eprintln!("  ✗ {} could not be read, and nobody gets them", count(failed)); }
                    }
                    Event::FileOffered { peer: None, id, name, size, .. } => {
                        eprintln!("  offered {name} ({size} bytes) as {id}");
                    }
                    Event::FileProgress { done, total, .. } => {
                        eprint!("\r  receiving… {:>3}% ({} / {})", done * 100 / total.max(1), human(done), human(total));
                        let _ = std::io::stderr().flush();
                    }
                    Event::FileSaved { id, path, .. } => {
                        eprintln!("\n  ✓ saved {} (SHA-256 verified)", path.display());
                        taking.over(&id, true);
                    }
                    Event::FileFailed { id, reason, .. } => {
                        eprintln!("\n  ✗ {id}: {reason}");
                        taking.over(&id, false);
                    }
                    Event::MessageDeleted { id, .. } => {
                        if taking.withdrawn(&id, tokio::time::Instant::now()) {
                            eprintln!("\n  they took their files back: nothing to answer any more");
                        }
                    }
                    Event::FileDelivered { id, peer, .. } if mode == Mode::Share => {
                        let has = delivered.entry(peer.clone()).or_default();
                        if has.insert(id) && has.len() == shared {
                            let name = who(members.name(&peer), &short(&peer));
                            let what = if unshared == 0 {
                                format!("everything ({}", count(shared))
                            } else {
                                format!("the {} you share, not the {unshared} that could not be read (", count(shared))
                            };
                            eprintln!("  ✓ {name} has {what}, SHA-256 verified on their side)");
                        }
                    }
                    Event::FileDelivered { id, peer, .. } => {
                        eprintln!("  ✓ {id} delivered to {}", short(&peer));
                        pending_files = pending_files.saturating_sub(1);
                        if mode == Mode::Send && pending_files == 0 {
                            // Let the last chunks drain before saying goodbye.
                            tokio::time::sleep(Duration::from_secs(2)).await;
                            app.send(Cmd::End { chat });
                        }
                    }
                    Event::PeerLeft { peer, name, .. } => {
                        members.left(&peer);
                        delivered.remove(&peer);
                        let asked = taking.left(&peer, tokio::time::Instant::now());
                        let gone = if asked { ": nothing to answer any more" } else { "" };
                        eprintln!("{}{} left{gone}", if asked { "\n" } else { "" }, who(&name, &short(&peer)));
                    }
                    Event::Notice { notice: n, .. } => {
                        if !matches!(n, Notice::Joined { .. } | Notice::Left { .. }) { eprintln!("  {}", notice(&n)); }
                    }
                    Event::ChatEnded { chat: c, reason } if c == chat => {
                        if room.is_some() && mode == Mode::Receive { taking.result()?; }
                        if unshared > 0 {
                            bail!("{} of {} files were not shared: they could not be read", unshared, unshared + shared);
                        }
                        return Ok(reason);
                    }
                    _ => {}
                }
            }
            line = stdin.next_line(), if interactive => {
                // In a room, `receive` reads the answers to its questions, and nothing else.
                if mode == Mode::Receive && room.is_some() {
                    let now = tokio::time::Instant::now();
                    match line {
                        Ok(Some(line)) => match taking.answer(&line, now) {
                            Some(a) if a.yes => {
                                eprintln!("  saving {} from {}", count(a.files.len()), a.name);
                                for id in a.files { app.send(Cmd::GetFile { chat, id }); }
                            }
                            Some(a) => eprintln!("  nothing is taken from {}", a.name),
                            None => {}
                        },
                        _ => {
                            interactive = false;
                            taking.closed(now);
                            eprintln!("\n  no more answers: nothing else is saved");
                        }
                    }
                    continue;
                }
                let Ok(Some(line)) = line else {
                    // Nothing more to read. A script may well send files without a terminal.
                    interactive = false;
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
                } else if let Some((ok, peer)) = members.answer(l) {
                    let peer = match peer {
                        Ok(peer) => Some(peer),
                        Err(e) => {
                            eprintln!("  {e}");
                            continue;
                        }
                    };
                    if !ok { eprintln!("  the emojis did not match: connection closed"); }
                    Cmd::Verify { chat, peer, ok }
                } else if let Some((accept, digest)) = requests.answer(l) {
                    match digest {
                        Some(digest) if accept => Cmd::Admit { chat, digest },
                        Some(digest) => Cmd::Refuse { chat, digest },
                        None => {
                            eprintln!("  no such request: give the number of one that waits, as in /accept 1");
                            continue;
                        }
                    }
                } else if l == "/quit" || l == "/end" {
                    Cmd::End { chat }
                } else if l == "/help" {
                    eprintln!("/file PATH  send a file · /get ID  download an offered file · /ok N /no N  their emojis match or not (N: only when several people are here) · /code CODE  paste a code · /accept N /refuse N  answer a request to enter the room · /quit  end and erase");
                    continue;
                } else if mode == Mode::Share {
                    eprintln!("  this only shares files: /accept N or /refuse N, /ok N or /no N for the emojis, /quit to stop");
                    continue;
                } else {
                    Cmd::Send { chat, text: line }
                };
                app.send(cmd);
            }
            () = quiet(taking.done_at()), if mode == Mode::Receive && room.is_some() => {
                taking.leaving();
                app.send(Cmd::End { chat });
            }
            () = quiet(taking.ask_at()), if mode == Mode::Receive => {
                if let Some(question) = taking.ask() {
                    eprint!("{question}");
                    let _ = std::io::stderr().flush();
                }
            }
            _ = tokio::signal::ctrl_c() => app.send(Cmd::End { chat }),
        }
    }
}

/// Waits until then, or for ever.
async fn quiet(until: Option<tokio::time::Instant>) {
    match until {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

fn count(files: usize) -> String {
    format!("{files} file{}", if files == 1 { "" } else { "s" })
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

fn new_room_passphrase() -> Result<String> {
    let pass = match std::env::var("HUSH_PASSPHRASE") {
        Ok(p) if !p.is_empty() => p,
        _ => read_secret(&format!("room passphrase (at least {MIN_PASSPHRASE} characters)"))?,
    };
    check_passphrase(&pass).map_err(|_| RoomError::ShortPassphrase)?;
    Ok(pass)
}

async fn open_room(app: &App, id: String, passphrase: Option<String>, ttl: u64) -> Result<ChatId> {
    eprintln!("checking that “{id}” is free…");
    let opening = app
        .ask(|reply| Cmd::OpenRoom {
            id: id.clone(),
            passphrase,
            ttl,
            reply,
        })
        .await?;
    match opening {
        RoomOpening::Opened { chat, .. } => Ok(chat),
        RoomOpening::AlreadyOpen { passphrase } => {
            let how = if passphrase {
                "with its passphrase"
            } else {
                "and someone in it lets you in"
            };
            bail!("“{id}” is already open: join it with `hush chat {id}`, {how}, or choose another id")
        }
    }
}

async fn join_room(app: &App, input: String, room: &Room, mut passphrase: Option<String>) -> Result<ChatId> {
    let id = room.id();
    let ask = |input: String, passphrase: Option<String>| {
        app.ask(|reply| Cmd::JoinRoom {
            input,
            passphrase,
            reply,
        })
    };
    if room.passphrase() && passphrase.is_none() {
        passphrase = Some(read_secret("this room needs a passphrase")?);
    }
    eprintln!("looking for “{id}”…");
    let with_passphrase = passphrase.is_some();
    let mut joined = ask(input, passphrase).await;
    let failed = |j: &Result<ChatId>, with: RoomError| j.as_ref().err().and_then(|e| e.downcast_ref()) == Some(&with);
    if failed(&joined, RoomError::PassphraseNeeded) && !with_passphrase {
        // The id did not say so, a member did: its link does, and nobody is asked again.
        let link = Room::new(id, true).map_err(|_| RoomError::BadId)?.fragment();
        joined = ask(link, Some(read_secret("this room needs a passphrase")?)).await;
    }
    if failed(&joined, RoomError::NobodyThere) {
        if with_passphrase {
            eprintln!("nobody is in a room “{id}” entered with a passphrase.");
        } else {
            eprintln!("nobody is in “{id}”.");
        }
        eprintln!("a room is open only while someone is in it: check the id, or open it with `hush room {id}`.");
        std::process::exit(6);
    }
    joined
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let mut yes = false;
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
            pass,
            net,
        } => (
            Mode::Chat,
            net.config(out),
            Target::link(link, group, expires, pass),
            net.offline,
            vec![],
        ),
        Command::Room {
            id,
            passphrase,
            approve: _,
            out,
            net,
        } => {
            let id = Room::new(&id, false).map_err(|_| RoomError::BadId)?.id().to_string();
            let passphrase = if passphrase { Some(new_room_passphrase()?) } else { None };
            let ttl = net.ttl;
            let what = What::Room { id, ttl };
            (
                Mode::Chat,
                net.config(out),
                Target { what, passphrase },
                net.offline,
                vec![],
            )
        }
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
            room: Some(id),
            pass,
            net,
            ..
        } => {
            let id = Room::new(&id, false).map_err(|_| RoomError::BadId)?.id().to_string();
            let what = What::Room { id, ttl: net.ttl };
            let passphrase = pass.given();
            (
                Mode::Share,
                net.config(PathBuf::from(".")),
                Target { what, passphrase },
                net.offline,
                hush_app::drops::collect(&files)?,
            )
        }
        Command::Send {
            files,
            link: None,
            room: None,
            expires,
            p2p_only,
            once,
            many: _,
            to,
            to_self,
            identity,
            wait,
            pass,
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
                passphrase: pass.passphrase,
            };
            sealed::send(cfg, opts).await?;
            std::process::exit(0);
        }
        Command::Send {
            files,
            link,
            expires,
            pass,
            net,
            ..
        } => (
            Mode::Send,
            net.config(PathBuf::from(".")),
            Target::link(link, false, expires.min(7 * 24 * 60), pass),
            net.offline,
            hush_app::drops::collect(&files)?,
        ),
        Command::Receive {
            link,
            out,
            yes: without_asking,
            identity,
            pass,
            net,
        } => {
            yes = without_asking;
            std::fs::create_dir_all(&out)?;
            if let Ok(locator) = hush_core::link::Locator::parse_sealed(&link) {
                sealed::receive_sealed(locator, identity, out).await?;
                std::process::exit(0);
            }
            if let Ok(parsed) = hush_core::link::Link::parse(&link)
                && parsed.mode == hush_core::link::Mode::Drop
                && !net.offline
            {
                let pass = match (parsed.passphrase, pass.given()) {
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
                Target::link(Some(link), false, 60, pass),
                net.offline,
                vec![],
            )
        }
    };
    let mut target = target;
    // `send` only opens one: its files go to everyone in the room, not into someone else's.
    let room = match &target.what {
        What::Room { id, .. } => Room::new(id, target.passphrase.is_some()).ok(),
        What::Join(input) if mode != Mode::Send => Room::parse(input).or_else(|_| Room::new(input, false)).ok(),
        _ => None,
    };
    if room.is_some() && offline {
        bail!("a room is found through the relays: --offline is for links");
    }
    // A link says how the room is entered; an id alone does not, and is checked once a member tells.
    if let (What::Join(input), Mode::Receive) = (&target.what, mode)
        && let Ok(room) = Room::parse(input)
    {
        consent(!room.passphrase(), yes, std::io::stdin().is_terminal())?;
    }
    if let (What::Join(link), None) = (&target.what, &room) {
        let parsed = hush_core::link::Link::parse(link).map_err(util::link_error)?;
        if parsed.passphrase && target.passphrase.is_none() {
            target.passphrase = Some(read_secret("this link needs a passphrase")?);
        }
    }
    let (ev_tx, ev_rx) = mpsc::unbounded_channel();
    let app = App::start(cfg, ev_tx, None);
    app.send(Cmd::SetManual(offline));
    let passphrase = target.passphrase;
    let chat = match (target.what, room) {
        (What::Room { id, ttl }, _) => open_room(&app, id, passphrase, ttl).await?,
        (What::Join(input), Some(room)) => join_room(&app, input, &room, passphrase).await?,
        (What::Join(input), None) => {
            app.ask(|reply| Cmd::JoinLink {
                input,
                passphrase,
                reply,
            })
            .await?
        }
        (What::New { group, ttl_min }, _) => {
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
    if mode == Mode::Share {
        app.send(Cmd::ShareFiles {
            chat,
            files: files.iter().map(|f| (f.path.clone(), f.rel.clone())).collect(),
        });
    }
    let taking = mode == Mode::Receive;
    let reason = drive(app.clone(), chat, mode, offline, yes, files, ev_rx).await;
    // Give farewells a moment to leave.
    tokio::time::sleep(Duration::from_millis(300)).await;
    // Exits by itself in every case: a pending read on stdin would otherwise keep the runtime alive.
    let reason = reason.unwrap_or_else(|e| {
        if e.is::<NothingTaken>() {
            eprintln!("{e}");
            std::process::exit(7);
        }
        eprintln!("Error: {e:?}");
        std::process::exit(1);
    });
    match reason {
        EndReason::Ended if taking => eprintln!("done: keys erased"),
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
        EndReason::Refused => {
            eprintln!("you were not let into the room");
            std::process::exit(5);
        }
    }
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

    /// Files sent by id are stored nowhere and addressed to nobody in particular.
    #[test]
    fn files_sent_by_id_take_no_option_of_a_copy_or_an_addressee() {
        let parse =
            |args: &[&str]| Cli::try_parse_from([&["hush", "send", "a.txt", "--room", "max-team"], args].concat());
        assert!(parse(&[]).is_ok());
        assert!(parse(&["--passphrase", "correct horse battery", "--name", "Alice"]).is_ok());
        for args in [
            &["--to", "Bob"][..],
            &["--self"],
            &["--wait"],
            &["--once"],
            &["--many"],
            &["--expires", "60"],
            &["--link", "https://hush.maxgfr.fr/#x"],
        ] {
            let e = parse(args).err().unwrap_or_else(|| panic!("{args:?} is accepted"));
            assert_eq!(e.kind(), clap::error::ErrorKind::ArgumentConflict, "{args:?}");
            assert!(e.to_string().contains("--room"), "{e}");
        }
    }

    #[test]
    fn a_request_keeps_its_number_and_no_other_gets_it() {
        let mut r = Requests::default();
        assert_eq!((r.add("a".into()), r.add("b".into()), r.add("c".into())), (1, 2, 3));
        assert_eq!(r.gone("b"), Some(2));
        assert_eq!(r.gone("b"), None);
        assert_eq!(r.add("d".into()), 4);
        assert_eq!(r.answer("/accept 2"), Some((true, None)), "gone");
        assert_eq!(r.answer("/accept  3"), Some((true, Some("c".into()))));
        assert_eq!(r.answer("/accept 3"), Some((true, None)), "answered");
        assert_eq!(r.answer("/refuse 1"), Some((false, Some("a".into()))));
        // Never taken for a message, nor guessed at.
        for typo in ["/accept", "/accept d", "/accept 4 1", "/refuse -4"] {
            assert!(matches!(r.answer(typo), Some((_, None))), "{typo}");
        }
        assert_eq!(r.answer("/accepted 4"), None);
        assert_eq!(r.answer("accept 4"), None);
        assert_eq!(r.waiting.len(), 1);
    }

    #[test]
    fn emojis_are_compared_with_one_person_at_a_time() {
        let mut m = Members::default();
        let refused = |m: &Members, line: &str| m.answer(line).unwrap().1.unwrap_err();
        assert!(refused(&m, "/ok").contains("nobody"));
        assert_eq!((m.add("aaaaaaaaaa", "Bob".into()), m.name("aaaaaaaaaa")), (1, "Bob"));
        let bob = || Ok("aaaaaaaaaa".to_string());
        assert_eq!(m.answer("/ok"), Some((true, bob())));
        assert_eq!(m.answer("/no 1"), Some((false, bob())));
        // Whoever came since was not compared with anyone.
        assert_eq!(m.add("bbbbbbbbbb", String::new()), 2);
        m.renamed("aaaaaaaaaa", "Robert");
        let e = refused(&m, "/ok");
        assert!(e.contains("/ok 1") && e.contains("1 Robert, 2 peer bbbbbbbb"), "{e}");
        assert_eq!(m.answer(" /ok  1 "), Some((true, bob())));
        for typo in ["/ok 3", "/no Bob", "/ok 1 2", "/no way", "/ok -1"] {
            assert!(m.answer(typo).unwrap().1.is_err(), "{typo}");
        }
        assert_eq!(m.answer("/okay"), None);
        // A number is not used again, even when the same person comes back.
        m.left("bbbbbbbbbb");
        assert_eq!(m.add("bbbbbbbbbb", "Bob".into()), 3);
        assert!(m.answer("/ok 2").unwrap().1.is_err());
    }

    /// The passphrase of a new room is never an argument: other users of the machine see those.
    #[test]
    fn a_room_takes_no_passphrase_on_the_command_line() {
        let parse = |args: &[&str]| Cli::try_parse_from([&["hush", "room"], args].concat());
        assert!(parse(&["max-team"]).is_ok());
        assert!(parse(&["max-team", "--approve"]).is_ok());
        assert!(parse(&["max-team", "--passphrase"]).is_ok());
        assert!(parse(&["max-team", "--passphrase", "correct horse battery"]).is_err());
        assert!(parse(&["max-team", "--passphrase=correct horse battery"]).is_err());
        assert!(parse(&["max-team", "--passphrase", "--approve"]).is_err());
    }
}
