//! Named rooms (`PROTOCOL.md` §10), as in `web/src/app/{room,room-flow}.ts`: a group under an id
//! someone chose. The id can be guessed, so it only leads to the room: entering takes the room's
//! passphrase, or the approval of a member.
//!
//! ```text
//! guest    ──KNOCK {proof of work, HS1}──▶ everyone    (every 6 s, for those who missed it)
//! member   ──admit {H(HS1)}──────────────▶ the other members, on their sessions
//! members  ──HS2─────────────────────────▶ guest       (then as in any group)
//! ```
//!
//! Anything on the channel may come from a stranger: what it can make us keep is bounded, and
//! nothing that costs us (a connection, our addresses in an HS2) happens before the approval.

use std::collections::VecDeque;

use hush_core::kdf::sha256;
use hush_core::pow;
use hush_core::room::{Room, check_passphrase, here_passphrase, knock, knock_challenge, split_knock};

use super::*;
use crate::api::RoomError;
use crate::proto::Hello;

const LOOKUP_EVERY: Duration = Duration::from_secs(2);
const LOOKUP_TRIES: u32 = 3;
/// At most one answer per second to those who ask whether the room is open.
const HERE_EVERY: Duration = Duration::from_secs(1);
/// Knocks waiting for an answer, and how long one is kept once its guest falls silent.
const MAX_KNOCKS: usize = 20;
const KNOCK_KEPT: Duration = Duration::from_secs(30);
/// Decisions remembered, and for how long. The oldest go first, whoever they come from.
const MAX_DECISIONS: usize = 64;
const DECISION_KEPT: Duration = Duration::from_secs(5 * 60);
/// Knocks that find the list full are signalled at most this often.
const FULL_EVERY: Duration = Duration::from_secs(5 * 60);
/// With a passphrase, an HS1 is good for this long (it says when it was made), and those that led to
/// a session are remembered for longer than that. Its guest makes a new one in time.
const HS1_AGE_MS: u64 = 10 * 60_000;
pub(super) const ASK_AFRESH: Duration = Duration::from_secs(5 * 60);
const MAX_USED: usize = 1024;
const USED_KEPT: Duration = Duration::from_secs(20 * 60);
/// A refused guest still knocking missed our TAKEN: it is told again, at most this often.
const TAKEN_EVERY: Duration = Duration::from_secs(5);
/// Once in, a guest still asks this many times, for the members who missed it.
const ROUNDS_INSIDE: u32 = 5;

/// `H(HS1)`: what a decision is about.
type Digest = [u8; 32];

struct Knock {
    digest: Digest,
    name: String,
    /// The first tag that sent it: the one we would answer.
    from: PeerTag,
    hs1: Vec<u8>,
    last: Instant,
    /// A member, or someone else who waits, goes by that name.
    same_name: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Verdict {
    Admit,
    Refuse,
    /// Admitted and connected since: this HS1 is spent.
    Entered,
}

/// Who decided. Only what our own user did is told to newcomers (see `room_joined`).
#[derive(Clone, Debug, PartialEq, Eq)]
enum By {
    Us,
    /// Another member, under this name.
    Peer(Option<String>),
}

struct Decision {
    digest: Digest,
    verdict: Verdict,
    decided: Instant,
    until: Instant,
    /// The tag it holds for, once its knock came.
    tag: Option<PeerTag>,
    by: By,
    /// When we last told them that we refused.
    told: Option<Instant>,
}

/// What to do with a knock, before anything is checked or read in it.
#[derive(Debug, PartialEq, Eq)]
enum Heard {
    Ignore,
    /// Never seen, and too many others wait already.
    Full,
    /// Never seen, or admitted before it reached us: check it.
    New,
    Admitted,
    TellAgain,
}

/// Whether a guest asks once more.
pub(super) enum Round {
    Ask,
    /// Everyone had time to answer. No HS2 is taken any more: by approval anyone who guesses the
    /// id could send one, and would sit in the room, in our eyes only, without any approval.
    Settled,
}

/// What a room has more than a group link.
pub(super) struct RoomState {
    room: Room,
    pub passphrase: bool,
    /// Let in once: we belong to the room from then on, even alone in it.
    pub entered: bool,
    rounds: u32,
    /// Our knock, and the day its proof of work is for.
    stamped: Option<(u32, Vec<u8>)>,
    stamping: bool,
    /// When our present HS1 was made.
    pub asked_at: Instant,
    last_here: Option<Instant>,
    /// Oldest first.
    knocks: Vec<Knock>,
    decisions: Vec<Decision>,
    /// With a passphrase: the HS1s that led to a session, oldest first.
    used: VecDeque<(Digest, Instant)>,
    /// When we last said that knocks are dropped.
    told_full: Option<Instant>,
}

impl RoomState {
    pub fn new(room: Room) -> Self {
        Self {
            passphrase: room.passphrase(),
            room,
            entered: false,
            rounds: 0,
            stamped: None,
            stamping: false,
            asked_at: Instant::now(),
            last_here: None,
            knocks: Vec::new(),
            decisions: Vec::new(),
            used: VecDeque::new(),
            told_full: None,
        }
    }

    pub fn kind(&self, creator: bool) -> ChatKind {
        ChatKind::Room {
            id: self.room.id().to_string(),
            passphrase: self.passphrase,
            creator,
        }
    }

    pub fn next_round(&mut self) -> Round {
        if !self.entered {
            return Round::Ask;
        }
        if self.rounds == ROUNDS_INSIDE {
            return Round::Settled;
        }
        self.rounds += 1;
        Round::Ask
    }

    /// Whether an HS1 that opened is from who sent it, and recent enough to be answered without
    /// asking anyone. The channel is public: anyone can record one, and send it again.
    pub fn accepts(&self, hello: &Hello, from: &PeerTag, now_ms: u64) -> bool {
        let recent = |at: u64| at.abs_diff(now_ms) <= HS1_AGE_MS;
        hello.tag == Some(*from) && (!self.passphrase || hello.at.is_some_and(recent))
    }

    /// Whether to answer a LOOKUP now.
    fn may_say_here(&mut self, now: Instant) -> bool {
        let may = self.last_here.is_none_or(|t| now - t >= HERE_EVERY);
        if may {
            self.last_here = Some(now);
        }
        may
    }

    fn decision(&mut self, digest: &Digest, now: Instant) -> Option<&mut Decision> {
        self.decisions.iter_mut().find(|d| d.digest == *digest && d.until > now)
    }

    fn decide(&mut self, digest: Digest, verdict: Verdict, tag: Option<PeerTag>, by: By, now: Instant) {
        self.decisions.retain(|d| d.digest != digest);
        if self.decisions.len() >= MAX_DECISIONS {
            self.decisions.remove(0);
        }
        self.decisions.push(Decision {
            digest,
            verdict,
            decided: now,
            until: now + DECISION_KEPT,
            tag,
            by,
            told: None,
        });
    }

    /// This HS1 led to a session: it is remembered from now on. Whoever admitted it stays the one
    /// who did, when they did.
    fn spend(&mut self, digest: Digest, from: PeerTag, now: Instant) {
        if self.passphrase {
            if self.used.len() >= MAX_USED {
                self.used.pop_front();
            }
            self.used.push_back((digest, now));
            return;
        }
        match self.decision(&digest, now) {
            Some(d) => {
                d.verdict = Verdict::Entered;
                d.tag = Some(from);
                d.until = now + DECISION_KEPT;
            }
            None => self.decide(digest, Verdict::Entered, Some(from), By::Peer(None), now),
        }
    }

    fn is_used(&self, digest: &Digest, now: Instant) -> bool {
        self.used.iter().any(|(d, at)| d == digest && now - *at < USED_KEPT)
    }

    /// Those our own user let in lately, spent or not.
    fn let_in_by_us(&self, now: Instant) -> Vec<Digest> {
        let ours = |d: &&Decision| {
            d.by == By::Us && d.verdict != Verdict::Refuse && now.saturating_duration_since(d.decided) < DECISION_KEPT
        };
        self.decisions.iter().filter(ours).map(|d| d.digest).collect()
    }

    /// Whether to say now that knocks are dropped.
    fn may_say_full(&mut self, now: Instant) -> bool {
        let may = self.told_full.is_none_or(|t| now - t >= FULL_EVERY);
        if may {
            self.told_full = Some(now);
        }
        may
    }

    /// The cheapest checks go first: a stranger can send any number of knocks.
    fn hear(&mut self, digest: &Digest, from: &PeerTag, now: Instant) -> Heard {
        if let Some(k) = self.knocks.iter_mut().find(|k| k.digest == *digest) {
            if k.from == *from {
                k.last = now;
            }
            return Heard::Ignore;
        }
        let full = self.knocks.len() >= MAX_KNOCKS;
        let Some(d) = self.decision(digest, now) else {
            return if full { Heard::Full } else { Heard::New };
        };
        if d.verdict == Verdict::Refuse {
            // As long as it is sent, or the refused guest would be back every five minutes.
            d.until = now + DECISION_KEPT;
        }
        match (d.verdict, d.tag) {
            (Verdict::Admit, None) => Heard::New,
            (Verdict::Admit, Some(tag)) if tag == *from => Heard::Admitted,
            (Verdict::Refuse, Some(tag)) if tag == *from && d.told.is_some_and(|t| now - t >= TAKEN_EVERY) => {
                d.told = Some(now);
                Heard::TellAgain
            }
            _ => Heard::Ignore,
        }
    }

    fn take_knock(&mut self, digest: &Digest) -> Option<Knock> {
        let i = self.knocks.iter().position(|k| k.digest == *digest)?;
        Some(self.knocks.remove(i))
    }

    /// Forgets old decisions, and the knocks of guests gone silent, which it returns.
    fn sweep(&mut self, now: Instant) -> Vec<Digest> {
        self.decisions.retain(|d| d.until > now);
        self.used
            .retain(|(_, at)| now.saturating_duration_since(*at) < USED_KEPT);
        let silent = |k: &Knock| now.saturating_duration_since(k.last) > KNOCK_KEPT;
        let gone = self.knocks.iter().filter(|k| silent(k)).map(|k| k.digest).collect();
        self.knocks.retain(|k| !silent(k));
        gone
    }
}

/// A room on its way to a conversation: its id is stretched, then someone in it may be asked how
/// it is entered, then its keys are derived.
pub(super) struct Finding {
    room: Room,
    passphrase: Option<String>,
    goal: Goal,
    root: Option<RoomRoot>,
    probe: Option<Probe>,
}

enum Goal {
    Open {
        ttl: u64,
        reply: Reply<RoomOpening>,
    },
    Join {
        /// The link says how the room is entered; an id alone does not.
        by_link: bool,
        reply: Reply<ChatId>,
    },
}

struct Probe {
    channel: ChannelId,
    tries: u32,
    last: Instant,
}

impl Goal {
    /// Nobody waits for the answer any more.
    fn abandoned(&self) -> bool {
        match self {
            Self::Open { reply, .. } => reply.is_closed(),
            Self::Join { reply, .. } => reply.is_closed(),
        }
    }

    fn fail(self, e: anyhow::Error) {
        match self {
            Self::Open { reply, .. } => drop(reply.send(Err(e))),
            Self::Join { reply, .. } => drop(reply.send(Err(e))),
        }
    }
}

impl Engine {
    // ── finding a room ──────────────────────────────────────────────────────

    pub(super) fn open_room(&mut self, id: &str, passphrase: Option<String>, ttl: u64, reply: Reply<RoomOpening>) {
        let pass = passphrase.filter(|p| !p.is_empty());
        let goal = Goal::Open {
            ttl: ttl.min(proto::MAX_TTL),
            reply,
        };
        let Ok(room) = Room::new(id, pass.is_some()) else {
            return goal.fail(RoomError::BadId.into());
        };
        if pass.as_deref().is_some_and(|p| check_passphrase(p).is_err()) {
            return goal.fail(RoomError::ShortPassphrase.into());
        }
        self.find_room(room, pass, goal);
    }

    pub(super) fn join_room(&mut self, input: &str, passphrase: Option<String>, reply: Reply<ChatId>) {
        let pass = passphrase.filter(|p| !p.is_empty());
        let link = Room::parse(input);
        let goal = Goal::Join {
            by_link: link.is_ok(),
            reply,
        };
        if let Ok(room) = &link {
            if room.passphrase() && pass.is_none() {
                return goal.fail(RoomError::PassphraseNeeded.into());
            }
            // Whoever types one expects it to be asked: a link that lost its `.p` must not take
            // them to the door of another room.
            if !room.passphrase() && pass.is_some() {
                return goal.fail(RoomError::PassphraseUnused.into());
            }
        }
        match link.or_else(|_| Room::new(input, pass.is_some())) {
            Ok(room) => self.find_room(room, pass, goal),
            Err(_) => goal.fail(RoomError::BadId.into()),
        }
    }

    fn find_room(&mut self, room: Room, passphrase: Option<String>, goal: Goal) {
        self.tick_findings();
        // One channel per topic, and both kinds of room of one id share theirs.
        let here = |c: &Chat| !c.ended && matches!(&c.kind, ChatKind::Room { id, .. } if id == room.id());
        if self.chats.values().any(here) || self.findings.values().any(|f| f.room.id() == room.id()) {
            return goal.fail(RoomError::AlreadyHere.into());
        }
        let finding = self.next_finding;
        self.next_finding += 1;
        let internal = self.internal_tx.clone();
        let derived = room.clone();
        tokio::task::spawn_blocking(move || {
            let result = derived.root().map_err(|e| anyhow!("{e}"));
            let _ = internal.send(Internal::RoomRoot { finding, result });
        });
        self.findings.insert(
            finding,
            Finding {
                room,
                passphrase,
                goal,
                root: None,
                probe: None,
            },
        );
    }

    pub(super) fn room_root_ready(&mut self, finding: u64, result: Result<RoomRoot>) {
        let Some(f) = self.findings.get_mut(&finding) else {
            return;
        };
        let root = match result {
            Ok(root) => root,
            Err(e) => {
                if let Some(f) = self.findings.remove(&finding) {
                    f.goal.fail(e);
                }
                return;
            }
        };
        f.root = Some(root.clone());
        if matches!(f.goal, Goal::Join { by_link: true, .. }) {
            self.derive_room_keys(finding);
            return;
        }
        let channel = self
            .rdv
            .add(Channel::public(*root.env_key(), move |day| root.topic(day)));
        f.probe = Some(Probe {
            channel,
            tries: 1,
            last: Instant::now(),
        });
        self.rdv.send(channel, kind::LOOKUP, &[], None);
    }

    pub(super) fn tick_findings(&mut self) {
        let mut silent = Vec::new();
        let rdv = &mut self.rdv;
        self.findings.retain(|id, f| {
            if f.goal.abandoned() {
                if let Some(p) = &f.probe {
                    rdv.remove(p.channel);
                }
                return false;
            }
            if let Some(p) = f.probe.as_mut().filter(|p| p.last.elapsed() >= LOOKUP_EVERY) {
                if p.tries < LOOKUP_TRIES {
                    p.tries += 1;
                    p.last = Instant::now();
                    rdv.send(p.channel, kind::LOOKUP, &[], None);
                } else {
                    silent.push(*id);
                }
            }
            true
        });
        for id in silent {
            self.room_found(id, None);
        }
    }

    /// An envelope on the channel of a room we look for.
    pub(super) fn on_finding_envelope(&mut self, ch: ChannelId, env: &Envelope) -> bool {
        let on_channel = |f: &Finding| f.probe.as_ref().is_some_and(|p| p.channel == ch);
        let Some((&id, f)) = self.findings.iter().find(|(_, f)| on_channel(f)) else {
            return false;
        };
        if env.kind == kind::HERE
            && env.to != BROADCAST
            && let Ok(passphrase) = here_passphrase(&env.body)
        {
            // With a passphrase in hand, only a room that takes it counts: anyone can forge the
            // HERE of an approval room, and it must not make us knock without the passphrase.
            let other = matches!(f.goal, Goal::Join { .. }) && f.passphrase.is_some() && !passphrase;
            if !other {
                self.room_found(id, Some(passphrase));
            }
        }
        true
    }

    /// Someone told how the room is entered, or nobody answered.
    fn room_found(&mut self, finding: u64, entry: Option<bool>) {
        let Some(mut f) = self.findings.remove(&finding) else {
            return;
        };
        if let Some(p) = f.probe.take() {
            self.rdv.remove(p.channel);
        }
        match (f.goal, entry) {
            (Goal::Open { reply, .. }, Some(passphrase)) => {
                let _ = reply.send(Ok(RoomOpening::AlreadyOpen { passphrase }));
            }
            (goal @ Goal::Join { .. }, None) => goal.fail(RoomError::NobodyThere.into()),
            (goal @ Goal::Join { .. }, Some(true)) if f.passphrase.is_none() => {
                goal.fail(RoomError::PassphraseNeeded.into());
            }
            (goal, _) => {
                self.findings.insert(finding, Finding { goal, ..f });
                self.derive_room_keys(finding);
            }
        }
    }

    fn derive_room_keys(&mut self, finding: u64) {
        let Some(f) = self.findings.get(&finding) else { return };
        let Some(root) = f.root.clone() else { return };
        let (pass, internal) = (f.passphrase.clone(), self.internal_tx.clone());
        tokio::task::spawn_blocking(move || {
            let result = root.keys(pass.as_deref()).map_err(|e| anyhow!("{e}"));
            let _ = internal.send(Internal::RoomKeys { finding, result });
        });
    }

    pub(super) fn room_keys_ready(&mut self, finding: u64, result: Result<LinkKeys>) {
        let Some(f) = self.findings.remove(&finding) else {
            return;
        };
        let keys = match result {
            Ok(keys) => keys,
            Err(e) => return f.goal.fail(e),
        };
        if f.goal.abandoned() {
            return;
        }
        let url = f.room.url(&self.cfg.base);
        let creator = matches!(f.goal, Goal::Open { .. });
        let room = Some(RoomState::new(f.room));
        let chat = self.open_link_chat(keys, creator, None, Some(url.clone()), room);
        match f.goal {
            Goal::Open { ttl, reply } => {
                if let Some(c) = self.chats.get_mut(&chat) {
                    c.ttl = Some(ttl);
                }
                let _ = reply.send(Ok(RoomOpening::Opened { chat, url }));
            }
            Goal::Join { reply, .. } => {
                let _ = reply.send(Ok(chat));
                self.start_joining(chat);
            }
        }
    }

    // ── asking to enter ─────────────────────────────────────────────────────

    fn room_mut(&mut self, chat: ChatId) -> Option<&mut RoomState> {
        self.chats.get_mut(&chat)?.link.as_mut()?.room.as_mut()
    }

    /// Our HS1 with its proof of work, in a new envelope. Until the one for today is solved, that
    /// of yesterday does: members take both.
    pub(super) fn send_knock(&mut self, chat: ChatId) {
        let Some(l) = self.chats.get_mut(&chat).and_then(|c| c.link.as_mut()) else {
            return;
        };
        let (Some(r), Some(hs1)) = (&mut l.room, &l.hs1) else {
            return;
        };
        let today = hush_core::utc_day(now_ms());
        if r.stamped.as_ref().is_none_or(|(day, _)| *day != today) && !r.stamping {
            r.stamping = true;
            let challenge = knock_challenge(&l.keys.room_id, today, hs1);
            let internal = self.internal_tx.clone();
            tokio::task::spawn_blocking(move || {
                let nonce = pow::solve(&challenge, pow::DEFAULT_BITS);
                let _ = internal.send(Internal::Stamp {
                    chat,
                    day: today,
                    nonce,
                });
            });
        }
        if let Some((_, body)) = &r.stamped {
            l.last_hs1 = Instant::now();
            self.rdv.send(l.channel, kind::KNOCK, body, None);
        }
    }

    pub(super) fn stamp_ready(&mut self, chat: ChatId, day: u32, nonce: u64) {
        let Some(c) = self.chats.get_mut(&chat).filter(|c| !c.ended) else {
            return;
        };
        let Some(l) = c.link.as_mut() else { return };
        let (Some(r), Some(hs1)) = (&mut l.room, &l.hs1) else {
            return;
        };
        r.stamping = false;
        // The first one is waited for. A new day's goes out when the next knock is due.
        if r.stamped.replace((day, knock(nonce, hs1))).is_none() {
            self.send_knock(chat);
        }
    }

    // ── the channel ─────────────────────────────────────────────────────────

    /// Takes what a group link does not know, or must not answer in a room. False: the envelope
    /// goes on as in any group.
    pub(super) fn on_room_envelope(&mut self, chat: ChatId, env: &Envelope) -> bool {
        let Some(c) = self.chats.get_mut(&chat) else {
            return false;
        };
        let member = Self::is_member(c);
        let Some(l) = c.link.as_mut() else { return false };
        let Some(r) = l.room.as_mut() else { return false };
        let now = Instant::now();
        match env.kind {
            kind::LOOKUP => {
                if member && r.may_say_here(now) {
                    let here = [r.room.here()];
                    self.send_link(chat, kind::HERE, &here, env.from);
                }
            }
            kind::KNOCK => {
                if member && !r.passphrase {
                    self.on_knock(chat, env);
                }
            }
            kind::TAKEN => {
                // Anyone can forge it, so it only stops who is not in, nor being answered.
                if env.to != BROADCAST && !r.passphrase && !member && l.joining.is_empty() {
                    self.end_chat(chat, EndReason::Refused);
                }
            }
            // Alone, it asks for no approval. In a passphrase room, one is good for one session.
            kind::HS1 => return !r.passphrase || r.is_used(&sha256(&[&env.body]), now),
            _ => return false,
        }
        true
    }

    fn room_closed(c: &Chat) -> bool {
        c.locked || c.full()
    }

    fn on_knock(&mut self, chat: ChatId, env: &Envelope) {
        let Some(c) = self.chats.get_mut(&chat) else { return };
        if Self::room_closed(c) || c.peers.contains_key(&env.from) {
            return;
        }
        let Ok((nonce, hs1)) = split_knock(&env.body) else {
            return;
        };
        let Some(l) = c.link.as_mut() else { return };
        let Some(r) = l.room.as_mut() else { return };
        let (digest, now) = (sha256(&[hs1]), Instant::now());
        let heard = r.hear(&digest, &env.from, now);
        match heard {
            Heard::Ignore => return,
            Heard::Admitted => return self.on_hs1(chat, env.from, hs1, None),
            Heard::TellAgain => return self.send_link(chat, kind::TAKEN, &[], env.from),
            Heard::New | Heard::Full => {}
        }
        let today = hush_core::utc_day(now_ms());
        let stamped = [today, today - 1]
            .iter()
            .any(|day| pow::check(&knock_challenge(&l.keys.room_id, *day, hs1), nonce, pow::DEFAULT_BITS));
        if !stamped {
            return;
        }
        if heard == Heard::Full {
            if r.may_say_full(now) {
                let notice = Notice::KnocksDropped;
                self.emit(Event::Notice { chat, notice });
            }
            return;
        }
        let Ok((_, payload)) = LinkCreatorPending::read_hs1(&l.keys, hs1) else {
            return;
        };
        let hello = proto::parse_hello(&payload).unwrap_or_default();
        if !r.accepts(&hello, &env.from, now_ms()) {
            return;
        }
        let name = hello.name;
        if let Some(d) = r.decision(&digest, now) {
            // Admitted by another member before we heard the knock.
            d.tag = Some(env.from);
            let by = match &d.by {
                By::Us => None,
                By::Peer(name) => name.clone(),
            };
            self.emit(Event::Notice {
                chat,
                notice: Notice::LetIn { name, by },
            });
            self.on_hs1(chat, env.from, hs1, None);
            return;
        }
        r.knocks.push(Knock {
            digest,
            name: name.clone(),
            from: env.from,
            hs1: hs1.to_vec(),
            last: now,
            same_name: false,
        });
        self.compare_names(chat);
        let r = self.room_mut(chat).expect("checked");
        let same_name = r.knocks.last().is_some_and(|k| k.same_name);
        self.emit(Event::Knock {
            chat,
            digest: hush_core::b64::encode(&digest),
            same_name,
            name,
        });
    }

    /// Marks the knocks under a name that a member or another knock has too: nothing tells which of
    /// them is who they say. Who is told about already hears of a change.
    fn compare_names(&mut self, chat: ChatId) {
        let Some(c) = self.chats.get_mut(&chat) else { return };
        let mut names: HashMap<String, usize> = HashMap::new();
        for name in std::iter::once(&self.cfg.name).chain(c.peers.values().map(|p| &p.name)) {
            *names.entry(name.to_lowercase()).or_default() += 1;
        }
        let Some(r) = c.link.as_mut().and_then(|l| l.room.as_mut()) else {
            return;
        };
        for k in &r.knocks {
            *names.entry(k.name.to_lowercase()).or_default() += 1;
        }
        let mut changed = Vec::new();
        for k in &mut r.knocks {
            let same = !k.name.is_empty() && names[&k.name.to_lowercase()] > 1;
            if std::mem::replace(&mut k.same_name, same) != same {
                changed.push((k.digest, same));
            }
        }
        for (digest, same_name) in changed {
            self.emit(Event::KnockSameName {
                chat,
                digest: hush_core::b64::encode(&digest),
                same_name,
            });
        }
    }

    // ── deciding ────────────────────────────────────────────────────────────

    /// Our own decision, for every member.
    pub(super) fn decide_knock(&mut self, chat: ChatId, digest: &str, admit: bool) {
        let Ok(digest) = hush_core::b64::decode_array(digest) else {
            return;
        };
        let Some(k) = self.take_knock(chat, &digest) else {
            return;
        };
        let now = Instant::now();
        if let Some(r) = self.room_mut(chat) {
            let verdict = if admit { Verdict::Admit } else { Verdict::Refuse };
            r.decide(digest, verdict, Some(k.from), By::Us, now);
        }
        let t = if admit { "admit" } else { "refuse" };
        let hs1 = hush_core::b64::encode(&digest);
        self.broadcast_app(chat, lane::CTRL, &json!({"t": t, "hs1": hs1}));
        self.settle_knock(chat, k, admit, None);
        if !admit {
            self.tell_refused(chat, &digest, now);
        }
    }

    /// Another member decided. Only an admission changes a decision, and only a refusal.
    pub(super) fn on_decision(&mut self, chat: ChatId, by: &PeerTag, admit: bool, digest: Digest) {
        let Some(c) = self.chats.get_mut(&chat) else { return };
        let by = c.peers.get(by).map(|p| p.name.clone());
        let Some(r) = c.link.as_mut().and_then(|l| l.room.as_mut()) else {
            return;
        };
        if r.passphrase {
            return;
        }
        let now = Instant::now();
        let known = r.decision(&digest, now).map(|d| (d.verdict, d.tag));
        if known.is_some_and(|(verdict, _)| !admit || verdict != Verdict::Refuse) {
            return;
        }
        let k = self.take_knock(chat, &digest);
        let tag = k.as_ref().map(|k| k.from).or(known.and_then(|(_, tag)| tag));
        if let Some(r) = self.room_mut(chat) {
            let verdict = if admit { Verdict::Admit } else { Verdict::Refuse };
            r.decide(digest, verdict, tag, By::Peer(by.clone()), now);
        }
        if let Some(k) = k {
            self.settle_knock(chat, k, admit, by);
        }
    }

    fn settle_knock(&mut self, chat: ChatId, k: Knock, admit: bool, by: Option<String>) {
        let name = k.name;
        let notice = if admit {
            Notice::LetIn { name, by }
        } else {
            Notice::TurnedAway { name, by }
        };
        self.emit(Event::Notice { chat, notice });
        if admit {
            self.on_hs1(chat, k.from, &k.hs1, None);
        }
    }

    fn tell_refused(&mut self, chat: ChatId, digest: &Digest, now: Instant) {
        let Some(d) = self.room_mut(chat).and_then(|r| r.decision(digest, now)) else {
            return;
        };
        d.told = Some(now);
        if let Some(tag) = d.tag {
            self.send_link(chat, kind::TAKEN, &[], tag);
        }
    }

    fn take_knock(&mut self, chat: ChatId, digest: &Digest) -> Option<Knock> {
        let k = self.room_mut(chat)?.take_knock(digest)?;
        self.knock_gone(chat, digest);
        Some(k)
    }

    fn knock_gone(&self, chat: ChatId, digest: &Digest) {
        self.emit(Event::KnockGone {
            chat,
            digest: hush_core::b64::encode(digest),
        });
    }

    /// The room is locked or full: nobody waits any more.
    pub(super) fn drop_knocks(&mut self, chat: ChatId) {
        let Some(r) = self.room_mut(chat) else { return };
        for k in std::mem::take(&mut r.knocks) {
            self.knock_gone(chat, &k.digest);
        }
    }

    // ── handshakes and members ──────────────────────────────────────────────

    /// Two guests let in together answer each other's HS1, and would both wait. The smaller tag
    /// gives up its own answer and takes the other's.
    pub(super) fn yields_to(&self, l: &LinkConv, from: &PeerTag) -> bool {
        l.room.is_some()
            && l.joiner.is_some()
            && (l.awaiting.contains_key(from) || l.creating.contains_key(from))
            && self.rdv.tag < *from
    }

    /// Returns the HS1 it answered.
    pub(super) fn drop_answer(&mut self, chat: ChatId, from: &PeerTag) -> Option<Vec<u8>> {
        let l = self.chats.get_mut(&chat)?.link.as_mut()?;
        l.answered.remove(from);
        let (rtc, hs1) = match l.creating.remove(from) {
            Some(c) => (Some(c.rtc), c.hs1),
            None => l.awaiting.remove(from).map(|a| (a.rtc, a.hs1))?,
        };
        if let Some(rtc) = rtc {
            let _ = rtc.send(RtcCmd::Close);
        }
        Some(hs1)
    }

    /// The same HS1 opens nothing more: its guest sends it a few times once in, and anyone can.
    pub(super) fn hs1_spent(&mut self, chat: ChatId, from: PeerTag, hs1: &[u8]) {
        let Some(c) = self.chats.get_mut(&chat) else { return };
        if !c.peers.contains_key(&from) {
            return;
        }
        if let Some(r) = c.link.as_mut().and_then(|l| l.room.as_mut()) {
            r.spend(sha256(&[hs1]), from, Instant::now());
        }
    }

    pub(super) fn room_joined(&mut self, chat: ChatId, tag: &PeerTag) {
        let now = Instant::now();
        let Some(r) = self.room_mut(chat) else { return };
        r.entered = true;
        // Who we let in while this one came: it may not have been there to be told. What another
        // member decided is theirs to tell: until we settle, one of them may be a stranger who
        // answered our knock, and passing its word on would let in someone that nobody in the room
        // accepted.
        let let_in = if r.passphrase { vec![] } else { r.let_in_by_us(now) };
        if self.chats.get(&chat).is_some_and(Self::room_closed) {
            self.drop_knocks(chat);
        }
        for digest in let_in {
            let hs1 = hush_core::b64::encode(&digest);
            self.send_app(chat, tag, lane::CTRL, json!({"t": "admit", "hs1": hs1}));
        }
    }

    pub(super) fn tick_room(&mut self, chat: ChatId) {
        let Some(c) = self.chats.get_mut(&chat) else { return };
        let Some(l) = c.link.as_mut() else { return };
        let Some(r) = l.room.as_mut() else { return };
        let gone = r.sweep(Instant::now());
        let knocks = !r.knocks.is_empty();
        let idle = c.peers.is_empty() && l.creating.is_empty() && l.awaiting.is_empty() && l.joining.is_empty();
        for digest in gone {
            self.knock_gone(chat, &digest);
        }
        if knocks {
            self.compare_names(chat);
        }
        if idle {
            self.set_status(chat, ChatStatus::Waiting);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GUEST: PeerTag = [1; 16];
    const OTHER: PeerTag = [2; 16];

    fn room() -> (RoomState, Instant) {
        (RoomState::new(Room::new("max-team", false).unwrap()), Instant::now())
    }

    fn digest(n: usize) -> Digest {
        sha256(&[&n.to_be_bytes()])
    }

    fn bob() -> By {
        By::Peer(Some("Bob".into()))
    }

    fn wait_for_answer(r: &mut RoomState, n: usize, now: Instant) {
        assert_eq!(r.hear(&digest(n), &GUEST, now), Heard::New);
        r.knocks.push(Knock {
            digest: digest(n),
            name: format!("g{n}"),
            from: GUEST,
            hs1: vec![],
            last: now,
            same_name: false,
        });
    }

    #[test]
    fn knocks_wait_twenty_at_a_time_and_go_with_their_guest() {
        let (mut r, t) = room();
        for n in 0..MAX_KNOCKS {
            wait_for_answer(&mut r, n, t);
        }
        assert_eq!(r.hear(&digest(99), &GUEST, t), Heard::Full);
        // One of them still knocks, though the list is full: it stays, the others go. The same
        // knock under another tag does not count.
        let later = t + Duration::from_secs(20);
        assert_eq!(r.hear(&digest(3), &GUEST, later), Heard::Ignore);
        assert_eq!(r.hear(&digest(4), &OTHER, later), Heard::Ignore);
        assert!(r.sweep(t + KNOCK_KEPT).is_empty());
        let gone = r.sweep(t + KNOCK_KEPT + Duration::from_secs(1));
        assert_eq!(gone.len(), MAX_KNOCKS - 1);
        assert!(!gone.contains(&digest(3)));
        wait_for_answer(&mut r, 99, later);
        assert_eq!(r.knocks.len(), 2);
    }

    #[test]
    fn a_decision_holds_five_minutes_for_the_tag_that_knocked() {
        let (mut r, t) = room();
        r.decide(digest(1), Verdict::Admit, Some(GUEST), By::Us, t);
        r.decide(digest(2), Verdict::Entered, Some(GUEST), By::Us, t);
        r.decide(digest(3), Verdict::Admit, None, bob(), t);
        r.decide(digest(4), Verdict::Refuse, None, bob(), t);
        assert_eq!(r.hear(&digest(1), &GUEST, t), Heard::Admitted);
        assert_eq!(r.hear(&digest(1), &OTHER, t), Heard::Ignore);
        assert_eq!(r.hear(&digest(2), &GUEST, t), Heard::Ignore, "spent");
        assert_eq!(r.hear(&digest(3), &OTHER, t), Heard::New, "still to be checked");
        assert_eq!(r.hear(&digest(4), &GUEST, t), Heard::Ignore);
        let last = t + DECISION_KEPT - Duration::from_secs(1);
        assert_eq!(r.hear(&digest(1), &GUEST, last), Heard::Admitted);
        assert_eq!(r.hear(&digest(4), &GUEST, last), Heard::Ignore);
        for n in 1..=3 {
            let late = t + DECISION_KEPT;
            assert_eq!(r.hear(&digest(n), &GUEST, late), Heard::New, "asked again");
        }
        r.sweep(t + DECISION_KEPT);
        assert_eq!(r.decisions.len(), 1, "the refusal, which was heard since");
    }

    #[test]
    fn only_our_own_admissions_are_ours_to_tell() {
        let (mut r, t) = room();
        r.decide(digest(1), Verdict::Admit, Some(GUEST), By::Us, t);
        r.decide(digest(2), Verdict::Admit, Some(GUEST), bob(), t);
        // One whose name we do not know is no less someone else.
        r.decide(digest(3), Verdict::Admit, None, By::Peer(None), t);
        r.decide(digest(4), Verdict::Refuse, Some(GUEST), By::Us, t);
        assert_eq!(r.let_in_by_us(t), [digest(1)]);
        // Someone else's admission wins over our refusal, and stays theirs.
        r.decide(digest(4), Verdict::Admit, Some(GUEST), By::Peer(None), t);
        // Connected since: whoever let them in is still the one who did.
        for n in 1..=5 {
            r.spend(digest(n), GUEST, t);
        }
        assert!(r.decisions.iter().all(|d| d.verdict == Verdict::Entered));
        assert_eq!(r.let_in_by_us(t), [digest(1)]);
        assert!(r.let_in_by_us(t + DECISION_KEPT).is_empty());
    }

    #[test]
    fn using_an_admission_keeps_its_date_and_its_place() {
        let (mut r, t) = room();
        let at = |s| t + Duration::from_secs(s);
        r.decide(digest(1), Verdict::Admit, Some(GUEST), By::Us, t);
        r.decide(digest(2), Verdict::Admit, Some(OTHER), By::Us, at(1));
        r.spend(digest(1), GUEST, at(240));
        assert_eq!(r.decisions[0].digest, digest(1), "still the oldest");
        assert_eq!(r.let_in_by_us(at(299)).len(), 2);
        // Our user let them in five minutes ago: newcomers are not told any more, however late it
        // was used. It is still spent.
        assert_eq!(r.let_in_by_us(at(300)), [digest(2)]);
        r.sweep(at(539));
        assert_eq!(r.hear(&digest(1), &GUEST, at(539)), Heard::Ignore);
        assert_eq!(r.hear(&digest(1), &GUEST, at(540)), Heard::New);
    }

    #[test]
    fn a_refusal_lasts_as_long_as_its_guest_knocks() {
        let (mut r, t) = room();
        r.decide(digest(1), Verdict::Refuse, Some(GUEST), bob(), t);
        for n in 1..=5 {
            let at = t + Duration::from_secs(n * 299);
            r.sweep(at);
            assert_eq!(r.hear(&digest(1), &OTHER, at), Heard::Ignore, "{n}");
        }
        let silent = t + Duration::from_secs(5 * 299) + DECISION_KEPT;
        assert_eq!(r.hear(&digest(1), &GUEST, silent), Heard::New);
    }

    #[test]
    fn dropped_knocks_are_said_once_in_a_while() {
        let (mut r, t) = room();
        assert!(r.may_say_full(t));
        assert!(!r.may_say_full(t + FULL_EVERY - Duration::from_secs(1)));
        assert!(r.may_say_full(t + FULL_EVERY));
    }

    #[test]
    fn a_request_is_its_sender_s_and_with_a_passphrase_a_recent_one() {
        let now = 1_750_000_000_000;
        let hello = |tag, at| Hello {
            tag,
            at,
            ..Hello::default()
        };
        let with_pass = RoomState::new(Room::new("max-team", true).unwrap());
        for r in [&with_pass, &room().0] {
            assert!(r.accepts(&hello(Some(GUEST), Some(now)), &GUEST, now));
            assert!(!r.accepts(&hello(Some(GUEST), Some(now)), &OTHER, now));
            assert!(!r.accepts(&hello(None, Some(now)), &GUEST, now));
        }
        for (at, good) in [
            (Some(now - HS1_AGE_MS), true),
            (Some(now + HS1_AGE_MS), true),
            (Some(now - HS1_AGE_MS - 1), false),
            (Some(now + HS1_AGE_MS + 1), false),
            (None, false),
        ] {
            let hello = hello(Some(GUEST), at);
            assert_eq!(with_pass.accepts(&hello, &GUEST, now), good, "{at:?}");
            // By approval, a member reads it: a clock that is wrong keeps nobody out.
            assert!(room().0.accepts(&hello, &GUEST, now));
        }
    }

    #[test]
    fn with_a_passphrase_used_requests_are_remembered_apart() {
        let mut r = RoomState::new(Room::new("max-team", true).unwrap());
        let t = Instant::now();
        r.spend(digest(0), GUEST, t);
        // Far more than the decisions kept.
        for n in 1..MAX_USED {
            r.spend(digest(n), GUEST, t);
        }
        let late = t + USED_KEPT - Duration::from_secs(1);
        r.sweep(late);
        assert!(r.is_used(&digest(0), late) && !r.is_used(&digest(MAX_USED), late));
        r.spend(digest(MAX_USED), GUEST, late);
        assert!(!r.is_used(&digest(0), late), "the oldest went");
        assert!(r.is_used(&digest(1), late));
        assert!(!r.is_used(&digest(1), t + USED_KEPT));
        r.sweep(t + USED_KEPT);
        assert_eq!(r.used.len(), 1);
    }

    #[test]
    fn a_refused_guest_is_told_again_every_five_seconds_at_most() {
        let (mut r, t) = room();
        r.decide(digest(1), Verdict::Refuse, Some(GUEST), By::Us, t);
        r.decision(&digest(1), t).unwrap().told = Some(t);
        let at = |s| t + Duration::from_secs(s);
        assert_eq!(r.hear(&digest(1), &GUEST, at(4)), Heard::Ignore);
        assert_eq!(r.hear(&digest(1), &OTHER, at(5)), Heard::Ignore);
        assert_eq!(r.hear(&digest(1), &GUEST, at(5)), Heard::TellAgain);
        assert_eq!(r.hear(&digest(1), &GUEST, at(9)), Heard::Ignore);
        assert_eq!(r.hear(&digest(1), &GUEST, at(10)), Heard::TellAgain);
        // The member who refused tells them, not every other one.
        r.decide(digest(2), Verdict::Refuse, Some(GUEST), bob(), t);
        assert_eq!(r.hear(&digest(2), &GUEST, at(60)), Heard::Ignore);
    }

    #[test]
    fn members_cannot_make_each_other_keep_decisions_without_end() {
        let (mut r, t) = room();
        for n in 0..300 {
            r.decide(digest(n), Verdict::Admit, None, bob(), t);
        }
        assert_eq!(r.decisions.len(), MAX_DECISIONS);
        assert_eq!(r.decisions[0].digest, digest(300 - MAX_DECISIONS));
        r.decide(digest(299), Verdict::Refuse, None, bob(), t);
        assert_eq!(r.decisions.len(), MAX_DECISIONS, "one per knock");
    }

    #[test]
    fn a_guest_asks_five_more_times_once_in_then_settles() {
        let (mut r, _) = room();
        for _ in 0..50 {
            assert!(matches!(r.next_round(), Round::Ask));
        }
        r.entered = true;
        for _ in 0..ROUNDS_INSIDE {
            assert!(matches!(r.next_round(), Round::Ask));
        }
        assert!(matches!(r.next_round(), Round::Settled));
    }

    #[test]
    fn here_is_said_once_per_second() {
        let (mut r, t) = room();
        assert!(r.may_say_here(t));
        assert!(!r.may_say_here(t + Duration::from_millis(999)));
        assert!(r.may_say_here(t + HERE_EVERY));
    }
}
