//! The `hush` binary receiving a drop, with a relay and a blob server on localhost.

#[path = "../../hush-app/tests/common/mod.rs"]
mod common;

use std::process::{Command, Stdio};
use std::sync::Arc;

use hush_app::blossom::Blossom;
use hush_app::drops;
use hush_app::util::{now_ms, rng};
use hush_app::{App, Cmd, Event};
use hush_core::drop::Recipient;
use hush_core::link::{Link, Mode};
use tokio::sync::mpsc;

/// The sender hands over the first of two files, then leaves: the second one is only in the
/// sealed copy, which must be downloaded before a one-time link deletes it.
#[tokio::test(flavor = "multi_thread")]
async fn a_sender_leaving_halfway_loses_nothing() {
    let relay = common::relay().await;
    let (server, blobs) = common::blossom().await;
    let src = tempfile::tempdir().unwrap();
    std::fs::write(src.path().join("one.txt"), "first").unwrap();
    std::fs::write(src.path().join("two.txt"), "second").unwrap();

    let mut link = Link::generate(Mode::Drop, now_ms(), 60, false, &mut rng());
    let root = link.drop_root(None).unwrap();
    let sources = drops::collect(&[src.path().join("one.txt"), src.path().join("two.txt")]).unwrap();
    let quiet: drops::Progress = Arc::new(|_, _| {});
    let prepared = drops::prepare(
        sources,
        &[Recipient::Secret(&root)],
        None,
        now_ms() + 3_600_000,
        true,
        &quiet,
    )
    .unwrap();
    let http = Blossom::new();
    let locator = drops::upload_header(&prepared, &http, &[server]).await.unwrap();
    drops::upload_segments(Arc::new(prepared), &http, &locator, quiet)
        .await
        .unwrap();
    link.locator = Some(locator);

    let (tx, rx) = mpsc::unbounded_channel();
    let mut events = common::Events::new(rx);
    let mut cfg = common::config("Alice", src.path().into(), None, vec![relay.clone()]);
    cfg.local = false;
    let app = App::start(cfg, tx, None);
    let (chat, url) = app
        .ask(|reply| Cmd::OpenDrop {
            link,
            passphrase: None,
            reply,
        })
        .await
        .unwrap();

    let out = tempfile::tempdir().unwrap();
    let mut receive = Command::new(env!("CARGO_BIN_EXE_hush"));
    receive
        .args(["receive", &url, "--relay", &relay, "--no-torrent", "--no-stun", "--out"])
        .arg(out.path())
        .stdin(Stdio::null());
    let received = tokio::task::spawn_blocking(move || receive.output().unwrap());
    events
        .wait("the receiver", |e| matches!(e, Event::PeerJoined { .. }).then_some(()))
        .await;
    app.send(Cmd::SendFileAs {
        chat,
        path: src.path().join("one.txt"),
        rel: "one.txt".into(),
    });
    events
        .wait("the first file to arrive", |e| {
            matches!(e, Event::FileDelivered { .. }).then_some(())
        })
        .await;
    app.send(Cmd::End { chat });

    let received = received.await.unwrap();
    let log = String::from_utf8_lossy(&received.stderr);
    assert!(received.status.success(), "{log}");
    assert_eq!(
        std::fs::read_to_string(out.path().join("two.txt")).ok().as_deref(),
        Some("second"),
        "{log}"
    );
    assert_eq!(std::fs::read_to_string(out.path().join("one.txt")).unwrap(), "first");
    assert!(
        blobs.blobs.lock().unwrap().is_empty(),
        "a one-time copy is deleted: {log}"
    );
}
