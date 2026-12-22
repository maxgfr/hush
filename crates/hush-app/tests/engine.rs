//! Whole conversations between engines: over simulated Bluetooth and Wi-Fi links (no network at
//! all), and over a local relay with WebRTC.

mod common;

use std::sync::Arc;

use common::{Air, Events, config, relay, relay_with_loss, relay_with_tap};
use hush_app::contacts::Cmd as ContactCmd;
use hush_app::signal::LinkId;
use hush_app::{
    App, ChatId, ChatKind, Cmd, EndReason, Event, LocalHost, LocalIn, LocalKind, LocalMedium, LookupState, Notice,
    PathKind,
};
use tokio::sync::mpsc;

struct Person {
    app: App,
    ev: Events,
    _dir: tempfile::TempDir,
}

fn person(name: &str, device: Option<Arc<common::Device>>, vault: bool, relays: Vec<String>) -> Person {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("out");
    std::fs::create_dir_all(&out).unwrap();
    let data = vault.then(|| dir.path().join("data"));
    let mut cfg = config(name, out, data, relays);
    cfg.local = device.is_some();
    // Like the phone apps, the ones with nearby links.
    cfg.discard_files = device.is_some();
    let (tx, rx) = mpsc::unbounded_channel();
    let host = device.clone().map(|d| d as Arc<dyn LocalHost>);
    let app = App::start(cfg, tx, host);
    if let Some(d) = device {
        d.attach(app.clone());
    }
    Person {
        app,
        ev: Events::new(rx),
        _dir: dir,
    }
}

async fn joined(p: &mut Person, chat: ChatId) -> (String, Vec<u8>) {
    p.ev.wait("a peer", |e| match e {
        Event::PeerJoined { chat: c, peer, sas, .. } if *c == chat => Some((peer.clone(), sas.clone())),
        _ => None,
    })
    .await
}

async fn path(p: &mut Person, chat: ChatId) -> PathKind {
    p.ev.wait("a path", |e| match e {
        Event::PeerPath { chat: c, path, .. } if *c == chat && *path != PathKind::Connecting => Some(*path),
        _ => None,
    })
    .await
}

async fn verified(p: &mut Person, chat: ChatId) {
    p.ev.wait("verified by both", |e| match e {
        Event::PeerVerified {
            chat: c,
            by_me: true,
            by_peer: true,
            ..
        } if *c == chat => Some(()),
        _ => None,
    })
    .await;
}

async fn message(p: &mut Person, chat: ChatId, text: &str) -> String {
    p.ev.wait(text, |e| match e {
        Event::Message {
            chat: c,
            peer: Some(_),
            text: t,
            author,
            ..
        } if *c == chat && t == text => Some(author.clone()),
        _ => None,
    })
    .await
}

/// Link, emojis, verification, messages both ways, a file, and the end. Returns where Bob saved
/// the file.
async fn link_conversation(
    alice: &mut Person,
    bob: &mut Person,
    expect_path: impl Fn(PathKind) -> bool,
) -> std::path::PathBuf {
    let (ca, url) = alice
        .app
        .ask(|reply| Cmd::CreateLink {
            group: false,
            ttl_min: 10,
            passphrase: None,
            reply,
        })
        .await
        .unwrap();
    let cb = bob
        .app
        .ask(|reply| Cmd::JoinLink {
            input: url,
            passphrase: None,
            reply,
        })
        .await
        .unwrap();
    let (bob_tag, sas_a) = joined(alice, ca).await;
    let (_, sas_b) = joined(bob, cb).await;
    assert_eq!(sas_a, sas_b, "both see the same emojis");
    assert_eq!(sas_a.len(), 5);
    assert!(expect_path(path(alice, ca).await));
    assert!(expect_path(path(bob, cb).await));

    alice.app.send(Cmd::Verify {
        chat: ca,
        peer: Some(bob_tag),
        ok: true,
    });
    bob.app.send(Cmd::Verify {
        chat: cb,
        peer: None,
        ok: true,
    });
    verified(alice, ca).await;
    verified(bob, cb).await;

    alice.app.send(Cmd::Send {
        chat: ca,
        text: "hello Bob".into(),
    });
    assert_eq!(message(bob, cb, "hello Bob").await, "Alice");
    bob.app.send(Cmd::Send {
        chat: cb,
        text: "hello Alice\nsecond line".into(),
    });
    assert_eq!(message(alice, ca, "hello Alice\nsecond line").await, "Bob");

    // Bob cannot delete what Alice wrote, nor take its id for a message of his own.
    let id = bob
        .ev
        .wait("Alice's message id", |e| match e {
            Event::Message { chat, id, text, .. } if *chat == cb && text == "hello Bob" => Some(id.clone()),
            _ => None,
        })
        .await;
    bob.app.send(Cmd::Delete {
        chat: cb,
        id: id.clone(),
    });
    bob.app.send(Cmd::Send {
        chat: cb,
        text: "after".into(),
    });
    message(alice, ca, "after").await;
    let deleted = alice
        .ev
        .seen
        .iter()
        .any(|e| matches!(e, Event::MessageDeleted { id: d, .. } if *d == id));
    assert!(!deleted, "a peer deleted someone else's message");

    // A file, bigger than a chunk.
    let src = alice._dir.path().join("photo.bin");
    let data: Vec<u8> = (0..300_000u32).map(|i| (i * 31 % 251) as u8).collect();
    std::fs::write(&src, &data).unwrap();
    alice.app.send(Cmd::SendFile { chat: ca, path: src });
    let id = bob
        .ev
        .wait("a file offer", |e| match e {
            Event::FileOffered {
                chat,
                peer: Some(_),
                id,
                name,
                ..
            } if *chat == cb && name == "photo.bin" => Some(id.clone()),
            _ => None,
        })
        .await;
    bob.app.send(Cmd::GetFile { chat: cb, id });
    let saved = bob
        .ev
        .wait("the file saved", |e| match e {
            Event::FileSaved { chat, path, .. } if *chat == cb => Some(path.clone()),
            _ => None,
        })
        .await;
    assert_eq!(std::fs::read(&saved).unwrap(), data);
    alice
        .ev
        .wait("delivery", |e| {
            matches!(e, Event::FileDelivered { chat, .. } if *chat == ca).then_some(())
        })
        .await;

    alice.app.send(Cmd::End { chat: ca });
    let reason = bob
        .ev
        .wait("the end", |e| match e {
            Event::ChatEnded { chat, reason } if *chat == cb => Some(*reason),
            _ => None,
        })
        .await;
    assert_eq!(reason, EndReason::PeerLeft);
    saved
}

#[tokio::test(flavor = "multi_thread")]
async fn link_survives_a_lost_handshake_response_or_final_message() {
    // The relay sees the joiner's first message, the creator's response and
    // the joiner's final reply. Lose each of the latter two in turn.
    for lost in [2, 3] {
        let (r, _tap) = relay_with_loss(lost).await;
        let mut alice = person("Alice", None, false, vec![r.clone()]);
        let mut bob = person("Bob", None, false, vec![r]);
        let saved = link_conversation(&mut alice, &mut bob, |p| p == PathKind::Direct).await;
        assert!(saved.exists());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn over_wifi_without_any_network() {
    let air = Air::new(LocalKind::Stream);
    let mut alice = person("Alice", Some(air.device()), false, vec![]);
    let mut bob = person("Bob", Some(air.device()), false, vec![]);
    let saved = link_conversation(&mut alice, &mut bob, |p| p == PathKind::Local(LocalMedium::Wifi)).await;
    assert!(!saved.exists(), "a phone keeps no file once the conversation ended");
}

#[tokio::test(flavor = "multi_thread")]
async fn over_bluetooth_packets_without_any_network() {
    let air = Air::new(LocalKind::Packets { mtu: 185 });
    let mut alice = person("Alice", Some(air.device()), false, vec![]);
    let mut bob = person("Bob", Some(air.device()), false, vec![]);
    link_conversation(&mut alice, &mut bob, |p| p == PathKind::Local(LocalMedium::Bluetooth)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn over_a_relay_and_webrtc() {
    let r = relay().await;
    let mut alice = person("Alice", None, false, vec![r.clone()]);
    let mut bob = person("Bob", None, false, vec![r]);
    let saved = link_conversation(&mut alice, &mut bob, |p| p == PathKind::Direct).await;
    assert!(saved.exists(), "the CLI leaves files where the user asked");
}

#[tokio::test(flavor = "multi_thread")]
async fn wrong_emojis_end_the_conversation() {
    let air = Air::new(LocalKind::Stream);
    let mut alice = person("Alice", Some(air.device()), false, vec![]);
    let mut bob = person("Bob", Some(air.device()), false, vec![]);
    let (ca, url) = alice
        .app
        .ask(|reply| Cmd::CreateLink {
            group: false,
            ttl_min: 10,
            passphrase: None,
            reply,
        })
        .await
        .unwrap();
    let cb = bob
        .app
        .ask(|reply| Cmd::JoinLink {
            input: url,
            passphrase: None,
            reply,
        })
        .await
        .unwrap();
    joined(&mut alice, ca).await;
    joined(&mut bob, cb).await;
    bob.app.send(Cmd::Verify {
        chat: cb,
        peer: None,
        ok: false,
    });
    let r = alice
        .ev
        .wait("the end", |e| match e {
            Event::ChatEnded { chat, reason } if *chat == ca => Some(*reason),
            _ => None,
        })
        .await;
    assert_eq!(r, EndReason::PeerLeft);
}

async fn create_vault(p: &mut Person) {
    p.app
        .ask(|reply| {
            Cmd::Contacts(ContactCmd::CreateVault {
                passphrase: "a long vault passphrase".into(),
                reply,
            })
        })
        .await
        .unwrap();
}

/// Saving each other in a verified link conversation; returns (alice's chat, bob's chat).
async fn save_each_other(alice: &mut Person, bob: &mut Person) -> (ChatId, ChatId) {
    let (ca, url) = alice
        .app
        .ask(|reply| Cmd::CreateLink {
            group: false,
            ttl_min: 10,
            passphrase: None,
            reply,
        })
        .await
        .unwrap();
    let cb = bob
        .app
        .ask(|reply| Cmd::JoinLink {
            input: url,
            passphrase: None,
            reply,
        })
        .await
        .unwrap();
    let (bob_tag, _) = joined(alice, ca).await;
    let (alice_tag, _) = joined(bob, cb).await;

    // Before the emojis are compared, saving is refused.
    alice.app.send(Cmd::SaveContact {
        chat: ca,
        peer: bob_tag.clone(),
    });
    alice
        .ev
        .wait("verify first", |e| {
            matches!(
                e,
                Event::Notice {
                    notice: Notice::VerifyFirst,
                    ..
                }
            )
            .then_some(())
        })
        .await;

    alice.app.send(Cmd::Verify {
        chat: ca,
        peer: None,
        ok: true,
    });
    bob.app.send(Cmd::Verify {
        chat: cb,
        peer: None,
        ok: true,
    });
    verified(alice, ca).await;
    verified(bob, cb).await;
    alice.app.send(Cmd::SaveContact {
        chat: ca,
        peer: bob_tag,
    });
    let offer = bob
        .ev
        .wait("a card offer", |e| match e {
            Event::CardOffer { chat, name, .. } if *chat == cb => Some(name.clone()),
            _ => None,
        })
        .await;
    assert_eq!(offer, "Alice");
    bob.app.send(Cmd::SaveContact {
        chat: cb,
        peer: alice_tag,
    });
    for p in [&mut *alice, &mut *bob] {
        p.ev.wait("contact saved", |e| {
            matches!(
                e,
                Event::Notice {
                    notice: Notice::ContactSaved { .. },
                    ..
                }
            )
            .then_some(())
        })
        .await;
    }
    (ca, cb)
}

#[tokio::test(flavor = "multi_thread")]
async fn saved_contacts_find_each_other_nearby() {
    let air = Air::new(LocalKind::Packets { mtu: 244 });
    let (da, db) = (air.device(), air.device());
    let mut alice = person("Alice", Some(da.clone()), true, vec![]);
    let mut bob = person("Bob", Some(db), true, vec![]);
    create_vault(&mut alice).await;
    create_vault(&mut bob).await;
    let (ca, cb) = save_each_other(&mut alice, &mut bob).await;
    // Kept history, on Alice's side.
    let key = alice
        .ev
        .wait("contacts", |e| match e {
            Event::Contacts(list) if list.len() == 1 => Some(list[0].key.clone()),
            _ => None,
        })
        .await;
    alice.app.send(Cmd::Contacts(ContactCmd::SetHistory { key, on: true }));

    alice.app.send(Cmd::End { chat: ca });
    bob.ev
        .wait("the end", |e| {
            matches!(e, Event::ChatEnded { chat, .. } if *chat == cb).then_some(())
        })
        .await;
    // Nearby off while the links go and what was seen is forgotten: otherwise they could find each
    // other again in between, and the test would wait for an event it had just thrown away.
    alice.app.send(Cmd::SetLocal(false));
    bob.app.send(Cmd::SetLocal(false));
    da.drop_links();
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    alice.ev.clear();
    bob.ev.clear();
    alice.app.send(Cmd::SetLocal(true));
    bob.app.send(Cmd::SetLocal(true));

    // No link, no network: they find each other as contacts over Bluetooth.
    let chat_a = alice
        .ev
        .wait_for("a contact chat", std::time::Duration::from_secs(120), |e| match e {
            Event::ChatOpened {
                chat,
                kind: ChatKind::Contact { .. },
                ..
            } => Some(*chat),
            _ => None,
        })
        .await;
    let chat_b = bob
        .ev
        .wait("a contact chat", |e| match e {
            Event::ChatOpened {
                chat,
                kind: ChatKind::Contact { .. },
                ..
            } => Some(*chat),
            _ => None,
        })
        .await;
    let (_, sas) = joined(&mut alice, chat_a).await;
    assert!(sas.is_empty(), "contacts were verified when saved");
    joined(&mut bob, chat_b).await;
    assert_eq!(path(&mut alice, chat_a).await, PathKind::Local(LocalMedium::Bluetooth));
    alice.app.send(Cmd::Send {
        chat: chat_a,
        text: "found you".into(),
    });
    assert_eq!(message(&mut bob, chat_b, "found you").await, "Alice");

    // Locked vault: the history is there, sealed, after unlocking.
    alice.app.send(Cmd::Contacts(ContactCmd::LockVault));
    alice
        .app
        .ask(|reply| {
            Cmd::Contacts(ContactCmd::UnlockVault {
                passphrase: "a long vault passphrase".into(),
                reply,
            })
        })
        .await
        .unwrap();
    let backup = alice
        .app
        .ask(|reply| {
            Cmd::Contacts(ContactCmd::ExportBackup {
                passphrase: "backup pass".into(),
                reply,
            })
        })
        .await
        .unwrap();
    let plain = hush_core::backup::import("backup pass", &backup).unwrap();
    let snap: serde_json::Value = serde_json::from_slice(&plain).unwrap();
    assert_eq!(snap["contacts"][0]["name"], "Bob");
    let kept = snap["history"]
        .as_object()
        .unwrap()
        .values()
        .next()
        .unwrap()
        .as_array()
        .unwrap();
    assert!(kept.iter().any(|m| m["text"] == "found you" && m["mine"] == true));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_by_identifier() {
    let r = relay().await;
    let mut alice = person("Alice", None, true, vec![r.clone()]);
    let mut bob = person("Bob", None, true, vec![r]);
    create_vault(&mut alice).await;
    create_vault(&mut bob).await;
    let id = alice
        .app
        .ask(|reply| Cmd::Contacts(ContactCmd::EnsureIdentity { reply }))
        .await
        .unwrap();
    alice.app.send(Cmd::Contacts(ContactCmd::SetReachable(true)));
    alice
        .ev
        .wait("reachable", |e| matches!(e, Event::Reachable(true)).then_some(()))
        .await;

    // A typo is refused at once.
    bob.app
        .send(Cmd::Contacts(ContactCmd::AddById { id: "hush1typo".into() }));
    bob.ev
        .wait("not found", |e| {
            matches!(
                e,
                Event::Lookup {
                    state: LookupState::NotFound,
                    ..
                }
            )
            .then_some(())
        })
        .await;

    bob.app.send(Cmd::Contacts(ContactCmd::AddById { id: id.clone() }));
    bob.ev
        .wait("requested", |e| {
            matches!(
                e,
                Event::Lookup {
                    state: LookupState::Requested,
                    ..
                }
            )
            .then_some(())
        })
        .await;
    let from = alice
        .ev
        // The requester solves a proof of work first.
        .wait_for("a request", std::time::Duration::from_secs(120), |e| match e {
            Event::Requests(list) if !list.is_empty() => Some(list[0].clone()),
            _ => None,
        })
        .await;
    assert_eq!(from.name, "Bob");
    alice.app.send(Cmd::Contacts(ContactCmd::Accept { id: from.id }));
    let ca = alice
        .ev
        .wait("a stranger chat", |e| match e {
            Event::ChatOpened {
                chat,
                kind: ChatKind::Stranger { .. },
                ..
            } => Some(*chat),
            _ => None,
        })
        .await;
    let cb = bob
        .ev
        .wait("a stranger chat", |e| match e {
            Event::ChatOpened {
                chat,
                kind: ChatKind::Stranger { .. },
                ..
            } => Some(*chat),
            _ => None,
        })
        .await;
    joined(&mut alice, ca).await;
    joined(&mut bob, cb).await;
    for p in [&mut alice, &mut bob] {
        p.ev.wait("contact saved", |e| {
            matches!(
                e,
                Event::Notice {
                    notice: Notice::ContactSaved { .. },
                    ..
                }
            )
            .then_some(())
        })
        .await;
    }
    bob.app.send(Cmd::Send {
        chat: cb,
        text: "hi, it's Bob".into(),
    });
    assert_eq!(message(&mut alice, ca, "hi, it's Bob").await, "Bob");
}

/// A nearby device holding no key: it only keeps what the engine writes to it.
#[derive(Default)]
struct Eavesdropper(std::sync::Mutex<Vec<(LinkId, Vec<u8>)>>);

impl LocalHost for Eavesdropper {
    fn advertise(&self, _: Vec<Vec<u8>>) {}
    fn scan(&self, _: Vec<Vec<u8>>) {}
    fn send(&self, link: LinkId, data: Vec<u8>) {
        self.0.lock().unwrap().push((link, data));
    }
    fn close(&self, _: LinkId) {}
}

/// Envelopes are public on the relays. Someone nearby replaying one of them over a link must not
/// draw that peer's session to it (where it would drop everything).
#[tokio::test(flavor = "multi_thread")]
async fn a_replayed_envelope_draws_no_session() {
    let (r, mut tap) = relay_with_tap().await;
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = config("Alice", dir.path().to_path_buf(), None, vec![r.clone()]);
    cfg.local = true;
    let nearby = Arc::new(Eavesdropper::default());
    let (tx, rx) = mpsc::unbounded_channel();
    let app = App::start(cfg, tx, Some(nearby.clone() as Arc<dyn LocalHost>));
    let mut alice = Person {
        app,
        ev: Events::new(rx),
        _dir: dir,
    };
    let mut bob = person("Bob", None, false, vec![r]);
    alice.app.local(LocalIn::Opened {
        link: 99,
        kind: LocalKind::Stream,
        medium: LocalMedium::Wifi,
        token: None,
    });
    let (ca, url) = alice
        .app
        .ask(|reply| Cmd::CreateLink {
            group: false,
            ttl_min: 10,
            passphrase: None,
            reply,
        })
        .await
        .unwrap();
    let cb: ChatId = bob
        .app
        .ask(|reply| Cmd::JoinLink {
            input: url,
            passphrase: None,
            reply,
        })
        .await
        .unwrap();

    // Bob's HS1 as the relay shows it, replayed over the link once Alice answered it.
    let (topic, content) = tap.recv().await.unwrap();
    let _hs2 = tap.recv().await.unwrap();
    let mut record = hex::decode(topic).unwrap();
    record.extend(hush_core::b64::decode(&content).unwrap());
    alice.app.local(LocalIn::Data {
        link: 99,
        data: hush_core::stream::encode_record(255, &record),
    });

    joined(&mut alice, ca).await;
    joined(&mut bob, cb).await;
    assert_eq!(path(&mut alice, ca).await, PathKind::Direct);
    alice.app.send(Cmd::Send {
        chat: ca,
        text: "hello bob".into(),
    });
    message(&mut bob, cb, "hello bob").await;
    let drawn = nearby
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(|(l, d)| *l == 99 && d[0] < 4)
        .count();
    assert_eq!(drawn, 0, "session records went to the replaying device");
}

/// One end of a nearby link between two engines. Everything written is kept, as anyone in radio
/// range could; link 1 also reaches the other engine.
#[derive(Default)]
struct Wire {
    other: std::sync::OnceLock<App>,
    sent: std::sync::Mutex<Vec<(LinkId, Vec<u8>)>>,
    scanned: std::sync::Mutex<Vec<Vec<u8>>>,
}

impl Wire {
    /// The records written on any link, decoded: `(lane, payload)`.
    fn records(&self) -> Vec<(u8, Vec<u8>)> {
        let sent = self.sent.lock().unwrap();
        sent.iter()
            .flat_map(|(_, d)| hush_core::stream::StreamDecoder::new().push(d).unwrap())
            .collect()
    }
}

impl LocalHost for Wire {
    fn advertise(&self, _: Vec<Vec<u8>>) {}
    fn scan(&self, tokens: Vec<Vec<u8>>) {
        if !tokens.is_empty() {
            *self.scanned.lock().unwrap() = tokens;
        }
    }
    fn send(&self, link: LinkId, data: Vec<u8>) {
        self.sent.lock().unwrap().push((link, data.clone()));
        if link == 1
            && let Some(o) = self.other.get()
        {
            o.local(LocalIn::Data { link, data });
        }
    }
    fn close(&self, _: LinkId) {}
}

/// Whoever holds a group link can open its envelopes, and seal a member's answer (HS2) again
/// under another tag. The joiner must not answer it twice: the second session would start from
/// the same root as the first, so its first messages would reuse the first one's keys and nonces.
#[tokio::test(flavor = "multi_thread")]
async fn an_answer_sealed_again_never_restarts_the_session() {
    let (wa, wb) = (Arc::new(Wire::default()), Arc::new(Wire::default()));
    let start = |name: &str, wire: &Arc<Wire>| {
        let dir = tempfile::tempdir().unwrap();
        let (tx, rx) = mpsc::unbounded_channel();
        let cfg = config(name, dir.path().to_path_buf(), None, vec![]);
        let app = App::start(cfg, tx, Some(wire.clone() as Arc<dyn LocalHost>));
        Person {
            app,
            ev: Events::new(rx),
            _dir: dir,
        }
    };
    let mut alice = start("Alice", &wa);
    let mut bob = start("Bob", &wb);
    let _ = wa.other.set(bob.app.clone());
    let _ = wb.other.set(alice.app.clone());
    let (ca, url) = alice
        .app
        .ask(|reply| Cmd::CreateLink {
            group: true,
            ttl_min: 10,
            passphrase: None,
            reply,
        })
        .await
        .unwrap();
    let cb = bob
        .app
        .ask(|reply| Cmd::JoinLink {
            input: url.clone(),
            passphrase: None,
            reply,
        })
        .await
        .unwrap();
    let token = loop {
        if let Some(t) = wb.scanned.lock().unwrap().first() {
            break t.clone();
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    };
    let open = |app: &App, link: LinkId, token: Option<Vec<u8>>| {
        app.local(LocalIn::Opened {
            link,
            kind: LocalKind::Stream,
            medium: LocalMedium::Wifi,
            token,
        });
    };
    open(&alice.app, 1, None);
    open(&bob.app, 1, Some(token));
    joined(&mut alice, ca).await;
    joined(&mut bob, cb).await;
    let say = |text: &str| Cmd::Send {
        chat: cb,
        text: text.into(),
    };
    bob.app.send(say("said before the attack"));
    message(&mut alice, ca, "said before the attack").await;

    // The link holder: opens Alice's HS2, seals it again under its own tag.
    let keys = hush_core::link::Link::parse(&url).unwrap().keys(None).unwrap();
    let (topic, mut env) = wa
        .records()
        .into_iter()
        .filter(|(lane, _)| *lane == hush_core::stream::SIGNAL_LANE)
        .find_map(|(_, p)| {
            let topic: [u8; 32] = p[..32].try_into().unwrap();
            let env = hush_core::envelope::open(&keys.env_key, &topic, &p[32..]).ok()?;
            (env.kind == hush_core::envelope::kind::HS2).then_some((topic, env))
        })
        .expect("Alice answered");
    env.from = [9; 16];
    env.ts_ms = u64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis(),
    )
    .unwrap();
    let mut record = topic.to_vec();
    record.extend(hush_core::envelope::seal(
        &keys.env_key,
        &topic,
        &env,
        &mut rand_core::UnwrapErr(getrandom::SysRng),
    ));
    open(&bob.app, 99, None);
    bob.app.local(LocalIn::Data {
        link: 99,
        data: hush_core::stream::encode_record(hush_core::stream::SIGNAL_LANE, &record),
    });
    bob.app.send(say("said after the attack"));
    message(&mut alice, ca, "said after the attack").await;

    // A frame's first 14 bytes name its key and nonce (lane, epoch, counter).
    let mut frames = std::collections::HashMap::new();
    for (lane, f) in wb.records() {
        if lane == hush_core::stream::SIGNAL_LANE {
            continue;
        }
        if let Some(other) = frames.insert(f[..14].to_vec(), f.clone()) {
            let xor: Vec<u8> = other[14..].iter().zip(&f[14..]).map(|(a, b)| a ^ b).collect();
            assert!(
                other == f,
                "two messages under one key and nonce, what they differ by leaks: {xor:?}"
            );
        }
    }
    alice.app.send(Cmd::Send {
        chat: ca,
        text: "heard".into(),
    });
    message(&mut bob, cb, "heard").await;
    let peers = bob.ev.seen.iter().filter(|e| matches!(e, Event::PeerJoined { .. }));
    assert_eq!(peers.count(), 1, "the resealed answer added a peer");
}
