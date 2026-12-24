//! Rooms from the `hush` binary: opening one, answering requests, and what a script can tell from
//! the exit codes.

#[path = "../../hush-app/tests/common/mod.rs"]
mod common;

use std::io::{Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const PASS: &str = "correct horse battery";

/// `hush` running, and everything it printed.
struct Hush {
    child: Child,
    stdin: ChildStdin,
    log: Arc<Mutex<Vec<u8>>>,
}

impl Hush {
    fn start(args: &[&str], relay: &str, passphrase: Option<&str>) -> Self {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_hush"));
        cmd.args(args)
            .args(["--relay", relay, "--no-torrent", "--no-stun"])
            .env_remove("HUSH_PASSPHRASE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(p) = passphrase {
            cmd.env("HUSH_PASSPHRASE", p);
        }
        let mut child = cmd.spawn().unwrap();
        let log = Arc::new(Mutex::new(Vec::new()));
        let outputs: [Box<dyn Read + Send>; 2] = [
            Box::new(child.stdout.take().unwrap()),
            Box::new(child.stderr.take().unwrap()),
        ];
        for mut out in outputs {
            let log = log.clone();
            std::thread::spawn(move || {
                // Not by lines: a question does not end with one.
                let mut buf = [0; 4096];
                while let Ok(n @ 1..) = out.read(&mut buf) {
                    log.lock().unwrap().extend_from_slice(&buf[..n]);
                }
            });
        }
        let stdin = child.stdin.take().unwrap();
        Self { child, stdin, log }
    }

    fn log(&self) -> String {
        String::from_utf8_lossy(&self.log.lock().unwrap()).into_owned()
    }

    fn write(&mut self, line: &str) {
        writeln!(self.stdin, "{line}").unwrap();
    }

    async fn says(&self, text: &str) {
        for _ in 0..600 {
            if self.log().contains(text) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("{text:?} not in:\n{}", self.log());
    }

    async fn exits(&mut self, code: i32) {
        for _ in 0..300 {
            if let Some(status) = self.child.try_wait().unwrap() {
                assert_eq!(status.code(), Some(code), "{}", self.log());
                // Its last lines are still being read.
                tokio::time::sleep(Duration::from_millis(100)).await;
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("still running:\n{}", self.log());
    }
}

impl Drop for Hush {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_room_by_approval() {
    let relay = common::relay().await;
    let mut alice = Hush::start(&["room", " Max-Team ", "--name", "Alice"], &relay, None);
    alice.says("https://hush.maxgfr.fr/#3.n.max-team\n").await;
    alice.says("The room “max-team” is open").await;

    let mut bob = Hush::start(&["chat", "max-team", "--name", "Bob\u{1b}[2J"], &relay, None);
    bob.says("to let you in").await;
    alice
        .says("request 1: someone asks to enter, and says their name is “Bob[2J”")
        .await;
    alice.write("/accept 2");
    alice.says("no such request").await;
    alice.write("/accept 1");
    alice.says("you let Bob[2J in").await;
    bob.says("encrypted session with Alice").await;
    bob.says("direct path").await;
    bob.write("hello");
    alice.says("Bob[2J: hello").await;

    let link = "https://hush.maxgfr.fr/#3.n.max-team";
    let mut carol = Hush::start(&["chat", link, "--name", "Carol"], &relay, None);
    alice.says("request 2").await;
    bob.says("request 1").await;
    bob.write("/refuse 1");
    carol.exits(5).await;
    assert!(carol.log().contains("you were not let into the room"));
    alice.says("Bob[2J did not let Carol in").await;

    let mut dave = Hush::start(&["room", "max-team"], &relay, None);
    dave.exits(1).await;
    assert!(dave.log().contains("already open: join it with `hush chat max-team`"));

    alice.write("/quit");
    alice.exits(0).await;
    bob.says("you are alone in the room").await;
    bob.write("/quit");
    bob.exits(0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_room_with_a_passphrase() {
    let relay = common::relay().await;
    let mut short = Hush::start(&["room", "max-team", "--passphrase"], &relay, Some("too short"));
    short.exits(1).await;
    assert!(short.log().contains("at least 12 characters"));

    // Asked for when the environment does not give it.
    let mut alice = Hush::start(&["room", "max-team", "--passphrase", "--name", "Alice"], &relay, None);
    alice.write(PASS);
    alice.says("#3.n.max-team.p\n").await;
    // The id alone: a member says a passphrase is needed, and it is asked for.
    let mut bob = Hush::start(&["chat", "max-team", "--name", "Bob"], &relay, None);
    bob.says("this room needs a passphrase").await;
    bob.write(PASS);
    bob.says("encrypted session with Alice").await;
    alice.says("encrypted session with Bob").await;
    assert!(!alice.log().contains("request"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_room_nobody_is_in() {
    let relay = common::relay().await;
    let mut bob = Hush::start(&["chat", "max-team"], &relay, None);
    bob.exits(6).await;
    assert!(bob.log().contains("nobody is in “max-team”"));
    let mut bad = Hush::start(&["room", "no_good"], &relay, None);
    bad.exits(1).await;
    assert!(bad.log().contains("4 to 32 letters"));
}
