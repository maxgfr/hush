//! What the apps ask of the engine, and what it tells them.

use std::path::PathBuf;

use crate::rtc::IceServer;
use crate::signal::{LinkId, SignalConfig};
use crate::store::VaultState;

/// A conversation: one link (one-to-one or a group), one saved contact, or someone met by
/// identifier.
pub type ChatId = u64;

/// How the engine is set up. Everything but `out_dir` and `data_dir` can change later.
#[derive(Clone, Debug)]
pub struct Config {
    /// Our display name, sent to peers.
    pub name: String,
    /// Base URL of printed links (`https://hush.maxgfr.fr/`).
    pub base: String,
    pub signal: SignalConfig,
    pub ice_servers: Vec<IceServer>,
    /// Only use TURN: peers never learn our IP address.
    pub relay_only: bool,
    /// Where received files are saved.
    pub out_dir: PathBuf,
    /// Where the vault lives; `None` keeps nothing on disk.
    pub data_dir: Option<PathBuf>,
    /// Look for peers over Bluetooth and Wi-Fi (the app provides the links).
    pub local: bool,
    /// Message timer for what we send, in seconds (0 = off).
    pub ttl: u64,
    /// Delete received files when they disappear, when their sender deletes them, and when the
    /// conversation ends: the phone apps keep them where nothing else could reach them later.
    /// The CLI saves into a folder the user chose, and leaves them there.
    pub discard_files: bool,
    /// Blossom servers that keep a sealed copy of a file when no direct path carries it (empty:
    /// files need a direct path).
    pub blossom: Vec<String>,
}

/// What kind of link a nearby connection is, which decides its framing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LocalKind {
    /// A byte stream: TCP over Wi-Fi, or a Bluetooth L2CAP channel.
    Stream,
    /// Small packets of at most `mtu` bytes: Bluetooth GATT writes and notifications.
    Packets { mtu: u32 },
}

/// Which medium a nearby link uses, for display.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LocalMedium {
    Bluetooth,
    Wifi,
}

/// The native side of nearby links (Bluetooth LE, Wi-Fi). Calls arrive from the engine's thread.
pub trait LocalHost: Send + Sync {
    /// Advertise these tokens (16 bytes each; empty: stop advertising).
    fn advertise(&self, tokens: Vec<Vec<u8>>);
    /// Look for devices advertising any of these tokens (empty: stop scanning).
    fn scan(&self, tokens: Vec<Vec<u8>>);
    /// Write bytes on a link, in order.
    fn send(&self, link: LinkId, data: Vec<u8>);
    /// Close a link.
    fn close(&self, link: LinkId);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathKind {
    /// No working path yet.
    Connecting,
    /// A nearby link.
    Local(LocalMedium),
    /// A direct WebRTC connection (or through TURN).
    Direct,
    /// Relayed through the signaling servers, still end-to-end encrypted.
    Relayed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatStatus {
    /// Waiting for someone to open the link (or for the contact to come online).
    Waiting,
    Connecting,
    Open,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EndReason {
    /// We ended it.
    Ended,
    /// The other side ended it (one-to-one).
    PeerLeft,
    /// Someone else already opened this one-to-one link: it may have leaked.
    Taken,
    Expired,
    /// The emojis did not match.
    Mismatch,
    /// The handshake failed or timed out.
    Failed,
    /// A member of the room did not let us in.
    Refused,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChatKind {
    Link {
        group: bool,
        creator: bool,
    },
    /// A group under a chosen id, open as long as someone is in it.
    Room {
        id: String,
        /// Entered with a passphrase; by approval otherwise.
        passphrase: bool,
        creator: bool,
    },
    Contact {
        key: String,
    },
    /// Someone met through an identifier, not saved (yet).
    Stranger {
        id: String,
    },
}

/// Something to say in a conversation; the apps word it in their language.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Notice {
    Joined {
        name: String,
    },
    Left {
        name: String,
    },
    Renamed {
        old: String,
        name: String,
    },
    Locked {
        by: String,
        locked: bool,
    },
    ContactSaved {
        name: String,
    },
    /// We sent our card; waiting for theirs.
    ContactWaiting {
        name: String,
    },
    /// Saving a contact needs the emojis compared by both sides first.
    VerifyFirst,
    /// Saving a contact needs an unlocked vault.
    VaultNeeded,
    FilesNeedDirect,
    CannotSend {
        reason: String,
    },
    NotACode,
    /// Someone was let into the room, by us (`None`) or by another member.
    LetIn {
        name: String,
        by: Option<String>,
    },
    TurnedAway {
        name: String,
        by: Option<String>,
    },
    /// So many people wait for an answer that others who ask to enter are not shown.
    KnocksDropped,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ContactInfo {
    pub key: String,
    pub id: String,
    pub name: String,
    pub history: bool,
    pub online: bool,
    /// The open conversation with this contact, if any.
    pub chat: Option<ChatId>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestInfo {
    /// Requester's identifier (`hush1…`).
    pub id: String,
    pub name: String,
    pub note: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LookupState {
    Searching,
    Requested,
    NotFound,
    Declined,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    ChatOpened {
        chat: ChatId,
        kind: ChatKind,
        /// The link to share, for a link we created or any room.
        url: Option<String>,
        /// `None` for a contact or a room: they do not expire.
        expires_ms: Option<u64>,
    },
    ChatStatus {
        chat: ChatId,
        status: ChatStatus,
    },
    /// A hand-carried code to show (offline mode).
    Code {
        chat: ChatId,
        code: String,
    },
    PeerJoined {
        chat: ChatId,
        peer: String,
        name: String,
        /// Emoji indices to compare (empty for contacts, verified when saved).
        sas: Vec<u8>,
        verified: bool,
    },
    PeerRenamed {
        chat: ChatId,
        peer: String,
        name: String,
    },
    PeerVerified {
        chat: ChatId,
        peer: String,
        by_me: bool,
        by_peer: bool,
    },
    PeerPath {
        chat: ChatId,
        peer: String,
        path: PathKind,
    },
    /// Nothing came from this member of a room for a few minutes, or it is heard again. It stays a
    /// member, unless someone else needs the place.
    PeerAway {
        chat: ChatId,
        peer: String,
        away: bool,
    },
    PeerLeft {
        chat: ChatId,
        peer: String,
        name: String,
    },
    Locked {
        chat: ChatId,
        locked: bool,
    },
    Message {
        chat: ChatId,
        /// `None` for our own messages.
        peer: Option<String>,
        id: String,
        author: String,
        text: String,
        ts: u64,
        expires_at: Option<u64>,
        /// Restored from kept history rather than just received.
        past: bool,
    },
    MessageDeleted {
        chat: ChatId,
        id: String,
    },
    FileOffered {
        chat: ChatId,
        peer: Option<String>,
        id: String,
        name: String,
        size: u64,
        mime: String,
        expires_at: Option<u64>,
    },
    FileProgress {
        chat: ChatId,
        id: String,
        done: u64,
        total: u64,
    },
    FileSaved {
        chat: ChatId,
        id: String,
        path: PathBuf,
    },
    FileFailed {
        chat: ChatId,
        id: String,
        reason: String,
    },
    /// The receiver confirmed one of our files arrived intact.
    FileDelivered {
        chat: ChatId,
        id: String,
        peer: String,
    },
    /// The files of a `Cmd::ShareFiles` were read: this many are on offer from now on, and that many
    /// are not (a `Notice` said why).
    Shared {
        chat: ChatId,
        files: usize,
        failed: usize,
    },
    /// This member of a room still has files to offer, or offered all those it shares, but for the
    /// `missing` ones that it could not read.
    Sharing {
        chat: ChatId,
        peer: String,
        more: bool,
        missing: usize,
    },
    Notice {
        chat: ChatId,
        notice: Notice,
    },
    /// Someone asks to enter a room we are in: answer with `Cmd::Admit` or `Cmd::Refuse`.
    Knock {
        chat: ChatId,
        /// What the answer is about (`H(HS1)`, base64url).
        digest: String,
        /// What they typed, cleaned: nothing proves it. May be empty.
        name: String,
        /// Someone in the room, or someone else who waits, goes by that name.
        same_name: bool,
    },
    /// That changed since.
    KnockSameName {
        chat: ChatId,
        digest: String,
        same_name: bool,
    },
    /// Nothing to answer any more: decided (by any member), silent, or the room is locked or full.
    KnockGone {
        chat: ChatId,
        digest: String,
    },
    /// A verified peer offers to save each other as contacts.
    CardOffer {
        chat: ChatId,
        peer: String,
        name: String,
        id: String,
    },
    ChatEnded {
        chat: ChatId,
        reason: EndReason,
    },
    Vault(VaultState),
    /// Our identifier, once we have one.
    Identity(Option<String>),
    Contacts(Vec<ContactInfo>),
    Requests(Vec<RequestInfo>),
    Reachable(bool),
    Lookup {
        id: String,
        state: LookupState,
        chat: Option<ChatId>,
    },
}

/// What came of asking to open a room.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RoomOpening {
    Opened {
        chat: ChatId,
        url: String,
    },
    /// Someone is in it already: nothing was opened, join it instead.
    AlreadyOpen {
        passphrase: bool,
    },
}

/// Why a room was not opened or entered (inside the `anyhow::Error` of the reply).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RoomError {
    BadId,
    /// To open one: under `hush_core::room::MIN_PASSPHRASE` characters.
    ShortPassphrase,
    NobodyThere,
    PassphraseNeeded,
    /// The link says that the room is entered by approval, and a passphrase was given.
    PassphraseUnused,
    /// This engine is already in it, at its door, or looking for it.
    AlreadyHere,
}

impl std::fmt::Display for RoomError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        use hush_core::room::{MAX_ID, MIN_ID, MIN_PASSPHRASE};
        match self {
            Self::BadId => write!(
                f,
                "a room id is {MIN_ID} to {MAX_ID} letters without accents and digits, with single hyphens between them if you like, and does not start with hush1"
            ),
            Self::ShortPassphrase => write!(f, "a room's passphrase has at least {MIN_PASSPHRASE} characters"),
            Self::NobodyThere => f.write_str("nobody is in this room"),
            Self::PassphraseNeeded => f.write_str("this room needs a passphrase"),
            Self::PassphraseUnused => f.write_str(
                "this link opens a room that takes no passphrase, but asks its members: check the link, or leave the passphrase out",
            ),
            Self::AlreadyHere => f.write_str("this room is already open here"),
        }
    }
}

impl std::error::Error for RoomError {}
