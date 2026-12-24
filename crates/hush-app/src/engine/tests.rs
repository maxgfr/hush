//! What waits for the clock, for a full room or for a lost path: one engine without a network, whose
//! peers are the other ends of its sessions, held by the test.

use hush_core::envelope;
use hush_core::room::Room;
use hush_core::vault::KdfParams;

use super::*;
use crate::signal::{OutCmd, SignalConfig};

fn ago(secs: u64) -> Instant {
    Instant::now()
        .checked_sub(Duration::from_secs(secs))
        .expect("a clock that ran for a while")
}

/// The engine, a conversation in it, and all that it tells.
struct Bench {
    e: Engine,
    chat: ChatId,
    keys: LinkKeys,
    events: mpsc::UnboundedReceiver<Event>,
    relay: mpsc::UnboundedReceiver<OutCmd>,
    /// What went to the relay and nobody looked at yet: topic, sealed envelope.
    relayed: Vec<([u8; 32], Vec<u8>)>,
    dir: tempfile::TempDir,
}

/// A peer: the other end of a session, and of a WebRTC link that carries nothing by itself.
struct Them {
    tag: PeerTag,
    session: Session,
    rtc: mpsc::UnboundedReceiver<RtcCmd>,
    link: u64,
}

fn room_keys(passphrase: bool) -> (RoomState, LinkKeys) {
    let cheap = KdfParams { m_kib: 64, t: 1, p: 1 };
    let room = Room::new("max-team", passphrase).unwrap();
    let pass = passphrase.then_some("correct horse battery");
    let keys = room.root_with(cheap).unwrap().keys_with(pass, cheap).unwrap();
    (RoomState::new(room), keys)
}

impl Bench {
    /// In a room that it opened.
    fn room(passphrase: bool) -> Self {
        let (room, keys) = room_keys(passphrase);
        Self::with(keys, true, Some(room))
    }

    fn group() -> Self {
        let link = Link::generate(Mode::Group, now_ms(), 60, false, &mut rng());
        Self::with(link.keys(None).unwrap(), true, None)
    }

    fn with(keys: LinkKeys, creator: bool, room: Option<RoomState>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let (tx, events) = mpsc::unbounded_channel();
        let cfg = Config {
            name: "Alice".into(),
            base: "https://hush.maxgfr.fr/".into(),
            signal: SignalConfig::default(),
            ice_servers: vec![],
            relay_only: false,
            out_dir: dir.path().join("out"),
            data_dir: None,
            local: false,
            ttl: 0,
            discard_files: false,
            blossom: vec![],
        };
        std::fs::create_dir(&cfg.out_dir).unwrap();
        let mut e = Engine::new(cfg, tx, None);
        let relay = e.rdv.tap();
        let chat = e.open_link_chat(keys.clone(), creator, None, None, room);
        Self {
            e,
            chat,
            keys,
            events,
            relay,
            relayed: Vec::new(),
            dir,
        }
    }

    fn chat(&mut self) -> &mut Chat {
        self.e.chats.get_mut(&self.chat).unwrap()
    }

    fn link(&mut self) -> &mut LinkConv {
        self.chat().link.as_mut().unwrap()
    }

    fn peer(&mut self, them: &Them) -> &mut Peer {
        self.chat().peers.get_mut(&them.tag).unwrap()
    }

    fn hello(&self, tag: PeerTag, name: &str) -> Vec<u8> {
        proto::room_hello(name, &tag, now_ms())
    }

    /// Someone whose HS2 left: returns their HS3 and their end of the session.
    fn answering(&mut self, n: u8) -> (Them, Vec<u8>) {
        let tag = [n; 16];
        let (joiner, hs1) = LinkJoiner::start(&self.keys, &self.hello(tag, &format!("p{n}")), &mut rng());
        let (pending, _) = LinkCreatorPending::read_hs1(&self.keys, &hs1).unwrap();
        let (creator, hs2) = pending.write_hs2(&proto::hello("Alice", None), &mut rng()).unwrap();
        let (hs3, est) = joiner.read_hs2(&hs2).unwrap().0.write_hs3(&proto::hello("", None));
        let (rtc, them) = self.fake_rtc();
        let link = rtc.id;
        let awaiting = Awaiting {
            creator,
            name: format!("p{n}"),
            rtc: Some(rtc),
            since: Instant::now(),
            hs1,
            hs2,
        };
        let l = self.link();
        l.answered.insert(tag);
        l.awaiting.insert(tag, awaiting);
        let session = Session::new(&est, now_ms());
        (
            Them {
                tag,
                session,
                rtc: them,
                link,
            },
            hs3,
        )
    }

    fn fake_rtc(&mut self) -> (RtcTx, mpsc::UnboundedReceiver<RtcCmd>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let id = self.e.next_rtc;
        self.e.next_rtc += 1;
        (RtcTx { tx, id }, rx)
    }

    /// Someone in the conversation, with no path yet.
    fn enters(&mut self, n: u8) -> Them {
        let (them, hs3) = self.answering(n);
        self.e.on_hs3(self.chat, them.tag, &hs3);
        assert!(self.chat().peers.contains_key(&them.tag), "p{n} did not get in");
        them
    }

    /// With a direct path, over which offers can go.
    fn direct(&mut self, n: u8) -> Them {
        let mut them = self.enters(n);
        self.rtc(&them, RtcEvent::Open);
        self.peer(&them).path_since = ago(1);
        self.heard(&mut them);
        them
    }

    fn relayed(&mut self, n: u8) -> Them {
        let mut them = self.enters(n);
        self.peer(&them).since = ago(20);
        self.e.on_tick();
        assert_eq!(self.peer(&them).path, PathKind::Relayed);
        self.heard(&mut them);
        them
    }

    fn rtc(&mut self, them: &Them, ev: RtcEvent) {
        self.e.on_rtc((self.chat, them.tag), them.link, ev);
    }

    /// What they were sent since, over the direct link and then the relay. Chunks are given as
    /// `{"chunk": id, "index": n}`, a goodbye as `{"t": "bye"}`.
    fn heard(&mut self, them: &mut Them) -> Vec<Value> {
        let mut frames = Vec::new();
        while let Ok(cmd) = them.rtc.try_recv() {
            if let RtcCmd::Send(_, f) | RtcCmd::SendTracked(_, f) = cmd {
                frames.push(f);
            }
        }
        while let Ok(cmd) = self.relay.try_recv() {
            if let OutCmd::Send { topic, wire } = cmd {
                self.relayed.push((topic, crate::util::from_b64u(&wire).unwrap()));
            }
        }
        let keys = them.session.signal_keys();
        let theirs = keys.topic(hush_core::utc_day(now_ms()));
        for (topic, sealed) in &self.relayed {
            if *topic == theirs {
                frames.push(envelope::open(&keys.env_key(), topic, sealed).unwrap().body);
            }
        }
        self.relayed.retain(|(topic, _)| *topic != theirs);
        let mut heard = Vec::new();
        for f in frames {
            let Ok(opened) = them.session.open(&f, now_ms(), &mut rng()) else {
                continue; // said twice
            };
            for (l, m) in opened.messages {
                heard.push(if l == lane::FILE {
                    let (id, index, _) = proto::parse_chunk(&m).unwrap();
                    json!({"chunk": id, "index": index})
                } else {
                    serde_json::from_slice(&m).unwrap()
                });
            }
            if opened.closed {
                heard.push(json!({"t": "bye"}));
            }
        }
        heard
    }

    fn says(&mut self, them: &mut Them, l: u8, body: &[u8]) {
        let frame = them.session.seal(l, body).unwrap();
        self.e.on_frame(self.chat, &them.tag, &frame, None);
    }

    fn tells(&mut self, them: &mut Them, v: Value) {
        self.says(them, lane::CHAT, v.to_string().as_bytes());
    }

    fn events(&mut self) -> Vec<Event> {
        std::iter::from_fn(|| self.events.try_recv().ok()).collect()
    }

    fn away(&mut self) -> Vec<(String, bool)> {
        let away = |e| match e {
            Event::PeerAway { peer, away, .. } => Some((peer, away)),
            _ => None,
        };
        self.events().into_iter().filter_map(away).collect()
    }

    /// A file of ours on offer: its id.
    fn offers(&mut self, name: &str, size: usize) -> String {
        let path = self.dir.path().join(name);
        std::fs::write(&path, vec![7; size]).unwrap();
        self.e.offer_file(self.chat, path, None).unwrap();
        self.offered()
    }

    fn offered(&mut self) -> String {
        let mine = |e| match e {
            Event::FileOffered { id, .. } => Some(id),
            _ => None,
        };
        self.events().into_iter().filter_map(mine).next_back().unwrap()
    }

    /// Reads files as `Cmd::ShareFiles` does, given to the engine `secs` ago.
    fn shares(&mut self, names: &[&str], secs: u64, ttl: u64) {
        self.chat().hashing += 1;
        let files = names
            .iter()
            .map(|name| {
                let path = self.dir.path().join(name);
                std::fs::write(&path, name).unwrap();
                HashedFile::read(path, Some(name.to_string()))
            })
            .collect();
        self.e.share_files(self.chat, now_ms() - secs * 1000, ttl, files);
    }

    /// A file they offer, asked for: its id.
    fn asks_for(&mut self, them: &mut Them, id: &str, size: usize) {
        self.tells(them, offer(id, size));
        self.e.request_file(self.chat, id);
    }

    fn failures(&mut self) -> Vec<(String, String)> {
        let failed = |e| match e {
            Event::FileFailed { id, reason, .. } => Some((id, reason)),
            _ => None,
        };
        self.events().into_iter().filter_map(failed).collect()
    }
}

fn offer(id: &str, size: usize) -> Value {
    let sha = hex::encode(hush_core::kdf::sha256(&[&vec![7; size]]));
    json!({"t": "file", "id": id, "ts": 1, "name": format!("{id}.bin"), "size": size, "mime": "x/y", "sha256": sha})
}

fn cancel(id: &str) -> Value {
    json!({"t": "file-cancel", "id": id})
}

fn more(more: bool) -> Value {
    json!({"t": "shared", "more": more})
}

/// 16 characters, as every client makes them.
const ID: &str = "abcdefgh12345678";

// ── silent members ──────────────────────────────────────────────────────────

#[tokio::test]
async fn a_relayed_member_of_a_room_hears_from_us_every_minute() {
    for (mut b, room) in [(Bench::room(false), true), (Bench::group(), false)] {
        let mut bob = b.relayed(1);
        let mut carol = b.direct(2);
        b.e.on_tick();
        assert!(b.heard(&mut bob).is_empty());
        for them in [&bob, &carol] {
            b.peer(them).last_sent = ago(60);
        }
        b.e.on_tick();
        b.e.on_tick();
        let said: &[Value] = if room {
            &[json!({"t": "name", "name": "Alice"})]
        } else {
            &[]
        };
        assert_eq!(b.heard(&mut bob), said);
        assert!(b.heard(&mut carol).is_empty(), "its connection tells");
        // Whatever we say counts.
        b.peer(&bob).last_sent = ago(60);
        b.e.send_text(b.chat, "hi");
        b.e.on_tick();
        assert_eq!(b.heard(&mut bob).len(), 1);
    }
}

#[tokio::test]
async fn a_member_that_nothing_comes_from_is_away_until_it_is_heard() {
    let mut b = Bench::room(false);
    let mut bob = b.relayed(1);
    let carol = b.direct(2);
    b.events();
    for them in [&bob, &carol] {
        b.peer(them).heard = ago(179);
    }
    b.e.on_tick();
    assert!(b.away().is_empty());
    for them in [&bob, &carol] {
        b.peer(them).heard = ago(180);
    }
    b.e.on_tick();
    b.e.on_tick();
    let tag = tag_hex(&bob.tag);
    assert_eq!(b.away(), [(tag.clone(), true)]);
    // Still a member, and there again with its first frame.
    b.tells(&mut bob, json!({"t": "msg", "id": ID, "ts": 1, "text": "back"}));
    let events = b.events();
    let at = |pick: fn(&Event) -> bool| events.iter().position(pick).unwrap();
    assert!(at(|e| matches!(e, Event::PeerAway { away: false, .. })) < at(|e| matches!(e, Event::Message { .. })));
    // Without its connection, Carol gets the whole time from that moment.
    b.rtc(&carol, RtcEvent::Closed);
    b.e.on_tick();
    assert!(b.away().is_empty());
}

// ── capacity ────────────────────────────────────────────────────────────────

fn names(b: &mut Bench) -> usize {
    b.chat().peers.len()
}

#[tokio::test]
async fn handshakes_under_way_take_places() {
    for mut b in [Bench::room(true), Bench::group()] {
        for n in 1..=12 {
            b.enters(n);
        }
        b.answering(13);
        b.answering(14);
        assert!(!b.chat().full());
        // Being answered and answering, it is still one person.
        let (rtc, _them) = b.fake_rtc();
        let member = b.keys.clone();
        let joining = |tag: u8, b: &mut Bench| {
            let (j, hs1) = LinkJoiner::start(&member, b"", &mut rng());
            let (pending, _) = LinkCreatorPending::read_hs1(&member, &hs1).unwrap();
            let (_, hs2) = pending.write_hs2(b"", &mut rng()).unwrap();
            let entry = Joining {
                ready: j.read_hs2(&hs2).unwrap().0,
                name: String::new(),
                rtc: rtc.clone(),
                since: Instant::now(),
                hs2: [tag; 32],
                gave_up: None,
            };
            b.link().joining.insert([tag; 16], entry);
        };
        joining(14, &mut b);
        assert_eq!((b.chat().places(None), b.chat().full()), (14, false));
        joining(15, &mut b);
        assert_eq!((b.chat().places(None), b.chat().full()), (15, true));
        assert_eq!(b.chat().places(Some(&[14; 16])), 14);
        // One more asks to enter, with all it takes.
        let hello = b.hello([16; 16], "p16");
        let (_, hs1) = LinkJoiner::start(&b.keys, &hello, &mut rng());
        let chat = b.chat;
        b.e.on_hs1(chat, [16; 16], &hs1, None);
        assert!(!b.link().creating.contains_key(&[16; 16]));
        b.link().joining.remove(&[15; 16]);
        b.e.on_hs1(chat, [16; 16], &hs1, None);
        assert!(b.link().creating.contains_key(&[16; 16]));
    }
}

#[tokio::test]
async fn two_admitted_for_one_place_do_not_both_get_in() {
    for mut b in [Bench::room(false), Bench::group()] {
        for n in 1..=14 {
            b.enters(n);
        }
        let (mut late, hs3) = b.answering(16);
        b.enters(15);
        b.events();
        b.e.on_hs3(b.chat, late.tag, &hs3);
        assert_eq!(names(&mut b), 15);
        assert!(
            !b.events()
                .iter()
                .any(|e| matches!(e, Event::PeerJoined { .. } | Event::Notice { .. }))
        );
        assert_eq!(b.heard(&mut late), [json!({"t": "bye"})]);
        assert!(!b.link().answered.contains(&late.tag), "it can ask again");
    }
}

#[tokio::test]
async fn in_a_full_room_someone_away_makes_room_for_who_was_let_in() {
    let mut b = Bench::room(false);
    let mut all: Vec<Them> = (1..=15).map(|n| b.enters(n)).collect();
    b.events();
    assert!(b.chat().full());
    for (n, secs) in [(3, 200), (7, 400)] {
        b.peer(&all[n]).heard = ago(secs);
    }
    b.e.on_tick();
    assert!(!b.chat().full(), "two away");
    assert_eq!(names(&mut b), 15, "nobody goes for that alone");
    let (late, hs3) = b.answering(16);
    b.events();
    b.e.on_hs3(b.chat, late.tag, &hs3);
    assert_eq!(names(&mut b), 15);
    assert!(b.chat().peers.contains_key(&late.tag));
    assert!(!b.chat().peers.contains_key(&all[7].tag), "the one silent for longest");
    let left: Vec<String> = b
        .events()
        .into_iter()
        .filter_map(|e| match e {
            Event::PeerLeft { name, .. } => Some(name),
            _ => None,
        })
        .collect();
    assert_eq!(left, ["p8"]);
    assert_eq!(b.heard(&mut all[7]).last(), Some(&json!({"t": "bye"})));
}

// ── goodbyes ────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_goodbye_does_not_wait_for_a_path() {
    let mut b = Bench::room(false);
    let mut bob = b.enters(1);
    let signal = b.peer(&bob).signal;
    b.e.end_chat(b.chat, EndReason::Ended);
    assert_eq!(b.heard(&mut bob), [json!({"t": "bye"})]);
    // Once more a moment later, for a peer that was not listening yet.
    let sent = |b: &mut Bench| std::iter::from_fn(|| b.relay.try_recv().ok()).collect::<Vec<_>>();
    b.e.on_tick();
    assert!(!sent(&mut b).iter().any(|c| matches!(c, OutCmd::Send { .. })));
    b.e.farewells[0].at = ago(0);
    b.e.on_tick();
    let last = sent(&mut b);
    assert!(
        matches!(&last[..], [OutCmd::Send { .. }, OutCmd::Leave(_), OutCmd::Leave(_)]),
        "{last:?}"
    );
    assert!(b.e.farewells.is_empty() && !b.e.session_channels.contains_key(&signal));
}

// ── entering ────────────────────────────────────────────────────────────────

fn hs1s(b: &mut Bench) -> usize {
    let sent = std::iter::from_fn(|| b.relay.try_recv().ok());
    sent.filter(|c| matches!(c, OutCmd::Send { .. })).count()
}

#[tokio::test]
async fn a_guest_with_a_passphrase_asks_afresh_every_five_minutes() {
    for passphrase in [true, false] {
        let (room, keys) = room_keys(passphrase);
        let mut b = Bench::with(keys, false, Some(room));
        b.e.start_joining(b.chat);
        let first = b.link().hs1.clone().unwrap();
        b.link().room.as_mut().unwrap().asked_at = ago(299);
        b.e.on_tick();
        assert_eq!(b.link().hs1.as_ref(), Some(&first));
        b.link().room.as_mut().unwrap().asked_at = ago(300);
        hs1s(&mut b);
        b.e.on_tick();
        let second = b.link().hs1.clone().unwrap();
        // By approval, a member already looks at it: a new one would be asked about again.
        assert_eq!(second != first, passphrase);
        assert_eq!(hs1s(&mut b), usize::from(passphrase));
        // The answers to the new one are taken.
        if passphrase {
            let (pending, hello) = LinkCreatorPending::read_hs1(&b.keys, &second).unwrap();
            let hello = proto::parse_hello(&hello).unwrap();
            assert_eq!(hello.tag, Some(b.e.rdv.tag));
            assert!(hello.at.unwrap().abs_diff(now_ms()) < 5_000);
            let (_, hs2) = pending.write_hs2(b"{}", &mut rng()).unwrap();
            assert!(b.link().joiner.as_ref().unwrap().read_hs2(&hs2).is_ok());
        }
        // Someone who is in asks no more than it does already.
        b.enters(1);
        b.link().room.as_mut().unwrap().asked_at = ago(300);
        let last = b.link().hs1.clone();
        b.e.on_tick();
        assert_eq!(b.link().hs1, last);
    }
}

#[tokio::test]
async fn knocks_are_spaced_from_when_they_leave() {
    let (room, keys) = room_keys(false);
    let mut b = Bench::with(keys, false, Some(room));
    let long_ago = ago(5);
    b.link().last_hs1 = long_ago;
    b.e.start_joining(b.chat);
    assert_eq!(hs1s(&mut b), 0, "no proof of work yet");
    let chat = b.chat;
    let today = hush_core::utc_day(now_ms());
    b.e.stamp_ready(chat, today - 1, 1);
    assert_eq!(hs1s(&mut b), 1);
    assert!(b.link().last_hs1 > long_ago);
    b.e.on_tick();
    assert_eq!(hs1s(&mut b), 0);
    // The proof for a new day replaces the other, and waits for its turn.
    b.e.stamp_ready(chat, today, 2);
    assert_eq!(hs1s(&mut b), 0);
    b.link().last_hs1 = ago(6);
    b.e.on_tick();
    assert_eq!(hs1s(&mut b), 1);
}

#[tokio::test]
async fn an_offer_made_for_a_handshake_that_is_over_changes_nothing() {
    let mut b = Bench::room(true);
    let tag = [1; 16];
    let hello = b.hello(tag, "Bob");
    let (_, hs1) = LinkJoiner::start(&b.keys, &hello, &mut rng());
    let chat = b.chat;
    b.e.on_hs1(chat, tag, &hs1, None);
    let first = b.link().creating[&tag].rtc.clone();
    assert_eq!(b.e.drop_answer(chat, &tag), Some(hs1.clone()));
    b.e.link_offer_ready((chat, tag), &first, Ok("late".into()));
    assert!(b.link().awaiting.is_empty(), "nothing is under way");
    // Under way again: the first connection's offer is not for this one.
    b.e.on_hs1(chat, tag, &hs1, None);
    let second = b.link().creating[&tag].rtc.clone();
    b.e.link_offer_ready((chat, tag), &first, Ok("late".into()));
    assert!(b.link().awaiting.is_empty() && b.link().creating.contains_key(&tag));
    b.e.link_offer_ready((chat, tag), &second, Ok("sdp".into()));
    assert!(b.link().awaiting.contains_key(&tag));
}

#[tokio::test]
async fn the_end_of_a_replaced_connection_is_not_that_of_the_new_one() {
    let mut b = Bench::room(false);
    let old = b.direct(1);
    b.e.drop_peer(b.chat, &old.tag, true);
    let new = b.direct(1);
    b.rtc(&old, RtcEvent::Closed);
    assert_eq!(b.peer(&new).path, PathKind::Direct);
    b.rtc(&new, RtcEvent::Closed);
    assert_ne!(b.peer(&new).path, PathKind::Direct);
}

#[tokio::test]
async fn only_our_own_lock_is_told_to_newcomers() {
    let locked = |v: &[Value]| v.contains(&json!({"t": "lock", "locked": true}));
    for (mut b, by_approval) in [
        (Bench::room(false), true),
        (Bench::room(true), false),
        (Bench::group(), false),
    ] {
        let mut bob = b.direct(1);
        // Their handshakes began before the lock.
        let (mut carol, carols) = b.answering(2);
        let (mut dave, daves) = b.answering(3);
        b.says(&mut bob, lane::CTRL, br#"{"t":"lock","locked":true}"#);
        assert!(b.chat().locked);
        let chat = b.chat;
        b.e.on_hs3(chat, carol.tag, &carols);
        b.rtc(&carol, RtcEvent::Open);
        assert_eq!(locked(&b.heard(&mut carol)), !by_approval);
        // Unlocked, then locked by our own user.
        for l in [false, true] {
            b.e.set_locked(chat, l);
        }
        b.e.on_hs3(chat, dave.tag, &daves);
        b.rtc(&dave, RtcEvent::Open);
        assert!(locked(&b.heard(&mut dave)));
        // Whoever unlocks it undoes that.
        b.says(&mut bob, lane::CTRL, br#"{"t":"lock","locked":false}"#);
        b.says(&mut bob, lane::CTRL, br#"{"t":"lock","locked":true}"#);
        assert!(b.chat().locked && !b.chat().lock_ours);
    }
}

// ── files we send ───────────────────────────────────────────────────────────

#[tokio::test]
async fn a_file_that_runs_out_or_is_withdrawn_while_it_is_sent_is_cancelled() {
    let mut b = Bench::group();
    let mut bob = b.direct(1);
    // More than what is sent ahead.
    let big = 8 << 20;
    for expires in [true, false] {
        let id = b.offers("big.bin", big);
        b.tells(&mut bob, json!({"t": "file-get", "id": id}));
        assert!(b.heard(&mut bob).iter().any(|m| m["chunk"] == id));
        if expires {
            b.chat().outgoing.get_mut(&id).unwrap().expires_at = Some(now_ms());
            b.e.on_tick();
        } else {
            b.e.delete_message(b.chat, &id);
        }
        assert_eq!(b.heard(&mut bob).last(), Some(&cancel(&id)));
        assert!(b.peer(&bob).uploads.is_empty());
        // Nor can it be had later.
        b.tells(&mut bob, json!({"t": "file-get", "id": id}));
        assert_eq!(b.heard(&mut bob), [cancel(&id)]);
        b.peer(&bob).in_flight = 0;
    }
}

#[tokio::test]
async fn whoever_asks_for_a_file_gets_it_or_a_refusal() {
    let mut b = Bench::room(false);
    let mut bob = b.direct(1);
    for ask in ["file-get", "file-drop-req"] {
        b.tells(&mut bob, json!({"t": ask, "id": ID}));
        assert_eq!(b.heard(&mut bob), [cancel(ID)], "{ask} of a file we do not have");
    }
    let mut ids = Vec::new();
    for n in 0..=MAX_UPLOADS {
        ids.push(b.offers(&format!("{n}.bin"), 4 << 20));
    }
    b.heard(&mut bob);
    for id in &ids {
        b.tells(&mut bob, json!({"t": "file-get", "id": id}));
    }
    let heard = b.heard(&mut bob);
    let refused: Vec<&Value> = heard.iter().filter(|m| m["t"] == "file-cancel").collect();
    assert_eq!(refused, [&cancel(&ids[MAX_UPLOADS])], "one too many");
    // One it gave up is not sent any more, and leaves its place.
    b.tells(&mut bob, cancel(&ids[0]));
    b.tells(&mut bob, json!({"t": "file-get", "id": ids[MAX_UPLOADS]}));
    let under_way: HashSet<String> = b.peer(&bob).uploads.iter().map(|u| u.id.clone()).collect();
    let wanted: HashSet<String> = ids[1..].iter().cloned().collect();
    assert_eq!(under_way, wanted);
    // The others take turns.
    b.heard(&mut bob);
    for _ in 0..MAX_UPLOADS {
        b.rtc(&bob, RtcEvent::Sent);
    }
    let chunks: HashSet<String> = b
        .heard(&mut bob)
        .iter()
        .map(|m| m["chunk"].as_str().unwrap().into())
        .collect();
    assert_eq!(chunks, under_way);

    // Its path may open a moment before ours: that request waits. Without any, it is refused.
    let mut carol = b.enters(2);
    b.tells(&mut carol, json!({"t": "file-get", "id": ids[1]}));
    b.rtc(&carol, RtcEvent::Open);
    assert!(b.heard(&mut carol).iter().any(|m| m["chunk"] == ids[1]));
    b.rtc(&carol, RtcEvent::Closed);
    b.peer(&carol).since = ago(20);
    b.e.on_tick();
    b.heard(&mut carol);
    b.tells(&mut carol, json!({"t": "file-get", "id": ids[1]}));
    assert_eq!(b.heard(&mut carol), [cancel(&ids[1])]);
}

#[tokio::test]
async fn a_file_withdrawn_while_it_is_sealed_is_not_handed_over() {
    let mut b = Bench::group();
    // Nothing listens there: the test says itself when the copy is ready.
    b.e.cfg.blossom = vec!["127.0.0.1:9".into()];
    let mut bob = b.relayed(1);
    let mut carol = b.relayed(2);
    let id = b.offers("a.bin", 100);
    for them in [&mut bob, &mut carol] {
        b.tells(them, json!({"t": "file-drop-req", "id": id}));
        b.heard(them);
    }
    // Carol no longer wants it.
    b.tells(&mut carol, cancel(&id));
    assert_eq!(b.chat().dropping[&id], [bob.tag]);
    b.e.withdraw(b.chat, &id);
    assert_eq!(b.heard(&mut bob), [cancel(&id)]);
    assert!(b.heard(&mut carol).is_empty());
    let copy = DropCopy {
        locator: Locator::new([1; 32], vec!["127.0.0.1:9".into()]).unwrap(),
        key: [2; 32],
        segments: vec![],
        delete_key: [3; 32],
    };
    b.e.dropped(b.chat, &id, Ok(copy));
    assert!(b.heard(&mut bob).is_empty() && b.chat().dropped.is_empty());
}

#[tokio::test]
async fn a_timer_runs_from_when_the_files_were_given() {
    let mut b = Bench::room(false);
    b.shares(&["a.txt"], 30, 60);
    let at = b.chat().shared[0].expires_at.unwrap();
    assert!(at.abs_diff(now_ms() + 30_000) < 5_000, "half of it is left");
    // Reading them took longer than they had.
    b.events();
    b.shares(&["b.txt", "c.txt"], 61, 60);
    assert_eq!(b.chat().shared.len(), 1);
    let told = Event::Shared {
        chat: b.chat,
        files: 0,
        failed: 2,
    };
    assert_eq!(b.events().last(), Some(&told));
    assert_eq!(b.chat().unread, 0, "they could be read");
}

#[tokio::test]
async fn members_of_a_room_are_told_when_they_were_offered_everything() {
    let mut b = Bench::room(false);
    let mut bob = b.direct(1);
    b.e.on_tick();
    assert!(b.heard(&mut bob).is_empty(), "nothing is shared");
    // Two folders, the second one read later.
    b.chat().hashing += 1;
    b.e.on_tick();
    b.e.on_tick();
    assert_eq!(b.heard(&mut bob), [more(true)]);
    b.shares(&["a.txt", "b.txt"], 0, 0);
    b.e.on_tick();
    let names = |v: Vec<Value>| -> Vec<Value> {
        v.into_iter()
            .map(|mut m| if m["t"] == "file" { m["name"].take() } else { m })
            .collect()
    };
    assert_eq!(names(b.heard(&mut bob)), [json!("a.txt"), json!("b.txt")]);
    b.shares(&["c.txt"], 0, 0);
    b.chat().hashing = 0;
    b.e.on_tick();
    b.e.on_tick();
    assert_eq!(names(b.heard(&mut bob)), [json!("c.txt"), more(false)]);
    // Someone new gets it all at once, and a later file goes the same way to both.
    let mut carol = b.direct(2);
    b.e.on_tick();
    let all = [more(true), json!("a.txt"), json!("b.txt"), json!("c.txt"), more(false)];
    assert_eq!(names(b.heard(&mut carol)), all);
    b.shares(&["d.txt"], 0, 0);
    b.e.on_tick();
    for them in [&mut bob, &mut carol] {
        assert_eq!(names(b.heard(them)), [more(true), json!("d.txt"), more(false)]);
    }
    // A batch of which nothing could be read ends all the same.
    b.chat().hashing += 1;
    b.e.on_tick();
    b.e.share_files(b.chat, now_ms(), 0, vec![Err(anyhow!("gone"))]);
    b.e.on_tick();
    let last = |missing: usize| json!({"t": "shared", "more": false, "missing": missing});
    assert_eq!(b.heard(&mut bob), [more(true), last(1)]);
    // The number is that of all batches so far, for Bob as for whoever comes now.
    b.chat().hashing += 1;
    b.e.on_tick();
    b.e.share_files(b.chat, now_ms(), 0, vec![Err(anyhow!("gone")), Err(anyhow!("gone"))]);
    b.e.on_tick();
    assert_eq!(b.heard(&mut bob), [more(true), last(3)]);
    let mut dave = b.direct(3);
    b.e.on_tick();
    assert_eq!(b.heard(&mut dave).last(), Some(&last(3)));
}

#[tokio::test]
async fn that_is_for_rooms_and_they_alone_hear_it() {
    for (mut b, room) in [(Bench::group(), false), (Bench::room(true), true)] {
        let mut bob = b.direct(1);
        b.shares(&["a.txt"], 0, 0);
        b.e.on_tick();
        assert_eq!(b.heard(&mut bob).len(), if room { 3 } else { 1 });
        b.events();
        for missing in [0, 2] {
            b.tells(&mut bob, proto::shared(false, missing));
            let told = Event::Sharing {
                chat: b.chat,
                peer: tag_hex(&bob.tag),
                more: false,
                missing,
            };
            assert_eq!(b.events().contains(&told), room);
        }
    }
}

#[test]
fn a_shared_file_is_offered_once_to_each_peer() {
    let file = |seq: usize, expires_at| SharedFile {
        id: seq.to_string(),
        seq,
        offer: json!({ "id": seq }),
        expires_at,
    };
    // The second of three was retracted.
    let mut shared = vec![file(0, None), file(2, Some(61_500))];
    let (mut bob, mut carol) = (0, 0);
    let both = [json!({ "id": 0 }), json!({ "id": 2, "ttl": 60 })];
    assert_eq!(due_offers(&shared, &mut bob, 3, 2_000), both);
    assert!(due_offers(&shared, &mut bob, 3, 2_500).is_empty());
    // A later one goes alone to those who have the others, and with them to a newcomer.
    shared.push(file(3, None));
    assert_eq!(due_offers(&shared, &mut bob, 4, 3_000), [json!({ "id": 3 })]);
    assert_eq!(due_offers(&shared, &mut carol, 4, 3_000).len(), 3);
    assert!(due_offers(&shared, &mut carol, 4, 3_500).is_empty());
}

// ── files we take ───────────────────────────────────────────────────────────

fn saved(b: &Bench) -> Vec<String> {
    let dir = std::fs::read_dir(b.dir.path().join("out")).unwrap();
    dir.map(|f| f.unwrap().file_name().into_string().unwrap()).collect()
}

#[tokio::test]
async fn a_download_that_stops_is_given_up_and_can_be_asked_for_again() {
    let mut b = Bench::room(false);
    let mut bob = b.direct(1);
    let size = 2 * proto::CHUNK_SIZE;
    let (first, second) = (vec![7; proto::CHUNK_SIZE], vec![7; proto::CHUNK_SIZE]);
    b.asks_for(&mut bob, ID, size);
    assert_eq!(b.heard(&mut bob), [json!({"t": "file-get", "id": ID})]);
    // Asked for twice, it is asked for once.
    b.e.request_file(b.chat, ID);
    assert!(b.heard(&mut bob).is_empty());
    b.says(&mut bob, lane::FILE, &proto::chunk(ID, 0, &first));
    assert_eq!(saved(&b).len(), 1);
    b.peer(&bob).piece = ago(59);
    b.e.on_tick();
    assert!(b.failures().is_empty());
    b.peer(&bob).piece = ago(60);
    b.e.on_tick();
    assert_eq!(b.failures().len(), 1);
    assert_eq!(b.heard(&mut bob), [cancel(ID)]);
    assert!(saved(&b).is_empty());

    b.e.request_file(b.chat, ID);
    assert_eq!(b.heard(&mut bob), [json!({"t": "file-get", "id": ID})]);
    // The end of what was sent for the first request, then the whole file.
    b.says(&mut bob, lane::FILE, &proto::chunk(ID, 1, &second));
    b.says(&mut bob, lane::FILE, &proto::chunk(ID, 0, &first));
    b.says(&mut bob, lane::FILE, &proto::chunk(ID, 0, &first));
    b.says(&mut bob, lane::FILE, &proto::chunk(ID, 1, &second));
    assert!(b.failures().is_empty());
    assert_eq!(b.heard(&mut bob), [json!({"t": "file-end", "id": ID})]);
    assert_eq!(saved(&b), [format!("{ID}.bin")]);
    // Saved, it is not on offer any more.
    b.e.request_file(b.chat, ID);
    assert!(b.heard(&mut bob).is_empty());
}

#[tokio::test]
async fn a_refused_or_cancelled_file_can_be_asked_for_again() {
    let mut b = Bench::room(false);
    let mut bob = b.direct(1);
    let get = json!({"t": "file-get", "id": ID});
    b.asks_for(&mut bob, ID, 100);
    b.tells(&mut bob, cancel(ID));
    assert_eq!(b.failures(), [(ID.to_string(), "cancelled".to_string())]);
    b.e.request_file(b.chat, ID);
    b.e.cancel_file(b.chat, ID);
    b.e.request_file(b.chat, ID);
    assert_eq!(b.heard(&mut bob), [get.clone(), get.clone(), cancel(ID), get]);
    // Withdrawn, it is over.
    b.tells(&mut bob, json!({"t": "del", "id": ID}));
    assert_eq!(b.failures().len(), 1);
    b.e.request_file(b.chat, ID);
    assert!(b.heard(&mut bob).is_empty());
}

#[tokio::test]
async fn losing_the_path_ends_what_it_carried_whenever_it_came() {
    let mut b = Bench::room(false);
    let mut bob = b.enters(1);
    // The connection opens after we fell back to the relays.
    b.peer(&bob).since = ago(20);
    b.e.on_tick();
    b.rtc(&bob, RtcEvent::Open);
    b.asks_for(&mut bob, ID, 2 * proto::CHUNK_SIZE);
    b.says(&mut bob, lane::FILE, &proto::chunk(ID, 0, &[7; proto::CHUNK_SIZE]));
    let ours = b.offers("big.bin", 8 << 20);
    b.tells(&mut bob, json!({"t": "file-get", "id": ours}));
    assert_eq!(b.peer(&bob).in_flight, IN_FLIGHT);
    b.heard(&mut bob);
    b.rtc(&bob, RtcEvent::Closed);
    assert_eq!(b.peer(&bob).path, PathKind::Relayed);
    assert_eq!(b.failures().len(), 1);
    assert!(saved(&b).is_empty());
    assert!(b.peer(&bob).uploads.is_empty());
    assert_eq!(b.peer(&bob).in_flight, 0);
    let mut told = b.heard(&mut bob);
    told.sort_by_key(ToString::to_string);
    let mut both = [cancel(ID), cancel(&ours)];
    both.sort_by_key(ToString::to_string);
    assert_eq!(told, both);
}

fn file_drop(id: &str) -> Value {
    let b64 = |b: [u8; 32]| hush_core::b64::encode(&b);
    json!({"t": "file-drop", "id": id, "hdr": b64([1; 32]), "srv": ["127.0.0.1:9"], "k": b64([2; 32])})
}

#[tokio::test]
async fn a_sealed_copy_that_never_comes_is_given_up() {
    let mut b = Bench::room(false);
    b.e.cfg.blossom = vec!["127.0.0.1:9".into()];
    let mut bob = b.relayed(1);
    b.asks_for(&mut bob, ID, 64 << 20);
    assert_eq!(b.heard(&mut bob), [json!({"t": "file-drop-req", "id": ID})]);
    // The larger the file, the longer its sender may take to seal it, without a word.
    let left = b.peer(&bob).drop_wait[ID].until.unwrap() - Instant::now();
    assert!((570..=572).contains(&left.as_secs()), "{left:?}");
    b.peer(&bob).drop_wait.get_mut(ID).unwrap().until = Some(ago(0));
    b.e.on_tick();
    assert_eq!(b.failures().len(), 1);
    assert_eq!(b.heard(&mut bob), [cancel(ID)]);
    // An answer that comes after that is not followed.
    b.tells(&mut bob, file_drop(ID));
    assert!(b.peer(&bob).drop_wait.is_empty());
    b.e.request_file(b.chat, ID);
    assert_eq!(b.heard(&mut bob), [json!({"t": "file-drop-req", "id": ID})]);
    // Once it is being fetched, the servers have their own deadlines.
    b.tells(&mut bob, file_drop(ID));
    assert!(b.peer(&bob).drop_wait[ID].until.is_none());
}

#[tokio::test]
async fn a_copy_fetched_for_nothing_is_not_kept() {
    let mut b = Bench::group();
    b.e.cfg.blossom = vec!["127.0.0.1:9".into()];
    let mut bob = b.relayed(1);
    let file = |b: &Bench| {
        let path = b.dir.path().join("out/copy.bin");
        std::fs::write(&path, "x").unwrap();
        path
    };
    b.asks_for(&mut bob, ID, 100);
    let first = b.peer(&bob).drop_wait[ID].attempt;
    b.tells(&mut bob, file_drop(ID));
    // Given up, then asked for again: the first copy is not the one we wait for.
    b.e.cancel_file(b.chat, ID);
    b.e.request_file(b.chat, ID);
    let path = file(&b);
    b.e.fetched(b.chat, &bob.tag, ID, first, Ok(path.clone()));
    assert!(!path.exists());
    let second = b.peer(&bob).drop_wait[ID].attempt;
    // Withdrawn meanwhile.
    b.tells(&mut bob, json!({"t": "del", "id": ID}));
    assert_eq!(b.failures().len(), 1);
    let path = file(&b);
    b.heard(&mut bob);
    b.e.fetched(b.chat, &bob.tag, ID, second, Ok(path.clone()));
    assert!(!path.exists());
    assert!(!b.events().iter().any(|e| matches!(e, Event::FileSaved { .. })));
    assert!(b.heard(&mut bob).is_empty());
    // Its sender left, but we had all it takes to fetch it: it is ours.
    let other = "zbcdefgh12345678";
    b.asks_for(&mut bob, other, 100);
    let attempt = b.peer(&bob).drop_wait[other].attempt;
    b.tells(&mut bob, file_drop(other));
    b.e.drop_peer(b.chat, &bob.tag, true);
    let path = file(&b);
    b.e.fetched(b.chat, &bob.tag, other, attempt, Ok(path.clone()));
    assert!(path.exists());
}
