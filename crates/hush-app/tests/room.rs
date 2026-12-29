//! Named rooms between engines, over a local relay, with someone on the channel who only guessed
//! the id. The cases of `web/src/app/room.test.ts`; what waits for the clock is tested in
//! `src/engine/room.rs`.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{Events, Person, config, joined, message, person, relay};
use hush_app::rtc::{self, IceServer, RtcCmd, RtcOptions};
use hush_app::signal::{LinkId, OutCmd, SignalConfig, spawn_nostr};
use hush_app::util::{b64u, from_b64u, now_ms, random, rng};
use hush_app::{
    App, ChatId, ChatKind, ChatStatus, Cmd, EndReason, Event, LocalHost, Notice, PathKind, RoomError, RoomOpening,
};
use hush_core::envelope::{self, BROADCAST, Envelope, PeerTag, kind};
use hush_core::handshake::{LinkCreatorPending, LinkJoiner};
use hush_core::kdf::sha256;
use hush_core::link::LinkKeys;
use hush_core::pow;
use hush_core::room::{Room, knock, knock_challenge, split_knock};
use hush_core::session::Session;
use tokio::sync::{mpsc, oneshot};

const ID: &str = "max-team";
const PASS: &str = "correct horse battery";
/// Long enough for whatever was sent to be handled.
const SETTLE: Duration = Duration::from_millis(400);

async fn settle() {
    tokio::time::sleep(SETTLE).await;
}

async fn ask_to_open(p: &Person, passphrase: Option<&str>) -> anyhow::Result<RoomOpening> {
    p.app
        .ask(|reply| Cmd::OpenRoom {
            id: ID.into(),
            passphrase: passphrase.map(Into::into),
            ttl: 0,
            reply,
        })
        .await
}

async fn open(p: &Person, passphrase: Option<&str>) -> (ChatId, String) {
    match ask_to_open(p, passphrase).await.unwrap() {
        RoomOpening::Opened { chat, url } => (chat, url),
        other => panic!("{other:?}"),
    }
}

async fn join(p: &Person, input: &str, passphrase: Option<&str>) -> anyhow::Result<ChatId> {
    p.app
        .ask(|reply| Cmd::JoinRoom {
            input: input.into(),
            passphrase: passphrase.map(Into::into),
            reply,
        })
        .await
}

fn room_error(e: &anyhow::Error) -> Option<RoomError> {
    e.downcast_ref().copied()
}

/// The digest of the knock under this name.
async fn knocked(p: &mut Person, name: &str) -> String {
    p.ev.wait(&format!("{name} to knock"), |e| match e {
        Event::Knock { digest, name: n, .. } if n == name => Some(digest.clone()),
        _ => None,
    })
    .await
}

fn admit(p: &Person, chat: ChatId, digest: &str) {
    p.app.send(Cmd::Admit {
        chat,
        digest: digest.into(),
    });
}

fn refuse(p: &Person, chat: ChatId, digest: &str) {
    p.app.send(Cmd::Refuse {
        chat,
        digest: digest.into(),
    });
}

async fn joined_as(p: &mut Person, name: &str) {
    p.ev.wait(&format!("{name} to be in"), |e| {
        matches!(e, Event::PeerJoined { name: n, .. } if n == name).then_some(())
    })
    .await;
}

async fn noticed(p: &mut Person, notice: Notice) {
    p.ev.wait(&format!("{notice:?}"), |e| {
        matches!(e, Event::Notice { notice: n, .. } if *n == notice).then_some(())
    })
    .await;
}

fn network(relays: Vec<String>) -> Cmd {
    Cmd::SetNetwork {
        signal: SignalConfig {
            relays,
            trackers: vec![],
        },
        ice_servers: vec![],
        relay_only: false,
    }
}

async fn direct(p: &mut Person) {
    p.ev.wait("a direct path", |e| {
        let path = PathKind::Direct;
        matches!(e, Event::PeerPath { path: p, .. } if *p == path).then_some(())
    })
    .await;
}

/// A guest who knocks at `host`'s door by the room's link, and is let in.
async fn let_in(host: &mut Person, chat: ChatId, name: &str, relay: &str) -> (Person, ChatId) {
    let mut guest = person(name, None, false, vec![relay.into()]);
    let c = join(&guest, "3.n.max-team", None).await.unwrap();
    let digest = knocked(host, name).await;
    admit(host, chat, &digest);
    joined_as(host, name).await;
    joined(&mut guest, c).await;
    // A goodbye said before there is a path is lost.
    direct(host).await;
    direct(&mut guest).await;
    (guest, c)
}

/// The names under which this engine's events so far match.
fn names(p: &mut Person, pick: impl Fn(&Event) -> Option<&String>) -> Vec<String> {
    p.ev.drain();
    p.ev.seen.iter().filter_map(pick).cloned().collect()
}

fn knocks(p: &mut Person) -> Vec<String> {
    names(p, |e| match e {
        Event::Knock { name, .. } => Some(name),
        _ => None,
    })
}

/// Those among them nobody decided about yet.
fn waiting(p: &mut Person) -> usize {
    p.ev.drain();
    let count = |pick: fn(&Event) -> bool| p.ev.seen.iter().filter(|e| pick(e)).count();
    count(|e| matches!(e, Event::Knock { .. })) - count(|e| matches!(e, Event::KnockGone { .. }))
}

fn peers(p: &mut Person) -> Vec<String> {
    let mut all = names(p, |e| match e {
        Event::PeerJoined { name, .. } => Some(name),
        _ => None,
    });
    all.sort();
    all
}

/// A request to enter, made by hand.
struct Request {
    tag: PeerTag,
    digest: String,
    hs1: Vec<u8>,
    body: Vec<u8>,
    joiner: LinkJoiner,
}

/// Someone who guessed the id: hears everything, and says anything.
struct Stranger {
    keys: LinkKeys,
    topic: [u8; 32],
    heard: Arc<Mutex<Vec<Envelope>>>,
    out: mpsc::UnboundedSender<OutCmd>,
}

impl Stranger {
    async fn new(relay: &str) -> Self {
        Self::with(relay, None).await
    }

    /// With the passphrase, they are no stranger.
    async fn with(relay: &str, pass: Option<&str>) -> Self {
        let room = Room::new(ID, pass.is_some()).unwrap();
        let keys = room.root().unwrap().keys(pass).unwrap();
        let topic = keys.topic(hush_core::utc_day(now_ms()));
        let (tx, mut rx) = mpsc::unbounded_channel::<(String, [u8; 32])>();
        let out = spawn_nostr(relay.into(), tx);
        out.send(OutCmd::Join(topic)).unwrap();
        let heard = Arc::new(Mutex::new(Vec::new()));
        let (list, key) = (heard.clone(), *keys.env_key);
        tokio::spawn(async move {
            while let Some((wire, topic)) = rx.recv().await {
                let env = envelope::open(&key, &topic, &from_b64u(&wire).unwrap()).unwrap();
                list.lock().unwrap().push(env);
            }
        });
        settle().await;
        Self {
            keys,
            topic,
            heard,
            out,
        }
    }

    fn heard(&self, kind: u8, to: Option<PeerTag>) -> Vec<Envelope> {
        let all = self.heard.lock().unwrap();
        all.iter()
            .filter(|e| e.kind == kind && to.is_none_or(|t| e.to == t))
            .cloned()
            .collect()
    }

    async fn hear(&self, n: usize, kind: u8, to: Option<PeerTag>) -> Vec<Envelope> {
        for _ in 0..1200 {
            let hits = self.heard(kind, to);
            if hits.len() >= n {
                return hits;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!(
            "{n} envelopes of kind {kind} did not come: {:?}",
            self.heard(kind, to).len()
        );
    }

    fn say(&self, from: PeerTag, kind: u8, body: &[u8], to: PeerTag) {
        let env = Envelope {
            ts_ms: now_ms(),
            from,
            to,
            kind,
            body: body.to_vec(),
        };
        let wire = b64u(&envelope::seal(&self.keys.env_key, &self.topic, &env, &mut rng()));
        let topic = self.topic;
        self.out.send(OutCmd::Send { topic, wire }).unwrap();
    }

    /// `days_ago`: which day the proof of work is for.
    fn request(&self, name: &str, tag: PeerTag, days_ago: u32) -> Request {
        self.request_with(&hush_app::proto::room_hello(name, &tag, now_ms()), tag, days_ago)
    }

    fn request_with(&self, hello: &[u8], tag: PeerTag, days_ago: u32) -> Request {
        let (joiner, hs1) = LinkJoiner::start(&self.keys, hello, &mut rng());
        let day = hush_core::utc_day(now_ms()) - days_ago;
        let nonce = pow::solve(&knock_challenge(&self.keys.room_id, day, &hs1), pow::DEFAULT_BITS);
        Request {
            tag,
            digest: b64u(&sha256(&[&hs1])),
            body: knock(nonce, &hs1),
            hs1,
            joiner,
        }
    }

    fn knock(&self, r: &Request) {
        self.say(r.tag, kind::KNOCK, &r.body, BROADCAST);
    }

    /// Takes a member's answer: their HS3, without a connection, and their end of the session.
    fn take(&self, r: &Request, hs2: &Envelope) -> (Vec<u8>, Session) {
        let (ready, _) = r.joiner.read_hs2(&hs2.body).unwrap();
        let (hs3, est) = ready.write_hs3(br#"{"v":1}"#);
        (hs3, Session::new(&est, now_ms()))
    }

    /// Answers a guest's recorded knock as a member would, with a real offer.
    async fn answer(&self, knock: &Envelope, name: &str, from: PeerTag) {
        let (tx, _events) = mpsc::unbounded_channel();
        let rtc = rtc::spawn((), RtcOptions::default(), tx);
        let (reply, offer) = oneshot::channel();
        let _ = rtc.send(RtcCmd::CreateOffer(reply));
        let offer = offer.await.unwrap().unwrap();
        let (_, hs1) = split_knock(&knock.body).unwrap();
        let (pending, _) = LinkCreatorPending::read_hs1(&self.keys, hs1).unwrap();
        let hello = hush_app::proto::hello(name, Some(&offer));
        let (_, hs2) = pending.write_hs2(&hello, &mut rng()).unwrap();
        self.say(from, kind::HS2, &hs2, knock.from);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn any_member_lets_someone_in_and_that_holds_for_all() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, url) = open(&alice, None).await;
    assert_eq!(url, "https://hush.maxgfr.fr/#3.n.max-team");
    let (kind, expires) = alice
        .ev
        .wait("the room", |e| match e {
            Event::ChatOpened { kind, expires_ms, .. } => Some((kind.clone(), *expires_ms)),
            _ => None,
        })
        .await;
    let (id, creator) = (ID.to_string(), true);
    let passphrase = false;
    assert_eq!(
        kind,
        ChatKind::Room {
            id,
            passphrase,
            creator
        }
    );
    assert_eq!(expires, None);
    let stranger = Stranger::new(&r).await;
    let (mut bob, cb) = let_in(&mut alice, ca, "Bob", &r).await;

    // Case and spaces do not count in an id typed alone.
    let mut carol = person("Carol", None, false, vec![r]);
    let cc = join(&carol, " MAX-Team ", None).await.unwrap();
    let digest = knocked(&mut alice, "Carol").await;
    assert_eq!(knocked(&mut bob, "Carol").await, digest);
    settle().await;
    let knock = stranger.heard(kind::KNOCK, None).pop().unwrap();
    assert!(
        stranger.heard(kind::HS2, Some(knock.from)).is_empty(),
        "answered before anyone accepted"
    );
    assert!(peers(&mut carol).is_empty());

    // Bob did not open the room, and decides all the same.
    admit(&bob, cb, &digest);
    joined_as(&mut alice, "Carol").await;
    joined_as(&mut bob, "Carol").await;
    joined_as(&mut carol, "Alice").await;
    joined_as(&mut carol, "Bob").await;
    let (name, by) = ("Carol".to_string(), Some("Bob".to_string()));
    noticed(&mut alice, Notice::LetIn { name: name.clone(), by }).await;
    noticed(&mut bob, Notice::LetIn { name, by: None }).await;
    for p in [&mut alice, &mut bob] {
        p.ev.wait("the knock to go", |e| {
            matches!(e, Event::KnockGone { digest: d, .. } if *d == digest).then_some(())
        })
        .await;
    }
    let text = "hi all".to_string();
    carol.app.send(Cmd::Send { chat: cc, text });
    assert_eq!(message(&mut alice, ca, "hi all").await, "Carol");
    assert_eq!(message(&mut bob, cb, "hi all").await, "Carol");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stranger_gets_nothing_without_an_approval() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, _) = open(&alice, None).await;
    let stranger = Stranger::new(&r).await;
    let guest = stranger.request("Mallory", random(), 0);
    // Alone, HS1 is a group link's way in: here it asks for no approval, so it gets nothing.
    let hs1 = &guest.body[8..];
    stranger.say(guest.tag, kind::HS1, hs1, BROADCAST);
    // No proof of work, or one that is no longer good.
    let mut lazy = stranger.request("Lazy", random(), 0);
    let nonce = u64::from_be_bytes(lazy.body[..8].try_into().unwrap());
    let less = nonce.checked_sub(1).unwrap_or(u64::MAX); // the smallest solution, less one, is none
    lazy.body[..8].copy_from_slice(&less.to_be_bytes());
    stranger.knock(&lazy);
    stranger.say(random(), kind::KNOCK, &[0; 8], BROADCAST);
    stranger.knock(&stranger.request("Old", random(), 2));
    settle().await;
    assert!(knocks(&mut alice).is_empty());
    stranger.knock(&stranger.request("Yesterday", random(), 1));
    knocked(&mut alice, "Yesterday").await;

    stranger.knock(&guest);
    let digest = knocked(&mut alice, "Mallory").await;
    assert_eq!(digest, guest.digest);
    // Its HS1 alone still gets nothing, while someone is asked about it.
    stranger.say(guest.tag, kind::HS1, hs1, BROADCAST);
    stranger.knock(&guest);
    settle().await;
    assert_eq!(knocks(&mut alice), ["Yesterday", "Mallory"], "asked once each");
    assert!(stranger.heard.lock().unwrap().is_empty());
    let working = |e: &Event| {
        let status = ChatStatus::Connecting;
        matches!(e, Event::ChatStatus { status: s, .. } if *s == status)
    };
    assert!(!alice.ev.seen.iter().any(working), "a connection before the approval");

    admit(&alice, ca, &digest);
    let first = stranger.hear(1, kind::HS2, Some(guest.tag)).await;
    // A lost answer is sent again, to the tag that knocked first and to no other.
    stranger.knock(&guest);
    let again = stranger.hear(2, kind::HS2, Some(guest.tag)).await;
    assert_eq!(first[0].body, again[1].body);
    let body = guest.body.clone();
    stranger.say(random(), kind::KNOCK, &body, BROADCAST);
    settle().await;
    assert_eq!(stranger.heard(kind::HS2, None).len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn knocks_are_shown_clean_twenty_at_most_and_not_when_locked() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, _) = open(&alice, None).await;
    let stranger = Stranger::new(&r).await;
    stranger.knock(&stranger.request("alice\u{202e}\u{1b}", random(), 0));
    let same = alice
        .ev
        .wait("the knock", |e| match e {
            Event::Knock { name, same_name, .. } if name == "alice" => Some(*same_name),
            _ => None,
        })
        .await;
    assert!(same, "a member already goes by that name");
    let all: Vec<Request> = (0..20)
        .map(|n| stranger.request(&format!("g{n}"), random(), 0))
        .collect();
    for g in &all[..19] {
        stranger.knock(g);
    }
    knocked(&mut alice, "g18").await;
    let dropped = |p: &mut Person| {
        p.ev.drain();
        let notice = |e: &&Event| matches!(e, Event::Notice { notice, .. } if *notice == Notice::KnocksDropped);
        p.ev.seen.iter().filter(notice).count()
    };
    settle().await;
    assert_eq!(dropped(&mut alice), 0);
    // One without its proof of work is not worth a word.
    let mut lazy = stranger.request("Lazy", random(), 0);
    lazy.body[..8].copy_from_slice(&[0; 8]);
    stranger.knock(&lazy);
    settle().await;
    assert_eq!(dropped(&mut alice), 0);
    for _ in 0..3 {
        stranger.knock(&all[19]);
    }
    settle().await;
    assert_eq!(knocks(&mut alice).len(), 20);
    assert_eq!(dropped(&mut alice), 1, "Alice is told, once");

    alice.app.send(Cmd::Lock { chat: ca, locked: true });
    settle().await;
    assert_eq!(waiting(&mut alice), 0);
    stranger.knock(&all[19]);
    settle().await;
    assert_eq!(knocks(&mut alice).len(), 20, "locked");
    let locked = false;
    alice.app.send(Cmd::Lock { chat: ca, locked });
    settle().await;
    stranger.knock(&all[19]);
    knocked(&mut alice, "g19").await;
}

/// Anyone sees who a member answers, and can send something in that guest's name first.
#[tokio::test(flavor = "multi_thread")]
async fn a_forged_last_message_does_not_cost_the_guest_its_place() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, _) = open(&alice, None).await;
    let stranger = Stranger::new(&r).await;
    let bob = stranger.request("Bob", random(), 0);
    stranger.knock(&bob);
    let digest = knocked(&mut alice, "Bob").await;
    admit(&alice, ca, &digest);
    let hs2 = stranger.hear(1, kind::HS2, Some(bob.tag)).await.remove(0);
    let (hs3, _) = stranger.take(&bob, &hs2);
    let mut forged = hs3.clone();
    forged[0] ^= 1;
    for bad in [&forged[..], &[0; 80], &[]] {
        stranger.say(bob.tag, kind::HS3, bad, hs2.from);
    }
    settle().await;
    assert!(peers(&mut alice).is_empty());
    // A knock that comes again still gets the same answer.
    stranger.knock(&bob);
    let again = stranger.hear(2, kind::HS2, Some(bob.tag)).await;
    assert_eq!(again[1].body, hs2.body);
    stranger.say(bob.tag, kind::HS3, &hs3, hs2.from);
    joined_as(&mut alice, "Bob").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_only_counts_from_who_made_it() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, _) = open(&alice, None).await;
    let stranger = Stranger::new(&r).await;
    // Taken from Bob, and sent by someone else before Bob is heard.
    let bob = stranger.request("Bob", random(), 0);
    stranger.say(random(), kind::KNOCK, &bob.body, BROADCAST);
    // One that does not say whose it is.
    let hello = hush_app::proto::hello("Nobody", None);
    stranger.knock(&stranger.request_with(&hello, random(), 0));
    settle().await;
    assert!(knocks(&mut alice).is_empty());
    stranger.knock(&bob);
    knocked(&mut alice, "Bob").await;
    admit(&alice, ca, &bob.digest);
    stranger.hear(1, kind::HS2, Some(bob.tag)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn with_a_passphrase_a_recorded_request_opens_no_connection() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    open(&alice, Some(PASS)).await;
    let bob = Stranger::with(&r, Some(PASS)).await;
    let hello = |tag, at| hush_app::proto::room_hello("Bob", tag, at);
    let minutes = |n: u64| n * 60_000;
    // Too old, or from a clock that is far ahead; without a date; under another tag.
    let tag: PeerTag = random();
    for at in [now_ms() - minutes(11), now_ms() + minutes(11)] {
        let old = bob.request_with(&hello(&tag, at), tag, 0);
        bob.say(tag, kind::HS1, &old.hs1, BROADCAST);
    }
    let undated = json(&[("tag", b64u(&tag).into())]);
    let undated = bob.request_with(&undated, tag, 0);
    bob.say(tag, kind::HS1, &undated.hs1, BROADCAST);
    let good = bob.request_with(&hello(&tag, now_ms() - minutes(9)), tag, 0);
    for _ in 0..3 {
        bob.say(random(), kind::HS1, &good.hs1, BROADCAST);
    }
    settle().await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(bob.heard(kind::HS2, None).is_empty());
    let working = |e: &Event| {
        let status = ChatStatus::Connecting;
        matches!(e, Event::ChatStatus { status: s, .. } if *s == status)
    };
    alice.ev.drain();
    assert!(
        !alice.ev.seen.iter().any(working),
        "a connection for a recorded request"
    );

    bob.say(tag, kind::HS1, &good.hs1, BROADCAST);
    bob.hear(1, kind::HS2, Some(tag)).await;
}

fn json(fields: &[(&str, serde_json::Value)]) -> Vec<u8> {
    let mut v = serde_json::json!({"v": 1, "name": "Bob"});
    for (k, x) in fields {
        v[*k] = x.clone();
    }
    v.to_string().into_bytes()
}

#[tokio::test(flavor = "multi_thread")]
async fn two_who_wait_under_one_name_are_both_marked() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, _) = open(&alice, None).await;
    let stranger = Stranger::new(&r).await;
    let same = |p: &mut Person, digest: &str| {
        p.ev.drain();
        let of = |e: &Event| match e {
            Event::Knock {
                digest: d, same_name, ..
            }
            | Event::KnockSameName {
                digest: d, same_name, ..
            } if d == digest => Some(*same_name),
            _ => None,
        };
        p.ev.seen.iter().filter_map(of).next_back().unwrap()
    };
    let (bob, other, nameless) = (
        stranger.request("Bob", random(), 0),
        stranger.request("bob", random(), 0),
        [stranger.request("", random(), 0), stranger.request("", random(), 0)],
    );
    stranger.knock(&bob);
    knocked(&mut alice, "Bob").await;
    assert!(!same(&mut alice, &bob.digest));
    stranger.knock(&other);
    knocked(&mut alice, "bob").await;
    assert!(same(&mut alice, &bob.digest) && same(&mut alice, &other.digest));
    for n in &nameless {
        stranger.knock(n);
    }
    settle().await;
    assert!(!same(&mut alice, &nameless[1].digest), "no name is nobody's");
    // One of the two is gone: the other is the only one again.
    refuse(&alice, ca, &other.digest);
    tokio::time::sleep(Duration::from_millis(1100)).await;
    assert!(!same(&mut alice, &bob.digest));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_approval_that_arrives_before_the_knock_is_kept_for_it() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, _) = open(&alice, None).await;
    let (mut bob, _) = let_in(&mut alice, ca, "Bob", &r).await;
    // Bob no longer hears the channel; his session with Alice goes on.
    bob.app.send(network(vec![]));
    settle().await;
    let (mut carol, _) = let_in(&mut alice, ca, "Carol", &r).await;
    settle().await;
    assert_eq!(peers(&mut bob), ["Alice"]);
    bob.app.send(network(vec![r]));
    joined_as(&mut bob, "Carol").await;
    joined_as(&mut carol, "Bob").await;
    assert!(knocks(&mut bob).is_empty(), "already decided");
    // Whichever heard the other first, Alice's approval was enough.
    let told = |p: &mut Person, name: &str| {
        p.ev.drain();
        let (name, by) = (name.to_string(), Some("Alice".to_string()));
        let expected = Notice::LetIn { name, by };
        let mut seen = p.ev.seen.iter();
        seen.any(|e| matches!(e, Event::Notice { notice, .. } if *notice == expected))
    };
    assert!(told(&mut bob, "Carol") || told(&mut carol, "Bob"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refusal_holds_for_all_and_yields_to_an_approval() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, _) = open(&alice, None).await;
    let (mut bob, cb) = let_in(&mut alice, ca, "Bob", &r).await;
    let stranger = Stranger::new(&r).await;

    let mut dave = person("Dave", None, false, vec![r]);
    let cd = join(&dave, "3.n.max-team", None).await.unwrap();
    let digest = knocked(&mut alice, "Dave").await;
    knocked(&mut bob, "Dave").await;
    refuse(&alice, ca, &digest);
    let reason = dave
        .ev
        .wait("the refusal", |e| match e {
            Event::ChatEnded { chat, reason } if *chat == cd => Some(*reason),
            _ => None,
        })
        .await;
    assert_eq!(reason, EndReason::Refused);
    let (name, by) = ("Dave".to_string(), Some("Alice".to_string()));
    noticed(&mut bob, Notice::TurnedAway { name, by }).await;
    // The same knock again, from the same tag or another, asks nobody.
    let knock = stranger.hear(1, kind::KNOCK, None).await.pop().unwrap();
    for from in [knock.from, random()] {
        stranger.say(from, kind::KNOCK, &knock.body, BROADCAST);
    }
    settle().await;
    assert_eq!(knocks(&mut alice), ["Bob", "Dave"]);
    assert_eq!(knocks(&mut bob), ["Dave"]);
    assert!(stranger.heard(kind::HS2, None).is_empty());

    // Two members decide at once, one each way.
    let both = stranger.request("Both", random(), 0);
    stranger.knock(&both);
    knocked(&mut alice, "Both").await;
    knocked(&mut bob, "Both").await;
    // The admission goes first: a member who hears of a refusal before deciding has nobody left to admit.
    admit(&bob, cb, &both.digest);
    refuse(&alice, ca, &both.digest);
    settle().await;
    stranger.knock(&both);
    let answers = stranger.hear(2, kind::HS2, Some(both.tag)).await;
    let first = answers[0].from;
    assert!(answers.iter().any(|a| a.from != first), "only one member answered");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_approval_serves_once() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, url) = open(&alice, None).await;
    let stranger = Stranger::new(&r).await;
    let (bob, cb) = let_in(&mut alice, ca, "Bob", &r).await;
    let knock = stranger.heard(kind::KNOCK, None).remove(0);
    let answers = stranger.heard(kind::HS2, None).len();
    bob.app.send(Cmd::End { chat: cb });
    alice
        .ev
        .wait("Bob to leave", |e| matches!(e, Event::PeerLeft { .. }).then_some(()))
        .await;
    for from in [knock.from, random()] {
        stranger.say(from, kind::KNOCK, &knock.body, BROADCAST);
    }
    settle().await;
    assert_eq!(knocks(&mut alice), ["Bob"]);
    assert_eq!(stranger.heard(kind::HS2, None).len(), answers);

    // Bob himself can knock again, under the same tag.
    alice.ev.clear();
    let again = join(&bob, &url, None).await.unwrap();
    let digest = knocked(&mut alice, "Bob").await;
    admit(&alice, ca, &digest);
    joined_as(&mut alice, "Bob").await;
    let text = "back".to_string();
    bob.app.send(Cmd::Send { chat: again, text });
    message(&mut alice, ca, "back").await;
}

/// The psk of an approval room is public: whoever recorded a knock can answer it, and would sit in
/// the room in that guest's eyes. Guests only listen for answers for as long as they need.
#[tokio::test(flavor = "multi_thread")]
async fn a_settled_guest_takes_no_more_answers() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, _) = open(&alice, None).await;
    let stranger = Stranger::new(&r).await;
    let (mut bob, _) = let_in(&mut alice, ca, "Bob", &r).await;
    let sent = stranger.heard(kind::KNOCK, None).len();
    let knock = stranger.heard(kind::KNOCK, None).remove(0);
    // What the stranger sends is a good answer: still asking, Bob takes it.
    stranger.answer(&knock, "Eve", random()).await;
    joined_as(&mut bob, "Eve").await;

    stranger.hear(sent + 5, kind::KNOCK, None).await;
    tokio::time::sleep(Duration::from_secs(7)).await;
    assert_eq!(stranger.heard(kind::KNOCK, None).len(), sent + 5);
    stranger.answer(&knock, "Mallory", random()).await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(peers(&mut bob), ["Alice", "Eve"]);
}

/// Alice's room, and Eve, who guessed the id and opened the same one where nobody was: she answers
/// Bob's knock first, and he takes her for a member. That must stay his mistake alone.
struct Forged {
    alice: Person,
    ca: ChatId,
    eve: Person,
    ce: ChatId,
    bob: Person,
    /// Bob's request, which Alice was asked about.
    digest: String,
    stranger: Stranger,
    bobs: PeerTag,
    /// A relay where only Eve listens.
    aside: String,
}

async fn forge(r: &str) -> Forged {
    let aside = relay().await;
    let mut eve = person("Eve", None, false, vec![aside.clone()]);
    let mut alice = person("Alice", None, false, vec![r.into()]);
    let (ce, _) = open(&eve, None).await;
    let (ca, url) = open(&alice, None).await;
    eve.app.send(network(vec![r.into(), aside.clone()]));
    let stranger = Stranger::new(r).await;
    let mut bob = person("Bob", None, false, vec![r.into()]);
    join(&bob, &url, None).await.unwrap();
    let digest = knocked(&mut alice, "Bob").await;
    assert_eq!(knocked(&mut eve, "Bob").await, digest);
    admit(&eve, ce, &digest);
    joined_as(&mut bob, "Eve").await;
    joined_as(&mut eve, "Bob").await;
    direct(&mut bob).await;
    direct(&mut eve).await;
    let bobs = stranger.heard(kind::KNOCK, None).remove(0).from;
    Forged {
        alice,
        ca,
        eve,
        ce,
        bob,
        digest,
        stranger,
        bobs,
        aside,
    }
}

impl Forged {
    /// Alice accepts Bob. Returns her tag.
    async fn let_bob_in(&mut self) -> PeerTag {
        let eves = self.stranger.heard(kind::HS2, Some(self.bobs)).remove(0).from;
        admit(&self.alice, self.ca, &self.digest);
        joined_as(&mut self.alice, "Bob").await;
        joined_as(&mut self.bob, "Alice").await;
        settle().await;
        let answers = self.stranger.heard(kind::HS2, Some(self.bobs));
        answers.iter().map(|a| a.from).find(|t| *t != eves).unwrap()
    }

    fn answered(&self, guest: PeerTag, member: PeerTag) -> bool {
        let answers = self.stranger.heard(kind::HS2, Some(guest));
        answers.iter().any(|a| a.from == member)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_forged_member_lets_nobody_in_through_the_guest_it_fooled() {
    let r = relay().await;
    let mut f = forge(&r).await;
    // Eve alone hears this knock, and tells Bob that she admits it.
    let guest = f.stranger.request("Mallory", random(), 0);
    Stranger::new(&f.aside).await.knock(&guest);
    assert_eq!(knocked(&mut f.eve, "Mallory").await, guest.digest);
    admit(&f.eve, f.ce, &guest.digest);
    settle().await;
    let alices = f.let_bob_in().await;

    f.stranger.knock(&guest);
    assert_eq!(knocked(&mut f.alice, "Mallory").await, guest.digest);
    f.stranger.knock(&guest);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(f.answered(guest.tag, f.bobs), "Bob believed Eve");
    assert!(!f.answered(guest.tag, alices));
    assert_eq!(waiting(&mut f.alice), 1, "Alice is still asked");
    assert_eq!(peers(&mut f.alice), ["Bob"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn nor_locks_the_room_through_that_guest() {
    let r = relay().await;
    let mut f = forge(&r).await;
    let locked = |p: &mut Person| {
        p.ev.drain();
        p.ev.seen.iter().any(|e| matches!(e, Event::Locked { .. }))
    };
    f.eve.app.send(Cmd::Lock {
        chat: f.ce,
        locked: true,
    });
    f.bob
        .ev
        .wait("the lock", |e| matches!(e, Event::Locked { .. }).then_some(()))
        .await;
    f.let_bob_in().await;
    direct(&mut f.alice).await;
    offers_settle().await;
    assert!(!locked(&mut f.alice), "Bob passed on what Eve said");
}

#[tokio::test(flavor = "multi_thread")]
async fn nor_someone_already_connected_to_that_guest() {
    let r = relay().await;
    let mut f = forge(&r).await;
    let mut mallory = person("Mallory", None, false, vec![r]);
    join(&mallory, "3.n.max-team", None).await.unwrap();
    let digest = knocked(&mut f.eve, "Mallory").await;
    assert_eq!(knocked(&mut f.alice, "Mallory").await, digest);
    admit(&f.eve, f.ce, &digest);
    joined_as(&mut f.bob, "Mallory").await;
    joined_as(&mut mallory, "Bob").await;
    let tag = f.stranger.heard(kind::HS2, None).pop().unwrap().to;
    assert_ne!(tag, f.bobs);
    let alices = f.let_bob_in().await;

    // Mallory still knocks, for the members who missed it.
    let knocks = |f: &Forged| {
        let all = f.stranger.heard(kind::KNOCK, None);
        all.iter().filter(|k| k.from == tag).count()
    };
    let before = knocks(&f);
    while knocks(&f) == before {
        settle().await;
    }
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(!f.answered(tag, alices));
    assert_eq!(waiting(&mut f.alice), 1, "Alice is still asked");
    assert_eq!(peers(&mut f.alice), ["Bob"]);
    assert_eq!(peers(&mut mallory), ["Bob", "Eve"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn of_two_guests_answering_each_other_the_smaller_tag_gives_up_its_answer() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, _) = open(&alice, None).await;
    let stranger = Stranger::new(&r).await;
    let (mut bob, _) = let_in(&mut alice, ca, "Bob", &r).await;
    let from_bob = stranger.heard(kind::KNOCK, None).remove(0);
    for (name, tag, yields) in [("Smaller", [0x00; 16], false), ("Larger", [0xff; 16], true)] {
        let mut tag: PeerTag = tag;
        tag[15] = 1;
        let guest = stranger.request(name, tag, 0);
        stranger.knock(&guest);
        knocked(&mut alice, name).await;
        admit(&alice, ca, &guest.digest);
        // Both Alice and Bob answer; the other guest answers Bob at the same time.
        let answers = stranger.hear(2, kind::HS2, Some(tag)).await;
        assert!(answers.iter().any(|a| a.from == from_bob.from));
        stranger.answer(&from_bob, name, tag).await;
        if yields {
            joined_as(&mut bob, name).await;
            let taken = stranger.hear(1, kind::HS3, Some(tag)).await;
            assert_eq!(taken[0].from, from_bob.from);
        } else {
            tokio::time::sleep(Duration::from_secs(2)).await;
            assert!(
                stranger.heard(kind::HS3, Some(tag)).is_empty(),
                "it keeps its own answer"
            );
        }
    }
    assert_eq!(peers(&mut bob), ["Alice", "Larger"]);
}

/// Giving up our own answer costs a member: only one that opens is worth it.
#[tokio::test(flavor = "multi_thread")]
async fn an_answer_that_does_not_open_does_not_cost_ours() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, _) = open(&alice, None).await;
    let stranger = Stranger::new(&r).await;
    let (mut bob, _) = let_in(&mut alice, ca, "Bob", &r).await;
    let bobs = stranger.heard(kind::KNOCK, None).remove(0).from;
    let larger = stranger.request("Larger", [0xff; 16], 0);
    stranger.knock(&larger);
    knocked(&mut alice, "Larger").await;
    admit(&alice, ca, &larger.digest);
    let answers = stranger.hear(2, kind::HS2, Some(larger.tag)).await;
    let hs2 = answers.iter().find(|a| a.from == bobs).unwrap();
    stranger.say(larger.tag, kind::HS2, &hs2.body, bobs);
    settle().await;
    let (hs3, _) = stranger.take(&larger, hs2);
    stranger.say(larger.tag, kind::HS3, &hs3, bobs);
    joined_as(&mut bob, "Larger").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn two_guests_let_in_together_find_each_other_once() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, url) = open(&alice, None).await;
    let mut bob = person("Bob", None, false, vec![r.clone()]);
    let mut carol = person("Carol", None, false, vec![r]);
    let cb = join(&bob, &url, None).await.unwrap();
    let cc = join(&carol, &url, None).await.unwrap();
    for name in ["Bob", "Carol"] {
        let digest = knocked(&mut alice, name).await;
        admit(&alice, ca, &digest);
    }
    joined_as(&mut bob, "Carol").await;
    joined_as(&mut carol, "Bob").await;
    let text = "hi Bob".to_string();
    carol.app.send(Cmd::Send { chat: cc, text });
    message(&mut bob, cb, "hi Bob").await;
    let text = "hi Carol".to_string();
    bob.app.send(Cmd::Send { chat: cb, text });
    message(&mut carol, cc, "hi Carol").await;
    assert_eq!(peers(&mut alice), ["Bob", "Carol"]);
    assert_eq!(peers(&mut bob), ["Alice", "Carol"]);
    assert_eq!(peers(&mut carol), ["Alice", "Bob"]);
    let mut asked = knocks(&mut alice);
    asked.sort();
    assert_eq!(asked, ["Bob", "Carol"], "asked once each");
    // One of them may hear the other knock before Alice says who she let in.
    assert_eq!((waiting(&mut bob), waiting(&mut carol)), (0, 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_last_member_keeps_the_room_open() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, _) = open(&alice, None).await;
    let stranger = Stranger::new(&r).await;
    let (mut bob, cb) = let_in(&mut alice, ca, "Bob", &r).await;
    let forge = |tag: PeerTag| stranger.say(random(), kind::TAKEN, &[], tag);
    let bobs = stranger.heard(kind::KNOCK, None).remove(0).from;
    forge(bobs);
    bob.ev.clear();
    alice.app.send(Cmd::End { chat: ca });
    bob.ev
        .wait("Bob to be alone", |e| {
            let status = ChatStatus::Waiting;
            matches!(e, Event::ChatStatus { status: s, .. } if *s == status).then_some(())
        })
        .await;
    // Anyone can forge a refusal: it does nothing to someone who was let in.
    forge(bobs);
    settle().await;
    let mut carol = person("Carol", None, false, vec![r]);
    assert_eq!(
        ask_to_open(&carol, Some(PASS)).await.unwrap(),
        RoomOpening::AlreadyOpen { passphrase: false }
    );
    join(&carol, ID, None).await.unwrap();
    let digest = knocked(&mut bob, "Carol").await;
    admit(&bob, cb, &digest);
    joined_as(&mut carol, "Bob").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn members_answer_lookups_and_guests_do_not() {
    let r = relay().await;
    let alice = person("Alice", None, false, vec![r.clone()]);
    let stranger = Stranger::new(&r).await;
    // At the door of an empty room: a guest says nothing about it.
    let ca = join(&alice, "3.n.max-team", None).await.unwrap();
    let bob = person("Bob", None, false, vec![r]);
    let e = join(&bob, ID, None).await.unwrap_err();
    assert_eq!(room_error(&e), Some(RoomError::NobodyThere));
    assert_eq!(stranger.heard(kind::LOOKUP, None).len(), 3);
    assert!(stranger.heard(kind::HERE, None).is_empty());

    // Its own engine cannot be there twice.
    let e = ask_to_open(&alice, None).await.unwrap_err();
    assert_eq!(room_error(&e), Some(RoomError::AlreadyHere));
    alice.app.send(Cmd::End { chat: ca });
    open(&alice, None).await;
    // The relay may not know yet that she listens again: what comes before that is lost.
    for _ in 0..60 {
        if !stranger.heard(kind::HERE, None).is_empty() {
            break;
        }
        stranger.say(random(), kind::LOOKUP, &[], BROADCAST);
        settle().await;
    }
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let before = stranger.heard(kind::HERE, None).len();
    for _ in 0..5 {
        stranger.say(random(), kind::LOOKUP, &[], BROADCAST);
    }
    let here = stranger.hear(before + 1, kind::HERE, None).await;
    settle().await;
    assert_eq!(
        stranger.heard(kind::HERE, None).len(),
        before + 1,
        "at most once per second"
    );
    assert!(here.iter().all(|h| h.body == [1]));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_passphrase_opens_the_room_and_nothing_else_does() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let e = ask_to_open(&alice, Some("too short")).await.unwrap_err();
    assert_eq!(room_error(&e), Some(RoomError::ShortPassphrase));
    let (ca, url) = open(&alice, Some(PASS)).await;
    assert!(url.ends_with("#3.n.max-team.p"));
    // A link that lost its end opens another room, one that asks its members.
    let e = join(&alice, url.trim_end_matches(".p"), Some(PASS)).await.unwrap_err();
    assert_eq!(room_error(&e), Some(RoomError::PassphraseUnused));
    let stranger = Stranger::new(&r).await;

    // The id alone: a member says that a passphrase is needed. So does the link, by itself.
    let mut bob = person("Bob", None, false, vec![r.clone()]);
    for input in [ID, url.as_str()] {
        let e = join(&bob, input, None).await.unwrap_err();
        assert_eq!(room_error(&e), Some(RoomError::PassphraseNeeded));
    }
    let cb = join(&bob, &url, Some("not the right one")).await.unwrap();
    // It gets no answer, nor does a knock. A refusal belongs to the other kind of room.
    stranger.knock(&stranger.request("Carol", random(), 0));
    let hs1 = stranger.hear(1, kind::HS1, None).await.remove(0);
    stranger.say(random(), kind::TAKEN, &[], hs1.from);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(knocks(&mut alice).is_empty() && peers(&mut alice).is_empty());
    assert!(stranger.heard(kind::HS2, None).is_empty());
    let ended = |p: &mut Person| {
        p.ev.drain();
        p.ev.seen.iter().any(|e| matches!(e, Event::ChatEnded { .. }))
    };
    assert!(!ended(&mut bob));
    bob.app.send(Cmd::End { chat: cb });

    let mut dave = person("Dave", None, false, vec![r]);
    let cd = join(&dave, ID, Some(PASS)).await.unwrap();
    joined(&mut dave, cd).await;
    joined_as(&mut alice, "Dave").await;
    direct(&mut dave).await;
    direct(&mut alice).await;
    assert!(knocks(&mut alice).is_empty());
    // Its HS1 is spent once it was in.
    let hs1 = stranger.heard(kind::HS1, None).pop().unwrap();
    let answers = stranger.heard(kind::HS2, None).len();
    dave.app.send(Cmd::End { chat: cd });
    alice
        .ev
        .wait("Dave to leave", |e| {
            matches!(e, Event::PeerLeft { chat, .. } if *chat == ca).then_some(())
        })
        .await;
    stranger.say(hs1.from, kind::HS1, &hs1.body, BROADCAST);
    settle().await;
    assert_eq!(stranger.heard(kind::HS2, None).len(), answers);
}

/// Anyone can claim that a room is entered by approval. With a passphrase in hand, that is not the
/// room we look for: knocking there would show our name to whoever forged the answer.
#[tokio::test(flavor = "multi_thread")]
async fn a_forged_answer_does_not_lead_away_from_the_passphrase() {
    let r = relay().await;
    let stranger = Stranger::new(&r).await;
    let bob = person("Bob", None, false, vec![r]);
    let looking = tokio::spawn(async move { join(&bob, ID, Some(PASS)).await });
    for n in 1..=3 {
        let asked = stranger.hear(n, kind::LOOKUP, None).await.pop().unwrap();
        stranger.say(random(), kind::HERE, &[1], asked.from);
    }
    let e = looking.await.unwrap().unwrap_err();
    assert_eq!(room_error(&e), Some(RoomError::NobodyThere));
}

/// What an engine asks its phone to advertise.
#[derive(Default)]
struct Radio(Mutex<Vec<Vec<u8>>>);

impl LocalHost for Radio {
    fn advertise(&self, tokens: Vec<Vec<u8>>) {
        *self.0.lock().unwrap() = tokens;
    }
    fn scan(&self, _: Vec<Vec<u8>>) {}
    fn send(&self, _: LinkId, _: Vec<u8>) {}
    fn close(&self, _: LinkId) {}
}

/// A room's discovery token can be computed from a guessed id: nearby, it would tell who is in it.
#[tokio::test(flavor = "multi_thread")]
async fn a_room_is_not_advertised_nearby() {
    let dir = tempfile::tempdir().unwrap();
    let radio = Arc::new(Radio::default());
    let (tx, rx) = mpsc::unbounded_channel();
    let cfg = config("Alice", dir.path().into(), None, vec![]);
    let app = App::start(cfg, tx, Some(radio.clone() as Arc<dyn LocalHost>));
    let ev = Events::new(rx);
    let alice = Person { app, ev, dir };
    open(&alice, None).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(radio.0.lock().unwrap().is_empty());
}

// ── files shared under the id ───────────────────────────────────────────────

/// Writes a file, and what `Cmd::ShareFiles` takes to offer it under `rel`.
fn source(p: &Person, rel: &str) -> (std::path::PathBuf, String) {
    let path = p.dir.path().join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, rel).unwrap();
    (path, rel.into())
}

/// Files offered to this engine, with their ids, oldest first.
fn offered(p: &mut Person) -> Vec<(String, String)> {
    p.ev.drain();
    let offer = |e: &Event| match e {
        Event::FileOffered {
            peer: Some(_),
            name,
            id,
            ..
        } => Some((name.clone(), id.clone())),
        _ => None,
    };
    p.ev.seen.iter().filter_map(offer).collect()
}

async fn is_offered(p: &mut Person, file: &str) -> String {
    p.ev.wait(&format!("the offer of {file}"), |e| match e {
        Event::FileOffered {
            peer: Some(_),
            name,
            id,
            ..
        } if name == file => Some(id.clone()),
        _ => None,
    })
    .await
}

fn file_names(p: &mut Person) -> Vec<String> {
    offered(p).into_iter().map(|(name, _)| name).collect()
}

/// Longer than an offer waits: a path has to settle, and offers go out twice a second.
async fn offers_settle() {
    tokio::time::sleep(Duration::from_millis(1800)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn shared_files_are_offered_to_each_newcomer_and_ordinary_ones_are_not() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, _) = open(&alice, None).await;
    let files = vec![source(&alice, "album/a.txt"), source(&alice, "album/2024/b.txt")];
    let missing = (alice.dir.path().join("gone"), "gone.txt".to_string());
    alice.app.send(Cmd::ShareFiles {
        chat: ca,
        files: [files, vec![missing]].concat(),
    });
    alice
        .ev
        .wait("the missing file to be said", |e| match e {
            Event::Notice {
                notice: Notice::CannotSend { reason },
                ..
            } => reason.starts_with("gone.txt").then_some(()),
            _ => None,
        })
        .await;

    // Someone who asks to enter is offered nothing, however long the request waits.
    let mut bob = person("Bob", None, false, vec![r.clone()]);
    let cb = join(&bob, "3.n.max-team", None).await.unwrap();
    let digest = knocked(&mut alice, "Bob").await;
    offers_settle().await;
    assert!(file_names(&mut bob).is_empty() && peers(&mut alice).is_empty());
    admit(&alice, ca, &digest);
    is_offered(&mut bob, "b.txt").await;
    assert_eq!(file_names(&mut bob), ["a.txt", "b.txt"]);

    let (path, _) = source(&alice, "chat.txt");
    alice.app.send(Cmd::SendFile { chat: ca, path });
    is_offered(&mut bob, "chat.txt").await;
    let (mut carol, cc) = let_in(&mut alice, ca, "Carol", &r).await;
    is_offered(&mut carol, "b.txt").await;
    offers_settle().await;
    assert_eq!(file_names(&mut carol), ["a.txt", "b.txt"]);
    assert_eq!(file_names(&mut bob), ["a.txt", "b.txt", "chat.txt"]);

    // Both take them, in their folders.
    for (p, chat) in [(&mut bob, cb), (&mut carol, cc)] {
        for (_, id) in offered(p) {
            p.app.send(Cmd::GetFile { chat, id });
        }
        let album = p.dir.path().join("out/album");
        for file in ["a.txt", "2024/b.txt"] {
            let path = album.join(file);
            p.ev.wait(file, |e| {
                matches!(e, Event::FileSaved { path: saved, .. } if *saved == path).then_some(())
            })
            .await;
            assert_eq!(std::fs::read_to_string(&path).unwrap(), format!("album/{file}"));
        }
    }

    // Retracted: the next one hears nothing of it.
    let a_txt = offered(&mut bob)[0].1.clone();
    alice.app.send(Cmd::Delete { chat: ca, id: a_txt });
    let (mut dave, _) = let_in(&mut alice, ca, "Dave", &r).await;
    is_offered(&mut dave, "b.txt").await;
    offers_settle().await;
    assert_eq!(file_names(&mut dave), ["b.txt"]);

    // The room goes on without Alice, not her files.
    alice.app.send(Cmd::End { chat: ca });
    bob.ev
        .wait("Alice to leave", |e| {
            matches!(e, Event::PeerLeft { name, .. } if name == "Alice").then_some(())
        })
        .await;
    let (mut erin, _) = let_in(&mut bob, cb, "Erin", &r).await;
    offers_settle().await;
    assert!(file_names(&mut erin).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn shared_files_go_with_their_timer() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    alice.app.send(Cmd::SetTtl(4));
    let (ca, _) = open(&alice, Some(PASS)).await;
    alice.app.send(Cmd::SetTtl(4)); // the room was opened with no timer of its own
    let file = source(&alice, "short.txt");
    alice.app.send(Cmd::ShareFiles {
        chat: ca,
        files: vec![file],
    });
    let ends = alice
        .ev
        .wait("the file to be shared", |e| match e {
            Event::FileOffered { expires_at, .. } => *expires_at,
            _ => None,
        })
        .await;
    let mut bob = person("Bob", None, false, vec![r.clone()]);
    join(&bob, ID, Some(PASS)).await.unwrap();
    is_offered(&mut bob, "short.txt").await;
    let theirs = bob.ev.seen.iter().find_map(|e| match e {
        Event::FileOffered { expires_at, .. } => *expires_at,
        _ => None,
    });
    assert!(
        theirs.unwrap() <= ends + 2000,
        "what was left of it, not all of it again"
    );
    tokio::time::sleep(Duration::from_millis(ends.saturating_sub(now_ms()) + 600)).await;
    let mut carol = person("Carol", None, false, vec![r]);
    join(&carol, ID, Some(PASS)).await.unwrap();
    joined_as(&mut alice, "Carol").await;
    direct(&mut carol).await;
    offers_settle().await;
    assert!(file_names(&mut carol).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_shared_file_is_never_sealed_on_a_server() {
    let r = relay().await;
    let (server, blobs) = common::blossom().await;
    let alice = person("Alice", None, false, vec![r.clone()]);
    let mut bob = person("Bob", None, false, vec![r.clone()]);
    for p in [&alice, &bob] {
        p.app.send(Cmd::SetBlossom(vec![server.clone()]));
    }
    // Only through a TURN server, and there is none: no direct path.
    alice.app.send(Cmd::SetNetwork {
        signal: SignalConfig {
            relays: vec![r],
            trackers: vec![],
        },
        ice_servers: vec![IceServer {
            urls: vec!["turn:127.0.0.1:9".into()],
            username: "u".into(),
            credential: "c".into(),
        }],
        relay_only: true,
    });
    let (ca, _) = open(&alice, Some(PASS)).await;
    let file = source(&alice, "shared.txt");
    alice.app.send(Cmd::ShareFiles {
        chat: ca,
        files: vec![file],
    });
    let cb = join(&bob, ID, Some(PASS)).await.unwrap();
    let id = is_offered(&mut bob, "shared.txt").await;
    bob.app.send(Cmd::GetFile { chat: cb, id });
    let reason = bob
        .ev
        .wait("the refusal", |e| match e {
            Event::FileFailed { reason, .. } => Some(reason.clone()),
            _ => None,
        })
        .await;
    assert!(reason.contains("direct connection"), "{reason}");
    assert_eq!(blobs.uploads.load(std::sync::atomic::Ordering::SeqCst), 0);

    // An ordinary file still goes that way.
    let (path, _) = source(&alice, "chat.txt");
    alice.app.send(Cmd::SendFile { chat: ca, path });
    let id = is_offered(&mut bob, "chat.txt").await;
    bob.app.send(Cmd::GetFile { chat: cb, id });
    bob.ev
        .wait("the sealed copy", |e| {
            matches!(e, Event::FileSaved { .. }).then_some(())
        })
        .await;
    assert!(blobs.uploads.load(std::sync::atomic::Ordering::SeqCst) > 0);
}

/// A sender serves a few files at a time, and refuses what it is asked beyond that.
#[tokio::test(flavor = "multi_thread")]
async fn a_whole_folder_can_be_asked_for_at_once() {
    const FILES: usize = 20;
    let r = relay().await;
    let alice = person("Alice", None, false, vec![r.clone()]);
    let (ca, _) = open(&alice, Some(PASS)).await;
    let files = (0..FILES).map(|n| source(&alice, &format!("many/{n}.txt"))).collect();
    // Not one of them fits in what is sent ahead, but the empty one.
    for n in 0..FILES {
        let size = if n == 7 { 0 } else { 1 << 20 };
        std::fs::write(alice.dir.path().join(format!("many/{n}.txt")), vec![n as u8; size]).unwrap();
    }
    alice.app.send(Cmd::ShareFiles { chat: ca, files });
    let mut bob = person("Bob", None, false, vec![r]);
    let cb = join(&bob, ID, Some(PASS)).await.unwrap();
    for _ in 0..FILES {
        let id = bob
            .ev
            .wait("an offer", |e| match e {
                Event::FileOffered { id, .. } => Some(id.clone()),
                _ => None,
            })
            .await;
        bob.ev
            .seen
            .retain(|e| !matches!(e, Event::FileOffered { id: i, .. } if *i == id));
        bob.app.send(Cmd::GetFile { chat: cb, id });
    }
    let mut saved = 0;
    while saved < FILES {
        bob.ev
            .wait(&format!("file {saved} of {FILES}"), |e| {
                matches!(e, Event::FileSaved { .. }).then_some(())
            })
            .await;
        saved += bob
            .ev
            .seen
            .iter()
            .filter(|e| matches!(e, Event::FileSaved { .. }))
            .count();
        bob.ev.seen.clear();
    }
    assert_eq!(
        std::fs::read_dir(bob.dir.path().join("out/many")).unwrap().count(),
        FILES
    );
}
